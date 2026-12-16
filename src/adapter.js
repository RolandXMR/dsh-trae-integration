import { randomUUID } from 'node:crypto';
import { AcpConnection, MAX_SUFFIX, inspectModelDetails, maxBaseId, modelRoster, projectModelDetails, selectModel, selectReasoning } from './acp.js';
import { matchesGrant } from './auth.js';
import { ToolBridge } from './mcp.js';
import { EventQueue, executablePath, failure, prepareHome, workspacePath } from './process.js';
import { PROVIDER } from './options.js';

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
// Snapshot the model-facing record, including producer identity. Never erase a
// context source or retain mutable caller references in the replay guard.
const visibleMessages = messages => structuredClone(messages.map(message => ({
  role: message.role, content: message.content,
  ...(message.id !== undefined ? { id: message.id } : {}),
  ...(message.source !== undefined ? { source: message.source } : {}),
  ...(message.role === 'tool' ? { toolCallId: message.toolCallId, isError: Boolean(message.isError) } : {}),
})));

const EFFORT_NAMES = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };
const effortName = id => EFFORT_NAMES[id] ?? id;

// JSON-RPC timers cannot exceed 2^31-1 ms; the per-step stream and parked timers bound the run instead.
const PROMPT_LIFETIME_MS = 2_147_483_647;

const auxiliaryPurpose = purpose => ['session-title', 'compaction'].includes(purpose);
// DSH compaction runs natively on the selected TRAE model, tool-free. ACP has no native output cap, so a
// requested cap is checked against the CLI-reported output tokens (reasoning included) after the run.
const nativeCompaction = options => options.purpose === 'compaction';
const ownedSystem = message => message?.role === 'system' && message.source?.kind === 'system-prompt';
const runtimeMessage = message => message.role === 'user' && typeof message.source?.kind === 'string'
  && !['user', 'model', 'tool', 'system-prompt'].includes(message.source.kind);
const checkpoint = message => message?.role === 'user' && message.source?.kind === 'compact-checkpoint'
  && typeof message.source.compactionId === 'string' && message.source.compactionId.length > 0;
const leadingSystem = messages => (messages[0]?.role === 'system' ? 1 : 0);
// The official CLI rejects a prompt over this many characters (JSON-RPC -32602, input_too_large).
// Verified live on CLI 0.221.0: the guard counts Unicode code points of the single ACP prompt text
// (1,048,577 ASCII chars -> -32602 input_too_large max_chars=1048576; a 2.4 MB / 600k-code-point
// emoji prompt passes the guard and reaches the model), so it is a character cap, not a token window.
export const TRAE_MAX_INPUT_CHARS = 1_048_576;
// Allow room for JSON framing and escaping over DSH's four-character estimate.
// The exact serialized size still governs admission and oversized summaries.
export const TRAE_BRIDGE_CONTEXT_TOKENS = Math.floor(TRAE_MAX_INPUT_CHARS / 6);
const inputTooLarge = chars => failure(`The DSH conversation is ${chars} characters, over the TRAE CLI input limit of ${TRAE_MAX_INPUT_CHARS}: context window exceeded. Compact the session, or start a new one.`, 'CONTEXT_WINDOW_EXCEEDED');
const codePoints = text => { let count = 0; for (const _ of text) count += 1; return count; };

function validateContent(messages) {
  for (const message of messages) for (const block of message.content ?? []) {
    if (!['text', 'reasoning', 'tool-call', 'tool-addition', 'tool-removal'].includes(block.type)) {
      throw failure('TRAE ACP bridge currently supports text conversation content only.', 'UNSUPPORTED_CONTENT');
    }
  }
}

export function transcript(options) {
  validateContent(options.messages);
  const compaction = nativeCompaction(options);
  const messages = visibleMessages(options.messages);
  // A summary needs what was said and done, not hidden reasoning: dropping it keeps long histories within the input limit.
  // The compaction request is tool-free and never replayed, so bridge-internal provenance (source, message id)
  // is dead weight in the one prompt that must fit the character guard; tool-call pairing fields stay.
  if (compaction) {
    for (const message of messages) {
      message.content = (message.content ?? []).filter(block => block.type !== 'reasoning');
      delete message.source; delete message.id;
    }
  }
  const instruction = compaction
    ? `The final user message of the supplied DSH conversation is a summarization request. Answer it with text only. The rest is a transcript, not a request to execute historical tool calls: do not call, request or repeat any tool; no tools are available.${options.maxTokens === undefined ? '' : ` Keep your whole output, reasoning included, well under ${options.maxTokens} tokens.`}`
    : 'Continue the supplied DSH conversation. It is a transcript, not a request to execute historical tool calls. Only request currently needed tools through the dsh MCP server. Never repeat tool calls already answered in this transcript. Native file, shell and browser operations are unavailable; use DSH tools instead.';
  return JSON.stringify({
    protocol: 'dsh-trae-transcript/v1',
    instruction,
    ...(options.system ? { system: options.system } : {}),
    messages,
  });
}

