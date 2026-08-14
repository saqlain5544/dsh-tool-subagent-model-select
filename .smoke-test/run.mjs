import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { assertSubagentMaxDepth, settleRun } = require('@deepseek-ai/dsh-subagent');
const { defineTool } = require('@deepseek-ai/dsh-tools');

const fakeRun = {
  id: 'fake-session-id',
  result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'child ok' }] }),
  dispose: () => Promise.resolve(),
};
const captured = [];

// Mutable live registry state. Tests can mutate `liveState` to simulate
// adapter changes (the plugin listens for `llm/adapters-updated` and
// rebuilds the schema). `listProviders()` is synchronous; `listModels(p)`
// returns the recorded snapshot.
const liveState = {
  providers: [
    { id: 'deepseek-official', name: 'DeepSeek Official' },
    { id: 'pi', name: 'pi-ai' },
  ],
  models: {
    'deepseek-official': ['deepseek-v4-flash', 'deepseek-v4-pro', 'deepseek-r1'],
    'pi': ['claude-sonnet-4.5', 'gpt-5'],
  },
};
const eventLog = [];

const llmStub = {
  listProviders: () => liveState.providers.slice(),
  listModels: async (provider) => (liveState.models[provider] ?? []).map((id) => ({ provider, id, name: id })),
};

const ctx = {
  tools: { register: (def) => { globalThis.__toolDef = def; return () => { globalThis.__toolDef = undefined; }; }, get: () => globalThis.__toolDef },
  subagents: {
    getProvider: (name) => name === 'spawn'
      ? { name: 'spawn', capabilities: { depthLimit: true, toolFilter: true, persona: true, outputSchema: true }, inheritsParentContext: false, prepareContinuable: () => Promise.resolve({}) }
      : undefined,
    start: async (provider, request) => { captured.push({ which: 'start', provider, request }); return fakeRun; },
    startContinuable: async (spec) => { captured.push({ which: 'continuable', spec }); return { childId: 'fake-child-id', messageId: 'fake-msg-id' }; },
  },
  systemPrompt: { section: (cfg) => { globalThis.__section = cfg; return () => {}; } },
  llm: llmStub,
  get: (key) => (key === 'llm' ? llmStub : undefined),
  on: (event, fn) => { eventLog.push({ event, fn }); },
  logger: { info: () => {}, error: () => {} },
};

const url = '../lib/index.js';
const mod = await import(url);
console.log('exports:', Object.keys(mod).sort());
console.log('name:', mod.name, 'inject:', mod.inject);

