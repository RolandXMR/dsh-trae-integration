import test from 'node:test';
import assert from 'node:assert/strict';
import { TRAE_BRIDGE_CONTEXT_TOKENS, TRAE_MAX_INPUT_CHARS, createAdapterClass, transcript } from '../src/adapter.js';
import { permissionOutcome } from '../src/acp.js';
import { metricsProjection, splitTurnMetrics } from '../src/response-metrics.js';
import { PROVIDER, resolveOptions } from '../src/options.js';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const options = resolveOptions({ cliPath: '/test/traecli', cliHome: '/test/trae-home', modelCacheMs: 5000 });
const grant = { kind: 'grant', payload: { version: 1, mode: 'cn-enterprise-browser', configuredCliPath: options.cliPath, cliPath: options.cliPath, cliHome: options.cliHome, loginBaseURL: '' } };
const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
const assistant = content => ({ role: 'assistant', source: { kind: 'model', provider: PROVIDER, model: 'assigned' }, content });
const callOptions = overrides => ({ provider: PROVIDER, model: 'assigned', sessionId: 'session-1', messages: [user('hello')], ...overrides });
const collect = async stream => { const result = []; for await (const chunk of stream) result.push(chunk); return result; };
const tick = () => new Promise(resolve => setImmediate(resolve));
const imageRef = { attachmentId: 'sha256:abc123', mediaType: 'image/png', bytes: 3, width: 2, height: 2, name: 'shot.png' };
const imageAttachments = { async readImageRequest(ref, target) { assert.equal(ref.attachmentId, imageRef.attachmentId); assert.equal(target.maxImageBytes, 1024 * 1024); return { data: Uint8Array.from([1, 2, 3]), mediaType: 'image/png', width: 2, height: 2, bytes: 3 }; } };

function fixture({ noGrant = false, modelEmpty = false, promptReject, options: testOptions = options, attachments } = {}) {
  const connections = []; let bridge;
  const fixtureGrant = testOptions === options ? grant : { kind: 'grant', payload: { version: 1, mode: 'cn-enterprise-browser', configuredCliPath: testOptions.cliPath, cliPath: testOptions.cliPath, cliHome: testOptions.cliHome, loginBaseURL: '' } };
  let currentGrant = noGrant ? undefined : fixtureGrant;
  class Bridge {
    constructor(tools, onCall) { this.tools = structuredClone(tools ?? []); this.onCall = onCall; this.pending = new Map(); this.closed = false; }
    async listen() { return { url: 'http://127.0.0.1:1/mcp', token: 'fixture-token' }; }
    call(name = 'read', args = {}) { const event = { type: 'tool', id: `call-${this.pending.size}`, name, arguments: JSON.stringify(args) }; this.pending.set(event.id, event); this.onCall(event); }
    markEmitted(id) { this.pending.get(id).emitted = true; }
    deliver(results, update) { const expected = [...this.pending.values()].filter(item => item.emitted); if (JSON.stringify(results.map(item => item.toolCallId)) !== JSON.stringify(expected.map(item => item.id))) throw Object.assign(new Error('Result mismatch'), { code: 'INVALID_REPLAY_STATE' }); if (update?.validateOnly) return; this.results = structuredClone(results); this.update = structuredClone(update); this.tools = structuredClone(update?.tools ?? this.tools); for (const result of results) this.pending.delete(result.toolCallId); }
    close() { this.closed = true; }
  }
  const Adapter = createAdapterClass(class {});
  const adapter = new Adapter(testOptions, async () => currentGrant, {
    prepareHome: async () => {}, executablePath: async () => testOptions.cliPath, resolveAttachments: attachments ? () => attachments : undefined,
    makeBridge: (tools, onCall) => (bridge = new Bridge(tools, onCall)),
    open: async (_file, _options, handlers, _signal, launch) => {
      const connection = { handlers, launch, initialize: { agentCapabilities: { mcpCapabilities: { http: true } } }, closed: false,
        async newSession() { return { sessionId: `native-${connections.length}`, configOptions: [{ id: 'actual-model', category: 'model', type: 'select', currentValue: 'assigned', options: modelEmpty ? [] : [{ value: 'assigned', name: 'Assigned model' }] }] }; },
        close(error) { this.closed = true; handlers.closed?.(error); },
        peer: { notify(method, params) { connection.cancel = { method, params }; }, request(method, params, requestOptions) {
          if (method === 'session/set_config_option') {
            connection.selections ??= []; connection.selections.push(params);
            return Promise.resolve({ configOptions: [{ id: 'actual-model', category: 'model', type: 'select', currentValue: params.value, options: [{ value: 'assigned', name: 'Assigned model' }] }] });
          }
          if (method !== 'session/prompt') throw new Error(`Unexpected ${method}`);
          connection.promptParams = params; connection.promptOptions = requestOptions;
          return new Promise((resolve, reject) => { connection.finish = resolve; connection.reject = reject; if (promptReject) reject(promptReject); });
        } },
        emit(text, type = 'agent_message_chunk') { handlers.notification('session/update', { sessionId: `native-${connections.indexOf(connection) + 1}`, update: { sessionUpdate: type, content: { type: 'text', text } } }); },
      }; connections.push(connection); return connection;
    },
  });
  return { adapter, connections, get bridge() { return bridge; }, setGrant(value) { currentGrant = value; } };
}

async function started(f, request) {
  const stream = f.adapter.stream(request);
  const first = stream.next();
  await tick();
  return { stream, first, connection: f.connections.at(-1) };
}

test('catalog contains only assigned IDs with explicit ACP bridge badge', async () => {
  const f = fixture(); const models = await f.adapter.listModels(PROVIDER);
  assert.deepEqual(models.map(item => item.id), ['assigned']);
  assert.equal(models[0].badge.text.en, 'ACP agent bridge');
  assert.deepEqual(models[0].inputModalities, ['text']);
  models[0].name = 'changed'; assert.equal((await f.adapter.listModels(PROVIDER))[0].name, 'Assigned model');
  assert.equal(f.connections.length, 1);
  assert.equal((await f.adapter.resolveModel(PROVIDER, 'assigned')).badge, undefined);
  assert.equal(f.adapter.providerInfo(PROVIDER).name, 'TRAE');
  assert.deepEqual(f.adapter.modelDetails, [{ id: 'assigned', name: 'Assigned model', reasoningInspection: 'inspected', reasoningEfforts: [] }]);
  assert.equal(f.connections[0].selections.length, 1); assert.equal(f.connections[0].promptParams, undefined);
});
test('CLI model cache marks image-capable models in catalog and settings projection', async () => {
  const home = await mkdtemp(join(tmpdir(), 'trae-image-'));
  try {
    await mkdir(join(home, 'cli'));
    await writeFile(join(home, 'cli', 'models_cache.json'), JSON.stringify({ models: [{ slug: 'assigned', input_modalities: ['text', 'image'] }] }));
    const testOptions = resolveOptions({ cliPath: '/test/traecli', cliHome: home, modelCacheMs: 5000 });
    const f = fixture({ options: testOptions });
    const models = await f.adapter.listModels(PROVIDER);
    assert.deepEqual(models.map(model => model.inputModalities), [['text', 'image']]);
    assert.equal(f.adapter.modelDetails[0].supportsImages, true);
    assert.equal((await f.adapter.resolveModel(PROVIDER, 'assigned')).inputModalities.includes('image'), true);
    assert.equal(f.connections[0].promptParams, undefined);
  } finally { await rm(home, { recursive: true, force: true }); }
});
test('image prompts attach ACP image blocks after the transcript text', async () => {
  const f = fixture({ attachments: imageAttachments });
  const request = callOptions({ messages: [{ role: 'user', content: [{ type: 'text', text: 'what is this?' }, { type: 'image', attachment: imageRef }] }] });
  const stream = f.adapter.stream(request); const first = stream.next();
  while (!f.connections.length) await tick();
  const connection = f.connections[0];
  const prompt = connection.promptParams.prompt;
  assert.equal(prompt.length, 2);
  assert.equal(prompt[0].type, 'text'); assert.equal(prompt[1].type, 'image');
  const parsed = JSON.parse(prompt[0].text);
  assert.match(parsed.instruction, /attached to this prompt in occurrence order/u);
  assert.match(parsed.messages[0].content[1].text, /Image 1: shot[.]png/u);
  assert.deepEqual(prompt[1], { type: 'image', data: 'AQID', mimeType: 'image/png' });
  connection.finish({ stopReason: 'end_turn' }); await first; await collect(stream);
});
test('image-only and offloaded images use placeholders and only attach live bytes', async () => {
  const imageOnly = transcript({ messages: [{ role: 'user', content: [{ type: 'image', attachment: imageRef }] }] });
  const parsed = JSON.parse(imageOnly);
  assert.match(parsed.messages[0].content[0].text, /Image 1: shot[.]png/u);
  const f = fixture();
  const request = callOptions({ messages: [{ role: 'user', content: [{ type: 'text', text: 'see' }, { type: 'image', attachment: imageRef, offloaded: true }] }] });
  const stream = f.adapter.stream(request); const first = stream.next();
  while (!f.connections.length) await tick();
  const connection = f.connections[0];
  assert.equal(connection.promptParams.prompt.length, 1);
  const sent = JSON.parse(connection.promptParams.prompt[0].text);
  assert.match(sent.messages[0].content[1].text, /omitted to fit request image limits/u);
  connection.finish({ stopReason: 'end_turn' }); await first; await collect(stream);
});
test('image prompt without the DSH attachment service fails explicitly before dispatch', async () => {
  const f = fixture();
  const chunks = await collect(f.adapter.stream(callOptions({ messages: [{ role: 'user', content: [{ type: 'text', text: 'see' }, { type: 'image', attachment: imageRef }] }] })));
  assert.equal(chunks.at(-1).reason.failure.code, 'UNSUPPORTED_CONTENT');
  assert.equal(f.connections.length, 0);
});
test('image request budget reports offloadImages before dispatch', async () => {
  const f = fixture({ attachments: imageAttachments });
  const content = Array.from({ length: 51 }, () => ({ type: 'image', attachment: imageRef }));
  const chunks = await collect(f.adapter.stream(callOptions({ messages: [{ role: 'user', content }] })));
  assert.equal(chunks.at(-1).reason.failure.code, 'IMAGE_OFFLOAD_REQUIRED');
  assert.equal(chunks.at(-1).reason.failure.offloadImages, 10);
  assert.equal(f.connections.length, 0);
});
test('unauthorized catalog is empty, unknown model fails without generation', async () => {
  const missing = fixture({ noGrant: true }); assert.deepEqual(await missing.adapter.listModels(PROVIDER), []);
  await assert.rejects(missing.adapter.resolveModel(PROVIDER, 'assigned'), { code: 'MISSING_CREDENTIAL' });
  const f = fixture(); await assert.rejects(f.adapter.resolveModel(PROVIDER, 'unknown'), { code: 'MODEL_UNSUPPORTED' });
  assert.equal(f.connections[0].promptParams, undefined);
});
test('successful empty account catalog is not replaced by invented models', async () => {
  const f = fixture({ modelEmpty: true }); await assert.rejects(f.adapter.listModels(PROVIDER), { code: 'DISCOVERY_FAILED' });
  assert.deepEqual(f.adapter.catalog, []);
});
test('text/reasoning stream closes blocks and emits exactly one terminal finish', async () => {
  const f = fixture(); const { stream, first, connection } = await started(f, callOptions());
  connection.emit('Think', 'agent_thought_chunk'); connection.emit('Hello'); connection.finish({ stopReason: 'end_turn' });
  const chunks = [(await first).value, ...await collect(stream)];
  assert.deepEqual(chunks.filter(item => item.type === 'block-end').map(item => item.block), [{ type: 'reasoning', text: 'Think' }, { type: 'text', text: 'Hello' }]);
  assert.equal(chunks.at(-1).reason.kind, 'stop'); assert.equal(chunks.filter(item => item.type === 'finish').length, 1);
  assert.equal(f.adapter.runs.size, 0); assert.equal(connection.closed, false);
  assert.equal(f.adapter.sessions.size, 1); f.adapter.dispose();
});
test('MCP tool handoff survives a 600-second DSH wait and resumes the same prompt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(); const request = callOptions({ tools: [{ name: 'read', description: 'read', parameters: { type: 'object' } }] });
  const { stream, first, connection } = await started(f, request);
  connection.emit('Reading.'); f.bridge.call('read', { file: 'a' });
  const chunks = [(await first).value, ...await collect(stream)];
  assert.equal(chunks.at(-1).reason.kind, 'tool-calls'); assert.equal(connection.closed, false);
  assert.deepEqual(connection.launch.mcp, { url: 'http://127.0.0.1:1/mcp', token: 'fixture-token' });
  t.mock.timers.tick(600_000);
  assert.equal(connection.closed, false);
  const blocks = chunks.filter(item => item.type === 'block-end').map(item => item.block);
  const result = { role: 'tool', toolCallId: 'call-0', content: [{ type: 'text', text: 'host-modified actual result' }] };
  const next = f.adapter.stream(callOptions({ tools: request.tools, messages: [...request.messages, assistant(blocks), result] }));
  const resumed = next.next(); await tick();
  assert.deepEqual(f.bridge.results, [result]); assert.equal(f.connections.length, 1);
  t.mock.timers.tick(60_000);
  assert.equal(connection.closed, false);
  connection.handlers.notification('session/update', {
    sessionId: connection.promptParams.sessionId, update: { sessionUpdate: 'usage_update', used: 7030, size: 950000 },
  });
  connection.emit('Done.'); connection.finish({ stopReason: 'end_turn',
    usage: { inputTokens: 20609, outputTokens: 207, cachedReadTokens: 20352, cachedWriteTokens: 0 } });
  const done = [(await resumed).value, ...await collect(next)]; assert.equal(done.at(-1).reason.kind, 'stop');
  assert.equal(done.some(chunk => chunk.type === 'usage'), false);
  const event = { type: 'assistant/message', data: { message: { ...assistant([]), source: {
    ...assistant([]).source, replayState: done.at(-1).replayState,
  } } } };
  const stats = metricsProjection.apply(metricsProjection.init(), event);
  assert.deepEqual(metricsProjection.wire.viewSchema.parse(stats), {
    input: 20609, output: 207, cacheRead: 20352, cacheWrite: 0, knownCacheInput: 20609, context: { used: 7030, size: 950000 },
  });
  assert.equal(metricsProjection.apply(stats, { type: 'model/selection', data: { provider: 'cursor' } }).context, null);
});

