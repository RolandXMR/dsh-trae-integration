import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { JsonRpcPeer } from '../src/rpc.js';
import { AcpConnection } from '../src/acp.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const options = { maxFrameBytes: 8192, requestTimeoutMs: 1000 };
const safe = error => {
  assert.doesNotMatch(error.message + JSON.stringify(error), /SECRET/u);
  assert.equal(error.cause, undefined);
  assert.equal(error.data, undefined);
};

function child(t) {
  // No pid/kill: these regressions never start or signal a real CLI process.
  const result = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null,
  });
  result.stdin.resume();
  t.after(() => { result.stdin.destroy(); result.stdout.destroy(); result.stderr.destroy(); });
  return result;
}

function peer(t, onClose) {
  const input = new PassThrough(); const output = new PassThrough();
  output.resume();
  const result = new JsonRpcPeer({ input, output, onClose, timeoutMs: 1000 });
  t.after(() => result.close());
  return { peer: result, input, output };
}

const streamCases = [
  { name: 'stdout EOF', origin: 'stdout-end', peerOrigin: 'input-end', code: 'STREAM_CLOSED',
    end: child => child.stdout.end() },
  { name: 'stdout close', origin: 'stdout-close', peerOrigin: 'input-close', code: 'STREAM_CLOSED',
    end: child => child.stdout.destroy() },
  { name: 'stdout error', origin: 'transport-error', peerOrigin: 'input-error', code: 'TRANSPORT',
    end: child => child.stdout.destroy(new Error('SECRET stdout')) },
  { name: 'stdin finish', origin: 'stdin-finish', peerOrigin: 'output-finish', code: 'STREAM_CLOSED',
    end: child => child.stdin.end() },
  { name: 'stdin close', origin: 'stdin-close', peerOrigin: 'output-close', code: 'STREAM_CLOSED',
    end: child => child.stdin.destroy() },
  { name: 'stdin error', origin: 'transport-error', peerOrigin: 'output-error', code: 'TRANSPORT',
    end: child => child.stdin.destroy(new Error('SECRET stdin')) },
];

for (const mode of ['active', 'idle/parked']) {
  for (const scenario of streamCases) {
    test(`ACP ${mode} ${scenario.name} closes owner once without a child event`, async t => {
      const process = child(t); const notices = [];
      const connection = new AcpConnection(process, options, { closed: error => notices.push(error) });
      t.after(() => connection.close());
      const pending = mode === 'active' ? connection.peer.request('session/prompt', {}).catch(error => error) : undefined;
      process.stderr.write('SECRET credential-bearing stderr');
      scenario.end(process);
      await tick();
      assert.equal(connection.closed, true);
      assert.equal(connection.peer.closed, true);
      assert.equal(connection.peer.pending.size, 0);
      assert.equal(notices.length, 1);
      assert.equal(notices[0], connection.closeReason);
      assert.equal(notices[0].code, scenario.code);
      assert.equal(notices[0].origin, scenario.origin);
      assert.equal(connection.peer.closeReason.code, 'TRANSPORT');
      assert.equal(connection.peer.closeReason.origin, scenario.peerOrigin);
      safe(notices[0]);
      if (pending) {
        const error = await pending;
        assert.equal(error.code, 'TRANSPORT'); // Standalone peer EOF contract stays unchanged.
        safe(error);
      }
      connection.close(new Error('SECRET late close'));
      process.emit('close', 17, null);
      assert.equal(notices.length, 1);
      assert.equal(notices[0].origin, scenario.origin);
      assert.equal(notices[0].exitCode, 17);
    });
  }
}

test('standalone peer preserves default EOF TRANSPORT and synchronously reports idle protocol failure', async t => {
  const eofNotices = []; const eof = peer(t, error => eofNotices.push(error));
  const pending = eof.peer.request('wait', {}).catch(error => error);
  eof.input.end();
  assert.equal((await pending).code, 'TRANSPORT');
  assert.equal(eofNotices[0].origin, 'input-end');
  const notices = []; const wire = peer(t, error => notices.push(error));
  wire.input.write('SECRET malformed\n');
  assert.equal(notices.length, 1);
  assert.equal(wire.peer.closed, true);
  assert.equal(notices[0].code, 'INVALID_RESPONSE');
  assert.equal(notices[0].origin, 'protocol-error');
  safe(notices[0]);
});

test('ACP protocol failures propagate INVALID_RESPONSE with no raw frame, active or idle', async t => {
  for (const active of [true, false]) {
    for (const frame of ['SECRET malformed\n', '[]\n', Buffer.from([0xff, 10]), '{"jsonrpc":"1.0","method":"SECRET"}\n']) {
      const process = child(t); const notices = [];
      const connection = new AcpConnection(process, options, { closed: error => notices.push(error) });
      const pending = active ? connection.peer.request('wait', {}).catch(error => error) : undefined;
      process.stdout.write(frame);
      assert.equal(connection.closed, true);
      assert.equal(notices.length, 1);
      assert.equal(notices[0].code, 'INVALID_RESPONSE');
      assert.equal(notices[0].origin, 'protocol-error');
      safe(notices[0]);
      if (pending) assert.equal((await pending).code, 'INVALID_RESPONSE');
    }
  }
});

