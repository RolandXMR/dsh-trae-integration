import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';

// BEGIN TRAE REMOTE CONTRACT — keep byte-identical to the Client factory.
const REMOTE_NAMESPACE = 'traeIntegration';
function parseAttemptId(value) {
  if (typeof value !== 'string' || !value || value.length > 128) throw new TypeError('Invalid TRAE attempt ID.');
  return value;
}
function parseUiModel(value) {
  const text = (item, max) => typeof item === 'string' && item.length > 0 && item.length <= max;
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || !text(value.id, 256) || !text(value.name, 256)) throw new TypeError('Invalid TRAE model details.');
  const model = { id: value.id, name: value.name, reasoningInspection: value.reasoningInspection ?? 'uninspected' };
  if (!['inspected', 'uninspected'].includes(model.reasoningInspection)) throw new TypeError('Invalid TRAE reasoning inspection.');
  if (value.description !== undefined) {
    if (typeof value.description !== 'string' || value.description.length > 2048) throw new TypeError('Invalid TRAE model description.');
    model.description = value.description;
  }
  for (const field of ['contextWindow', 'maxContextWindow']) if (value[field] !== undefined) {
    if (!Number.isSafeInteger(value[field]) || value[field] <= 0 || value[field] > 1_000_000_000) throw new TypeError('Invalid TRAE model context.');
    model[field] = value[field];
  }
  if (value.supportsMaxMode !== undefined) {
    if (typeof value.supportsMaxMode !== 'boolean') throw new TypeError('Invalid TRAE MAX mode capability.');
    model.supportsMaxMode = value.supportsMaxMode;
  }
  if (value.supportsImages !== undefined) {
    if (typeof value.supportsImages !== 'boolean') throw new TypeError('Invalid TRAE image input capability.');
    model.supportsImages = value.supportsImages;
  }
  if (value.loadPercent !== undefined) {
    if (!Number.isFinite(value.loadPercent) || value.loadPercent < 0 || value.loadPercent > 1_000_000) throw new TypeError('Invalid TRAE model load.');
    model.loadPercent = value.loadPercent;
  }
  if (value.dailyQuota !== undefined) {
    const quota = value.dailyQuota;
    if (!quota || !Number.isFinite(quota.remaining) || !Number.isFinite(quota.limit)
        || quota.remaining < 0 || quota.limit <= 0 || quota.remaining > quota.limit) throw new TypeError('Invalid TRAE daily quota.');
    model.dailyQuota = { remaining: quota.remaining, limit: quota.limit };
  }
  if (value.reasoningEfforts !== undefined) {
    if (model.reasoningInspection !== 'inspected' || !Array.isArray(value.reasoningEfforts) || value.reasoningEfforts.length > 16
        || value.reasoningEfforts.some(effort => !text(effort, 64))
        || new Set(value.reasoningEfforts).size !== value.reasoningEfforts.length) throw new TypeError('Invalid TRAE reasoning efforts.');
    model.reasoningEfforts = [...value.reasoningEfforts];
  } else if (model.reasoningInspection === 'inspected') throw new TypeError('Missing TRAE reasoning efforts.');
  if (value.defaultReasoningEffort !== undefined) {
    if (!model.reasoningEfforts?.includes(value.defaultReasoningEffort)) throw new TypeError('Invalid TRAE default reasoning effort.');
    model.defaultReasoningEffort = value.defaultReasoningEffort;
  }
  return model;
}
function parseUiStatus(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || typeof value.cliAvailable !== 'boolean' || typeof value.configured !== 'boolean'
      || !['idle', 'pending', 'authorized', 'cancelled', 'failed'].includes(value.state)
      || !Number.isSafeInteger(value.modelCount) || value.modelCount < 0 || value.modelCount > 256) throw new TypeError('Invalid TRAE account status.');
  const status = { cliAvailable: value.cliAvailable, configured: value.configured, state: value.state, modelCount: value.modelCount };
  if (value.account !== undefined) {
    if (typeof value.account !== 'string' || !value.account || value.account.length > 256 || /[\r\n\0]/u.test(value.account)) throw new TypeError('Invalid TRAE account label.');
    status.account = value.account;
  }
  if (value.quotaUnavailable !== undefined) {
    if (typeof value.quotaUnavailable !== 'boolean') throw new TypeError('Invalid TRAE quota status.');
    status.quotaUnavailable = value.quotaUnavailable;
  }
  if (value.quota !== undefined) {
    const quota = value.quota;
    if (!quota || !Number.isFinite(quota.remaining) || !Number.isFinite(quota.limit)
        || quota.remaining < 0 || quota.limit <= 0 || quota.remaining > quota.limit
        || (quota.reset !== undefined && (!Number.isSafeInteger(quota.reset) || quota.reset <= 0))) throw new TypeError('Invalid TRAE total quota.');
    status.quota = { remaining: quota.remaining, limit: quota.limit, ...(quota.reset !== undefined ? { reset: quota.reset } : {}) };
  }
  // Legacy count-only replies remain readable; a supplied roster must be complete and consistent.
  if (value.models !== undefined) {
    if (!Array.isArray(value.models) || value.models.length > 256 || value.models.length !== value.modelCount) throw new TypeError('Invalid TRAE model roster.');
    status.models = value.models.map(parseUiModel);
    if (new Set(status.models.map(model => model.id)).size !== status.models.length) throw new TypeError('Duplicate TRAE model ID.');
  }
  if (value.attemptId !== undefined) status.attemptId = parseAttemptId(value.attemptId);
  if (value.error !== undefined) {
    if (typeof value.error !== 'string' || value.error.length > 2048) throw new TypeError('Invalid TRAE status error.');
    status.error = value.error;
  }
  if (value.notice !== undefined) {
    if (!value.notice || typeof value.notice !== 'object' || Array.isArray(value.notice)
        || typeof value.notice.message !== 'string' || value.notice.message.length > 2048) throw new TypeError('Invalid TRAE status notice.');
    status.notice = { message: value.notice.message };
    if (typeof value.notice.url === 'string') {
      if (value.notice.url.length > 2048) throw new TypeError('Invalid TRAE notice URL.');
      const url = new URL(value.notice.url);
      if (url.protocol === 'https:' && !url.username && !url.password) status.notice.url = url.href;
    }
  }
  return status;
}
const attemptCodec = { mode: 'strict', typeSymbol: 'TraeUiAttemptId', create: () => ({ parse: parseAttemptId }) };
const statusCodec = { mode: 'strict', typeSymbol: 'TraeUiStatus', create: () => ({ parse: parseUiStatus }), encode: parseUiStatus, decode: parseUiStatus };
const UI_REMOTE = {
  package: 'dsh-trae-integration',
  descriptors: ['status', 'start', 'cancel', 'refresh', 'signOut'].map(method => ({
    id: `dsh-trae-integration#${REMOTE_NAMESPACE}/${method}`,
    service: REMOTE_NAMESPACE, namespace: REMOTE_NAMESPACE, method,
    invocation: { kind: 'direct' },
    parameters: method === 'cancel' ? [{ name: 'attemptId', wire: 'attemptId', source: 'json', codec: attemptCodec }] : [],
    result: statusCodec,
  })),
};
// END TRAE REMOTE CONTRACT