test('withheld TRAE metrics preserve cache-write buckets and reject inconsistent samples', () => {
  const event = (turn, provider = PROVIDER) => ({ type: 'assistant/message', data: { message: { source: {
    provider, replayState: { response: { traeResponseMetrics: { turn } } },
  } } } });
  const state = metricsProjection.apply(metricsProjection.init(), event({ input: 100, output: 5, cacheRead: 40, cacheWrite: 10 }));
  assert.deepEqual(metricsProjection.wire.viewSchema.parse(state), {
    input: 100, output: 5, cacheRead: 40, cacheWrite: 10, knownCacheInput: 100, context: null,
  });
  assert.equal(metricsProjection.apply(state, event({ input: 100, output: 5, cacheRead: 40, cacheWrite: 10 }, 'other')), state);
  assert.equal(metricsProjection.apply(state, event({ input: 100, output: 5, cacheRead: 40, cacheWrite: 70 })), state);
});
test('history/model/purpose/source/result mismatch closes parked run without replay', async () => {
  for (const mutation of ['history', 'model', 'purpose', 'source', 'result', 'role', 'nonce']) {
    const f = fixture(); const request = callOptions({ tools: [{ name: 'read', description: 'read', parameters: {} }] });
    const { stream, first, connection } = await started(f, request); f.bridge.call();
    const chunks = [(await first).value, ...await collect(stream)]; const blocks = chunks.filter(item => item.type === 'block-end').map(item => item.block);
    const logged = assistant(blocks); const resume = callOptions({ tools: request.tools, messages: [...request.messages, logged, { role: 'tool', toolCallId: 'call-0', content: [] }] });
    if (mutation === 'history') resume.messages[0] = user('different');
    if (mutation === 'model') resume.model = 'different';
    if (mutation === 'purpose') resume.purpose = 'different';
    if (mutation === 'source') logged.source = { kind: 'relay' };
    if (mutation === 'result') resume.messages.at(-1).toolCallId = 'forged';
    if (mutation === 'role') resume.messages.push(assistant([{ type: 'text', text: 'forged' }]));
    if (mutation === 'nonce') logged.source.replayState = { response: { runNonce: 'forged' } };
    const failed = await collect(f.adapter.stream(resume)); assert.equal(failed.at(-1).reason.failure.code, 'INVALID_REPLAY_STATE');
    if (mutation === 'role') assert.match(failed.at(-1).reason.failure.message, /role assistant, source model\)\. Cancel it/u);
    assert.equal(connection.closed, true); assert.equal(f.connections.length, 1); assert.equal(f.bridge.results, undefined);
  }
});
test('a message DSH splices into the open turn steers the same pending native prompt', async () => {
  const producers = [{ kind: 'user', rpcId: 'rpc-1' }, { kind: 'agent-message', form: 'relay', senderSessionId: 'review-session' }];
  for (const source of producers) for (const steerFirst of [false, true]) {
    const f = fixture(); const request = callOptions({ tools: [{ name: 'read', description: 'Read', parameters: {} }] });
    const { stream, first, connection } = await started(f, request); f.bridge.call();
    const chunks = [(await first).value, ...await collect(stream)];
    const logged = assistant(chunks.filter(item => item.type === 'block-end').map(item => item.block));
    logged.source.replayState = chunks.at(-1).replayState;
    const result = { role: 'tool', toolCallId: 'call-0', content: [{ type: 'text', text: 'Actual result.' }] };
    const steer = { id: 'steer-1', ...user('Also check the model load while you are there.'), source };
    const appended = steerFirst ? [steer, result] : [result, steer];
    const resume = f.adapter.stream({ ...request, messages: [...request.messages, logged, ...appended] });
    const resumed = resume.next(); await tick();
    assert.deepEqual(f.bridge.results, [result]);
    assert.deepEqual(f.bridge.update.context.context, [{ position: steerFirst ? 0 : 1, message: steer }]);
    assert.equal(f.connections.length, 1); assert.equal(connection.closed, false);
    connection.emit('Steered answer.'); connection.finish({ stopReason: 'end_turn' });
    assert.equal([(await resumed).value, ...await collect(resume)].at(-1).reason.kind, 'stop');
    f.adapter.dispose();
  }
});
test('workspace instructions a file tool uncovers reach the same pending native prompt', async () => {
  const f = fixture(); const request = callOptions({ tools: [{ name: 'read', description: 'Read', parameters: {} }] });
  const { stream, first, connection } = await started(f, request); f.bridge.call('read', { file_path: '/work/Atuner/AGENTS.md' });
  const chunks = [(await first).value, ...await collect(stream)];
  const logged = assistant(chunks.filter(item => item.type === 'block-end').map(item => item.block));
  logged.source.replayState = chunks.at(-1).replayState;
  const result = { role: 'tool', toolCallId: 'call-0', content: [{ type: 'text', text: 'Atuner/AGENTS.md' }] };
  const instructions = { id: 'instructions-1', ...user('<system-reminder>\nAdditional instructions from: Atuner/AGENTS.md\n\nThese instructions apply to work under `Atuner`.\n\n# AGENTS.md\n\nPreserve exact trajectory tokens.'),
    source: { kind: 'agent-instructions', form: 'instructions', changes: [{ action: 'add', scope: 'Atuner', path: 'Atuner/AGENTS.md' }] } };
  const resume = f.adapter.stream({ ...request, messages: [...request.messages, logged, result, instructions] });
  const resumed = resume.next(); await tick();
  assert.deepEqual(f.bridge.results, [result]);
  assert.deepEqual(f.bridge.update.context.context, [{ position: 1, message: instructions }]);
  assert.match(f.bridge.update.context.instruction, /agent-instructions/u);
  assert.equal(f.connections.length, 1); assert.equal(connection.closed, false);
  connection.emit('Guided answer.'); connection.finish({ stopReason: 'end_turn' });
  assert.equal([(await resumed).value, ...await collect(resume)].at(-1).reason.kind, 'stop');
  f.adapter.dispose();
});
test('any user-role message DSH appends to the open turn is tagged context, even from an unknown producer', async () => {
  const producers = [
    { kind: 'tool-jobs', form: 'snapshot', sections: [{ name: 'tool-jobs', text: 'Job finished.' }] },
    { kind: 'user-question-reply', callId: 'call-9', outcome: 'answered' },
    { kind: 'unrecognized-producer' },
  ];
  for (const source of producers) {
    const f = fixture(); const request = callOptions({ tools: [{ name: 'read', description: 'Read', parameters: {} }] });
    const { stream, first, connection } = await started(f, request); f.bridge.call();
    const chunks = [(await first).value, ...await collect(stream)];
    const logged = assistant(chunks.filter(item => item.type === 'block-end').map(item => item.block));
    logged.source.replayState = chunks.at(-1).replayState;
    const result = { role: 'tool', toolCallId: 'call-0', content: [{ type: 'text', text: 'Actual result.' }] };
    const appended = { id: 'appended-1', ...user('Attached context.'), source };
    const resume = f.adapter.stream({ ...request, messages: [...request.messages, logged, result, appended] });
    const resumed = resume.next(); await tick();
    assert.deepEqual(f.bridge.results, [result], source.kind);
    assert.deepEqual(f.bridge.update.context.context, [{ position: 1, message: appended }], source.kind);
    assert.equal(f.connections.length, 1, source.kind); assert.equal(connection.closed, false, source.kind);
    connection.emit('Done.'); connection.finish({ stopReason: 'end_turn' });
    assert.equal([(await resumed).value, ...await collect(resume)].at(-1).reason.kind, 'stop', source.kind);
    f.adapter.dispose();
  }
});
test('concurrent rejected calls do not remove active request lock', async () => {
  const f = fixture(); const { stream, first, connection } = await started(f, callOptions());
  for (let i = 0; i < 2; i++) { const other = await collect(f.adapter.stream(callOptions())); assert.equal(other.at(-1).reason.failure.code, 'INVALID_REQUEST'); assert.equal(f.adapter.busy.has('session-1'), true); }
  connection.emit('done'); connection.finish({ stopReason: 'end_turn' }); await first; await collect(stream);
  assert.equal(f.adapter.busy.size, 0);
});
test('abort cancels native prompt and closes bridge without retry', async () => {
  const f = fixture(); const controller = new AbortController(); const { stream, first, connection } = await started(f, callOptions({ signal: controller.signal }));
  controller.abort(); const chunk = (await first).value; assert.equal(chunk.reason.kind, 'aborted'); await collect(stream);
  assert.equal(connection.cancel.method, 'session/cancel'); assert.equal(connection.closed, true); assert.equal(f.connections.length, 1);
});
test('consumer return before terminal closes native run', async () => {
  const f = fixture(); const { stream, first, connection } = await started(f, callOptions()); connection.emit('x'); await first; await stream.return();
  assert.equal(connection.closed, true); assert.equal(f.adapter.runs.size, 0);
});
test('invalid controls/content fail before dispatch and frozen options remain unchanged', async () => {
  const f = fixture(); const request = Object.freeze(callOptions({ maxTokens: 5 })); const chunks = await collect(f.adapter.stream(request));
  assert.equal(chunks.at(-1).reason.failure.code, 'UNSUPPORTED_OPTION'); assert.equal(f.connections.length, 0);
  assert.throws(() => transcript(callOptions({ messages: [{ role: 'user', content: [{ type: 'image', attachment: {} }] }] })), { code: 'UNSUPPORTED_CONTENT' });
});
test('auth-required RPC error becomes actionable AUTH, no raw server error leaks', async () => {
  const f = fixture({ promptReject: Object.assign(new Error('Invalid JSON-RPC message.'), { code: 'INVALID_RESPONSE', rpcCode: -32000 }) });
  const chunks = await collect(f.adapter.stream(callOptions())); assert.equal(chunks.at(-1).reason.failure.code, 'AUTH'); assert.equal(f.connections.length, 1);
});
test('unknown stop reason and empty response fail, no fabricated usage', async () => {
  for (const stopReason of ['unknown', 'end_turn']) {
    const f = fixture(); const { stream, first, connection } = await started(f, callOptions()); connection.finish({ stopReason });
    const chunks = [(await first).value, ...await collect(stream)]; assert.equal(chunks.at(-1).reason.kind, 'error'); assert.equal(chunks.some(item => item.type === 'usage'), false);
  }
});
test('missing live parked run refuses tool continuation after restart', async () => {
  const f = fixture();
  const chunks = await collect(f.adapter.stream(callOptions({ messages: [user('before'), assistant([{ type: 'tool-call', id: 'old', name: 'read', arguments: '{}' }]), { role: 'tool', toolCallId: 'old', content: [] }] })));
  assert.equal(chunks.at(-1).reason.failure.code, 'INVALID_REPLAY_STATE'); assert.equal(f.connections.length, 0);
});
test('a parked run closed by native cancellation reports its cause once, without replay', async () => {
  const f = fixture(); const request = callOptions({ tools: [{ name: 'read', description: 'read', parameters: {} }] });
  const { stream, first, connection } = await started(f, request); f.bridge.call();
  const chunks = [(await first).value, ...await collect(stream)]; const blocks = chunks.filter(item => item.type === 'block-end').map(item => item.block);
  f.bridge.onDisconnect();
  assert.equal(connection.closed, true); assert.equal(f.adapter.runs.size, 0);
  const resume = callOptions({ tools: request.tools, messages: [...request.messages, assistant(blocks), { role: 'tool', toolCallId: 'call-0', content: [] }] });
  const failed = (await collect(f.adapter.stream(resume))).at(-1).reason.failure;
  assert.equal(failed.code, 'INVALID_REPLAY_STATE'); assert.match(failed.message, /no longer live \(The TRAE MCP response stream closed before the DSH tool result could be delivered\)/u);
  assert.equal(f.adapter.lostRuns.size, 0); assert.equal(f.connections.length, 1); assert.equal(f.bridge.results, undefined);
  const again = (await collect(f.adapter.stream(resume))).at(-1).reason.failure.message;
  assert.doesNotMatch(again, /\(/u);
});
test('a bridge that closes before the tool step finishes cannot publish a parked run', async () => {
  const f = fixture();
  const { stream, first } = await started(f, callOptions({ tools: readTool }));
  f.bridge.call();
  assert.equal((await first).value.type, 'block-start');
  assert.equal((await stream.next()).value.type, 'tool-call-delta');
  assert.equal((await stream.next()).value.type, 'block-end');
  f.bridge.onDisconnect();

  const chunks = await collect(stream);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].reason.failure.code, 'TRANSPORT');
  assert.equal(f.adapter.runs.size, 0);
});
test('a parked run expires at the configured deadline and cannot replay the tool', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  const { request, connection, logged } = await parkedWithHistory(f, [user('start')]);
  t.mock.timers.tick(options.parkedTimeoutMs - 1);
  assert.equal(connection.closed, false);
  t.mock.timers.tick(1);
  assert.equal(connection.closed, true);
  const result = { role: 'tool', toolCallId: 'call-0', content: [] };
  const failed = (await collect(f.adapter.stream({ ...request, messages: [...request.messages, logged, result] }))).at(-1);
  assert.equal(failed.reason.failure.code, 'INVALID_REPLAY_STATE');
  assert.match(failed.reason.failure.message, /timed out waiting for a DSH tool result/u);
  assert.equal(f.connections.length, 1);
});
test('a long agentic turn is not cut by an absolute native prompt timeout; a failed continuation explains the retry', async () => {
  const f = fixture(); const request = callOptions({ tools: [{ name: 'read', description: 'read', parameters: {} }] });
  const { stream, first, connection } = await started(f, request); f.bridge.call();
  // Per-step stream and parked timers bound the run; the whole multi-step prompt has no 10-minute cap.
  assert.equal(connection.promptOptions.timeoutMs, 2_147_483_647);
  const chunks = [(await first).value, ...await collect(stream)]; const blocks = chunks.filter(item => item.type === 'block-end').map(item => item.block);
  const resume = callOptions({ tools: request.tools, messages: [...request.messages, assistant(blocks), { role: 'tool', toolCallId: 'call-0', content: [] }] });
  const next = f.adapter.stream(resume); const resumed = next.next(); await tick();
  connection.reject(Object.assign(new Error('TRAE CLI process exited.'), { code: 'STREAM_CLOSED' }));
  const failed = [(await resumed).value, ...await collect(next)].at(-1).reason.failure;
  assert.equal(failed.code, 'STREAM_CLOSED'); assert.equal(f.adapter.runs.size, 0);
  // DSH's automatic retry of the same step finds no run and now names the real cause instead of a bare refusal.
  const retry = (await collect(f.adapter.stream(resume))).at(-1).reason.failure;
  assert.equal(retry.code, 'INVALID_REPLAY_STATE'); assert.match(retry.message, /no longer live \(TRAE CLI process exited\)/u);
  assert.equal(f.connections.length, 1);
});
test('a resumed run that completes normally records no lost cause', async () => {
  const f = fixture(); const request = callOptions({ tools: [{ name: 'read', description: 'read', parameters: {} }] });
  const { stream, first, connection } = await started(f, request); f.bridge.call();
  const chunks = [(await first).value, ...await collect(stream)]; const blocks = chunks.filter(item => item.type === 'block-end').map(item => item.block);
  const next = f.adapter.stream(callOptions({ tools: request.tools, messages: [...request.messages, assistant(blocks), { role: 'tool', toolCallId: 'call-0', content: [] }] }));
  const resumed = next.next(); await tick(); connection.emit('Done.'); connection.finish({ stopReason: 'end_turn' });
  await resumed; await collect(next);
  assert.equal(f.adapter.runs.size, 0); assert.equal(f.adapter.lostRuns.size, 0);
});
test('disposal during initialization prevents prompt dispatch', async () => {
  let release; let prompted = false; let closed = false;
  const Adapter = createAdapterClass(class {});
  const adapter = new Adapter(options, async () => grant, { prepareHome: async () => {}, executablePath: async () => options.cliPath,
    makeBridge: () => ({ close() {} }),
    open: async () => { await new Promise(resolve => { release = resolve; }); return { initialize: {}, close() { closed = true; }, peer: { request() { prompted = true; } } }; },
  });
  const result = collect(adapter.stream(callOptions())); await tick(); adapter.dispose(); release();
  const chunks = await result; assert.equal(chunks.at(-1).reason.failure.code, 'REGISTRATION_DISPOSED'); assert.equal(prompted, false); assert.equal(closed, true); assert.equal(adapter.runs.size, 0);
});
test('runtime/time context and revised system/tools reach same pending native prompt intact', async () => {
  const f = fixture();
  const system = { id: 'system-old', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'Old skills.' }] };
  const request = callOptions({ system: 'one-shot old', tools: [{ name: 'read', description: 'Read', parameters: {} }], messages: [system, { ...user('hello'), id: 'user-1', source: { kind: 'user' } }] });
  const { stream, first, connection } = await started(f, request); f.bridge.call();
  const chunks = [(await first).value, ...await collect(stream)];
  const logged = assistant(chunks.filter(item => item.type === 'block-end').map(item => item.block));
  logged.source.replayState = chunks.at(-1).replayState;
  const result = { role: 'tool', source: { kind: 'tool', callId: 'call-0' }, toolCallId: 'call-0', content: [{ type: 'text', text: 'Actual skill load result.' }], isError: true };
  const runtime = { id: 'runtime-2', ...user('New session facts.'), source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'skills', text: 'Loaded.' }] } };
  const clock = { id: 'time-2', ...user('Time sampled before next step.'), source: { kind: 'time-context', form: 'snapshot', sections: [{ name: 'time-context', text: 'Time sampled before next step.' }] } };
  const revisedTools = [{ name: 'new-skill', description: 'Actual new skill tool', parameters: { type: 'object', properties: { query: { type: 'string' } } } }];
  const revisedSystem = { ...system, id: 'system-new', content: [{ type: 'text', text: 'New skill instructions.' }] };
  const resume = f.adapter.stream({ ...request, system: 'one-shot new', tools: revisedTools, messages: [revisedSystem, request.messages[1], logged, runtime, result, clock] });
  const resumed = resume.next(); await tick();
  assert.deepEqual(f.bridge.results, [result]); assert.deepEqual(f.bridge.tools, revisedTools);
  assert.deepEqual(f.bridge.update.context.context, [{ position: 0, message: runtime }, { position: 2, message: clock }]);
  assert.deepEqual(f.bridge.update.context.systemMessage, revisedSystem); assert.equal(f.bridge.update.context.system, 'one-shot new');
  assert.deepEqual(f.bridge.update.context.tools, revisedTools); assert.equal(f.connections.length, 1);
  connection.emit('Done after updated context.'); connection.finish({ stopReason: 'end_turn' });
  assert.equal([(await resumed).value, ...await collect(resume)].at(-1).reason.kind, 'stop');
});
test('prefix source/identity and previous real tool result are immutable across handoffs', async () => {
  for (const mutation of ['source', 'identity', 'previous-result']) {
    const f = fixture(); const request = callOptions({ tools: [{ name: 'read', description: 'Read', parameters: {} }], messages: [{ ...user('task'), id: 'u1', source: { kind: 'user' } }] });
    let step = await started(f, request); f.bridge.call();
    let chunks = [(await step.first).value, ...await collect(step.stream)];
    const result = { role: 'tool', toolCallId: 'call-0', content: [{ type: 'text', text: 'Original result.' }] };
    const second = { ...request, messages: [...request.messages, assistant(chunks.filter(item => item.type === 'block-end').map(item => item.block)), result] };
    step = await started(f, second); f.bridge.call();
    chunks = [(await step.first).value, ...await collect(step.stream)];
    const third = structuredClone({ ...second, messages: [...second.messages, assistant(chunks.filter(item => item.type === 'block-end').map(item => item.block)), result] });
    if (mutation === 'source') third.messages[0].source = { kind: 'runtime-context' };
    if (mutation === 'identity') third.messages[0].id = 'forged';
    if (mutation === 'previous-result') third.messages[2].content[0].text = 'Forged result.';
    const failed = await collect(f.adapter.stream(third)); assert.equal(failed.at(-1).reason.failure.code, 'INVALID_REPLAY_STATE');
    assert.equal(f.connections.length, 1); assert.equal(step.connection.closed, true);
  }
});
test('exact trusted pruning of an older identified tool result resumes the same native prompt', async () => {
  const f = fixture(); const request = callOptions({ tools: [{ name: 'read', description: 'Read', parameters: {} }] });
  const original = [{ type: 'text', text: 'Original full DSH tool result' }];
  const retained = [{ type: 'text', text: 'Exact configured retained view' }];
  f.adapter.pruneToolContent = content => JSON.stringify(content) === JSON.stringify(original) ? structuredClone(retained) : null;
  let step = await started(f, request); f.bridge.call();
  let chunks = [(await step.first).value, ...await collect(step.stream)];
  const previous = { id: 'result-1', role: 'tool', source: { kind: 'tool', callId: 'call-0' }, toolCallId: 'call-0', content: original };
  const second = { ...request, messages: [...request.messages, assistant(chunks.filter(item => item.type === 'block-end').map(item => item.block)), previous] };
  step = await started(f, second); f.bridge.call();
  chunks = [(await step.first).value, ...await collect(step.stream)];
  const current = { role: 'tool', toolCallId: 'call-0', content: [{ type: 'text', text: 'Actual current result' }] };
  const third = structuredClone({ ...second, messages: [...second.messages, assistant(chunks.filter(item => item.type === 'block-end').map(item => item.block)), current] });
  third.messages[2].content = retained;
  const resume = await started(f, third);
  assert.deepEqual(f.bridge.results, [current]);
  assert.deepEqual(f.bridge.update.context.historyPrunes, [{ position: 2, message: { ...previous, content: retained, isError: false } }]);
  assert.deepEqual(previous.content, original); assert.equal(f.connections.length, 1); assert.equal(resume.connection, step.connection);
  resume.connection.emit('Done'); resume.connection.finish({ stopReason: 'end_turn' });
  assert.equal([(await resume.first).value, ...await collect(resume.stream)].at(-1).reason.kind, 'stop');
});

