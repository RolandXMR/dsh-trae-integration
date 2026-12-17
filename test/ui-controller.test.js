import test from 'node:test';
import assert from 'node:assert/strict';
import { createUiController } from '../src/ui-controller.js';
import { resolveOptions, PROVIDER } from '../src/options.js';

function fixture() {
  const options = resolveOptions(); let finish; let request; let cancelled = false; let discoveries = 0;
  const controller = createUiController({
    options, key: 'trae-integration/trae-cn-enterprise', findExecutable: async () => '/approved/traecli',
    credentials: { async readRecord() { return { kind: 'grant', payload: { version: 1, mode: 'cn-enterprise-browser', configuredCliPath: options.cliPath, cliHome: options.cliHome, loginBaseURL: '' } }; } },
    authorization: { begin(req) { request = req; return new Promise(resolve => { finish = resolve; }); }, cancel() { cancelled = true; } },
    adapter: { catalog: [], async listModels(provider) { assert.equal(provider, PROVIDER); }, async discover() { discoveries++; } },
  });
  return { controller, get request() { return request; }, finish(value) { finish(value); }, get cancelled() { return cancelled; }, get discoveries() { return discoveries; } };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
test('existing manual/browser grant loads assigned models and reports authorized status', async () => {
  const options = resolveOptions(); const adapter = { catalog: [], async listModels(provider) { assert.equal(provider, PROVIDER); this.catalog = [{ id: 'assigned', name: 'Assigned model' }]; } };
  const controller = createUiController({ options, key: 'trae-integration/trae-cn-enterprise', adapter,
    findExecutable: async () => '/approved/traecli', authorization: {},
    credentials: { async readRecord() { return { kind: 'grant', payload: { version: 1, mode: 'cn-enterprise-browser', configuredCliPath: options.cliPath, cliHome: options.cliHome, loginBaseURL: '' } }; } },
  });
  const status = await controller.call('status'); assert.equal(status.state, 'authorized'); assert.equal(status.modelCount, 1); assert.equal(status.error, undefined);
});
test('existing grant discovery failure is a usable status, not a failed transport', async () => {
  const options = resolveOptions(); const controller = createUiController({ options, key: 'trae-integration/trae-cn-enterprise',
    findExecutable: async () => '/approved/traecli', authorization: {}, adapter: { catalog: [], async listModels() { throw new Error('private provider error'); } },
    credentials: { async readRecord() { return { kind: 'grant', payload: { version: 1, mode: 'cn-enterprise-browser', configuredCliPath: options.cliPath, cliHome: options.cliHome, loginBaseURL: '' } }; } },
  });
  const status = await controller.call('status'); assert.equal(status.configured, true); assert.equal(status.cliAvailable, true); assert.match(status.error, /Refresh models/u); assert.equal(status.error.includes('private'), false);
});
test('UI invokes registered browser flow and redacts all credential payloads', async () => {
  const f = fixture(); const started = await f.controller.call('start', {});
  assert.equal(started.state, 'pending'); assert.equal(f.request.method, 'browser');
  assert.equal(Object.hasOwn(started, 'payload'), false); assert.equal(Object.hasOwn(started, 'token'), false);
  f.request.interaction.notify({ message: 'Continue', url: 'https://console.enterprise.trae.cn/login' });
  assert.equal((await f.controller.call('status')).notice.message, 'Continue');
  await assert.rejects(f.controller.call('start'), { code: 'INVALID_REQUEST' });
  f.finish({ status: 'authorized' }); await tick(); assert.equal((await f.controller.call('status')).state, 'authorized');
});
test('cancel requires exact attempt ID and stops the registered flow', async () => {
  const f = fixture(); const started = await f.controller.call('start');
  await f.controller.call('cancel', { attemptId: 'wrong' }); assert.equal(f.cancelled, false);
  await f.controller.call('cancel', { attemptId: started.attemptId }); assert.equal(f.cancelled, true); assert.equal(f.request.signal.aborted, true);
  f.finish({ status: 'cancelled' }); await tick(); assert.equal((await f.controller.call('status')).state, 'cancelled');
});
test('refresh uses account discovery; invalid parameters do not authorize', async () => {
  const f = fixture(); await f.controller.call('refresh'); assert.equal(f.discoveries, 1);
  await assert.rejects(f.controller.call('start', { token: 'SECRET' }), { code: 'INVALID_REQUEST' });
  await assert.rejects(f.controller.call('unknown'), { code: 'INVALID_REQUEST' });
});
test('successful refresh clears a post-login catalog error and restores readiness', async () => {
  const options = resolveOptions(); const adapter = { catalog: [], async listModels() { throw new Error('catalog unavailable'); }, async discover() { this.catalog = [{ id: 'assigned', name: 'Assigned model' }]; } };
  const controller = createUiController({ options, key: 'trae-integration/trae-cn-enterprise', adapter,
    findExecutable: async () => '/approved/traecli', authorization: { begin: async () => ({ status: 'authorized' }) },
    credentials: { async readRecord() { return { kind: 'grant', payload: { version: 1, mode: 'cn-enterprise-browser', configuredCliPath: options.cliPath, cliHome: options.cliHome, loginBaseURL: '' } }; } },
  });
  await controller.call('start'); await tick(); assert.ok((await controller.call('status')).error);
  const refreshed = await controller.call('refresh'); assert.equal(refreshed.state, 'authorized'); assert.equal(refreshed.modelCount, 1); assert.equal(refreshed.error, undefined);
});
test('status and refresh publish bounded detached model facts with a consistent count', async () => {
  const options = resolveOptions(); const metadata = { id: 'assigned', name: 'Assigned model', description: 'Assigned model description',
    contextWindow: 200_000, maxContextWindow: 1_000_000, supportsMaxMode: true, loadPercent: 575,
    reasoningInspection: 'inspected', reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high',
    _meta: { token: 'SECRET' }, access: { allowed: true }, dailyQuota: { secret: 'SECRET' }, maxOutputTokens: 64_000 };
  const adapter = { catalog: [{ id: 'assigned', name: 'Assigned model' }], modelDetails: [metadata], async discover() {} };
  const controller = createUiController({ options, key: 'fixture/account', adapter, findExecutable: async () => '/approved/traecli', authorization: {},
    credentials: { async readRecord() { return { kind: 'grant', payload: { version: 1, mode: 'cn-enterprise-browser', configuredCliPath: options.cliPath, cliHome: options.cliHome, loginBaseURL: '' } }; } },
  });
  const status = await controller.call('status'); assert.equal(status.modelCount, status.models.length); assert.equal(status.modelCount, 1);
  assert.equal(status.models[0].loadPercent, 575); assert.deepEqual(status.models[0].reasoningEfforts, ['low', 'high']);
  assert.doesNotMatch(JSON.stringify(status), /SECRET|_meta|dailyQuota|maxOutputTokens|access/u);
  status.models[0].reasoningEfforts.push('changed'); assert.deepEqual(metadata.reasoningEfforts, ['low', 'high']);
  assert.deepEqual((await controller.call('refresh')).models[0].reasoningEfforts, ['low', 'high']);
});
test('status hides prior-account models during pending browser sign-in and without a matching grant', async () => {
  const options = resolveOptions(); let granted = true; let finish;
  const adapter = { catalog: [{ id: 'prior', name: 'Prior account model' }], modelDetails: [{ id: 'prior', name: 'Prior account model' }] };
  const controller = createUiController({ options, key: 'fixture/account', adapter, findExecutable: async () => '/approved/traecli',
    authorization: { begin() { return new Promise(resolve => { finish = resolve; }); }, cancel() {} },
    credentials: { async readRecord() { return granted ? { kind: 'grant', payload: { version: 1, mode: 'cn-enterprise-browser', configuredCliPath: options.cliPath, cliHome: options.cliHome, loginBaseURL: '' } } : undefined; } },
  });
  assert.equal((await controller.call('status')).models.length, 1);
  const pending = await controller.call('start'); assert.deepEqual(pending.models, []); assert.equal(pending.modelCount, 0);
  finish({ status: 'cancelled' }); await tick(); granted = false;
  const unsigned = await controller.call('status'); assert.equal(unsigned.configured, false); assert.deepEqual(unsigned.models, []); assert.equal(unsigned.modelCount, 0);
});
test('a grant removed during initial discovery cannot expose its completed catalog', async () => {
  const options = resolveOptions(); let granted = true;
  const adapter = { catalog: [], async listModels() { this.catalog = [{ id: 'old', name: 'Old account model' }]; granted = false; } };
  const controller = createUiController({ options, key: 'fixture/account', adapter, findExecutable: async () => '/approved/traecli', authorization: {},
    credentials: { async readRecord() { return granted ? { kind: 'grant', payload: { version: 1, mode: 'cn-enterprise-browser', configuredCliPath: options.cliPath, cliHome: options.cliHome, loginBaseURL: '' } } : undefined; } },
  });
  const status = await controller.call('status'); assert.equal(status.configured, false); assert.equal(status.state, 'idle'); assert.deepEqual(status.models, []); assert.equal(status.modelCount, 0);
});
test('controller disposal cancels owned browser flow', async () => {
  const f = fixture(); await f.controller.call('start'); f.controller.dispose(); assert.equal(f.request.signal.aborted, true); assert.equal(f.cancelled, true);
  f.finish({ status: 'cancelled' });
});

test('account status caches quota, refreshes explicitly and shares it with Max rows', async () => {
  const options = resolveOptions(); let reads = 0;
  const grant = { kind: 'grant', payload: { version: 1, mode: 'cn-enterprise-browser', configuredCliPath: options.cliPath,
    cliPath: '/fixture/cli', cliHome: options.cliHome, loginBaseURL: '' } };
  const adapter = { epoch: 0, catalog: [{ id: 'model', name: 'Model' }, { id: 'model@max', name: 'Model Max' },
    { id: 'other', name: 'Other' }], async discover() {} };
  const controller = createUiController({ options, adapter, credentials: { async readRecord() { return grant; } }, authorization: {},
    findExecutable: async () => '/fixture/cli', readInfo: async () => { reads++; return { account: 'fixture@example.com',
      quota: { remaining: 10, limit: 100, reset: 1_800_000_000 }, models: [{ id: 'model', dailyQuota: { remaining: 74.16666, limit: 80 } }] }; } });
  const status = await controller.call('status');
  assert.equal(status.account, 'fixture@example.com');
  assert.deepEqual(status.quota, { remaining: 10, limit: 100, reset: 1_800_000_000 });
  assert.deepEqual(status.models[0].dailyQuota, { remaining: 74.16666, limit: 80 });
  assert.deepEqual(status.models[1].dailyQuota, status.models[0].dailyQuota);
  assert.equal(status.models[2].dailyQuota, undefined);
  await controller.call('status'); assert.equal(reads, 1);
  await controller.call('refresh'); assert.equal(reads, 2);
  controller.dispose();
});

test('account probe failures retain model context and report unavailable quota', async () => {
  const options = resolveOptions();
  const controller = createUiController({ options, adapter: { catalog: [{ id: 'm', name: 'M', contextWindow: 200000 }] },
    credentials: { async readRecord() { return { kind: 'grant', payload: { version: 1, mode: 'cn-enterprise-browser',
      configuredCliPath: options.cliPath, cliPath: '/fixture/cli', cliHome: options.cliHome, loginBaseURL: '' } }; } }, authorization: {},
    findExecutable: async () => '/fixture/cli', readInfo: async () => { throw new Error('SECRET'); } });
  const status = await controller.call('status');
  assert.equal(status.quotaUnavailable, true); assert.equal(status.models[0].contextWindow, 200000);
  assert.doesNotMatch(JSON.stringify(status), /SECRET/u); controller.dispose();
});

test('account replacement during a quota read discards the previous account and quota', async () => {
  const options = resolveOptions(); let finish; let granted = true;
  const grant = { kind: 'grant', payload: { version: 1, mode: 'cn-enterprise-browser', configuredCliPath: options.cliPath,
    cliPath: '/fixture/cli', cliHome: options.cliHome, loginBaseURL: '' } };
  const adapter = { epoch: 0, catalog: [{ id: 'm', name: 'M' }] };
  const controller = createUiController({ options, adapter, authorization: {}, findExecutable: async () => '/fixture/cli',
    credentials: { async readRecord() { return granted ? grant : undefined; } },
    readInfo: () => new Promise(resolve => { finish = resolve; }) });
  const pending = controller.call('status'); await tick(); granted = false; adapter.epoch++;
  finish({ account: 'old@example.com', models: [{ id: 'm', dailyQuota: { remaining: 1, limit: 80 } }] });
  const status = await pending; assert.equal(status.account, undefined); assert.deepEqual(status.models, []);
  assert.equal(status.configured, false); assert.equal(status.state, 'idle'); controller.dispose();
});

test('a valid replacement grant during discovery cannot publish the prior catalog', async () => {
  const options = resolveOptions();
  let grant = { kind: 'grant', payload: { version: 1, mode: 'cn-enterprise-browser', configuredCliPath: options.cliPath,
    cliPath: '/fixture/old', cliHome: options.cliHome, loginBaseURL: '' } };
  const adapter = { catalog: [], async listModels() {
    this.catalog = [{ id: 'old', name: 'Old model' }];
    grant = { ...grant, payload: { ...grant.payload, cliPath: '/fixture/new' } };
  } };
  const controller = createUiController({ options, adapter, authorization: {},
    credentials: { async readRecord() { return grant; } }, findExecutable: async () => '/fixture/old',
    readInfo: async () => { throw new Error('The old account must not be queried'); } });
  const status = await controller.call('status');
  assert.equal(status.configured, true); assert.equal(status.account, undefined); assert.deepEqual(status.models, []);
  controller.dispose();
});

test('sign-out retires the grant, drops the cached account and removes the CLI login', async () => {
  const options = resolveOptions();
  let record = { kind: 'grant', payload: { version: 1, mode: 'cn-enterprise-browser', configuredCliPath: options.cliPath, cliPath: '/fixture/cli', cliHome: options.cliHome, loginBaseURL: '' } };
  let logouts = 0;
  const controller = createUiController({ options, key: 'fixture/account', adapter: { epoch: 0, catalog: [{ id: 'm', name: 'M' }] }, authorization: {},
    credentials: { async readRecord() { return record; }, async modifyRecord(key, mutate) { assert.equal(key, 'fixture/account'); record = await mutate(record); } },
    findExecutable: async () => '/fixture/cli', readInfo: async () => ({ account: 'fixture@example.com', quota: { remaining: 1, limit: 2 } }),
    logout: async (file, given) => { logouts++; assert.equal(file, '/fixture/cli'); assert.equal(given, options); } });
  assert.equal((await controller.call('status')).account, 'fixture@example.com');
  const status = await controller.call('signOut');
  assert.equal(status.configured, false); assert.equal(status.state, 'idle'); assert.equal(status.account, undefined); assert.equal(status.quota, undefined);
  assert.deepEqual(status.models, []); assert.equal(status.error, undefined); assert.equal(logouts, 1);
  assert.deepEqual(record, { kind: 'grant', payload: { version: 1, mode: 'reauth-required' } });
  controller.dispose();
});

test('sign-out still retires the grant when the CLI logout fails or the CLI is missing', async () => {
  const options = resolveOptions();
  let record = { kind: 'grant', payload: { version: 1, mode: 'cn-enterprise-browser', configuredCliPath: options.cliPath, cliPath: '/fixture/cli', cliHome: options.cliHome, loginBaseURL: '' } };
  const credentials = { async readRecord() { return record; }, async modifyRecord(_key, mutate) { record = await mutate(record); } };
  const failed = createUiController({ options, adapter: { catalog: [] }, authorization: {}, credentials, findExecutable: async () => '/fixture/cli',
    logout: async () => { throw Object.assign(new Error('SECRET'), { code: 'AUTH' }); } });
  const status = await failed.call('signOut');
  assert.equal(status.configured, false); assert.match(status.error, /could not clear its saved login/u); assert.equal(JSON.stringify(status).includes('SECRET'), false);
  const missing = createUiController({ options, adapter: { catalog: [] }, authorization: {}, credentials,
    findExecutable: async () => { throw Object.assign(new Error('missing'), { code: 'MISSING_CREDENTIAL' }); }, logout: async () => { assert.fail('must not run'); } });
  const withoutCli = await missing.call('signOut');
  assert.equal(withoutCli.configured, false); assert.equal(withoutCli.cliAvailable, false); assert.equal(withoutCli.error, undefined);
});
