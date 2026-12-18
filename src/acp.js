import { JsonRpcPeer } from './rpc.js';
import { launchCli, stopChild, failure } from './process.js';
import { VERSION } from './options.js';

// The CLI's native execution surface is not reachable through `--disallowed-tool` names alone: its code-mode
// `exec` runtime (and `Monitor`) ran shell commands and read arbitrary host files without any permission
// request. Turn the native execution features off at the source so only DSH-managed MCP tools remain.
// Only MCP calls to our own loopback `dsh` bridge are approved (see permissionOutcome); every other permission request is rejected.
export const NATIVE_FEATURES_OFF = Object.freeze([
  'shell_tool', 'unified_exec', 'multi_agent', 'multi_agent_v2', 'browser_use',
  'browser_use_external', 'computer_use', 'in_app_browser', 'image_generation', 'plugins', 'apps', 'goals',
]);
export const DISALLOWED_TOOLS = Object.freeze([
  'Bash', 'Shell', 'Read', 'Write', 'Edit', 'MultiEdit', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'Task', 'Agent',
  'Computer', 'Browser',
  // Native tools that code mode reaches through `exec`: `Monitor` runs arbitrary shell commands.
  'Monitor', 'CronCreate', 'CronDelete', 'CronList', 'ListAgents', 'CloseAgent', 'SendMessage', 'TaskStop',
  'GoalCreate', 'GoalGet', 'GoalUpdate', 'EnterPlanMode', 'ExitPlanMode', 'request_plugin_install',
]);

/**
 * The CLI asks before every MCP call, including our own loopback `dsh` bridge. Approve exactly that: an MCP
 * call from the `dsh` server for a tool DSH registered on this run, in this run's session. Reject the rest.
 */
export function permissionOutcome(params, handlers = {}) {
  const approval = params?.toolCall?.rawInput;
  if (approval?._meta?.codex_approval_kind === 'mcp_tool_call' && approval.serverName === 'dsh'
      && typeof approval._meta.tool_name === 'string' && handlers.approveTool?.(approval._meta.tool_name, params.sessionId) === true) {
    const allow = params.options?.find(item => item.kind === 'allow_once');
    if (allow) return { outcome: { outcome: 'selected', optionId: allow.optionId } };
  }
  const reject = params?.options?.find(item => item.kind === 'reject_once');
  handlers.deniedPermission?.();
  return reject ? { outcome: { outcome: 'selected', optionId: reject.optionId } } : { outcome: { outcome: 'cancelled' } };
}

const MCP_TOKEN_ENV = 'DSH_TRAE_MCP_TOKEN';

function mcpServerConfig(mcp, parkedTimeoutMs) {
  // TRAE starts its timer before DSH parks the tool step. Give DSH time to expire first.
  const timeoutSeconds = Math.ceil((parkedTimeoutMs + 30_000) / 1000);
  return `{dsh={url=${JSON.stringify(mcp.url)}, bearer_token_env_var="${MCP_TOKEN_ENV}", tool_timeout_sec=${timeoutSeconds}}}`;
}

const PEER_ORIGINS = {
  'input-end': 'stdout-end', 'input-close': 'stdout-close',
  'output-close': 'stdin-close', 'output-finish': 'stdin-finish',
  'input-error': 'transport-error', 'output-error': 'transport-error', 'write-error': 'transport-error',
  'protocol-error': 'protocol-error',
};
const CLOSE_ORIGINS = new Set(['local-close', ...Object.values(PEER_ORIGINS), 'child-exit', 'child-error',
  'credential-update', 'auth-flow-start', 'auth-flow-end', 'adapter-dispose']);
const CLOSE_CODES = new Set(['TRANSPORT', 'STREAM_CLOSED', 'INVALID_RESPONSE', 'TIMEOUT', 'ABORTED',
  'AUTH', 'AUTH_CHANGED', 'REGISTRATION_DISPOSED', 'INVALID_REQUEST', 'INVALID_CONFIG',
  'MISSING_CREDENTIAL', 'DISCOVERY_FAILED', 'MODEL_UNSUPPORTED', 'UNSUPPORTED_OPTION',
  'UNSUPPORTED_CONTENT', 'INVALID_REPLAY_STATE', 'CONTEXT_WINDOW_EXCEEDED', 'CONTENT_REFUSED', 'QUOTA', 'EMPTY_RESPONSE']);