test('trusted pruning cannot authorize forged history or partially release a mixed continuation', async () => {
  const original = [{ type: 'text', text: 'Original full result' }];
  const retained = [{ type: 'text', text: 'Exact retained result' }];
  for (const mutation of ['missing-service', 'throwing-service', 'within-budget', 'content', 'id', 'source', 'call-id', 'outcome', 'role', 'order', 'user', 'assistant', 'mixed']) {
    const f = fixture(); let delivered = false;
    f.adapter.pruneToolContent = content => JSON.stringify(content) === JSON.stringify(original) ? structuredClone(retained) : null;
    const previous = id => ({ id, role: 'tool', source: { kind: 'tool', callId: id }, toolCallId: id, content: original, isError: false });
    const prefix = [user('Task'), previous('old-1'), assistant([{ type: 'text', text: 'Earlier reply' }]), previous('old-2')];
    const lastBlocks = [{ type: 'tool-call', id: 'current', name: 'read', arguments: '{}' }];
    const run = { model: 'assigned', prefix: structuredClone(prefix), lastBlocks, tools: '[]', system: undefined, bridge: { deliver() { delivered = true; } } };
    const input = callOptions({ messages: [...structuredClone(prefix), assistant(lastBlocks), { role: 'tool', toolCallId: 'current', content: [] }] });
    input.messages[1].content = structuredClone(retained); input.messages[3].content = structuredClone(retained);
    if (mutation === 'missing-service') f.adapter.pruneToolContent = undefined;
    if (mutation === 'throwing-service') f.adapter.pruneToolContent = () => { throw new Error('Unavailable'); };
    if (mutation === 'within-budget') f.adapter.pruneToolContent = () => null;
    if (mutation === 'content') input.messages[1].content[0].text = 'Forged retained head';
    if (mutation === 'id') input.messages[1].id = 'changed';
    if (mutation === 'source') input.messages[1].source.extra = 'forged';
    if (mutation === 'call-id') { input.messages[1].toolCallId = 'changed'; input.messages[1].source.callId = 'changed'; }
    if (mutation === 'outcome') input.messages[1].isError = true;
    if (mutation === 'role') input.messages[1].role = 'user';
    if (mutation === 'order') [input.messages[1], input.messages[3]] = [input.messages[3], input.messages[1]];
    if (mutation === 'user') input.messages[0].content[0].text = 'Changed task';
    if (mutation === 'assistant') input.messages[2].content[0].text = 'Changed reply';
    if (mutation === 'mixed') input.messages[3].content[0].text = 'One forged result among valid prunes';
    await assert.rejects(f.adapter.validateResume(run, input), { code: 'INVALID_REPLAY_STATE' }, mutation);
    assert.equal(delivered, false, mutation); assert.deepEqual(run.prefix, prefix, mutation);
  }
});

