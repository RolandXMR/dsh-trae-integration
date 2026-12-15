import test from 'node:test';
import assert from 'node:assert/strict';
import { createBoundedAuxiliaryStream } from '../src/auxiliary.js';
import { resolveOptions, PROVIDER } from '../src/options.js';
const collect = async stream => { const out = []; for await (const chunk of stream) out.push(chunk); return out; };

test('auxiliary route is opt-in, paired and cannot recurse into TRAE', () => {
  assert.equal(createBoundedAuxiliaryStream(resolveOptions(), {}), undefined);
  assert.throws(() => resolveOptions({ auxiliaryProvider: 'other' }));
  assert.throws(() => resolveOptions({ auxiliaryModel: 'other' }));
  assert.throws(() => resolveOptions({ auxiliaryProvider: PROVIDER, auxiliaryModel: 'assigned' }));
});
test('bounded title/compaction dispatch preserves cap and immutable logged request', async () => {
  for (const purpose of ['session-title', 'compaction']) {
    let prepared, dispatched;
    const finish = { type: 'finish', reason: { kind: 'stop' } };
    const options = resolveOptions({ auxiliaryProvider: 'approved', auxiliaryModel: 'approved-model' });
    const stream = createBoundedAuxiliaryStream(options, { async prepareCall(config) { prepared = config; return { config, async *stream(request) { dispatched = request; yield finish; } }; } });
    const messages = Object.freeze([{ role: 'user', content: [{ type: 'text', text: 'summarize' }] }]);
    const request = Object.freeze({ provider: PROVIDER, model: 'assigned', sessionId: 'real-session', purpose, maxTokens: 120, messages });
    assert.deepEqual(await collect(stream(request)), [finish]);
    assert.deepEqual(prepared, { provider: 'approved', model: 'approved-model', maxTokens: 120 });
    assert.equal(dispatched.messages, messages); assert.equal(dispatched.sessionId, 'real-session'); assert.equal(dispatched.purpose, purpose);
    assert.equal(request.provider, PROVIDER); assert.equal(request.model, 'assigned'); assert.equal(request.maxTokens, 120);
  }
});
test('auxiliary routing never silently handles ordinary capped chat', async () => {
  let prepared = false;
  const stream = createBoundedAuxiliaryStream(resolveOptions({ auxiliaryProvider: 'approved', auxiliaryModel: 'm' }), { async prepareCall() { prepared = true; } });
  await assert.rejects(collect(stream({ purpose: 'chat', maxTokens: 120 })), { code: 'UNSUPPORTED_OPTION' });
  await assert.rejects(collect(stream({ purpose: 'compaction', maxTokens: 0 })), { code: 'UNSUPPORTED_OPTION' });
  assert.equal(prepared, false);
});
test('auxiliary preparation cannot remove or enlarge the cap', async () => {
  let dispatched = false;
  const stream = createBoundedAuxiliaryStream(resolveOptions({ auxiliaryProvider: 'approved', auxiliaryModel: 'm' }), { async prepareCall(config) { return { config: { ...config, maxTokens: 121 }, async *stream() { dispatched = true; } }; } });
  await assert.rejects(collect(stream({ purpose: 'session-title', maxTokens: 120 })), { code: 'INVALID_PREPARED_CALL' }); assert.equal(dispatched, false);
});
