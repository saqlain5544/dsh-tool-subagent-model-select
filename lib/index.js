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
 * ## Three layers of selection
 *
 *   1. The USER's `cordis.patch.yml` config fixes the transport (`provider`),
 *      sets defaults (`defaultProvider`/`defaultModel`), and may further
 *      narrow what the parent model may pick (`allowedProviders`,
 *      `allowedModels`, `modelAliases`).
 *
 *   2. In LIVE mode (the default), the schema's `provider` and `model` enums
 *      are derived from `ctx.llm.listProviders()` and `ctx.llm.listModels(p)`,
 *      intersected with the user's allowlists. The enum is cached for a TTL
 *      (default 30s) and refreshed on the `llm/adapters-updated` event so a
 *      change in `~/.dsh/settings.yaml` is visible to the next tool render.
 *      The cache is also refreshed synchronously at execute time when the
 *      chosen pair is not in it, so a stale-by-TTL call returns an errored
 *      result rather than silently accepting a model that's gone.
 *
 *   3. In STATIC mode (`live: false`), the schema uses the user's
 *      `allowedProviders` / `allowedModels` / `modelAliases` exactly as
 *      written in the patch — no live registry lookup, no auto-refresh.
 *
 *   4. The SHIPPED seam (`resolveChildAgentOptions` in
 *      `@deepseek-ai/dsh-subagent/child-agent`) merges the parent's route with
 *      the resolved `agentOptions` and stamps `subagentDepth`. We simply pass
 *      the resolved options through, so depth accounting, lineage, capability
 *      checks, and result handling stay identical to the shipped tool.
 */
const name = "tool-subagent-model-select";
/**
 * Required services resolved before `apply()` runs.
 *
 * `llm` powers the live enum; if `ctx.llm` is unavailable at apply time we
 * fall back to static behavior (no live enum) without throwing, so a profile
 * that mounts this plugin before `@deepseek-ai/dsh-llm` still boots.
 */
const inject = ["tools", "subagents", "systemPrompt", "llm"];

/** Prompt order: after the shipped `subagent` tool's section (116.5). */
const SUBAGENT_SECTION_ORDER = 116.6;

/** Default TTL for the per-provider live model cache (ms). */
const DEFAULT_LIVE_CACHE_TTL_MS = 30_000;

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
	/**
	 * When true (default), the schema's `provider` and `model` enums are
	 * derived from `ctx.llm` at registration time and refreshed on
	 * `llm/adapters-updated`. User allowlists narrow the live list.
	 *
	 * When false, the schema uses only the user-configured allowlists
	 * (matching the v0.1.0 behavior). Useful for fully closed deployments
	 * where the parent model must never pick anything outside an explicit
	 * curated set.
	 */
	live: z.boolean().default(true),
	/**
	 * TTL (ms) for the per-provider live model cache. The cache is also
	 * invalidated immediately on `llm/adapters-updated`. A TTL of 0 forces a
	 * fresh `listModels` lookup on every execute (slow but always exact).
	 */
	liveCacheTtlMs: z.natural().max(Number.MAX_SAFE_INTEGER).default(DEFAULT_LIVE_CACHE_TTL_MS),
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

/**
 * Compute the per-provider live model cache: `Map<provider, Set<modelId>>`,
 * fetched synchronously for providers (via `ctx.llm.listProviders()`) and
 * asynchronously per-provider via `ctx.llm.listModels(provider)`. Returns
 * `{ providers: LlmProviderInfo[], modelsByProvider: Map }`; an empty
 * `modelsByProvider` entry means the provider is live but reported no models
 * yet (the adapter is still warming up).
 *
 * User allowlists narrow the returned providers/models: `allowedProviders`
 * drops providers not listed; `allowedModels` drops models not listed. The
 * allowlists are purely additive narrowing — they never invent providers or
 * models that aren't currently registered.
 */