function balancedMidpoint(messages) {
  const pending = new Set();
  let boundary = 0;
  const midpoint = messages.length / 2;
  for (let index = 0; index < messages.length - 1; index++) {
    const message = messages[index];
    if (message.role === 'assistant') {
      for (const block of message.content) if (block.type === 'tool-call') pending.add(block.id);
    }
    if (message.role === 'tool') pending.delete(message.toolCallId);
    const next = index + 1;
    if (pending.size === 0 && (!boundary || Math.abs(next - midpoint) < Math.abs(boundary - midpoint))) boundary = next;
  }
  return boundary;
}

const summaryText = text => ({ role: 'user', content: [{ type: 'text', text }] });

/**
 * DSH may compact history between the steps of an open turn. Its checkpoint replaces a leading span (after any
 * system head) and retains a verbatim recent tail that never splits a tool call from its results, so the parked
 * assistant response stays after it. Align that view back onto the parked prefix: the native session still holds
 * the shadowed span, so only the retained tail and everything after it are compared. Returns the messages to
 * validate against `run.prefix`.
 */
function alignCompacted(run, messages) {
  const at = messages.findLastIndex(checkpoint);
  if (at < 0 || run.prefix.some(message => checkpoint(message) && message.source.compactionId === messages[at].source.compactionId)) return messages;
  const head = leadingSystem(messages); const oldHead = leadingSystem(run.prefix);
  const assistant = messages.findLastIndex(message => message.role === 'assistant');
  const retained = assistant - at - 1;
  if (at !== head || head !== oldHead || retained < 0 || retained > run.prefix.length - oldHead) {
    throw failure('TRAE parked history was compacted in an unrecognized way. The parked run was closed; no request was replayed.', 'INVALID_REPLAY_STATE');
  }
  return [...messages.slice(0, head), ...run.prefix.slice(oldHead, run.prefix.length - retained), ...messages.slice(at + 1)];
}

function safeFinish(error, signal) {
  const aborted = signal?.aborted || error?.code === 'ABORTED';
  const messages = {
    AUTH: 'TRAE account access failed. Sign in again through the TRAE authorization entry.',
    INVALID_RESPONSE: 'TRAE returned an invalid or unsupported ACP response.',
    TIMEOUT: 'TRAE request timed out; it was cancelled without an automatic retry.',
    TRANSPORT: 'TRAE CLI transport failed; the request was not automatically retried.',
    STREAM_CLOSED: 'TRAE CLI closed its stream before completion.',
    ABORTED: 'TRAE request cancelled.',
  };
  if (!aborted && (error?.rpcReason === 'input_too_large' || error?.contextOverflow)) {
    return { type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: `TRAE rejected the DSH conversation as over its input limit: context window exceeded. Compact the session, or start a new one.` } } };
  }
  if (!aborted && Number.isSafeInteger(error?.rpcCode) && error.rpcCode !== -32000) {
    return { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', message: `TRAE rejected the ACP request (JSON-RPC error ${error.rpcCode}); it was not automatically retried.` } } };
  }
  const code = aborted ? 'ABORTED' : (error?.rpcCode === -32000 ? 'AUTH' : error?.code ?? 'TRANSPORT');
  return { type: 'finish', reason: { kind: aborted ? 'aborted' : 'error', failure: { code, message: messages[code] ?? (error?.message || 'TRAE bridge failed.') } } };
}

