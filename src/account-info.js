import { JsonRpcPeer } from './rpc.js';
import { launchCli, stopChild, failure } from './process.js';
import { VERSION } from './options.js';

const decimal = value => typeof value === 'string' && /^\d{1,12}(?:\.\d{1,12})?$/u.test(value) ? Number(value) : undefined;

/** Detached daily allowance only; never expose raw account, access, or billing metadata. */
export function projectDailyQuota(value) {
  const remaining = decimal(value?.quotaRemaining);
  const limit = decimal(value?.quotaLimit);
  if (!Number.isFinite(remaining) || !Number.isFinite(limit) || limit <= 0 || remaining > limit) return undefined;
  return { remaining, limit };
}

/** Sum of every daily quota pool the CLI reports. A pool listed twice counts once. */
export function projectTotalQuota(dailyUsage) {
  const pools = new Map();
  for (const value of (Array.isArray(dailyUsage) ? dailyUsage : []).slice(0, 256)) {
    if (!value || typeof value.quotaKey !== 'string' || !value.quotaKey || pools.has(value.quotaKey)) continue;
    const quota = projectDailyQuota(value);
    if (quota) pools.set(value.quotaKey, { ...quota, ...(Number.isSafeInteger(value.resetTime) && value.resetTime > 0 ? { reset: value.resetTime } : {}) });
  }
  if (!pools.size) return undefined;
  const total = { remaining: 0, limit: 0 };
  for (const { remaining, limit, reset } of pools.values()) {
    total.remaining += remaining; total.limit += limit;
    if (reset) total.reset = Math.max(total.reset ?? 0, reset);
  }
  return total;
}

export function projectAccountInfo(account, models, usage) {
  const label = account?.email ?? account?.userId;
  const result = { models: [] };
  if (account?.type === 'trae' && typeof label === 'string' && label.length > 0 && label.length <= 256 && !/[\r\n\0]/u.test(label)) result.account = label;
  const quotas = new Map();
  for (const value of (Array.isArray(usage?.dailyUsage) ? usage.dailyUsage : []).slice(0, 256)) {
    if (value && typeof value.quotaKey === 'string' && value.quotaKey && !quotas.has(value.quotaKey) && projectDailyQuota(value)) quotas.set(value.quotaKey, value);
  }
  for (const model of (Array.isArray(models?.data) ? models.data : []).slice(0, 256)) {
    if (!model || typeof model !== 'object') continue;
    const key = model.businessMetadata?.internal_daily_quota_key;
    // Only the CLI's explicit model-to-quota mapping is authoritative; names are not inferred.
    if (typeof key !== 'string' || !key || typeof model.model !== 'string' || model.model.length > 256) continue;
    const dailyQuota = projectDailyQuota(quotas.get(key));
    if (dailyQuota) result.models.push({ id: model.model, dailyQuota });
  }
  const quota = projectTotalQuota(usage?.dailyUsage);
  if (quota) result.quota = quota;
  return result;
}

/** A disposable official app-server probe. No threads, generation, login, or billing changes. */
export async function readAccountInfo(file, options, signal, dependencies = {}) {
  signal?.throwIfAborted();
  const child = (dependencies.launchCli ?? launchCli)(file, options, ['app-server', '--listen', 'stdio://']);
  const exited = new Promise(resolve => child.once('close', resolve));
  const peer = new JsonRpcPeer({ input: child.stdout, output: child.stdin,
    maxFrameBytes: options.maxFrameBytes, timeoutMs: Math.min(options.requestTimeoutMs, 10000), allowMissingJsonrpc: true,
    onRequest: () => { throw failure('Unsupported account probe operation.', 'UNSUPPORTED_OPTION'); } });
  child.stderr.on('data', () => {});
  child.on('error', () => peer.close());
  child.on('close', () => peer.close());
  const bounded = AbortSignal.any([AbortSignal.timeout(15000), ...(signal ? [signal] : [])]);
  try {
    await peer.request('initialize', { clientInfo: { name: 'dsh-trae-integration', version: VERSION } }, { signal: bounded });
    peer.notify('initialized');
    const [account, models, usage] = await Promise.allSettled([
      peer.request('account/read', {}, { signal: bounded }),
      peer.request('model/list', {}, { signal: bounded }),
      peer.request('model/internalUsage/read', {}, { signal: bounded }),
    ]);
    bounded.throwIfAborted();
    if (account.status !== 'fulfilled') throw failure('TRAE account information is unavailable.', 'DISCOVERY_FAILED');
    const result = projectAccountInfo(account.value?.account,
      models.status === 'fulfilled' ? models.value : undefined,
      usage.status === 'fulfilled' ? usage.value : undefined);
    if (models.status !== 'fulfilled' || !Array.isArray(models.value?.data)
        || usage.status !== 'fulfilled' || !Array.isArray(usage.value?.dailyUsage)) result.quotaUnavailable = true;
    return result;
  } finally {
    peer.close(); (dependencies.stopChild ?? stopChild)(child);
    let timer;
    await Promise.race([exited, new Promise(resolve => { timer = setTimeout(resolve, 2000); })]);
    clearTimeout(timer);
  }
}
