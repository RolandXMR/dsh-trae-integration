import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { getEventListeners } from 'node:events';
import { JsonRpcPeer } from '../src/rpc.js';

function manual(t, options = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const frames = [];
  let text = '';
  output.on('data', (chunk) => {
    text += chunk.toString('utf8');
    let newline;
    while ((newline = text.indexOf('\n')) >= 0) {
      frames.push(JSON.parse(text.slice(0, newline)));
      text = text.slice(newline + 1);
    }
  });
  const peer = new JsonRpcPeer({ input, output, timeoutMs: 1000, ...options });
  t.after(() => peer.close());
  return { peer, input, output, frames };
}

function pair(t, leftOptions = {}, rightOptions = {}) {
  const leftToRight = new PassThrough();
  const rightToLeft = new PassThrough();
  const left = new JsonRpcPeer({ input: rightToLeft, output: leftToRight, timeoutMs: 1000, ...leftOptions });
  const right = new JsonRpcPeer({ input: leftToRight, output: rightToLeft, timeoutMs: 1000, ...rightOptions });
  t.after(() => { left.close(); right.close(); });
  return { left, right };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
function code(expected) {
  return (error) => error.code === expected && !error.message.includes('SECRET');
}

function reply(input, id, result) {
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

test('round-trips concurrent requests and routes notifications', async (t) => {
  const notifications = [];
  const { left, right } = pair(t, {}, {
    onRequest: async (method, params) => ({ method, ...params }),
    onNotification: (method, params) => notifications.push({ method, params }),
  });
  assert.deepEqual(await Promise.all([
    left.request('one', { value: 1 }),
    left.request('two', { value: 2 }),
  ]), [{ method: 'one', value: 1 }, { method: 'two', value: 2 }]);
  left.notify('event', { ok: true });
  assert.deepEqual(notifications, [{ method: 'event', params: { ok: true } }]);
  assert.equal(left.pending.size, 0);
  assert.equal(right.closed, false);
});

test('preserves UTF-8 fragmented at every byte and CRLF framing', async (t) => {
  const { peer, input, frames } = manual(t);
  const result = peer.request('unicode', {});
  const bytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: frames[0].id, result: '你好 🦄 café' }) + '\r\n');
  for (const byte of bytes) input.write(Buffer.from([byte]));
  assert.equal(await result, '你好 🦄 café');
});

test('processes multiple response frames in one chunk', async (t) => {
  const { peer, input, frames } = manual(t);
  const one = peer.request('one', {});
  const two = peer.request('two', {});
  input.write(frames.map(({ id }) => JSON.stringify({ jsonrpc: '2.0', id, result: id }) + '\n').join(''));
  assert.deepEqual(await Promise.all([one, two]), [1, 2]);
});

test('supports reverse RPC while an outbound request is pending', async (t) => {
  let right;
  const result = pair(t, {
    onRequest: async (method, params) => ({ method, result: params.value * 2 }),
  }, {
    onRequest: async () => right.request('permission', { value: 21 }),
  });
  right = result.right;
  assert.deepEqual(await result.left.request('prompt', {}), { method: 'permission', result: 42 });
});

test('handler failure emits a sanitized RPC error and keeps connection usable', async (t) => {
  const { left } = pair(t, {}, { onRequest: async (method) => {
    if (method === 'fail') throw new Error('SECRET token');
    return { ok: true };
  } });
  await assert.rejects(left.request('fail', {}), (error) => code('INVALID_RESPONSE')(error) && error.rpcCode === -32603);
  assert.deepEqual(await left.request('ok', {}), { ok: true });
});

test('missing handler replies method-not-found and undefined result becomes null', async (t) => {
  const missing = pair(t);
  await assert.rejects(missing.left.request('missing', {}), (error) => error.rpcCode === -32601);
  const empty = pair(t, {}, { onRequest: () => undefined });
  assert.equal(await empty.left.request('empty', {}), null);
});

