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

When the user configures `modelAliases`, the `model` enum shows the friendly
alias names; the plugin maps them to real model ids at execute time. When
the user configures `allowedModels` (without aliases), the enum shows the
literal ids. `allowedProviders` constrains `provider` to the registered
provider names when present.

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
    allowedProviders:                    # optional; constrains provider enum
      - deepseek-official
    allowedModels:                       # optional; constrains literal-id enum
      - deepseek-v4-flash
      - deepseek-v4-pro
      - deepseek-r1
    modelAliases:                        # optional; user-facing friendly names
      cheap: deepseek-v4-flash           #   the model passes "cheap",
      pro: deepseek-v4-pro               #   plugin resolves to the value
      reasoner: deepseek-r1
    maxDepth: 3                          # absolute delegation-depth cap; default 3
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

## Install

From the plugin directory, register it into a profile with `dsh plugin`. The
profile must already exist (or be auto-initialized by `dsh`).

```bash
# One-shot: from inside this directory, install into the `web` profile.
dsh plugin --profile web add .

# Or into the `headless` profile.
dsh plugin --profile headless add .
```

`dsh plugin` runs `pnpm add .` in the profile directory, then reconciles
the profile's `dsh.profile.bundles` list to include this package (because
the package's `dsh.bundle.patch` field points at this directory's
`cordis.patch.yml`).

If the profile's `cordis.patch.yml` does not already configure the plugin's
defaults, the plugin uses the defaults baked into its own
`cordis.patch.yml` — `toolName: subagent_with_model`, `provider: spawn`,
`backgroundMode: continuable`, `enableRunInBackground: true`, `maxDepth: 3`,
no allowlists, no aliases.

To pick a different tool name, set a default model, or constrain what the
parent model may delegate to, override the entry in the profile's own
`cordis.patch.yml` (see `examples/`).

## Example profile wiring

The shipped `subagent` tool stays available; this plugin only adds a sibling
under the configured name. To attach the tool with custom defaults:

```yaml
# ~/.dsh/profiles/web/cordis.patch.yml
- id: tool-subagent-model-select
  config:
    toolName: subagent_with_model
    defaultProvider: deepseek-official
    defaultModel: deepseek-v4-flash
    allowedProviders: [deepseek-official]
    allowedModels:
      - deepseek-v4-flash
      - deepseek-v4-pro
      - deepseek-r1
    modelAliases:
      cheap: deepseek-v4-flash
      pro: deepseek-v4-pro
      reasoner: deepseek-r1
```

With the above, the model prompt includes a tool whose `model` parameter is
constrained to `["cheap", "pro", "reasoner"]` and whose `provider` parameter
is constrained to `["deepseek-official"]`. A model call like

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
stubbed cordis context and asserts every behaviour listed above. To run it
from a fresh checkout:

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
  still ask for any provider/model, but `enforceAllowlists` rejects the
  resolved selection at execute time when the user set `allowedProviders`
  or `allowedModels`.
- `persona` and `toolFilter` remain fixed per instance — the shipped
  `subagent` tool's restrictions still apply if you load them too. Adding
  them as tool parameters is straightforward but is out of scope here.
- One tool instance lives under one `toolName`. If you want the model to
  see distinctly named tools (`subagent_pro`, `subagent_cheap`), load this
  plugin twice with different `toolName` configs.
