import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createAdapterClass } from '../src/adapter.js';
import { AcpConnection } from '../src/acp.js';
import { PROVIDER, resolveOptions } from '../src/options.js';
import { failure } from '../src/process.js';

const options = resolveOptions({ cliPath: '/test/traecli', cliHome: '/test/trae-home' });
const grant = { kind: 'grant', payload: { version: 1, mode: 'cn-enterprise-browser', configuredCliPath: options.cliPath, cliPath: options.cliPath, cliHome: options.cliHome, loginBaseURL: '' } };
const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
const assistant = content => ({ role: 'assistant', source: { kind: 'model', provider: PROVIDER, model: 'assigned' }, content });
const request = overrides => ({ provider: PROVIDER, model: 'assigned', sessionId: 'session-1', messages: [user('hello')], ...overrides });
const tick = () => new Promise(resolve => setImmediate(resolve));
const collect = async stream => { const chunks = []; for await (const chunk of stream) chunks.push(chunk); return chunks; };
const toolSchema = [{ name: 'read', description: 'Read', parameters: { type: 'object' } }];

// No process, filesystem, account access or paid generation: expose each native prompt explicitly.
function fixture() {
  const connections = []; const bridges = [];
  const Adapter = createAdapterClass(class {});
  const adapter = new Adapter(options, async () => grant, {
    prepareHome: async () => {}, executablePath: async () => options.cliPath,
    makeBridge: (tools, onCall) => {
      const bridge = { tools: structuredClone(tools ?? []), closed: false, delivered: 0,
        async listen() { return { url: 'http://127.0.0.1:1/mcp', token: 'fixture-only' }; },
        call() { onCall({ type: 'tool', id: 'call-0', name: 'read', arguments: '{}' }); },
        markEmitted() {}, deliver() { this.delivered++; }, close() { this.closed = true; },
      }; bridges.push(bridge); return bridge;
    },
    open: async (_file, _options, handlers) => {
      const sessionId = `native-${connections.length + 1}`;
      const connection = { closed: false, closeCount: 0, prompts: [],
        initialize: { agentCapabilities: { mcpCapabilities: { http: true } } },
        async newSession() { return { sessionId, models: { currentModelId: 'assigned', availableModels: [{ modelId: 'assigned', name: 'Assigned' }] } }; },
        peer: { closed: false, notify() {}, request(method, params) {
          assert.equal(method, 'session/prompt'); connection.prompts.push(params);
          return new Promise((resolve, reject) => { connection.finish = resolve; connection.reject = reject; });
        } },
        emit(text) { handlers.notification('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } }); },
        close(error = failure('Native stream ended.', 'STREAM_CLOSED')) {
          if (this.closed) return; this.closed = true; this.peer.closed = true; this.closeCount++;
          handlers.closed?.(error); this.reject?.(error);
        },
      }; connections.push(connection); return connection;
    },
  });
  return { adapter, connections, bridges };
}

async function start(f, call = request()) {
  const stream = f.adapter.stream(call); const first = stream.next(); await tick();
  return { stream, first, connection: f.connections.at(-1) };
}
async function complete(step, usage) {
  step.connection.emit('Done.'); step.connection.finish({ stopReason: 'end_turn', ...(usage ? { usage } : {}) });
  return [(await step.first).value, ...await collect(step.stream)];
}
const blocks = chunks => chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block);
const assertClean = f => { assert.equal(f.adapter.runs.size, 0); assert.equal(f.adapter.sessions.size, 0); assert.equal(f.adapter.busy.size, 0); };

test('queued completion followed by native close never retains or poisons the next task', async t => {
  for (const pause of ['buffered', 'block-end', 'usage']) await t.test(pause, async () => {
    const f = fixture(); t.after(() => f.adapter.dispose());
    const call = request(); const step = await start(f, call);
    step.connection.emit('Done.'); step.connection.finish({ stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2 } });
    const chunks = [(await step.first).value];
    if (pause !== 'buffered') {
      while (chunks.at(-1).type !== pause) chunks.push((await step.stream.next()).value);
    }
    step.connection.close(); chunks.push(...await collect(step.stream));
    assert.equal(chunks.at(-1).reason.kind, 'stop'); assertClean(f);
    const nextCall = request({ messages: [...call.messages, assistant(blocks(chunks)), user('new explicit task')] });
    const next = await start(f, nextCall);
    assert.equal(f.connections.length, 2); assert.equal(step.connection.prompts.length, 1);
    const result = await complete(next); assert.equal(result.at(-1).reason.kind, 'stop');
    assert.equal(f.adapter.runs.size, 0); assert.equal(f.adapter.sessions.size, 1);
  });
});