test('malformed JSON rejects every pending request without raw payload', async (t) => {
  const { peer, input } = manual(t);
  const a = assert.rejects(peer.request('one', {}), code('INVALID_RESPONSE'));
  const b = assert.rejects(peer.request('two', {}), code('INVALID_RESPONSE'));
  input.write('SECRET malformed\n');
  await Promise.all([a, b]);
  assert.equal(peer.closed, true);
  assert.equal(peer.pending.size, 0);
});

test('rejects invalid UTF-8, blank frames, arrays and invalid envelopes', async (t) => {
  const badFrames = [
    Buffer.from([0xff, 10]), '\n', '[]\n',
    '{"jsonrpc":"1.0","id":1,"result":null}\n',
    '{"jsonrpc":"2.0","id":1,"result":null,"error":{"code":1,"message":"SECRET"}}\n',
    '{"jsonrpc":"2.0","id":1,"error":{"code":"SECRET","message":"SECRET"}}\n',
    '{"jsonrpc":"2.0","method":3}\n',
    '{"jsonrpc":"2.0","method":"x","params":null}\n',
  ];
  for (const frame of badFrames) {
    const { peer, input } = manual(t);
    const rejected = assert.rejects(peer.request('x', {}), code('INVALID_RESPONSE'));
    input.write(frame);
    await rejected;
    assert.equal(peer.closed, true);
  }
});

test('bounds incomplete and complete incoming lines by UTF-8 bytes', async (t) => {
  for (const suffix of ['', '\n']) {
    const { peer, input } = manual(t, { maxFrameBytes: 64 });
    const rejected = assert.rejects(peer.request('x', {}), code('INVALID_RESPONSE'));
    input.write('界'.repeat(22) + suffix);
    await rejected;
    assert.equal(peer.closed, true);
  }
});

test('enforces exact byte limit with fragmented valid input', async (t) => {
  const frame = JSON.stringify({ jsonrpc: '2.0', id: 1, result: '😀'.repeat(20) });
  const { peer, input } = manual(t, { maxFrameBytes: Buffer.byteLength(frame) });
  const pending = peer.request('x', {});
  for (const byte of Buffer.from(frame + '\n')) input.write(Buffer.from([byte]));
  assert.equal(await pending, '😀'.repeat(20));
});

test('sanitizes remote RPC errors, dropping message and data', async (t) => {
  const { peer, input, frames } = manual(t);
  const rejected = assert.rejects(peer.request('x', {}), (error) => {
    assert.equal(error.code, 'INVALID_RESPONSE');
    assert.equal(error.rpcCode, -32000);
    assert.equal(error.data, undefined);
    return !JSON.stringify(error).includes('SECRET') && !error.message.includes('SECRET');
  });
  input.write(JSON.stringify({ jsonrpc: '2.0', id: frames[0].id,
    error: { code: -32000, message: 'SECRET', data: { token: 'SECRET' } } }) + '\n');
  await rejected;
  assert.equal(peer.closed, false);
});

test('keeps only a bounded machine reason from a remote RPC error', async (t) => {
  const { peer, input, frames } = manual(t);
  const reasons = [];
  for (const data of [{ input_error_code: 'input_too_large', max_chars: 1048576 }, { input_error_code: 'SECRET value' }, 'input_too_large']) {
    const pending = peer.request('x', {}).catch(error => reasons.push(error.rpcReason));
    input.write(JSON.stringify({ jsonrpc: '2.0', id: frames.at(-1).id, error: { code: -32602, message: 'SECRET', data } }) + '\n');
    await pending;
  }
  assert.deepEqual(reasons, ['input_too_large', undefined, undefined]);
  const reported = peer.request('session/prompt', {}).catch(error => error);
  input.write(JSON.stringify({ jsonrpc: '2.0', id: frames.at(-1).id,
    error: { code: -32000, message: 'Context window exceeded: SECRET' } }) + '\n');
  const error = await reported;
  assert.equal(error.contextOverflow, true);
  assert.doesNotMatch(error.message, /SECRET/u);
});

