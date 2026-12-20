import fs from 'fs';
import os from 'os';
import path from 'path';
import { ACCELERATED_PRESET, DEFAULT_CONFIG, PERFORMANCE_PRESET, resolveProfile } from '../core/config.mjs';
import { pruneMessagesInPlace } from '../core/pruner.mjs';
import { estimateConversationTokens, estimateMessageTokens } from '../core/tokens.mjs';
import { listVaultIndex } from '../core/vault.mjs';
import { estimateTimelineCost, resolveModelPricing } from './cost-model.mjs';
import { buildCustomStressTranscript } from './scenarios.mjs';

export const VERSION_PROFILES = Object.freeze([
  {
    id: 'baseline',
    version: '0.0.0',
    label: 'Sem LucidSieve',
    focus: 'Baseline bruto',
    summary: 'Histórico bruto sem nenhuma limpeza nem Vault.',
    config: null,
  },
  {
    id: 'v1',
    version: 'v1.0.0',
    label: 'v1.0 Epoch Básico',
    focus: 'Regras 1–5',
    summary: 'Dedup, superseded-read, resolved-error, oversized-output e imagens base64 fora da Hot Window.',
    config: {
      ...DEFAULT_CONFIG,
      profile: 'v1',
      hotTurns: 6,
      cacheEpochStep: 4,
      minEpochSavingsTokens: 6000,
      maxOldToolOutputChars: 1800,
      maxWriteInputChars: 999999,
      maxHotToolOutputChars: 0,
      maxOldReasoningChars: 0,
      frontierNoiseClean: false,
      frontierLogChars: 0,
      cacheRoiGate: false,
      adaptiveSmallWindow: false,
      testMode: { enabled: false, dryRun: false, trace: false, preset: 'none' },
    },
  },
  {
    id: 'v2',
    version: 'v2.0.0',
    label: 'v2.0 Cache-Profitable',
    focus: 'Regras 6–7 + ROI',
    summary: 'Adiciona poda de write inputs (Rule 6), hot-soft-trim (Rule 7), Frontier Distillation e Cache-ROI Gate.',
    config: {
      ...DEFAULT_CONFIG,
      profile: 'v2',
      hotTurns: 6,
      cacheEpochStep: 4,
      minEpochSavingsTokens: 6000,
      maxOldToolOutputChars: 1800,
      maxWriteInputChars: 1800,
      maxHotToolOutputChars: 12000,
      maxOldReasoningChars: 0,
      frontierNoiseClean: true,
      frontierLogChars: 4200,
      cacheRoiGate: true,
      minEpochSavingsRatio: 0.28,
      pressureBypassRatio: 0.45,
      adaptiveSmallWindow: false,
      testMode: { enabled: false, dryRun: false, trace: false, preset: 'none' },
    },
  },
  {
    id: 'v3',
    version: 'v3.0.0',
    label: 'v3.0 Signal & Freeze',
    focus: 'Freeze + Rule 8',
    summary: 'Prefixo congelado entre epochs, Rule 2 por faixa de linhas, Rule 8 (reasoning) e destiladores estruturais.',
    config: {
      ...DEFAULT_CONFIG,
      profile: 'v3-balanced',
      hotTurns: 6,
      cacheEpochStep: 4,
      minEpochSavingsTokens: 6000,
      maxOldToolOutputChars: 1800,
      maxWriteInputChars: 1800,
      maxHotToolOutputChars: 12000,
      maxOldReasoningChars: 1200,
      frontierNoiseClean: true,
      frontierLogChars: 4200,
      cacheRoiGate: true,
      minEpochSavingsRatio: 0.28,
      pressureBypassRatio: 0.45,
      adaptiveSmallWindow: true,
      testMode: { enabled: false, dryRun: false, trace: false, preset: 'none' },
    },
  },
  {
    id: 'v3-performance',
    version: 'v3.1.0',
    label: 'v3.1 AI-First Perf',
    focus: 'Preservação',
    summary: 'Janela de 8 mensagens, sem cortar logs frescos nem reasoning, limpando só context rot.',
    config: {
      ...DEFAULT_CONFIG,
      ...PERFORMANCE_PRESET,
      costAwarePruning: false, // Historical v3.1 behavior
      compaction: {
        ...DEFAULT_CONFIG.compaction,
        ...PERFORMANCE_PRESET.compaction,
      },
      testMode: { enabled: false, dryRun: false, trace: false, preset: 'none' },
    },
  },
  {
    id: 'v3-accelerated',
    version: 'v3.1.0-eco',
    label: 'v3.1 Economia Máx',
    focus: 'Menor custo USD',
    summary: 'Preset agressivo (hotTurns=2, cacheEpochStep=2) focado em máxima economia de tokens e USD.',
    config: {
      ...DEFAULT_CONFIG,
      ...ACCELERATED_PRESET,
      profile: 'accelerated',
      compaction: {
        ...DEFAULT_CONFIG.compaction,
        ...ACCELERATED_PRESET.compaction,
      },
      testMode: { enabled: true, dryRun: false, trace: false, preset: 'accelerated' },
    },
  },
  {
    id: 'v5-performance',
    version: 'v5.1.0',
    label: 'v5.1 Performance',
    focus: 'Previsão fixa',
    summary: 'Protege oito mensagens recentes e estima dez leituras futuras do cache.',
    config: resolveProfile({ profile: 'performance' }),
  },
  {
    id: 'v6-adaptive',
    version: 'v6.0.0',
    label: 'v6.0 Adaptativo',
    focus: 'Previsão adaptativa',
    summary: 'Resume logs na chegada e escolhe o trecho a reescrever pelo custo do cache e das recuperações recentes.',
    config: resolveProfile({ profile: 'adaptive' }),
  },
]);