test('constructor observes already-ended or destroyed streams before returning, once', async t => {
  for (const mode of ['stdout-ended', 'stdout-destroyed', 'stdin-ended']) {
    const process = child(t);
    if (mode === 'stdout-ended') { process.stdout.resume(); process.stdout.end(); }
    else if (mode === 'stdout-destroyed') process.stdout.destroy();
    else process.stdin.end();
    await tick();
    const notices = [];
    const connection = new AcpConnection(process, options, { closed: error => notices.push(error) });
    assert.equal(connection.closed, true);
    assert.equal(connection.peer.closed, true);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].code, 'STREAM_CLOSED');
    assert.equal(notices[0].origin, mode === 'stdout-ended' ? 'stdout-end' : mode === 'stdout-destroyed' ? 'stdout-close' : 'stdin-finish');
    safe(notices[0]);
    connection.close(); process.emit('close', 0, null);
    await tick();
    assert.equal(notices.length, 1);
  }
});

test('standalone peer onClose fires during already-ended construction and validates the handler', async t => {
  const input = new PassThrough(); input.resume(); input.end();
  const output = new PassThrough(); await tick();
  const notices = []; let assigned;
  assigned = new JsonRpcPeer({ input, output, onClose: error => notices.push({ error, assigned }) });
  t.after(() => assigned.close());
  assert.equal(notices.length, 1);
  assert.equal(notices[0].assigned, undefined);
  assert.equal(notices[0].error.code, 'TRANSPORT');
  assert.equal(assigned.closeReason.origin, 'input-end');
  assert.throws(() => new JsonRpcPeer({ input, output, onClose: true }), /onClose must be a function/u);
});

test('reentrant peer and owner close retain the first reason and notify once', async t => {
  const notices = []; let connection; const process = child(t);
  connection = new AcpConnection(process, options, { closed: error => {
    notices.push(error);
    connection.close(Object.assign(new Error('SECRET reentrant close'), { code: 'AUTH_CHANGED' }));
    connection.peer.close();
    process.emit('close', 23, null);
  } });
  process.stdout.write('SECRET malformed\n');
  await tick();
  assert.equal(notices.length, 1);
  assert.equal(connection.closeReason.code, 'INVALID_RESPONSE');
  assert.equal(connection.closeReason.exitCode, 23);
  assert.equal(connection.peer.closeReason.code, 'INVALID_RESPONSE');
  const peerNotices = []; let wire;
  wire = peer(t, error => { peerNotices.push(error); wire.peer.close(); });
  wire.peer.close(Object.assign(new Error('SECRET'), { code: 'TIMEOUT' }));
  wire.peer.close();
  assert.equal(peerNotices.length, 1);
  assert.equal(peerNotices[0].code, 'TIMEOUT');
  safe(peerNotices[0]);
});

test('close callback throws and async rejects are isolated after cleanup', async t => {
  for (const fail of [() => { throw new Error('SECRET callback'); }, async () => { throw new Error('SECRET callback'); }]) {
    const wire = peer(t, fail);
    const pending = wire.peer.request('wait', {}).catch(error => error);
    assert.doesNotThrow(() => wire.peer.close());
    assert.equal((await pending).code, 'TRANSPORT');
    assert.equal(wire.peer.pending.size, 0);
    assert.equal(wire.input.listenerCount('data'), 0);
    const connection = new AcpConnection(child(t), options, { closed: fail });
    assert.doesNotThrow(() => connection.close());
    assert.equal(connection.closed, true);
    assert.equal(connection.peer.closed, true);
    await tick();
  }
});

test('explicit authorization/dispose close preserves safe machine codes, not later EOF or child cause', async t => {
  for (const [code, origin] of [['AUTH_CHANGED', 'credential-update'], ['REGISTRATION_DISPOSED', 'adapter-dispose']]) {
    const notices = []; const process = child(t);
    const connection = new AcpConnection(process, options, { closed: error => notices.push(error) });
    const pending = connection.peer.request('wait', {}).catch(error => error);
    connection.close(Object.assign(new Error('SECRET local reason'), { code, origin, data: { token: 'SECRET' } }));
    process.emit('close', null, 'SIGTERM');
    await tick();
    assert.equal(notices.length, 1);
    assert.equal(notices[0].code, code);
    assert.equal(notices[0].origin, origin);
    assert.equal(notices[0].signalCode, 'SIGTERM');
    assert.equal(connection.peer.closeReason.code, code);
    const error = await pending;
    assert.equal(error.code, code); safe(error); safe(notices[0]);
  }
  const connection = new AcpConnection(child(t), options); connection.close();
  assert.equal(connection.closeReason.origin, 'local-close');
});

