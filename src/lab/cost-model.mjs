/**
 * USD Cost & Prompt-Cache Simulator for the LucidSieve Test Lab.
 *
 * Models real prompt-caching economics:
 * - Frozen prefix turns pay cheap cache-read rates on previously cached history
 *   and cache-write rates only on newly appended delta tokens.
 * - Epoch-advancing / mutating turns invalidate the cached prefix and pay
 *   cache-write rates on the full post-prune history, faithfully exposing
 *   any over-pruning cache-invalidation penalty.
 */

export const MODEL_PRICING = Object.freeze({
  'claude-sonnet-4': Object.freeze({
    label: 'Claude Sonnet 4',
    inputPer1M: 3.00,
    cacheWritePer1M: 3.75,
    cacheReadPer1M: 0.30,
    contextLimit: 200000,
  }),
  'claude-opus-4': Object.freeze({
    label: 'Claude Opus 4',
    inputPer1M: 15.00,
    cacheWritePer1M: 18.75,
    cacheReadPer1M: 1.50,
    contextLimit: 200000,
  }),
  'gemini-2.5-pro': Object.freeze({
    label: 'Gemini 2.5 / 3 Pro',
    inputPer1M: 1.25,
    cacheWritePer1M: 1.25,
    cacheReadPer1M: 0.31,
    contextLimit: 1000000,
  }),
  'gpt-5': Object.freeze({
    label: 'GPT-5',
    inputPer1M: 1.25,
    cacheWritePer1M: 1.25,
    cacheReadPer1M: 0.125,
    contextLimit: 272000,
  }),
  'gpt-4o': Object.freeze({
    label: 'GPT-4o',
    inputPer1M: 2.50,
    cacheWritePer1M: 2.50,
    cacheReadPer1M: 1.25,
    contextLimit: 128000,
  }),
  'deepseek-r1': Object.freeze({
    label: 'DeepSeek R1/V3',
    inputPer1M: 0.55,
    cacheWritePer1M: 0.55,
    cacheReadPer1M: 0.14,
    contextLimit: 128000,
  }),
});

const DEFAULT_MODEL_ID = 'claude-sonnet-4';

const MODEL_FALLBACK_PATTERNS = [
  [/claude[-_ ]?opus|opus[-_ ]?(?:4|3)/i, 'claude-opus-4'],
  [/claude[-_ ]?sonnet|sonnet|claude/i, 'claude-sonnet-4'],
  [/gemini/i, 'gemini-2.5-pro'],
  [/gpt[-_ ]?5/i, 'gpt-5'],
  [/gpt[-_ ]?4o|gpt[-_ ]?4/i, 'gpt-4o'],
  [/deepseek/i, 'deepseek-r1'],
];

function roundTo(value, decimals) {
  const factor = 10 ** decimals;
  return Math.round((Number(value) || 0) * factor) / factor;
}

function toNonNegativeTokens(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Returns all supported pricing models as an array of `{ id, ...pricing }`.
 */
export function listPricingModels() {
  return Object.entries(MODEL_PRICING).map(([id, pricing]) => ({
    id,
    ...pricing,
  }));
}

/**
 * Resolves pricing metadata for a given model identifier using exact key lookup
 * first, then regex fallbacks, defaulting to `claude-sonnet-4`.
 */
export function resolveModelPricing(modelId) {
  const raw = typeof modelId === 'string' ? modelId.trim() : '';
  if (raw) {
    const exactKey = raw.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(MODEL_PRICING, exactKey)) {
      return { id: exactKey, ...MODEL_PRICING[exactKey] };
    }
    for (const [pattern, targetId] of MODEL_FALLBACK_PATTERNS) {
      if (pattern.test(raw)) {
        return { id: targetId, ...MODEL_PRICING[targetId] };
      }
    }
  }
  return { id: DEFAULT_MODEL_ID, ...MODEL_PRICING[DEFAULT_MODEL_ID] };
}

/**
 * Simulates turn-by-turn USD input + prompt-cache costs for both:
 * - Baseline (no LucidSieve pruning, ideal prefix caching on cumulative raw history)
 * - Optimized (LucidSieve with cache-hit on frozen turns and cache-write rewrite on mutated turns)
 *
 * @param {Array<object>} timeline
 * @param {string} [modelId='claude-sonnet-4']
 */
