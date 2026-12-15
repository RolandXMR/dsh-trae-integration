import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, realpath, chmod, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { browserLogin, loginNoticeURLs, matchesGrant } from '../src/auth.js';
import { resolveOptions, cliEnvironment, baseArgs } from '../src/options.js';
import { modelRoster, selectModel } from '../src/acp.js';
import { prepareHome } from '../src/process.js';

async function testOptions() { const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-trae-test-'))); return resolveOptions({ cliPath: '/test/traecli', cliHome: dir }); }
function loginFixture({ code = 0, empty = false } = {}) {
  let committed; const notices = []; const controller = new AbortController();
  const dependencies = {
    executablePath: async () => '/test/traecli',
    launchCli: (_file, _options, args) => {
      assert.deepEqual(args, ['login']);
      const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.exitCode = 0;
      setImmediate(() => { child.stdout.write('https://console.enterprise.trae.cn/login?state=public-attempt\n'); child.emit('close', code, null); });
      return child;
    },
    open: async () => ({ async newSession() { return { sessionId: 'native', configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'a', options: empty ? [] : [{ value: 'a', name: 'A' }] }] }; }, close() {} }),
  };
  const session = { signal: controller.signal, notify: notice => notices.push(notice), async commit(record) { this.signal.throwIfAborted(); committed = record; } };
  return { session, dependencies, notices, controller, get committed() { return committed; } };
}
test('browser flow uses account login only and commits after account model validation', async () => {
  const options = await testOptions(); const f = loginFixture(); const models = await browserLogin(options, f.session, f.dependencies);
  assert.equal(models[0].id, 'a'); assert.equal(matchesGrant(f.committed, options), true);
  assert.equal(f.committed.payload.configuredCliPath, '/test/traecli'); assert.equal(Object.hasOwn(f.committed.payload, 'token'), false);
  assert.ok(f.notices.some(item => item.url?.startsWith('https://console.enterprise.trae.cn/')));
});
test('failed login, empty models and cancellation never commit a grant', async () => {
  for (const settings of [{ code: 1 }, { empty: true }, { abort: true }]) {
    const options = await testOptions(); const f = loginFixture(settings); if (settings.abort) f.controller.abort();
    await assert.rejects(browserLogin(options, f.session, f.dependencies)); assert.equal(f.committed, undefined);
  }
});
test('login notices exclude callback/token/unknown-host URLs', () => {
  const options = resolveOptions();
  const urls = loginNoticeURLs('https://console.enterprise.trae.cn/login?state=ok\nhttps://www.trae.cn/callback?code=SECRET\nhttps://www.trae.cn/login?access_token=SECRET\nhttps://evil.test/login\nhttps://www.trae.cn/login#token\n', options);
  assert.deepEqual(urls, ['https://console.enterprise.trae.cn/login?state=ok']);
});
test('dedicated CLI environment does not inherit supplier keys, PAT or desktop hooks', () => {
  const options = resolveOptions(); const env = cliEnvironment(options, { PATH: '/bin', OPENAI_API_KEY: 'SECRET', TRAECLI_PERSONAL_ACCESS_TOKEN: 'SECRET', NODE_OPTIONS: '--require=evil', TRAECLI_LOGIN_URL: 'https://trae.ai', HOME: '/real-home', HTTPS_PROXY: 'http://proxy' });
  assert.equal(env.OPENAI_API_KEY, undefined); assert.equal(env.TRAECLI_PERSONAL_ACCESS_TOKEN, undefined); assert.equal(env.NODE_OPTIONS, undefined); assert.equal(env.TRAECLI_LOGIN_URL, undefined);
  assert.equal(env.HOME, join(options.cliHome, 'host-home')); assert.equal(env.HTTPS_PROXY, 'http://proxy');
  assert.deepEqual(baseArgs(resolveOptions({ loginBaseURL: 'https://console.example.com' })), ['-c', 'trae_login_base_url="https://console.example.com"']);
});
test('settings reject shell command strings, unsafe home and non-HTTPS login console', () => {
  for (const input of [{ cliPath: './traecli' }, { cliPath: 'traecli\nother' }, { cliHome: '/' }, { loginBaseURL: 'http://example.com' }, { loginBaseURL: 'https://user:secret@example.com' }, { requestTimeoutMs: 0 }]) assert.throws(() => resolveOptions(input));
});
test('CLI homes reject insecure directories and synthetic HOME symlinks', async () => {
  const options = await testOptions(); await chmod(options.cliHome, 0o755); await assert.rejects(prepareHome(options), { code: 'INVALID_CONFIG' });
  await chmod(options.cliHome, 0o700); const other = await testOptions(); await symlink(other.cliHome, join(options.cliHome, 'host-home'));
  await assert.rejects(prepareHome(options), { code: 'INVALID_CONFIG' });
});
test('grouped ACP model options and legacy model IDs are discovered without guessing', () => {
  const roster = modelRoster({ configOptions: [{ category: 'model', type: 'select', id: 'real', currentValue: 'x', options: [{ group: 'Assigned', options: [{ value: 'x', name: 'X' }, { value: 'x', name: 'duplicate' }] }] }] });
  assert.deepEqual(roster.models.map(item => item.id), ['x']); assert.equal(roster.configId, 'real');
  assert.equal(modelRoster({ models: { currentModelId: 'l', availableModels: [{ modelId: 'l', name: 'Legacy' }] } }).models[0].id, 'l');
});
test('model selection uses advertised config ID and verifies confirmation', async () => {
  const native = { sessionId: 's', configOptions: [{ id: 'actual-id', category: 'model', type: 'select', currentValue: 'a', options: [{ value: 'a', name: 'A' }, { value: 'b', name: 'B' }] }] };
  const connection = { peer: { async request(method, params) { assert.equal(method, 'session/set_config_option'); assert.equal(params.configId, 'actual-id'); return { configOptions: [{ ...native.configOptions[0], currentValue: 'b' }] }; } } };
  await selectModel(connection, native, 'b'); await assert.rejects(selectModel(connection, native, 'unknown'), { code: 'MODEL_UNSUPPORTED' });
  connection.peer.request = async () => native; await assert.rejects(selectModel(connection, native, 'b'), { code: 'INVALID_RESPONSE' });
});

test('the shipped VERSION matches package.json', async () => {
  const { readFile } = await import('node:fs/promises');
  const { VERSION } = await import('../src/options.js');
  assert.equal(VERSION, JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version);
});
