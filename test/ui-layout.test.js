import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

const root = resolve(import.meta.dirname, '..');
const source = readFileSync(resolve(root, 'client.js'), 'utf8');
// Pure formatting/locale tests only. This does not emulate React/DOM or verify rendering.
// A stub createElement lets the pure render helpers run without React.
const helpers = vm.runInNewContext(`const React = { Fragment: 'fragment' }; const h = (type, props, ...children) => ({ type, props, children });\n${source.slice(source.indexOf('    function formatTokens('), source.indexOf('    function ModelList('))}\n({ formatTokens, loadGroup, modelReasoning, formatQuota, formatRemaining, quotaBreakdown, combineUsageMetrics, formatCompactTokens, formatExactTokens, formatUsagePercent })`);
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
  assert.match(source, /@container \(max-width:480px\)/u);
});

test('all visible TRAE naming and compact metadata labels are localized', () => {
  for (const lang of ['en', 'zh']) {
    assert.equal(dictionaries[lang].nav, 'TRAE');
    assert.equal(dictionaries[lang].title, 'TRAE');
    const used = [...source.matchAll(/\bt\('([^']+)'\)/gu)].map(match => match[1]);
    for (const key of used) assert.ok(dictionaries[lang][key], `Missing ${lang} label: ${key}`);
    for (const key of ['login', 'switchAccount', 'cancel', 'refresh', 'retry', 'connected', 'disconnected', 'pending', 'unavailable', 'models', 'context', 'load', 'output', 'maxContext', 'reasoning', 'defaultEffort', 'signOut', 'remaining', 'remainingTitle', 'resets']) {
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
  assert.match(source, /grid-template-columns:minmax\(0,1fr\) 48px 48px 10px;gap:6px/u);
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
  // Same buttons as the Cursor card; Retry only follows a failed request or a missing CLI.
  assert.match(source, /configured && !pending \? h\('button', \{ type: 'button', className: 'tp-btn', disabled: busy \|\| !status\.cliAvailable, onClick: \(\) => act\('refresh'\) \}, t\('refresh'\)\) : null/u);
  assert.match(source, /configured && !pending \? h\('button', \{ type: 'button', className: 'tp-btn', disabled: busy, onClick: \(\) => act\('signOut'\) \}, t\('signOut'\)\) : null/u);
  assert.match(source, /\(!status && error\) \|\| status\?\.cliAvailable === false \? h\('button', \{ type: 'button', className: 'tp-btn', disabled: busy, onClick: \(\) => act\('status'\) \}, t\('retry'\)\) : null/u);
  assert.doesNotMatch(source, /'refresh' : 'retry'/u);
  assert.match(source, /h\('span', \{ className: 'tp-sr' \}, ` \(\$\{t\(group\)\}\)`\)/u);
  assert.match(source, /rel: 'noopener noreferrer'/u);
});

test('image-capable models are marked in the settings page', () => {
  assert.ok(source.includes("model.supportsImages === true ? h('span', { className: 'tp-badge' }, t('imageBadge')) : null"));
  assert.ok(source.includes("field(t('imageInput'), t('imageInputSupported'), t('imageInputTitle'))"));
  for (const lang of ['en', 'zh']) { assert.ok(dictionaries[lang].imageBadge); assert.ok(dictionaries[lang].imageInputSupported); }
});
test('daily quota formatting distinguishes zero remaining from no daily allowance', () => {
  assert.equal(helpers.formatQuota({ remaining: 74.16666, limit: 80 }), '74.17 / 80');
  assert.equal(helpers.formatQuota({ remaining: 0, limit: 80 }), '0 / 80');
  for (const value of [undefined, {}, { remaining: -1, limit: 80 }, { remaining: 81, limit: 80 }, { remaining: 0, limit: 0 }]) {
    assert.equal(helpers.formatQuota(value), '-');
  }
  for (const lang of ['en', 'zh']) for (const key of ['models', 'context', 'load', 'account']) {
    assert.equal(dictionaries[lang][key], key[0].toUpperCase() + key.slice(1));
  }
  assert.match(source, /formatQuota\(model.dailyQuota\)/u);
  assert.match(source, /status.account \?\? t\('accountUnknown'\)/u);
});

test('account renders as a labelled block in the same style as the Cursor card', () => {
  assert.match(source, /h\('dl', \{ className: 'tp-facts' \}, facts\.map\(fact => h\('div', \{ className: 'tp-fact', key: fact\.key, 'data-pop': fact\.pop \? '' : undefined,\s*tabIndex: fact\.pop \? 0 : undefined, 'aria-describedby': fact\.pop \? popId : undefined \},\s*h\('dt', null, fact\.label\), h\('dd', null, fact\.value,/u);
  assert.match(source, /\{ key: 'remaining', label: t\('remaining'\), value: formatRemaining\(quota\), pop: quotaBreakdown\(\{ models, reset, t \}\) \}/u);
  assert.doesNotMatch(source, /tp-account|`\$\{t\('account'\)\}: /u);
  assert.match(source, /\.tp-facts\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\);gap:8px;margin:16px 0 0\}/u);
  assert.match(source, /\.tp-fact\{[^}]*border:1px solid var\(--tp-border\);border-radius:var\(--dsw-radius-md,12px\)/u);
});
test('remaining block totals every reported daily quota pool', () => {
  assert.equal(helpers.formatRemaining({ remaining: 247.0235, limit: 356 }), '247.02 / 356 (69%)');
  assert.equal(helpers.formatRemaining({ remaining: 80, limit: 80 }), '80 / 80 (100%)');
  assert.equal(helpers.formatRemaining({ remaining: 0, limit: 58 }), '0 / 58 (0%)');
});

test('the model table has no quota column', () => {
  assert.doesNotMatch(source, /t\('quota'\)|t\('cliQuota'\)|t\('spent'\)|t\('spentTitle'\)/u);
  assert.match(source, /grid-template-columns:minmax\(0,1fr\) 78px 72px 12px;align-items:center;gap:12px/u);
  assert.match(source, /h\('span', null, t\('load'\)\), h\('span', null\)\),\s*models\.map\(model => h\('details'/u);
});

test('hover breakdown lists only models that have a daily quota limit', () => {
  const t = key => dictionaries.en[key];
  const models = [
    { id: 'a', name: 'Model A', dailyQuota: { remaining: 74.16666, limit: 80 } },
    { id: 'b', name: 'Model B' },
    { id: 'c', name: 'Model C', dailyQuota: { remaining: 0, limit: 58 } },
  ];
  // Objects come from another vm context, so compare plain data.
  const plain = value => JSON.parse(JSON.stringify(value));
  const [title, reset, rows] = plain(helpers.quotaBreakdown({ models, reset: 'Resets Dec 19, 08:00', t })).children;
  assert.deepEqual(title, { type: 'p', props: { className: 'tp-pop-title' }, children: ['Remaining daily quota'] });
  assert.deepEqual(reset, { type: 'p', props: { className: 'tp-pop-reset' }, children: ['Resets Dec 19, 08:00'] });
  assert.deepEqual(rows.children[0].map(row => [row.children[0].children[0], row.children[1].children[0]]), [['Model A', '74.17 / 80'], ['Model C', '0 / 58']]);
  // Without a reset time or a limited model, only the heading remains.
  const bare = plain(helpers.quotaBreakdown({ models: [{ id: 'b', name: 'Model B' }], reset: '', t })).children;
  assert.deepEqual(bare.map(node => node?.props?.className), ['tp-pop-title', undefined, undefined]);
});

test('the remaining block reveals its breakdown on hover or focus', () => {
  assert.match(source, /h\('div', \{ className: 'tp-pop', role: 'tooltip', id: popId \}, h\('div', \{ className: 'tp-pop-in' \}, fact\.pop\)\)/u);
  assert.match(source, /@media \(hover:hover\)\{\.tp-fact\[data-pop\]:hover\{[^}]*\}\.tp-fact\[data-pop\]:hover \.tp-pop\{opacity:1;visibility:visible;transform:none;pointer-events:auto\}\}/u);
  assert.match(source, /\.tp-fact\[data-pop\]:focus-within \.tp-pop\{opacity:1;visibility:visible;transform:none;pointer-events:auto\}/u);
  assert.match(source, /\.tp-pop\{position:absolute;z-index:20;top:100%;[^}]*padding-top:6px;[^}]*pointer-events:none\}/u);
  assert.doesNotMatch(source, /title: fact\.title/u);
});

test('combined usage merges standard tokenUsage with withheld TRAE totals', () => {
  const standard = { uncachedInputTokens: 100, outputTokens: 20, cacheReadTokens: 300, cacheWriteTokens: 50 };
  const trae = { input: 500, output: 10, cacheRead: 400, cacheWrite: 20, knownCacheInput: 500, context: { used: 100, size: 1000 } };
  assert.deepEqual(JSON.parse(JSON.stringify(helpers.combineUsageMetrics(standard, [trae, null]))), {
    uncachedInputTokens: 180, outputTokens: 30, cacheReadTokens: 700, cacheWriteTokens: 70,
    billedInput: 950, totalTokens: 980, knownCacheInput: 950, cacheHit: 700 / 950, context: { used: 100, size: 1000 },
  });
  const unknown = helpers.combineUsageMetrics(undefined, [
    { input: 100, output: 5, cacheRead: 0, cacheWrite: 0, knownCacheInput: 0, context: null },
  ]);
  assert.equal(unknown.totalTokens, 105);
  assert.equal(unknown.cacheHit, null);
    assert.equal(helpers.combineUsageMetrics(standard, []).totalTokens, 470);
  });

test('a forwarded final request and its withheld remainder combine back to the native turn', () => {
  // DSH standard buckets describe the forwarded final request; traeResponseMetrics holds the rest of the turn.
  const standard = { uncachedInputTokens: 50, outputTokens: 10, cacheReadTokens: 250, cacheWriteTokens: 0 };
  const trae = { input: 700, output: 30, cacheRead: 550, cacheWrite: 80, knownCacheInput: 700, context: { used: 310, size: 1000 } };
  const combined = helpers.combineUsageMetrics(standard, [trae]);
  assert.equal(combined.billedInput, 1000);
  assert.equal(combined.cacheReadTokens, 800);
  assert.equal(combined.cacheWriteTokens, 80);
  assert.equal(combined.outputTokens, 40);
  assert.equal(combined.totalTokens, 1040);
});

test('usage metrics replace the standard usage pill instead of adding a separate line', () => {
  assert.doesNotMatch(source, /multi-request|moreTokens|trae-response-metrics|cursor-response-metrics/u);
  assert.match(source, /id: 'usage', order: 1, priority: -10/u);
  assert.match(source, /useProjection\('tokenUsage'\)/u);
  assert.match(source, /useProjection\('traeResponseMetrics'\)/u);
  assert.match(source, /useProjection\('cursorResponseMetrics'\)/u);
});
