import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { assertSubagentMaxDepth, settleRun } from "@deepseek-ai/dsh-subagent";

/**
 * @module dsh-tool-subagent-model-select
 *
 * A model-facing subagent delegation tool that lets the model (and the user,
 * via configuration) pick the provider, model, and per-request token cap for
 * each delegated child. The shipped `subagent` tool (`@deepseek-ai/dsh-tool-subagent`)
 * bakes those into `agentOptions` at config time, so another model requires
 * another distinctly named tool instance. This plugin lifts `provider`,
 * `model`, and `maxTokens` into the tool schema so one tool instance serves
 * every model the parent may want to delegate to.
 *
 * Three layers of selection cooperate:
 *
 *   1. The USER's `cordis.patch.yml` config fixes the transport (`provider`),
 *      sets defaults (`defaultProvider`/`defaultModel`), and constrains what
 *      the parent model may pick (`allowedProviders`/`allowedModels`). The
 *      optional `modelAliases` map lets the user expose friendly names like
 *      `pro` or `reasoner` that the model picks from, while the plugin maps
 *      them onto real model ids.
 *
 *   2. The MODEL supplies `provider`, `model`, and `maxTokens` per call. When
 *      it omits any of them the plugin falls back to the user-configured
 *      default (and, for `provider`, the parent's own `Agent.options.provider`
 *      when no user default exists).
 *
 *   3. The SHIPPED seam (`resolveChildAgentOptions` in
 *      `@deepseek-ai/dsh-subagent/child-agent`) merges the parent's route with
 *      the resolved `agentOptions` and stamps `subagentDepth`. We simply pass
 *      the resolved options through, so depth accounting, lineage, capability
 *      checks, and result handling stay identical to the shipped tool.
 *
 * Tool-level concurrency, capability-gated depth limits, partial-text error
 * rendering, and continuable/one-shot lifecycle handling mirror
 * `@deepseek-ai/dsh-tool-subagent`. The only model-visible difference is the
 * schema: three extra parameters (`provider`, `model`, `max_tokens`).
 */
const name = "tool-subagent-model-select";
const inject = ["tools", "subagents", "systemPrompt"];

/** Prompt order: after the shipped `subagent` tool's section (116.5). */
const SUBAGENT_SECTION_ORDER = 116.6;

const Config = z.object({
	toolName: z.string().default("subagent_with_model"),
	provider: z.string().default("spawn"),
	enableRunInBackground: z.boolean().default(true),
	backgroundMode: z.union(["one-shot", "continuable"]).default("continuable"),
	defaultProvider: z.string(),
	defaultModel: z.string(),
	allowedProviders: z.array(z.string()).default(void 0),
	allowedModels: z.array(z.string()).default(void 0),
	modelAliases: z.dict(z.string()).default(void 0),
	maxDepth: z.union([z.natural().max(Number.MAX_SAFE_INTEGER), z.const("provider-managed")]).default(3),
});

/** Render text blocks from the canonical JSON block array without trusting arbitrary values. */
function outputValueText(values) {
	return values
		.filter((value) => typeof value === "object" && value !== null && !Array.isArray(value) && value.type === "text" && typeof value.text === "string")
		.map((value) => value.text)
		.join("");
}

/** Settle pending startup without rejecting the task producer contract. */
async function settleStart(start, signal) {
	try {
		return await settleRun(await start);
	} catch (error) {
		return signal.aborted ? { status: "killed" } : { status: "failed", detail: String(error) };
	}
}

/** A non-`completed` stop reason means the child did not finish cleanly. */
function stopReasonError(result) {
	switch (result.stopReason) {
		case "completed": return;
		case "aborted": return "subagent run was cancelled";
		case "error": return "subagent run failed";
		case "max-tokens": return "subagent run hit its token limit before finishing";
		case "refusal": return "subagent declined the task";
		default: return `subagent run ended abnormally (${String(result.stopReason)})`;
	}
}

/**
 * Append the child's preserved partial answer to a stop-reason error so a
 * truncated or cancelled child's real text still reaches the parent model.
 */
function withPartialText(error, output) {
	const text = output
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("");
	return text.length === 0 ? error : `${error}\nPartial output before the run ended:\n${text}`;
}

/**
 * Collect and release one foreground run without letting disposal replace an
 * independent result failure.
 */