test('pruning equivalence requires complete tool identity and detaches input from the trusted callback', () => {
  const f = fixture(); const before = { id: 'r', role: 'tool', source: { kind: 'tool', callId: 'old' }, toolCallId: 'old', content: [{ type: 'text', text: 'Full' }], isError: false };
  const after = { ...structuredClone(before), content: [{ type: 'text', text: 'Retained' }] };
  f.adapter.pruneToolContent = content => { content[0].text = 'Retained'; return content; };
  assert.equal(f.adapter.isPrunedToolResult(before, after), true); assert.equal(before.content[0].text, 'Full');
  for (const field of ['id', 'source', 'toolCallId']) {
    const a = structuredClone(before); const b = structuredClone(after); delete a[field]; delete b[field];
    assert.equal(f.adapter.isPrunedToolResult(a, b), false, field);
  }
  f.adapter.pruneToolContent = () => Promise.resolve(after.content);
  assert.equal(f.adapter.isPrunedToolResult(before, after), false);
});

test('all unsupported controls remain explicit and bounded auxiliary helper is opt-in and isolated', async () => {
  const f = fixture();
  for (const controls of [{ temperature: 0 }, { stop: ['stop'] }, { maxTokens: 20 }]) {
    const failed = await collect(f.adapter.stream(callOptions(controls))); assert.equal(failed.at(-1).reason.failure.code, 'UNSUPPORTED_OPTION');
  }
  const missing = await collect(f.adapter.stream(callOptions({ maxTokens: 30, purpose: 'session-title' })));
  assert.match(missing.at(-1).reason.failure.message, /auxiliaryProvider\/auxiliaryModel/); assert.equal(f.connections.length, 0);
  const request = callOptions({ tools: [{ name: 'read', description: 'Read', parameters: {} }] });
  const { stream, first, connection } = await started(f, request); f.bridge.call(); await first; await collect(stream);
  const original = f.adapter.runs.get('session-1'); let forwarded;
  f.adapter.boundedAuxiliaryStream = async function* (input) { forwarded = input; yield { type: 'finish', reason: { kind: 'stop' } }; };
  f.adapter.readGrant = () => { throw new Error('Auxiliary dispatch must not read TRAE credentials'); };
  const bounded = Object.freeze(callOptions({ maxTokens: 30, purpose: 'compaction' }));
  assert.equal((await collect(f.adapter.stream(bounded))).at(-1).reason.kind, 'stop'); assert.deepEqual({ ...forwarded, signal: undefined }, { ...bounded, signal: undefined }); assert.ok(forwarded.signal instanceof AbortSignal);
  assert.equal(f.adapter.runs.get('session-1'), original); assert.equal(connection.closed, false); assert.equal(f.connections.length, 1);
  f.adapter.dispose();
});
test('auxiliary dispatch refuses disposal and aborts deferred preparation on unload', async () => {
  const disposed = fixture(); let dispatched = false;
  disposed.adapter.boundedAuxiliaryStream = async function* () { dispatched = true; };
  disposed.adapter.dispose();
  const failed = await collect(disposed.adapter.stream(callOptions({ purpose: 'session-title', maxTokens: 10 })));
  assert.equal(failed.at(-1).reason.failure.code, 'REGISTRATION_DISPOSED'); assert.equal(dispatched, false);
  const f = fixture(); let release; let signal; let generated = false;
  f.adapter.boundedAuxiliaryStream = async function* (options) { signal = options.signal; await new Promise(resolve => { release = resolve; }); options.signal.throwIfAborted(); generated = true; };
  const pending = collect(f.adapter.stream(callOptions({ purpose: 'compaction', maxTokens: 10 })));
  await tick(); f.adapter.dispose(); assert.equal(signal.aborted, true); release();
  assert.equal((await pending).at(-1).reason.failure.code, 'REGISTRATION_DISPOSED'); assert.equal(generated, false); assert.equal(f.connections.length, 0);
});
test('changed controls cannot release a parked tool result', async () => {
  for (const control of ['maxTokens', 'temperature', 'stop', 'reasoningEffort']) {
    const f = fixture(); const request = callOptions({ tools: [{ name: 'read', description: 'Read', parameters: {} }] });
    const step = await started(f, request); f.bridge.call();
    const chunks = [(await step.first).value, ...await collect(step.stream)];
    const resume = { ...request, [control]: control === 'stop' ? ['stop'] : 10, messages: [...request.messages, assistant(chunks.filter(item => item.type === 'block-end').map(item => item.block)), { role: 'tool', toolCallId: 'call-0', content: [] }] };
    const failed = await collect(f.adapter.stream(resume));
    assert.equal(failed.at(-1).reason.failure.code, control === 'reasoningEffort' ? 'INVALID_REPLAY_STATE' : 'UNSUPPORTED_OPTION');
    assert.equal(f.bridge.results, undefined); assert.equal(f.connections.length, 1); f.adapter.dispose();
  }
});
test('mutating an emitted block cannot rewrite the parked assistant guard', async () => {
  const f = fixture(); const request = callOptions({ tools: [{ name: 'read', description: 'Read', parameters: {} }] });
  const step = await started(f, request); f.bridge.call();
  const chunks = [(await step.first).value];
  for await (const chunk of step.stream) { if (chunk.type === 'block-end') chunk.block.name = 'forged'; chunks.push(chunk); }
  const blocks = chunks.filter(item => item.type === 'block-end').map(item => item.block);
  const failed = await collect(f.adapter.stream({ ...request, messages: [...request.messages, assistant(blocks), { role: 'tool', toolCallId: 'call-0', content: [] }] }));
  assert.equal(failed.at(-1).reason.failure.code, 'INVALID_REPLAY_STATE'); assert.equal(f.bridge.results, undefined); assert.equal(f.connections.length, 1);
});
test('unbounded auxiliary native requests use a separate key from a parked chat', async () => {
  const f = fixture(); const request = callOptions({ tools: [{ name: 'read', description: 'Read', parameters: {} }] });
  const main = await started(f, request); f.bridge.call(); await main.first; await collect(main.stream);
  const title = await started(f, callOptions({ purpose: 'session-title' }));
  assert.equal(f.adapter.runs.size, 2); assert.ok(f.adapter.runs.has('session-title:session-1'));
  title.connection.emit('Title'); title.connection.finish({ stopReason: 'end_turn' }); await title.first; await collect(title.stream);
  assert.equal(f.adapter.runs.size, 1); assert.equal(main.connection.closed, false); f.adapter.dispose();
});
test('lost parked native run still refuses continuation when runtime context follows result', async () => {
  const f = fixture();
  const messages = [user('task'), assistant([{ type: 'tool-call', id: 'old', name: 'read', arguments: '{}' }]), { role: 'tool', toolCallId: 'old', content: [] }, { ...user('clock'), source: { kind: 'time-context' } }];
  const failed = await collect(f.adapter.stream(callOptions({ messages })));
  assert.equal(failed.at(-1).reason.failure.code, 'INVALID_REPLAY_STATE'); assert.equal(f.connections.length, 0);
});
test('invalidation and disposal clear models and parked runs', async () => {
  const f = fixture(); await f.adapter.listModels(PROVIDER); f.adapter.invalidate(); assert.deepEqual(f.adapter.catalog, []); assert.deepEqual(f.adapter.modelDetails, []);
  f.adapter.dispose(); await assert.rejects(f.adapter.listModels(PROVIDER), { code: 'REGISTRATION_DISPOSED' });
});
function withEffortControl(f, { confirm = true, efforts = ['low', 'medium', 'high'], current = 'medium' } = {}) {
  const original = f.adapter.open; const sets = []; const state = { current };
  f.adapter.open = async (...args) => {
    const connection = await original(...args); const newSession = connection.newSession;
    const control = () => ({ id: 'reasoning_effort', category: 'thought_level', type: 'select', currentValue: state.current, options: efforts.map(value => ({ value, name: value })) });
    connection.newSession = async () => {
      const native = await newSession(); Object.assign(native.configOptions[0].options[0], { _meta: { trae: {
        contextWindow: 200_000, maxContextWindow: 1_000_000, supportsMaxMode: true, load: { percent: 575 }, dailyQuota: { token: 'SECRET' },
      } } }); native.configOptions.push(control()); return native;
    };
    const request = connection.peer.request;
    connection.peer.request = (method, params) => {
      if (method !== 'session/set_config_option') return request(method, params);
      if (params.configId === 'reasoning_effort') { sets.push(params.value); if (confirm) state.current = params.value; }
      const model = params.configId === 'actual-model' ? params.value : 'assigned';
      return Promise.resolve({ configOptions: [{ id: 'actual-model', category: 'model', type: 'select', currentValue: model, options: [{ value: 'assigned', name: 'Assigned model' }] }, control()] });
    };
    return connection;
  };
  return sets;
}
test('exact-route context window and per-model reasoning efforts are advertised; MAX/load/quota stay UI-only', async () => {
  const f = fixture(); withEffortControl(f);
  const models = await f.adapter.listModels(PROVIDER); const resolved = await f.adapter.resolveModel(PROVIDER, 'assigned');
  assert.equal(f.adapter.modelDetails[0].contextWindow, 200_000); assert.equal(f.adapter.modelDetails[0].loadPercent, 575);
  assert.deepEqual(f.adapter.modelDetails[0].reasoningEfforts, ['low', 'medium', 'high']);
  assert.deepEqual(resolved.reasoning, { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }], defaultEffort: 'medium' });
  assert.doesNotMatch(JSON.stringify(models), /context|supportsMaxMode|loadPercent|SECRET/u);
  assert.deepEqual(resolved.context, { contextWindow: 200_000 }); assert.doesNotMatch(JSON.stringify(resolved), /maxContext|supportsMaxMode|loadPercent|SECRET/u);
  assert.equal(f.connections.length, 2); assert.ok(f.connections.every(connection => connection.promptParams === undefined));
});
test('uninspected or effort-less models advertise no reasoning', async () => {
  const f = fixture(); assert.equal((await f.adapter.resolveModel(PROVIDER, 'assigned')).reasoning, undefined);
  f.adapter.modelDetails = [{ id: 'assigned', name: 'A', reasoningInspection: 'uninspected' }];
  assert.equal((await f.adapter.resolveModel(PROVIDER, 'assigned')).reasoning, undefined);
});
test('an explicit offered reasoning effort is applied to the native session before the prompt', async () => {
  const f = fixture(); const sets = withEffortControl(f); await f.adapter.listModels(PROVIDER); sets.length = 0;
  const { stream, first, connection } = await started(f, callOptions({ reasoningEffort: 'high' }));
  connection.emit('Done'); connection.finish({ stopReason: 'end_turn' }); await first; await collect(stream);
  const generation = f.connections.at(-1); assert.deepEqual(sets, ['high']); assert.notEqual(generation, f.connections[0]);
  assert.ok(generation.promptParams);
});
test('an effort equal to the native current value is not re-sent, and omission leaves the CLI default', async () => {
  for (const effort of ['medium', undefined]) {
    const f = fixture(); const sets = withEffortControl(f); await f.adapter.listModels(PROVIDER);
    const step = await started(f, callOptions({ reasoningEffort: effort })); step.connection.emit('x'); step.connection.finish({ stopReason: 'end_turn' }); await step.first; await collect(step.stream);
    assert.deepEqual(sets, []); assert.ok(f.connections.at(-1).promptParams);
  }
});
test('an effort the model does not offer fails explicitly before any session starts', async () => {
  const f = fixture(); withEffortControl(f);
  const failed = await collect(f.adapter.stream(callOptions({ reasoningEffort: 'xhigh' })));
  assert.equal(failed.at(-1).reason.failure.code, 'UNSUPPORTED_OPTION'); assert.match(failed.at(-1).reason.failure.message, /does not offer reasoning effort/);
  assert.equal(f.connections.length, 2); assert.ok(f.connections.every(connection => connection.promptParams === undefined));
  const plain = fixture(); const none = await collect(plain.adapter.stream(callOptions({ reasoningEffort: 'high' })));
  assert.equal(none.at(-1).reason.failure.code, 'UNSUPPORTED_OPTION');
});
test('an unconfirmed native effort change aborts without prompting', async () => {
  const f = fixture(); withEffortControl(f, { confirm: false }); await f.adapter.listModels(PROVIDER);
  const failed = await collect(f.adapter.stream(callOptions({ reasoningEffort: 'high' })));
  assert.equal(failed.at(-1).reason.failure.code, 'INVALID_RESPONSE');
  assert.equal(f.connections.at(-1).promptParams, undefined);
});
test('a parked tool run refuses a changed reasoning effort', async () => {
  const f = fixture(); withEffortControl(f); await f.adapter.listModels(PROVIDER);
  const request = callOptions({ reasoningEffort: 'low', tools: [{ name: 'read', description: 'Read', parameters: {} }] });
  const step = await started(f, request); f.bridge.call();
  const chunks = [(await step.first).value, ...await collect(step.stream)];
  const blocks = chunks.filter(item => item.type === 'block-end').map(item => item.block);
  const resume = { ...request, reasoningEffort: 'high', messages: [...request.messages, assistant(blocks), { role: 'tool', toolCallId: 'call-0', content: [] }] };
  const failed = await collect(f.adapter.stream(resume)); assert.equal(failed.at(-1).reason.failure.code, 'INVALID_REPLAY_STATE');
  assert.equal(f.bridge.results, undefined); f.adapter.dispose();
});
test('model discovery does not select, cancel or prompt an active generation session', async () => {
  const f = fixture(); const { stream, first, connection } = await started(f, callOptions());
  await f.adapter.listModels(PROVIDER); assert.equal(f.connections.length, 2); assert.equal(f.connections[1].selections.length, 1);
  assert.equal(f.connections[1].promptParams, undefined); assert.equal(connection.selections, undefined); assert.equal(connection.cancel, undefined); assert.equal(connection.closed, false);
  connection.emit('Done'); connection.finish({ stopReason: 'end_turn' }); await first; await collect(stream);
});
test('invalidate/dispose/caller abort cancel in-flight discovery inspection and never publish stale models', async () => {
  for (const action of ['invalidate', 'dispose', 'caller']) {
    const f = fixture(); let inspecting; let discoverySignal; const caller = new AbortController();
    const original = f.adapter.open;
    f.adapter.open = async (...args) => {
      const connection = await original(...args);
      connection.peer.request = (method, _params, { signal }) => {
        assert.equal(method, 'session/set_config_option'); discoverySignal = signal;
        return new Promise((_resolve, reject) => { inspecting(); signal.addEventListener('abort', () => reject(signal.reason), { once: true }); });
      };
      return connection;
    };
    const ready = new Promise(resolve => { inspecting = resolve; }); const discovery = f.adapter.discover(caller.signal);
    await ready;
    if (action === 'caller') caller.abort(); else f.adapter[action]();
    await assert.rejects(discovery);
    assert.equal(discoverySignal.aborted, true); assert.equal(f.connections[0].closed, true); assert.equal(f.connections[0].promptParams, undefined);
    assert.deepEqual(f.adapter.catalog, []); assert.deepEqual(f.adapter.modelDetails, []); assert.equal(f.adapter.discoveries.size, 0);
  }
});

