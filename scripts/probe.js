import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveOptions } from '../src/options.js';
import { AcpConnection } from '../src/acp.js';
import { executablePath, prepareHome } from '../src/process.js';

// Isolated initialization only: no real credentials, login, account probing or generation.
const home = await realpath(await mkdtemp(join(tmpdir(), 'dsh-trae-probe-')));
const options = resolveOptions({ cliPath: process.env.TRAECLI_TEST_PATH ?? 'traecli', cliHome: home });
await prepareHome(options);
const file = await executablePath(options);
const connection = await AcpConnection.open(file, options, {}, AbortSignal.timeout(15_000));
try {
  console.log(JSON.stringify({ protocolVersion: connection.initialize.protocolVersion, agentInfo: connection.initialize.agentInfo, mcpCapabilities: connection.initialize.agentCapabilities?.mcpCapabilities, authMethods: connection.initialize.authMethods?.map(item => ({ id: item.id, name: item.name })) }, null, 2));
  console.log('Official CLI ACP initialization with provider safety flags: PASS (no login or generation)');
} finally { connection.close(); await rm(home, { recursive: true, force: true }); }