test('timeout cleans pending state and signal listeners; late reply is ignored', async (t) => {
  const { peer, input, frames } = manual(t);
  const controller = new AbortController();
  await assert.rejects(peer.request('slow', {}, { timeoutMs: 10, signal: controller.signal }), code('TIMEOUT'));
  assert.equal(peer.pending.size, 0);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  reply(input, frames[0].id, 'late');
  assert.equal(peer.closed, false);
  const next = peer.request('next', {});
  reply(input, frames[1].id, 'ok');
  assert.equal(await next, 'ok');
});

test('abort rejects locally, removes listeners and does not invent cancellation RPC', async (t) => {
  const { peer, input, frames } = manual(t);
  const controller = new AbortController();
  const rejected = assert.rejects(peer.request('pending', {}, { signal: controller.signal }), code('ABORTED'));
  controller.abort(new Error('SECRET'));
  await rejected;
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.equal(peer.pending.size, 0);
  assert.equal(frames.length, 1);
  reply(input, frames[0].id, 'late');
  peer.notify('session/cancel', { sessionId: 's' });
  assert.deepEqual(frames[1], { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's' } });
  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  await assert.rejects(peer.request('never-send', {}, { signal: alreadyAborted.signal }), code('ABORTED'));
  assert.equal(frames.length, 2);
});

test('success and close also remove AbortSignal listeners', async (t) => {
  const { peer, input, frames } = manual(t);
  const first = new AbortController();
  const pending = peer.request('ok', {}, { signal: first.signal });
  reply(input, frames[0].id, {});
  await pending;
  assert.equal(getEventListeners(first.signal, 'abort').length, 0);
  const second = new AbortController();
  const rejected = assert.rejects(peer.request('wait', {}, { signal: second.signal }), code('TRANSPORT'));
  peer.close(new Error('SECRET'));
  await rejected;
  assert.equal(getEventListeners(second.signal, 'abort').length, 0);
  assert.equal(input.listenerCount('data'), 0);
});

test('unexpected EOF, stream error and output finish reject outstanding calls', async (t) => {
  const cases = [
    ({ input }) => input.end(),
    ({ input }) => input.destroy(new Error('SECRET')),
    ({ output }) => output.end(),
  ];
  for (const end of cases) {
    const transport = manual(t);
    const rejected = assert.rejects(transport.peer.request('wait', {}), code('TRANSPORT'));
    end(transport);
    await rejected;
    assert.equal(transport.peer.closed, true);
  }
});

test('absorbs simultaneous stream failures and removes error sinks after close', async (t) => {
  const { peer, input, output } = manual(t);
  const rejected = assert.rejects(peer.request('wait', {}), code('TRANSPORT'));
  input.destroy(new Error('SECRET input'));
  output.destroy(new Error('SECRET output'));
  await rejected;
  await tick();
  assert.equal(input.listenerCount('error'), 0);
  assert.equal(output.listenerCount('error'), 0);
});

test('explicit close is idempotent and future operations fail', async (t) => {
  const { peer } = manual(t);
  peer.close();
  peer.close();
  await assert.rejects(peer.request('x', {}), code('TRANSPORT'));
  assert.throws(() => peer.notify('x', {}), code('TRANSPORT'));
});

test('bounds pending requests without closing healthy transport', async (t) => {
  const { peer, input, frames } = manual(t, { maxPendingRequests: 1 });
  const first = peer.request('first', {});
  await assert.rejects(peer.request('second', {}), code('TRANSPORT'));
  assert.equal(frames.length, 1);
  reply(input, frames[0].id, true);
  assert.equal(await first, true);
  assert.equal(peer.closed, false);
});

