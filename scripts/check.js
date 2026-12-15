import { readdir, readFile, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
for (const dir of ['src', 'test', 'scripts']) for (const file of await readdir(join(root, dir))) {
  if (!file.endsWith('.js')) continue;
  const result = spawnSync(process.execPath, ['--check', join(root, dir, file)], { stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
const clientCheck = spawnSync(process.execPath, ['--check', join(root, 'client.js')], { stdio: 'inherit' });
if (clientCheck.status !== 0) process.exit(clientCheck.status ?? 1);
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
if (manifest.type !== 'module' || manifest.dsh?.bundle?.patch !== './cordis.patch.yml') throw new Error('Invalid DSH manifest');
for (const file of ['client.js', 'cordis.patch.yml', 'README.md', 'LICENSE', 'icon.svg', 'src/index.js', 'locale/en.json', 'locale/zh.json']) {
  if (!(await stat(join(root, file))).isFile()) throw new Error(`Missing distribution file: ${file}`);
}
for (const lang of ['en', 'zh']) {
  const locale = JSON.parse(await readFile(join(root, 'locale', `${lang}.json`), 'utf8'));
  if (!locale.meta?.title || !locale.meta?.description) throw new Error(`Missing ${lang} display metadata`);
}
const svg = await readFile(join(root, 'icon.svg'), 'utf8');
if (!svg.includes('viewBox="0 0 48 35"') || /<(?:script|style|image|foreignObject|text)\b|\bon\w+=/iu.test(svg)) throw new Error('Invalid self-contained icon');
if (Buffer.byteLength(svg) > 256 * 1024) throw new Error('Icon too large');
if (!manifest.dsh.client.inject.includes('@deepseek-ai/dsh-api-remotes')) throw new Error('Native TRAE account controls require the DSH Remote facade');
for (const file of ['src/ui-remote.js', 'src/auxiliary.js', 'scripts/login.js']) if (!(await stat(join(root, file))).isFile()) throw new Error(`Missing integration file: ${file}`);
console.log('Syntax, manifest, locales and distribution resources: PASS');
