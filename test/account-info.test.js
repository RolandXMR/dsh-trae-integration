import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { projectAccountInfo, projectDailyQuota, projectTotalQuota, readAccountInfo } from '../src/account-info.js';
import { resolveOptions } from '../src/options.js';

test('daily quota projection preserves zero and decimals and rejects invalid values', () => {
  assert.deepEqual(projectDailyQuota({ quotaRemaining: '74.16666', quotaLimit: '80' }), { remaining: 74.16666, limit: 80 });
  assert.deepEqual(projectDailyQuota({ quotaRemaining: '0', quotaLimit: '80' }), { remaining: 0, limit: 80 });
  for (const value of [undefined, {}, { quotaRemaining: '-1', quotaLimit: '80' }, { quotaRemaining: '81', quotaLimit: '80' },
    { quotaRemaining: '1e3', quotaLimit: '80' }, { quotaRemaining: '0', quotaLimit: '0' }]) assert.equal(projectDailyQuota(value), undefined);
});

test('account projection joins only explicit daily quota keys and strips private fields', () => {
  const result = projectAccountInfo({ type: 'trae', email: 'fixture@example.com', userId: 'fixture', token: 'SECRET' }, { data: [
    { model: 'GPT-6.1-Sol', businessMetadata: { internal_daily_quota_key: 'key' } },
    { model: 'GPT-6.2-Sol', businessMetadata: {} }, null,
  ] }, { dailyUsage: [{ quotaKey: 'key', quotaRemaining: '74.16666', quotaLimit: '80', secret: 'SECRET' },
    { quotaKey: 'gpt_6_2', quotaRemaining: '80', quotaLimit: '80' }] });
  assert.deepEqual(result, { account: 'fixture@example.com', models: [{ id: 'GPT-6.1-Sol', dailyQuota: { remaining: 74.16666, limit: 80 } }],
    quota: { remaining: 74.16666 + 80, limit: 160 } });
  assert.equal(projectAccountInfo({ type: 'trae', userId: 'fixture' }).account, 'fixture');
  assert.equal(projectAccountInfo({ type: 'apiKey', email: 'fixture@example.com' }).account, undefined);
  assert.deepEqual(projectAccountInfo(null, { data: {} }, { dailyUsage: {} }), { models: [] });
});

test('official app-server probe accepts its reply dialect, handles partial failure and closes child', async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
  const methods = []; let stopped = false;
  child.stdin.on('data', data => {
    for (const line of data.toString().trim().split('\n')) {
      const request = JSON.parse(line); methods.push(request.method);
      if (!request.id) continue;
      const result = request.method === 'account/read' ? { account: { type: 'trae', userId: 'fixture' } } : {};
      child.stdout.write(JSON.stringify(request.method === 'model/internalUsage/read'
        ? { id: request.id, error: { code: -32603, message: 'SECRET' } } : { id: request.id, result }) + '\n');
    }
  });
  const result = await readAccountInfo('/fixture/cli', resolveOptions(), undefined, {
    launchCli(_file, _options, args) { assert.deepEqual(args, ['app-server', '--listen', 'stdio://']); return child; },
    stopChild() { stopped = true; child.emit('close', 0); },
  });
  assert.deepEqual(result, { account: 'fixture', models: [], quotaUnavailable: true });
  assert.deepEqual(methods, ['initialize', 'initialized', 'account/read', 'model/list', 'model/internalUsage/read']);
  assert.equal(stopped, true);
});

test('total quota sums every reported pool once and keeps the latest reset time', () => {
  const entry = (quotaKey, quotaRemaining, quotaLimit, resetTime) => ({ quotaKey, quotaRemaining, quotaLimit, resetTime });
  assert.deepEqual(projectTotalQuota([entry('a', '4.23784', '80', 1797544800), entry('b', '58', '58', 1797544800), entry('a', '80', '80', 1797544800)]),
    { remaining: 4.23784 + 58, limit: 138, reset: 1797544800 });
  assert.deepEqual(projectTotalQuota([entry('a', '1', '10', 1797544800), entry('b', '1', '10', 1797631200)]), { remaining: 2, limit: 20, reset: 1797631200 });
  assert.deepEqual(projectTotalQuota([entry('a', '1', '10')]), { remaining: 1, limit: 10 });
  for (const value of [undefined, {}, [], [entry('a', '-1', '10')], [entry('a', '11', '10')], [null, { quotaKey: 'a' }]]) assert.equal(projectTotalQuota(value), undefined);
});

test('duplicate quota pools use the same first valid value for model rows and total', () => {
  const info = projectAccountInfo(undefined, { data: [{ model: 'model', businessMetadata: { internal_daily_quota_key: 'pool' } }] },
    { dailyUsage: [{ quotaKey: 'pool' }, { quotaKey: 'pool', quotaRemaining: '4', quotaLimit: '10' }, { quotaKey: 'pool', quotaRemaining: '9', quotaLimit: '10' }] });
  assert.deepEqual(info.models[0].dailyQuota, { remaining: 4, limit: 10 });
  assert.deepEqual(info.quota, { remaining: 4, limit: 10 });
});