function simulateBaselineVersion(profile, sharedTranscript, rawBaselineTokens, modelId) {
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
    id: profile.id,
    version: profile.version,
    label: profile.label,
    focus: profile.focus,
    summary: profile.summary,
    finalTokens,
    tokensSaved: 0,
    reductionPct: 0,
    cacheEpochsAdvanced: 0,
    frozenTurns: turnsCount,
    freezeRatioPct: turnsCount > 0 ? 100 : 0,
    vaultRefs: 0,
    avgHookMs: 0,
    rulesFired: [],
    cost,
    timeline,
  };
}

function simulateProfileVersion(profile, sharedTranscript, rawBaselineTokens, modelId) {
  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), `lucidsieve-ver-${profile.id}-`));
  const sessionId = `lab-ver-${profile.id}`;

  try {
    const cloned = structuredClone(sharedTranscript);
    const liveMessages = [];
    const timeline = [];
    const latencies = [];
    const rulesSet = new Set();
    let cumulativeRawTokens = 0;
    let frozenTurns = 0;
    let epochsCount = 0;

    for (let i = 0; i < cloned.length; i++) {
      const msg = cloned[i];
      cumulativeRawTokens += estimateMessageTokens(msg);
      liveMessages.push(msg);

      const t0 = performance.now();
      const res = pruneMessagesInPlace(sessionId, liveMessages, profile.config, sandboxDir, { dryRun: false, modelID: modelId });
      const elapsedMs = Number((performance.now() - t0).toFixed(2));
      latencies.push(elapsedMs);

      if (res.epochAdvanced) epochsCount++;
      if (!res.prefixMutated) frozenTurns++;
      for (const d of res.details || []) {
        if (d.rule) rulesSet.add(d.rule);
      }

      timeline.push({
        turn: i + 1,
        tokensAfter: res.estimatedTokensAfter,
        cumulativeRawTokens,
        epochAdvanced: Boolean(res.epochAdvanced),
        prefixMutated: Boolean(res.prefixMutated),
        preservedPrefixTokens: res.preservedPrefixTokens,
        costDecision: res.costDecision,
        prunedParts: Number(res.prunedParts) || 0,
      });
    }

    const turnsCount = cloned.length;
    const finalTokens = timeline[timeline.length - 1]?.tokensAfter ?? 0;
    const tokensSaved = Math.max(0, rawBaselineTokens - finalTokens);
    const reductionPct =
      rawBaselineTokens > 0 ? Number(((tokensSaved / rawBaselineTokens) * 100).toFixed(1)) : 0;
    const vaultIndex = listVaultIndex(sessionId, sandboxDir);
    const freezeRatioPct =
      turnsCount > 0 ? Number(((frozenTurns / turnsCount) * 100).toFixed(1)) : 0;
    const avgHookMs =
      latencies.length > 0
        ? Number((latencies.reduce((sum, ms) => sum + ms, 0) / latencies.length).toFixed(2))
        : 0;
    const cost = estimateTimelineCost(timeline, modelId);

    return {
      id: profile.id,
      version: profile.version,
      label: profile.label,
      focus: profile.focus,
      summary: profile.summary,
      finalTokens,
      tokensSaved,
      reductionPct,
      cacheEpochsAdvanced: epochsCount,
      frozenTurns,
      freezeRatioPct,
      vaultRefs: vaultIndex.length,
      avgHookMs,
      rulesFired: [...rulesSet],
      cost,
      timeline,
    };
  } finally {
    try {
      fs.rmSync(sandboxDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }
}

/**
 * Simulates LucidSieve's version evolution side-by-side on identical transcripts.
 */
export function runVersionSimulation(options = {}) {
  const {
    turns = 24,
    outputKb = 8,
    model = 'claude-sonnet-4',
    transcript = null,
  } = options || {};

  const resolvedModel = resolveModelPricing(model);

  let sharedTranscript;
  if (Array.isArray(transcript)) {
    sharedTranscript = structuredClone(transcript);
  } else if (transcript && Array.isArray(transcript.messages)) {
    sharedTranscript = structuredClone(transcript.messages);
  } else {
    const generated = buildCustomStressTranscript('lab-versions', {
      turns,
      outputKb,
      model: resolvedModel.id,
    });
    sharedTranscript = generated.messages;
  }

  const rawBaselineTokens = estimateConversationTokens(sharedTranscript);
  const versions = VERSION_PROFILES.map((profile) =>
    profile.config === null
      ? simulateBaselineVersion(profile, sharedTranscript, rawBaselineTokens, resolvedModel.id)
      : simulateProfileVersion(profile, sharedTranscript, rawBaselineTokens, resolvedModel.id),
  );

  const nonBaseline = versions.filter((v) => v.id !== 'baseline');
  const cheapest = [...nonBaseline].sort(
    (a, b) => (a.cost?.optimizedUsd ?? Infinity) - (b.cost?.optimizedUsd ?? Infinity),
  )[0];
  const perf = versions.find((v) => v.id === 'v3-performance') || nonBaseline[0];

  return {
    model: resolvedModel.id,
    modelLabel: resolvedModel.label,
    turns: sharedTranscript.length,
    rawBaselineTokens,
    versions,
    bestCost: cheapest
      ? {
          id: cheapest.id,
          version: cheapest.version,
          label: cheapest.label,
          optimizedUsd: cheapest.cost.optimizedUsd,
          savedUsd: cheapest.cost.savedUsd,
          savingsPct: cheapest.cost.savingsPct,
          finalTokens: cheapest.finalTokens,
          reductionPct: cheapest.reductionPct,
        }
      : null,
    bestQuality: perf
      ? {
          id: perf.id,
          version: perf.version,
          label: perf.label,
          finalTokens: perf.finalTokens,
          reductionPct: perf.reductionPct,
          freezeRatioPct: perf.freezeRatioPct,
          cacheHitRatePct: perf.cost.cacheHitRatePct,
          vaultRefs: perf.vaultRefs,
          note: 'Referência fixa para preservação de contexto. O simulador não mede a qualidade das respostas.',
        }
      : null,
  };
}
