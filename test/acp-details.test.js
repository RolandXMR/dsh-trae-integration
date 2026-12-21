import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { AcpConnection, DISALLOWED_TOOLS, acpServeArgs, NATIVE_FEATURES_OFF, inspectModelDetails, modelRoster, permissionOutcome, projectModelDetails } from '../src/acp.js';
import { JsonRpcPeer } from '../src/rpc.js';

const entry = (value, meta) => ({ value, name: `Model ${value}`, ...(meta ? { _meta: { trae: meta, private: 'SECRET' } } : {}) });
const session = (entries, selected = entries[0]?.value) => ({ sessionId: 'discovery-only', configOptions: [
  { id: 'actual-model', category: 'model', type: 'select', currentValue: selected, options: entries },
] });
const effort = (id, values, currentValue = values[0]) => ({ id, type: 'select', options: values.map(value => ({ value, name: value })), currentValue });

function wire(respond) {
  const input = new PassThrough(); const output = new PassThrough(); const requests = [];
  const peer = new JsonRpcPeer({ input, output });
  output.on('data', frame => {
    const request = JSON.parse(frame.toString()); requests.push(request);
    const response = respond(request);
    if (response !== undefined) setImmediate(() => input.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, ...response })}\n`));
  });
  return { peer, requests, close() { peer.close(); } };
}

test('native model facts are bounded projections, not raw metadata or invented output limits', () => {
  const native = session([entry('a', { contextWindow: 200_000, maxContextWindow: 1_000_000, supportsMaxMode: true,
    load: { percent: 575, secret: 'SECRET' }, access: { assessment: { type: 'allowed' } }, dailyQuota: { secret: 'SECRET' }, maxOutputTokens: 64_000 }),
  { ...entry('b', { contextWindow: -1, maxContextWindow: Infinity, supportsMaxMode: 'yes', load: { percent: 1_000_001 } }), description: 'Safe description' }]);
  const models = modelRoster(native).models;
  assert.deepEqual(models, [
    { id: 'a', name: 'Model a', reasoningInspection: 'uninspected', contextWindow: 200_000, maxContextWindow: 1_000_000, supportsMaxMode: true, loadPercent: 575 },
    { id: 'b', name: 'Model b', description: 'Safe description', reasoningInspection: 'uninspected' },
  ]);
  assert.doesNotMatch(JSON.stringify(models), /SECRET|_meta|dailyQuota|assessment|maxOutput/u);
  for (const percent of [0, 133, 193, 575, 1_000_000]) assert.equal(modelRoster(session([entry('p', { load: { percent } })])).models[0].loadPercent, percent);
});

test('model image capability projection preserves explicit modality facts', () => {
  const native = session([
    entry('vision', { contextWindow: 200_000, inputModalities: ['text', 'image'] }),
    entry('text', { contextWindow: 200_000, inputModalities: ['text'] }),
    entry('legacy', { contextWindow: 200_000 }),
  ]);
  const models = modelRoster(native).models;
  assert.equal(models[0].supportsImages, true);
  assert.equal(models[1].supportsImages, false);
  assert.equal(models[2].supportsImages, undefined);
  assert.equal(projectModelDetails([{ id: 'x', name: 'X', supportsImages: true }])[0].supportsImages, true);
});
test('projection enforces model/string/effort bounds and detaches nested lists', () => {
  const models = projectModelDetails([{ id: 'a', name: 'A', reasoningInspection: 'inspected', reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high' },
    { id: 'a', name: 'duplicate' }, { id: '', name: 'empty' }, { id: 'long', name: 'x'.repeat(257) }]);
  assert.equal(models.length, 1); models[0].reasoningEfforts.push('changed');
  assert.equal(projectModelDetails(Array.from({ length: 300 }, (_, i) => ({ id: `${i}`, name: 'M' }))).length, 256);
  const malformed = projectModelDetails([{ id: 'b', name: 'B', reasoningInspection: 'inspected', reasoningEfforts: ['high', 'high'], defaultReasoningEffort: 'high' }]);
  assert.deepEqual(malformed, [{ id: 'b', name: 'B', reasoningInspection: 'uninspected' }]);
  let nested = entry('deep'); for (let i = 0; i < 1000; i++) nested = { options: [nested] };
  assert.deepEqual(modelRoster(session([nested])).models, []);
});

test('selection-only inspection gets per-model offered values, not family-name guesses', async () => {
  const entries = ['seed', 'flash', 'gpt', 'v4', 'dogfood'].map(value => entry(value)); const native = session(entries);
  const controls = { flash: effort('thought_level', ['low', 'medium', 'high', 'max'], 'medium'),
    gpt: effort('reasoning_effort', ['low', 'medium', 'high', 'xhigh'], 'high'),
    v4: effort('thought_level', ['low', 'medium', 'high']), dogfood: effort('thought_level', ['low', 'medium', 'high']) };
  const connection = wire(request => {
    assert.equal(request.method, 'session/set_config_option'); assert.equal(request.params.sessionId, 'discovery-only');
    assert.equal(request.params.configId, 'actual-model');
    return { result: { ...session(entries, request.params.value), configOptions: [...session(entries, request.params.value).configOptions,
      ...(controls[request.params.value] ? [controls[request.params.value]] : [])] } };
  });
  try {
    const models = await inspectModelDetails(connection, native, modelRoster(native).models);
    assert.deepEqual(connection.requests.map(request => request.params.value), ['seed', 'flash', 'gpt', 'v4', 'dogfood']);
    assert.deepEqual(models[0].reasoningEfforts, []); assert.equal(models[0].reasoningInspection, 'inspected');
    assert.deepEqual(models[1].reasoningEfforts, ['low', 'medium', 'high', 'max']); assert.equal(models[1].defaultReasoningEffort, 'medium');
    assert.deepEqual(models[2].reasoningEfforts, ['low', 'medium', 'high', 'xhigh']); assert.equal(models[2].defaultReasoningEffort, 'high');
    assert.deepEqual(models[3].reasoningEfforts, ['low', 'medium', 'high']); assert.deepEqual(models[4].reasoningEfforts, ['low', 'medium', 'high']);
  } finally { connection.close(); }
});

test('optional inspection error, wrong confirmation and malformed control remain unknown while later models work', async () => {
  const entries = ['error', 'wrong', 'malformed', 'good'].map(value => entry(value)); const native = session(entries);
  const connection = wire(request => {
    const id = request.params.value;
    if (id === 'error') return { error: { code: -32603, message: 'SECRET provider details' } };
    const result = session(entries, id === 'wrong' ? 'error' : id);
    if (id === 'malformed') result.configOptions.push(effort('thought_level', ['x'.repeat(65)]));
    if (id === 'good') result.configOptions.push(effort('reasoning_effort', ['high'], 'missing'));
    return { result };
  });
  try {
    const models = await inspectModelDetails(connection, native, modelRoster(native).models);
    assert.deepEqual(models.map(model => model.reasoningInspection), ['uninspected', 'uninspected', 'uninspected', 'inspected']);
    assert.deepEqual(models[3].reasoningEfforts, ['high']); assert.equal(models[3].defaultReasoningEffort, undefined);
    assert.doesNotMatch(JSON.stringify(models), /SECRET/u);
  } finally { connection.close(); }
});

test('standard thought_level category supports arbitrary IDs; duplicate or malformed selectors stay uninspected', async () => {
  const native = session(['category', 'duplicate', 'malformed'].map(value => entry(value)));
  const connection = wire(request => {
    const result = session(native.configOptions[0].options, request.params.value);
    const control = { ...effort('native-random-effort-id', ['low', 'medium', 'high'], 'medium'), category: 'thought_level' };
    if (request.params.value === 'category') result.configOptions.push(control);
    if (request.params.value === 'duplicate') result.configOptions.push(control, effort('reasoning_effort', ['high']));
    if (request.params.value === 'malformed') result.configOptions.push(null);
    return { result };
  });
  try {
    const models = await inspectModelDetails(connection, native, modelRoster(native).models);
    assert.deepEqual(models[0].reasoningEfforts, ['low', 'medium', 'high']); assert.equal(models[0].defaultReasoningEffort, 'medium');
    assert.equal(models[1].reasoningInspection, 'uninspected'); assert.equal(models[2].reasoningInspection, 'uninspected');
  } finally { connection.close(); }
});

test('malformed or truncated grouped effort lists never advertise a partial offered list', async () => {
  const native = session(['malformed-leaf', 'deep-group', 'valid-group'].map(value => entry(value)));
  const connection = wire(request => {
    const result = session(native.configOptions[0].options, request.params.value);
    const control = effort('thought_level', ['low', 'high'], 'high');
    if (request.params.value === 'malformed-leaf') control.options.push(null);
    if (request.params.value === 'deep-group') {
      let group = { value: 'max', name: 'Max' }; for (let i = 0; i < 20; i++) group = { options: [group] };
      control.options.push(group);
    }
    if (request.params.value === 'valid-group') control.options = [{ options: control.options }];
    result.configOptions.push(control); return { result };
  });
  try {
    const models = await inspectModelDetails(connection, native, modelRoster(native).models);
    assert.equal(models[0].reasoningInspection, 'uninspected'); assert.equal(models[1].reasoningInspection, 'uninspected');
    assert.equal(models[0].reasoningEfforts, undefined); assert.equal(models[1].reasoningEfforts, undefined);
    assert.deepEqual(models[2].reasoningEfforts, ['low', 'high']);
  } finally { connection.close(); }
});

test('inspection has bounded total/per-request timeout and does not mark stalled models unsupported', async () => {
  const native = session(['a', 'b', 'c', 'd'].map(value => entry(value))); const connection = wire(() => undefined);
  try {
    const models = await inspectModelDetails(connection, native, modelRoster(native).models, { timeoutMs: 70, requestTimeoutMs: 40 });
    assert.ok(connection.requests.length <= 2); assert.ok(connection.requests.length >= 1);
    assert.ok(models.every(model => model.reasoningInspection === 'uninspected' && model.reasoningEfforts === undefined));
    assert.equal(connection.peer.pending.size, 0);
  } finally { connection.close(); }
});

test('caller cancellation propagates and clears pending optional requests; legacy models remain uninspected', async () => {
  const native = session([entry('a')]); const controller = new AbortController();
  const connection = wire(() => { setImmediate(() => controller.abort()); });
  try {
    await assert.rejects(inspectModelDetails(connection, native, modelRoster(native).models, { signal: controller.signal }), { name: 'AbortError' });
    assert.equal(connection.peer.pending.size, 0);
    const legacy = { sessionId: 'legacy', models: { availableModels: [{ modelId: 'a', name: 'A' }] } };
    assert.deepEqual(await inspectModelDetails(connection, legacy, modelRoster(legacy).models), [{ id: 'a', name: 'A', reasoningInspection: 'uninspected' }]);
    assert.equal(connection.requests.length, 1);
  } finally { connection.close(); }
});

const options = [{ optionId: 'a', kind: 'allow_once' }, { optionId: 'always', kind: 'allow_always' }, { optionId: 'no', kind: 'reject_once' }];
const mcpApproval = (overrides = {}) => ({ sessionId: 's1', options, toolCall: { rawInput: { serverName: 'dsh', _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'read', ...overrides.meta }, ...overrides.input } } });

test('only an MCP call to a registered tool on the dsh server in the run session is approved, once', () => {
  const denied = []; const handlers = { approveTool: (name, sessionId) => name === 'read' && sessionId === 's1', deniedPermission: () => denied.push(1) };
  assert.deepEqual(permissionOutcome(mcpApproval(), handlers), { outcome: { outcome: 'selected', optionId: 'a' } });
  assert.equal(denied.length, 0);
  for (const params of [mcpApproval({ meta: { tool_name: 'other' } }), mcpApproval({ input: { serverName: 'other' } }),
    mcpApproval({ meta: { codex_approval_kind: 'exec' } }), { ...mcpApproval(), sessionId: 's2' },
    { sessionId: 's1', options, toolCall: { title: 'Run shell', rawInput: { command: ['bash'] } } }]) {
    assert.deepEqual(permissionOutcome(params, handlers), { outcome: { outcome: 'selected', optionId: 'no' } });
  }
  assert.equal(denied.length, 5);
  assert.deepEqual(permissionOutcome(mcpApproval(), {}), { outcome: { outcome: 'selected', optionId: 'no' } });
  assert.deepEqual(permissionOutcome({ ...mcpApproval(), options: [] }, handlers), { outcome: { outcome: 'cancelled' } });
});

test('incoming ACP permission requests return allow_once on the wire only for the DSH bridge', async () => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const denied = [];
  const connection = new AcpConnection(child, { maxFrameBytes: 8192, requestTimeoutMs: 1000 }, {
    approveTool: (name, sessionId) => name === 'read' && sessionId === 's1', deniedPermission: () => denied.push(1),
  });
  const cli = new JsonRpcPeer({ input: child.stdin, output: child.stdout, timeoutMs: 1000 });
  try {
    assert.deepEqual(await cli.request('session/request_permission', mcpApproval()), { outcome: { outcome: 'selected', optionId: 'a' } });
    assert.equal(denied.length, 0);
    assert.deepEqual(await cli.request('session/request_permission', mcpApproval({ input: { serverName: 'other' } })), { outcome: { outcome: 'selected', optionId: 'no' } });
    assert.equal(denied.length, 1);
    assert.equal(connection.closed, false);
  } finally { cli.close(); connection.close(); child.stderr.destroy(); }
});

test('native execution surface is closed at the CLI: shell-capable code-mode tools and features stay off', () => {
  for (const tool of ['Monitor', 'CronCreate']) assert.ok(DISALLOWED_TOOLS.includes(tool), tool);
  for (const feature of ['shell_tool', 'unified_exec', 'multi_agent', 'browser_use', 'computer_use']) assert.ok(NATIVE_FEATURES_OFF.includes(feature), feature);
  assert.ok(!NATIVE_FEATURES_OFF.includes('code_mode_host') && !DISALLOWED_TOOLS.includes('exec'), 'exec is the only route to deferred DSH MCP tools');
});

test('acp serve pins only accepted global overrides before the subcommand', () => {
  const args = acpServeArgs();
  assert.ok(args.includes('default_permissions=":read-only"'));
  assert.ok(args.includes('approval_policy="on-request"'));
  assert.ok(!args.includes('--yolo') && !args.includes('--dangerously-bypass-approvals-and-sandbox'));
  // TRAE CLI 0.221.0 ignores `code_mode.*` session flags and announces that as visible agent text.
  assert.ok(!args.some(item => item.startsWith('code_mode.')));
  const overrides = args.flatMap((item, index) => (args[index - 1] === '-c' ? [index] : []));
  assert.ok(overrides.every(index => index < args.indexOf('acp')), 'global -c precedes the subcommand');
  const max = acpServeArgs({ variant: 'max', model: 'GPT-6.1-Sol' });
  assert.deepEqual(max.slice(0, 4), ['-c', 'model_backend_variant="max"', '-c', 'model="GPT-6.1-Sol"']);
  assert.ok(!args.some(item => item.startsWith('mcp_servers=')));
});

test('the configured DSH MCP server gets its own tool deadline without a token in argv', () => {
  const mcp = { url: 'http://127.0.0.1:1234/mcp', token: 'fixture-secret' };
  const args = acpServeArgs({ mcp }, 660_001);
  assert.ok(args.includes('mcp_servers={dsh={url="http://127.0.0.1:1234/mcp", bearer_token_env_var="DSH_TRAE_MCP_TOKEN", tool_timeout_sec=691}}'));
  assert.ok(!args.join(' ').includes(mcp.token));
});