async function settleForegroundRun(run) {
	const [execution] = await Promise.allSettled([
		run.result.then((result) => {
			const error = stopReasonError(result);
			if (error !== void 0) throw new Error(withPartialText(error, result.output));
			return { kind: "foreground", runId: run.id, output: result.output };
		}),
	]);
	const [disposal] = await Promise.allSettled([Promise.resolve().then(() => run.dispose())]);
	if (execution.status === "rejected") {
		if (disposal.status === "rejected") {
			throw new AggregateError(
				[execution.reason, disposal.reason],
				`subagent run failed: ${String(execution.reason)}; dispose failed: ${String(disposal.reason)}`,
			);
		}
		throw execution.reason;
	}
	if (disposal.status === "rejected") throw disposal.reason;
	return execution.value;
}

/** Resolve the model's optional scheduling request into one execution route. */
function resolveDelegationRun(request, options) {
	if (!options.backgroundEnabled) {
		if (request.run_in_background === true) {
			throw new Error("run_in_background is disabled for this tool instance (enableRunInBackground: false)");
		}
		return { runInBackground: false };
	}
	return { runInBackground: request.run_in_background ?? options.continuable };
}

/** Build the model-facing parameter schema from the user's config (allowlists become enums). */
function buildParameters(config, backgroundEnabled, continuable) {
	const allowedProviders = config.allowedProviders;
	const allowedModels = config.allowedModels;
	const modelAliases = config.modelAliases;

	const aliasHint = modelAliases && Object.keys(modelAliases).length > 0
		? ` Friendly aliases: ${Object.keys(modelAliases).map((alias) => `"${alias}"`).join(", ")}.`
		: "";
	const allowedModelList = Array.isArray(allowedModels) && allowedModels.length > 0 ? ` Must be one of: ${allowedModels.join(", ")}.` : "";
	const allowedProviderList = Array.isArray(allowedProviders) && allowedProviders.length > 0 ? ` Must be one of: ${allowedProviders.join(", ")}.` : "";
	const modelDescription = `Provider-owned model id the child uses.${allowedModelList}${aliasHint} When omitted, the user-configured defaultModel (or the parent's own model) applies.`;
	const providerDescription = `Registered provider route for the child.${allowedProviderList} When omitted, the user-configured defaultProvider (or the parent's own provider) applies.`;

	const params = {
		description: {
			type: "string",
			required: true,
			description: "A short (3-5 word) description of the delegated task, for display.",
		},
		prompt: {
			type: "string",
			required: true,
			description: "The complete, self-contained task for the subagent. The subagent does not see this conversation, so include everything it needs.",
		},
		model: {
			type: "string",
			// Aliases win when present: the model sees friendly names and the
			// execute-time allowlist check (`enforceAllowlists`) still verifies
			// the resolved id against `allowedModels` if the user set both.
			// Without aliases, `allowedModels` constrains the model to literal ids.
			...(
				modelAliases && typeof modelAliases === "object" && Object.keys(modelAliases).length > 0
					? { enum: Object.keys(modelAliases) }
					: Array.isArray(allowedModels) && allowedModels.length > 0
						? { enum: allowedModels }
						: {}
			),
			description: modelDescription,
		},
		provider: {
			type: "string",
			...(Array.isArray(allowedProviders) && allowedProviders.length > 0 ? { enum: allowedProviders } : {}),
			description: providerDescription,
		},
		max_tokens: {
			type: "integer",
			description: "Optional positive cap on per-request output tokens for the child. When omitted, the parent's `maxTokens` (or the provider default) applies.",
		},
	};

	if (backgroundEnabled) {
		params.run_in_background = {
			type: "boolean",
			description: continuable
				? "Whether to run in the background and return a durable subagent id immediately. Defaults to true. Set false to wait for the result when your next action depends on it."
				: "Whether to run as a background job and return its id. Defaults to false; collect with job_output or stop with job_kill.",
		};
	}
	return params;
}

/**
 * Resolve the user's selection chain for a single delegation:
 * model-supplied overrides -> user `modelAliases` -> user `defaultModel` ->
 * parent's own model. Same shape for `provider` and `maxTokens`.
 *
 * @returns one `AgentOptions` object (`{ provider?, model?, maxTokens? }`) ready
 *   to be passed as `request.agentOptions`. The downstream
 *   `resolveChildAgentOptions` merges this with the parent's route and stamps
 *   `subagentDepth`.
 */
function resolveAgentOptions(args, config, parent) {
	const modelAliases = config.modelAliases ?? {};
	const pickModel = (supplied) => {
		if (supplied === void 0 || supplied === null || supplied === "") return void 0;
		if (Object.prototype.hasOwnProperty.call(modelAliases, supplied)) return modelAliases[supplied];
		return supplied;
	};

	const resolvedModel = pickModel(args.model) ?? config.defaultModel ?? parent.options.model;
	const resolvedProvider = args.provider ?? config.defaultProvider ?? parent.options.provider;
	const resolvedMaxTokens = args.max_tokens ?? void 0;

	const options = {};
	if (resolvedProvider !== void 0 && resolvedProvider !== "") options.provider = resolvedProvider;
	if (resolvedModel !== void 0 && resolvedModel !== "") options.model = resolvedModel;
	if (Number.isInteger(resolvedMaxTokens) && resolvedMaxTokens > 0) options.maxTokens = resolvedMaxTokens;
	return options;
}

