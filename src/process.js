import { spawn } from 'node:child_process';
import { mkdir, lstat, realpath, access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { baseArgs, cliEnvironment } from './options.js';

export function failure(message, code = 'TRANSPORT', extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

export const workspacePath = options => join(options.cliHome, 'host-home', 'workspace');

// Windows reports synthetic POSIX mode bits; ACL-based privacy is the user profile's, so only enforce on POSIX.
const posixModes = process.platform !== 'win32';
const shared = stat => posixModes && (stat.mode & 0o077) !== 0;

export async function prepareHome(options) {
  await mkdir(options.cliHome, { recursive: true, mode: 0o700 });
  const stat = await lstat(options.cliHome);
  if (!stat.isDirectory() || stat.isSymbolicLink() || shared(stat)) {
    throw failure('The dedicated TRAE CLI home must be a private directory (mode 0700), not a symlink.', 'INVALID_CONFIG');
  }
  if (await realpath(options.cliHome) !== options.cliHome) {
    throw failure('The dedicated TRAE CLI home must not traverse symlinked directories.', 'INVALID_CONFIG');
  }
  const hostHome = join(options.cliHome, 'host-home');
  await mkdir(hostHome, { recursive: true, mode: 0o700 });
  const hostStat = await lstat(hostHome);
  if (!hostStat.isDirectory() || hostStat.isSymbolicLink() || shared(hostStat) || await realpath(hostHome) !== hostHome) {
    throw failure('The synthetic CLI HOME must be a private directory (0700), not a symlink.', 'INVALID_CONFIG');
  }
  const workspace = workspacePath(options);
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  const workspaceStat = await lstat(workspace);
  if (!workspaceStat.isDirectory() || workspaceStat.isSymbolicLink() || shared(workspaceStat) || await realpath(workspace) !== workspace) {
    throw failure('The private bridge workspace must not be a symlink or a shared directory.', 'INVALID_CONFIG');
  }
}

export async function executablePath(options, env = process.env) {
  const candidates = options.cliPath.includes('/')
    ? [options.cliPath]
    : [...(env.PATH ?? '').split(delimiter).filter(isAbsolute).map(dir => join(dir, options.cliPath)),
      join(homedir(), '.local', 'bin', options.cliPath)];
  for (const file of candidates) {
    try {
      await access(file, constants.X_OK);
      const resolved = await realpath(resolve(file));
      if (/\.(?:cmd|bat)$/iu.test(resolved)) continue;
      return resolved;
    } catch { /* Try the next explicit executable location. */ }
  }
  throw failure('TRAE CLI 2.0 is missing. Install it using the official TRAE instructions, or set cliPath to its absolute executable path.', 'MISSING_CREDENTIAL');
}

const stoppedChildren = new WeakSet();
/** Only kill the process group created by this plugin. Never use a process-name search. */
export function stopChild(child) {
  if (!child.pid || stoppedChildren.has(child)) return;
  if (process.platform === 'win32' && (child.exitCode !== null || child.signalCode !== null)) return;
  stoppedChildren.add(child);
  const kill = signal => {
    try {
      if (process.platform !== 'win32') process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch { /* A concurrently exited process is already stopped. */ }
  };
  // Keep group escalation even when the leader exits before its descendants. An exited leader's group id
  // may be reused, so only the already-running case gets the polite signal.
  if (child.exitCode === null && child.signalCode === null) kill('SIGTERM');
  const timer = setTimeout(() => kill('SIGKILL'), 1000);
  timer.unref(); // Bounded; never keeps a disposable probe process alive.
}

export function launchCli(file, options, args, { env, spawnImpl = spawn } = {}) {
  return spawnImpl(file, [...baseArgs(options), ...args], {
    shell: false,
    detached: process.platform !== 'win32',
    cwd: workspacePath(options),
    env: { ...cliEnvironment(options), ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

export class EventQueue {
  #items = [];
  #waiter;
  #closed;
  constructor(maxBytes = 8 * 1024 * 1024) { this.maxBytes = maxBytes; this.bytes = 0; }
  push(event) {
    if (this.#closed) return;
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (this.#items.length >= 4096 || this.bytes + bytes > this.maxBytes) {
      this.close(failure('TRAE event buffer exceeded its limit.', 'INVALID_RESPONSE'));
      return;
    }
    this.#items.push({ event, bytes }); this.bytes += bytes;
    this.#waiter?.(); this.#waiter = undefined;
  }
  async next(signal) {
    signal?.throwIfAborted();
    if (!this.#items.length && !this.#closed) {
      await new Promise((resolveWait, reject) => {
        const abort = () => { this.#waiter = undefined; reject(failure('TRAE request cancelled.', 'ABORTED')); };
        this.#waiter = () => { signal?.removeEventListener('abort', abort); resolveWait(); };
        signal?.addEventListener('abort', abort, { once: true });
      });
    }
    const hit = this.#items.shift();
    if (hit) { this.bytes -= hit.bytes; return hit.event; }
    throw this.#closed ?? failure('TRAE event stream closed.', 'STREAM_CLOSED');
  }
  close(error = failure('TRAE event stream closed.', 'STREAM_CLOSED')) {
    this.#closed = error; this.#waiter?.(); this.#waiter = undefined;
  }
}