async function fetchLiveSnapshot(llm, config) {
	if (!llm || typeof llm.listProviders !== "function" || typeof llm.listModels !== "function") {
		return null;
	}
	const liveProviders = llm.listProviders();
	const allowedSet = Array.isArray(config.allowedProviders) && config.allowedProviders.length > 0
		? new Set(config.allowedProviders)
		: null;
	const modelAllowedSet = Array.isArray(config.allowedModels) && config.allowedModels.length > 0
		? new Set(config.allowedModels)
		: null;
	const providers = [];
	const candidateIds = [];
	for (const info of liveProviders) {
		if (allowedSet && !allowedSet.has(info.id)) continue;
		providers.push(info);
		candidateIds.push(info.id);
	}
	const modelsByProvider = new Map();
	await Promise.all(
		candidateIds.map(async (provider) => {
			let info;
			try {
				info = await llm.listModels(provider);
			} catch {
				// Adapter failure is non-fatal: keep the provider in the enum and
				// leave its model list empty so execute-time validation can
				// surface a precise error instead of silently hiding the route.
				return;
			}
			const ids = new Set();
			for (const m of info) {
				if (modelAllowedSet && !modelAllowedSet.has(m.id)) continue;
				ids.add(m.id);
			}
			modelsByProvider.set(provider, ids);
		}),
	);
	return { providers, modelsByProvider };
}

/**
 * Build the model-facing parameter schema. When `live` is true and a live
 * snapshot is available, the `provider` and `model` enums are derived from
 * the snapshot (intersected with the user's allowlists). When `live` is
 * false or no snapshot is available, the enum falls back to the
 * `modelAliases` keys, then `allowedModels`, then free-form (validated at
 * execute time against the cache, if any).
 */