test('child close keeps bounded exit code/signal metadata and handles already-exited children', t => {
  for (const [code, signal] of [[0, null], [17, null], [null, 'SIGTERM']]) {
    const notices = []; const process = child(t);
    const connection = new AcpConnection(process, options, { closed: error => notices.push(error) });
    process.emit('close', code, signal);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].code, 'STREAM_CLOSED');
    assert.equal(notices[0].origin, 'child-exit');
    assert.equal(notices[0].exitCode, code);
    assert.equal(notices[0].signalCode, signal);
    safe(notices[0]);
    const exited = child(t); exited.exitCode = code; exited.signalCode = signal;
    const already = new AcpConnection(exited, options);
    assert.equal(already.closed, true);
    assert.equal(already.closeReason.exitCode, code);
    assert.equal(already.closeReason.signalCode, signal);
  }
});

test('child error ignores stderr and untrusted error metadata; invalid exit metadata is omitted', t => {
  const notices = []; const process = child(t);
  const connection = new AcpConnection(process, options, { closed: error => notices.push(error) });
  process.stderr.write('SECRET password');
  process.emit('error', Object.assign(new Error('SECRET spawn'), { code: 'SECRET', token: 'SECRET' }));
  process.emit('close', 'SECRET', 'SECRET');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].code, 'TRANSPORT');
  assert.equal(notices[0].origin, 'child-error');
  assert.equal(notices[0].exitCode, null);
  assert.equal(notices[0].signalCode, null);
  safe(notices[0]);
  const unknown = new AcpConnection(child(t), options);
  unknown.close(Object.assign(new Error('SECRET'), { code: 'SECRET', origin: 'SECRET', rpcReason: 'SECRET raw reason' }));
  assert.equal(unknown.closeReason.code, 'TRANSPORT');
  assert.equal(unknown.closeReason.origin, 'local-close');
  safe(unknown.closeReason);
});

test('safe RPC machine reason survives local close without provider payload or message', async t => {
  const notices = []; const wire = peer(t, error => notices.push(error));
  const pending = wire.peer.request('wait', {}).catch(error => error);
  wire.peer.close(Object.assign(new Error('SECRET provider message'), {
    code: 'INVALID_RESPONSE', rpcCode: -32602, rpcReason: 'input_too_large', contextOverflow: true,
    data: { input_error_code: 'input_too_large', token: 'SECRET' },
  }));
  const error = await pending;
  for (const reason of [error, notices[0]]) {
    assert.equal(reason.rpcCode, -32602);
    assert.equal(reason.rpcReason, 'input_too_large');
    assert.equal(reason.contextOverflow, true);
    safe(reason);
  }
});

test('synchronous writes and simultaneous stream errors close owner once and release error sinks', async t => {
  const process = child(t); const notices = [];
  const connection = new AcpConnection(process, options, { closed: error => notices.push(error) });
  process.stdin.write = () => { throw new Error('SECRET write failure'); };
  const error = await connection.peer.request('wait', {}).catch(error => error);
  assert.equal(error.code, 'TRANSPORT');
  assert.equal(connection.closed, true);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].origin, 'transport-error');
  safe(notices[0]);
  const simultaneous = child(t); const hits = [];
  const other = new AcpConnection(simultaneous, options, { closed: error => hits.push(error) });
  const pending = other.peer.request('wait', {}).catch(error => error);
  simultaneous.stdout.destroy(new Error('SECRET stdout'));
  simultaneous.stdin.destroy(new Error('SECRET stdin'));
  assert.equal((await pending).code, 'TRANSPORT');
  await tick();
  assert.equal(hits.length, 1);
  assert.equal(simultaneous.stdout.listenerCount('error'), 0);
  assert.equal(simultaneous.stdin.listenerCount('error'), 0);
  safe(hits[0]);
});

test('native Node pipe EOF closes ACP in the end event and retains eventual child exit facts', { timeout: 5000 }, async t => {
  // This static Node fixture is not TRAE and owns its process group; it never reads host/account data.
  const processChild = spawn(process.execPath, ['-e', 'process.stdout.end(); process.exitCode = 17;'], {
    detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  t.after(() => {
    if (processChild.exitCode === null && processChild.signalCode === null) processChild.kill('SIGKILL');
  });
  const exited = new Promise(resolve => processChild.once('close', (code, signal) => resolve({ code, signal })));
  const notices = [];
  const connection = new AcpConnection(processChild, options, { closed: error => notices.push(error) });
  t.after(() => connection.close());
  let endSnapshot;
  processChild.stdout.once('end', () => {
    endSnapshot = { closed: connection.closed, peerClosed: connection.peer.closed, notifications: notices.length };
  });
  let rejections = 0;
  const pending = connection.peer.request('session/prompt', {}).catch(error => { rejections++; return error; });
  const error = await pending;
  assert.equal(error.code, 'TRANSPORT');
  const exit = await exited;
  assert.deepEqual(endSnapshot, { closed: true, peerClosed: true, notifications: 1 });
  assert.equal(rejections, 1);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].code, 'STREAM_CLOSED');
  assert.equal(notices[0].origin, 'stdout-end');
  assert.equal(connection.closeReason.exitCode, exit.code);
  assert.equal(connection.closeReason.signalCode, exit.signal);
  safe(error); safe(connection.closeReason);
});
