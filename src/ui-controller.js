import { randomUUID } from 'node:crypto';
import { executablePath, failure } from './process.js';
import { REAUTH_RECORD, cliLogout, matchesGrant } from './auth.js';
import { PROVIDER } from './options.js';
import { projectModelDetails } from './acp.js';
import { readAccountInfo } from './account-info.js';

/** User-only controls over the same registered DSH authorization flow. No credential values leave Host. */
export function createUiController({ authorization, credentials, key, options, adapter, findExecutable = executablePath, readInfo = readAccountInfo, logout = cliLogout }) {
  let attempt;
  let cachedInfo; let infoAt = 0; let infoKey; let inflight; let disposed = false;
  let infoRevision = 0;
  const lifetime = new AbortController();
  const info = async (file, grant) => {
    const identity = `${infoRevision}:${adapter.epoch ?? 0}:${JSON.stringify(grant)}`;
    if (infoKey !== identity) { cachedInfo = undefined; infoAt = 0; infoKey = identity; }
    if (cachedInfo && Date.now() - infoAt < options.modelCacheMs) return cachedInfo;
    if (inflight?.identity === identity) return inflight.promise;
    const entry = { identity, promise: readInfo(file, options, lifetime.signal).then(value => {
      if (!disposed && infoKey === identity) { cachedInfo = value; infoAt = Date.now(); }
      return value;
    }) };
    inflight = entry;
    try { return await entry.promise; } finally { if (inflight === entry) inflight = undefined; }
  };
  const status = async () => {
    let cliAvailable = true;
    let file;
    try { file = await findExecutable(options); } catch { cliAvailable = false; }
    const grant = await credentials.readRecord(key);
    const epoch = adapter.epoch; const initialAttempt = attempt;
    let configured = matchesGrant(grant, options);
    let catalogError;
    if (configured && cliAvailable && attempt?.state !== 'pending' && !adapter.catalog.length) {
      try { await adapter.listModels(PROVIDER); }
      catch { catalogError = 'Signed in, but the assigned model catalog could not be loaded. Try Refresh models.'; }
      // Discovery can await native I/O; do not expose its result after a grant was removed.
      configured = matchesGrant(await credentials.readRecord(key), options);
    }
    const afterDiscovery = await credentials.readRecord(key);
    if (disposed || attempt !== initialAttempt || adapter.epoch !== epoch
        || JSON.stringify(afterDiscovery) !== JSON.stringify(grant)) {
      cachedInfo = undefined; infoAt = 0; infoKey = undefined;
      const currentConfigured = matchesGrant(afterDiscovery, options);
      return { cliAvailable, configured: currentConfigured, state: attempt?.state ?? (currentConfigured ? 'authorized' : 'idle'), models: [], modelCount: 0 };
    }
    // Hide a prior account's catalog while signing in or after its grant is gone.
    const models = configured && attempt?.state !== 'pending' ? projectModelDetails(adapter.modelDetails ?? adapter.catalog) : [];
    let accountInfo;
    if (configured && cliAvailable && attempt?.state !== 'pending' && file === grant.payload.cliPath) {
      try { accountInfo = await info(file, grant); }
      catch { accountInfo = { quotaUnavailable: true }; }
      const current = await credentials.readRecord(key);
      if (disposed || attempt !== initialAttempt || attempt?.state === 'pending'
          || adapter.epoch !== epoch || JSON.stringify(current) !== JSON.stringify(grant)) {
        const currentConfigured = matchesGrant(current, options);
        return { cliAvailable, configured: currentConfigured, state: attempt?.state ?? (currentConfigured ? 'authorized' : 'idle'), models: [], modelCount: 0 };
      }
      const quotas = new Map((accountInfo.models ?? []).map(model => [model.id, model.dailyQuota]));
      for (const model of models) {
        const quota = quotas.get(model.id.endsWith('@max') ? model.id.slice(0, -4) : model.id);
        if (quota) model.dailyQuota = { ...quota };
      }
    } else { cachedInfo = undefined; infoAt = 0; infoKey = undefined; }
    return { cliAvailable, configured, state: attempt?.state ?? (configured ? 'authorized' : 'idle'), attemptId: attempt?.id,
      notice: attempt?.notice, error: attempt?.error ?? catalogError, models, modelCount: models.length,
      ...(accountInfo?.account ? { account: accountInfo.account } : {}),
      ...(accountInfo?.quota ? { quota: accountInfo.quota } : {}),
      ...(accountInfo?.quotaUnavailable ? { quotaUnavailable: true } : {}) };
  };
  return {
    async call(endpoint, payload = {}) {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).some(field => field !== 'attemptId')) {
        throw failure('Invalid TRAE UI request.', 'INVALID_REQUEST');
      }
      if (endpoint === 'status') return status();
      if (endpoint === 'start') {
        infoRevision++;
        cachedInfo = undefined; infoAt = 0; infoKey = undefined;
        if (attempt?.state === 'pending') throw failure('TRAE browser login is already in progress.', 'INVALID_REQUEST');
        const current = { id: randomUUID(), state: 'pending', controller: new AbortController() };
        attempt = current;
        current.promise = authorization.begin({ key, method: 'browser', signal: current.controller.signal,
          interaction: {
            notify(notice) { if (attempt === current) current.notice = { message: notice.message, ...(notice.url ? { url: notice.url } : {}) }; },
            async prompt() { throw failure('TRAE browser flow unexpectedly requested a prompt.', 'UNSUPPORTED_OPTION'); },
          },
        }).then(async outcome => {
          if (attempt !== current) return;
          current.notice = undefined;
          if (outcome.status === 'authorized') {
            try { await adapter.listModels(PROVIDER); }
            catch { current.error = 'Sign-in completed, but the model catalog could not be refreshed. Try Refresh models.'; }
          }
          current.state = outcome.status;
        }, () => {
          if (attempt === current) { current.state = current.controller.signal.aborted ? 'cancelled' : 'failed'; current.notice = undefined;
            current.error = 'TRAE sign-in failed. Check CLI access and the enterprise console, then try again.'; }
        });
        return status();
      }
      if (endpoint === 'cancel') {
        if (attempt?.state === 'pending' && payload.attemptId === attempt.id) {
          attempt.controller.abort(); authorization.cancel(key);
        }
        return status();
      }
      if (endpoint === 'refresh') {
        if (attempt?.state === 'pending') throw failure('Wait for browser sign-in before refreshing models.', 'INVALID_REQUEST');
        await adapter.discover();
        infoRevision++;
        cachedInfo = undefined; infoAt = 0;
        if (attempt) attempt.error = undefined;
        return status();
      }
      if (endpoint === 'signOut') {
        if (attempt?.state === 'pending') { attempt.controller.abort(); authorization.cancel(key); }
        // Retire the DSH grant first, so DSH stops offering TRAE models even if the CLI logout below fails.
        await credentials.modifyRecord(key, async () => REAUTH_RECORD);
        attempt = undefined;
        infoRevision++;
        cachedInfo = undefined; infoAt = 0; infoKey = undefined;
        let cliError;
        try { await logout(await findExecutable(options), options); }
        catch (error) { if (error.code !== 'MISSING_CREDENTIAL') cliError = 'Signed out of DSH, but the TRAE CLI could not clear its saved login. The next sign-in may reuse that account.'; }
        return { ...await status(), ...(cliError ? { error: cliError } : {}) };
      }
      throw failure('Unknown TRAE UI action.', 'INVALID_REQUEST');
    },
    dispose() { disposed = true; lifetime.abort(); cachedInfo = undefined; if (attempt?.state === 'pending') { attempt.controller.abort(); authorization.cancel(key); } },
  };
}
