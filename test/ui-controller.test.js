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