function withMaxModel(f, { maxFails = false } = {}) {
  const launches = []; const original = f.adapter.open;
  f.adapter.open = async (file, options, handlers, signal, launch = {}) => {
    launches.push(launch);
    if (launch.variant === 'max' && maxFails) throw Object.assign(new Error('variant unsupported'), { code: 'TRANSPORT' });
    const connection = await original(file, options, handlers, signal); const newSession = connection.newSession;
    connection.newSession = async (...rest) => {
      const native = await newSession(...rest);
      Object.assign(native.configOptions[0].options[0], { _meta: { trae: { contextWindow: 200_000, maxContextWindow: 1_000_000, supportsMaxMode: true, load: { percent: 40 } } } });
      return native;
    };
    return connection;
  };
  return launches;
}
test('MAX-capable models get an additional @max catalog entry with the MAX context and no leaked metadata', async () => {
  const f = fixture(); const launches = withMaxModel(f);
  const models = await f.adapter.listModels(PROVIDER);
  assert.deepEqual(models.map(item => [item.id, item.name]), [['assigned', 'Assigned model'], ['assigned@max', 'Assigned model Max']]);
  assert.deepEqual(launches.map(item => item.variant), [undefined, 'max']); assert.equal(launches[1].model, 'assigned');
  const [base, max] = f.adapter.modelDetails;
  assert.equal(base.contextWindow, 200_000); assert.equal(max.contextWindow, 1_000_000); assert.equal(max.supportsMaxMode, undefined); assert.equal(max.maxContextWindow, undefined);
  assert.equal((await f.adapter.resolveModel(PROVIDER, 'assigned@max')).id, 'assigned@max');
  assert.deepEqual((await f.adapter.resolveModel(PROVIDER, 'assigned')).context, { contextWindow: 200_000 });
  assert.deepEqual((await f.adapter.resolveModel(PROVIDER, 'assigned@max')).context, { contextWindow: 1_000_000 });
  // The raw CLI window is still retained for the settings roster.
  assert.equal(max.contextWindow, 1_000_000);
  assert.doesNotMatch(JSON.stringify(models), /context|supportsMaxMode|loadPercent/u);
  assert.ok(f.connections.every(connection => connection.promptParams === undefined));
});
test('resolved context uses the exact CLI token window, with a conservative missing-metadata fallback', async () => {
  const f = fixture();
  await f.adapter.listModels(PROVIDER);
  const cases = [[1_000_000, 1_000_000], [800_000, 800_000], [TRAE_BRIDGE_CONTEXT_TOKENS + 1, TRAE_BRIDGE_CONTEXT_TOKENS + 1], [116_000, 116_000], [undefined, TRAE_BRIDGE_CONTEXT_TOKENS]];
  for (const [raw, expected] of cases) {
    f.adapter.modelDetails = [{ id: 'assigned', name: 'Assigned', reasoningInspection: 'uninspected', contextWindow: raw }];
    assert.deepEqual((await f.adapter.resolveModel(PROVIDER, 'assigned')).context, { contextWindow: expected }, `raw ${raw}`);
  }
});
test('models without native MAX support, or a MAX session that cannot start, are not offered', async () => {
  const plain = fixture(); assert.deepEqual((await plain.adapter.listModels(PROVIDER)).map(item => item.id), ['assigned']);
  const failing = fixture(); withMaxModel(failing, { maxFails: true });
  assert.deepEqual((await failing.adapter.listModels(PROVIDER)).map(item => item.id), ['assigned']);
  await assert.rejects(failing.adapter.resolveModel(PROVIDER, 'assigned@max'), { code: 'MODEL_UNSUPPORTED' });
});
test('a @max request launches the CLI on the MAX variant and selects the base model id', async () => {
  const f = fixture(); const launches = withMaxModel(f); await f.adapter.listModels(PROVIDER); launches.length = 0;
  const { stream, first, connection } = await started(f, callOptions({ model: 'assigned@max' }));
  assert.deepEqual(launches, [{ variant: 'max', model: 'assigned' }]);
  connection.emit('Done'); connection.finish({ stopReason: 'end_turn' }); await first; await collect(stream);
  const standard = await started(f, callOptions({ sessionId: 'session-2' })); assert.deepEqual(launches.at(-1), {});
  standard.connection.emit('Done'); standard.connection.finish({ stopReason: 'end_turn' }); await standard.first; await collect(standard.stream);
});

test('adapter approves only registered DSH bridge tools for the active native session', async () => {
  const f = fixture(); const request = callOptions({ tools: [{ name: 'read', description: 'Read', parameters: {} }] });
  const { stream, first, connection } = await started(f, request);
  const { approveTool } = connection.handlers;
  assert.equal(approveTool('read', 'native-1'), true); assert.equal(approveTool('write', 'native-1'), false); assert.equal(approveTool('read', 'native-9'), false);
  f.bridge.call(); await first; await collect(stream); f.adapter.dispose();
  assert.equal(approveTool('read', 'native-1'), false);
});

test('DSH MCP approval does not fail a turn and the actual tool result resumes the same prompt', async () => {
  const f = fixture(); const request = callOptions({ tools: [{ name: 'functions.read', description: 'Read', parameters: {} }] });
  const { stream, first, connection } = await started(f, request);
  const approval = { sessionId: 'native-1', options: [{ kind: 'allow_once', optionId: 'allow' }, { kind: 'reject_once', optionId: 'reject' }],
    toolCall: { rawInput: { serverName: 'dsh', _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'functions.read' } } } };
  assert.deepEqual(permissionOutcome(approval, connection.handlers), { outcome: { outcome: 'selected', optionId: 'allow' } });
  f.bridge.call('functions.read', { file: 'a' });
  const chunks = [(await first).value, ...await collect(stream)];
  assert.equal(chunks.at(-1).reason.kind, 'tool-calls');
  const result = { role: 'tool', toolCallId: 'call-0', content: [{ type: 'text', text: 'Actual DSH result' }] };
  const resume = f.adapter.stream({ ...request, messages: [...request.messages, assistant(chunks.filter(item => item.type === 'block-end').map(item => item.block)), result] });
  const resumed = resume.next(); await tick();
  assert.deepEqual(f.bridge.results, [result]); assert.equal(f.connections.length, 1);
  connection.emit('Done.'); connection.finish({ stopReason: 'end_turn' });
  assert.equal([(await resumed).value, ...await collect(resume)].at(-1).reason.kind, 'stop');
});

