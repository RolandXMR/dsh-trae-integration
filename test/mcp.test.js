import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolBridge } from '../src/mcp.js';

async function fixture(t, options) {
  const calls = [];
  const bridge = new ToolBridge([{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }], call => calls.push(call), options);
  const descriptor = await bridge.listen(); t.after(() => bridge.close());
  const request = async (method, params, extra = {}) => fetch(descriptor.url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${descriptor.token}`, ...extra }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return { bridge, descriptor, calls, request };
}
const tick = () => new Promise(resolve => setTimeout(resolve, 10));

test('MCP initialize/list advertise only DSH tool schemas', async t => {
  const f = await fixture(t);
  const initialized = await (await f.request('initialize', { protocolVersion: '2025-03-26' })).json();
  assert.equal(initialized.result.protocolVersion, '2025-03-26');
  assert.equal(initialized.result.capabilities.tools.listChanged, true);
  const list = await (await f.request('tools/list', {})).json(); assert.equal(list.result.tools[0].name, 'read'); assert.equal(list.result.tools[0].inputSchema.type, 'object');
});
test('unauthorized and cross-origin MCP requests are refused', async t => {
  const f = await fixture(t); assert.equal((await f.request('tools/list', {}, { Authorization: 'Bearer bad' })).status, 403);
  assert.equal((await f.request('tools/list', {}, { Origin: 'https://example.com' })).status, 403);
  assert.equal((await fetch(f.descriptor.url)).status, 403);
});
test('MCP tool calls wait for actual logged DSH results', async t => {
  const f = await fixture(t); const pending = f.request('tools/call', { name: 'read', arguments: { path: 'a' } });
  for (let i = 0; i < 50 && !f.calls.length; i++) await tick();
  const call = f.calls[0]; assert.equal(call.name, 'read'); assert.equal(call.arguments, '{"path":"a"}');
  f.bridge.markEmitted(call.id);
  assert.throws(() => f.bridge.deliver([{ role: 'tool', toolCallId: 'wrong', content: [] }]), { code: 'INVALID_REPLAY_STATE' });
  assert.equal(f.bridge.pending.size, 1);
  f.bridge.deliver([{ role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: 'Host changed this result.' }], isError: true }]);
  const response = await (await pending).json(); assert.equal(response.result.content[0].text, 'Host changed this result.'); assert.equal(response.result.isError, true);
});

test('compacted rebuild validation releases no old call and still rejects malformed results', async t => {
  const f = await fixture(t);
  const pending = f.request('tools/call', { name: 'read', arguments: {} });
  for (let i = 0; i < 50 && !f.calls.length; i++) await tick();
  const call = f.calls[0]; f.bridge.markEmitted(call.id);
  const result = { role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: 'Logged result' }] };
  f.bridge.deliver([result], { validateOnly: true });
  assert.equal(f.bridge.pending.size, 1);
  assert.throws(() => f.bridge.deliver([{ ...result, toolCallId: 'forged' }], { validateOnly: true }), { code: 'INVALID_REPLAY_STATE' });
  f.bridge.deliver([result]);
  assert.equal((await (await pending).json()).result.content[0].text, 'Logged result');
});
test('a disconnected SSE tool call signals loss and rejects result delivery', { timeout: 3000 }, async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  const disconnected = new Promise(resolve => { f.bridge.onDisconnect = resolve; });
  const pending = await fetch(f.descriptor.url, {
    method: 'POST', signal: controller.signal,
    headers: { Accept: 'text/event-stream', Authorization: `Bearer ${f.descriptor.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read' } }),
  });
  assert.equal(pending.status, 200);
  const call = f.calls[0];
  f.bridge.markEmitted(call.id);
  controller.abort();
  assert.equal(await disconnected, call.id);
  assert.throws(() => f.bridge.deliver([{ toolCallId: call.id, content: [] }]), { code: 'TRANSPORT' });
  assert.equal(f.calls.length, 1);
});
test('unknown tools and invalid argument shapes never produce host calls', async t => {
  const f = await fixture(t);
  for (const params of [{ name: 'other', arguments: {} }, { name: 'read', arguments: [] }]) {
    const response = await (await f.request('tools/call', params)).json(); assert.equal(response.error.code, -32602);
  }
  assert.equal(f.calls.length, 0);
});
test('malformed JSON and excessive body are bounded', async t => {
  const f = await fixture(t);
  const response = await fetch(f.descriptor.url, { method: 'POST', headers: { Authorization: `Bearer ${f.descriptor.token}` }, body: 'not JSON' });
  assert.equal(response.status, 400);
  f.bridge.maxFrameBytes = 10;
  const large = await f.request('tools/list', {}); assert.equal(large.status, 413);
});
const sseMessages = text => text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));

