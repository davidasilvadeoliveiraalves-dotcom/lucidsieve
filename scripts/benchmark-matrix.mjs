import { runComparison } from '../src/lab/compare.mjs';
import { estimateTimelineCost } from '../src/lab/cost-model.mjs';

const matrix = [];
for (const turns of [9, 18, 36, 72]) {
  const options = { turns, outputKb: 6, recallChars: 1024 };
  const { model, arms } = runComparison({ ...options, customConfig: { profile: 'performance' } });
  arms[3].id = 'performance';
  for (const profile of ['performance', 'accelerated']) {
    const customConfig = { profile, costAwarePruning: false };
    const arm = runComparison({ ...options, customConfig }).arms[3];
    arm.id = profile + '-legacy';
    arms.push(arm);
  }
  for (const arm of arms) {
    const binary = estimateTimelineCost(arm.timeline.map(({ preservedPrefixTokens, ...rest }) => rest), model);
    matrix.push({
      turns, model, arm: arm.id, profile: arm.configUsed?.profile ?? null,
      finalTokens: arm.finalTokens, binaryUsd: binary.optimizedUsd, partialUsd: arm.cost.optimizedUsd,
      savingsPct: arm.cost.savingsPct, hitPct: arm.cost.cacheHitRatePct,
      hookMs: arm.avgHookMs, epochs: arm.cacheEpochsAdvanced,
      firstEpoch: arm.timeline.find(row => row.epochAdvanced)?.turn ?? null,
      recallTokens: arm.recall?.tokens ?? 0, withRecallUsd: arm.recall?.totalUsd ?? arm.cost.optimizedUsd,
    });
  }
}
console.log(JSON.stringify(matrix, null, 2));