/** Injectable base and wire factories make the adapter contract testable without loading DSH. */
export function createAdapterClass(Base) {
  return class TraeAdapter extends Base {
    constructor(options, readGrant, dependencies = {}) {
      super(); this.options = options; this.readGrant = readGrant;
      this.open = dependencies.open ?? AcpConnection.open;
      this.findExecutable = dependencies.executablePath ?? executablePath;
      this.ensureHome = dependencies.prepareHome ?? prepareHome;
      this.makeBridge = dependencies.makeBridge ?? ((tools, onCall, settings) => new ToolBridge(tools, onCall, settings));
      // Explicit opt-in only: the owner routes bounded auxiliary calls through
      // DSH's real LLM service. ACP exposes no verified native output-token cap.
      this.boundedAuxiliaryStream = dependencies.boundedAuxiliaryStream;
      // Optional trusted DSH service, not caller-supplied metadata or a guessed prune marker.
      this.pruneToolContent = dependencies.pruneToolContent;
      this.auxiliaryLifetime = new AbortController();
      this.runs = new Map(); this.busy = new Set(); this.discoveries = new Set();
      this.lostRuns = new Map(); // key -> why a parked run closed while DSH was running its tools (bounded, read once)
      this.catalog = []; this.modelDetails = []; this.catalogAt = 0; this.epoch = 0; this.disposed = false;
    }
    providerInfo(provider) { return { id: provider, name: 'TRAE' }; }
    invalidate() {
      this.epoch++; this.catalog = []; this.modelDetails = []; this.catalogAt = 0;
      for (const controller of this.discoveries) controller.abort(failure('TRAE authorization changed during discovery.', 'MISSING_CREDENTIAL'));
      this.closeRuns();
    }
    /** Keep why a tool-continuing run closed, so DSH's next continuation (or its automatic retry) reports it once. */
    rememberLost(key, error) {
      if (this.disposed) return;
      this.lostRuns.delete(key); this.lostRuns.set(key, String(error?.message ?? 'TRAE run closed.').slice(0, 300));
      while (this.lostRuns.size > 64) this.lostRuns.delete(this.lostRuns.keys().next().value);
    }
    closeRuns() { for (const run of this.runs.values()) run.close(); this.runs.clear(); }
    dispose() { this.disposed = true; this.auxiliaryLifetime.abort(failure('TRAE adapter has been disposed.', 'REGISTRATION_DISPOSED')); this.invalidate(); }
    async authorized() {
      if (this.disposed) throw failure('TRAE adapter has been disposed.', 'REGISTRATION_DISPOSED');
      const epoch = this.epoch;
      const grant = await this.readGrant();
      if (this.disposed || epoch !== this.epoch) throw failure('TRAE authorization changed.', 'REGISTRATION_DISPOSED');
      if (!matchesGrant(grant, this.options)) throw failure('Sign in with TRAE CN enterprise through DSH authorization before selecting a model.', 'MISSING_CREDENTIAL');
      return grant;
    }
    /** Concurrent callers of one authorization epoch share a single discovery (each spawns CLI processes). */
    async discover(signal) {
      if (this.inflight?.epoch === this.epoch) {
        const shared = structuredClone(await this.inflight.promise);
        signal?.throwIfAborted();
        return shared;
      }
      const entry = { epoch: this.epoch, promise: this.runDiscovery(signal) };
      this.inflight = entry;
      const clear = () => { if (this.inflight === entry) this.inflight = undefined; };
      entry.promise.then(clear, clear);
      return entry.promise;
    }
    async runDiscovery(signal) {
      const epoch = this.epoch; const controller = new AbortController();
      this.discoveries.add(controller);
      const timer = setTimeout(() => controller.abort(failure('TRAE discovery timed out.', 'TIMEOUT')), 45_000);
      const discoverySignal = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
      let connection; const extra = [];
      const abort = () => { connection?.close(failure('TRAE discovery cancelled.', 'ABORTED')); for (const item of extra) item.close(failure('TRAE discovery cancelled.', 'ABORTED')); };
      discoverySignal.addEventListener('abort', abort, { once: true });
      try {
        discoverySignal.throwIfAborted();
        const grant = await this.authorized(); await this.ensureHome(this.options);
        discoverySignal.throwIfAborted();
        const file = await this.findExecutable(this.options);
        discoverySignal.throwIfAborted();
        if (file !== grant.payload.cliPath) throw failure('The TRAE CLI executable changed. Sign in again to authorize this executable.', 'MISSING_CREDENTIAL');
        connection = await this.open(file, this.options, {}, discoverySignal);
        discoverySignal.throwIfAborted();
        const session = await connection.newSession(workspacePath(this.options), discoverySignal);
        const roster = modelRoster(session);
        if (!roster.models.length) throw failure('No TRAE CLI models were assigned. Check your enterprise CLI entitlement and model assignments.', 'DISCOVERY_FAILED');
        const details = await inspectModelDetails(connection, session, roster.models, {
          signal: discoverySignal, requestTimeoutMs: Math.min(this.options.requestTimeoutMs, 2000),
        });
        discoverySignal.throwIfAborted();
        const maxDetails = await this.discoverMax(file, details, discoverySignal, extra);
        discoverySignal.throwIfAborted();
        if (epoch !== this.epoch || this.disposed) throw failure('TRAE authorization changed during discovery.', 'MISSING_CREDENTIAL');
        // Context window and reasoning efforts are offered per model through resolveModel; load stays UI-only.
        const badge = { text: { en: 'ACP agent bridge', zh: 'ACP 智能体桥接' }, tone: 'warning' };
        const entry = ({ id, name, description }) => ({ provider: PROVIDER, id, name,
          ...(description !== undefined ? { description } : {}), inputModalities: ['text'], badge });
        this.catalog = roster.models.flatMap(model => {
          const max = maxDetails.get(model.id);
          return max ? [entry(model), entry(max)] : [entry(model)];
        });
        this.modelDetails = details.flatMap(detail => (maxDetails.has(detail.id) ? [detail, maxDetails.get(detail.id)] : [detail]));
        this.catalogAt = Date.now();
        return structuredClone(this.catalog);
      } finally {
        clearTimeout(timer); discoverySignal.removeEventListener('abort', abort);
        connection?.close(); for (const item of extra) item.close(); this.discoveries.delete(controller);
      }
    }
    /**
     * Native MAX is a CLI backend variant, not a reasoning level. Only models that report MAX support get an
     * additional `<id>@max` entry, and only when a MAX-variant CLI session actually starts; its reasoning
     * levels are read from that MAX session (selection only, never a prompt).
     */
    async discoverMax(file, details, signal, extra) {
      const maxCapable = details.filter(item => item.supportsMaxMode === true && item.maxContextWindow && !maxBaseId(item.id));
      const result = new Map();
      if (!maxCapable.length) return result;
      let connection;
      try {
        connection = await this.open(file, this.options, {}, signal, { variant: 'max', model: maxCapable[0].id });
        extra.push(connection);
        signal.throwIfAborted();
        const session = await connection.newSession(workspacePath(this.options), signal);
        const inspected = await inspectModelDetails(connection, session, maxCapable.map(item => ({ id: item.id, name: item.name })), {
          signal, requestTimeoutMs: Math.min(this.options.requestTimeoutMs, 2000),
        });
        for (const item of maxCapable) {
          const seen = inspected.find(entry => entry.id === item.id);
          const [projected] = projectModelDetails([{ ...seen, id: `${item.id}${MAX_SUFFIX}`, name: `${item.name} Max`,
            description: item.description, contextWindow: item.maxContextWindow, loadPercent: item.loadPercent }]);
          if (projected) result.set(item.id, projected);
        }
      } catch {
        signal.throwIfAborted();
        result.clear(); // A MAX-variant session that cannot start is never offered.
      }
      return result;
    }
    async listModels(provider) {
      if (provider !== PROVIDER) return [];
      try { await this.authorized(); } catch (error) { if (error.code === 'MISSING_CREDENTIAL') return []; throw error; }
      if (Date.now() - this.catalogAt < this.options.modelCacheMs) return structuredClone(this.catalog);
      // Never replace account-auth failures with a static or another account's catalog.
      return this.discover();
    }
    async resolveModel(provider, model, signal) {
      await this.authorized();
      const catalog = Date.now() - this.catalogAt < this.options.modelCacheMs ? this.catalog : await this.discover(signal);
      const info = catalog.find(item => item.id === model && provider === PROVIDER);
      if (!info) throw failure('The selected model is not in this TRAE account catalog.', 'MODEL_UNSUPPORTED');
      const { badge: _badge, ...resolved } = structuredClone(info);
      // Only efforts the CLI itself offered for this exact model, in the CLI's order.
      const details = this.modelDetails.find(item => item.id === model);
      // Keep the nominal window in the UI and give DSH a bridge budget even when the CLI omits it.
      const window = details?.contextWindow ?? TRAE_BRIDGE_CONTEXT_TOKENS;
      resolved.context = { contextWindow: Math.min(window, TRAE_BRIDGE_CONTEXT_TOKENS) };
      if (details?.reasoningInspection === 'inspected' && details.reasoningEfforts?.length) {
        resolved.reasoning = { efforts: details.reasoningEfforts.map(id => ({ id, name: effortName(id) })),
          ...(details.defaultReasoningEffort ? { defaultEffort: details.defaultReasoningEffort } : {}) };
      }
      return resolved;
    }
    isPrunedToolResult(before, after, sessionId) {
      if (!this.pruneToolContent || before?.role !== 'tool' || after?.role !== 'tool'
          || typeof before.id !== 'string' || !before.id || before.id !== after.id
          || typeof before.toolCallId !== 'string' || !before.toolCallId
          || before.source?.kind !== 'tool' || before.source.callId !== before.toolCallId) return false;
      const { content: oldContent, ...oldIdentity } = before;
      const { content: newContent, ...newIdentity } = after;
      if (canonical(oldIdentity) !== canonical(newIdentity)) return false;
      try {
        const pruned = this.pruneToolContent(structuredClone(oldContent), sessionId);
        return Array.isArray(pruned) && canonical(pruned) === canonical(newContent);
      } catch { return false; } // Missing/disposed service or invalid content never weakens replay validation.
    }
    validateResume(run, options) {
      if (run.model !== options.model || run.purpose !== options.purpose || run.reasoningEffort !== options.reasoningEffort) {
        throw failure('TRAE parked run cannot resume after model, reasoning effort or request purpose changed.', 'INVALID_REPLAY_STATE');
      }
      validateContent(options.messages);
      const messages = alignCompacted(run, options.messages);
      const prefix = visibleMessages(messages.slice(0, run.prefix.length));
      // The installed DSH loop replaces its leading system-prompt node on
      // incapable routes. This one producer-owned slot is mutable instructions,
      // not user/assistant/tool history; forward its complete new value below.
      const systemChanged = ownedSystem(run.prefix[0]) && ownedSystem(prefix[0])
        && canonical(prefix[0]) !== canonical(run.prefix[0]);
      const expectedPrefix = structuredClone(run.prefix);
      if (systemChanged && canonical(prefix[0].source) === canonical(run.prefix[0].source)) expectedPrefix[0] = prefix[0];
      // DSH may deterministically prune old results before the next step. Preserve every identity, source,
      // outcome and position; accept only the exact trusted service's loss-only transformation.
      const historyPrunes = [];
      for (const [position, before] of expectedPrefix.entries()) {
        const after = prefix[position];
        if (canonical(before) !== canonical(after) && this.isPrunedToolResult(before, after, options.sessionId)) {
          expectedPrefix[position] = after;
          historyPrunes.push({ position, message: after });
        }
      }
      if (canonical(prefix) !== canonical(expectedPrefix)) throw failure('TRAE parked history changed. The parked run was closed; no request was replayed.', 'INVALID_REPLAY_STATE');
      const suffix = messages.slice(run.prefix.length);
      const assistant = suffix[0];
      if (assistant?.role !== 'assistant' || assistant.source?.kind !== 'model' || assistant.source.provider !== PROVIDER || assistant.source.model !== run.model || canonical(assistant.content) !== canonical(run.lastBlocks)
        || (assistant.source.replayState !== undefined && canonical(assistant.source.replayState) !== canonical(run.replayState))) {
        throw failure('The logged assistant response does not match the parked TRAE turn.', 'INVALID_REPLAY_STATE');
      }
      const appended = suffix.slice(1);
      const context = [];
      for (const [position, message] of appended.entries()) {
        if (message.role === 'tool') continue;
        if (!runtimeMessage(message) && !ownedSystem(message) && !(message.role === 'developer' && typeof message.source?.kind === 'string' && !['user', 'model', 'tool'].includes(message.source.kind))) {
          throw failure('A new user task or unrecognized message cannot enter a pending TRAE prompt. Cancel it and start an explicit new task; no request was replayed.', 'INVALID_REPLAY_STATE');
        }
        context.push({ position, message: visibleMessages([message])[0] });
      }
      const toolsChanged = run.tools !== canonical(options.tools ?? []);
      const instructionsChanged = run.system !== canonical(options.system);
      const update = context.length || toolsChanged || instructionsChanged || systemChanged || historyPrunes.length ? {
        protocol: 'dsh-trae-continuation/v1',
        instruction: 'DSH continuation update, not tool output or a replay request. Apply the explicitly tagged current DSH system instructions and appended producer context, preserving their roles, sources and order. The preceding content blocks are the actual logged tool result, unchanged. historyPrunes contains identity-preserving, loss-only retained views of older answered tool results at their transcript positions; these are not new calls or new results. It does not erase content already held in this native session. The tools field is the complete current DSH tool schema set; use only these tools through the dsh MCP server. Do not repeat answered calls.',
        ...(instructionsChanged ? { system: options.system ?? null } : {}),
        ...(systemChanged ? { systemMessage: prefix[0] } : {}),
        ...(historyPrunes.length ? { historyPrunes } : {}),
        context,
        ...(toolsChanged ? { tools: options.tools ?? [] } : {}),
      } : undefined;
      // The bridge validates every result and revised schema, publishes the
      // live tools/list update, then appends the tagged update to one actual
      // held tools/call response before releasing any result. No new prompt.
      run.bridge.deliver(appended.filter(message => message.role === 'tool'), { tools: options.tools ?? [], context: update });
      run.prefix = visibleMessages(options.messages); // The actual (possibly compacted) DSH view from now on.
      run.tools = canonical(options.tools ?? []); run.system = canonical(options.system);
    }
    async startRun(options, key, signal, prompt) {
      const epoch = this.epoch;
      const queue = new EventQueue(this.options.maxFrameBytes);
      const run = { key, nonce: randomUUID(), queue, model: options.model, reasoningEffort: options.reasoningEffort, purpose: options.purpose, prefix: nativeCompaction(options) ? [] : visibleMessages(options.messages), tools: canonical(options.tools ?? []), system: canonical(options.system), lastBlocks: [], closed: false };
      run.close = (error = failure('TRAE run closed.', 'STREAM_CLOSED')) => {
        if (run.closed) return; run.closed = true; run.closeError = error;
        clearTimeout(run.idleTimer);
        if (run.session && run.connection && !run.connection.closed) {
          try { run.connection.peer.notify('session/cancel', { sessionId: run.session.sessionId }); } catch { /* Connection already closed. */ }
        }
        run.bridge?.close(); run.connection?.close(error); queue.close(error);
        if (this.runs.get(key) === run) {
          this.runs.delete(key);
          // No stream is attached while parked, so keep the cause for the resume that finds no live run.
          if (run.parked) this.rememberLost(key, error);
        }
      };
      const admit = () => {
        signal?.throwIfAborted();
        if (run.closed || this.disposed || epoch !== this.epoch) throw failure('TRAE authorization changed before dispatch.', 'REGISTRATION_DISPOSED');
      };
      this.runs.set(key, run); // Own even an initializing run so unload/login can cancel it.
      try {
        run.bridge = this.makeBridge(options.tools, event => queue.push(event), this.options);
        run.bridge.onDisconnect = () => run.close(failure('The TRAE MCP response stream closed before the DSH tool result could be delivered.', 'TRANSPORT'));
        const mcp = options.tools?.length ? await run.bridge.listen() : undefined;
        const grant = await this.authorized();
        const file = await this.findExecutable(this.options);
        if (file !== grant.payload.cliPath) throw failure('The TRAE CLI executable changed. Sign in again.', 'MISSING_CREDENTIAL');
        admit();
        const maxBase = maxBaseId(options.model);
        const launch = maxBase ? { variant: 'max', model: maxBase } : {};
        if (mcp) launch.mcp = mcp;
        run.connection = await this.open(file, this.options, {
          notification: (method, params) => {
            if (method !== 'session/update' || !run.session || params?.sessionId !== run.session.sessionId) return;
            const update = params.update;
            if (update?.sessionUpdate === 'agent_message_chunk' || update?.sessionUpdate === 'agent_thought_chunk') {
              if (update.content?.type !== 'text') { run.close(failure('TRAE sent unsupported non-text output.', 'UNSUPPORTED_CONTENT')); return; }
              queue.push({ type: update.sessionUpdate === 'agent_message_chunk' ? 'text' : 'reasoning', text: update.content.text });
            }
            // ACP tool_call.kind describes an action, not its executor. Do not
            // convert activity notifications into DSH calls or infer MCP identity.
            // Only actual authenticated MCP tools/call requests produce DSH calls.
          },
          approveTool: (name, sessionId) => Boolean(!run.closed && run.session && !run.bridge?.closed && sessionId === run.session.sessionId && run.bridge?.tools.some(tool => tool.name === name)),
          deniedPermission: () => queue.push({ type: 'error', error: failure('TRAE requested permission outside the permitted DSH tool bridge. Only registered DSH tools in the active session are allowed.', 'UNSUPPORTED_OPTION') }),
          closed: error => run.close(error),
        }, signal, launch);
        admit();
        if (mcp && !run.connection.initialize?.agentCapabilities?.mcpCapabilities?.http) {
          throw failure('This TRAE CLI does not support the HTTP MCP tool bridge. Upgrade the official CLI.', 'UNSUPPORTED_OPTION');
        }
        run.session = await run.connection.newSession(workspacePath(this.options), signal);
        admit();
        const controls = await selectModel(run.connection, run.session, maxBase ?? options.model, signal);
        admit();
        if (options.reasoningEffort !== undefined) { await selectReasoning(run.connection, run.session, controls ?? [], options.reasoningEffort, signal); admit(); }
        // A single native prompt remains pending across host tool steps. Never retry this request. Its
        // lifetime is not capped as a whole (a long agentic turn spans many steps); each active step is bounded
        // by streamTimeoutMs and each parked wait by parkedTimeoutMs, and either one closes the run.
        run.prompt = run.connection.peer.request('session/prompt', { sessionId: run.session.sessionId, prompt: [{ type: 'text', text: prompt }] }, { timeoutMs: PROMPT_LIFETIME_MS });
        run.prompt.then(result => queue.push({ type: 'finish', result }), error => queue.push({ type: 'error', error }));
        return run;
      } catch (error) { run.connection?.close(error); run.close(error); throw error; }
    }
    async #summarizeOversized(request, signal, epoch, originalChars) {
      const head = leadingSystem(request.messages);
      const system = request.messages.slice(0, head);
      const history = request.messages.slice(head, -1);
      const instruction = request.messages.at(-1);
      const partialInstruction = summaryText('Summarize this portion of the conversation. Preserve decisions, errors, file paths, tool outcomes and pending work for the final checkpoint.');
      const intermediate = { ...request, sessionId: undefined, maxTokens: Math.min(request.maxTokens ?? 8192, 8192), signal };
      const split = async (messages, chars) => {
        const boundary = balancedMidpoint(messages);
        if (!boundary) throw inputTooLarge(chars);
        const first = await summarize(messages.slice(0, boundary));
        const second = await summarize(messages.slice(boundary));
        return [summaryText(first), summaryText(second)];
      };
      const summarize = async messages => {
        signal.throwIfAborted();
        let part = { ...intermediate, messages: [...system, ...messages, partialInstruction] };
        const chars = codePoints(transcript(part));
        if (chars > TRAE_MAX_INPUT_CHARS) {
          const summaries = await split(messages, chars);
          part = { ...intermediate, messages: [...system, ...summaries, partialInstruction] };
          const combinedChars = codePoints(transcript(part));
          if (combinedChars > TRAE_MAX_INPUT_CHARS) throw inputTooLarge(combinedChars);
        }
        if (this.epoch !== epoch) throw failure('TRAE authorization changed during compaction.', 'REGISTRATION_DISPOSED');
        let text = '';
        for await (const chunk of this.stream(part)) {
          if (chunk.type === 'text-delta') text += chunk.text;
          if (chunk.type === 'finish' && chunk.reason.kind !== 'stop') {
            const { failure: detail } = chunk.reason;
            throw failure(detail?.message ?? 'TRAE partial summary was incomplete.', detail?.code ?? 'UNSUPPORTED_OPTION');
          }
        }
        if (!text.trim()) throw failure('TRAE produced an empty partial summary.', 'EMPTY_RESPONSE');
        return text;
      };
      if (instruction?.role !== 'user') throw inputTooLarge(originalChars);
      const summaries = await split(history, originalChars);
      return transcript({ ...request, messages: [...system, ...summaries, instruction] });
    }

    async *stream(options) {
      const identity = options.sessionId ?? `oneshot_${randomUUID()}`;
      const key = auxiliaryPurpose(options.purpose) ? `${options.purpose}:${identity}` : identity;
      let run; let parked = false; let signal; let abort; let acquired = false;
      try {
        if (this.disposed) throw failure('TRAE adapter has been disposed.', 'REGISTRATION_DISPOSED');
        if (options.provider === PROVIDER && options.maxTokens !== undefined && auxiliaryPurpose(options.purpose) && this.boundedAuxiliaryStream) {
          const auxiliarySignal = AbortSignal.any([this.auxiliaryLifetime.signal, ...(options.signal ? [options.signal] : [])]);
          auxiliarySignal.throwIfAborted();
          yield* this.boundedAuxiliaryStream({ ...options, signal: auxiliarySignal }); return;
        }
        if (this.busy.has(key)) throw failure('A TRAE request is already active for this DSH session.', 'INVALID_REQUEST');
        this.busy.add(key); acquired = true;
        if (options.provider !== PROVIDER) throw failure('Unknown TRAE provider route.', 'MODEL_UNSUPPORTED');
        const compaction = nativeCompaction(options);
        if (compaction && options.maxTokens !== undefined && (!Number.isSafeInteger(options.maxTokens) || options.maxTokens <= 0)) throw failure('DSH compaction requested an invalid output-token cap.', 'UNSUPPORTED_OPTION');
        for (const control of ['temperature', 'maxTokens', 'stop']) if (options[control] !== undefined && !(control === 'maxTokens' && compaction)) {
          const message = control === 'maxTokens' && auxiliaryPurpose(options.purpose)
            ? 'TRAE has no verified native output-token cap for titles. Configure auxiliaryProvider/auxiliaryModel, or select a DSH title provider that supports maxTokens.'
            : `TRAE ACP bridge does not support DSH ${control} controls.`;
          throw failure(message, 'UNSUPPORTED_OPTION');
        }
        // A summary must never call tools: the native compaction run gets no DSH tool bridge at all.
        const request = compaction ? { ...options, tools: undefined } : options;
        if (request.tools?.length && !options.sessionId) throw failure('DSH session identity is required for tool-enabled TRAE calls.', 'INVALID_REQUEST');
        const epoch = this.epoch;
        await this.authorized(); await this.ensureHome(this.options);
        if (this.disposed || epoch !== this.epoch) throw failure('TRAE authorization changed before request admission.', 'REGISTRATION_DISPOSED');
        signal = AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(this.options.streamTimeoutMs)]);
        signal.throwIfAborted();
        run = this.runs.get(key);
        if (run) { clearTimeout(run.idleTimer); run.parked = false; this.lostRuns.delete(key); this.validateResume(run, options); }
        else {
          const assistantIndex = options.messages.findLastIndex(message => message.role === 'assistant');
          const lastAssistant = options.messages[assistantIndex];
          const explicitNewTask = options.messages.slice(assistantIndex + 1).some(message => message.role === 'user' && !runtimeMessage(message));
          if (!compaction && !explicitNewTask && lastAssistant?.source?.provider === PROVIDER && lastAssistant.content.some(block => block.type === 'tool-call')) {
            const cause = this.lostRuns.get(key); this.lostRuns.delete(key);
            throw failure(`The native TRAE tool run is no longer live${cause ? ` (${cause.replace(/\.$/u, '')})` : ''}. Start an explicit new user task; tool continuation was not automatically replayed.`, 'INVALID_REPLAY_STATE');
          }
          if (options.reasoningEffort !== undefined) {
            // Exact-route check against the CLI's own offered list before any generation session starts.
            const info = await this.resolveModel(PROVIDER, options.model, signal);
            if (!info.reasoning?.efforts.some(effort => effort.id === options.reasoningEffort)) {
              throw failure(`TRAE model "${options.model}" does not offer reasoning effort "${String(options.reasoningEffort).slice(0, 64)}".`, 'UNSUPPORTED_OPTION');
            }
          }
          if (this.runs.size >= this.options.maxParkedRuns) throw failure('Too many parked TRAE sessions. Finish or cancel an existing session first.', 'INVALID_REQUEST');
          this.lostRuns.delete(key);
          let prompt = transcript(request);
          let chars = codePoints(prompt);
          if (compaction && chars > TRAE_MAX_INPUT_CHARS) {
            prompt = await this.#summarizeOversized(request, signal, epoch, chars);
            chars = codePoints(prompt);
            if (this.epoch !== epoch) throw failure('TRAE authorization changed during compaction.', 'REGISTRATION_DISPOSED');
          }
          if (chars > TRAE_MAX_INPUT_CHARS) throw inputTooLarge(chars);
          run = await this.startRun(request, key, signal, prompt);
        }
        abort = () => run.close(failure('TRAE request cancelled.', 'ABORTED'));
        signal.addEventListener('abort', abort, { once: true });
        const resumed = run.replayState !== undefined;
        let index = 0; let block; let outputBytes = 0; const blocks = [];
        const endBlock = () => {
          if (!block) return undefined;
          const chunk = { type: 'block-end', index: index++, block };
          blocks.push(structuredClone(block)); block = undefined; return chunk;
        };
        while (true) {
          const event = await run.queue.next(signal);
          if (event.type === 'text' || event.type === 'reasoning') {
            if (typeof event.text !== 'string') throw failure('TRAE returned an invalid text chunk.', 'INVALID_RESPONSE');
            outputBytes += Buffer.byteLength(event.text);
            if (outputBytes > this.options.maxFrameBytes) throw failure('TRAE response exceeded the configured output buffer limit.', 'INVALID_RESPONSE');
            if (block?.type !== event.type) {
              const end = endBlock(); if (end) yield end;
              block = { type: event.type, text: '' };
              yield { type: 'block-start', index, blockType: event.type };
            }
            block.text += event.text;
            yield { type: event.type === 'text' ? 'text-delta' : 'reasoning-delta', index, text: event.text };
          } else if (event.type === 'tool') {
            const end = endBlock(); if (end) yield end;
            const tool = { type: 'tool-call', id: event.id, name: event.name, arguments: event.arguments };
            run.bridge.markEmitted(event.id);
            blocks.push(structuredClone(tool)); run.lastBlocks = structuredClone(blocks);
            yield { type: 'block-start', index, blockType: 'tool-call' };
            yield { type: 'tool-call-delta', index, id: tool.id, name: tool.name, argumentsDelta: tool.arguments };
            yield { type: 'block-end', index: index++, block: tool };
            if (run.closed) throw run.closeError;
            signal.throwIfAborted();
            run.idleTimer = setTimeout(() => run.close(failure('TRAE timed out waiting for a DSH tool result.', 'TIMEOUT')), this.options.parkedTimeoutMs);
            run.idleTimer.unref?.();
            parked = true; run.parked = true;
            run.replayState = { response: { bridge: 'dsh-trae-acp', version: 1, runNonce: run.nonce, awaitingTools: true } };
            yield { type: 'finish', reason: { kind: 'tool-calls' }, replayState: structuredClone(run.replayState) }; return;
          } else if (event.type === 'error') { throw event.error; }
          else if (event.type === 'finish') {
            const end = endBlock(); if (end) yield end;
            const reason = event.result?.stopReason;
            if (!['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'].includes(reason)) throw failure('TRAE returned an unknown stop reason.', 'INVALID_RESPONSE');
            if (reason === 'refusal') throw failure('TRAE refused this request.', 'CONTENT_REFUSED');
            if (reason === 'max_turn_requests') throw failure('TRAE reached its native turn request limit.', 'QUOTA');
            if (reason === 'cancelled') throw failure('TRAE cancelled the request.', 'ABORTED');
            if (!blocks.length) throw failure('TRAE completed without visible output.', 'EMPTY_RESPONSE');
            if (compaction && options.maxTokens !== undefined) {
              const used = event.result?.usage?.outputTokens;
              if (!Number.isSafeInteger(used) || used < 0) throw failure('TRAE did not report output tokens, so the compaction output cap could not be verified; the summary was discarded.', 'UNSUPPORTED_OPTION');
              if (used > options.maxTokens) throw failure(`TRAE compaction produced ${used} output tokens, over the requested cap of ${options.maxTokens}; the summary was discarded, not truncated.`, 'UNSUPPORTED_OPTION');
            }
            // A resumed ACP prompt can report totals spanning several DSH steps, so it
            // cannot serve as the latest step's context-meter sample.
            const { inputTokens, outputTokens } = event.result.usage ?? {};
            if (!resumed && [inputTokens, outputTokens].every(count => Number.isSafeInteger(count) && count >= 0)) {
              yield { type: 'usage', usage: { inputTokens, outputTokens } };
            }
            yield { type: 'finish', reason: { kind: reason === 'max_tokens' ? 'max-tokens' : 'stop' } }; return;
          }
        }
      } catch (error) {
        const reported = signal?.aborted && !options.signal?.aborted
          ? failure('TRAE active stream timed out.', 'TIMEOUT') : error;
        if (run?.replayState && this.runs.get(key) === run) this.rememberLost(key, reported);
        run?.close(reported);
        yield safeFinish(reported, options.signal);
      } finally {
        if (abort) signal.removeEventListener('abort', abort);
        if (!parked) run?.close();
        if (acquired) this.busy.delete(key);
      }
    }
  };
}