test('a parked SSE tool sends keepalives before returning one result', { timeout: 3000 }, async t => {
  const f = await fixture(t, { heartbeatMs: 10 });
  const response = await f.request('tools/call', { name: 'read' }, { Accept: 'application/json, text/event-stream' });
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let body = '';
  while (!body.includes('\n\n')) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    body += chunk.value;
  }
  assert.match(body, /^: keepalive\n\n/);
  assert.deepEqual(sseMessages(body), []);

  assert.equal(f.calls.length, 1);
  const call = f.calls[0];
  f.bridge.markEmitted(call.id);
  const content = [{ type: 'text', text: 'Tool completed.' }];
  f.bridge.deliver([{ toolCallId: call.id, content }]);
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) body += chunk.value;
  assert.deepEqual(sseMessages(body), [{ jsonrpc: '2.0', id: 1, result: { content } }]);
  assert.equal(f.calls.length, 1);
  assert.equal(f.bridge.pending.size, 0);
});

test('revised schemas notify on held SSE call before real result plus tagged context', { timeout: 3000 }, async t => {
  const f = await fixture(t);
  const pending = await f.request('tools/call', { name: 'read', arguments: {} }, { Accept: 'application/json, text/event-stream' });
  assert.match(pending.headers.get('content-type'), /text\/event-stream/);
  for (let i = 0; i < 50 && !f.calls.length; i++) await tick();
  const call = f.calls[0]; f.bridge.markEmitted(call.id);
  const tools = [{ name: 'search', description: 'New skill tool', parameters: { type: 'object', properties: { q: { type: 'string' } } } }];
  const context = { protocol: 'dsh-trae-continuation/v1', system: 'Updated system', context: [{ role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: 'Clock reminder.' }] }], tools };
  const result = { role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: 'Real result, byte for byte.' }], isError: true };
  f.bridge.deliver([result], { tools, context });
  const messages = sseMessages(await pending.text());
  assert.equal(messages.length, 2); assert.equal(messages[0].method, 'notifications/tools/list_changed');
  assert.deepEqual(messages[1].result.content[0], result.content[0]); assert.equal(messages[1].result.isError, true);
  assert.match(messages[1].result.content[1].text, /^\[dsh-trae-continuation\/v1\]/);
  assert.equal(JSON.parse(messages[1].result.content[1].text.split('\n')[1]).context[0].source.kind, 'time-context');
  assert.deepEqual((await (await f.request('tools/list')).json()).result.tools, tools.map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.parameters })));
  assert.equal((await (await f.request('tools/call', { name: 'read', arguments: {} })).json()).error.code, -32602);
  assert.equal(f.calls.length, 1);
});
test('GET SSE carries one schema notification, not a broadcast', { timeout: 3000 }, async t => {
  const f = await fixture(t); const controller = new AbortController();
  const open = () => fetch(f.descriptor.url, { signal: controller.signal, headers: { Accept: 'text/event-stream', Authorization: `Bearer ${f.descriptor.token}` } });
  const stream = await open(); const second = await open();
  t.after(() => controller.abort()); assert.equal(stream.status, 200); assert.equal(second.status, 200);
  const writes = [0, 0];
  [...f.bridge.notifications].forEach((response, index) => { const write = response.write.bind(response); response.write = (...args) => { writes[index]++; return write(...args); }; });
  const reader = stream.body.getReader(); const next = reader.read();
  const pending = f.request('tools/call', { name: 'read', arguments: {} });
  for (let i = 0; i < 50 && !f.calls.length; i++) await tick();
  f.bridge.markEmitted(f.calls[0].id);
  f.bridge.deliver([{ toolCallId: f.calls[0].id, content: [] }], { tools: [] }); await pending;
  assert.equal(sseMessages(new TextDecoder().decode((await next).value))[0].method, 'notifications/tools/list_changed');
  assert.deepEqual(writes, [1, 0]); assert.equal(f.bridge.notifications.size, 2); controller.abort();
});
test('schema changes fail safely without a notification channel', { timeout: 3000 }, async t => {
  const f = await fixture(t); const pending = f.request('tools/call', { name: 'read', arguments: {} });
  for (let i = 0; i < 50 && !f.calls.length; i++) await tick();
  f.bridge.markEmitted(f.calls[0].id);
  assert.throws(() => f.bridge.deliver([{ toolCallId: f.calls[0].id, content: [] }], { tools: [] }), { code: 'UNSUPPORTED_OPTION' });
  assert.equal(f.bridge.tools[0].name, 'read'); assert.equal(f.bridge.pending.size, 1);
  f.bridge.deliver([{ toolCallId: f.calls[0].id, content: [] }]); await pending;
});
test('invalid results/schema/context bytes publish nothing and release no calls', { timeout: 3000 }, async t => {
  const f = await fixture(t); const pending = await f.request('tools/call', { name: 'read', arguments: {} }, { Accept: 'text/event-stream, application/json' });
  for (let i = 0; i < 50 && !f.calls.length; i++) await tick();
  const id = f.calls[0].id; f.bridge.markEmitted(id);
  const result = { toolCallId: id, content: [{ type: 'text', text: 'Result.' }] };
  assert.throws(() => f.bridge.deliver([result, result], { tools: [] }), { code: 'INVALID_REPLAY_STATE' });
  assert.throws(() => f.bridge.deliver([result], { tools: [{ name: 'broken' }] }), { code: 'INVALID_REQUEST' });
  assert.throws(() => f.bridge.deliver([{ ...result, source: { kind: 'tool', callId: 'forged' } }], { tools: [] }), { code: 'INVALID_REPLAY_STATE' });
  f.bridge.maxFrameBytes = 100;
  assert.throws(() => f.bridge.deliver([result], { tools: [], context: { text: 'x'.repeat(200) } }), { code: 'INVALID_REQUEST' });
  assert.equal(f.bridge.tools[0].name, 'read'); assert.equal(f.bridge.pending.size, 1);
  f.bridge.maxFrameBytes = 8 * 1024 * 1024; f.bridge.deliver([result]);
  assert.equal(sseMessages(await pending.text()).length, 1);
});