test('rejects invalid outbound params, oversized frames and circular serialization', async (t) => {
  const { peer, frames } = manual(t, { maxFrameBytes: 64 });
  const circular = {};
  circular.self = circular;
  await assert.rejects(peer.request('x', circular), code('INVALID_RESPONSE'));
  await assert.rejects(peer.request('x', { text: '界'.repeat(100) }), code('INVALID_RESPONSE'));
  await assert.rejects(peer.request('', {}), code('INVALID_RESPONSE'));
  await assert.rejects(peer.request('x', {}, { timeoutMs: 0 }), code('INVALID_RESPONSE'));
  assert.throws(() => peer.notify('x', 'SECRET'), code('INVALID_RESPONSE'));
  assert.equal(peer.pending.size, 0);
  assert.equal(peer.closed, false);
  assert.equal(frames.length, 0);
});

test('honors backpressure and does not retransmit an accepted frame', async (t) => {
  const input = new PassThrough();
  const writes = [];
  const callbacks = [];
  const output = new Writable({ highWaterMark: 1, write(chunk, _encoding, callback) {
    writes.push(chunk.toString());
    callbacks.push(callback);
  } });
  const peer = new JsonRpcPeer({ input, output });
  t.after(() => peer.close());
  peer.notify('a', {});
  peer.notify('b', {});
  assert.equal(writes.length, 1);
  callbacks.shift()();
  await tick();
  assert.equal(writes.length, 2);
  callbacks.shift()();
  await tick();
  assert.deepEqual(writes.map((x) => JSON.parse(x).method), ['a', 'b']);
});

test('abort and timeout discard requests still queued behind backpressure', async (t) => {
  for (const mode of ['abort', 'timeout']) {
    const input = new PassThrough();
    const writes = [];
    const callbacks = [];
    const output = new Writable({ highWaterMark: 1, write(chunk, _encoding, callback) {
      writes.push(JSON.parse(chunk.toString()));
      callbacks.push(callback);
    } });
    const peer = new JsonRpcPeer({ input, output });
    t.after(() => peer.close());
    peer.notify('block', {});
    const controller = new AbortController();
    const pending = peer.request('must-not-send', {}, { signal: controller.signal, timeoutMs: 10 });
    const rejected = assert.rejects(pending, code(mode === 'abort' ? 'ABORTED' : 'TIMEOUT'));
    if (mode === 'abort') controller.abort();
    await rejected;
    assert.equal(peer.queue.length, 0);
    assert.equal(peer.queuedBytes, 0);
    callbacks.shift()();
    await tick();
    assert.deepEqual(writes.map((frame) => frame.method), ['block']);
  }
});

test('bounds queued frames and outbound buffered bytes', async (t) => {
  for (const options of [{ maxQueuedFrames: 1 }, { maxOutboundBytes: 85 }]) {
    const input = new PassThrough();
    const output = new Writable({ highWaterMark: 1, write(_chunk, _encoding, _callback) {} });
    const peer = new JsonRpcPeer({ input, output, ...options });
    t.after(() => peer.close());
    peer.notify('a', {});
    if (options.maxQueuedFrames) peer.notify('b', {});
    assert.throws(() => peer.notify('c', {}), code('TRANSPORT'));
    assert.equal(peer.closed, true);
    assert.equal(peer.queue.length, 0);
  }
});

test('absorbs synchronous and async notification-handler failures', async (t) => {
  for (const onNotification of [() => { throw new Error('SECRET'); }, async () => { throw new Error('SECRET'); }]) {
    const { peer, input } = manual(t, { onNotification });
    const rejected = assert.rejects(peer.request('wait', {}), code('TRANSPORT'));
    input.write('{"jsonrpc":"2.0","method":"event"}\n');
    await rejected;
    await tick();
    assert.equal(peer.closed, true);
  }
});

test('rejects duplicate active inbound IDs and bounds reverse RPC concurrency', async (t) => {
  for (const secondId of [1, 2]) {
    const { peer, input } = manual(t, { maxPendingRequests: 1, onRequest: () => new Promise(() => {}) });
    const rejected = assert.rejects(peer.request('wait', {}), code('INVALID_RESPONSE'));
    input.write(`{"jsonrpc":"2.0","id":1,"method":"hold"}\n{"jsonrpc":"2.0","id":${secondId},"method":"hold"}\n`);
    await rejected;
    assert.equal(peer.closed, true);
  }
});
