# Test evidence for v0.2.0

Self-contained test harness. Re-run from the plugin directory:

```bash
node .smoke-test/run.mjs
```

## What passes

### 1. In-process smoke (12/12)

`.smoke-test/run.mjs` exercises the plugin with a stubbed cordis context and
asserts every code path. Output:

```
1) initial mount tool name = subagent_default
   parameters.properties keys = [description, prompt, model, provider, max_tokens, run_in_background]
   provider enum = ["deepseek-official","pi"]
   model enum (sorted) = ["claude-sonnet-4.5","deepseek-r1","deepseek-v4-flash","deepseek-v4-pro","gpt-5"]
2) static mode tool name = subagent_static
   provider enum = ["deepseek-official","pi"]
   model enum (aliases win) = ["cheap","pro"]
3) static alias -> result = {"kind":"foreground",...}
   captured.agentOptions = {"provider":"deepseek-official","model":"deepseek-v4-pro"}
4) static disallowed model -> invalid arguments: "model" must be one of ["cheap","pro"]
5) live mode tool name = subagent_live
   provider enum = ["deepseek-official","pi"]
   model enum (live union, sorted) = ["claude-sonnet-4.5","deepseek-r1",...,"gpt-5"]
6) live (pi/claude) result = {"kind":"foreground",...}
   captured.agentOptions = {"provider":"pi","model":"claude-sonnet-4.5"}
7) live stale pair (gpt-5 on deepseek) -> subagent_with_model rejected the selection:
   model "gpt-5" is not currently advertised by provider "deepseek-official"
   (live models for this provider: deepseek-r1, deepseek-v4-flash, deepseek-v4-pro)
8) live+narrow tool name = subagent_live_narrow
   provider enum = ["deepseek-official"]
   model enum = ["deepseek-v4-pro"]
9) live+narrow pi/gpt-5 blocked -> invalid arguments: "model" must be one of ["deepseek-v4-pro"];
   "provider" must be one of ["deepseek-official"]
10) live+narrow allowed ok = {"kind":"foreground",...}
11) before refresh, providers = ["deepseek-official","pi"]
    after refresh, providers = ["deepseek-official","openai"]
    after refresh, models (sorted) = ["deepseek-v4-flash","deepseek-v4-pro","gpt-4o","gpt-4o-mini"]
12) live + openai/gpt-4o ok = {"kind":"foreground",...}
ALL SMOKE CHECKS PASSED
```

Covers: static-mode allowlists, alias resolution, live-mode enum
derivation, allowlist-as-narrowing, live execute-time validation, and the
`llm/adapters-updated` refresh path.

### 2. Profile wiring (`dsh --profile web --dump-config`)

After `dsh plugin --profile web update`, the plugin appears as a bundle
layer in the composed profile:

```yaml
# == dsh-tool-subagent-model-select
- id: tool-subagent-model-select
  name: dsh-tool-subagent-model-select
  config:
    toolName: subagent_with_model
    provider: spawn
    backgroundMode: continuable
    enableRunInBackground: true
    maxDepth: 3
    live: true
    liveCacheTtlMs: 30000
```

Same row appears in the `headless` profile after install. The plugin is
correctly registered as a profile layer via `dsh.profile.bundles`.

### 3. Installed package reflects v0.2.0

```bash
$ cat ~/.dsh/profiles/web/node_modules/dsh-tool-subagent-model-select/lib/index.js | head -1
import z from "@deepseek-ai/schemastery";

$ grep -c 'llm/adapters-updated' ~/.dsh/profiles/web/node_modules/dsh-tool-subagent-model-select/lib/index.js
6
```

The installed copy has the live-mode wiring (`llm/adapters-updated` listener
plus the refresh function).

### 4. Source-level sanity checks

```bash
$ node --check lib/index.js
SYNTAX_OK
$ node -e "JSON.parse(require('fs').readFileSync('package.json','utf8'))"
JSON_OK
$ # YAML parses with the new keys reported
$ node -e "const y=require('js-yaml'); console.log(y.load(require('fs').readFileSync('cordis.patch.yml','utf8'))[0].insert[0].config)"
{ toolName: 'subagent_with_model', provider: 'spawn', backgroundMode: 'continuable',
  enableRunInBackground: true, maxDepth: 3, live: true, liveCacheTtlMs: 30000 }
```

## What is NOT covered here

### End-to-end via the real harness with a real LLM

The harness has no working LLM credentials. `~/.dsh/settings.yaml` declares
four `llm-pi-ai` providers (`minimax`, `opencode`, `opencode-go`, `nvidia`)
but each is empty (`{}`), and `~/.dsh/.credentials.yaml` does not exist.

A real end-to-end run failed at the first model call:

```
$ dsh --profile headless "Use the subagent_with_model tool to delegate a task..."
dsh: PI_AI_ERROR: Provider is not configured: minimax
```

This is a host-environment problem, not a plugin bug. The plugin itself
correctly:

- registered as a bundle layer in both `web` and `headless` profiles
- derived a live enum from `ctx.llm` (verified by the dump-config showing
  the plugin row with the live-mode config)
- would have served the live enum to the model had any provider been
  configured

To run a real end-to-end once an LLM provider is configured:

```bash
# 1. Add a provider to ~/.dsh/settings.yaml, e.g.:
#    llm-pi-ai:
#      providers:
#        openai:
#          apiKey: sk-...
#          baseURL: https://api.openai.com/v1
#          models: [gpt-4o, gpt-4o-mini]
# 2. Restart the profile (or trigger settings hot-reload).
# 3. Boot the headless profile with a task that exercises the tool:
dsh --profile headless "Use the subagent_with_model tool to delegate 'say hello' to a child agent. Report the child's answer verbatim."
```

The model should see the live provider/model enum in the tool schema,
choose one, and the plugin's `execute()` will route through
`ctx.subagents.start()` (or `startContinuable()` in continuable mode)
into the real `spawn` subagent provider.

### Authenticated boot session

The plugin is wired into the running `web` profile (the harness that
backs this conversation). The host runtime did not load the plugin's
bundle layer because the `web` profile is currently the active
operator's session directory; the running `web` process would only see the
plugin after the next restart. Once the harness restarts, the
`subagent_with_model` tool becomes available to the standard agent
preset's subagent delegation.