test('all tool results validate before any is released', async t => {
  const f = await fixture(t);
  const pending = f.request('tools/call', { name: 'read', arguments: {} });
  for (let i = 0; i < 50 && !f.calls.length; i++) await tick();
  f.bridge.markEmitted(f.calls[0].id);
  assert.throws(() => f.bridge.deliver([{ toolCallId: f.calls[0].id, content: [{ type: 'image' }] }]), { code: 'UNSUPPORTED_CONTENT' });
  assert.equal(f.bridge.pending.size, 1);
  f.bridge.deliver([{ toolCallId: f.calls[0].id, content: [] }]); await pending;
});
test('image tool results and continuation context images become MCP image content', async t => {
  const f = await fixture(t);
  const pending = f.request('tools/call', { name: 'read', arguments: {} });
  for (let i = 0; i < 50 && !f.calls.length; i++) await tick();
  const call = f.calls[0]; f.bridge.markEmitted(call.id);
  const ref = { attachmentId: 'sha256:img', mediaType: 'image/png', bytes: 3, width: 2, height: 2, name: 'pic.png' };
  const version = { data: Uint8Array.from([1, 2, 3]), mediaType: 'image/png', width: 2, height: 2, bytes: 3 };
  const result = { role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: 'result' }, { type: 'image', attachment: ref }] };
  const context = { protocol: 'dsh-trae-continuation/v1', context: [] };
  f.bridge.deliver([result], { images: new Map([[ref.attachmentId, version]]), context, contextImages: [{ type: 'image', data: 'BAUG', mimeType: 'image/jpeg' }] });
  const response = await (await pending).json();
  assert.equal(response.result.content.length, 4);
  assert.deepEqual(response.result.content[0], { type: 'text', text: 'result' });
  assert.deepEqual(response.result.content[1], { type: 'image', data: 'AQID', mimeType: 'image/png' });
  assert.match(response.result.content[2].text, /^\[dsh-trae-continuation\/v1\]/u);
  assert.deepEqual(response.result.content[3], { type: 'image', data: 'BAUG', mimeType: 'image/jpeg' });
});
