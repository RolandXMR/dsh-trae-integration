import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

export const PROVIDER = 'trae-cn-enterprise';
export const OWNER = 'trae-integration';
export const VERSION = '1.0.1';
export const DEFAULTS = Object.freeze({
  cliPath: 'traecli',
  cliHome: join(homedir(), '.local', 'share', 'dsh-trae-integration', 'cli'),
  loginBaseURL: '',
  auxiliaryProvider: '',
  auxiliaryModel: '',
  requestTimeoutMs: 30_000,
  loginTimeoutMs: 300_000,
  streamTimeoutMs: 600_000, // Per active generation step, including any time the model queues before its first token.
  parkedTimeoutMs: 660_000, // DSH job_output can wait 600 s, plus time to log and deliver the result.
  modelCacheMs: 60_000,
  maxFrameBytes: 8 * 1024 * 1024,
  maxParkedRuns: 8,
});

export function resolveOptions(input = {}) {
  const options = { ...DEFAULTS, ...input };
  if (typeof options.cliPath !== 'string' || !options.cliPath || /[\r\n\0]/u.test(options.cliPath)) {
    throw new Error('cliPath must name one executable, not a shell command');
  }
  if (options.cliPath.includes('/') && !isAbsolute(options.cliPath)) {
    throw new Error('cliPath must be absolute when it contains a path separator');
  }
  if (typeof options.cliHome !== 'string' || !isAbsolute(options.cliHome)) {
    throw new Error('cliHome must be an absolute, dedicated directory');
  }
  options.cliHome = resolve(options.cliHome);
  const home = resolve(homedir());
  if ([home, '/', join(home, '.trae')].includes(options.cliHome)) {
    throw new Error('cliHome must not be your home or existing TRAE data directory');
  }
  if (options.loginBaseURL) {
    const url = new URL(options.loginBaseURL);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      throw new Error('loginBaseURL must be an HTTPS enterprise console URL without credentials or query');
    }
    options.loginBaseURL = url.href.replace(/\/$/u, '');
  }
  for (const key of ['auxiliaryProvider', 'auxiliaryModel']) {
    if (typeof options[key] !== 'string' || /[\r\n\0]/u.test(options[key])) throw new Error(`${key} must be a provider/model identifier`);
    options[key] = options[key].trim();
  }
  if (Boolean(options.auxiliaryProvider) !== Boolean(options.auxiliaryModel)) throw new Error('auxiliaryProvider and auxiliaryModel must be configured together');
  if (options.auxiliaryProvider === PROVIDER) throw new Error('The auxiliary provider must not route back to TRAE');
  for (const key of ['requestTimeoutMs', 'loginTimeoutMs', 'streamTimeoutMs', 'parkedTimeoutMs', 'modelCacheMs', 'maxFrameBytes', 'maxParkedRuns']) {
    if (!Number.isSafeInteger(options[key]) || options[key] <= 0 || options[key] > 1_000_000_000) throw new Error(`${key} must be a positive integer`);
  }
  return Object.freeze(options);
}

export function baseArgs(options) {
  return options.loginBaseURL ? ['-c', `trae_login_base_url=${JSON.stringify(options.loginBaseURL)}`] : [];
}

/** A dedicated CLI home and an allowlisted environment exclude ambient supplier keys/PATs. */
export function cliEnvironment(options, source = process.env) {
  const env = { HOME: join(options.cliHome, 'host-home'), TRAE_HOME: options.cliHome };
  for (const key of ['PATH', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'SystemRoot', 'WINDIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy']) {
    if (typeof source[key] === 'string') env[key] = source[key];
  }
  return env;
}