/**
 * Re-validate the resolved selection against the user's allowlists at execute
 * time. The schema's `enum` keyword does the same job for prompt-time
 * validation, but a user who authors a tool call programmatically could
 * bypass the schema; this catches that path too.
 */
function enforceAllowlists(resolved, config) {
	const errors = [];
	const allowedModels = config.allowedModels;
	if (Array.isArray(allowedModels) && allowedModels.length > 0) {
		if (resolved.model === void 0 || !allowedModels.includes(resolved.model)) {
			errors.push(`model "${String(resolved.model)}" is not in allowedModels [${allowedModels.join(", ")}]`);
		}
	}
	const allowedProviders = config.allowedProviders;
	if (Array.isArray(allowedProviders) && allowedProviders.length > 0) {
		if (resolved.provider === void 0 || !allowedProviders.includes(resolved.provider)) {
			errors.push(`provider "${String(resolved.provider)}" is not in allowedProviders [${allowedProviders.join(", ")}]`);
		}
	}
	if (resolved.maxTokens !== void 0 && (!Number.isInteger(resolved.maxTokens) || resolved.maxTokens < 1)) {
		errors.push(`maxTokens must be a positive integer (got ${String(resolved.maxTokens)})`);
	}
	return errors;
}

/**
 * Build the model-facing tool description from the user's config so the
 * advertised defaults stay in sync with whatever the patch layer actually
 * configured.
 */
function buildDescription(config, backgroundEnabled, continuable) {
	const lines = [
		"Delegate a task to a subagent, choosing the provider, model, and per-request token cap for the child. Use this when you want to route a subtask to a different model than the parent's (a stronger reasoner for analysis, a cheaper model for routine extraction, a different provider entirely). The subagent returns its result, not its intermediate steps. Give it a complete, standalone prompt; the subagent does not see this conversation.",
	];
	const defaults = [];
	if (config.defaultProvider !== void 0) defaults.push(`default provider: \`${config.defaultProvider}\``);
	if (config.defaultModel !== void 0) defaults.push(`default model: \`${config.defaultModel}\``);
	if (defaults.length > 0) lines.push(`Configured defaults — ${defaults.join(", ")}.`);
	const allowedModels = config.allowedModels;
	if (Array.isArray(allowedModels) && allowedModels.length > 0) {
		lines.push(`Allowed models: ${allowedModels.join(", ")}.`);
	}
	const allowedProviders = config.allowedProviders;
	if (Array.isArray(allowedProviders) && allowedProviders.length > 0) {
		lines.push(`Allowed providers: ${allowedProviders.join(", ")}.`);
	}
	const modelAliases = config.modelAliases;
	if (modelAliases && Object.keys(modelAliases).length > 0) {
		const pairs = Object.entries(modelAliases).map(([alias, id]) => `"${alias}" -> "${id}"`);
		lines.push(`Model aliases you may pass in \`model\`: ${pairs.join(", ")}.`);
	}
	if (backgroundEnabled) {
		lines.push(
			continuable
				? "This tool runs in the background by default, immediately returns a durable subagent id, and keeps the child conversation available for later turns. When that run settles, the runtime sends the parent a notice containing its outcome and any final assistant message; `send_message` starts a later turn in the same child conversation. Set `run_in_background: false` only when your next action depends on receiving the result."
				: "This call waits for the result by default. Set `run_in_background: true` to return a job id; collect with `job_output` and stop with `job_kill`.",
		);
	} else {
		lines.push("This call waits for the subagent and returns its result.");
	}
	return lines.join(" ");
}

