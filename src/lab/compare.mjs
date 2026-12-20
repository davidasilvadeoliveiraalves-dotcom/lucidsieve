import fs from 'fs';
import os from 'os';
import path from 'path';
import { resolveLabConfig } from '../core/config.mjs';
import { loadLedger } from '../core/ledger.mjs';
import { pruneMessagesInPlace } from '../core/pruner.mjs';
import { estimateConversationTokens, estimateMessageTokens } from '../core/tokens.mjs';
import { handleToolCall } from '../mcp/server.mjs';
import { listVaultIndex } from '../core/vault.mjs';
import { estimateTimelineCost, resolveModelPricing } from './cost-model.mjs';
import { buildCustomStressTranscript } from './scenarios.mjs';

function buildCustomArmConfig(customConfig) {
  const { label: _ignoredLabel, ...cfgOverrides } = customConfig || {};
  if (cfgOverrides.frontierLogChars !== undefined) {
    const parsedFrontier = Number(cfgOverrides.frontierLogChars);
    if (Number.isFinite(parsedFrontier) && parsedFrontier >= 0) {
      cfgOverrides.frontierLogChars = parsedFrontier;
    } else {
      delete cfgOverrides.frontierLogChars;
    }
  }
  if (cfgOverrides.cacheRoiGate !== undefined) {
    cfgOverrides.cacheRoiGate = Boolean(cfgOverrides.cacheRoiGate);
  }
  return resolveLabConfig(cfgOverrides);
}

function extractConfigUsed(config = {}) {
  return {
    profile: config.profile,
    hotTurns: config.hotTurns,
    cacheEpochStep: config.cacheEpochStep,
    minEpochSavingsTokens: config.minEpochSavingsTokens,
    maxOldToolOutputChars: config.maxOldToolOutputChars,
    maxWriteInputChars: config.maxWriteInputChars,
    maxHotToolOutputChars: config.maxHotToolOutputChars,
    maxOldReasoningChars: config.maxOldReasoningChars,
    frontierLogChars: config.frontierLogChars,
    frontierNoiseClean: config.frontierNoiseClean,
    cacheRoiGate: config.cacheRoiGate,
    costAwarePruning: config.costAwarePruning,
    expectedTurns: config.expectedTurns,
    rewriteMargin: config.rewriteMargin,
    minEpochSavingsRatio: config.minEpochSavingsRatio,
    pressureBypassRatio: config.pressureBypassRatio,
  };
}

function runBaselineArm(sharedTranscript, rawBaselineTokens, modelId) {
  const timeline = [];
  let cumulativeRawTokens = 0;

  for (let i = 0; i < sharedTranscript.length; i++) {
    cumulativeRawTokens += estimateMessageTokens(sharedTranscript[i]);
    timeline.push({
      turn: i + 1,
      tokensAfter: cumulativeRawTokens,
      cumulativeRawTokens,
      epochAdvanced: false,
      prefixMutated: false,
      prunedParts: 0,
    });
  }

  const turnsCount = sharedTranscript.length;
  const finalTokens = timeline[timeline.length - 1]?.tokensAfter ?? rawBaselineTokens;
  const cost = estimateTimelineCost(timeline, modelId);

  return {
    id: 'baseline',
    label: 'Sem LucidSieve (Baseline)',
    finalTokens,
    tokensSaved: 0,
    reductionPct: 0,
    cacheEpochsAdvanced: 0,
    frozenTurns: turnsCount,
    freezeRatioPct: turnsCount > 0 ? 100 : 0,
    vaultRefs: 0,
    avgHookMs: 0,
    cost,
    timeline,
  };
}