test('a dead idle layer is discarded before reuse and a fresh explicit task is rebuilt', async t => {
  for (const layer of ['run', 'connection', 'peer', 'bridge']) await t.test(layer, async () => {
    const f = fixture(); t.after(() => f.adapter.dispose());
    const call = request(); const step = await start(f, call); const chunks = await complete(step);
    const idle = f.adapter.sessions.get(call.sessionId);
    if (layer === 'run') idle.closed = true;
    if (layer === 'connection') step.connection.closed = true;
    if (layer === 'peer') step.connection.peer.closed = true;
    if (layer === 'bridge') f.bridges[0].closed = true;
    const next = await start(f, request({ messages: [...call.messages, assistant(blocks(chunks)), user('new task')] }));
    assert.equal(f.connections.length, 2); assert.equal(step.connection.prompts.length, 1);
    assert.equal((await complete(next)).at(-1).reason.kind, 'stop');
    assert.equal(f.adapter.runs.size, 0); assert.equal(f.adapter.sessions.size, 1);
  });
});

test('repeat close cleans stale ownership but cannot remove a replacement run', async t => {
  const f = fixture(); t.after(() => f.adapter.dispose());
  const step = await start(f); const run = f.adapter.runs.get('session-1');
  step.connection.close(); await step.first; await collect(step.stream); assertClean(f);
  f.adapter.runs.set('session-1', run); f.adapter.sessions.set('session-1', run); run.close(); assertClean(f);
  const replacement = {}; f.adapter.runs.set('session-1', replacement); f.adapter.sessions.set('session-1', replacement);
  run.close(); assert.equal(f.adapter.runs.get('session-1'), replacement); assert.equal(f.adapter.sessions.get('session-1'), replacement);
  assert.equal(step.connection.closeCount, 1); f.adapter.runs.clear(); f.adapter.sessions.clear();
});

test('shared invalidation and disposal report lifecycle causes once for both active streams', async t => {
  for (const [action, code] of [['invalidate', 'AUTH_CHANGED'], ['dispose', 'REGISTRATION_DISPOSED']]) await t.test(action, async () => {
    const f = fixture(); t.after(() => f.adapter.dispose());
    const streams = ['u1', 'u2'].map(sessionId => f.adapter.stream(request({ sessionId })));
    const pending = streams.map(stream => stream.next()); await tick(); assert.equal(f.adapter.runs.size, 2);
    f.adapter[action]();
    for (let i = 0; i < streams.length; i++) {
      const chunks = [(await pending[i]).value, ...await collect(streams[i])];
      assert.equal(chunks.filter(chunk => chunk.type === 'finish').length, 1);
      assert.equal(chunks.at(-1).reason.failure.code, code);
      assert.doesNotMatch(chunks.at(-1).reason.failure.message, /CLI closed its stream/u);
    }
    assertClean(f); assert.deepEqual(f.connections.map(connection => connection.closeCount), [1, 1]);
  });
});

test('invalidation while a valid completion is paused cannot re-cache the old account', async t => {
  for (const action of ['invalidate', 'dispose']) await t.test(action, async () => {
    const f = fixture(); t.after(() => f.adapter.dispose()); const step = await start(f);
    step.connection.emit('Done.'); step.connection.finish({ stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2 } });
    const chunks = [(await step.first).value];
    while (chunks.at(-1).type !== 'usage') chunks.push((await step.stream.next()).value);
    f.adapter[action](); chunks.push(...await collect(step.stream));
    assert.equal(chunks.at(-1).reason.failure.code, action === 'dispose' ? 'REGISTRATION_DISPOSED' : 'AUTH_CHANGED');
    assert.equal(chunks.filter(chunk => chunk.type === 'finish').length, 1); assertClean(f);
  });
});

test('caller abort during completion cannot retain the cancelled native session', async t => {
  const f = fixture(); t.after(() => f.adapter.dispose()); const controller = new AbortController();
  const step = await start(f, request({ signal: controller.signal }));
  step.connection.emit('Done.'); step.connection.finish({ stopReason: 'end_turn' });
  const chunks = [(await step.first).value];
  while (chunks.at(-1).type !== 'block-end') chunks.push((await step.stream.next()).value);
  controller.abort(); chunks.push(...await collect(step.stream));
  assert.equal(chunks.at(-1).reason.kind, 'aborted'); assertClean(f);
});

