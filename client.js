window.__ModuleLoader__.load({
  id: 'dsh-trae-integration',
  factory(require) {
    const React = require('react');
    const { createPortal } = require('react-dom');
    const h = React.createElement;
    const NS = 'traeIntegration';
    // BEGIN TRAE REMOTE CONTRACT — keep byte-identical to the Client factory.
    const REMOTE_NAMESPACE = 'traeIntegration';
    function parseAttemptId(value) {
      if (typeof value !== 'string' || !value || value.length > 128) throw new TypeError('Invalid TRAE attempt ID.');
      return value;
    }
    function parseUiModel(value) {
      const text = (item, max) => typeof item === 'string' && item.length > 0 && item.length <= max;
      if (!value || typeof value !== 'object' || Array.isArray(value)
          || !text(value.id, 256) || !text(value.name, 256)) throw new TypeError('Invalid TRAE model details.');
      const model = { id: value.id, name: value.name, reasoningInspection: value.reasoningInspection ?? 'uninspected' };
      if (!['inspected', 'uninspected'].includes(model.reasoningInspection)) throw new TypeError('Invalid TRAE reasoning inspection.');
      if (value.description !== undefined) {
        if (typeof value.description !== 'string' || value.description.length > 2048) throw new TypeError('Invalid TRAE model description.');
        model.description = value.description;
      }
      for (const field of ['contextWindow', 'maxContextWindow']) if (value[field] !== undefined) {
        if (!Number.isSafeInteger(value[field]) || value[field] <= 0 || value[field] > 1_000_000_000) throw new TypeError('Invalid TRAE model context.');
        model[field] = value[field];
      }
      if (value.supportsMaxMode !== undefined) {
        if (typeof value.supportsMaxMode !== 'boolean') throw new TypeError('Invalid TRAE MAX mode capability.');
        model.supportsMaxMode = value.supportsMaxMode;
      }
      if (value.supportsImages !== undefined) {
        if (typeof value.supportsImages !== 'boolean') throw new TypeError('Invalid TRAE image input capability.');
        model.supportsImages = value.supportsImages;
      }
      if (value.loadPercent !== undefined) {
        if (!Number.isFinite(value.loadPercent) || value.loadPercent < 0 || value.loadPercent > 1_000_000) throw new TypeError('Invalid TRAE model load.');
        model.loadPercent = value.loadPercent;
      }
      if (value.dailyQuota !== undefined) {
        const quota = value.dailyQuota;
        if (!quota || !Number.isFinite(quota.remaining) || !Number.isFinite(quota.limit)
            || quota.remaining < 0 || quota.limit <= 0 || quota.remaining > quota.limit) throw new TypeError('Invalid TRAE daily quota.');
        model.dailyQuota = { remaining: quota.remaining, limit: quota.limit };
      }
      if (value.reasoningEfforts !== undefined) {
        if (model.reasoningInspection !== 'inspected' || !Array.isArray(value.reasoningEfforts) || value.reasoningEfforts.length > 16
            || value.reasoningEfforts.some(effort => !text(effort, 64))
            || new Set(value.reasoningEfforts).size !== value.reasoningEfforts.length) throw new TypeError('Invalid TRAE reasoning efforts.');
        model.reasoningEfforts = [...value.reasoningEfforts];
      } else if (model.reasoningInspection === 'inspected') throw new TypeError('Missing TRAE reasoning efforts.');
      if (value.defaultReasoningEffort !== undefined) {
        if (!model.reasoningEfforts?.includes(value.defaultReasoningEffort)) throw new TypeError('Invalid TRAE default reasoning effort.');
        model.defaultReasoningEffort = value.defaultReasoningEffort;
      }
      return model;
    }
    function parseUiStatus(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)
          || typeof value.cliAvailable !== 'boolean' || typeof value.configured !== 'boolean'
          || !['idle', 'pending', 'authorized', 'cancelled', 'failed'].includes(value.state)
          || !Number.isSafeInteger(value.modelCount) || value.modelCount < 0 || value.modelCount > 256) throw new TypeError('Invalid TRAE account status.');
      const status = { cliAvailable: value.cliAvailable, configured: value.configured, state: value.state, modelCount: value.modelCount };
      if (value.account !== undefined) {
        if (typeof value.account !== 'string' || !value.account || value.account.length > 256 || /[\r\n\0]/u.test(value.account)) throw new TypeError('Invalid TRAE account label.');
        status.account = value.account;
      }
      if (value.quotaUnavailable !== undefined) {
        if (typeof value.quotaUnavailable !== 'boolean') throw new TypeError('Invalid TRAE quota status.');
        status.quotaUnavailable = value.quotaUnavailable;
      }
      if (value.quota !== undefined) {
        const quota = value.quota;
        if (!quota || !Number.isFinite(quota.remaining) || !Number.isFinite(quota.limit)
            || quota.remaining < 0 || quota.limit <= 0 || quota.remaining > quota.limit
            || (quota.reset !== undefined && (!Number.isSafeInteger(quota.reset) || quota.reset <= 0))) throw new TypeError('Invalid TRAE total quota.');
        status.quota = { remaining: quota.remaining, limit: quota.limit, ...(quota.reset !== undefined ? { reset: quota.reset } : {}) };
      }
      // Legacy count-only replies remain readable; a supplied roster must be complete and consistent.
      if (value.models !== undefined) {
        if (!Array.isArray(value.models) || value.models.length > 256 || value.models.length !== value.modelCount) throw new TypeError('Invalid TRAE model roster.');
        status.models = value.models.map(parseUiModel);
        if (new Set(status.models.map(model => model.id)).size !== status.models.length) throw new TypeError('Duplicate TRAE model ID.');
      }
      if (value.attemptId !== undefined) status.attemptId = parseAttemptId(value.attemptId);
      if (value.error !== undefined) {
        if (typeof value.error !== 'string' || value.error.length > 2048) throw new TypeError('Invalid TRAE status error.');
        status.error = value.error;
      }
      if (value.notice !== undefined) {
        if (!value.notice || typeof value.notice !== 'object' || Array.isArray(value.notice)
            || typeof value.notice.message !== 'string' || value.notice.message.length > 2048) throw new TypeError('Invalid TRAE status notice.');
        status.notice = { message: value.notice.message };
        if (typeof value.notice.url === 'string') {
          if (value.notice.url.length > 2048) throw new TypeError('Invalid TRAE notice URL.');
          const url = new URL(value.notice.url);
          if (url.protocol === 'https:' && !url.username && !url.password) status.notice.url = url.href;
        }
      }
      return status;
    }
    const attemptCodec = { mode: 'strict', typeSymbol: 'TraeUiAttemptId', create: () => ({ parse: parseAttemptId }) };
    const statusCodec = { mode: 'strict', typeSymbol: 'TraeUiStatus', create: () => ({ parse: parseUiStatus }), encode: parseUiStatus, decode: parseUiStatus };
    const UI_REMOTE = {
      package: 'dsh-trae-integration',
      descriptors: ['status', 'start', 'cancel', 'refresh', 'signOut'].map(method => ({
        id: `dsh-trae-integration#${REMOTE_NAMESPACE}/${method}`,
        service: REMOTE_NAMESPACE, namespace: REMOTE_NAMESPACE, method,
        invocation: { kind: 'direct' },
        parameters: method === 'cancel' ? [{ name: 'attemptId', wire: 'attemptId', source: 'json', codec: attemptCodec }] : [],
        result: statusCodec,
      })),
    };
    // END TRAE REMOTE CONTRACT
    const dictionaries = {
      en: {
        usageTokenCount: '{count} tok', usageCacheHitValue: 'Cache hit {percent}%', usageTitle: 'Token usage',
        usageCacheHit: 'Cache hit', usageInput: 'Uncached input', usageCacheRead: 'Cached input', usageCacheWrite: 'Cache write',
        usageOutput: 'Output', usageNativeContext: 'Native context',
        nav: 'TRAE', title: 'TRAE', login: 'Sign in', switchAccount: 'Switch account', signOut: 'Sign out', cancel: 'Cancel',
        refresh: 'Refresh', retry: 'Retry', loading: 'Loading…', connected: 'Signed in', disconnected: 'Not signed in',
        pending: 'Waiting for sign-in…', unavailable: 'Account unavailable. Retry to reconnect.', unavailableShort: 'Unavailable',
        forbidden: 'Reopen the authenticated DSH page to use account controls.',
        failed: 'Could not complete the request. Check CLI access and retry.',
        missing: 'TRAE CLI not found. Install the official CLI or configure cliPath.',
        needsModels: 'No models loaded. Refresh to try again.', cancelled: 'Sign-in cancelled.', open: 'Open sign-in page',
        models: 'Models', context: 'Context', load: 'Load', account: 'Account', accountUnknown: 'Not reported', quotaUnavailable: 'Daily quota could not be loaded. Try Refresh.', output: 'Output limit', maxContext: 'MAX context',
        remaining: 'Remaining', remainingTitle: 'Remaining daily quota', resets: 'Resets',
        reasoning: 'Reasoning', defaultEffort: 'CLI default', notReported: 'Not reported', uninspected: 'Not inspected',
        noControl: 'No effort selector', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Xhigh', max: 'Max',
        cliContext: 'CLI context window; not a configured DSH limit', cliMaxContext: 'Native MAX mode; select the “… Max” model to use it',
        cliLoad: 'CLI-reported load snapshot; can exceed 100% and does not guarantee a response',
        cliReasoning: 'Choose it under Effort in the DSH model picker',
        imageBadge: 'Images', imageInput: 'Input', imageInputSupported: 'Text + images',
        imageInputTitle: 'This model accepts image attachments',
      },
      zh: {
        usageTokenCount: '{count} tok', usageCacheHitValue: '缓存命中 {percent}%', usageTitle: 'Token 用量',
        usageCacheHit: '缓存命中', usageInput: '未缓存输入', usageCacheRead: '缓存读取', usageCacheWrite: '缓存写入',
        usageOutput: '输出', usageNativeContext: '原生上下文',
        nav: 'TRAE', title: 'TRAE', login: '登录', switchAccount: '切换账号', signOut: '退出登录', cancel: '取消',
        refresh: '刷新', retry: '重试', loading: '加载中…', connected: '已登录', disconnected: '未登录',
        pending: '等待登录…', unavailable: '暂时无法读取账号，请重试。', unavailableShort: '不可用',
        forbidden: '请重新打开已认证的 DSH 页面进行账号操作。',
        failed: '请求未完成，请检查 CLI 权益后重试。',
        missing: '未找到 TRAE CLI，请安装官方 CLI 或配置 cliPath。',
        needsModels: '尚未加载模型，请刷新重试。', cancelled: '登录已取消。', open: '打开登录页面',
        models: 'Models', context: 'Context', load: 'Load', account: 'Account', accountUnknown: '未提供', quotaUnavailable: '暂时无法读取每日额度，请刷新重试。', output: '输出上限', maxContext: 'MAX 上下文',
        remaining: '剩余额度', remainingTitle: '每日剩余额度', resets: '重置时间',
        reasoning: '推理', defaultEffort: 'CLI 默认', notReported: '未提供', uninspected: '未读取',
        noControl: '无推理强度选项', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最大',
        cliContext: 'CLI 上下文窗口，不代表 DSH 已配置的限制', cliMaxContext: '原生 MAX 模式；选择对应的“… Max”模型即可使用',
        cliLoad: 'CLI 返回的负载快照，可能超过 100%，不保证请求可用',
        cliReasoning: '可在 DSH 模型选择器的“推理强度”中选择',
        imageBadge: '图片', imageInput: '输入', imageInputSupported: '文本 + 图片',
        imageInputTitle: '该模型支持图片附件',
      },
    };
    const css = `
.tp{--tp-ink:var(--dsw-alias-label-primary,#20242c);--tp-secondary:var(--dsw-alias-label-secondary,#525b68);--tp-muted:var(--dsw-alias-label-tertiary,#737b87);--tp-surface:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,#fff));--tp-border:var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l4,rgba(127,127,127,.32)));--tp-good:var(--dsw-alias-state-success-primary,#22c55e);--tp-amber:var(--dsw-alias-state-warn-label,#dd8629);--tp-bad:var(--dsw-alias-state-error-primary,#ec1313);--tp-hover:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.06));--tp-focus:var(--dsw-alias-state-business-primary,#3b82f6);--tp-error:var(--dsw-alias-state-error-primary,#d33);box-sizing:border-box;max-width:800px;width:100%;min-width:0;padding:20px;border:1px solid var(--tp-border);border-radius:var(--dsw-radius-xl,20px);background:var(--tp-surface);color:var(--tp-ink);font:400 13px/20px var(--dsw-font-family,system-ui,sans-serif);container-type:inline-size}
.tp *,.tp *::before,.tp *::after{box-sizing:border-box}
.tp-head{display:flex;align-items:center;gap:12px;min-width:0;padding-bottom:16px;border-bottom:1px solid var(--tp-border)}
.tp-logo{display:flex;align-items:center;flex:none;color:var(--tp-ink)}
.tp-title{flex:1;min-width:0;margin:0;font-size:16px;line-height:24px;font-weight:600}
.tp-status{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border:1px solid var(--tp-border);border-radius:8px;color:var(--tp-secondary);font-size:12px;line-height:18px;font-weight:500}
.tp-status[data-tone="good"]{--tp-tone:var(--tp-good)}
.tp-status[data-tone="bad"]{--tp-tone:var(--tp-bad)}
.tp-status[data-tone]{color:color-mix(in srgb,var(--tp-tone) 70%,var(--tp-ink));background:color-mix(in srgb,var(--tp-tone) 8%,var(--tp-surface));border-color:color-mix(in srgb,var(--tp-tone) 45%,var(--tp-surface))}
.tp-dot{width:6px;height:6px;flex:none;border-radius:50%;background:currentColor}
.tp-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-top:16px}
.tp-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:32px;padding:5px 11px;border:1px solid var(--tp-border);border-radius:8px;background:var(--tp-surface);color:var(--tp-ink);font:500 13px/20px var(--dsw-font-family,system-ui,sans-serif);text-decoration:none;cursor:pointer}
.tp-btn:hover:not(:disabled){background:var(--tp-hover)}
.tp-btn:focus-visible,.tp summary:focus-visible{outline:2px solid var(--tp-focus);outline-offset:2px}
.tp-btn:disabled{opacity:.45;cursor:default}
.tp-btn[data-kind="primary"]{background:var(--tp-ink);color:var(--tp-surface);border-color:var(--tp-ink)}
.tp-btn[data-kind="primary"]:hover:not(:disabled){background:var(--tp-ink);opacity:.85}
.tp-msg{display:flex;align-items:flex-start;gap:8px;margin-top:16px;color:var(--tp-secondary)}
.tp-msg[data-tone="danger"]{color:var(--tp-error)}
.tp-msg svg{flex:none;margin-top:2px}
.tp-msg p{margin:0;overflow-wrap:anywhere}
.tp-msg-extra{display:block;margin-top:3px;font-size:12px;line-height:18px}
.tp-skeleton{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin:16px 0 0}
.tp-skeleton>span:not(.tp-sr){height:62px;border-radius:var(--dsw-radius-md,12px);background:var(--tp-hover)}
.tp-models{margin-top:24px}
.tp-model-heading{display:flex;align-items:center;gap:8px;margin:0 0 12px;font-size:13px;line-height:20px;font-weight:600}
.tp-count{font-weight:400;font-size:12px;color:var(--tp-muted);font-variant-numeric:tabular-nums}
.tp-columns,.tp-model-summary{display:grid;grid-template-columns:minmax(0,1fr) 78px 72px 12px;align-items:center;gap:12px}
.tp-facts{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin:16px 0 0}
.tp-fact{position:relative;min-width:0;margin:0;padding:10px 12px;border:1px solid var(--tp-border);border-radius:var(--dsw-radius-md,12px);background:var(--tp-surface)}
.tp-fact dt{margin:0;color:var(--tp-muted);font-size:12px;line-height:18px}
.tp-fact dd{margin:2px 0 0;color:var(--tp-ink);font-size:14px;line-height:20px;font-weight:500;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.tp-note{margin:8px 0 0;color:var(--tp-secondary);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.tp-fact[data-pop]{cursor:default;transition:background-color 125ms ease,border-color 125ms ease}
.tp-fact[data-pop]:focus-visible{outline:2px solid var(--tp-focus);outline-offset:2px}
.tp-pop{position:absolute;z-index:20;top:100%;left:-1px;width:calc(100% + 2px);padding-top:6px;opacity:0;visibility:hidden;transform:translateY(-4px);transition:opacity 125ms ease-out,transform 125ms ease-out,visibility 125ms;pointer-events:none}
.tp-pop-in{max-height:min(320px,60vh);overflow-y:auto;padding:10px 12px;border:1px solid var(--tp-border);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-specific-menu,var(--tp-surface));box-shadow:var(--dsh-elevation-prominent,0 8px 24px rgba(0,0,0,.12));color:var(--tp-secondary);font-size:12px;line-height:18px}
.tp-pop-title{margin:0;color:var(--tp-ink);font-weight:600}
.tp-pop-reset{margin:2px 0 0;color:var(--tp-muted)}
.tp-pop-rows{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 16px;margin:8px 0 0}
.tp-pop-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tp-pop-value{color:var(--tp-ink);font-variant-numeric:tabular-nums;white-space:nowrap}
@media (hover:hover){.tp-fact[data-pop]:hover{background:var(--tp-hover);border-color:color-mix(in srgb,var(--tp-ink) 38%,var(--tp-surface))}.tp-fact[data-pop]:hover .tp-pop{opacity:1;visibility:visible;transform:none;pointer-events:auto}}
.tp-fact[data-pop]:focus-within .tp-pop{opacity:1;visibility:visible;transform:none;pointer-events:auto}
.tp-columns{padding:0 12px 8px;color:var(--tp-muted);font-size:12px;line-height:18px}
.tp-columns>span:not(:first-child){text-align:right}
.tp-model{margin-top:8px;border:1px solid var(--tp-border);border-radius:var(--dsw-radius-md,12px);background:var(--tp-surface)}
.tp-model:hover,.tp-model[open]{border-color:color-mix(in srgb,var(--tp-ink) 38%,var(--tp-surface))}
.tp-model-summary{padding:11px 12px;list-style:none;cursor:pointer;border-radius:11px}
.tp-model-summary::-webkit-details-marker{display:none}
.tp-model-summary:hover,.tp-model[open]>.tp-model-summary{background:var(--tp-hover)}
.tp-model[open]>.tp-model-summary{border-radius:11px 11px 0 0;border-bottom:1px solid var(--tp-border)}
.tp-model-name{min-width:0;font-weight:500;overflow-wrap:anywhere}
.tp-badge{display:inline-block;margin-left:8px;padding:0 6px;border:1px solid var(--tp-border);border-radius:6px;color:var(--tp-muted);font-size:11px;line-height:16px;font-weight:500;vertical-align:1px}
.tp-model-number{text-align:right;color:var(--tp-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}
.tp-load[data-load="low"]{color:color-mix(in srgb,var(--tp-good) 75%,var(--tp-ink))}
.tp-load[data-load="medium"]{color:color-mix(in srgb,var(--tp-amber) 85%,var(--tp-ink))}
.tp-load[data-load="high"]{color:color-mix(in srgb,var(--tp-bad) 80%,var(--tp-ink))}
.tp-load[data-load]{font-weight:600}
.tp-chevron{display:flex;justify-content:flex-end;color:var(--tp-muted)}
.tp-model[open] .tp-chevron svg{transform:rotate(90deg)}
.tp-model-details{display:grid;grid-template-columns:minmax(96px,auto) minmax(0,1fr);gap:7px 16px;margin:0;padding:12px 12px 16px;font-size:12px;line-height:18px}
.tp-model-details dt{margin:0;color:var(--tp-muted)}
.tp-model-details dd{margin:0;color:var(--tp-secondary);overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.tp [data-spin="true"] svg{animation:tp-spin .8s linear infinite}
.tp-sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
@container (max-width:480px){.tp-facts,.tp-skeleton{grid-template-columns:minmax(0,1fr)}.tp-columns,.tp-model-summary{grid-template-columns:minmax(0,1fr) 48px 48px 10px;gap:6px}.tp-model-summary{padding:10px 8px}.tp-model-number{font-size:11px}.tp-model-details{grid-template-columns:92px minmax(0,1fr)}.tp-status{max-width:120px}.tp-title{font-size:15px}}
@keyframes tp-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.tp [data-spin="true"] svg{animation:none}.tp-pop,.tp-fact[data-pop]{transition:none}}
`;
    // Exact path geometry from the official TRAE website; monochrome for host themes.
    const TRAE_LOGO_PATH = 'M48 34.6418H6.85659V27.7881H0V0.358215H48V34.6418ZM6.85659 27.7881H41.1434V7.21481H6.85659V27.7881ZM24.0016 17.3969L19.1532 22.245L14.3052 17.3969L19.1532 12.5485L24.0016 17.3969ZM37.7151 17.3939L32.8667 22.242L28.0186 17.3939L32.8667 12.5455L37.7151 17.3939Z';
    const ICONS = {
      alert: ['M12 4l9 16H3z', 'M12 10v4', 'M12 17v.01'],
      info: ['M12 3a9 9 0 100 18 9 9 0 000-18z', 'M12 11v5', 'M12 8v.01'],
      external: ['M14 4h6v6', 'M20 4l-9 9', 'M18 14v5H5V6h5'],
      chevron: ['M9 5l7 7-7 7'],
      spinner: ['M12 3a9 9 0 019 9'],
    };
    function icon(name, size = 16) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' },
        ICONS[name].map(d => h('path', { key: d, d })));
    }
    function formatTokens(value) {
      if (!Number.isSafeInteger(value) || value <= 0) return '—';
      if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(2))}M`;
      if (value >= 1_000) return `${Number((value / 1_000).toFixed(1))}K`;
      return String(value);
    }
    function combineUsageMetrics(standard, extraMetrics) {
      const buckets = {
        uncachedInputTokens: standard?.uncachedInputTokens ?? 0,
        outputTokens: standard?.outputTokens ?? 0,
        cacheReadTokens: standard?.cacheReadTokens ?? 0,
        cacheWriteTokens: standard?.cacheWriteTokens ?? 0,
      };
      let knownCacheInput = buckets.uncachedInputTokens + buckets.cacheReadTokens + buckets.cacheWriteTokens;
      let context = null;
      for (const stats of extraMetrics) {
        if (!stats) continue;
        const input = stats.input ?? 0;
        const cacheRead = stats.cacheRead ?? 0;
        const cacheWrite = stats.cacheWrite ?? 0;
        buckets.uncachedInputTokens += Math.max(0, input - cacheRead - cacheWrite);
        buckets.cacheReadTokens += cacheRead;
        buckets.cacheWriteTokens += cacheWrite;
        buckets.outputTokens += stats.output ?? 0;
        knownCacheInput += stats.knownCacheInput ?? 0;
        if (stats.context) context = stats.context;
      }
      const billedInput = buckets.uncachedInputTokens + buckets.cacheReadTokens + buckets.cacheWriteTokens;
      const totalTokens = billedInput + buckets.outputTokens;
      return {
        ...buckets, billedInput, totalTokens, knownCacheInput,
        cacheHit: billedInput > 0 && knownCacheInput === billedInput ? buckets.cacheReadTokens / billedInput : null,
        context,
      };
    }
    function formatCompactTokens(value, locale) {
      return new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(value);
    }
    function formatExactTokens(value, locale) {
      return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(value);
    }
    function formatUsagePercent(value, locale) {
      return new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(value * 100);
    }
    function loadGroup(value) {
      if (!Number.isFinite(value) || value < 0) return undefined;
      if (value < 80) return 'low';
      return value <= 100 ? 'medium' : 'high';
    }
    function modelReasoning(model, t) {
      if (model.reasoningInspection !== 'inspected') return t('uninspected');
      if (!model.reasoningEfforts?.length) return t('noControl');
      const known = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
      return model.reasoningEfforts.map(value => known.has(value) ? t(value) : value).join(' · ');
    }
    const quotaNumber = value => Number(value.toFixed(2)).toLocaleString(undefined, { maximumFractionDigits: 2 });
    function formatQuota(quota) {
      if (!quota || !Number.isFinite(quota.remaining) || !Number.isFinite(quota.limit)
          || quota.remaining < 0 || quota.limit <= 0 || quota.remaining > quota.limit) return '-';
      return `${quotaNumber(quota.remaining)} / ${quotaNumber(quota.limit)}`;
    }
    function formatRemaining(quota) {
      return `${quotaNumber(quota.remaining)} / ${quotaNumber(quota.limit)} (${Math.round(quota.remaining / quota.limit * 100)}%)`;
    }
    function quotaBreakdown({ models, reset, t }) {
      const rows = models.filter(model => model.dailyQuota);
      return h(React.Fragment, null,
        h('p', { className: 'tp-pop-title' }, t('remainingTitle')),
        reset ? h('p', { className: 'tp-pop-reset' }, reset) : null,
        rows.length ? h('div', { className: 'tp-pop-rows' }, rows.map(model => h(React.Fragment, { key: model.id },
          h('span', { className: 'tp-pop-name', title: model.name }, model.name), h('span', { className: 'tp-pop-value' }, formatQuota(model.dailyQuota))))) : null);
    }
    function ModelList({ models, t }) {
      const field = (label, value, title) => [h('dt', { key: `${label}-label`, title }, label), h('dd', { key: `${label}-value` }, value)];
      const loadValue = model => {
        const group = loadGroup(model.loadPercent);
        return h('span', { className: 'tp-model-number tp-load', 'data-load': group, title: t('cliLoad') },
          h('span', { className: 'tp-sr' }, `${t('load')}: `), group ? `${model.loadPercent}%` : '—',
          group ? h('span', { className: 'tp-sr' }, ` (${t(group)})`) : null);
      };
      return h('div', { className: 'tp-models' },
        h('h3', { className: 'tp-model-heading' }, t('models'), h('span', { className: 'tp-count' }, models.length)),
        h('div', { className: 'tp-columns', 'aria-hidden': 'true' }, h('span', null, t('models')), h('span', null, t('context')), h('span', null, t('load')), h('span', null)),
        models.map(model => h('details', { className: 'tp-model', key: model.id },
          h('summary', { className: 'tp-model-summary' },
            h('span', { className: 'tp-model-name' }, model.name, model.supportsImages === true ? h('span', { className: 'tp-badge' }, t('imageBadge')) : null),
            h('span', { className: 'tp-model-number', title: t('cliContext') }, h('span', { className: 'tp-sr' }, `${t('context')}: `), formatTokens(model.contextWindow)),
            loadValue(model),
            h('span', { className: 'tp-chevron' }, icon('chevron', 12))),
          h('dl', { className: 'tp-model-details' },
            field(t('context'), model.contextWindow ? `${model.contextWindow.toLocaleString()} tokens` : t('notReported'), t('cliContext')),
            model.supportsMaxMode && model.maxContextWindow ? field(t('maxContext'), `${model.maxContextWindow.toLocaleString()} tokens`, t('cliMaxContext')) : null,
            field(t('output'), t('notReported')),
            field(t('reasoning'), modelReasoning(model, t), t('cliReasoning')),
            model.defaultReasoningEffort ? field(t('defaultEffort'), model.defaultReasoningEffort) : null,
            model.supportsImages === true ? field(t('imageInput'), t('imageInputSupported'), t('imageInputTitle')) : null))));
    }
    function Panel({ remote, t, formatDate }) {
      const [status, setStatus] = React.useState();
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState('');
      const [pollEpoch, setPollEpoch] = React.useState(0);
      const mounted = React.useRef(false);
      const current = React.useRef();
      const ownedAttempt = React.useRef();
      const popId = React.useId();
      const call = React.useCallback(async (action, payload = {}) => {
        const result = action === 'cancel' ? await remote.cancel(payload.attemptId) : await remote[action]();
        if (!result.ok) {
          const error = new Error(t(result.error?.code === 'trae/forbidden' ? 'forbidden' : 'failed'));
          error.uiSafe = true; throw error;
        }
        return result.value;
      }, [remote, t]);
      const feedback = React.useCallback(error => error?.uiSafe === true ? error.message : t('failed'), [t]);
      const update = React.useCallback(value => { current.current = value; if (mounted.current) { setStatus(value); setError(''); } }, []);
      React.useEffect(() => {
        mounted.current = true;
        call('status').then(update, error => { if (mounted.current) setError(feedback(error)); });
        return () => {
          mounted.current = false;
          if (current.current?.state === 'pending' && current.current.attemptId === ownedAttempt.current) call('cancel', { attemptId: ownedAttempt.current }).catch(() => {});
        };
      }, [call, update, feedback]);
      React.useEffect(() => {
        if (status?.state !== 'pending') return undefined;
        let disposed = false; let timer;
        const poll = async () => {
          try { const value = await call('status'); if (!disposed) { update(value); if (value.state === 'pending') timer = setTimeout(poll, 1000); } }
          catch (error) { if (!disposed) setError(feedback(error)); }
        };
        timer = setTimeout(poll, 1000);
        return () => { disposed = true; clearTimeout(timer); };
      }, [status?.state, pollEpoch, call, update, feedback]);
      const act = async action => {
        setBusy(true); setError('');
        try {
          const value = await call(action, action === 'cancel' ? { attemptId: status.attemptId } : {});
          if (action === 'start') {
            ownedAttempt.current = value.attemptId;
            if (!mounted.current) call('cancel', { attemptId: value.attemptId }).catch(() => {});
          }
          update(value);
          if (action === 'status' && mounted.current) setPollEpoch(value => value + 1);
        }
        catch (error) { if (mounted.current) setError(feedback(error)); }
        finally { if (mounted.current) setBusy(false); }
      };
      const pending = status?.state === 'pending';
      const configured = Boolean(status?.configured);
      const models = configured && !pending ? (status.models ?? []) : [];
      const url = status?.notice?.url;
      const safeUrl = typeof url === 'string' && url.startsWith('https://') ? url : undefined;
      const failure = error || status?.error || '';
      let message;
      if (!status && error) message = { tone: 'danger', icon: 'alert', main: t('unavailable'), extra: error, role: 'alert' };
      else if (failure) message = { tone: 'danger', icon: 'alert', main: failure, role: 'alert' };
      else if (status && !status.cliAvailable) message = { icon: 'alert', main: t('missing') };
      else if (pending && status.notice?.message) message = { icon: 'info', main: status.notice.message };
      else if (configured && !pending && !models.length) message = { icon: 'info', main: t('needsModels') };
      else if (status?.state === 'cancelled') message = { icon: 'info', main: t('cancelled') };
      const tone = !status ? (error ? 'bad' : undefined) : pending ? undefined : configured ? 'good' : 'bad';
      const statusLabel = !status ? t(error ? 'unavailableShort' : 'loading') : pending ? t('pending') : configured ? t('connected') : t('disconnected');
      const quota = configured && !pending ? status.quota : undefined;
      const reset = quota?.reset && formatDate ? `${t('resets')} ${formatDate(quota.reset * 1000, { month: 'short', day: 'numeric', hour: 'numeric', minute: 'numeric' })}` : '';
      const facts = [
        ...(configured && !pending ? [{ key: 'account', label: t('account'), value: status.account ?? t('accountUnknown') }] : []),
        ...(quota ? [{ key: 'remaining', label: t('remaining'), value: formatRemaining(quota), pop: quotaBreakdown({ models, reset, t }) }] : []),
      ];
      return h('section', { className: 'tp', 'aria-label': t('title'), 'aria-busy': busy || (!status && !error) },
        h('style', null, css),
        h('header', { className: 'tp-head' },
          h('span', { className: 'tp-logo', 'aria-hidden': 'true' }, h('svg', { width: 29, height: 22, viewBox: '0 0 48 35', fill: 'currentColor', focusable: 'false' }, h('path', { d: TRAE_LOGO_PATH }))),
          h('h2', { className: 'tp-title' }, t('title')),
          h('span', { className: 'tp-status', 'data-tone': tone, role: 'status', 'aria-live': 'polite' },
            pending ? h('span', { 'data-spin': 'true' }, icon('spinner', 13)) : h('span', { className: 'tp-dot', 'aria-hidden': 'true' }), statusLabel)),
        facts.length ? h('dl', { className: 'tp-facts' }, facts.map(fact => h('div', { className: 'tp-fact', key: fact.key, 'data-pop': fact.pop ? '' : undefined,
          tabIndex: fact.pop ? 0 : undefined, 'aria-describedby': fact.pop ? popId : undefined },
          h('dt', null, fact.label), h('dd', null, fact.value,
            fact.pop ? h('div', { className: 'tp-pop', role: 'tooltip', id: popId }, h('div', { className: 'tp-pop-in' }, fact.pop)) : null)))) : null,
        configured && !pending && status.quotaUnavailable ? h('p', { className: 'tp-note', role: 'status' }, t('quotaUnavailable')) : null,
        !status && !error ? h('div', { className: 'tp-skeleton', role: 'status', 'aria-live': 'polite' }, h('span', { className: 'tp-sr' }, t('loading')), h('span', null)) : null,
        message ? h('div', { className: 'tp-msg', 'data-tone': message.tone, role: message.role || 'status', 'aria-live': 'polite' },
          icon(message.icon, 16), h('p', null, message.main, message.extra ? h('span', { className: 'tp-msg-extra' }, message.extra) : null)) : null,
        h('div', { className: 'tp-actions' },
          !pending ? h('button', { type: 'button', className: 'tp-btn', 'data-kind': configured ? undefined : 'primary', disabled: busy || !status?.cliAvailable, onClick: () => act('start') }, t(configured ? 'switchAccount' : 'login')) : null,
          pending ? h('button', { type: 'button', className: 'tp-btn', disabled: busy, onClick: () => act('cancel') }, t('cancel')) : null,
          pending && safeUrl ? h('a', { className: 'tp-btn', href: safeUrl, target: '_blank', rel: 'noopener noreferrer' }, t('open'), icon('external', 13)) : null,
          configured && !pending ? h('button', { type: 'button', className: 'tp-btn', disabled: busy || !status.cliAvailable, onClick: () => act('refresh') }, t('refresh')) : null,
          configured && !pending ? h('button', { type: 'button', className: 'tp-btn', disabled: busy, onClick: () => act('signOut') }, t('signOut')) : null,
          (!status && error) || status?.cliAvailable === false ? h('button', { type: 'button', className: 'tp-btn', disabled: busy, onClick: () => act('status') }, t('retry')) : null),
        models.length ? h(ModelList, { models, t }) : null);
    }
    return {
      inject: ['slots', 'locale', 'remote'],
      async apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, dictionaries));
        const t = ctx.locale.bind(NS);
        const locale = () => ctx.locale.getSnapshot?.().active;
        const usageCss = [
          '.rm-anchor{display:inline-flex;min-width:0;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px))}',
          '.rm-pill{display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;max-width:100%;padding:1px 8px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-variant-numeric:tabular-nums;line-height:inherit;white-space:nowrap}',
          '.rm-pill svg{width:14px;height:14px;flex:none}',
          'button.rm-pill{cursor:pointer}',
          'button.rm-pill[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}',
          '@media (hover:hover){button.rm-pill:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}',
          '.rm-label{min-width:0;overflow:hidden;text-overflow:ellipsis}',
          '.rm-sep{color:var(--dsw-alias-separator-primary);margin:0 6px}',
          '.rm-panel{position:fixed;z-index:1100;box-sizing:border-box;width:max-content;min-width:min(300px,calc(100vw - 24px));max-width:min(440px,calc(100vw - 24px));padding:16px;border:0;border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);cursor:default;max-height:calc(100dvh - 12px - max(12px,var(--dsh-frame-overlay-top,12px)));overflow-x:hidden;overflow-y:auto;--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2);position-area:none;top:max(12px,var(--dsh-frame-overlay-top,12px));bottom:calc(anchor(top) + 8px);left:anchor(left);right:12px;position-try-fallbacks:--dsh-rm-stat-window,--dsh-rm-stat-opposite,--dsh-rm-stat-wide-opposite,--dsh-rm-stat-tall,--dsh-rm-stat-viewport;align-self:end;justify-self:start;height:fit-content;min-height:0;margin:0}',
          '.rm-title{display:flex;justify-content:space-between;gap:16px;margin-bottom:8px;color:var(--dsw-alias-label-primary);font-weight:500}',
          '.rm-title-label{display:inline-flex;align-items:center;gap:6px;min-width:0}',
          '.rm-title-label svg{width:14px;height:14px;flex:none}',
          '.rm-title-value{font-variant-numeric:tabular-nums}',
          '.rm-title-rule{margin-bottom:10px;border-top:0.5px solid var(--dsw-alias-border-l2)}',
          '.rm-details{display:grid;grid-template-columns:minmax(76px,auto) minmax(0,1fr);gap:6px 16px;margin:0;color:var(--dsw-alias-label-tertiary)}',
          '.rm-details dt,.rm-details dd{min-width:0;margin:0}',
          '.rm-details dd{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;text-align:right}',
          '@position-try --dsh-rm-stat-window{position-area:none;top:max(12px,var(--dsh-frame-overlay-top,12px));bottom:calc(anchor(top) + 8px);left:12px;right:12px;margin:0;align-self:safe end;justify-self:safe end}',
          '@position-try --dsh-rm-stat-opposite{top:calc(anchor(bottom) + 8px);bottom:12px;align-self:start}',
          '@position-try --dsh-rm-stat-wide-opposite{top:calc(anchor(bottom) + 8px);bottom:12px;left:12px;right:12px;align-self:start;justify-self:safe end}',
          '@position-try --dsh-rm-stat-tall{position-area:none;top:max(12px,var(--dsh-frame-overlay-top,12px));bottom:12px;left:anchor(left);right:12px;margin:0;align-self:safe start;justify-self:start}',
          '@position-try --dsh-rm-stat-viewport{position-area:none;inset:max(12px,var(--dsh-frame-overlay-top,12px)) 12px 12px;margin:0;align-self:safe start;justify-self:safe end}',
        ].join('\n');
        const usageIcon = () => h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' },
          h('ellipse', { cx: 12, cy: 5.5, rx: 7, ry: 2.5 }),
          h('path', { d: 'M5 5.5v6c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-6' }),
          h('path', { d: 'M5 11.5v6c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-6' }));
        const performanceUsage = (() => {
          let mode = 'detailed';
          const listeners = new Set();
          const setMode = value => {
            const next = value === 'compact' ? 'compact' : 'detailed';
            if (next === mode) return;
            mode = next;
            for (const listener of listeners) listener();
          };
          const source = {
            getSnapshot: () => mode,
            subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
          };
          ctx.inject(['configForms'], scope => {
            let form;
            try { form = scope.configForms.get('ui-chat'); } catch { return; }
            const adopt = () => setMode(form.getSnapshot()?.value?.performanceUsage);
            adopt();
            const unsubscribe = form.subscribe(adopt);
            scope.effect(() => unsubscribe);
          });
          return source;
        })();
        function UnifiedUsagePill({ useProjection, usePerformanceUsage, t }) {
          const mode = usePerformanceUsage(value => value);
          const standard = useProjection('tokenUsage');
          const trae = useProjection('traeResponseMetrics');
          const cursor = useProjection('cursorResponseMetrics');
          const usage = combineUsageMetrics(standard, [trae, cursor]);
          const [open, setOpen] = React.useState(false);
          const rootRef = React.useRef(null);
          const panelRef = React.useRef(null);
          const anchorName = '--dsh-rm-stat-' + React.useId().replace(/[^a-zA-Z0-9_-]/g, '');
          React.useEffect(() => {
            if (!open) return undefined;
            const onKeyDown = event => { if (event.key === 'Escape') setOpen(false); };
            const onClick = event => {
              if (event.target instanceof Node
                  && rootRef.current?.contains(event.target) !== true
                  && panelRef.current?.contains(event.target) !== true) setOpen(false);
            };
            document.addEventListener('keydown', onKeyDown);
            document.addEventListener('click', onClick, true);
            return () => {
              document.removeEventListener('keydown', onKeyDown);
              document.removeEventListener('click', onClick, true);
            };
          }, [open]);
          if (usage.totalTokens === 0) return null;
          const totalText = t('usageTokenCount', { count: formatCompactTokens(usage.totalTokens, locale()) });
          const cacheHitText = usage.cacheHit === null ? null
            : t('usageCacheHitValue', { percent: formatUsagePercent(usage.cacheHit, locale()) });
          const readingText = cacheHitText === null ? totalText : totalText + ' · ' + cacheHitText;
          const style = h('style', null, usageCss);
          if (mode === 'compact') {
            if (cacheHitText === null) return null;
            return h(React.Fragment, null, style,
              h('span', { className: 'rm-anchor' },
                h('span', { className: 'rm-pill', title: cacheHitText },
                  usageIcon(), h('span', { className: 'rm-label' }, cacheHitText))));
          }
          const exact = value => formatExactTokens(value, locale());
          const reading = cacheHitText === null ? totalText
            : h(React.Fragment, null, totalText, h('span', { className: 'rm-sep', 'aria-hidden': 'true' }, '·'), cacheHitText);
          const rows = [];
          if (cacheHitText !== null) rows.push(h(React.Fragment, { key: 'cache' },
            h('dt', null, t('usageCacheHit')), h('dd', null, formatUsagePercent(usage.cacheHit, locale()) + '%')));
          rows.push(h(React.Fragment, { key: 'input' },
            h('dt', null, t('usageInput')), h('dd', null, exact(usage.uncachedInputTokens))));
          rows.push(h(React.Fragment, { key: 'read' },
            h('dt', null, t('usageCacheRead')), h('dd', null, exact(usage.cacheReadTokens))));
          if (usage.cacheWriteTokens !== 0) rows.push(h(React.Fragment, { key: 'write' },
            h('dt', null, t('usageCacheWrite')), h('dd', null, exact(usage.cacheWriteTokens))));
          rows.push(h(React.Fragment, { key: 'output' },
            h('dt', null, t('usageOutput')), h('dd', null, exact(usage.outputTokens))));
          if (usage.context) rows.push(h(React.Fragment, { key: 'context' },
            h('dt', null, t('usageNativeContext')),
            h('dd', { title: exact(usage.context.used) + ' / ' + exact(usage.context.size) },
              formatUsagePercent(usage.context.used / usage.context.size, locale()) + '%')));
          return h(React.Fragment, null, style,
            h('span', { ref: rootRef, className: 'rm-anchor', style: { anchorName } },
              h('button', {
                type: 'button', className: 'rm-pill', 'aria-haspopup': 'dialog', 'aria-expanded': open,
                'aria-label': readingText, title: readingText, onClick: () => setOpen(!open),
              }, usageIcon(), h('span', { className: 'rm-label' }, reading)),
              open && createPortal(
                h('div', { ref: panelRef, className: 'rm-panel', role: 'dialog', 'aria-label': t('usageTitle'), style: { positionAnchor: anchorName } },
                  h('div', { className: 'rm-title' },
                    h('span', { className: 'rm-title-label' }, usageIcon(), t('usageTitle')),
                    h('span', { className: 'rm-title-value' }, exact(usage.totalTokens))),
                  h('div', { className: 'rm-title-rule', 'aria-hidden': 'true' }),
                  h('dl', { className: 'rm-details', 'data-session-stats-usage': '' }, rows)),
                document.body)));
        }
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register(
          { name: 'conversation.composer.dock', id: 'usage', order: 1, priority: -10, locale: NS, inject: () => ({ hooks: { performanceUsage } }) },
          UnifiedUsagePill,
        ));
        // Dates follow the DSH UI language rather than the browser's.
        const formatDate = (date, options) => {
          try { return new Date(date).toLocaleDateString(ctx.locale.getSnapshot?.().active, options); }
          catch { return new Date(date).toLocaleDateString(undefined, options); }
        };
        await ctx.remote.$mount(UI_REMOTE);
        ctx.inject([`remote.${REMOTE_NAMESPACE}`], uiCtx => {
          const remote = uiCtx.remote[REMOTE_NAMESPACE];
          uiCtx.slots.inject('settings.section', () => uiCtx.slots.register({ name: 'settings.section', id: 'trae-integration', order: 21, label: () => t('nav'), locale: NS, inject: () => ({ remote, t, formatDate }) }, Panel));
          uiCtx.slots.inject('settings.models.provider-card', () => uiCtx.slots.register({ name: 'settings.models.provider-card', key: 'trae-integration', locale: NS }, () => h(Panel, { remote, t, formatDate })));
        });
      },
    };
  },
});
