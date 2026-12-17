import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

async function verifyInstalled(provider) {
  const assert = require('node:assert/strict');
  const path = require('node:path');
  const r = require('node:module').createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'));
  const { TokenMeter } = r('@deepseek-ai/dsh-token-meter');
  const { BasicCompactionEngine } = r('@deepseek-ai/dsh-compaction-basic');
  const header = { config: { provider, model: 'fixture' }, tools: [] };
  const text = value => ({ role: 'user', content: [{ type: 'text', text: value }] });
  const meter = Object.create(TokenMeter.prototype);
  meter.states = new WeakMap();
  Object.defineProperty(meter, 'ctx', { value: { get: () => undefined } });
  const sessionFor = (chars, usage) => {
    const stream = [];
    const events = [
      { seq: 0, type: 'request/header', data: { header } },
      { seq: 1, type: 'user/message', data: text('x'.repeat(chars)), surfaceOp: 'append' },
      { seq: 2, type: 'step/start', data: { turn: 1, step: 1 } },
      { seq: 3, type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [] }, stream, ...(usage ? { usage } : {}) }, surfaceOp: 'append' },
      { seq: 4, type: 'step/end', data: { turn: 1, step: 1 } },
      { seq: 5, type: 'user/message', data: text('Recent '.repeat(30000)), surfaceOp: 'append' },
    ];
    return { seq: events.length, eventAt: seq => events[seq], requestHeader: () => header, surface: { nodes: [1, 3, 5] }, events };
  };
  const small = sessionFor(400000);
  const measured = meter.measure(small);
  assert.equal(measured.baseline.kind, 'estimated');
  assert.ok(measured.totalTokens < 234464);
  const inflated = meter.measure(sessionFor(400000, { inputTokens: 891445, outputTokens: 37493 }));
  assert.equal(inflated.baseline.kind, 'usage');
  assert.ok(inflated.totalTokens > 300000, 'reproduce the old cumulative-usage baseline');
  const engine = Object.create(BasicCompactionEngine.prototype);
  engine.config = { thresholdRatio: 0.8, headroomTokens: 65536, retainRatio: 0.16, maxTokens: 65536,
    summarizationProvider: '', summarizationModel: '', compactionRetries: 1, maxOverflowRetries: 1, modelPolicies: [], auto: true };
  Object.defineProperty(engine, 'ctx', { value: { tokenMeter: meter, get: () => undefined,
    llm: { resolveModelInfo: async () => ({ context: { contextWindow: 300000 } }) } } });
  let calls = 0;
  engine.compactRegion = async (start, end, agent) => {
    calls++;
    const session = agent.session;
    assert.equal(start, 1); assert.equal(end, 3);
    const seq = session.seq++;
    session.events.push({ seq, type: 'user/message', data: text('Checkpoint'), surfaceOp: { op: 'replace', startSeq: start, endSeq: end } });
    session.surface.nodes = [seq, 5];
    return { shadowedRange: { start, end } };
  };
  assert.equal(await engine.compactIfNeeded({ session: small }, 'pressure', new AbortController().signal), null);
  assert.equal(calls, 0);
  const large = sessionFor(960000);
  assert.ok(meter.measure(large).totalTokens >= 234464);
  assert.ok(await engine.compactIfNeeded({ session: large }, 'pressure', new AbortController().signal));
  assert.equal(calls, 1);
  assert.ok(meter.measure(large).totalTokens < 234464);
}

test('installed DSH estimates unsampled turns and triggers compaction only above the real threshold', { timeout: 30000 }, t => {
  const { DSH_INSTALL_DIR, DSH_NODE_EXECUTABLE } = process.env;
  if (!DSH_INSTALL_DIR || !DSH_NODE_EXECUTABLE) { t.skip('Installed DSH runtime is unavailable'); return; }
  const program = '(' + verifyInstalled.toString() + ')(' + JSON.stringify('trae-cn-enterprise') + ').catch(error => { console.error(error); process.exitCode = 1; });';
  const result = spawnSync(DSH_NODE_EXECUTABLE, ['-e', program], { encoding: 'utf8', timeout: 25000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + '\n' + result.stderr);
});