test('a disconnected parked tool is never delivered or automatically replayed', async t => {
  for (const halfClosed of [false, true]) await t.test(`halfClosed=${halfClosed}`, async () => {
    const f = fixture(); t.after(() => f.adapter.dispose()); const call = request({ tools: toolSchema });
    const step = await start(f, call); f.bridges[0].call();
    const chunks = [(await step.first).value, ...await collect(step.stream)]; assert.equal(chunks.at(-1).reason.kind, 'tool-calls');
    if (halfClosed) step.connection.peer.closed = true; else step.connection.close();
    const resumed = request({ tools: toolSchema, messages: [...call.messages, assistant(blocks(chunks)), { role: 'tool', toolCallId: 'call-0', content: [] }] });
    for (let retry = 0; retry < 2; retry++) {
      const failed = await collect(f.adapter.stream(resumed)); assert.equal(failed.at(-1).reason.failure.code, 'INVALID_REPLAY_STATE');
      assert.equal(f.connections.length, 1); assert.equal(f.bridges[0].delivered, 0); assertClean(f);
    }
  });
});

test('completed idle expiry removes the session and does not replay its prompt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(); t.after(() => f.adapter.dispose()); const step = await start(f); await complete(step);
  t.mock.timers.tick(options.parkedTimeoutMs); assertClean(f);
  assert.equal(step.connection.closeCount, 1); assert.equal(step.connection.prompts.length, 1);
});

test('invalidation during grant, home or connection initialization retains its actual cause', async t => {
  for (const action of ['invalidate', 'dispose']) for (const phase of ['grant', 'home', 'open']) {
    await t.test(`${action}/${phase}`, async () => {
      const f = fixture(); t.after(() => f.adapter.dispose()); let release;
      const wait = () => new Promise(resolve => { release = resolve; });
      if (phase === 'grant') f.adapter.readGrant = async () => { await wait(); return grant; };
      if (phase === 'home') f.adapter.ensureHome = wait;
      if (phase === 'open') {
        const open = f.adapter.open; f.adapter.open = async (...args) => { await wait(); return open(...args); };
      }
      const result = collect(f.adapter.stream(request())); await tick(); assert.ok(release);
      f.adapter[action](); release(); const chunks = await result;
      assert.equal(chunks.at(-1).reason.failure.code, action === 'dispose' ? 'REGISTRATION_DISPOSED' : 'AUTH_CHANGED');
      assert.equal(chunks.filter(chunk => chunk.type === 'finish').length, 1); assertClean(f);
      assert.ok(f.connections.every(connection => connection.closed && connection.prompts.length === 0));
    });
  }
});

test('real ACP peer EOF removes active, parked and completed adapter ownership', async t => {
  for (const stage of ['active', 'parked', 'idle']) await t.test(stage, async () => {
    const f = fixture(); t.after(() => f.adapter.dispose()); const children = [];
    f.adapter.open = async (_file, settings, handlers) => {
      const sessionId = `wire-${children.length}`;
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stdin: new PassThrough(), stderr: new PassThrough() });
      let promptId; const prompts = [];
      child.stdin.on('data', bytes => {
        for (const line of bytes.toString().trim().split('\n')) {
          const message = JSON.parse(line);
          if (message.method === 'session/new') child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { sessionId, models: { currentModelId: 'assigned', availableModels: [{ modelId: 'assigned', name: 'Assigned' }] } } }) + '\n');
          else if (message.method === 'session/prompt') { promptId = message.id; prompts.push(message); }
          else assert.equal(message.method, 'session/cancel');
        }
      });
      const connection = new AcpConnection(child, settings, handlers);
      connection.initialize = { agentCapabilities: { mcpCapabilities: { http: true } } };
      connection.emit = text => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } }) + '\n');
      connection.finish = result => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: promptId, result }) + '\n');
      connection.prompts = prompts; f.connections.push(connection); children.push(child); return connection;
    };
    const call = request({ ...(stage === 'parked' ? { tools: toolSchema } : {}) }); const step = await start(f, call);
    let chunks;
    if (stage === 'idle') chunks = await complete(step);
    if (stage === 'parked') { f.bridges[0].call(); chunks = [(await step.first).value, ...await collect(step.stream)]; }
    children[0].stdout.end(); await tick();
    assert.equal(step.connection.closed, true); assert.equal(step.connection.peer.closed, true);
    assert.equal(step.connection.closeReason.code, 'STREAM_CLOSED');
    if (stage === 'active') {
      chunks = [(await step.first).value, ...await collect(step.stream)];
      assert.equal(chunks.at(-1).reason.failure.code, 'STREAM_CLOSED');
      assert.equal(chunks.filter(chunk => chunk.type === 'finish').length, 1);
    }
    assertClean(f); assert.equal(step.connection.prompts.length, 1);
    if (stage === 'parked') {
      const resumed = request({ tools: toolSchema, messages: [...call.messages, assistant(blocks(chunks)), { role: 'tool', toolCallId: 'call-0', content: [] }] });
      assert.equal((await collect(f.adapter.stream(resumed))).at(-1).reason.failure.code, 'INVALID_REPLAY_STATE');
      assert.equal(children.length, 1); assert.equal(f.bridges[0].delivered, 0);
    }
    if (stage === 'idle') {
      const next = await start(f, request({ messages: [...call.messages, assistant(blocks(chunks)), user('next explicit task')] }));
      assert.equal(children.length, 2); assert.equal((await complete(next)).at(-1).reason.kind, 'stop');
    }
  });
});

