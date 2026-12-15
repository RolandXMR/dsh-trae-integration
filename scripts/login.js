import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { join, isAbsolute } from 'node:path';
import { resolveOptions, OWNER, PROVIDER } from '../src/options.js';
import { reauthorizeBrowser } from '../src/auth.js';

// A human-invoked recovery command, not an agent tool or a browser-authority bypass.
// The official CLI owns login; native DSH services own grant persistence.
export async function loginWithDsh(options = resolveOptions(), { load, notify = notice => console.log(JSON.stringify({ type: 'notice', ...notice })), signal, authorize = reauthorizeBrowser } = {}) {
  if (!load) {
    if (!process.env.DSH_INSTALL_DIR || !isAbsolute(process.env.DSH_INSTALL_DIR)) throw new Error('Run this command from the DSH environment.');
    const require = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
    load = name => require(name);
  }
  const { Context } = load('@deepseek-ai/cordis');
  const credentialsPlugin = load('@deepseek-ai/dsh-credentials-local').default;
  const authorizationPlugin = load('@deepseek-ai/dsh-authorization').default;
  const { credentialKey } = load('@deepseek-ai/dsh-credentials');
  const root = new Context();
  const key = credentialKey(OWNER, PROVIDER);
  try {
    await root.plugin(credentialsPlugin, { watch: false });
    await root.plugin(authorizationPlugin);
    await root.plugin({ name: OWNER, inject: ['credentials', 'authorization'], apply(ctx) {
      ctx.authorization.registerFlow({ key, label: 'TRAE CN enterprise', methods: [{ id: 'browser', label: 'Browser sign-in' }],
        run: session => authorize(options, session, ctx.credentials, key).then(() => undefined) });
    } });
    return await root.authorization.begin({ key, method: 'browser', signal,
      interaction: { notify, async prompt() { throw new Error('The TRAE browser flow must not request credential input.'); } } });
  } finally { await root.fiber.dispose(); }
}

async function main() {
  if (!process.versions.electron && process.env.DSH_NODE_EXECUTABLE) {
    const child = spawn(process.env.DSH_NODE_EXECUTABLE, [import.meta.filename], { shell: false, stdio: 'inherit', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill(signal));
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', code => resolve(code ?? 1)); });
    process.exitCode = code; return;
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once('SIGINT', abort); process.once('SIGTERM', abort);
  try {
    const outcome = await loginWithDsh(resolveOptions(Object.fromEntries([['cliPath', 'DSH_TRAE_CLI_PATH'], ['cliHome', 'DSH_TRAE_CLI_HOME'], ['loginBaseURL', 'DSH_TRAE_LOGIN_BASE_URL']]
      .filter(([, name]) => process.env[name]).map(([key, name]) => [key, process.env[name]]))), { signal: controller.signal });
    console.log(JSON.stringify({ type: 'outcome', status: outcome.status }));
    if (outcome.status !== 'authorized') process.exitCode = 1;
  } finally { process.removeListener('SIGINT', abort); process.removeListener('SIGTERM', abort); }
}

if (process.argv[1] === import.meta.filename) main().catch(error => {
  console.error(JSON.stringify({ type: 'error', code: error.code ?? 'LOGIN_FAILED', message: 'TRAE browser sign-in failed; check the enterprise console and CLI access.' }));
  process.exitCode = 1;
});
