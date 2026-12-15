import { randomUUID } from 'node:crypto';
import { executablePath, failure } from './process.js';
import { matchesGrant } from './auth.js';
import { PROVIDER } from './options.js';
import { projectModelDetails } from './acp.js';

/** User-only controls over the same registered DSH authorization flow. No credential values leave Host. */
export function createUiController({ authorization, credentials, key, options, adapter, findExecutable = executablePath }) {
  let attempt;
  const status = async () => {
    let cliAvailable = true;
    try { await findExecutable(options); } catch { cliAvailable = false; }
    let configured = matchesGrant(await credentials.readRecord(key), options);
    let catalogError;
    if (configured && cliAvailable && attempt?.state !== 'pending' && !adapter.catalog.length) {
      try { await adapter.listModels(PROVIDER); }
      catch { catalogError = 'Signed in, but the assigned model catalog could not be loaded. Try Refresh models.'; }
      // Discovery can await native I/O; do not expose its result after a grant was removed.
      configured = matchesGrant(await credentials.readRecord(key), options);
    }
    // Hide a prior account's catalog while signing in or after its grant is gone.
    const models = configured && attempt?.state !== 'pending' ? projectModelDetails(adapter.modelDetails ?? adapter.catalog) : [];
    return { cliAvailable, configured, state: attempt?.state ?? (configured ? 'authorized' : 'idle'), attemptId: attempt?.id,
      notice: attempt?.notice, error: attempt?.error ?? catalogError, models, modelCount: models.length };
  };
  return {
    async call(endpoint, payload = {}) {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).some(field => field !== 'attemptId')) {
        throw failure('Invalid TRAE UI request.', 'INVALID_REQUEST');
      }
      if (endpoint === 'status') return status();
      if (endpoint === 'start') {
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
        if (attempt) attempt.error = undefined;
        return status();
      }
      throw failure('Unknown TRAE UI action.', 'INVALID_REQUEST');
    },
    dispose() { if (attempt?.state === 'pending') { attempt.controller.abort(); authorization.cancel(key); } },
  };
}
