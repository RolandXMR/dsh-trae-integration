import { StringDecoder } from 'node:string_decoder';
import { executablePath, prepareHome, launchCli, stopChild, failure, workspacePath } from './process.js';
import { AcpConnection, modelRoster } from './acp.js';
import { VERSION } from './options.js';

export function loginNoticeURLs(text, options) {
  const clean = text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, '');
  const urls = clean.match(/https:\/\/[^\s<>"']+/gu) ?? [];
  const customHost = options.loginBaseURL ? new URL(options.loginBaseURL).hostname : undefined;
  return [...new Set(urls)].filter(raw => {
    try {
      const url = new URL(raw);
      const sensitive = [...url.searchParams.keys()].some(key => /^(?:code|authcode|token|access_token|refresh_token|id_token|password|secret)$/iu.test(key));
      return !sensitive && !url.hash && !url.username && !url.password && !/callback|exchange|login-success/iu.test(url.pathname) && (url.hostname === customHost || url.hostname === 'trae.cn' || url.hostname.endsWith('.trae.cn') || url.hostname === 'trae.com.cn' || url.hostname.endsWith('.trae.com.cn'));
    } catch { return false; }
  });
}

/** Let the official CLI own browser launch, callback, refresh and encrypted token storage. */
export async function browserLogin(options, session, dependencies = {}) {
  await prepareHome(options);
  const file = await (dependencies.executablePath ?? executablePath)(options);
  session.signal.throwIfAborted();
  session.notify({ message: 'Opening TRAE CN enterprise sign-in in your browser. Use the enterprise account whose models you want in DSH. No PAT or API key is used.' });
  const child = (dependencies.launchCli ?? launchCli)(file, options, ['login']);
  const decoder = new StringDecoder('utf8');
  let buffer = ''; const seen = new Set();
  const onData = part => {
    buffer = (buffer + decoder.write(part)).slice(-64 * 1024);
    // Only publish complete URL-bearing lines; never publish raw stdout/stderr.
    const end = buffer.lastIndexOf('\n');
    if (end < 0) return;
    const complete = buffer.slice(0, end); buffer = buffer.slice(end + 1);
    publish(complete);
  };
  const publish = text => {
    for (const url of loginNoticeURLs(text, options)) if (!seen.has(url)) {
      seen.add(url); session.notify({ message: 'If no browser opened, use this link to continue TRAE enterprise login.', url });
    }
  };
  child.stdout.on('data', onData); child.stderr.on('data', onData);
  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = error => {
        if (settled) return; settled = true;
        clearTimeout(timer); session.signal.removeEventListener('abort', abort);
        if (error) { stopChild(child); reject(error); } else resolve();
      };
      const abort = () => finish(failure('TRAE browser login cancelled.', 'ABORTED'));
      const timer = setTimeout(() => finish(failure('TRAE browser login timed out. Start a new sign-in attempt.', 'TIMEOUT')), options.loginTimeoutMs);
      session.signal.addEventListener('abort', abort, { once: true });
      child.once('error', () => finish(failure('Unable to start TRAE CLI browser login.', 'TRANSPORT')));
      child.once('close', (code, signal) => {
        if (!session.signal.aborted) publish((buffer + decoder.end()).slice(-64 * 1024));
        finish(code === 0 && !signal ? undefined : failure('TRAE enterprise sign-in did not complete. Check your CLI entitlement and enterprise console settings.', 'AUTH'));
      });
      if (session.signal.aborted) abort();
    });
  } finally {
    child.stdout.removeListener('data', onData); child.stderr.removeListener('data', onData);
  }
  session.signal.throwIfAborted();
  session.notify({ message: 'Sign-in completed. Checking TRAE CLI account access and assigned models (no generation request).' });
  const connection = await (dependencies.open ?? AcpConnection.open)(file, options, {}, session.signal);
  let roster;
  try {
    const nativeSession = await connection.newSession(workspacePath(options), session.signal);
    roster = modelRoster(nativeSession);
    if (!roster.models.length) throw failure('TRAE login succeeded, but no CLI models were assigned to this account. Ask your enterprise administrator to enable CLI access and models.', 'DISCOVERY_FAILED');
  } finally { connection.close(); }
  const record = { kind: 'grant', payload: { version: 1, integrationVersion: VERSION, mode: 'cn-enterprise-browser', configuredCliPath: options.cliPath, cliPath: file, cliHome: options.cliHome, loginBaseURL: options.loginBaseURL } };
  await session.commit(record);
  return roster.models;
}

/** Present but no longer authorizing: the grant left behind by sign-out and account switching. */
export const REAUTH_RECORD = Object.freeze({ kind: 'grant', payload: Object.freeze({ version: 1, mode: 'reauth-required' }) });

/** Remove the official CLI's saved login in the dedicated home only. Its output is never published. */
export async function cliLogout(file, options, dependencies = {}) {
  const child = (dependencies.launchCli ?? launchCli)(file, options, ['logout']);
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});
  try {
    await new Promise((resolve, reject) => {
      let settled = false; let timer;
      const finish = error => {
        if (settled) return; settled = true;
        clearTimeout(timer);
        error ? reject(error) : resolve();
      };
      timer = setTimeout(() => finish(failure('TRAE CLI logout timed out.', 'TIMEOUT')), Math.min(options.requestTimeoutMs, 15_000));
      child.once('error', () => finish(failure('Unable to start TRAE CLI logout.', 'TRANSPORT')));
      child.once('close', code => finish(code === 0 ? undefined : failure('TRAE CLI logout did not complete.', 'AUTH')));
    });
  } finally { stopChild(child); }
}

/** Shared UI/manual-login entry: retire the old grant before the CLI can replace its account. */
export async function reauthorizeBrowser(options, session, credentials, key, dependencies = {}) {
  session.signal.throwIfAborted();
  await credentials.modifyRecord(key, async () => REAUTH_RECORD);
  session.signal.throwIfAborted();
  return browserLogin(options, session, dependencies);
}

export function matchesGrant(record, options) {
  const payload = record?.kind === 'grant' ? record.payload : undefined;
  return payload?.version === 1 && payload.mode === 'cn-enterprise-browser' && payload.configuredCliPath === options.cliPath && payload.cliHome === options.cliHome && payload.loginBaseURL === options.loginBaseURL;
}