test('one denied native or unknown MCP request can recover without executing a DSH tool', async () => {
  for (const rawInput of [{ command: 'shell' }, { serverName: 'other', _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'read' } },
    { serverName: 'dsh', _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'unknown' } }]) {
    const f = fixture(); const { stream, first, connection } = await started(f, callOptions({ tools: [{ name: 'read', description: 'Read', parameters: {} }] }));
    const outcome = permissionOutcome({ sessionId: 'native-1', options: [{ kind: 'reject_once', optionId: 'reject' }], toolCall: { rawInput } }, connection.handlers);
    assert.deepEqual(outcome, { outcome: { outcome: 'selected', optionId: 'reject' } });
    connection.emit('Recovered through the permitted bridge.'); connection.finish({ stopReason: 'end_turn' });
    const chunks = [(await first).value, ...await collect(stream)];
    assert.equal(chunks.at(-1).reason.kind, 'stop');
    assert.equal(f.bridge.pending.size, 0); assert.equal(f.connections.length, 1); f.adapter.dispose();
  }
});

test('repeated bridge-external permission requests terminate without approving or executing them', async () => {
  const f = fixture(); const { stream, first, connection } = await started(f, callOptions({ tools: [{ name: 'read', description: 'Read', parameters: {} }] }));
  const request = { sessionId: 'native-1', options: [{ kind: 'reject_once', optionId: 'reject' }], toolCall: { rawInput: { command: 'shell' } } };
  for (let index = 0; index < 3; index++) {
    assert.deepEqual(permissionOutcome(request, connection.handlers), { outcome: { outcome: 'selected', optionId: 'reject' } });
  }
  const chunks = [(await first).value, ...await collect(stream)];
  assert.equal(chunks.at(-1).reason.failure.code, 'UNSUPPORTED_OPTION');
  assert.match(chunks.at(-1).reason.failure.message, /repeatedly requested permission outside/u);
  assert.equal(connection.closed, true); assert.equal(f.bridge.pending.size, 0); assert.equal(f.connections.length, 1);
});

test('concurrent discovery shares one CLI session and a new epoch starts a fresh one', async () => {
  const f = fixture();
  const [a, b, c] = await Promise.all([f.adapter.discover(), f.adapter.discover(), f.adapter.listModels(PROVIDER)]);
  assert.deepEqual(a.map(item => item.id), ['assigned']); assert.deepEqual(b, a); assert.deepEqual(c, a);
  assert.equal(f.connections.length, 1); a[0].name = 'mutated'; assert.equal(b[0].name, 'Assigned model');
  f.adapter.invalidate(); await f.adapter.discover(); assert.equal(f.connections.length, 2);
});

const readTool = [{ name: 'read', description: 'Read', parameters: {} }];
const systemPrompt = { role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] };
const compactCheckpoint = id => ({ role: 'user', id: `ckpt-${id}`, source: { kind: 'compact-checkpoint', compactionId: id }, content: [{ type: 'text', text: `summary ${id}` }] });
const summarize = messages => callOptions({ purpose: 'compaction', maxTokens: 100, tools: readTool, messages: [...messages, user('Condense the conversation above.')] });

test('DSH compaction runs natively on the TRAE model, tool-free, beside a parked chat', async () => {
  const f = fixture(); const main = await started(f, callOptions({ tools: readTool })); f.bridge.call(); await main.first; await collect(main.stream);
  const request = Object.freeze(summarize([user('hello')]));
  const { stream, first, connection } = await started(f, request);
  assert.ok(f.adapter.runs.has('compaction:session-1')); assert.equal(connection.launch.mcp, undefined); assert.deepEqual(f.bridge.tools, []);
  const prompt = JSON.parse(connection.promptParams.prompt[0].text);
  assert.match(prompt.instruction, /summarization request/); assert.match(prompt.instruction, /under 100 tokens/); assert.doesNotMatch(prompt.instruction, /dsh MCP/);
  connection.emit('Thinking', 'agent_thought_chunk'); connection.emit('## Summary');
  connection.finish({ stopReason: 'end_turn', usage: { outputTokens: 100, thoughtTokens: 40 } });
  const chunks = [(await first).value, ...await collect(stream)];
  assert.equal(chunks.at(-1).reason.kind, 'stop'); assert.deepEqual(chunks.filter(item => item.type === 'block-end').at(-1).block, { type: 'text', text: '## Summary' });
  assert.equal(connection.closed, true); assert.equal(main.connection.closed, false); assert.ok(f.adapter.runs.has('session-1')); f.adapter.dispose();
});

test('oversized compaction summarizes balanced chunks before committing a final summary', { timeout: 5000 }, async () => {
  const f = fixture();
  const text = String.fromCharCode(92).repeat(300_000);
  const call = assistant([{ type: 'tool-call', id: 'call-1', name: 'read', arguments: '{}' }]);
  const result = { role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: 'file contents' }] };
  const request = summarize([systemPrompt, user(text), call, result, user(text)]);
  assert.ok(transcript(request).length > TRAE_MAX_INPUT_CHARS);
  const done = collect(f.adapter.stream(request));
  const sent = [];
  for (const answer of ['first half', 'second half', '## Final checkpoint']) {
    while (!f.connections[sent.length]?.promptParams) await tick();
    const connection = f.connections[sent.length];
    const prompt = connection.promptParams.prompt[0].text;
    assert.ok(prompt.length <= TRAE_MAX_INPUT_CHARS);
    assert.equal(connection.launch.mcp, undefined);
    sent.push(JSON.parse(prompt).messages);
    connection.emit(answer);
    connection.finish({ stopReason: 'end_turn', usage: { outputTokens: 10 } });
  }
  const chunks = await done;
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  assert.deepEqual(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text), ['## Final checkpoint']);
  assert.ok(sent.every(messages => messages[0].role === 'system'));
  const pair = sent.slice(0, 2).find(messages => messages.some(message => message.role === 'tool'));
  assert.ok(pair.some(message => message.content.some(block => block.id === 'call-1')));
  assert.deepEqual(sent[2].slice(1, -1).map(message => message.content[0].text), ['first half', 'second half']);
  assert.deepEqual(sent[2].at(-1).content, request.messages.at(-1).content);
  assert.equal(f.adapter.runs.size, 0);
});

test('ordinary one-step ACP usage is forwarded when both counters are available', async () => {
  const f = fixture();
  const { stream, first, connection } = await started(f, callOptions());
  connection.emit('Done');
  connection.finish({ stopReason: 'end_turn',
    usage: { inputTokens: 30, outputTokens: 4, totalTokens: 34, cachedReadTokens: 20, cachedWriteTokens: 5, thoughtTokens: 2 } });
  const chunks = [(await first).value, ...await collect(stream)];
  assert.deepEqual(chunks.at(-2), { type: 'usage', usage: {
    inputTokens: 5, outputTokens: 4, totalTokens: 34, cacheReadTokens: 20, cacheWriteTokens: 5, reasoningTokens: 2,
  } });
  assert.equal(chunks.at(-1).replayState, undefined);
});

  test('a native multi-request turn forwards its final request and withholds the remainder', async () => {
    const { stream, first, connection } = await started(fixture(), callOptions());
    const turn = { inputTokens: 250, outputTokens: 12 };
    connection.emit('Done');
    connection.finish({ stopReason: 'end_turn', usage: turn, _meta: {
      '_trae/tokenUsage': { turn, last: { inputTokens: 130, outputTokens: 5 }, contextWindow: { used: 135, size: 1000 } },
    } });
    const chunks = [(await first).value, ...await collect(stream)];
    assert.deepEqual(chunks.at(-2), { type: 'usage', usage: { inputTokens: 130, outputTokens: 5 } });
    assert.deepEqual(chunks.at(-1).replayState.response.traeResponseMetrics, {
      turn: { input: 120, output: 7, cacheRead: null, cacheWrite: 0 }, context: { used: 135, size: 1000 },
    });
  });

  test('a resumed native turn forwards its final request and withholds the rest with its cache buckets', async () => {
    const f = fixture(); const request = callOptions({ tools: [{ name: 'read', description: 'read', parameters: {} }] });
    const { stream, first, connection } = await started(f, request);
    connection.emit('Reading.'); f.bridge.call();
    const chunks = [(await first).value, ...await collect(stream)];
    const blocks = chunks.filter(item => item.type === 'block-end').map(item => item.block);
    const result = { role: 'tool', toolCallId: 'call-0', content: [{ type: 'text', text: 'ok' }] };
    const next = f.adapter.stream(callOptions({ tools: request.tools, messages: [...request.messages, assistant(blocks), result] }));
    const resumed = next.next(); await tick();
    assert.deepEqual(f.bridge.results, [result]);
    const turn = { inputTokens: 1000, outputTokens: 40, cachedReadTokens: 800, cachedWriteTokens: 100 };
    connection.emit('Done.');
    connection.finish({ stopReason: 'end_turn', usage: turn, _meta: { '_trae/tokenUsage': { turn,
      last: { inputTokens: 300, outputTokens: 10, cachedReadTokens: 250, cachedWriteTokens: 20 },
      contextWindow: { used: 310, size: 1000 },
    } } });
    const done = [(await resumed).value, ...await collect(next)]; assert.equal(done.at(-1).reason.kind, 'stop');
    assert.deepEqual(done.filter(chunk => chunk.type === 'usage'), [{ type: 'usage', usage: { inputTokens: 30, outputTokens: 10, cacheReadTokens: 250, cacheWriteTokens: 20 } }]);
    assert.deepEqual(done.at(-1).replayState.response.traeResponseMetrics, {
      turn: { input: 700, output: 30, cacheRead: 550, cacheWrite: 80 }, context: { used: 310, size: 1000 },
    });
    const event = { type: 'assistant/message', data: { message: { ...assistant([]), source: { ...assistant([]).source, replayState: done.at(-1).replayState } } } };
    assert.deepEqual(metricsProjection.wire.viewSchema.parse(metricsProjection.apply(metricsProjection.init(), event)), {
      input: 700, output: 30, cacheRead: 550, cacheWrite: 80, knownCacheInput: 700, context: { used: 310, size: 1000 },
    });
  });

  test('an inconsistent native ledger withholds the whole turn instead of forwarding a sample', async () => {
    const { stream, first, connection } = await started(fixture(), callOptions());
    const turn = { inputTokens: 100, outputTokens: 10 };
    connection.emit('Done');
    connection.finish({ stopReason: 'end_turn', usage: turn, _meta: { '_trae/tokenUsage': { turn, last: { inputTokens: 130, outputTokens: 5 } } } });
    const chunks = [(await first).value, ...await collect(stream)];
    assert.equal(chunks.some(chunk => chunk.type === 'usage'), false);
    assert.deepEqual(chunks.at(-1).replayState.response.traeResponseMetrics, { turn: { input: 100, output: 10, cacheRead: null, cacheWrite: 0 } });
  });

  test('a native turn without a readable aggregate still forwards its final request', async () => {
    const { stream, first, connection } = await started(fixture(), callOptions());
    connection.emit('Done');
    connection.finish({ stopReason: 'end_turn', _meta: { '_trae/tokenUsage': { last: { inputTokens: 130, outputTokens: 5 }, contextWindow: { used: 135, size: 1000 } } } });
    const chunks = [(await first).value, ...await collect(stream)];
    assert.deepEqual(chunks.at(-2), { type: 'usage', usage: { inputTokens: 130, outputTokens: 5 } });
    assert.deepEqual(chunks.at(-1).replayState.response.traeResponseMetrics, { context: { used: 135, size: 1000 } });
  });

  test('native turn split keeps unknown remainders unknown and drops empty ones', () => {
    const turn = { input: 250, output: 12, cacheRead: null, cacheWrite: 0 };
    assert.deepEqual(splitTurnMetrics(turn, { inputTokens: 250, outputTokens: 12 }), { sample: { inputTokens: 250, outputTokens: 12 }, withheld: undefined });
    assert.deepEqual(splitTurnMetrics(null, { inputTokens: 130, outputTokens: 5 }), { sample: { inputTokens: 130, outputTokens: 5 }, withheld: null });
    assert.deepEqual(splitTurnMetrics(turn), { withheld: turn });
    assert.deepEqual(splitTurnMetrics({ ...turn, cacheRead: 200 }, { inputTokens: 130, outputTokens: 5 }), {
      sample: { inputTokens: 130, outputTokens: 5 }, withheld: { input: 120, output: 7, cacheRead: null, cacheWrite: 0 },
    });
  });

  test('TRAE Timeline reports are isolated tool-free capped native calls', async () => {
  for (const used of [10, 101, undefined]) {
    const f = fixture();
    const main = await started(f, callOptions({ tools: readTool }));
    f.bridge.call(); await main.first; await collect(main.stream);
    const report = callOptions({ purpose: 'timeline-report', maxTokens: 100, tools: readTool });
    const { stream, first, connection } = await started(f, report);
    assert.equal(connection.launch.mcp, undefined);
    assert.match(JSON.parse(connection.promptParams.prompt[0].text).instruction, /under 100 tokens/);
    connection.emit('Report'); connection.finish({ stopReason: 'end_turn', usage: { inputTokens: 30, outputTokens: used } });
    const chunks = [(await first).value, ...await collect(stream)];
    assert.equal(chunks.at(-1).reason.kind, used === 10 ? 'stop' : 'error');
    assert.equal(main.connection.closed, false);
    assert.equal(connection.closed, true);
    f.adapter.dispose();
  }
});