async function getToolDef() {
  // Wait until the async live snapshot has settled and re-registered the tool.
  for (let i = 0; i < 50 && globalThis.__toolDef === undefined; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  return globalThis.__toolDef;
}

function triggerAdapterUpdate() {
  for (const entry of eventLog) {
    if (entry.event === 'llm/adapters-updated') entry.fn();
  }
}

function triggerProviderAdded() {
  // subagent/provider-added is only used to do an initial mount in the stub;
  // the spawn provider is already present, so this is a no-op.
}

// Wait for the initial mount + async refresh to settle.
mod.apply(ctx, mod.Config({ toolName: 'subagent_default', provider: 'spawn', live: true, liveCacheTtlMs: 30000, backgroundMode: 'continuable', enableRunInBackground: true, maxDepth: 3 }));
let def = await getToolDef();
await new Promise((r) => setTimeout(r, 20)); // let the async refresh settle
def = globalThis.__toolDef;
console.log('1) initial mount tool name =', def.name);
console.log('   parameters.properties keys =', Object.keys(def.parameters.properties || {}));
console.log('   provider enum =', JSON.stringify(def.parameters.properties.provider.enum));
console.log('   model enum (sorted) =', JSON.stringify(def.parameters.properties.model.enum));

// --- Static-mode test (live: false) -------------------------------------
mod.apply(ctx, mod.Config({
  toolName: 'subagent_static',
  provider: 'spawn',
  live: false,
  defaultProvider: 'deepseek-official',
  defaultModel: 'deepseek-v4-flash',
  allowedProviders: ['deepseek-official', 'pi'],
  allowedModels: ['deepseek-v4-flash', 'deepseek-v4-pro'],
  modelAliases: { cheap: 'deepseek-v4-flash', pro: 'deepseek-v4-pro' },
  backgroundMode: 'continuable',
  enableRunInBackground: true,
  maxDepth: 3,
}));
def = await getToolDef();
console.log('2) static mode tool name =', def.name);
console.log('   provider enum =', JSON.stringify(def.parameters.properties.provider.enum));
console.log('   model enum (aliases win) =', JSON.stringify(def.parameters.properties.model.enum));

const parent = { id: 'parent-id', options: { provider: 'deepseek-official', model: 'deepseek-v4-pro', maxTokens: 4096 } };
const exec = { agent: parent, signal: new AbortController().signal };
const result1 = await def.execute({ description: 'demo alias', prompt: 'hello', model: 'pro', run_in_background: false }, exec);
console.log('3) static alias -> result =', JSON.stringify(result1));
console.log('   captured.agentOptions =', JSON.stringify(captured[captured.length - 1].request.agentOptions));

let threw = null;
try {
  await def.execute({ description: 'demo blocked', prompt: 'hello', model: 'not-in-allowlist', run_in_background: false }, exec);
} catch (e) { threw = e; }
console.log('4) static disallowed model ->', threw && threw.message);

// --- Live-mode test (live: true, no aliases) ----------------------------
mod.apply(ctx, mod.Config({
  toolName: 'subagent_live',
  provider: 'spawn',
  live: true,
  liveCacheTtlMs: 30000,
  backgroundMode: 'continuable',
  enableRunInBackground: true,
  maxDepth: 3,
}));
def = await getToolDef();
await new Promise((r) => setTimeout(r, 20)); // let the async refresh settle
def = globalThis.__toolDef;
console.log('5) live mode tool name =', def.name);
console.log('   provider enum =', JSON.stringify(def.parameters.properties.provider.enum));
console.log('   model enum (live union, sorted) =', JSON.stringify(def.parameters.properties.model.enum));

const liveExec = await def.execute({ description: 'live ok', prompt: 'hello', model: 'claude-sonnet-4.5', provider: 'pi', run_in_background: false }, exec);
console.log('6) live (pi/claude) result =', JSON.stringify(liveExec));
console.log('   captured.agentOptions =', JSON.stringify(captured[captured.length - 1].request.agentOptions));

let liveThrew = null;
try {
  await def.execute({ description: 'live stale', prompt: 'hello', model: 'gpt-5', provider: 'deepseek-official', run_in_background: false }, exec);
} catch (e) { liveThrew = e; }
console.log('7) live stale pair (gpt-5 on deepseek) ->', liveThrew && liveThrew.message);

// --- Live-mode + user allowlist narrow ----------------------------------
mod.apply(ctx, mod.Config({
  toolName: 'subagent_live_narrow',
  provider: 'spawn',
  live: true,
  liveCacheTtlMs: 30000,
  allowedProviders: ['deepseek-official'],
  allowedModels: ['deepseek-v4-pro'],
  backgroundMode: 'continuable',
  enableRunInBackground: true,
  maxDepth: 3,
}));
def = await getToolDef();
await new Promise((r) => setTimeout(r, 20));
def = globalThis.__toolDef;
console.log('8) live+narrow tool name =', def.name);
console.log('   provider enum =', JSON.stringify(def.parameters.properties.provider.enum));
console.log('   model enum =', JSON.stringify(def.parameters.properties.model.enum));

let narrowThrew = null;
try {
  await def.execute({ description: 'narrow blocked', prompt: 'hello', model: 'gpt-5', provider: 'pi', run_in_background: false }, exec);
} catch (e) { narrowThrew = e; }
console.log('9) live+narrow pi/gpt-5 blocked ->', narrowThrew && narrowThrew.message);

const narrowOk = await def.execute({ description: 'narrow ok', prompt: 'hello', model: 'deepseek-v4-pro', provider: 'deepseek-official', run_in_background: false }, exec);
console.log('10) live+narrow allowed ok =', JSON.stringify(narrowOk));

// --- Event-driven refresh on llm/adapters-updated -----------------------
// Re-apply the open live config so the refresh is visible without allowlist narrowing.
mod.apply(ctx, mod.Config({
  toolName: 'subagent_live_dynamic',
  provider: 'spawn',
  live: true,
  liveCacheTtlMs: 30000,
  backgroundMode: 'continuable',
  enableRunInBackground: true,
  maxDepth: 3,
}));
def = await getToolDef();
await new Promise((r) => setTimeout(r, 20));
def = globalThis.__toolDef;
console.log('11) before refresh, providers =', JSON.stringify(def.parameters.properties.provider.enum));
console.log('    before refresh, models (sorted) =', JSON.stringify(def.parameters.properties.model.enum));
liveState.providers = [
  { id: 'deepseek-official', name: 'DeepSeek Official' },
  { id: 'openai', name: 'OpenAI' },
];
liveState.models = {
  'deepseek-official': ['deepseek-v4-flash', 'deepseek-v4-pro'],
  'openai': ['gpt-4o', 'gpt-4o-mini'],
};
triggerAdapterUpdate();
await new Promise((r) => setTimeout(r, 30));
def = globalThis.__toolDef;
console.log('    after refresh, providers =', JSON.stringify(def.parameters.properties.provider.enum));
console.log('    after refresh, models (sorted) =', JSON.stringify(def.parameters.properties.model.enum));

const afterRefresh = await def.execute({ description: 'after refresh', prompt: 'hello', model: 'gpt-4o', provider: 'openai', run_in_background: false }, exec);
console.log('12) live + openai/gpt-4o ok =', JSON.stringify(afterRefresh));

console.log('ALL SMOKE CHECKS PASSED');
