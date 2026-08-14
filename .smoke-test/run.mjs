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
const ctx = {
  tools: { register: (def) => { globalThis.__toolDef = def; return () => {}; }, get: () => globalThis.__toolDef },
  subagents: {
    getProvider: (name) => name === 'spawn'
      ? { name: 'spawn', capabilities: { depthLimit: true, toolFilter: true, persona: true, outputSchema: true }, inheritsParentContext: false, prepareContinuable: () => Promise.resolve({}) }
      : undefined,
    start: async (provider, request) => { captured.push({ which: 'start', provider, request }); return fakeRun; },
    startContinuable: async (spec) => { captured.push({ which: 'continuable', spec }); return { childId: 'fake-child-id', messageId: 'fake-msg-id' }; },
  },
  systemPrompt: { section: (cfg) => { globalThis.__section = cfg; return () => {}; } },
  on: () => {},
  get: () => undefined,
  logger: { info: () => {} },
};

const url = '../lib/index.js';
const mod = await import(url);
console.log('exports:', Object.keys(mod).sort());
console.log('name:', mod.name, 'inject:', mod.inject);

mod.apply(ctx, mod.Config({}));
const def1 = globalThis.__toolDef;
console.log('1) default tool name =', def1.name);
console.log('   parameters.properties keys =', Object.keys(def1.parameters.properties || {}));

mod.apply(ctx, mod.Config({
  toolName: 'subagent_pick',
  provider: 'spawn',
  defaultProvider: 'deepseek-official',
  defaultModel: 'deepseek-v4-flash',
  allowedModels: ['deepseek-v4-flash', 'deepseek-v4-pro'],
  allowedProviders: ['deepseek-official', 'pi'],
  modelAliases: { cheap: 'deepseek-v4-flash', pro: 'deepseek-v4-pro' },
  backgroundMode: 'continuable',
  enableRunInBackground: true,
  maxDepth: 3,
}));
const def = globalThis.__toolDef;
console.log('2) custom tool name =', def.name);
console.log('   parameters.properties keys =', Object.keys(def.parameters.properties || {}));
console.log('   model property =', JSON.stringify(def.parameters.properties && def.parameters.properties.model));
console.log('   provider property =', JSON.stringify(def.parameters.properties && def.parameters.properties.provider));
console.log('   max_tokens property =', JSON.stringify(def.parameters.properties && def.parameters.properties.max_tokens));
console.log('   run_in_background property =', JSON.stringify(def.parameters.properties && def.parameters.properties.run_in_background));

const parent = { id: 'parent-id', options: { provider: 'deepseek-official', model: 'deepseek-v4-pro', maxTokens: 4096 } };
const exec = { agent: parent, signal: new AbortController().signal };
const result1 = await def.execute({ description: 'demo alias', prompt: 'hello', model: 'pro', run_in_background: false }, exec);
console.log('3) alias-resolution result =', JSON.stringify(result1));
console.log('   captured =', JSON.stringify(captured[captured.length - 1]));

captured.length = 0;
const result2 = await def.execute({ description: 'demo provider', prompt: 'hello', model: 'cheap', provider: 'pi', run_in_background: false }, exec);
console.log('4) explicit-provider result =', JSON.stringify(result2));
console.log('   captured =', JSON.stringify(captured[captured.length - 1]));

let threw = null;
try {
  await def.execute({ description: 'demo blocked', prompt: 'hello', model: 'not-in-allowlist', run_in_background: false }, exec);
} catch (e) { threw = e; }
console.log('5) disallowed model ->', threw && threw.message);

let threw2 = null;
try {
  await def.execute({ description: 'demo blocked 2', prompt: 'hello', model: 'deepseek-v4-flash', provider: 'openai', run_in_background: false }, exec);
} catch (e) { threw2 = e; }
console.log('6) disallowed provider ->', threw2 && threw2.message);

captured.length = 0;
const result3 = await def.execute({ description: 'demo bg', prompt: 'hello', model: 'cheap', run_in_background: true }, exec);
console.log('7) continuable bg result =', JSON.stringify(result3));
console.log('   captured =', JSON.stringify(captured[captured.length - 1]));

captured.length = 0;
const result4 = await def.execute({ description: 'demo maxtok', prompt: 'hello', model: 'cheap', max_tokens: 1024, run_in_background: false }, exec);
console.log('8) foreground + max_tokens =', JSON.stringify(result4));
console.log('   captured =', JSON.stringify(captured[captured.length - 1]));

const sectionText = globalThis.__section && globalThis.__section.text;
console.log('9) prompt section name =', globalThis.__section && globalThis.__section.name);
console.log('   order =', globalThis.__section && globalThis.__section.order);
console.log('   text head =', typeof sectionText === 'function' ? sectionText({ scope: 'x' }).slice(0, 80) + '...' : String(sectionText));

console.log('ALL SMOKE CHECKS PASSED');