function exitDetails(error, code, signal) {
  if (code === null || Number.isSafeInteger(code)) error.exitCode = code;
  if (signal === null || (typeof signal === 'string' && /^SIG[A-Z0-9]{1,16}$/u.test(signal))) error.signalCode = signal;
  return error;
}

function connectionFailure(error, origin) {
  const code = CLOSE_CODES.has(error?.code) ? error.code : 'TRANSPORT';
  const result = failure('TRAE connection closed.', code);
  result.origin = CLOSE_ORIGINS.has(origin) ? origin : 'local-close';
  if (Number.isSafeInteger(error?.rpcCode)) result.rpcCode = error.rpcCode;
  if (typeof error?.rpcReason === 'string' && /^[a-z_]{1,64}$/u.test(error.rpcReason)) result.rpcReason = error.rpcReason;
  if (typeof error?.contextOverflow === 'boolean') result.contextOverflow = error.contextOverflow;
  return exitDetails(result, error?.exitCode, error?.signalCode);
}

/** The pinned `acp serve` command line. Every `-c` override must be a key this CLI accepts. */
export function acpServeArgs(launch = {}, parkedTimeoutMs) {
  const variant = launch.variant === 'max'
    ? ['-c', 'model_backend_variant="max"', '-c', `model=${JSON.stringify(launch.model)}`] : [];
  const mcp = launch.mcp ? ['-c', `mcp_servers=${mcpServerConfig(launch.mcp, parkedTimeoutMs)}`] : [];
  return [...variant, ...mcp, '-c', 'default_permissions=":read-only"', '-c', 'approval_policy="on-request"',
    '-c', 'features.memories=false', '-c', 'memories.generate_memories=false', '-c', 'memories.use_memories=false',
    ...NATIVE_FEATURES_OFF.flatMap(feature => ['--disable', feature]), 'acp', 'serve', ...DISALLOWED_TOOLS.flatMap(tool => ['--disallowed-tool', tool])];
}

