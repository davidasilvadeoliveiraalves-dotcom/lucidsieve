import { estimateTimelineCost, listPricingModels } from '../src/lab/cost-model.mjs';
import { runCustomReplay } from '../src/lab/replay.mjs';
import { buildCustomStressTranscript } from '../src/lab/scenarios.mjs';

const rows = [];
for (const { id: model } of listPricingModels()) {
  for (const outputKb of [2, 6, 16]) {
    const { messages } = buildCustomStressTranscript('lab-adaptive', { turns: 72, outputKb, model });
    const { timeline } = runCustomReplay({ messages, model, config: { profile: 'adaptive' } });
    for (const turns of [9, 18, 36, 72]) {
      const { baselineUsd, optimizedUsd, savingsPct } = estimateTimelineCost(timeline.slice(0, turns), model);
      rows.push({ model, outputKb, turns, baselineUsd, optimizedUsd, savingsPct });
    }
  }
}
console.log(JSON.stringify(rows, null, 2));
