import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

async function installedRegression(root) {
  const { createRequire } = await import('node:module');
  const { pathToFileURL } = await import('node:url');
  const { join } = await import('node:path');
  const assert = (await import('node:assert/strict')).default;
  const require = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
  const { ToolResultPruner, resolveConfig, PRUNE_MARKER } = require('@deepseek-ai/dsh-compaction-tool-result-pruner');
  const { createAdapterClass } = await import(pathToFileURL(join(root, 'src/adapter.js')).href);
  const configs = [{}, { thresholdChars: 128, headChars: 30, tailChars: 20 }, { thresholdChars: 64, headChars: 0, tailChars: 0 }];
  for (const config of configs) {
    // Exercise the installed service's pure API without mounting a host, touching a Session, or generation.
    const pruner = Object.create(ToolResultPruner.prototype);
    pruner.config = resolveConfig(config);
    const adapter = new (createAdapterClass(class {}))({}, undefined, { pruneToolContent: content => pruner.pruneContent(content) });
    const blocks = [{ type: 'text', text: 'HEAD🚀'.repeat(1800) }, { type: 'text', text: 'TAIL🧪'.repeat(1600) }];
    const retained = pruner.pruneContent(blocks);
    assert.ok(retained); assert.ok(retained.some(block => block.text.includes(PRUNE_MARKER)));
    assert.doesNotMatch(retained.map(block => block.text).join(''), /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
    const result = id => ({ id, role: 'tool', source: { kind: 'tool', callId: id }, toolCallId: id, content: blocks, isError: false });
    const prefix = [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Task' }] }, result('old-1'), result('old-2')];
    const lastBlocks = [{ type: 'tool-call', id: 'current', name: 'read', arguments: '{}' }];
    const assistant = { role: 'assistant', source: { kind: 'model', provider: 'trae-cn-enterprise', model: 'assigned' }, content: lastBlocks };
    const current = { role: 'tool', toolCallId: 'current', isError: false, content: [{ type: 'text', text: 'Actual current tool result' }] };
    const makeRun = () => ({ model: 'assigned', prefix: structuredClone(prefix), lastBlocks, tools: '[]', system: undefined,
      bridge: { deliver(results, update) { this.results = structuredClone(results); this.update = structuredClone(update); } } });
    const options = { provider: 'trae-cn-enterprise', model: 'assigned', messages: [...structuredClone(prefix), assistant, current] };
    options.messages[1].content = structuredClone(retained); options.messages[2].content = structuredClone(retained);
    const run = makeRun(); await adapter.validateResume(run, options);
    assert.deepEqual(run.bridge.results, [current]);
    assert.deepEqual(run.bridge.update.context.historyPrunes.map(item => item.position), [1, 2]);
    assert.deepEqual(run.prefix, options.messages);
    assert.deepEqual(prefix[1].content, blocks);
    for (const mutation of ['retained-head', 'retained-tail', 'marker-only', 'missing-service', 'within-budget', 'changed-id', 'changed-outcome', 'mixed']) {
      const changed = structuredClone(options); const refused = makeRun();
      adapter.pruneToolContent = content => pruner.pruneContent(content);
      if (mutation === 'retained-head') changed.messages[1].content[0].text = 'FORGED' + changed.messages[1].content[0].text;
      if (mutation === 'retained-tail') changed.messages[1].content.at(-1).text += 'FORGED';
      if (mutation === 'marker-only') changed.messages[1].content = [{ type: 'text', text: PRUNE_MARKER + 'FORGED' }];
      if (mutation === 'missing-service') adapter.pruneToolContent = undefined;
      if (mutation === 'within-budget') { refused.prefix[1].content = [{ type: 'text', text: 'short' }]; changed.messages[1].content = [{ type: 'text', text: PRUNE_MARKER }]; }
      if (mutation === 'changed-id') changed.messages[1].id = 'forged';
      if (mutation === 'changed-outcome') changed.messages[1].isError = true;
      if (mutation === 'mixed') changed.messages[2].content.at(-1).text += 'FORGED';
      await assert.rejects(adapter.validateResume(refused, changed), { code: 'INVALID_REPLAY_STATE' }, mutation);
      assert.equal(refused.bridge.results, undefined, mutation);
    }
  }
  // Load the actual entry with only module-resolution rewrites, then test its optional service wiring.
  const fs = require('node:fs');
  const resolveInstalled = name => pathToFileURL(require.resolve(name)).href;
  const remoteSource = fs.readFileSync(join(root, 'src/ui-remote.js'), 'utf8')
    .replace("'@deepseek-ai/dsh-typert-protocol'", JSON.stringify(resolveInstalled('@deepseek-ai/dsh-typert-protocol')));
  const remoteUrl = `data:text/javascript;base64,${Buffer.from(remoteSource).toString('base64')}`;
  const entrySource = fs.readFileSync(join(root, 'src/index.js'), 'utf8').replace(/from '([^']+)'/gu, (_match, specifier) => {
    const url = specifier === './ui-remote.js' ? remoteUrl : specifier.startsWith('.')
      ? pathToFileURL(join(root, 'src', specifier)).href : resolveInstalled(specifier);
    return `from ${JSON.stringify(url)}`;
  });
  const { apply } = await import(`data:text/javascript;base64,${Buffer.from(entrySource).toString('base64')}`);
  const scoped = Object.create(ToolResultPruner.prototype);
  scoped.config = resolveConfig({ thresholdChars: 64, headChars: 0, tailChars: 0 });
  let registered;
  let presetAvailable = true; let localAvailable = true;
  const local = Object.create(ToolResultPruner.prototype);
  local.config = resolveConfig({ thresholdChars: 128, headChars: 30, tailChars: 20 });
  const agent = { ctx: { get(service) { assert.equal(service, 'toolResultPruner'); return localAvailable ? local : undefined; } } };
  const ctx = {
    llm: { registerAdapter(_providers, adapter) { registered = adapter; }, registerConfigurableProviders() {} },
    authorization: { registerFlow() {} }, fiber: {}, effect() {}, on() {}, inject() {},
    get(name) {
      if (name === 'agents') return { get(id) { return id === 'scoped-session' ? agent : undefined; } };
      assert.equal(name, 'agentPresets');
      return { serviceFor(subject, service) { assert.equal(subject, agent); assert.equal(service, 'toolResultPruner'); return presetAvailable ? scoped : undefined; } };
    },
  };
  apply(ctx, {});
  const blocks = [{ type: 'text', text: '🚀'.repeat(200) }];
  const before = { id: 'old', role: 'tool', source: { kind: 'tool', callId: 'old' }, toolCallId: 'old', content: blocks, isError: false };
  const after = { ...before, content: scoped.pruneContent(blocks) };
  assert.equal(registered.isPrunedToolResult(before, after, 'scoped-session'), true);
  assert.equal(registered.isPrunedToolResult(before, after, 'other-session'), false);
  assert.equal(registered.isPrunedToolResult(before, after), false);
  const localAfter = { ...before, content: local.pruneContent(blocks) };
  assert.equal(registered.isPrunedToolResult(before, localAfter, 'scoped-session'), false, 'Host realm must not override the retained preset');
  presetAvailable = false;
  assert.equal(registered.isPrunedToolResult(before, localAfter, 'scoped-session'), true);
  localAvailable = false;
  assert.equal(registered.isPrunedToolResult(before, localAfter, 'scoped-session'), false);
  console.log('Installed DSH tool-result pruner: exact default/custom/zero-budget Unicode, multi-result continuation, scoped entry wiring and forgery rejection PASS.');
}

test('installed DSH pruning is accepted exactly without weakening parked replay validation', { timeout: 30_000 }, t => {
  if (!process.env.DSH_INSTALL_DIR && !process.env.DSH_NODE_EXECUTABLE) {
    t.skip('DSH installation/runtime environment is unavailable'); return;
  }
  assert.ok(process.env.DSH_INSTALL_DIR); assert.ok(process.env.DSH_NODE_EXECUTABLE);
  const script = `(${installedRegression.toString()})(${JSON.stringify(root)}).catch(error => { console.error(error); process.exitCode = 1; });`;
  const result = spawnSync(process.env.DSH_NODE_EXECUTABLE, ['-e', script], {
    cwd: root, encoding: 'utf8', timeout: 25_000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  assert.ifError(result.error); assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /forgery rejection PASS/u); console.log(result.stdout.trim());
});