export class AcpConnection {
  constructor(child, options, handlers = {}) {
    this.child = child;
    this.options = options;
    this.handlers = handlers;
    this.closed = false;
    this.closeReason = undefined;
    child.stderr.on('data', () => {}); // Never copy credential-bearing stderr to a UI/log.
    child.on('error', () => this.close(failure('Unable to start the configured TRAE CLI executable.', 'TRANSPORT', { origin: 'child-error' })));
    child.on('close', (code, signal) => {
      // Stdio can close first. Keep eventual exit facts on the same one-shot notification.
      if (this.closed) { exitDetails(this.closeReason, code, signal); return; }
      this.close(exitDetails(failure('TRAE CLI process exited.', 'STREAM_CLOSED', { origin: 'child-exit' }), code, signal));
    });
    let earlyClose;
    const peerClosed = error => {
      const origin = PEER_ORIGINS[error.origin] ?? error.origin;
      const code = ['stdout-end', 'stdout-close', 'stdin-close', 'stdin-finish'].includes(origin) ? 'STREAM_CLOSED' : error.code;
      const reason = connectionFailure({ ...error, code }, origin);
      // JsonRpcPeer can synchronously close in its constructor, before this.peer is assigned.
      if (!this.peer) earlyClose = reason;
      else this.close(reason);
    };
    this.peer = new JsonRpcPeer({
      input: child.stdout, output: child.stdin,
      maxFrameBytes: options.maxFrameBytes, timeoutMs: options.requestTimeoutMs,
      onClose: peerClosed,
      onNotification: (method, params) => handlers.notification?.(method, params),
      onRequest: async (method, params) => {
        if (method === 'session/request_permission') return permissionOutcome(params, handlers);
        throw failure('TRAE requested an unsupported client operation.', 'UNSUPPORTED_OPTION');
      },
    });
    if (earlyClose) this.close(earlyClose);
    else if (Number.isSafeInteger(child.exitCode) || typeof child.signalCode === 'string') {
      this.close(exitDetails(failure('TRAE CLI process exited.', 'STREAM_CLOSED', { origin: 'child-exit' }), child.exitCode, child.signalCode));
    }
  }
  /** `launch.variant === 'max'` starts the CLI on the native MAX backend variant for `launch.model` (must offer MAX). */
  static async open(file, options, handlers, signal, launch = {}) {
    signal?.throwIfAborted();
    if (launch.variant !== undefined && (launch.variant !== 'max' || !boundedString(launch.model, 256))) {
      throw failure('Invalid TRAE backend variant request.', 'INVALID_REQUEST');
    }
    const args = acpServeArgs(launch, options.parkedTimeoutMs);
    // A per-run token is inherited only by this child, never embedded in the command line or written to disk.
    const env = launch.mcp ? { [MCP_TOKEN_ENV]: launch.mcp.token } : undefined;
    const connection = new AcpConnection(launchCli(file, options, args, { env }), options, handlers);
    try {
      connection.initialize = await connection.peer.request('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'dsh-trae-integration', version: VERSION },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }, { signal });
      if (connection.initialize?.protocolVersion !== 1) throw failure('TRAE CLI did not negotiate ACP version 1.', 'INVALID_RESPONSE');
      return connection;
    } catch (error) { connection.close(error); throw error; }
  }
  async newSession(cwd, signal) {
    // ACP session-provided servers replace the configured server and drop its tool timeout.
    const result = await this.peer.request('session/new', { cwd, mcpServers: [] }, { signal });
    if (typeof result?.sessionId !== 'string' || !result.sessionId) throw failure('TRAE returned an invalid ACP session.', 'INVALID_RESPONSE');
    return result;
  }
  close(error = failure('TRAE connection closed.', 'STREAM_CLOSED')) {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = connectionFailure(error, error?.origin);
    if (!Object.hasOwn(this.closeReason, 'exitCode')) exitDetails(this.closeReason, this.child.exitCode, undefined);
    if (!Object.hasOwn(this.closeReason, 'signalCode')) exitDetails(this.closeReason, undefined, this.child.signalCode);
    this.peer?.close(this.closeReason);
    stopChild(this.child);
    try { Promise.resolve(this.handlers.closed?.(this.closeReason)).catch(() => {}); } catch { /* Owner failure is isolated. */ }
  }
}

/** DSH id suffix for the native MAX backend variant of a TRAE model, e.g. `GPT-6.1-Sol@max`. */
export const MAX_SUFFIX = '@max';
export const maxBaseId = id => (typeof id === 'string' && id.length > MAX_SUFFIX.length && id.endsWith(MAX_SUFFIX) ? id.slice(0, -MAX_SUFFIX.length) : undefined);

const MAX_MODELS = 256;
const boundedString = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max;
const contextSize = value => Number.isSafeInteger(value) && value > 0 && value <= 1_000_000_000;

/** Narrow, detached UI facts only. Never forward _meta, access/quota data, or adapter capabilities. */
export function projectModelDetails(models) {
  if (!Array.isArray(models)) return [];
  const seen = new Set(); const projected = [];
  for (const model of models.slice(0, MAX_MODELS)) {
    if (!model || !boundedString(model.id, 256) || !boundedString(model.name, 256) || seen.has(model.id)) continue;
    seen.add(model.id);
    const item = { id: model.id, name: model.name, reasoningInspection: 'uninspected' };
    if (typeof model.description === 'string' && model.description.length <= 2048) item.description = model.description;
    for (const field of ['contextWindow', 'maxContextWindow']) if (contextSize(model[field])) item[field] = model[field];
    if (typeof model.supportsMaxMode === 'boolean') item.supportsMaxMode = model.supportsMaxMode;
    // Native load is pressure, not utilization: live values can exceed 100%.
    if (Number.isFinite(model.loadPercent) && model.loadPercent >= 0 && model.loadPercent <= 1_000_000) item.loadPercent = model.loadPercent;
    const modalities = Array.isArray(model.inputModalities) && model.inputModalities.length > 0
      && model.inputModalities.length <= 8
      && model.inputModalities.every(value => value === 'text' || value === 'image') ? model.inputModalities : undefined;
    const supportsImages = typeof model.supportsImages === 'boolean' ? model.supportsImages
      : modalities ? modalities.includes('image') : undefined;
    if (supportsImages !== undefined) item.supportsImages = supportsImages;
    if (model.reasoningInspection === 'inspected' && Array.isArray(model.reasoningEfforts)
        && model.reasoningEfforts.length <= 16 && model.reasoningEfforts.every(effort => boundedString(effort, 64))
        && new Set(model.reasoningEfforts).size === model.reasoningEfforts.length) {
      item.reasoningInspection = 'inspected'; item.reasoningEfforts = [...model.reasoningEfforts];
      if (item.reasoningEfforts.includes(model.defaultReasoningEffort)) item.defaultReasoningEffort = model.defaultReasoningEffort;
    }
    projected.push(item);
  }
  return projected;
}

/** Standard model config options first; legacy models are supported without guessing IDs. */
export function modelRoster(session) {
  const configs = Array.isArray(session?.configOptions) ? session.configOptions : [];
  const config = configs.find(item => item?.category === 'model' && item.type === 'select');
  const legacy = Array.isArray(session?.models?.availableModels) ? session.models.availableModels : [];
  const entries = config ? flattenSelect(config.options) : legacy.slice(0, MAX_MODELS).map(item => ({
    value: item?.modelId, name: item?.name, description: item?.description, _meta: item?._meta,
  }));
  const models = projectModelDetails(entries.map(item => {
    const meta = item?._meta?.trae;
    return { id: item?.value, name: item?.name, description: item?.description,
      contextWindow: meta?.contextWindow, maxContextWindow: meta?.maxContextWindow,
      supportsMaxMode: meta?.supportsMaxMode, loadPercent: meta?.load?.percent,
      inputModalities: meta?.inputModalities ?? meta?.input_modalities ?? item?.inputModalities ?? item?.input_modalities,
      supportsImages: meta?.supportsImages ?? meta?.supports_images ?? item?.supportsImages };
  }));
  return { models, configId: boundedString(config?.id, 256) ? config.id : undefined,
    currentModel: config?.currentValue ?? session?.models?.currentModelId };
}
function flattenSelect(options = [], strict = false) {
  // Bound traversal as well as output; malformed/deep grouped native options are not recursive code.
  if (!Array.isArray(options) || (strict && options.length > 4096)) return strict ? undefined : [];
  const entries = []; const stack = options.slice(0, 4096).reverse().map(item => [item, 0]);
  let visited = 0;
  while (stack.length && visited++ < 4096 && entries.length < MAX_MODELS) {
    const [item, depth] = stack.pop();
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      if (strict) return undefined;
      continue;
    }
    if (Array.isArray(item.options)) {
      const remaining = Math.max(0, 4096 - visited - stack.length);
      if (strict && (depth >= 16 || item.options.length > remaining)) return undefined;
      if (depth < 16) for (const nested of item.options.slice(0, remaining).reverse()) stack.push([nested, depth + 1]);
    } else entries.push(item);
  }
  return strict && stack.length ? undefined : entries;
}