// A separate what-if run adds one cached request with a real MCP page.
function sampleRecall(sessionId, dir, entry, length, timeline, modelId) {
  if (!entry || !Number.isInteger(length) || length < 1) return null;
  const tool = 'lucidsieve_vault_recall';
  const args = { session_id: sessionId, ref_id: entry.refId, offset: 0, length: Math.min(length, 48000) };
  const response = handleToolCall(tool, args, dir);
  if (response.isError) throw new Error(response.content[0].text);
  const tokens = estimateMessageTokens({
    role: 'tool', parts: [{ type: 'tool-result', toolName: tool, args, result: response.content[0].text }],
  });
  const last = timeline.at(-1);
  const withRecall = estimateTimelineCost([...timeline, {
    cumulativeRawTokens: last.cumulativeRawTokens,
    tokensAfter: last.tokensAfter + tokens,
    preservedPrefixTokens: last.tokensAfter,
  }], modelId);
  return { tokens, extraUsd: withRecall.perTurn.at(-1).optimizedTurnUsd, totalUsd: withRecall.optimizedUsd };
}

function runPrunerArm({ id, label, sharedTranscript, rawBaselineTokens, config, modelId, recallChars }) {
  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), `lucidsieve-compare-${id}-`));
  const sessionId = `lab-compare-${id}`;

  try {
    const clonedTranscript = structuredClone(sharedTranscript);
    const liveMessages = [];
    const timeline = [];
    const latencies = [];
    let cumulativeRawTokens = 0;
    let frozenTurns = 0;
    const dryRun = Boolean(config?.testMode?.enabled && config?.testMode?.dryRun);

    for (let i = 0; i < clonedTranscript.length; i++) {
      const msg = clonedTranscript[i];
      cumulativeRawTokens += estimateMessageTokens(msg);
      liveMessages.push(msg);

      const t0 = performance.now();
      const res = pruneMessagesInPlace(sessionId, liveMessages, config, sandboxDir, { dryRun, modelID: modelId });
      const elapsedMs = Number((performance.now() - t0).toFixed(2));
      latencies.push(elapsedMs);

      const epochAdvanced = Boolean(res.epochAdvanced);
      const prefixMutated = Boolean(res.prefixMutated);
      const prunedParts = Number(res.prunedParts) || 0;
      if (!prefixMutated) {
        frozenTurns++;
      }

      timeline.push({
        turn: i + 1,
        tokensAfter: res.estimatedTokensAfter,
        cumulativeRawTokens,
        epochAdvanced,
        prefixMutated,
        preservedPrefixTokens: res.preservedPrefixTokens,
        costDecision: res.costDecision,
        prunedParts,
      });
    }

    const turnsCount = clonedTranscript.length;
    const finalTokens = timeline[timeline.length - 1]?.tokensAfter ?? 0;
    const tokensSaved = Math.max(0, rawBaselineTokens - finalTokens);
    const reductionPct =
      rawBaselineTokens > 0 ? Number(((tokensSaved / rawBaselineTokens) * 100).toFixed(1)) : 0;

    const ledger = loadLedger(sessionId, sandboxDir);
    const vaultIndex = listVaultIndex(sessionId, sandboxDir);
    const cacheEpochsAdvanced =
      ledger.stats.cacheEpochsAdvanced || timeline.filter((row) => row.epochAdvanced).length;
    const freezeRatioPct =
      turnsCount > 0 ? Number(((frozenTurns / turnsCount) * 100).toFixed(1)) : 0;
    const avgHookMs =
      latencies.length > 0
        ? Number((latencies.reduce((sum, ms) => sum + ms, 0) / latencies.length).toFixed(2))
        : 0;
    const cost = estimateTimelineCost(timeline, modelId);

    return {
      id,
      label,
      configUsed: extractConfigUsed(config),
      recall: sampleRecall(sessionId, sandboxDir, vaultIndex[0], recallChars, timeline, modelId),
      finalTokens,
      tokensSaved,
      reductionPct,
      cacheEpochsAdvanced,
      frozenTurns,
      freezeRatioPct,
      vaultRefs: vaultIndex.length,
      avgHookMs,
      cost,
      timeline,
    };
  } finally {
    try {
      fs.rmSync(sandboxDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup
    }
  }
}