export { UI_REMOTE };

/** Native Remote endpoints are browser-owned account controls, never agent tools. */
class TraeUiRemoteService extends TypertRemoteService {
  constructor(ctx, controller, onRefresh) {
    super(ctx, REMOTE_NAMESPACE);
    this.controller = controller;
    this.onRefresh = onRefresh;
    for (const initialize of remoteInitializers) initialize.call(this);
  }

  async callBrowser(action, payload) {
    const peer = this.ctx.invocation?.peer;
    // Desktop now uses a Peer owned by its private credential verifier. Other owner Peers can belong to API clients.
    const desktop = peer?.principal.kind === 'owner'
      && peer.ctx?.fiber.parent.fiber.runtime?.name === 'host-authentication-desktop';
    if (!peer || (!desktop && peer !== this.ctx.connection.browserPeer)) {
      throw new RemoteError('trae/forbidden', 'TRAE account controls are available only to the authenticated browser UI.', {});
    }
    try {
      const value = parseUiStatus(await this.controller.call(action, payload));
      if (action === 'refresh') this.onRefresh();
      return value;
    } catch {
      throw new RemoteError('trae/action-failed', 'TRAE operation failed. Check the enterprise account and CLI settings, then retry.', {});
    }
  }

  status() { return this.callBrowser('status'); }
  start() { return this.callBrowser('start'); }
  cancel(attemptId) { return this.callBrowser('cancel', { attemptId }); }
  refresh() { return this.callBrowser('refresh'); }
  signOut() { return this.callBrowser('signOut'); }
}

// Standard Remote decorators expose an initializer contract in installed DSH.
// Invoke that public API in native JS; do not forge its private marker property.
const remoteInitializers = [];
for (const name of ['status', 'start', 'cancel', 'refresh', 'signOut']) {
  Remote(TraeUiRemoteService.prototype[name], {
    kind: 'method', name, static: false, private: false,
    addInitializer(initialize) { remoteInitializers.push(initialize); },
  });
}

export function installUiRemote(ctx, controller, onRefresh) {
  ctx.typert.register({ package: UI_REMOTE.package, face: 'host', schemas: [],
    model: { services: [], events: [], objects: [] }, invocations: UI_REMOTE.descriptors });
  return new TraeUiRemoteService(ctx, controller, onRefresh);
}