function offeredReasoning(result) {
  if (!Array.isArray(result?.configOptions) || result.configOptions.length > 256
      || result.configOptions.some(item => !item || typeof item !== 'object' || Array.isArray(item)
        || !boundedString(item.id, 256) || typeof item.type !== 'string')) return undefined;
  const configs = result.configOptions.filter(item => item.category === 'thought_level'
    || ['thought_level', 'reasoning_effort'].includes(item.id));
  if (!configs.length) return { reasoningInspection: 'inspected', reasoningEfforts: [] };
  if (configs.length !== 1 || configs[0].type !== 'select') return undefined;
  const config = configs[0]; const entries = flattenSelect(config.options, true);
  if (!entries || !entries.length || entries.length > 16
      || entries.some(item => !boundedString(item.value, 64))) return undefined;
  const efforts = [...new Set(entries.map(item => item.value))];
  return { reasoningInspection: 'inspected', reasoningEfforts: efforts,
    ...(efforts.includes(config.currentValue) ? { defaultReasoningEffort: config.currentValue } : {}) };
}

/** Selection-only on a disposable discovery session. Never prompt or inspect a generation session. */
export async function inspectModelDetails(connection, session, models, { signal, timeoutMs = 15_000, requestTimeoutMs = 2000 } = {}) {
  signal?.throwIfAborted();
  const details = projectModelDetails(models); const configId = modelRoster(session).configId;
  if (!configId) return details; // Legacy set_model does not report fresh config options.
  const budget = new AbortController();
  const timer = setTimeout(() => budget.abort(), timeoutMs);
  const inspectionSignal = AbortSignal.any([budget.signal, ...(signal ? [signal] : [])]);
  try {
    for (const model of details) {
      signal?.throwIfAborted();
      if (inspectionSignal.aborted || connection.closed) break;
      try {
        // Select even the initial model to require a fresh, model-specific configuration.
        const result = await connection.peer.request('session/set_config_option', {
          sessionId: session.sessionId, configId, value: model.id,
        }, { signal: inspectionSignal, timeoutMs: requestTimeoutMs });
        signal?.throwIfAborted();
        if (inspectionSignal.aborted) break;
        if (modelRoster(result).currentModel !== model.id) continue;
        const reasoning = offeredReasoning(result);
        if (reasoning) Object.assign(model, reasoning);
      } catch {
        // Optional inspection failure is unknown, not "no reasoning". Preserve the roster.
        signal?.throwIfAborted();
      }
    }
    return details;
  } finally { clearTimeout(timer); }
}

