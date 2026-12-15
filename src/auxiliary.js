import { failure } from './process.js';
import { PROVIDER } from './options.js';

/** Opt-in routing for DSH's bounded auxiliary calls; never drop a requested token cap. */
export function createBoundedAuxiliaryStream(options, llm) {
  if (!options.auxiliaryProvider || !options.auxiliaryModel) return undefined;
  return async function* boundedAuxiliaryStream(request) {
    if (!['session-title', 'compaction'].includes(request.purpose) || !Number.isSafeInteger(request.maxTokens) || request.maxTokens <= 0) {
      throw failure('Explicit auxiliary routing is limited to bounded DSH title and compaction calls.', 'UNSUPPORTED_OPTION');
    }
    request.signal?.throwIfAborted();
    const config = { provider: options.auxiliaryProvider, model: options.auxiliaryModel, maxTokens: request.maxTokens };
    for (const key of ['temperature', 'stop', 'reasoningEffort']) if (request[key] !== undefined) config[key] = request[key];
    const call = await llm.prepareCall(config, request.signal);
    request.signal?.throwIfAborted();
    if (call.config.provider !== config.provider || call.config.model !== config.model || call.config.maxTokens !== request.maxTokens) {
      throw failure('The configured auxiliary provider did not preserve the requested output cap and route.', 'INVALID_PREPARED_CALL');
    }
    // A detached request keeps the logged source unchanged and carries the
    // configured upstream route to DSH's normal prepared-call/stream boundary.
    yield* call.stream({ ...request, ...call.config });
  };
}