test('TRAE rejects invalid Timeline caps before starting any native session', async () => {
  const f = fixture();
  for (const maxTokens of [0, -1, 1.5, NaN]) {
    const chunks = await collect(f.adapter.stream(callOptions({ purpose: 'timeline-report', maxTokens })));
    assert.equal(chunks.at(-1).reason.failure.code, 'UNSUPPORTED_OPTION');
  }
  assert.equal(f.connections.length, 0);
});

test('a native compaction over the requested cap, or without reported output tokens, fails without truncation', async () => {
  for (const [usage, pattern] of [[{ outputTokens: 101 }, /101 output tokens, over the requested cap of 100/], [undefined, /could not be verified/]]) {
    const f = fixture(); const { stream, first, connection } = await started(f, summarize([user('hello')]));
    connection.emit('## Summary'); connection.finish({ stopReason: 'end_turn', ...(usage ? { usage } : {}) });
    const chunks = [(await first).value, ...await collect(stream)];
    assert.equal(chunks.at(-1).reason.kind, 'error'); assert.match(chunks.at(-1).reason.failure.message, pattern);
    assert.equal(f.adapter.runs.size, 0); assert.equal(connection.closed, true);
  }
  const f = fixture();
  for (const maxTokens of [0, 1.5]) {
    const failed = await collect(f.adapter.stream(callOptions({ purpose: 'compaction', maxTokens })));
    assert.equal(failed.at(-1).reason.failure.code, 'UNSUPPORTED_OPTION');
  }
  assert.equal(f.connections.length, 0);
});

test('an uncapped compaction is still tool-free and never trips the lost-run check', async () => {
  const f = fixture();
  const history = [user('go'), { role: 'assistant', source: { provider: 'trae-cn-enterprise' }, content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] }];
  const { maxTokens, ...uncapped } = summarize(history);
  const { stream, first, connection } = await started(f, uncapped);
  assert.equal(connection.launch.mcp, undefined);
  const prompt = JSON.parse(connection.promptParams.prompt[0].text);
  assert.match(prompt.instruction, /summarization request/); assert.doesNotMatch(prompt.instruction, /tokens\./);
  connection.emit('## Summary'); connection.finish({ stopReason: 'end_turn' });
  const chunks = [(await first).value, ...await collect(stream)];
  assert.equal(chunks.at(-1).reason.kind, 'stop'); f.adapter.dispose();
});

async function parkedWithHistory(f, messages) {
  const request = callOptions({ tools: readTool, messages });
  const step = await started(f, request); f.bridge.call();
  const chunks = [(await step.first).value, ...await collect(step.stream)];
  return { request, connection: step.connection, logged: assistant(chunks.filter(item => item.type === 'block-end').map(item => item.block)) };
}

test('mid-turn compaction rebuilds the native session from the validated compacted history', async () => {
  const f = fixture(); const history = [systemPrompt, user('old 1'), user('old 2'), user('recent')];
  const { request, connection, logged } = await parkedWithHistory(f, history);
  const result = { role: 'tool', toolCallId: 'call-0', content: [{ type: 'text', text: 'r1' }] };
  const rebuiltSystem = {
    ...systemPrompt,
    id: 'rebuilt-system',
    source: { kind: 'system-prompt', sections: [{ name: 'tools:sdk', contentIndex: 0 }] },
    content: [{ type: 'text', text: 'Updated system instructions after compaction' }],
  };
  const compacted = [rebuiltSystem, compactCheckpoint('c1'), user('recent'), logged, result];
  const next = f.adapter.stream({ ...request, messages: compacted }); const resumed = next.next(); await tick();
  assert.equal(f.bridge.results, undefined, 'old tool responses are not released to the retired session');
  assert.equal(connection.closed, true);
  const fresh = f.connections.at(-1);
  assert.notEqual(fresh, connection);
  assert.deepEqual(JSON.parse(fresh.promptParams.prompt[0].text).messages, JSON.parse(transcript({ messages: compacted })).messages);
  assert.equal(f.adapter.runs.get('session-1').prefix.length, compacted.length);
  f.bridge.call(); const chunks = [(await resumed).value, ...await collect(next)]; assert.equal(chunks.at(-1).reason.kind, 'tool-calls');
  // The following step compares against the compacted view directly; a second compaction may shadow everything before the call.
  const again = assistant(chunks.filter(item => item.type === 'block-end').map(item => item.block));
  const result2 = { role: 'tool', toolCallId: 'call-0', content: [{ type: 'text', text: 'r2' }] };
  const last = f.adapter.stream({ ...request, messages: [systemPrompt, compactCheckpoint('c2'), again, result2] }); const done = last.next(); await tick();
  assert.equal(f.bridge.results, undefined); assert.equal(f.connections.length, 3);
  assert.equal(fresh.closed, true);
  const final = f.connections.at(-1);
  final.emit('Done.'); final.finish({ stopReason: 'end_turn' });
  assert.equal([(await done).value, ...await collect(last)].at(-1).reason.kind, 'stop');
});

test('a compaction that changes the retained tail or is not at the head still closes the parked run', async () => {
  const history = [systemPrompt, user('old 1'), user('recent')];
  for (const shape of ['tail', 'position', 'system', 'foreign-system']) {
    const f = fixture(); const { request, connection, logged } = await parkedWithHistory(f, history);
    const result = { role: 'tool', toolCallId: 'call-0', content: [] };
    const messages = {
      tail: [systemPrompt, compactCheckpoint('c1'), user('rewritten'), logged, result],
      position: [systemPrompt, user('old 1'), compactCheckpoint('c1'), user('recent'), logged, result],
      system: [compactCheckpoint('c1'), user('recent'), logged, result],
      'foreign-system': [{ ...systemPrompt, source: { kind: 'runtime-context' } }, compactCheckpoint('c1'), user('recent'), logged, result],
    }[shape];
    const failed = await collect(f.adapter.stream({ ...request, messages }));
    assert.equal(failed.at(-1).reason.failure.code, 'INVALID_REPLAY_STATE', shape);
    assert.equal(connection.closed, true); assert.equal(f.bridge.results, undefined); assert.equal(f.connections.length, 1);
  }
});

test('a conversation over the single-prompt cap loads verbatim in bounded parts of one native session', async () => {
  const f = fixture();
  const big = callOptions({ messages: [user('x'.repeat(TRAE_MAX_INPUT_CHARS))] });
  const done = collect(f.adapter.stream(big)); await tick();
  const connection = f.connections[0]; const first = connection.promptParams.prompt[0].text;
  assert.ok(first.length <= TRAE_MAX_INPUT_CHARS); assert.match(first, /reply only ACK/u);
  connection.emit('ACK'); connection.finish({ stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 1 } }); await tick();
  const last = connection.promptParams.prompt[0].text;
  assert.ok(last.length <= TRAE_MAX_INPUT_CHARS); assert.match(last, /This is the final part/u);
  const payload = part => part.split('BEGIN DSH PAYLOAD\n')[1].split('\nEND DSH PAYLOAD')[0];
  assert.equal(payload(first) + payload(last), transcript(big));
  connection.emit('Loaded'); connection.finish({ stopReason: 'end_turn', usage: { inputTokens: 200, outputTokens: 4 } });
  const chunks = await done;
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  assert.deepEqual(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text), ['Loaded']);
  assert.equal(chunks.some(chunk => chunk.type === 'usage'), false, 'the final transfer prompt is not the whole DSH request');
  assert.deepEqual(chunks.at(-1).replayState.response.traeResponseMetrics.turn, {
    input: 300, output: 5, cacheRead: null, cacheWrite: 0,
  });
  assert.equal(f.connections.length, 1); f.adapter.dispose();
});

test('a CLI input_too_large rejection is a context overflow; other JSON-RPC rejections name their code', async () => {
  for (const [error, code, pattern] of [
    [Object.assign(new Error('Invalid JSON-RPC message.'), { code: 'INVALID_RESPONSE', rpcCode: -32602, rpcReason: 'input_too_large' }), 'CONTEXT_WINDOW_EXCEEDED', /over its input limit/u],
    [Object.assign(new Error('Invalid JSON-RPC message.'), { code: 'INVALID_RESPONSE', rpcCode: -32000, contextOverflow: true }), 'CONTEXT_WINDOW_EXCEEDED', /over its input limit/u],
    [Object.assign(new Error('Invalid JSON-RPC message.'), { code: 'INVALID_RESPONSE', rpcCode: -32603 }), 'INVALID_REQUEST', /JSON-RPC error -32603/u],
  ]) {
    const f = fixture({ promptReject: error });
    const failed = (await collect(f.adapter.stream(callOptions()))).at(-1).reason.failure;
    assert.equal(failed.code, code); assert.match(failed.message, pattern); assert.equal(f.adapter.runs.size, 0);
  }
});

test('native compaction drops hidden reasoning from its transcript so long histories stay within the input limit', async () => {
  const f = fixture();
  const history = [user('go'), { role: 'assistant', content: [{ type: 'reasoning', text: 'r'.repeat(TRAE_MAX_INPUT_CHARS) }, { type: 'text', text: 'done' }] }];
  const { stream, first, connection } = await started(f, summarize(history));
  const prompt = JSON.parse(connection.promptParams.prompt[0].text);
  assert.deepEqual(prompt.messages[1].content, [{ type: 'text', text: 'done' }]);
  connection.emit('## Summary'); connection.finish({ stopReason: 'end_turn', usage: { outputTokens: 5 } });
  assert.equal([(await first).value, ...await collect(stream)].at(-1).reason.kind, 'stop'); f.adapter.dispose();
});

test('compaction transcript drops bridge provenance but keeps tool pairing; normal transcripts keep it', () => {
  const withProvenance = [
    { role: 'user', id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] },
    { role: 'tool', id: 'm2', toolCallId: 'call-1', source: { kind: 'tool' }, content: [{ type: 'text', text: 'result' }] },
  ];
  const compact = JSON.parse(transcript({ messages: withProvenance, purpose: 'compaction', maxTokens: 100 }));
  assert.equal('source' in compact.messages[0], false); assert.equal('id' in compact.messages[0], false);
  assert.equal(compact.messages[1].toolCallId, 'call-1'); assert.equal('source' in compact.messages[1], false);
  const normal = JSON.parse(transcript({ messages: withProvenance }));
  assert.deepEqual(normal.messages[0].source, { kind: 'user' }); assert.equal(normal.messages[0].id, 'm1');
});

const policySnapshot = (sandbox, approval) => ({
  ...user(`Current DSH file policy: ${sandbox}. Session workspace: "/actual/project". ${sandbox === 'workspace-write' ? 'Additional writable directories: ["/actual/git"]. ' : ''}Approval prompts are ${approval === 'ask' ? 'enabled' : 'disabled'} in this session.`),
  source: { kind: 'runtime-context', form: 'snapshot' },
});

function assertDshPolicy(instruction) {
  assert.match(instruction, /DSH Desktop owns permission and approval/u);
  assert.match(instruction, /newer DSH context supersedes older context/u);
  assert.match(instruction, /do not restrict DSH MCP tools/u);
  assert.match(instruction, /request the available DSH tool normally/u);
  assert.match(instruction, /forwarding the request only, not execution or escalation/u);
  assert.match(instruction, /a denial or unavailable approval is not permission/u);
  assert.match(instruction, /When approval is disabled, do not request escalation/u);
  assert.match(instruction, /full access does not approve operations that independently require approval/u);
}