/** Returns the native control list that is current after the model is selected (undefined for legacy set_model). */
export async function selectModel(connection, session, model, signal) {
  const roster = modelRoster(session);
  if (!roster.models.some(item => item.id === model)) throw failure('This model is not assigned to the current TRAE account.', 'MODEL_UNSUPPORTED');
  if (roster.currentModel === model) return roster.configId ? session.configOptions : undefined;
  if (roster.configId) {
    const result = await connection.peer.request('session/set_config_option', { sessionId: session.sessionId, configId: roster.configId, value: model }, { signal });
    const selected = modelRoster(result);
    if (selected.currentModel !== model) throw failure('TRAE did not confirm the requested model selection.', 'INVALID_RESPONSE');
    return result.configOptions;
  }
  await connection.peer.request('session/set_model', { sessionId: session.sessionId, modelId: model }, { signal });
  return undefined;
}

/**
 * Apply one explicit reasoning effort to the generation session. The value must be offered by this
 * model's own native control and be confirmed by the CLI; it is never clamped, aliased or guessed.
 */
export async function selectReasoning(connection, session, configOptions, effort, signal) {
  const unsupported = () => failure(`TRAE model does not offer reasoning effort "${String(effort).slice(0, 64)}".`, 'UNSUPPORTED_OPTION');
  const offered = offeredReasoning({ configOptions });
  if (!offered?.reasoningEfforts?.length) throw unsupported();
  if (!offered.reasoningEfforts.includes(effort)) throw unsupported();
  const control = configOptions.find(item => item.category === 'thought_level' || ['thought_level', 'reasoning_effort'].includes(item.id));
  if (control.currentValue === effort) return;
  const result = await connection.peer.request('session/set_config_option', { sessionId: session.sessionId, configId: control.id, value: effort }, { signal });
  const confirmed = Array.isArray(result?.configOptions) ? result.configOptions.find(item => item?.id === control.id) : undefined;
  if (confirmed?.currentValue !== effort) throw failure('TRAE did not confirm the requested reasoning effort.', 'INVALID_RESPONSE');
}