export function estimateTimelineCost(timeline, modelId = DEFAULT_MODEL_ID) {
  const resolved = resolveModelPricing(modelId);
  const pricing = {
    label: resolved.label,
    inputPer1M: resolved.inputPer1M,
    cacheWritePer1M: resolved.cacheWritePer1M,
    cacheReadPer1M: resolved.cacheReadPer1M,
    contextLimit: resolved.contextLimit,
  };

  if (!Array.isArray(timeline) || timeline.length === 0) {
    return {
      modelId: resolved.id,
      modelLabel: resolved.label,
      pricing,
      baselineUsd: 0,
      optimizedUsd: 0,
      savedUsd: 0,
      savingsPct: 0,
      baselineInputTokens: 0,
      optimizedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheHitRatePct: 0,
      perTurn: [],
    };
  }

  let totalBaselineUsd = 0;
  let totalOptimizedUsd = 0;
  let baselineInputTokens = 0;
  let optimizedInputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;

  let prevRawTokens = 0;
  let prevAfterTokens = 0;
  const perTurn = [];

  for (let i = 0; i < timeline.length; i++) {
    const item = timeline[i] || {};
    const turn = Number.isFinite(Number(item.turn)) ? Number(item.turn) : i + 1;
    const rawTokens = toNonNegativeTokens(
      item.cumulativeRawTokens ?? item.tokensBefore ?? item.tokensAfter ?? 0,
    );
    const afterTokens = toNonNegativeTokens(item.tokensAfter ?? rawTokens);
    const epochAdvanced = Boolean(item.epochAdvanced);
    const prunedParts = toNonNegativeTokens(item.prunedParts);

    baselineInputTokens += rawTokens;
    optimizedInputTokens += afterTokens;

    // 1. Baseline (unpruned history with ideal prefix caching)
    let baselineTurnUsd;
    if (i === 0) {
      baselineTurnUsd = (rawTokens * pricing.cacheWritePer1M) / 1_000_000;
    } else {
      const baseRead = Math.min(prevRawTokens, rawTokens);
      const baseWrite = Math.max(0, rawTokens - baseRead);
      baselineTurnUsd =
        (baseRead * pricing.cacheReadPer1M + baseWrite * pricing.cacheWritePer1M) / 1_000_000;
    }

    // 2. With LucidSieve (prefix frozen => cache hit; mutated => full cache rewrite)
    let optimizedTurnUsd;
    let cacheHit = false;
    if (i === 0) {
      cacheWriteTokens += afterTokens;
      optimizedTurnUsd = (afterTokens * pricing.cacheWritePer1M) / 1_000_000;
      cacheHit = false;
    } else {
      const prefixInvalidated = item.prefixMutated !== undefined ? Boolean(item.prefixMutated) : (epochAdvanced || prunedParts > 0);
      if (!prefixInvalidated) {
        const optRead = Math.min(prevAfterTokens, afterTokens);
        const optWrite = Math.max(0, afterTokens - optRead);
        cacheReadTokens += optRead;
        cacheWriteTokens += optWrite;
        optimizedTurnUsd =
          (optRead * pricing.cacheReadPer1M + optWrite * pricing.cacheWritePer1M) / 1_000_000;
        cacheHit = optRead > 0;
      } else {
        cacheWriteTokens += afterTokens;
        optimizedTurnUsd = (afterTokens * pricing.cacheWritePer1M) / 1_000_000;
        cacheHit = false;
      }
    }

    totalBaselineUsd += baselineTurnUsd;
    totalOptimizedUsd += optimizedTurnUsd;

    perTurn.push({
      turn,
      baselineTurnUsd: roundTo(baselineTurnUsd, 6),
      optimizedTurnUsd: roundTo(optimizedTurnUsd, 6),
      cacheHit,
    });

    prevRawTokens = rawTokens;
    prevAfterTokens = afterTokens;
  }

  const baselineUsd = roundTo(totalBaselineUsd, 4);
  const optimizedUsd = roundTo(totalOptimizedUsd, 4);
  const savedUsd = roundTo(baselineUsd - optimizedUsd, 4);
  const savingsPct =
    totalBaselineUsd > 0
      ? roundTo(((totalBaselineUsd - totalOptimizedUsd) / totalBaselineUsd) * 100, 1)
      : 0;

  const totalCacheTokens = cacheReadTokens + cacheWriteTokens;
  const cacheHitRatePct =
    totalCacheTokens > 0 ? roundTo((cacheReadTokens / totalCacheTokens) * 100, 1) : 0;

  return {
    modelId: resolved.id,
    modelLabel: resolved.label,
    pricing,
    baselineUsd,
    optimizedUsd,
    savedUsd,
    savingsPct,
    baselineInputTokens,
    optimizedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheHitRatePct,
    perTurn,
  };
}
