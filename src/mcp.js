import { createServer } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { failure } from './process.js';
import { VERSION } from './options.js';
import { acpImageContent, offloadedImageText, validateImageBlock } from './images.js';

function toolSnapshot(tools) {
  const snapshot = structuredClone(tools ?? []);
  if (!Array.isArray(snapshot) || snapshot.length > 512 || new Set(snapshot.map(item => item?.name)).size !== snapshot.length
    || snapshot.some(item => !item || typeof item.name !== 'string' || !item.name || typeof item.description !== 'string'
      || !item.parameters || typeof item.parameters !== 'object' || Array.isArray(item.parameters))) {
    throw failure('Invalid, excessive or duplicate DSH tool definitions.', 'INVALID_REQUEST');
  }
  return snapshot;
}

const sseMessage = message => `event: message\ndata: ${JSON.stringify(message)}\n\n`;
const continuationText = context => `[dsh-trae-continuation/v1]\n${JSON.stringify(context)}\n[/dsh-trae-continuation/v1]`;

/** An authenticated, loopback-only MCP server. It never executes a DSH tool itself. */
export class ToolBridge {
  constructor(tools, onCall, { maxFrameBytes = 8 * 1024 * 1024, heartbeatMs = 15_000 } = {}) {
    this.tools = toolSnapshot(tools);
    this.notifications = new Set();
    this.onCall = onCall;
    this.maxFrameBytes = maxFrameBytes;
    this.heartbeatMs = heartbeatMs;
    this.token = randomBytes(32).toString('base64url');
    this.pending = new Map();
    this.closed = false;
    this.server = createServer((req, res) => { this.handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500); res.end();
    }); });
    this.server.requestTimeout = 0; // MCP calls intentionally park until DSH returns the logged result.
    this.server.headersTimeout = 10_000;
    this.server.on('clientError', (_error, socket) => socket.destroy());
  }
  async listen() {
    if (this.closed) throw failure('DSH tool bridge already closed.', 'STREAM_CLOSED');
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => { this.server.removeListener('error', reject); resolve(); });
    });
    if (this.closed) {
      this.server.close(); this.server.closeAllConnections();
      throw failure('DSH tool bridge closed during startup.', 'STREAM_CLOSED');
    }
    this.port = this.server.address().port;
    return { url: `http://127.0.0.1:${this.port}/mcp`, token: this.token };
  }
  async handle(req, res) {
    const expected = Buffer.from(`Bearer ${this.token}`);
    const actual = Buffer.from(typeof req.headers.authorization === 'string' ? req.headers.authorization : '');
    if (req.headers.host !== `127.0.0.1:${this.port}` || req.headers.origin || actual.length !== expected.length || !timingSafeEqual(expected, actual)) {
      req.resume(); res.writeHead(403); res.end(); return;
    }
    if (req.url !== '/mcp') { req.resume(); res.writeHead(404); res.end(); return; }
    if (this.closed) { req.resume(); res.writeHead(503); res.end(); return; }
    if (req.method === 'DELETE') { req.resume(); res.writeHead(200); res.end(); return; }
    // MCP 2025 Streamable HTTP permits a GET SSE notification stream. The
    // bearer token identifies this run's single client; never broadcast the
    // same notification over multiple connected streams.
    if (req.method === 'GET') {
      req.resume();
      if (!req.headers.accept?.includes('text/event-stream')) { res.writeHead(405); res.end(); return; }
      if (this.notifications.size >= 8) { res.writeHead(429); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      res.flushHeaders(); this.notifications.add(res);
      res.on('close', () => this.notifications.delete(res)); return;
    }
    if (req.method !== 'POST') { req.resume(); res.writeHead(405); res.end(); return; }
    let bytes = 0; const parts = [];
    for await (const part of req) {
      bytes += part.length;
      if (bytes > this.maxFrameBytes) { res.writeHead(413); res.end(); req.destroy(); return; }
      parts.push(part);
    }
    let message;
    try { message = JSON.parse(Buffer.concat(parts).toString('utf8')); }
    catch { res.writeHead(400); res.end(); return; }
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string' || Array.isArray(message)) {
      res.writeHead(400); res.end(); return;
    }
    if (message.id === undefined) { res.writeHead(202); res.end(); return; }
    // A conforming Streamable HTTP client accepts SSE POST responses. Hold the
    // actual tools/call stream so schema-change notification and result can be
    // ordered on that same stream even if the client never opens GET.
    const streaming = message.method === 'tools/call' && req.headers.accept?.includes('text/event-stream');
    if (streaming) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' }); res.flushHeaders();
    }
    const writable = () => !res.destroyed && !res.writableEnded;
    const notify = streaming ? notification => { if (writable()) res.write(sseMessage(notification)); } : undefined;
    const send = (result, error) => {
      if (!writable()) return;
      const response = { jsonrpc: '2.0', id: message.id, ...(error ? { error } : { result }) };
      if (streaming) res.end(sseMessage(response));
      else {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(response));
      }
    };
    switch (message.method) {
      case 'initialize': {
        const versions = ['2025-03-26', '2025-06-18'];
        const requested = message.params?.protocolVersion;
        send({ protocolVersion: versions.includes(requested) ? requested : '2025-06-18', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'dsh-trae-tools', version: VERSION } });
        return;
      }
      case 'ping': send({}); return;
      case 'tools/list': send({ tools: this.tools.map(item => ({ name: item.name, description: item.description, inputSchema: item.parameters })) }); return;
      case 'tools/call': {
        if (this.closed || this.pending.size >= 128) { send(undefined, { code: -32603, message: 'DSH tool bridge unavailable' }); return; }
        const name = message.params?.name;
        const args = message.params?.arguments === undefined ? {} : message.params.arguments;
        if (!this.tools.some(item => item.name === name) || !args || typeof args !== 'object' || Array.isArray(args)) {
          send(undefined, { code: -32602, message: 'Unknown tool or invalid arguments' }); return;
        }
        const id = `trae_${randomUUID()}`;
        this.pending.set(id, { send, notify, writable, name, tool: this.tools.find(item => item.name === name), emitted: false });
        // SSE comments keep idle transports alive while DSH is running the tool.
        const heartbeat = streaming ? setInterval(() => {
          if (writable() && !res.writableNeedDrain) res.write(': keepalive\n\n');
        }, this.heartbeatMs) : undefined;
        heartbeat?.unref();
        res.on('close', () => {
          clearInterval(heartbeat);
          if (!res.writableEnded && this.pending.has(id)) this.onDisconnect?.(id);
        });
        this.onCall({ type: 'tool', id, name, arguments: JSON.stringify(args) });
        return;
      }
      default: send(undefined, { code: -32601, message: 'Unsupported MCP method' });
    }
  }
  markEmitted(id) {
    const item = this.pending.get(id);
    if (!item) throw failure('TRAE tool call disappeared before it could be recorded.', 'INVALID_RESPONSE');
    item.emitted = true;
  }
  deliver(results, { tools = this.tools, context, validateOnly = false, images, contextImages = [] } = {}) {
    if (this.closed) throw failure('DSH tool bridge already closed.', 'STREAM_CLOSED');
    const expected = [...this.pending].filter(([, item]) => item.emitted);
    if (!expected.length) throw failure('No parked DSH tool calls to resume.', 'INVALID_REPLAY_STATE');
    if (expected.some(([, item]) => !item.writable())) {
      throw failure('The TRAE MCP response stream closed before the DSH tool result could be delivered.', 'TRANSPORT');
    }
    const byId = new Map(results.map(item => [item.toolCallId, item]));
    if (results.length !== expected.length || byId.size !== results.length || expected.some(([id]) => !byId.has(id))
      || results.some(item => (item.role !== undefined && item.role !== 'tool') || (item.source !== undefined && (item.source.kind !== 'tool' || item.source.callId !== item.toolCallId)))) {
      throw failure('Logged DSH tool results do not match the parked TRAE calls.', 'INVALID_REPLAY_STATE');
    }
    // Stage every result, context byte and schema before publishing or releasing
    // anything. Historical tool output is never rewritten into synthetic data.
    const revised = toolSnapshot(tools);
    const changed = !isDeepStrictEqual(this.tools, revised);
    const replies = expected.map(([id, pending]) => {
      const result = byId.get(id);
      if (!Array.isArray(result.content ?? [])) throw failure('Invalid DSH tool result content.', 'UNSUPPORTED_CONTENT');
      const content = (result.content ?? []).map(block => {
        if (block?.type === 'text' && typeof block.text === 'string') return { type: 'text', text: block.text };
        if (block?.type === 'image') {
          validateImageBlock(block);
          if (block.offloaded === true) return { type: 'text', text: offloadedImageText(block.attachment) };
          const version = images?.get(block.attachment.attachmentId);
          if (!version) throw failure('TRAE bridge could not resolve an image tool result.', 'UNSUPPORTED_CONTENT');
          return acpImageContent(version);
        }
        throw failure('TRAE bridge accepts text and image tool results only.', 'UNSUPPORTED_CONTENT');
      });
      return { id, pending, result: { content, ...(result.isError ? { isError: true } : {}) } };
    });
    if (context !== undefined) replies[0].result.content.push({ type: 'text', text: continuationText(context) });
    if (contextImages.length) {
      if (!Array.isArray(contextImages) || contextImages.length > 128
          || contextImages.some(item => !item || item.type !== 'image' || typeof item.data !== 'string' || typeof item.mimeType !== 'string')) {
        throw failure('TRAE continuation contains invalid image content.', 'UNSUPPORTED_CONTENT');
      }
      replies[0].result.content.push(...contextImages);
    }
    if (replies.some(reply => Buffer.byteLength(JSON.stringify(reply.result)) > this.maxFrameBytes)
      || Buffer.byteLength(JSON.stringify(revised)) > this.maxFrameBytes) {
      throw failure('DSH continuation exceeded the MCP response buffer limit.', 'INVALID_REQUEST');
    }
    if (changed && [...this.pending.values()].some(item => !item.emitted && !isDeepStrictEqual(item.tool, revised.find(tool => tool.name === item.name)))) {
      throw failure('DSH tools changed while an unlogged native call still uses the old schema. Cancel this task; no result was released.', 'INVALID_REPLAY_STATE');
    }
    if (validateOnly) return; // Validate a compacted rebuild without releasing old calls.
    const notification = changed ? this.notificationChannel() : undefined;
    if (changed && !notification) throw failure('TRAE did not open an MCP notification-capable stream. Revised tool schemas cannot safely resume this native run.', 'UNSUPPORTED_OPTION');
    this.tools = revised;
    notification?.({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    for (const reply of replies) { this.pending.delete(reply.id); reply.pending.send(reply.result); }
  }
  notificationChannel() {
    for (const item of this.pending.values()) if (item.notify && item.writable()) return item.notify;
    for (const stream of this.notifications) if (!stream.destroyed && !stream.writableEnded) return message => stream.write(sseMessage(message));
    return undefined;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    for (const item of this.pending.values()) item.send(undefined, { code: -32603, message: 'DSH cancelled the tool bridge' });
    this.pending.clear();
    for (const stream of this.notifications) stream.end();
    this.notifications.clear();
    this.server.close(); this.server.closeAllConnections();
  }
}
