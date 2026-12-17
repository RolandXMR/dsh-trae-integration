import { Buffer } from 'node:buffer';
import { TextDecoder } from 'node:util';

const MESSAGES = {
  TRANSPORT: 'JSON-RPC transport is unavailable.',
  INVALID_RESPONSE: 'Invalid JSON-RPC message.',
  TIMEOUT: 'JSON-RPC request timed out.',
  ABORTED: 'JSON-RPC request was aborted.',
  STREAM_CLOSED: 'JSON-RPC stream closed.',
  AUTH_CHANGED: 'TRAE authorization changed.',
  REGISTRATION_DISPOSED: 'TRAE integration was unloaded or reloaded.',
};
const CLOSE_ORIGINS = new Set([
  'local-close', 'input-end', 'input-close', 'input-error', 'output-error',
  'output-close', 'output-finish', 'write-error', 'protocol-error',
  'credential-update', 'auth-flow-start', 'auth-flow-end', 'adapter-dispose',
]);

function failure(code = 'TRANSPORT') {
  const error = new Error(MESSAGES[code] ?? MESSAGES.TRANSPORT);
  error.code = Object.hasOwn(MESSAGES, code) ? code : 'TRANSPORT';
  return error;
}

function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive safe integer.`);
  }
  return value;
}

function validId(id) {
  return typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
}

function validParams(params) {
  return params === undefined || (params !== null && typeof params === 'object');
}

/** Bounded JSON-RPC 2.0 peer over newline-delimited UTF-8 streams.
 * The peer owns the supplied streams and destroys them when closed.
 * Handlers receive (method, params), with the request ID as a third argument.
 * onClose receives a sanitized closeReason once, synchronously after cleanup, even during construction.
 */
export class JsonRpcPeer {
  constructor({
    input,
    output,
    onRequest,
    onNotification,
    onClose,
    maxFrameBytes = 8 * 1024 * 1024,
    timeoutMs = 30_000,
    maxPendingRequests = 128,
    maxQueuedFrames = 128,
    maxOutboundBytes = 8 * 1024 * 1024,
    allowMissingJsonrpc = false,
  } = {}) {
    if (!input?.on || !output?.on || typeof output.write !== 'function') {
      throw new TypeError('input and output must be Node.js streams.');
    }
    if (onRequest !== undefined && typeof onRequest !== 'function') {
      throw new TypeError('onRequest must be a function.');
    }
    if (onNotification !== undefined && typeof onNotification !== 'function') {
      throw new TypeError('onNotification must be a function.');
    }
    if (onClose !== undefined && typeof onClose !== 'function') {
      throw new TypeError('onClose must be a function.');
    }
    this.input = input;
    this.output = output;
    this.onRequest = onRequest;
    this.onNotification = onNotification;
    this.onClose = onClose;
    this.allowMissingJsonrpc = allowMissingJsonrpc === true;
    this.maxFrameBytes = positiveInteger(maxFrameBytes, 'maxFrameBytes');
    this.timeoutMs = positiveInteger(timeoutMs, 'timeoutMs');
    this.maxPendingRequests = positiveInteger(maxPendingRequests, 'maxPendingRequests');
    this.maxQueuedFrames = positiveInteger(maxQueuedFrames, 'maxQueuedFrames');
    this.maxOutboundBytes = positiveInteger(maxOutboundBytes, 'maxOutboundBytes');
    this.closed = false;
    this.closeReason = undefined;
    this.nextId = 1;
    this.pending = new Map();
    this.incoming = new Set();
    this.frame = Buffer.alloc(0);
    this.frameBytes = 0;
    this.queue = [];
    this.queuedBytes = 0;
    this.blocked = false;
    this.decoder = new TextDecoder('utf-8', { fatal: true });
    this.listeners = [];
    this.listen(input, 'data', (chunk) => this.receive(chunk));
    this.listen(input, 'end', () => this.close(undefined, 'input-end'));
    this.listen(input, 'close', () => this.close(undefined, 'input-close'));
    this.listen(input, 'error', () => this.close(undefined, 'input-error'));
    this.listen(output, 'error', () => this.close(undefined, 'output-error'));
    this.listen(output, 'close', () => this.close(undefined, 'output-close'));
    this.listen(output, 'finish', () => this.close(undefined, 'output-finish'));
    this.listen(output, 'drain', () => {
      this.blocked = false;
      this.flush();
    });
    if (input.readableEnded) this.close(undefined, 'input-end');
    else if (input.destroyed) this.close(undefined, 'input-close');
    else if (output.writableEnded) this.close(undefined, 'output-finish');
    else if (output.destroyed) this.close(undefined, 'output-close');
  }

  listen(stream, event, handler) {
    stream.on(event, handler);
    this.listeners.push([stream, event, handler]);
  }

  request(method, params, { signal, timeoutMs = this.timeoutMs } = {}) {
    if (this.closed) return Promise.reject(failure());
    if (signal?.aborted) return Promise.reject(failure('ABORTED'));
    if (typeof method !== 'string' || !method || !validParams(params)) {
      return Promise.reject(failure('INVALID_RESPONSE'));
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
      return Promise.reject(failure('INVALID_RESPONSE'));
    }
    if (signal && (typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) {
      return Promise.reject(failure('INVALID_RESPONSE'));
    }
    if (this.pending.size >= this.maxPendingRequests || this.nextId > Number.MAX_SAFE_INTEGER) {
      return Promise.reject(failure());
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const settle = (error, result) => {
        const item = this.pending.get(id);
        if (!item) return;
        this.pending.delete(id);
        this.removeQueuedRequest(id);
        clearTimeout(item.timer);
        signal?.removeEventListener('abort', item.abort);
        if (error) reject(error);
        else resolve(result);
      };
      const abort = () => settle(failure('ABORTED'));
      const timer = setTimeout(() => settle(failure('TIMEOUT')), timeoutMs);
      this.pending.set(id, { settle, timer, abort });
      signal?.addEventListener('abort', abort, { once: true });
      // Re-check after listener registration to cover custom AbortSignal races.
      if (signal?.aborted) {
        abort();
        return;
      }
      try {
        this.send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
      } catch (error) {
        settle(error);
      }
    });
  }

  notify(method, params) {
    if (this.closed) throw failure();
    if (typeof method !== 'string' || !method || !validParams(params)) {
      throw failure('INVALID_RESPONSE');
    }
    this.send({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) });
  }

  send(message) {
    if (this.closed) throw failure();
    let bytes;
    try {
      bytes = Buffer.from(`${JSON.stringify(message)}\n`, 'utf8');
    } catch {
      throw failure('INVALID_RESPONSE');
    }
    if (bytes.length - 1 > this.maxFrameBytes) throw failure('INVALID_RESPONSE');
    const buffered = this.output.writableLength ?? 0;
    if (this.queue.length >= this.maxQueuedFrames || this.queuedBytes + buffered + bytes.length > this.maxOutboundBytes) {
      const error = failure();
      this.close(error);
      throw error;
    }
    this.queue.push({ bytes, requestId: Object.hasOwn(message, 'method') ? message.id : undefined });
    this.queuedBytes += bytes.length;
    this.flush();
    if (this.closed) throw failure();
  }

  removeQueuedRequest(id) {
    this.queue = this.queue.filter((item) => {
      if (item.requestId !== id) return true;
      this.queuedBytes -= item.bytes.length;
      return false;
    });
  }

  flush() {
    if (this.closed || this.blocked) return;
    try {
      while (!this.closed && !this.blocked && this.queue.length) {
        const { bytes } = this.queue.shift();
        this.queuedBytes -= bytes.length;
        // A false result means the frame was accepted: never write it twice.
        this.blocked = !this.output.write(bytes);
      }
    } catch {
      this.close(undefined, 'write-error');
    }
  }

  receive(chunk) {
    if (this.closed) return;
    let bytes;
    try {
      bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    } catch {
      this.close(failure('INVALID_RESPONSE'));
      return;
    }
    let start = 0;
    while (!this.closed && start < bytes.length) {
      const newline = bytes.indexOf(10, start);
      const end = newline < 0 ? bytes.length : newline;
      const part = bytes.subarray(start, end);
      if (this.frameBytes + part.length > this.maxFrameBytes) {
        this.close(failure('INVALID_RESPONSE'));
        return;
      }
      if (part.length) {
        const required = this.frameBytes + part.length;
        if (this.frame.length < required) {
          // Geometric growth bounds both storage and tiny-chunk bookkeeping.
          const capacity = Math.min(this.maxFrameBytes, Math.max(required, this.frame.length * 2, 1024));
          const grown = Buffer.allocUnsafe(capacity);
          this.frame.copy(grown, 0, 0, this.frameBytes);
          this.frame = grown;
        }
        part.copy(this.frame, this.frameBytes);
        this.frameBytes = required;
      }
      if (newline < 0) return;
      let frame = this.frame.subarray(0, this.frameBytes);
      this.frameBytes = 0;
      if (frame.at(-1) === 13) frame = frame.subarray(0, -1);
      try {
        this.dispatch(JSON.parse(this.decoder.decode(frame)));
      } catch {
        this.close(failure('INVALID_RESPONSE'));
      }
      start = newline + 1;
    }
  }

  dispatch(message) {
    if (!message || Array.isArray(message) || typeof message !== 'object'
        || (message.jsonrpc !== '2.0' && !(this.allowMissingJsonrpc && !Object.hasOwn(message, 'jsonrpc')))) {
      throw failure('INVALID_RESPONSE');
    }
    const hasId = Object.hasOwn(message, 'id');
    const hasResult = Object.hasOwn(message, 'result');
    const hasError = Object.hasOwn(message, 'error');
    if (Object.hasOwn(message, 'method')) {
      if (typeof message.method !== 'string' || !message.method || !validParams(message.params)
        || hasResult || hasError || (hasId && !validId(message.id))) {
        throw failure('INVALID_RESPONSE');
      }
      if (hasId) {
        if (this.incoming.has(message.id) || this.incoming.size >= this.maxPendingRequests) {
          throw failure('INVALID_RESPONSE');
        }
        this.handleRequest(message);
      } else if (this.onNotification) {
        // Also absorb a mistakenly async handler's rejection: no process-level leak.
        try {
          Promise.resolve(this.onNotification(message.method, message.params)).catch(() => this.close());
        } catch {
          this.close();
        }
      }
      return;
    }
    if (!hasId || !validId(message.id) || hasResult === hasError || Object.hasOwn(message, 'params')) {
      throw failure('INVALID_RESPONSE');
    }
    if (hasError && (!message.error || typeof message.error !== 'object' || Array.isArray(message.error)
      || !Number.isSafeInteger(message.error.code) || typeof message.error.message !== 'string')) {
      throw failure('INVALID_RESPONSE');
    }
    const pending = this.pending.get(message.id);
    // Valid late replies after local abort/timeout are harmless and never retried.
    if (!pending) return;
    if (hasError) {
      const error = failure('INVALID_RESPONSE');
      error.rpcCode = message.error.code;
      // Keep only the bounded machine reason and classify context overflow without forwarding provider text.
      const reason = message.error.data?.input_error_code;
      if (typeof reason === 'string' && /^[a-z_]{1,64}$/u.test(reason)) error.rpcReason = reason;
      error.contextOverflow = error.rpcReason === 'context_length_exceeded' || error.rpcReason === 'context_window_exceeded'
        || /\bcontext[\s_-](?:length|window)[\s_-](?:is[\s_-])?(?:exceeded|overflow)|\b(?:maximum|max) (?:allowed )?context (?:length|window)\b/iu.test(message.error.message);
      pending.settle(error);
    } else {
      pending.settle(null, message.result);
    }
  }

  handleRequest({ id, method, params }) {
    this.incoming.add(id);
    const respond = (message) => {
      if (this.closed) return;
      try {
        this.send(message);
      } catch {
        this.close();
      }
    };
    Promise.resolve().then(async () => {
      if (this.closed) return;
      if (!this.onRequest) {
        respond({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found.' } });
        return;
      }
      try {
        const result = await this.onRequest(method, params, id);
        // An undefined handler return represents an empty result, not a malformed response.
        respond({ jsonrpc: '2.0', id, result: result === undefined ? null : result });
      } catch {
        respond({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Request handler failed.' } });
      }
    }).catch(() => this.close()).finally(() => this.incoming.delete(id));
  }

  close(reason, origin) {
    if (this.closed) return;
    this.closed = true;
    const code = reason && Object.hasOwn(MESSAGES, reason.code) ? reason.code : 'TRANSPORT';
    const source = origin ?? reason?.origin;
    this.closeReason = failure(code);
    this.closeReason.origin = CLOSE_ORIGINS.has(source) ? source
      : code === 'INVALID_RESPONSE' ? 'protocol-error' : 'local-close';
    if (Number.isSafeInteger(reason?.rpcCode)) this.closeReason.rpcCode = reason.rpcCode;
    if (typeof reason?.rpcReason === 'string' && /^[a-z_]{1,64}$/u.test(reason.rpcReason)) this.closeReason.rpcReason = reason.rpcReason;
    if (typeof reason?.contextOverflow === 'boolean') this.closeReason.contextOverflow = reason.contextOverflow;
    for (const pending of [...this.pending.values()]) {
      pending.settle(Object.assign(failure(code), this.closeReason));
    }
    this.frame = Buffer.alloc(0);
    this.frameBytes = 0;
    this.queue = [];
    this.queuedBytes = 0;
    this.incoming.clear();
    for (const [stream, event, handler] of this.listeners) {
      // A second stream may already have an error queued when its sibling fails.
      // Keep only the harmless error sink until destruction emits close.
      if (event === 'error') {
        const cleanup = () => {
          stream.removeListener(event, handler);
          stream.removeListener('close', cleanup);
        };
        stream.once('close', cleanup);
        // Node marks .closed before queued error/close events are emitted.
        // Also release the sink if the supplied stream had already emitted close.
        if (stream.closed) setImmediate(cleanup);
      } else {
        stream.removeListener(event, handler);
      }
    }
    this.listeners = [];
    for (const stream of new Set([this.input, this.output])) {
      try { stream.destroy?.(); } catch { /* Closing must still notify the owner. */ }
    }
    // Notify after cleanup; reentrant closes and failed owner callbacks cannot reopen the peer.
    try { Promise.resolve(this.onClose?.(this.closeReason)).catch(() => {}); } catch { /* Owner failure is isolated. */ }
  }
}
