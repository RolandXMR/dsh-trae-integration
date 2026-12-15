import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { reauthorizeBrowser, matchesGrant } from '../src/auth.js';
import { resolveOptions, OWNER, PROVIDER } from '../src/options.js';
import { loginWithDsh } from '../scripts/login.js';

async function fixture(t, exitCode) {
  const home = await realpath(await mkdtemp(join(await realpath(tmpdir()), 'dsh-trae-login-test-')));
  // The absolute removal target is the exact unique directory we just created.
  t.after(() => { assert.ok(resolve(home).startsWith(resolve(home, '..') + '/dsh-trae-login-test-')); return rm(home, { recursive: true, force: true }); });
  const options = resolveOptions({ cliPath: '/test/traecli', cliHome: home });
  let record; const events = [];
  const credentials = { async modifyRecord(key, mutate) { assert.equal(key, `${OWNER}/${PROVIDER}`); record = await mutate(record); events.push(record.payload.mode); } };
  const session = { signal: new AbortController().signal, notify() {}, async commit(value) { record = value; events.push(value.payload.mode); } };
  const dependencies = { executablePath: async () => options.cliPath,
    launchCli() { const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); setImmediate(() => child.emit('close', exitCode, null)); return child; },
    open: async () => ({ async newSession() { return { sessionId: 'test', models: { currentModelId: 'assigned', availableModels: [{ modelId: 'assigned', name: 'Assigned' }] } }; }, close() {} }) };
  return { options, session, credentials, dependencies, events, get record() { return record; } };
}

test('UI/manual reauthorization retires the old grant before successful login', async t => {
  const f = await fixture(t, 0);
  await reauthorizeBrowser(f.options, f.session, f.credentials, `${OWNER}/${PROVIDER}`, f.dependencies);
  assert.deepEqual(f.events, ['reauth-required', 'cn-enterprise-browser']);
  assert.equal(matchesGrant(f.record, f.options), true);
});
test('failed reauthorization never restores the old account grant', async t => {
  const f = await fixture(t, 1);
  await assert.rejects(reauthorizeBrowser(f.options, f.session, f.credentials, `${OWNER}/${PROVIDER}`, f.dependencies), { code: 'AUTH' });
  assert.deepEqual(f.events, ['reauth-required']); assert.equal(matchesGrant(f.record, f.options), false);
});
test('cancelled reauthorization does not mutate credentials or launch CLI', async () => {
  const controller = new AbortController(); controller.abort(); let modified = false;
  await assert.rejects(reauthorizeBrowser(resolveOptions(), { signal: controller.signal }, { async modifyRecord() { modified = true; } }, 'test/key'));
  assert.equal(modified, false);
});

test('manual runner commits through actual installed DSH authorization and isolated store', { skip: !process.env.DSH_INSTALL_DIR || !process.versions.electron }, async t => {
  const home = await realpath(await mkdtemp(join(await realpath(tmpdir()), 'dsh-trae-login-test-')));
  t.after(() => { assert.ok(resolve(home).startsWith(resolve(home, '..') + '/dsh-trae-login-test-')); return rm(home, { recursive: true, force: true }); });
  const require = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
  const Local = require('@deepseek-ai/dsh-credentials-local').default;
  class Isolated extends Local { constructor(ctx, config) { super(ctx, { ...config, path: join(home, 'credentials.yaml') }); } }
  let invoked = false;
  const outcome = await loginWithDsh(resolveOptions({ cliHome: home }), {
    load: name => name === '@deepseek-ai/dsh-credentials-local' ? { default: Isolated } : require(name), notify() {},
    async authorize(options, session, credentials, key) {
      invoked = true; assert.equal(key, `${OWNER}/${PROVIDER}`);
      await credentials.modifyRecord(key, async () => ({ kind: 'grant', payload: { version: 1, mode: 'reauth-required' } }));
      await session.commit({ kind: 'grant', payload: { version: 1, mode: 'cn-enterprise-browser', configuredCliPath: options.cliPath, cliHome: options.cliHome, loginBaseURL: options.loginBaseURL } });
    },
  });
  assert.equal(invoked, true); assert.equal(outcome.status, 'authorized');
});
