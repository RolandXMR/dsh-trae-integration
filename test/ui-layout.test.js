import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

const root = resolve(import.meta.dirname, '..');
const source = readFileSync(resolve(root, 'client.js'), 'utf8');
// Pure formatting/locale tests only. This does not emulate React/DOM or verify rendering.
const helpers = vm.runInNewContext(`${source.slice(source.indexOf('    function formatTokens('), source.indexOf('    function ModelList('))}\n({ formatTokens, loadGroup, modelReasoning })`);
const dictionaries = vm.runInNewContext(`${source.slice(source.indexOf('    const dictionaries = '), source.indexOf('    const css = '))}\ndictionaries`);

test('TRAE uses the official monochrome symbol and neutral theme surfaces', () => {
  const svg = readFileSync(resolve(root, 'icon.svg'), 'utf8');
  const path = source.match(/const TRAE_LOGO_PATH = '([^']+)'/u)?.[1];
  assert.ok(path);
  assert.ok(svg.includes(`d="${path}"`));
  assert.match(svg, /viewBox="0 0 48 35"/u);
  // Exported icons are images: currentColor does not inherit the host DOM theme there.
  assert.match(svg, /fill="#737b87"/u);
  assert.doesNotMatch(svg, /<(?:script|image|foreignObject)\b|\bon\w+=/iu);
  assert.doesNotMatch(source, /--tp-(?:brand|ok|warn)|tp-tile|tp-foot|tp-sub/u);
  assert.match(source, /background:var\(--tp-surface\)/u);
  assert.match(source, /box-sizing:border-box;max-width:800px;width:100%/u);
  assert.match(source, /message\.extra \? h\('span', \{ className: 'tp-msg-extra'/u);
  assert.match(source, /prefers-reduced-motion/u);
  assert.match(source, /@container \(max-width:380px\)/u);
});

test('all visible TRAE naming and compact metadata labels are localized', () => {
  for (const lang of ['en', 'zh']) {
    assert.equal(dictionaries[lang].nav, 'TRAE');
    assert.equal(dictionaries[lang].title, 'TRAE');
    const used = [...source.matchAll(/\bt\('([^']+)'\)/gu)].map(match => match[1]);
    for (const key of used) assert.ok(dictionaries[lang][key], `Missing ${lang} label: ${key}`);
    for (const key of ['login', 'switchAccount', 'cancel', 'refresh', 'retry', 'connected', 'disconnected', 'pending', 'unavailable', 'models', 'context', 'load', 'output', 'maxContext', 'reasoning', 'defaultEffort']) {
      assert.ok(dictionaries[lang][key]);
    }
    assert.equal(dictionaries[lang].refresh, lang === 'en' ? 'Refresh' : '刷新');
    assert.ok(!('limits' in dictionaries[lang]) && !('limitsText' in dictionaries[lang]));
  }
});

test('model context formatting never invents unknown limits', () => {
  for (const value of [undefined, null, 0, -1, Infinity, NaN, '200000', 2.5]) assert.equal(helpers.formatTokens(value), '—');
  for (const [value, label] of [[999, '999'], [116000, '116K'], [200000, '200K'], [256000, '256K'], [272000, '272K'], [475000, '475K'], [800000, '800K'], [1000000, '1M']]) {
    assert.equal(helpers.formatTokens(value), label);
  }
});

test('load groups preserve exact inclusive boundaries and missing values', () => {
  for (const value of [undefined, null, -1, Infinity, -Infinity, NaN, '80']) assert.equal(helpers.loadGroup(value), undefined);
  for (const value of [0, 1, 79, 79.999]) assert.equal(helpers.loadGroup(value), 'low');
  for (const value of [80, 80.001, 99.999, 100]) assert.equal(helpers.loadGroup(value), 'medium');
  for (const value of [100.001, 101, 200, 1_000_000]) assert.equal(helpers.loadGroup(value), 'high');
  for (const lang of ['en', 'zh']) for (const group of ['low', 'medium', 'high']) assert.ok(dictionaries[lang][group]);
});

test('frames use the host settings-card tokens; load is a coloured number, status is a tone box', () => {
  assert.match(source, /--tp-border:var\(--dsw-alias-settings-card-stroke/u);
  assert.match(source, /--tp-surface:var\(--dsw-alias-settings-card-fill/u);
  assert.match(source, /border:1px solid var\(--tp-border\);border-radius:var\(--dsw-radius-xl,20px\)/u);
  assert.match(source, /\.tp-model\{[^}]*border:1px solid var\(--tp-border\)/u);
  assert.doesNotMatch(source, /tp-frame|tp-load\{|tp-load-(?:low|medium|high)/u);
  for (const [group, token] of [['low', 'good'], ['medium', 'amber'], ['high', 'bad']]) {
    assert.ok(source.includes(`.tp-load[data-load="${group}"]{color:color-mix(in srgb,var(--tp-${token})`));
  }
  assert.match(source, /--tp-good:var\(--dsw-alias-state-success-primary/u);
  assert.match(source, /--tp-bad:var\(--dsw-alias-state-error-primary/u);
  // Signed in is a green box, anything else resolved is red; transient states stay neutral.
  assert.match(source, /configured \? 'good' : 'bad'/u);
  assert.match(source, /\.tp-status\[data-tone\]\{[^}]*border-color:color-mix\(in srgb,var\(--tp-tone\) 45%/u);
  // No limits disclosure, no icon-only refresh.
  assert.doesNotMatch(source, /tp-limits|limitsText|data-kind': 'icon'|data-kind="icon"/u);
  assert.match(source, /grid-template-columns:minmax\(0,1fr\) 52px 62px 10px;gap:6px/u);
});

test('CLI reasoning display separates uninspected from no effort control', () => {
  const t = key => dictionaries.en[key];
  assert.equal(helpers.modelReasoning({}, t), 'Not inspected');
  assert.equal(helpers.modelReasoning({ reasoningInspection: 'uninspected', reasoningEfforts: ['high'] }, t), 'Not inspected');
  assert.equal(helpers.modelReasoning({ reasoningInspection: 'inspected', reasoningEfforts: [] }, t), 'No effort selector');
  assert.equal(helpers.modelReasoning({ reasoningInspection: 'inspected', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'custom'] }, t), 'Low · Medium · High · Xhigh · Max · custom');
});

test('model list renders account rows, keeps missing output unknown and avoids editable unsupported controls', () => {
  assert.match(source, /models\.map\(model => h\('details'/u);
  assert.match(source, /h\('summary', \{ className: 'tp-model-summary'/u);
  assert.match(source, /field\(t\('output'\), t\('notReported'\)\)/u);
  assert.match(source, /model\.supportsMaxMode && model\.maxContextWindow/u);
  assert.match(source, /loadValue\(model\)/u);
  assert.match(source, /const group = loadGroup\(model\.loadPercent\)/u);
  assert.match(source, /group \? `\$\{model\.loadPercent\}%` : '—'/u);
  assert.match(source, /'data-load': group, title: t\('cliLoad'\)/u);
  assert.match(source, /h\('span', \{ className: 'tp-sr' \}, `\$\{t\('load'\)\}: `\), group \?/u);
  assert.match(source, /models = configured && !pending \? \(status\.models \?\? \[\]\)/u);
  assert.doesNotMatch(source, /h\('(select|input)'|dangerouslySetInnerHTML/u);
  assert.match(source, /t\(configured && !pending \? 'refresh' : 'retry'\)\)\)/u);
  assert.match(source, /h\('span', \{ className: 'tp-sr' \}, ` \(\$\{t\(group\)\}\)`\)/u);
  assert.match(source, /rel: 'noopener noreferrer'/u);
});
