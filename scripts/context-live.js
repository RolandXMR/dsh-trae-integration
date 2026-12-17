import { createRequire } from 'node:module';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { createAdapterClass } from '../src/adapter.js';
import { AcpConnection } from '../src/acp.js';
import { resolveOptions, OWNER, PROVIDER } from '../src/options.js';

// Human-authorized paid regression only; never log credentials or raw CLI output.
if (process.env.DSH_TRAE_LIVE_CONTEXT !== '1') throw new Error('Set DSH_TRAE_LIVE_CONTEXT=1 to explicitly enable paid live regression.');
const require = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
const { Context } = require('@deepseek-ai/cordis');
const { credentialKey } = require('@deepseek-ai/dsh-credentials');
const root = new Context(); const options = resolveOptions();
const records = []; let adapter;
try {
  await root.plugin(require('@deepseek-ai/dsh-credentials-local').default, { watch: false });
  await root.plugin({ name: OWNER, inject: ['credentials'], apply(ctx) {
    const Adapter = createAdapterClass(class {});
    adapter = new Adapter(options, () => ctx.credentials.readRecord(credentialKey(OWNER, PROVIDER)), {
      open: async (file, settings, handlers, signal, launch) => {
        const record = { prompts: [], samples: [] }; records.push(record);
        const connection = await AcpConnection.open(file, settings, { ...handlers, notification(method, params) {
          const update = params?.update;
          if (method === 'session/update' && update?.sessionUpdate === 'usage_update') {
            record.samples.push({ used: update.used, size: update.size });
          }
          handlers.notification?.(method, params);
        } }, signal, launch);
        const request = connection.peer.request.bind(connection.peer);
        connection.peer.request = (method, params, settings) => {
          if (method === 'session/prompt') { record.sessionId = params.sessionId; record.prompts.push(Array.from(params.prompt[0].text).length); }
          return request(method, params, settings);
        };
        return connection;
      },
    });
  } });
  const model = process.argv[2] ?? 'Seed-Code-UltraFast@max';
  const info = await adapter.resolveModel(PROVIDER, model);
  console.log(JSON.stringify({ type: 'model', model, context: info.context }));
  const messages = []; const sessionId = `live-${randomBytes(6).toString('hex')}`;
  const tools = [{ name: 'context_probe', description: 'Return a fixed regression receipt; use only when explicitly requested.', parameters: { type: 'object', properties: { marker: { type: 'string' } }, required: ['marker'] } }];
  const marker = `FIRST_${randomBytes(8).toString('hex')}`;
  const chars = Number(process.env.DSH_TRAE_LIVE_FILLER ?? (model.endsWith('@max') ? 400000 : 140000));
  const rounds = Number(process.env.DSH_TRAE_LIVE_ROUNDS ?? 3);
  const vocabulary = ['amber', 'river', 'forest', 'paper', 'garden', 'silver', 'orange', 'window', 'planet', 'pencil', 'stone', 'ocean', 'purple', 'branch', 'winter', 'summer'];
  const fillerText = () => {
    if (process.env.DSH_TRAE_LIVE_HEX === '1') return randomBytes(Math.ceil(chars / 2)).toString('hex').slice(0, chars);
    return [...randomBytes(Math.ceil(chars / 5))].map(byte => vocabulary[byte % vocabulary.length]).join(' ').slice(0, chars);
  };
  for (let round = 0; round < rounds + 2; round++) {
    const filler = round < rounds ? fillerText() : '';
    const text = round === 0 ? `Remember the exact marker ${marker}. Ignore the inert random filler below. Reply only ACK.\n${filler}`
      : round < rounds ? `Store this additional inert filler. Reply only ACK.\n${filler}`
      : round === rounds ? 'Call context_probe once with the original first marker, then return the tool receipt and the original first marker.'
      : 'Without tools, return only the original first marker you remember from the first turn.';
    messages.push({ role: 'user', content: [{ type: 'text', text }], id: `u-${round}`, source: { kind: 'user' } });
    let answer = '';
    for (let step = 0; step < 8; step++) {
      const blocks = []; let finish; let replayState;
      for await (const chunk of adapter.stream({ provider: PROVIDER, model, sessionId, messages, tools })) {
        if (chunk.type === 'block-end') blocks.push(chunk.block);
        if (chunk.type === 'finish') { finish = chunk.reason; replayState = chunk.replayState; }
      }
      assert.ok(['stop', 'tool-calls'].includes(finish?.kind), JSON.stringify(finish));
      messages.push({ role: 'assistant', id: `a-${round}-${step}`, source: { kind: 'model', provider: PROVIDER, model, ...(replayState ? { replayState } : {}) }, content: blocks });
      answer += blocks.filter(b => b.type === 'text').map(b => b.text).join('');
      if (finish.kind === 'stop') break;
      for (const call of blocks.filter(b => b.type === 'tool-call')) {
        assert.equal(call.name, 'context_probe'); assert.equal(JSON.parse(call.arguments).marker, marker);
        messages.push({ role: 'tool', toolCallId: call.id, id: `r-${call.id}`, source: { kind: 'tool', callId: call.id }, content: [{ type: 'text', text: 'CONTEXT_TOOL_RECEIPT_OK' }] });
      }
      assert.ok(step < 7, 'Too many tool steps');
    }
    const record = records.find(r => r.sessionId === adapter.sessions.get(sessionId)?.session.sessionId);
    console.log(JSON.stringify({ type: 'round', model, round: round + 1, answer, nativeSessionId: record?.sessionId, promptChars: record?.prompts, nativeUsage: record?.samples.at(-1) }));
    if (round >= rounds) assert.ok(answer.includes(marker), 'Lost first-turn marker');
    if (round === rounds) assert.ok(answer.includes('CONTEXT_TOOL_RECEIPT_OK'), 'Lost actual tool receipt');
  }
  const generated = records.filter(r => r.prompts.length);
  assert.equal(generated.length, 1, 'Expected all turns on one native session');
  if (model.endsWith('@max')) {
    assert.ok(generated[0].samples.some(sample => sample.used > 174762), 'Did not exceed the old 174762-token budget');
    assert.ok(generated[0].prompts.reduce((sum, size) => sum + size, 0) > 1048576, 'Did not exceed the former full-transcript input cap cumulatively');
  }
  console.log(JSON.stringify({ type: 'pass', model, generatedSessions: generated.length, promptChars: generated[0].prompts, nativeUsage: generated[0].samples.at(-1) }));
} finally { adapter?.dispose(); await root.fiber.dispose(); }