test('closed bridge startup cannot replace authorization or disposal with STREAM_CLOSED', async t => {
  for (const action of ['invalidate', 'dispose']) await t.test(action, async () => {
    const f = fixture(); t.after(() => f.adapter.dispose()); let release;
    f.adapter.makeBridge = () => {
      const bridge = { closed: false, tools: toolSchema, close() { this.closed = true; }, async listen() {
        await new Promise(resolve => { release = resolve; });
        assert.equal(this.closed, true); throw failure('Bridge closed during startup.', 'STREAM_CLOSED');
      } }; f.bridges.push(bridge); return bridge;
    };
    const result = collect(f.adapter.stream(request({ tools: toolSchema }))); await tick(); assert.ok(release);
    f.adapter[action](); release(); const chunks = await result;
    assert.equal(chunks.at(-1).reason.failure.code, action === 'dispose' ? 'REGISTRATION_DISPOSED' : 'AUTH_CHANGED');
    assert.equal(f.connections.length, 0); assertClean(f);
  });
});

test('late sign-in invalidation cannot replace a terminal disposal cause', async t => {
  for (const phase of ['grant', 'home', 'open']) await t.test(phase, async () => {
    const f = fixture(); t.after(() => f.adapter.dispose()); let release;
    const wait = () => new Promise(resolve => { release = resolve; });
    if (phase === 'grant') f.adapter.readGrant = async () => { await wait(); return grant; };
    if (phase === 'home') f.adapter.ensureHome = wait;
    if (phase === 'open') { const open = f.adapter.open; f.adapter.open = async (...args) => { await wait(); return open(...args); }; }
    const result = collect(f.adapter.stream(request())); await tick(); assert.ok(release);
    f.adapter.dispose(); const disposedReason = f.adapter.invalidationReason;
    f.adapter.invalidate(failure('Sign-in finished.', 'AUTH_CHANGED', { origin: 'auth-flow-end' }));
    assert.equal(f.adapter.invalidationReason, disposedReason); release();
    assert.equal((await result).at(-1).reason.failure.code, 'REGISTRATION_DISPOSED');
    assertClean(f); assert.ok(f.connections.every(connection => connection.closed && connection.prompts.length === 0));
  });
});

test('a later deadline cannot overwrite a lifecycle or native-close cause', async t => {
  for (const action of ['invalidate', 'dispose', 'native-close', 'timeout']) await t.test(action, async tt => {
    const deadline = new AbortController(); tt.mock.method(AbortSignal, 'timeout', () => deadline.signal);
    const f = fixture(); tt.after(() => f.adapter.dispose()); const step = await start(f);
    step.connection.emit('Partial response'); const chunks = [(await step.first).value];
    assert.equal(chunks[0].type, 'block-start');
    if (action === 'native-close') step.connection.close();
    else if (action !== 'timeout') f.adapter[action]();
    deadline.abort(new DOMException('Deadline expired', 'TimeoutError'));
    chunks.push(...await collect(step.stream));
    const code = { invalidate: 'AUTH_CHANGED', dispose: 'REGISTRATION_DISPOSED', 'native-close': 'STREAM_CLOSED', timeout: 'TIMEOUT' }[action];
    assert.equal(chunks.at(-1).reason.failure.code, code);
    assert.equal(chunks.filter(chunk => chunk.type === 'finish').length, 1); assertClean(f);
    assert.equal(f.connections.length, 1);
  });
});