function apply(ctx, config) {
	if (config.maxDepth !== "provider-managed") assertSubagentMaxDepth(config.maxDepth);
	const backgroundEnabled = config.enableRunInBackground !== false;
	const continuable = (config.backgroundMode ?? "one-shot") === "continuable";
	const toolName = config.toolName ?? "subagent_with_model";
	const description = buildDescription(config, backgroundEnabled, continuable);
	const parameters = buildParameters(config, backgroundEnabled, continuable);
	let disposeTool;

	const mount = (provider) => {
		if (typeof config.maxDepth === "number" && !provider.capabilities.depthLimit) {
			throw new Error(
				`tool-subagent-model-select: provider "${provider.name}" cannot enforce maxDepth (no depthLimit capability) — set maxDepth: 'provider-managed' to leave the recursion budget to the provider`,
			);
		}
		if (continuable && provider.prepareContinuable === void 0) {
			throw new Error(`tool-subagent-model-select: provider "${provider.name}" does not support \`backgroundMode: continuable\``);
		}

		disposeTool = ctx.tools.register(
			defineTool({
				name: toolName,
				description,
				parameters,
				output: {
					schema: {
						oneOf: [
							{
								type: "object",
								additionalProperties: false,
								properties: {
									kind: { type: "string", required: true, const: "background" },
									jobId: { type: "string", required: true },
								},
							},
							{
								type: "object",
								additionalProperties: false,
								properties: {
									kind: { type: "string", required: true, const: "continuable" },
									subagentId: { type: "string", required: true },
								},
							},
							{
								type: "object",
								additionalProperties: false,
								properties: {
									kind: { type: "string", required: true, const: "foreground" },
									runId: { type: "string", required: true },
									output: { type: "array", required: true, items: { type: "json" } },
								},
							},
						],
					},
					render: (_args, value) => [
						{
							type: "text",
							text:
								value.kind === "background"
									? `started background subagent task ${value.jobId}`
									: value.kind === "continuable"
										? `started subagent ${value.subagentId}`
										: outputValueText(value.output),
						},
					],
				},
				isConcurrencySafe: () => true,
				async execute(args, exec) {
					const parent = exec.agent;
					if (!parent) throw new Error("subagent_with_model requires a calling agent (exec.agent was undefined)");
					const agentOptions = resolveAgentOptions(args, config, parent);
					const violations = enforceAllowlists(agentOptions, config);
					if (violations.length > 0) {
						throw new Error(`subagent_with_model rejected the selection: ${violations.join("; ")}`);
					}
					const maxDepth = typeof config.maxDepth === "number" ? config.maxDepth : void 0;
					const request = {
						label: args.description,
						prompt: [{ type: "text", text: args.prompt }],
						parent,
						agentOptions,
						...maxDepth !== void 0 ? { maxDepth } : {},
					};
					const route = resolveDelegationRun(args, { backgroundEnabled, continuable });
					if (route.runInBackground) {
						if (continuable) {
							return {
								kind: "continuable",
								subagentId: (
									await ctx.subagents.startContinuable({
										provider: config.provider,
										label: args.description,
										request,
										signal: exec.signal,
									})
								).childId,
							};
						}
						const jobs = ctx.get("jobs");
						if (jobs === void 0) {
							throw new Error("background jobs unavailable: load @deepseek-ai/dsh-jobs and @deepseek-ai/dsh-tool-jobs");
						}
						return {
							kind: "background",
							jobId: jobs.start({
								kind: "subagent",
								label: args.description,
								owner: parent,
								run: () => {
									const controller = new AbortController();
									return {
										cancel: (reason) => {
											controller.abort(reason ?? "background subagent task killed");
										},
										done: settleStart(
											ctx.subagents.start(config.provider, { ...request, signal: controller.signal }),
											controller.signal,
										),
									};
								},
							}),
						};
					}
					return settleForegroundRun(
						await ctx.subagents.start(config.provider, { ...request, signal: exec.signal }),
					);
				},
			}),
		);
	};

	ctx.on("subagent/provider-added", (provider) => {
		if (provider.name === config.provider && disposeTool === void 0) mount(provider);
	});
	ctx.on("subagent/provider-removed", (name) => {
		if (name !== config.provider || disposeTool === void 0) return;
		disposeTool();
		disposeTool = void 0;
	});

	const present = ctx.subagents.getProvider(config.provider);
	if (present !== void 0) mount(present);
	else ctx.logger.info(`subagent provider "${config.provider}" not registered yet; the "${toolName}" tool will register when it appears`);

	if (backgroundEnabled && continuable) {
		ctx.systemPrompt.section({
			name: `tool:${toolName}`,
			order: SUBAGENT_SECTION_ORDER,
			text: (context) => {
				if (disposeTool === void 0) return "";
				if (ctx.tools.get(toolName, context.scope) === void 0) return "";
				return `Use ${toolName} in the background by default. Start independent delegations together in one assistant message and continue useful work while they run. Set \`run_in_background: false\` only when your next action depends on that subagent's result. When a background run settles, the runtime sends you a notice containing its outcome and any final assistant message. Choose a model whose strength matches each subtask: route routine extraction to a cheap/fast model, deeper analysis to a stronger reasoner, and constrained tasks to a model that handles the relevant format well.`;
			},
		});
	}
}

export { Config, apply, inject, name };