function selectWinner(arms) {
  if (!Array.isArray(arms) || arms.length === 0) return null;

  const ranked = [...arms].sort((a, b) => {
    const costDiff = (a.cost?.optimizedUsd ?? Infinity) - (b.cost?.optimizedUsd ?? Infinity);
    if (Math.abs(costDiff) > 0.00005) return costDiff;
    const tokenDiff = (a.finalTokens ?? Infinity) - (b.finalTokens ?? Infinity);
    if (tokenDiff !== 0) return tokenDiff;
    return (b.freezeRatioPct ?? 0) - (a.freezeRatioPct ?? 0);
  });

  const best = ranked[0];
  return {
    id: best.id,
    label: best.label,
    optimizedUsd: best.cost.optimizedUsd,
    savedUsd: best.cost.savedUsd,
    savingsPct: best.cost.savingsPct,
    finalTokens: best.finalTokens,
    reductionPct: best.reductionPct,
    cacheHitRatePct: best.cost.cacheHitRatePct,
  };
}

/**
 * Runs an isolated A/B/C (and optional custom D) comparison across identical
 * deep-cloned transcripts using real LucidSieve pruning and USD prompt-cache
 * cost modeling.
 *
 * @param {object} [options]
 * @param {number} [options.turns=18]
 * @param {number} [options.outputKb=6]
 * @param {string} [options.model='claude-sonnet-4']
 * @param {number} [options.recallChars=0] Optional single-page recall sensitivity check.
 * @param {object|null} [options.customConfig=null]
 * @param {Array<object>|{messages: Array<object>}|null} [options.transcript=null]
 */
export function runComparison(options = {}) {
  const {
    turns = 18,
    outputKb = 6,
    model = 'claude-sonnet-4',
    customConfig = null,
    recallChars = 0,
    transcript = null,
  } = options || {};

  const resolvedModel = resolveModelPricing(model);

  let sharedTranscript;
  if (Array.isArray(transcript)) {
    sharedTranscript = structuredClone(transcript);
  } else if (transcript && Array.isArray(transcript.messages)) {
    sharedTranscript = structuredClone(transcript.messages);
  } else {
    const generated = buildCustomStressTranscript('lab-compare', {
      turns,
      outputKb,
      model: resolvedModel.id,
    });
    sharedTranscript = generated.messages;
  }

  const rawBaselineTokens = estimateConversationTokens(sharedTranscript);
  const standardBase = resolveLabConfig();
  const acceleratedCfg = resolveLabConfig({ profile: 'accelerated' });

  const arms = [
    runBaselineArm(sharedTranscript, rawBaselineTokens, resolvedModel.id),
    runPrunerArm({
      id: 'standard',
      label: 'LucidSieve Padrão',
      sharedTranscript,
      rawBaselineTokens,
      config: standardBase,
      modelId: resolvedModel.id,
      recallChars,
    }),
    runPrunerArm({
      id: 'accelerated',
      label: 'LucidSieve Acelerado',
      sharedTranscript,
      rawBaselineTokens,
      config: acceleratedCfg,
      modelId: resolvedModel.id,
      recallChars,
    }),
  ];

  if (customConfig && typeof customConfig === 'object' && !Array.isArray(customConfig)) {
    arms.push(
      runPrunerArm({
        id: 'custom',
        label: typeof customConfig.label === 'string' && customConfig.label.trim()
          ? customConfig.label.trim()
          : 'LucidSieve Custom',
        sharedTranscript,
        rawBaselineTokens,
        config: buildCustomArmConfig(customConfig),
        modelId: resolvedModel.id,
        recallChars,
      }),
    );
  }

  const winner = selectWinner(arms);

  return {
    model: resolvedModel.id,
    turns: sharedTranscript.length,
    rawBaselineTokens,
    arms,
    winner,
  };
}
