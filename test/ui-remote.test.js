import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const clientSource = readFileSync(resolve(root, 'client.js'), 'utf8');
const hostSource = readFileSync(resolve(root, 'src/ui-remote.js'), 'utf8');
const contract = source => source.split('// BEGIN TRAE REMOTE CONTRACT — keep byte-identical to the Client factory.')[1]
  .split('// END TRAE REMOTE CONTRACT')[0].split('\n').map(line => line.replace(/^ {4}/u, '')).join('\n').trim();
test('native JS Host and Client publish the identical strict account contract', () => {
  // Normalize only the Client factory's enclosing indent, not contract indent.
  const host = hostSource.split('// BEGIN TRAE REMOTE CONTRACT — keep byte-identical to the Client factory.')[1]
    .split('// END TRAE REMOTE CONTRACT')[0].trim();
  assert.equal(contract(clientSource), host);
  assert.doesNotMatch(clientSource, /connection\.rpc|CHANNEL/u);
  assert.match(clientSource, /await ctx\.remote\.\$mount\(UI_REMOTE\)/u);
  // A failed first status read must show an unavailable state, never a permanent loading skeleton.
  assert.match(clientSource, /!status && error\) message = \{ tone: 'danger'[^\n]*t\('unavailable'\)/u);
  assert.match(clientSource, /!status && !error \? h\('div', \{ className: 'tp-skeleton'/u);
  const index = readFileSync(resolve(root, 'src/index.js'), 'utf8');
  assert.doesNotMatch(index, /rpc\.handle|rpc\.intercept|tools\.register/u);
  assert.match(index, /reauthorizeBrowser\(options, session, ctx\.credentials, key\)/u);
});

// The child deliberately uses the installed Electron (ASAR-aware) runtime and
// native Cordis, Registry, Host Connection, Gateway, Client Connection/Remote.
// Only the account/CLI dependencies and wire carrier are in-memory fixtures.
// No real credential provider, profile, CLI process, login or network is used.
async function installedRegression(root) {
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const { pathToFileURL } = require('node:url');
  const install = process.env.DSH_INSTALL_DIR;
  const manifest = JSON.parse(fs.readFileSync(path.join(install, 'package.json'), 'utf8'));
  assert.equal(manifest.name, '@deepseek-ai/dsh');
  const resolveInstalled = name => pathToFileURL(require.resolve(name, { paths: [install] })).href;
  const load = name => import(resolveInstalled(name));
  const { Context, Service } = await load('@deepseek-ai/cordis');
  const { remoteMethods } = await load('@deepseek-ai/dsh-typert-protocol');
  const registry = await load('@deepseek-ai/dsh-typert-registry');
  const connectionPlugin = await load('@deepseek-ai/dsh-client-connection');
  const desktopAuth = await load('@deepseek-ai/dsh-host-authentication-desktop');
  const gateway = await load('@deepseek-ai/dsh-api-gateway');
  const { installConnection } = await load('@deepseek-ai/dsh-client-connection/client');
  const clientGateway = await load('@deepseek-ai/dsh-api-gateway/client');
  const remoteSource = fs.readFileSync(path.join(root, 'src/ui-remote.js'), 'utf8')
    .replace("'@deepseek-ai/dsh-typert-protocol'", JSON.stringify(resolveInstalled('@deepseek-ai/dsh-typert-protocol')));
  const { installUiRemote, UI_REMOTE } = await import(`data:text/javascript;base64,${Buffer.from(remoteSource).toString('base64')}`);
  const { createUiController } = await import(pathToFileURL(path.join(root, 'src/ui-controller.js')).href);
  const { resolveOptions, PROVIDER } = await import(pathToFileURL(path.join(root, 'src/options.js')).href);
  const options = resolveOptions();
  let beginCount = 0; let refreshCount = 0; let cancelCount = 0; let modelReads = 0; let finish; let request; let failDiscovery = false;
  const adapter = { catalog: [], async listModels(provider) { assert.equal(provider, PROVIDER); modelReads++; this.catalog = [{ id: 'assigned-fixture', name: 'Assigned fixture model' }]; },
    async discover() { if (failDiscovery) throw new Error('SECRET fixture detail'); this.catalog = [{ id: 'assigned-fixture', name: 'Assigned fixture model' }]; } };
  const controller = createUiController({ options, adapter, key: 'fixture/account', findExecutable: async () => '/fixture/traecli',
    credentials: { async readRecord() { return { kind: 'grant', payload: { version: 1, mode: 'cn-enterprise-browser', configuredCliPath: options.cliPath, cliHome: options.cliHome, loginBaseURL: options.loginBaseURL, secret: 'SECRET' } }; } },
    authorization: { begin(value) { beginCount++; request = value; return new Promise(resolve => { finish = resolve; }); }, cancel() { cancelCount++; } },
  });
  const host = new Context(); const client = new Context();
  try {
    await host.plugin(registry.default);
    await host.plugin(connectionPlugin);
    await host.plugin(ctx => { new class extends Service { constructor(ctx) { super(ctx, 'remoteAccess'); } decide() { throw new Error('owner calls must bypass policy fixture'); } }(ctx); });
    await host.plugin(gateway.TypertGatewayService);
    assert.equal(host.get('webServer'), undefined);
    // Reproduce the reviewed rc.5 bug with the real custom channel handler.
    assert.throws(() => host.connection.rpc.handle('/trae-regression-custom', async () => ({ ok: true, value: {} })), /webServer/iu);
    const owned = await host.plugin(Object.assign(ctx => {
      installUiRemote(ctx, controller, () => { refreshCount++; });
      ctx.effect(() => () => controller.dispose());
    }, { inject: ['typert', 'connection'] }));
    assert.deepEqual(remoteMethods(host.traeIntegration).map(marker => marker.method), ['status', 'start', 'cancel', 'refresh', 'signOut']);
    for (const action of ['status', 'start', 'refresh', 'signOut']) {
      await assert.rejects(host.traeIntegration[action](), { code: 'trae/forbidden' });
    }
    await assert.rejects(host.traeIntegration.cancel('fixture-attempt'), { code: 'trae/forbidden' });
    assert.equal(beginCount, 0);
    const nativeFetch = host.connection.createSharedFetchHandler('/api');
    const desktopFixtureSecret = 'D'.repeat(43);
    await host.plugin(desktopAuth, { readSecret: () => desktopFixtureSecret });
    const desktopAdmission = host.connection.authentication.authenticate({
      headers: { cookie: `dsh-desktop-session=${desktopFixtureSecret}` },
    });
    assert.ok(desktopAdmission.peer);
    assert.notEqual(desktopAdmission.peer, host.connection.browserPeer);
    let peer = desktopAdmission.peer; let failCarrier = false;
    await client.plugin(registry.default);
    await client.plugin(ctx => installConnection(ctx, { interactions: 'none', transport: {
      fetch(input, init) { if (failCarrier) throw new Error('fixture offline'); return nativeFetch.fetch(new Request(new URL(input, 'http://fixture/'), init), peer); },
      openStream: async function* () {},
    } }));
    await client.plugin(clientGateway);
    let definition;
    vm.runInNewContext(fs.readFileSync(path.join(root, 'client.js'), 'utf8'), {
      window: { __ModuleLoader__: { load(value) { definition = value; } } }, URL,
    });
    const panelPlugin = definition.factory(name => {
      if (name === 'react') return { createElement() {} };
      assert.equal(name, 'react-dom');
      return { createPortal() {} };
    });
    await client.plugin(ctx => {
      new class extends Service { constructor(ctx) { super(ctx, 'slots'); } inject(_slot, callback) { callback(); } register() { return () => {}; } }(ctx);
      new class extends Service { constructor(ctx) { super(ctx, 'locale'); } register() { return () => {}; } bind() { return key => key; } }(ctx);
    });
    const panelFiber = await client.plugin(panelPlugin);
    const remote = client.remote.traeIntegration;
    assert.equal(client.typert.remotes.list().length, 5);
    let result = await remote.status();
    assert.equal(result.ok, true); assert.equal(result.value.configured, true);
    assert.equal(result.value.state, 'authorized'); assert.equal(result.value.modelCount, 1); assert.equal(modelReads, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(result.value.models)), [{ id: 'assigned-fixture', name: 'Assigned fixture model', reasoningInspection: 'uninspected' }]);
    assert.equal(JSON.stringify(result).includes('SECRET'), false);
    const nativeModel = { id: 'assigned-fixture', name: 'Assigned fixture model', contextWindow: 200_000, maxContextWindow: 1_000_000,
      supportsMaxMode: true, loadPercent: 575, reasoningInspection: 'inspected', reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high' };
    adapter.modelDetails = [{ ...nativeModel, _meta: { token: 'SECRET' }, dailyQuota: { token: 'SECRET' } }];
    result = await remote.refresh(); assert.equal(result.ok, true); assert.equal(refreshCount, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(result.value.models)), [nativeModel]); assert.equal(result.value.modelCount, result.value.models.length); assert.equal(JSON.stringify(result).includes('SECRET'), false);
    failDiscovery = true;
    result = await remote.refresh(); assert.equal(result.ok, false); assert.equal(result.error.code, 'trae/action-failed');
    assert.equal(JSON.stringify(result).includes('SECRET'), false); failDiscovery = false;
    result = await remote.start(); assert.equal(result.ok, true); assert.equal(result.value.state, 'pending');
    const attemptId = result.value.attemptId; assert.equal(beginCount, 1); assert.equal(request.method, 'browser');
    request.interaction.notify({ message: 'Fixture sign-in', url: 'https://console.enterprise.trae.cn/login' });
    result = await remote.status(); assert.equal(result.value.notice.url, 'https://console.enterprise.trae.cn/login');
    await remote.cancel('wrong'); assert.equal(cancelCount, 0);
    await remote.cancel(attemptId); assert.equal(cancelCount, 1); assert.equal(request.signal.aborted, true);
    finish({ status: 'cancelled' }); await new Promise(resolve => setImmediate(resolve));
    assert.equal((await remote.status()).value.state, 'cancelled');
    const otherOwner = host.connection.createPeer({ principal: { kind: 'owner' } });
    peer = otherOwner;
    for (const action of ['status', 'start', 'refresh', 'signOut']) {
      result = await remote[action](); assert.equal(result.ok, false); assert.equal(result.error.code, 'trae/forbidden');
    }
    result = await remote.cancel(attemptId); assert.equal(result.error.code, 'trae/forbidden'); assert.equal(beginCount, 1);
    peer = host.connection.browserPeer;
    assert.equal((await remote.status()).ok, true);
    peer = desktopAdmission.peer;
    await assert.rejects(host.typertGateway.invoke({ namespace: 'traeIntegration', method: 'cancel', args: { attemptId: 5 }, peer }), { code: 'gateway/input-invalid' });
    await assert.rejects(host.typertGateway.invoke({ namespace: 'traeIntegration', method: 'start', args: { token: 'SECRET' }, peer }), { code: 'gateway/arguments-invalid' });
    failCarrier = true; result = await remote.status(); assert.equal(result.ok, false);
    failCarrier = false; assert.equal((await remote.status()).ok, true);
    await panelFiber.dispose(); assert.equal(client.typert.remotes.list().length, 0);
    await owned.dispose(); assert.equal(host.typert.local.get('traeIntegration/status'), undefined);
    await assert.rejects(host.typertGateway.invoke({ namespace: 'traeIntegration', method: 'start', args: {}, peer }), { code: 'gateway/definition-unavailable' });
    assert.equal(UI_REMOTE.descriptors.length, 5);
    const projected = UI_REMOTE.descriptors[0].result.encode({ cliAvailable: true, configured: true, state: 'authorized', modelCount: 1,
      token: 'SECRET', notice: { message: 'Safe fixture', url: 'http://unsafe.invalid/', secret: 'SECRET' } });
    assert.equal(JSON.stringify(projected).includes('SECRET'), false); assert.equal(projected.notice.url, undefined);
    const encode = UI_REMOTE.descriptors[0].result.encode;
    const status = { cliAvailable: true, configured: true, state: 'authorized', modelCount: 1 };
    const model = { id: 'native', name: 'Native fixture model', description: 'Safe fixture description', contextWindow: 200_000,
      maxContextWindow: 1_000_000, supportsMaxMode: true, loadPercent: 575, reasoningInspection: 'inspected',
      reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high' };
    const safe = encode({ ...status, models: [{ ...model, _meta: { token: 'SECRET' }, access: { secret: 'SECRET' }, maxOutputTokens: 64_000 }] });
    assert.deepEqual(safe.models, [model]); assert.equal(safe.modelCount, safe.models.length); assert.doesNotMatch(JSON.stringify(safe), /SECRET|_meta|dailyQuota|maxOutputTokens|access/u);
    safe.models[0].reasoningEfforts.push('changed'); assert.deepEqual(model.reasoningEfforts, ['low', 'high']);
    assert.equal(encode(status).models, undefined); // Backward-compatible legacy count-only fixture.
    const quotaStatus = encode({ ...status, account: 'fixture@example.com', models: [{ ...model, dailyQuota: { remaining: 74.16666, limit: 80, secret: 'SECRET' } }] });
    assert.equal(quotaStatus.account, 'fixture@example.com');
    assert.deepEqual(quotaStatus.models[0].dailyQuota, { remaining: 74.16666, limit: 80 });
    assert.doesNotMatch(JSON.stringify(quotaStatus), /SECRET/u);
    const total = encode({ ...status, quota: { remaining: 48.31455, limit: 80, reset: 1797544800, secret: 'SECRET' } });
    assert.deepEqual(total.quota, { remaining: 48.31455, limit: 80, reset: 1797544800 }); assert.equal(JSON.stringify(total).includes('SECRET'), false);
    assert.deepEqual(encode({ ...status, quota: { remaining: 0, limit: 80 } }).quota, { remaining: 0, limit: 80 });
    for (const quota of [{ secret: 'SECRET' }, { remaining: 81, limit: 80 }, { remaining: 0, limit: 0 }, { remaining: 1, limit: 2, reset: 0 }, { remaining: 1, limit: 2, reset: 1.5 }]) {
      assert.throws(() => encode({ ...status, quota }), TypeError);
    }
    for (const dailyQuota of [{ secret: 'SECRET' }, { remaining: -1, limit: 80 }, { remaining: 81, limit: 80 }, { remaining: 0, limit: 0 }]) {
      assert.throws(() => encode({ ...status, models: [{ ...model, dailyQuota }] }), TypeError);
    }
    for (const models of [null, [model, model], [{ ...model, id: 'x'.repeat(257) }], [{ ...model, name: 'x'.repeat(257) }],
      [{ ...model, description: 'x'.repeat(2049) }], [{ ...model, contextWindow: -1 }], [{ ...model, maxContextWindow: Infinity }],
      [{ ...model, supportsMaxMode: 'true' }], [{ ...model, loadPercent: -1 }], [{ ...model, loadPercent: NaN }], [{ ...model, loadPercent: 1_000_001 }],
      [{ ...model, reasoningInspection: 'unknown' }], [{ ...model, reasoningInspection: 'uninspected' }],
      [{ ...model, reasoningEfforts: undefined }], [{ ...model, reasoningEfforts: Array(17).fill('high') }],
      [{ ...model, reasoningEfforts: ['high', 'high'] }], [{ ...model, reasoningEfforts: ['x'.repeat(65)] }], [{ ...model, defaultReasoningEffort: 'max' }]]) {
      assert.throws(() => encode({ ...status, models }), TypeError);
    }
    assert.throws(() => encode({ ...status, modelCount: 2, models: [model, model] }), /Duplicate/u);
    assert.throws(() => encode({ ...status, modelCount: 257 }), TypeError);
    assert.throws(() => encode({ ...status, modelCount: 257, models: Array(257).fill(model) }), TypeError);
    assert.throws(() => UI_REMOTE.descriptors[2].parameters[0].codec.create().parse('x'.repeat(129)), /attempt ID/u);
    console.log(`Installed DSH ${manifest.version}: custom-channel failure reproduced; native Client→Connection→Gateway→Remote status/start/cancel/refresh, authenticated Desktop, owner API rejection, strict inputs, redaction, retry and disposal PASS.`);
  } finally { await client.fiber.dispose(); await host.fiber.dispose(); }
}

test('installed DSH native account Remote regression (no real credentials/login)', { timeout: 30_000 }, t => {
  if (!process.env.DSH_INSTALL_DIR && !process.env.DSH_NODE_EXECUTABLE) {
    t.skip('DSH installation/runtime environment is unavailable'); return;
  }
  assert.ok(process.env.DSH_INSTALL_DIR, 'DSH env is present but DSH_INSTALL_DIR is missing');
  assert.ok(process.env.DSH_NODE_EXECUTABLE, 'DSH env is present but DSH_NODE_EXECUTABLE is missing');
  const script = `(${installedRegression.toString()})(${JSON.stringify(root)}).catch(error => { console.error(error); process.exitCode = 1; });`;
  const result = spawnSync(process.env.DSH_NODE_EXECUTABLE, ['-e', script], {
    cwd: root, encoding: 'utf8', timeout: 25_000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /native Client→Connection→Gateway→Remote/u);
  console.log(result.stdout.trim());
});
