const metricsKey = 'traeResponseMetrics';

const count = value => Number.isSafeInteger(value) && value >= 0;

export function readContext(value) {
  if (count(value?.used) && count(value?.size) && value.size > 0) return { used: value.used, size: value.size };
}

export function readUsage(value) {
  const { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens, totalTokens } = value ?? {};
  if (!count(inputTokens) || !count(outputTokens) || !count(inputTokens + outputTokens)) return;
  const read = cachedReadTokens ?? 0;
  const write = cachedWriteTokens ?? 0;
  if (!count(read) || !count(write) || read + write > inputTokens) return;
  return {
    inputTokens: inputTokens - read - write, outputTokens,
    ...(cachedReadTokens == null ? {} : { cacheReadTokens: read }),
    ...(cachedWriteTokens == null ? {} : { cacheWriteTokens: write }),
    ...(count(thoughtTokens) && thoughtTokens <= outputTokens ? { reasoningTokens: thoughtTokens } : {}),
    ...(totalTokens === inputTokens + outputTokens ? { totalTokens } : {}),
  };
}

/** Check native scope even if no DSH tool was handed off. */
export function isSingleRequest(result) {
  const ledger = result?._meta?.['_trae/tokenUsage'];
  if (ledger === undefined) return true; // Older ACP results do not expose native request scope.
  const turn = readUsage(ledger?.turn);
  const last = readUsage(ledger?.last);
  return turn !== undefined && last !== undefined && JSON.stringify(turn) === JSON.stringify(last);
}

export function turnMetrics(usage) {
  if (!usage) return null;
  return {
    input: usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0),
    output: usage.outputTokens,
    cacheRead: usage.cacheReadTokens ?? null,
    cacheWrite: usage.cacheWriteTokens ?? 0,
  };
}

/** A missing constituent makes the exact transfer total unavailable. */
export function addTurnMetrics(before, after) {
  if (before === null || after === null) return null;
  if (before === undefined) return after;
  const input = before.input + after.input;
  const output = before.output + after.output;
  if (!count(input + output)) return null;
  const cacheRead = before.cacheRead === null || after.cacheRead === null ? null : before.cacheRead + after.cacheRead;
  const cacheWrite = (before.cacheWrite ?? 0) + (after.cacheWrite ?? 0);
  if (!count(cacheWrite) || cacheWrite > input) return null;
  return { input, output, cacheRead, cacheWrite };
}

/** The part of a native turn one forwarded sample does not describe; null when the sample is not a part of it. */
function subtractTurnMetrics(total, part) {
  if (part.input > total.input || part.output > total.output || part.cacheWrite > total.cacheWrite
      || (part.cacheRead !== null && total.cacheRead !== null && part.cacheRead > total.cacheRead)) return null;
  const input = total.input - part.input; const output = total.output - part.output;
  if (input + output === 0) return undefined;
  const cacheRead = total.cacheRead === null || part.cacheRead === null ? null : total.cacheRead - part.cacheRead;
  return { input, output, cacheRead, cacheWrite: total.cacheWrite - part.cacheWrite };
}

/**
 * Split a native turn into the one sample the host's usage slot may describe and the withheld
 * remainder. The final native request is one real model call whose prompt is the context the next
 * request sees, so it anchors DSH pressure and occupancy like a single-request sample.
 */
export function splitTurnMetrics(total, last) {
  const sample = readUsage(last);
  if (!sample) return { withheld: total };
  if (total === undefined || total === null) return { sample, withheld: total };
  const withheld = subtractTurnMetrics(total, turnMetrics(sample));
  return withheld === null ? { withheld: total } : { sample, withheld };
}

export function metricsReplayState(turn, context) {
  return turn || context ? {
    response: {
      [metricsKey]: {
        ...(turn ? { turn } : {}),
        ...(context ? { context } : {}),
      },
    },
  } : undefined;
}

const empty = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, knownCacheInput: 0, context: null };
const schema = { parse(value) {
  if (![value?.input, value?.output, value?.cacheRead, value?.cacheWrite, value?.knownCacheInput].every(count)
      || value.cacheRead > value.knownCacheInput || value.knownCacheInput > value.input
      || value.cacheRead + value.cacheWrite > value.input
      || (value.context !== null && !readContext(value.context))) {
    throw new TypeError('Invalid trae-cn-enterprise response metrics.');
  }
  return value;
} };

/** Only add totals that were withheld from the host's single-request usage slot. */
export const metricsProjection = {
  key: metricsKey,
  stateVersion: 2,
  stateSchema: schema,
  init: () => empty,
  apply(state, event) {
    if (event.type === 'compaction/end' || event.type === 'model/selection'
        || (event.type === 'request/context' && event.data.provider !== 'trae-cn-enterprise')) {
      return state.context ? { ...state, context: null } : state;
    }
    if (event.type !== 'assistant/message' || event.data.interrupted) return state;
    const source = event.data.message?.source;
    if (source?.provider !== 'trae-cn-enterprise') return state.context ? { ...state, context: null } : state;
    const sample = source.replayState?.response?.[metricsKey];
    const turn = sample?.turn;
    let next = state;
    const cacheWrite = turn?.cacheWrite ?? 0;
    if ([turn?.input, turn?.output].every(count)
        && (turn.cacheRead === null || (count(turn.cacheRead) && turn.cacheRead <= turn.input))
        && count(cacheWrite) && cacheWrite <= turn.input
        && (turn.cacheRead ?? 0) + cacheWrite <= turn.input
        && count(state.input + turn.input + state.output + turn.output)) {
      next = {
        ...state,
        input: state.input + turn.input,
        output: state.output + turn.output,
        cacheRead: state.cacheRead + (turn.cacheRead ?? 0),
        cacheWrite: state.cacheWrite + cacheWrite,
        knownCacheInput: state.knownCacheInput + (turn.cacheRead === null ? 0 : turn.input),
      };
    }
    const context = readContext(sample?.context);
    if (context && (context.used !== state.context?.used || context.size !== state.context?.size)) {
      next = { ...next, context };
    }
    return next;
  },
  wire: { viewSchema: schema, view: state => state, summary: false },
};