test('every DSH sandbox and approval combination reaches initial and completed-session prompts unchanged', async () => {
  for (const sandbox of ['read-only', 'workspace-write', 'danger-full-access']) {
    for (const approval of ['ask', 'never']) {
      const f = fixture();
      try {
        const current = policySnapshot(sandbox, approval);
        const request = callOptions({ messages: [current, user('Perform the authorized task')] });
        const original = structuredClone(request);
        const a = await completed(f, request);
        const initial = JSON.parse(a.connection.promptParams.prompt[0].text);
        assertDshPolicy(initial.instruction); assert.deepEqual(initial.messages, request.messages);
        const changed = policySnapshot(sandbox === 'read-only' ? 'workspace-write' : 'read-only', approval === 'ask' ? 'never' : 'ask');
        const b = await completed(f, { ...request, messages: [...request.messages, a.logged, changed, user('Continue under the changed policy')] });
        const delta = JSON.parse(b.connection.promptParams.prompt[0].text);
        assertDshPolicy(delta.instruction);
        assert.deepEqual(delta.messages, [changed, user('Continue under the changed policy')]);
        assert.equal(f.connections.length, 1); assert.deepEqual(request, original);
      } finally { f.adapter.dispose(); }
    }
  }
});

test('parked tools forward policy switches and DSH denials without granting execution or replaying', async () => {
  for (const sandbox of ['read-only', 'workspace-write', 'danger-full-access']) {
    for (const approval of ['ask', 'never']) {
      const f = fixture();
      try {
        const request = callOptions({ tools: readTool, messages: [policySnapshot('workspace-write', 'ask'), user('Read the requested file')] });
        const step = await started(f, request); f.bridge.call();
        const chunks = [(await step.first).value, ...await collect(step.stream)];
        const logged = assistant(chunks.filter(item => item.type === 'block-end').map(item => item.block));
        const result = { role: 'tool', toolCallId: 'call-0', isError: true, content: [{ type: 'text', text: 'DSH denied the operation: approval unavailable.' }] };
        const changed = policySnapshot(sandbox, approval);
        const next = await started(f, { ...request, messages: [...request.messages, logged, result, changed] });
        assert.deepEqual(f.bridge.results, [result]);
        assertDshPolicy(f.bridge.update.context.instruction);
        assert.deepEqual(f.bridge.update.context.context, [{ position: 1, message: changed }]);
        assert.equal(f.bridge.pending.size, 0); assert.equal(f.connections.length, 1);
        next.connection.emit('The DSH denial remains in effect.'); next.connection.finish({ stopReason: 'end_turn' });
        assert.equal([(await next.first).value, ...await collect(next.stream)].at(-1).reason.kind, 'stop');
      } finally { f.adapter.dispose(); }
    }
  }
});

test('tool-free auxiliary instructions do not invite DSH tool calls or escalation', () => {
  for (const purpose of ['compaction', 'timeline-report']) {
    const payload = JSON.parse(transcript(callOptions({ purpose, maxTokens: 100, messages: [policySnapshot('danger-full-access', 'ask'), user('Summarize')] })));
    assert.match(payload.instruction, /No tools are available|no tools are available/u);
    assert.doesNotMatch(payload.instruction, /request the available DSH tool|sandbox_permissions/u);
  }
});

async function completed(f, request, text = 'answer') {
  const step = await started(f, request);
  step.connection.emit(text); step.connection.finish({ stopReason: 'end_turn' });
  const chunks = [(await step.first).value, ...await collect(step.stream)];
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  return { connection: step.connection, logged: assistant(chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block)) };
}

test('three explicit user turns reuse one native session and send only new messages', async () => {
  const f = fixture(); let request = callOptions();
  for (let index = 0; index < 3; index++) {
    const { connection, logged } = await completed(f, request);
    const payload = JSON.parse(connection.promptParams.prompt[0].text);
    assert.equal(payload.protocol, index ? 'dsh-trae-delta/v1' : 'dsh-trae-transcript/v1');
    assert.deepEqual(payload.messages, index ? [user(`task ${index}`)] : request.messages);
    request = { ...request, messages: [...request.messages, logged, user(`task ${index + 1}`)] };
  }
  assert.equal(f.connections.length, 1); f.adapter.dispose();
  assert.equal(f.connections[0].closed, true); assert.equal(f.adapter.sessions.size, 0);
});

test('a session-handoff agent message is an explicit next task, not runtime context', async () => {
  const f = fixture(); const request = callOptions(); const first = await completed(f, request);
  const handoff = { ...user('[Message from session "Review Plugin"] Continue the requested implementation.'),
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'review-session' } };
  const next = await completed(f, { ...request, messages: [...request.messages, first.logged,
    { ...user('Current runtime facts.'), source: { kind: 'runtime-context', form: 'snapshot' } }, handoff] });
  const payload = JSON.parse(next.connection.promptParams.prompt[0].text);
  assert.equal(payload.protocol, 'dsh-trae-delta/v1');
  assert.deepEqual(payload.messages.map(message => message.source?.kind), ['runtime-context', 'agent-message']);
  assert.equal(f.connections.length, 1); f.adapter.dispose();
});

test('producer context and rewind markers alone cannot replay a completed response', async () => {
  for (const kind of ['compact-checkpoint', 'dsh-rewind', 'model-selection', 'ptc-mode', 'runtime-context',
    'session-reference', 'skill-catalog', 'time-context']) {
    const f = fixture(); const request = callOptions(); const first = await completed(f, request);
    const context = { ...user(`context ${kind}`), source: { kind } };
    const chunks = await collect(f.adapter.stream({ ...request, messages: [...request.messages, first.logged, context] }));
    assert.equal(chunks.at(-1).reason.failure.code, 'INVALID_REPLAY_STATE', kind);
    assert.equal(f.connections.length, 1, kind); f.adapter.dispose();
  }
});

test('cumulative DSH history can exceed the character cap while the next native prompt stays small', async () => {
  const f = fixture(); const first = callOptions({ messages: [user('a'.repeat(600_000))] });
  const a = await completed(f, first);
  const second = { ...first, messages: [...first.messages, a.logged, user('b'.repeat(600_000))] };
  assert.ok(transcript(second).length > TRAE_MAX_INPUT_CHARS);
  const b = await completed(f, second);
  assert.ok(b.connection.promptParams.prompt[0].text.length < TRAE_MAX_INPUT_CHARS);
  assert.equal(JSON.parse(b.connection.promptParams.prompt[0].text).messages.length, 1);
  assert.equal(f.connections.length, 1); f.adapter.dispose();
});

test('a completed session starts a new prompt, parks a tool and resumes its real result', async () => {
  const f = fixture(); const first = callOptions({ tools: readTool }); const a = await completed(f, first);
  const request = { ...first, messages: [...first.messages, a.logged, user('read now')] };
  const step = await started(f, request); f.bridge.call();
  const chunks = [(await step.first).value, ...await collect(step.stream)];
  const logged = assistant(chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block));
  const result = { role: 'tool', toolCallId: 'call-0', content: [{ type: 'text', text: 'actual result' }] };
  const next = await started(f, { ...request, messages: [...request.messages, logged, result] });
  assert.deepEqual(f.bridge.results, [result]);
  next.connection.emit('done'); next.connection.finish({ stopReason: 'end_turn' });
  assert.equal([(await next.first).value, ...await collect(next.stream)].at(-1).reason.kind, 'stop');
  assert.equal(f.connections.length, 1); f.adapter.dispose();
});

test('changed system instructions reach the next prompt without resending unchanged history', async () => {
  const f = fixture(); const first = callOptions({ messages: [systemPrompt, user('hello')], system: 'old' });
  const a = await completed(f, first);
  const revised = { ...systemPrompt, content: [{ type: 'text', text: 'new system' }] };
  const b = await completed(f, { ...first, system: 'new', messages: [revised, first.messages[1], a.logged, user('next')] });
  const payload = JSON.parse(b.connection.promptParams.prompt[0].text);
  assert.deepEqual(payload.systemMessage, revised); assert.equal(payload.system, 'new');
  assert.deepEqual(payload.messages, [user('next')]); assert.equal(f.connections.length, 1); f.adapter.dispose();
});

test('compaction, history edits, model/effort and tool changes rebuild a completed session', async () => {
  for (const change of ['compaction', 'history', 'model', 'effort', 'tools']) {
    const f = fixture(); const request = callOptions(); const a = await completed(f, request);
    let next = { ...request, messages: [...request.messages, a.logged, user('next')] };
    if (change === 'compaction') next.messages = [compactCheckpoint('new'), a.logged, user('next')];
    if (change === 'history') next.messages[0] = user('edited');
    if (change === 'model') { next.model = 'assigned@max'; withMaxModel(f); }
    if (change === 'effort') { withEffortControl(f); await f.adapter.listModels(PROVIDER); next.reasoningEffort = 'high'; }
    if (change === 'tools') next.tools = readTool;
    const b = await completed(f, next);
    assert.notEqual(a.connection, b.connection, change); assert.equal(a.connection.closed, true, change);
    assert.equal(JSON.parse(b.connection.promptParams.prompt[0].text).protocol, 'dsh-trae-transcript/v1');
    f.adapter.dispose();
  }
});

test('completed-response duplication is refused without a second paid prompt', async () => {
  const f = fixture(); const request = callOptions(); const a = await completed(f, request);
  const chunks = await collect(f.adapter.stream({ ...request, messages: [...request.messages, a.logged] }));
  assert.equal(chunks.at(-1).reason.failure.code, 'INVALID_REPLAY_STATE');
  assert.equal(a.connection.closed, true); assert.equal(f.connections.length, 1); f.adapter.dispose();
});

test('idle sessions expire and account invalidation clears every completed session', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(); const a = await completed(f, callOptions());
  t.mock.timers.tick(options.parkedTimeoutMs);
  assert.equal(a.connection.closed, true); assert.equal(f.adapter.sessions.size, 0);
  await completed(f, callOptions()); f.adapter.invalidate();
  assert.equal(f.adapter.sessions.size, 0); assert.ok(f.connections.every(connection => connection.closed));
});

test('completed sessions are bounded and oldest eviction does not cancel an active session', async () => {
  const f = fixture();
  for (let index = 0; index <= options.maxParkedRuns; index++) await completed(f, callOptions({ sessionId: `idle-${index}` }));
  assert.equal(f.adapter.sessions.size, options.maxParkedRuns); assert.equal(f.connections[0].closed, true);
  assert.equal(f.connections.at(-1).closed, false); f.adapter.dispose();
});

test('aborting a new incremental prompt closes the retained session without retry', async () => {
  const f = fixture(); const request = callOptions(); const a = await completed(f, request);
  const controller = new AbortController();
  const next = await started(f, { ...request, signal: controller.signal, messages: [...request.messages, a.logged, user('next')] });
  controller.abort();
  assert.equal([(await next.first).value, ...await collect(next.stream)].at(-1).reason.kind, 'aborted');
  assert.equal(a.connection.closed, true); assert.equal(f.adapter.sessions.size, 0); assert.equal(f.connections.length, 1);
});

test('Unicode transcript pieces obey the code-point cap and failed loading cannot activate a task', async () => {
  const f = fixture(); const request = callOptions({ tools: readTool, messages: [user('😀'.repeat(TRAE_MAX_INPUT_CHARS))] });
  const done = collect(f.adapter.stream(request)); await tick();
  const connection = f.connections[0];
  assert.ok(Array.from(connection.promptParams.prompt[0].text).length <= TRAE_MAX_INPUT_CHARS);
  assert.equal(connection.handlers.approveTool('read', 'native-1'), false);
  connection.emit('ACK'); connection.finish({ stopReason: 'max_tokens' });
  const chunks = await done;
  assert.equal(chunks.at(-1).reason.failure.code, 'INVALID_RESPONSE');
  assert.equal(chunks.some(chunk => chunk.type === 'text-delta'), false);
  assert.equal(connection.closed, true); assert.equal(f.connections.length, 1);
});