function buildParameters(config, backgroundEnabled, continuable, liveSnapshot) {
	const allowedProviders = config.allowedProviders;
	const allowedModels = config.allowedModels;
	const modelAliases = config.modelAliases;
	const live = liveSnapshot !== null && liveSnapshot !== void 0;

	const liveProviderIds = live ? liveSnapshot.providers.map((p) => p.id) : [];
	const staticProviderIds = Array.isArray(allowedProviders) && allowedProviders.length > 0
		? allowedProviders
		: [];
	const providerEnum = live ? liveProviderIds : staticProviderIds;

	let liveModelIds = [];
	if (live) {
		const seen = new Set();
		for (const ids of liveSnapshot.modelsByProvider.values()) {
			for (const id of ids) {
				if (!seen.has(id)) {
					seen.add(id);
					liveModelIds.push(id);
				}
			}
		}
		liveModelIds.sort();
	}

	// Schema enum precedence for `model`:
	//   1. `modelAliases` keys (user-curated friendly names) — wins when set.
	//   2. `allowedModels` (literal ids) — when no aliases.
	//   3. Live union of model ids (sorted) — when live mode is on.
	//   4. None — free-form; execute-time validation enforces membership.
	let modelEnum;
	if (modelAliases && typeof modelAliases === "object" && Object.keys(modelAliases).length > 0) {
		modelEnum = Object.keys(modelAliases);
	} else if (Array.isArray(allowedModels) && allowedModels.length > 0) {
		modelEnum = allowedModels;
	} else if (live && liveModelIds.length > 0) {
		modelEnum = liveModelIds;
	} else {
		modelEnum = void 0;
	}

	const aliasHint = modelAliases && Object.keys(modelAliases).length > 0
		? ` Friendly aliases: ${Object.keys(modelAliases).map((alias) => `"${alias}"`).join(", ")}.`
		: "";

	let modelSentence;
	if (modelEnum && modelEnum.length > 0) {
		modelSentence = ` Must be one of: ${modelEnum.join(", ")}.`;
	} else if (live) {
		modelSentence = " Live union of currently-registered models is empty right now; pass any string and the tool will validate it at execute time against the harness's live model registry.";
	} else {
		modelSentence = "";
	}
	const modelDescription = `Provider-owned model id the child uses.${modelSentence}${aliasHint} When omitted, the user-configured defaultModel (or the parent's own model) applies.`;

	let providerSentence;
	if (providerEnum.length > 0) {
		providerSentence = ` Must be one of: ${providerEnum.join(", ")}.`;
	} else if (live) {
		providerSentence = " The harness has no providers registered right now; pass any string and the tool will validate it at execute time.";
	} else {
		providerSentence = "";
	}
	const providerDescription = `Registered provider route for the child.${providerSentence} When omitted, the user-configured defaultProvider (or the parent's own provider) applies.`;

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
			...(modelEnum ? { enum: modelEnum } : {}),
			description: modelDescription,
		},
		provider: {
			type: "string",
			...(providerEnum.length > 0 ? { enum: providerEnum } : {}),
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
 * `args.model` (after alias lookup) → `defaultModel` → parent's own
 * `agent.options.model`. Same shape for `provider`. `maxTokens` is
 * sourced only from `args.max_tokens` (the parent's own `maxTokens`
 * flows through the downstream `resolveChildAgentOptions`).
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
function enforceStaticAllowlists(resolved, config) {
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
 * Live registry validation: `(resolved.provider, resolved.model)` must be
 * currently registered. Returns an empty array on success, or a list of
 * human-readable error strings. When the per-provider cache is missing or
 * stale, kicks off a background refresh; never blocks the caller.
 */
function enforceLiveRegistry(resolved, liveState) {
	const errors = [];
	const providers = liveState.lastSnapshot && liveState.lastSnapshot.providers;
	const modelsByProvider = liveState.lastSnapshot && liveState.lastSnapshot.modelsByProvider;
	if (providers && providers.length > 0 && resolved.provider !== void 0) {
		const found = providers.some((p) => p.id === resolved.provider);
		if (!found) {
			errors.push(
				`provider "${String(resolved.provider)}" is not currently registered with the harness` +
						(providers.length > 0 ? ` (live providers: ${providers.map((p) => p.id).join(", ")})` : ""),
			);
		}
	}
	const modelSet = modelsByProvider && modelsByProvider.get(resolved.provider);
	if (modelSet && resolved.model !== void 0) {
		if (!modelSet.has(resolved.model)) {
			const liveModels = [...modelSet].sort();
			errors.push(
				`model "${String(resolved.model)}" is not currently advertised by provider "${String(resolved.provider)}"` +
						(liveModels.length > 0 ? ` (live models for this provider: ${liveModels.join(", ")})` : ""),
			);
		}
	}
	// Stale-by-TTL: schedule a background refresh so the next call sees
	// fresh state. We do not block here — the user accepted eventual
	// consistency via the TTL knob.
	if (liveState.shouldRefreshInBackground && liveState.shouldRefreshInBackground()) {
		liveState.refreshInBackground();
	}
	return errors;
}

/**
 * Build the model-facing tool description. Renders both the user-configured
 * defaults/allowlists and, in live mode, the snapshot of currently
 * registered providers/models so the model prompt reflects the harness state
 * at registration time. On `llm/adapters-updated` the tool is re-registered,
 * which rebuilds this description.
 */
function buildDescription(config, backgroundEnabled, continuable, liveSnapshot) {
	const lines = [
		"Delegate a task to a subagent, choosing the provider, model, and per-request token cap for the child. Use this when you want to route a subtask to a different model than the parent's (a stronger reasoner for analysis, a cheaper model for routine extraction, a different provider entirely). The subagent returns its result, not its intermediate steps. Give it a complete, standalone prompt; the subagent does not see this conversation.",
	];
	if (config.live && liveSnapshot) {
		const liveProviderIds = liveSnapshot.providers.map((p) => p.id);
		if (liveProviderIds.length > 0) {
			lines.push(`Live providers right now: ${liveProviderIds.join(", ")}.`);
		} else {
			lines.push("No providers are currently registered with the harness; the tool will reject any provider/model selection until at least one adapter is live.");
		}
	}
	const defaults = [];
	if (config.defaultProvider !== void 0) defaults.push(`default provider: ${config.defaultProvider}`);
	if (config.defaultModel !== void 0) defaults.push(`default model: ${config.defaultModel}`);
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
	if (config.live) {
		lines.push("Live mode is on: the schema enums mirror the harness's currently-registered providers and models. The list refreshes on `llm/adapters-updated` and after the liveCacheTtlMs interval.");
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
	const liveMode = config.live !== false;
	const ttlMs = config.liveCacheTtlMs ?? DEFAULT_LIVE_CACHE_TTL_MS;

	// Live state shared across the rebuild path. Mutable; only one rebuild
	// runs at a time, and event-driven rebuilds are serialized through the
	// `refreshInFlight` Promise below.
	let disposeTool;
	let lastSnapshot = null; // { providers, modelsByProvider, fetchedAt }
	let refreshInFlight = null;

	/**
	 * Build (and register) the tool against the current live snapshot. Pure
	 * with respect to registry I/O — the caller passes the snapshot in.
	 */
	const mountTool = (liveSnapshot) => {
		const description = buildDescription(config, backgroundEnabled, continuable, liveSnapshot);
		const parameters = buildParameters(config, backgroundEnabled, continuable, liveSnapshot);
		const tool = defineTool({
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
				const violations = [];
				violations.push(...enforceStaticAllowlists(agentOptions, config));
				if (violations.length === 0 && liveMode) {
					violations.push(...enforceLiveRegistry(agentOptions, {
						lastSnapshot,
						shouldRefreshInBackground: () => ttlMs > 0 && lastSnapshot && (Date.now() - lastSnapshot.fetchedAt) > ttlMs,
						refreshInBackground: () => {
						void refreshLiveSnapshot();
					},
					}));
				}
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
		});
		if (disposeTool) disposeTool();
		disposeTool = ctx.tools.register(tool);
	};

	/**
	 * Re-fetch the live snapshot from `ctx.llm`, swap in the new schema by
	 * calling `mountTool`, and update `lastSnapshot` so subsequent executes
	 * validate against the fresh registry. Serialized through
	 * `refreshInFlight` so concurrent event triggers coalesce.
	 */
	const refreshLiveSnapshot = async () => {
		if (refreshInFlight) return refreshInFlight;
		const llm = liveMode ? ctx.get("llm") : null;
		if (!llm) return null;
		const promise = (async () => {
			try {
				const snap = await fetchLiveSnapshot(llm, config);
				if (snap) {
					const stamped = { ...snap, fetchedAt: Date.now() };
					lastSnapshot = stamped;
					mountTool(stamped);
				}
			} catch (error) {
				ctx.logger?.error?.(`tool-subagent-model-select: live snapshot refresh failed: ${String(error)}`);
			}
		})();
		refreshInFlight = promise;
		try {
			await promise;
		} finally {
			refreshInFlight = null;
		}
	};

	/**
	 * Check the configured subagent provider transport. The shipped `spawn`
	 * provider registers early in dsh-base; if it isn't loaded yet we wait
	 * for the matching `subagent/provider-added` event before mounting.
	 */
	const mount = (provider) => {
		if (typeof config.maxDepth === "number" && !provider.capabilities.depthLimit) {
			throw new Error(
				`tool-subagent-model-select: provider "${provider.name}" cannot enforce maxDepth (no depthLimit capability) — set maxDepth: 'provider-managed' to leave the recursion budget to the provider`,
			);
		}
		if (continuable && provider.prepareContinuable === void 0) {
			throw new Error(`tool-subagent-model-select: provider "${provider.name}" does not support \`backgroundMode: continuable\``);
		}
		// Initial registration uses whatever snapshot is already available
		// (or null if live fetching is in progress or disabled). The
		// background refresh will replace it as soon as the live fetch
		// settles.
		mountTool(lastSnapshot);
		if (liveMode) void refreshLiveSnapshot();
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
	else ctx.logger?.info?.(`subagent provider "${config.provider}" not registered yet; the "${toolName}" tool will register when it appears`);

	// Live refresh on adapter changes. Settings hot-reload publishes this
	// event; the schema rebuilds with the new registry snapshot.
	if (liveMode) {
		ctx.on("llm/adapters-updated", () => {
			void refreshLiveSnapshot();
		});
	}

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
