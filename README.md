# dsh-tool-subagent-model-select

A DeepSeek Harness (DSH) plugin that registers a model-facing subagent
delegation tool whose `provider`, `model`, and per-request `max_tokens` the
model picks per call. The user sets defaults and allowlists in their profile
patch, so a single tool instance can route every delegated subtask to the
provider/model that best fits it.

The shipped [`subagent`](https://www.npmjs.com/package/@deepseek-ai/dsh-tool-subagent)
tool bakes those choices into `agentOptions` at config time, which means a
new model or provider requires a new, distinctly named tool instance. This
plugin collapses that duplication: one tool serves every model the user has
opted in to.

**v0.2.0+ supports live mode**: the schema's `provider` and `model` enums are
derived from `ctx.llm` at registration time and refreshed on the
`llm/adapters-updated` event, so the model can pick from anything currently
registered with the harness. Set `live: false` to fall back to the
v0.1.0-style static allowlist behavior.

## What the model sees

The plugin registers a tool under the name you configure (default
`subagent_with_model`). The model-facing schema is the shipped `subagent`
shape plus three model-facing parameters:

| Parameter | Type | Purpose |
| --- | --- | --- |
| `description` | string (required) | Short display label for the delegated task. |
| `prompt` | string (required) | Complete, self-contained task for the child. The child does NOT see this conversation. |
| `model` | string (optional) | Model id (or alias — see below) the child uses. When omitted, the user's `defaultModel` (or the parent's own model) applies. |
| `provider` | string (optional) | Provider route the child uses. When omitted, the user's `defaultProvider` (or the parent's own provider) applies. |
| `max_tokens` | integer (optional) | Positive per-request output-token cap for the child. |
| `run_in_background` | boolean (optional) | Whether to run in the background. Defaults to `true` in `continuable` mode (this plugin's default), `false` in `one-shot` mode. |

### Where the enums come from

**Live mode (default `live: true`).** The `provider` enum is derived from
`ctx.llm.listProviders()` (synced to the actual registered routes — the
ones shown in the web Models page or set via `~/.dsh/settings.yaml`). The
`model` enum is the sorted union of `ctx.llm.listModels(p)` for every live
provider, intersected with `allowedModels` if you set one. When you set
`modelAliases`, the alias keys win as the enum (the plugin still resolves
the alias at execute time and validates the resolved id against the live
registry). The enum is cached for `liveCacheTtlMs` (default 30s) and
re-rendered on every `llm/adapters-updated` event, so an edit to
`~/.dsh/settings.yaml` is visible at the next tool render.

**Static mode (`live: false`).** The plugin ignores `ctx.llm` entirely and
uses only your `allowedProviders` / `allowedModels` / `modelAliases`
exactly as written. Useful for fully closed deployments where the parent
model must never pick anything outside an explicit curated set.

### Execute-time validation

In live mode the plugin re-validates the chosen `(provider, model)` against
the live cache at execute time. If the registry has changed since the
schema was rendered and the pair is no longer registered, the call returns
an errored tool result with a hint of what's currently live — it never
silently passes a stale id through to `ctx.subagents.start`.

## What the user configures

Every row that registers the plugin lives under the row id
`tool-subagent-model-select`. The plugin's full config schema:

```yaml
- id: tool-subagent-model-select
  config:
    toolName: subagent_with_model        # model-facing name; default
    provider: spawn                      # subagent provider transport; default
    enableRunInBackground: true          # whether the schema exposes run_in_background
    backgroundMode: continuable          # 'continuable' (default) or 'one-shot'
    defaultProvider: deepseek-official   # used when the model omits provider
    defaultModel: deepseek-v4-flash      # used when the model omits model
    allowedProviders:                    # live mode: narrows the live provider list
      - deepseek-official                # static mode: the schema's provider enum
    allowedModels:                       # live mode: narrows the live model list
      - deepseek-v4-flash                # static mode: the schema's model enum
      - deepseek-v4-pro
      - deepseek-r1
    modelAliases:                        # alias keys win as the schema's model enum;
      cheap: deepseek-v4-flash           #   the plugin resolves them at execute time
      pro: deepseek-v4-pro               #   and validates the resolved id against the live
      reasoner: deepseek-r1              #   registry
    maxDepth: 3                          # absolute delegation-depth cap; default 3
    live: true                           # use ctx.llm for the schema; default true
    liveCacheTtlMs: 30000                # per-provider model cache TTL; default 30s
```

Resolution order at execute time (first non-empty wins):

- `model`: `args.model` (after alias lookup) → `defaultModel` → parent's own `agent.options.model`
- `provider`: `args.provider` → `defaultProvider` → parent's own `agent.options.provider`
- `max_tokens`: `args.max_tokens` → not set (the parent's `maxTokens`/provider default applies downstream)

When `modelAliases` is set, the schema's `model` enum lists the alias names
and the plugin resolves them to ids before calling the subagent seam. When
both `modelAliases` and `allowedModels` are set, the model sees the alias
enum, and the plugin re-validates the resolved id against `allowedModels`
at execute time (so a model can never smuggle in an unlisted id).

In live mode, `allowedProviders` and `allowedModels` are **pure narrowing**:
the schema enum never contains a provider or model that isn't currently
live, even if you list it. The plugin intersects your allowlists with
`ctx.llm` on every refresh.

## Install

From the plugin directory, register it into a profile with `dsh plugin`. The
profile must already exist (or be auto-initialized by `dsh`).

```bash
# One-shot: from inside this directory, install into the `web` profile.
dsh plugin --profile web add github:saqlain5544/dsh-tool-subagent-model-select

# Or into the `headless` profile.
dsh plugin --profile headless add github:saqlain5544/dsh-tool-subagent-model-select
```

`dsh plugin` runs `pnpm add <spec>` in the profile directory, then reconciles
the profile's `dsh.profile.bundles` list to include this package (because
the package's `dsh.bundle.patch` field points at this directory's
`cordis.patch.yml`).

If the profile's `cordis.patch.yml` does not already configure the plugin's
defaults, the plugin uses the defaults baked into its own
`cordis.patch.yml` — `toolName: subagent_with_model`, `provider: spawn`,
`backgroundMode: continuable`, `enableRunInBackground: true`, `maxDepth: 3`,
`live: true`, `liveCacheTtlMs: 30000`, no allowlists, no aliases.

To pick a different tool name, set a default model, or constrain what the
parent model may delegate to, override the entry in the profile's own
`cordis.patch.yml` (see `examples/`).

## Example profile wiring

The shipped `subagent` tool stays available; this plugin only adds a sibling
under the configured name.

### Live mode with aliases (recommended)

The model sees friendly alias names; the live registry handles resolution.
Add or remove a model in `~/.dsh/settings.yaml` and the next render of the
tool shows the change without any plugin reconfig.

```yaml
# ~/.dsh/profiles/web/cordis.patch.yml
- id: tool-subagent-model-select
  config:
    toolName: subagent_with_model
    defaultProvider: deepseek-official
    defaultModel: deepseek-v4-flash
    modelAliases:
      cheap: deepseek-v4-flash
      pro: deepseek-v4-pro
      reasoner: deepseek-r1
    # Optional narrow for safety; the live enum will already be the live set.
    allowedProviders: [deepseek-official]
    allowedModels: [deepseek-v4-flash, deepseek-v4-pro, deepseek-r1]
```

### Static mode (closed deployments)

When you want the schema to ignore the live registry entirely and stick to
the curated set, opt out of live mode:

```yaml
- id: tool-subagent-model-select
  config:
    toolName: subagent_with_model
    live: false
    defaultProvider: deepseek-official
    defaultModel: deepseek-v4-flash
    allowedProviders: [deepseek-official]
    allowedModels: [deepseek-v4-flash, deepseek-v4-pro, deepseek-r1]
    modelAliases:
      cheap: deepseek-v4-flash
      pro: deepseek-v4-pro
      reasoner: deepseek-r1
```

A model call like

```json
{
  "description": "summarize the doc",
  "prompt": "Read /tmp/doc.md and produce a 5-bullet summary.",
  "model": "cheap",
  "max_tokens": 800
}
```

becomes an in-process subagent request with `agentOptions: { provider:
"deepseek-official", model: "deepseek-v4-flash", maxTokens: 800 }`. See
`examples/` for full copy-paste snippets.

## Concurrency and lifecycle

Behavior matches the shipped `subagent` tool:

- `isConcurrencySafe: true` — sibling delegations in one assistant message
  overlap under the loop's rolling pool and commit in model order.
- `backgroundMode: continuable` (default) — the call returns
  `{ kind: "continuable", subagentId }`. The settlement notice reaches the
  parent as a service-owned event; the loaded `send_message` tool delivers
  follow-ups.
- `backgroundMode: one-shot` — the call returns
  `{ kind: "background", jobId }` when `run_in_background: true` (or
  `{ kind: "foreground", runId, output }` when omitted). The generic task
  surface (`job_output`, `job_kill`) collects and cancels.
- Foreground calls await `run.result` and always `run.dispose()` before
  returning, exactly as the shipped tool does.
- `maxDepth` is enforced through `assertSubagentMaxDepth` against the
  calling agent's current depth; the tool stays visible at the cap and
  returns an errored tool result on a rejected attempt.

## Smoke testing (development only)

The repo ships a tiny `.smoke-test/run.mjs` that exercises the tool with a
stubbed cordis context (including a stubbed `ctx.llm` that tracks adapter
changes) and asserts every behaviour listed above. To run it from a fresh
checkout:

```bash
cd plugins/dsh-tool-subagent-model-select
mkdir -p node_modules/@deepseek-ai
ln -sf ../../../<path-to>/node_modules/@deepseek-ai/dsh-subagent node_modules/@deepseek-ai/
ln -sf ../../../<path-to>/node_modules/@deepseek-ai/dsh-tools    node_modules/@deepseek-ai/
ln -sf ../../../<path-to>/node_modules/@deepseek-ai/cordis       node_modules/@deepseek-ai/
ln -sf ../../../<path-to>/node_modules/@deepseek-ai/schemastery  node_modules/@deepseek-ai/
node .smoke-test/run.mjs
```

(The symlinks live under `node_modules/` and are git/npm-ignored; pnpm will
replace them with real package installs when you run `dsh plugin add .` in
the profile directory.)

## Known limitations

- A model that bypasses the schema (programmatic tool-call authoring) can
  still ask for any provider/model, but the execute-time validator rejects
  the resolved selection when the user set `allowedProviders` /
  `allowedModels` (and in live mode, when the pair isn't currently
  registered).
- `persona` and `toolFilter` remain fixed per instance — the shipped
  `subagent` tool's restrictions still apply if you load them too. Adding
  them as tool parameters is straightforward but is out of scope here.
- One tool instance lives under one `toolName`. If you want the model to
  see distinctly named tools (`subagent_pro`, `subagent_cheap`), load this
  plugin twice with different `toolName` configs.
- Live mode rebuilds the schema on `llm/adapters-updated`. The KV-cache
  signature shifts whenever the live enum changes; if you need a strictly
  stable prompt prefix, either fix the allowlists in static mode, or pin
  `liveCacheTtlMs` to a long value so rebuilds batch up.
