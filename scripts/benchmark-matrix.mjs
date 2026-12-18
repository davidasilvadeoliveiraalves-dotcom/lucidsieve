import { runComparison } from '../src/lab/compare.mjs';
import { estimateTimelineCost } from '../src/lab/cost-model.mjs';

import { ACCELERATED_PRESET } from '../src/core/config.mjs';

const matrix = [];
for (const turns of [9,18,36,72]) {
  const {model, arms} = runComparison({ turns, outputKb: 6,
    customConfig: { label: 'Legacy gate', costAwarePruning: false } });
  arms[3].id = 'standard-legacy';
  for (const customConfig of [{ ...ACCELERATED_PRESET, costAwarePruning: false }, { profile: 'adaptive' }]) {
    const arm = runComparison({ turns, outputKb: 6, customConfig }).arms[3];
    arm.id = customConfig.profile || 'accelerated-legacy';
    arms.push(arm);
  }
  for (const arm of arms) {
    const binary = estimateTimelineCost(arm.timeline.map(({preservedPrefixTokens, ...rest}) => rest), model);
    matrix.push({ turns, model, arm: arm.id, finalTokens: arm.finalTokens,
      binaryUsd: binary.optimizedUsd, partialUsd: arm.cost.optimizedUsd,
      savingsPct: arm.cost.savingsPct, hitPct: arm.cost.cacheHitRatePct,
      hookMs: arm.avgHookMs, epochs: arm.cacheEpochsAdvanced });
  }
}
console.log(JSON.stringify(matrix,null,2));
