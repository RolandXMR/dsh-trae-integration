import z from '@deepseek-ai/schemastery';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import { credentialKey } from '@deepseek-ai/dsh-credentials';
import { createAdapterClass } from './adapter.js';
import { metricsProjection } from './response-metrics.js';
import { reauthorizeBrowser } from './auth.js';
import { installUiRemote } from './ui-remote.js';
import { createBoundedAuxiliaryStream } from './auxiliary.js';
import { createUiController } from './ui-controller.js';
import { DEFAULTS, OWNER, PROVIDER, resolveOptions } from './options.js';
import { failure } from './process.js';

export const name = OWNER;
export const inject = ['llm', 'credentials', 'authorization', 'typert'];
export const Config = z.object({
  cliPath: z.string().default(DEFAULTS.cliPath),
  cliHome: z.string().default(DEFAULTS.cliHome),
  loginBaseURL: z.string().default(''),
  requestTimeoutMs: z.number().default(DEFAULTS.requestTimeoutMs),
  loginTimeoutMs: z.number().default(DEFAULTS.loginTimeoutMs),
  streamTimeoutMs: z.number().default(DEFAULTS.streamTimeoutMs),
  parkedTimeoutMs: z.number().default(DEFAULTS.parkedTimeoutMs),
  modelCacheMs: z.number().default(DEFAULTS.modelCacheMs),
  maxFrameBytes: z.number().default(DEFAULTS.maxFrameBytes),
  maxParkedRuns: z.number().default(DEFAULTS.maxParkedRuns),
  auxiliaryProvider: z.string().default(''),
  auxiliaryModel: z.string().default(''),
});

export function apply(ctx, config) {
  ctx.inject(['sessionProjections'], async scoped => { await scoped.sessionProjections.register(metricsProjection); });
  const options = resolveOptions(config);
  const key = credentialKey(name, PROVIDER);
  let signingIn = 0; // overlapping flows (Settings panel + Models page) must not clear each other's guard
  const Adapter = createAdapterClass(LlmAdapter);
  const adapter = new Adapter(options, async () => signingIn > 0 ? undefined : ctx.credentials.readRecord(key), {
    boundedAuxiliaryStream: createBoundedAuxiliaryStream(options, ctx.llm),
    resolveAttachments: () => ctx.get('attachments'),
    // A preset's isolated pruning service can differ from the Host realm visible through agent.ctx.
    pruneToolContent: (content, sessionId) => {
      const agent = ctx.get('agents')?.get(sessionId);
      if (!agent) return;
      const pruner = ctx.get('agentPresets')?.serviceFor(agent, 'toolResultPruner') ?? agent.ctx.get('toolResultPruner');
      return pruner?.pruneContent(content);
    },
  });
  ctx.effect(() => () => adapter.dispose());
  ctx.llm.registerAdapter([PROVIDER], adapter);
  ctx.llm.registerConfigurableProviders([{
    provider: PROVIDER,
    displayName: 'TRAE',
    settingsNs: ctx.fiber.entry?.options.id ?? name,
    settingsPath: [],
    nativeAuth: { env: [], oauth: true },
  }]);
  ctx.on('credentials/record-updated', changed => {
    if (changed !== key) return;
    adapter.invalidate(failure('TRAE authorization record changed.', 'AUTH_CHANGED', { origin: 'credential-update' })); ctx.emit('llm/models-updated', PROVIDER);
  });
  ctx.inject(['connection'], uiCtx => {
    const controller = createUiController({ authorization: ctx.authorization, credentials: ctx.credentials, key, options, adapter });
    uiCtx.effect(() => () => controller.dispose());
    installUiRemote(uiCtx, controller, () => ctx.emit('llm/models-updated', PROVIDER));
  });
  ctx.authorization.registerFlow({
    key,
    label: 'TRAE',
    methods: [{ id: 'browser', label: 'Sign in with TRAE in your browser' }],
    async run(session) {
      signingIn++; adapter.invalidate(failure('TRAE sign-in started.', 'AUTH_CHANGED', { origin: 'auth-flow-start' })); ctx.emit('llm/models-updated', PROVIDER);
      try {
        // Retire the old grant before CLI sign-in can replace its account.
        await reauthorizeBrowser(options, session, ctx.credentials, key);
      }
      finally { signingIn--; adapter.invalidate(failure('TRAE sign-in finished.', 'AUTH_CHANGED', { origin: 'auth-flow-end' })); ctx.emit('llm/models-updated', PROVIDER); }
    },
  });
}
