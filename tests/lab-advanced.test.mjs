import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { recallFromVault } from '../src/core/vault.mjs';
import { runComparison } from '../src/lab/compare.mjs';
import {
  estimateTimelineCost,
  listPricingModels,
  MODEL_PRICING,
  resolveModelPricing,
} from '../src/lab/cost-model.mjs';
import {
  cleanupReplaySandbox,
  normalizeReplayMessages,
  runCustomReplay,
} from '../src/lab/replay.mjs';
import {
  buildFullLifecycleTranscript,
  makeHugeBuildLog,
  makeLargeCodeFile,
  makeNoisyErrorLog,
} from '../src/lab/scenarios.mjs';

describe('src/lab/cost-model.mjs', () => {
  it('exposes all expected pricing models and resolves exact, regex, and default models', () => {
    const models = listPricingModels();
    assert.equal(models.length, 6);
    assert.deepEqual(
      models.map((m) => m.id),
      ['claude-sonnet-4', 'claude-opus-4', 'gemini-2.5-pro', 'gpt-5', 'gpt-4o', 'deepseek-r1'],
    );
    assert.equal(MODEL_PRICING['claude-sonnet-4'].cacheWritePer1M, 3.75);
    assert.equal(MODEL_PRICING['claude-opus-4'].inputPer1M, 15.0);
    assert.equal(MODEL_PRICING['gpt-5'].cacheReadPer1M, 0.125);

    // Exact match
    assert.equal(resolveModelPricing('gpt-4o').id, 'gpt-4o');
    assert.equal(resolveModelPricing('deepseek-r1').label, 'DeepSeek R1/V3');

    // Regex fallbacks
    assert.equal(resolveModelPricing('anthropic/claude-opus-4-20250514').id, 'claude-opus-4');
    assert.equal(resolveModelPricing('claude-3-7-sonnet').id, 'claude-sonnet-4');
    assert.equal(resolveModelPricing('gemini-3-pro-preview').id, 'gemini-2.5-pro');
    assert.equal(resolveModelPricing('openai/gpt-5-codex').id, 'gpt-5');
    assert.equal(resolveModelPricing('gpt-4o-mini').id, 'gpt-4o');
    assert.equal(resolveModelPricing('deepseek-v3').id, 'deepseek-r1');

    // Unknown falls back to claude-sonnet-4
    assert.equal(resolveModelPricing('some-unknown-model-xyz').id, 'claude-sonnet-4');
    assert.equal(resolveModelPricing(null).id, 'claude-sonnet-4');
  });

  it('computes positive USD savings on epoch-stable pruning with high cache hit rate', () => {
    // 20 turns: raw grows 10,000 tokens per turn (10k -> 200k).
    // LucidSieve prunes strongly only on turn 6 and turn 13, keeping all other turns 100% frozen.
    const timeline = [];
    let currentOpt = 0;
    for (let t = 1; t <= 20; t++) {
      const raw = t * 10000;
      const isEpoch = t === 6 || t === 13;
      if (isEpoch) {
        currentOpt = 15000; // heavy epoch prune down to hot window
      } else {
        currentOpt += 10000;
      }
      timeline.push({
        turn: t,
        cumulativeRawTokens: raw,
        tokensAfter: currentOpt,
        epochAdvanced: isEpoch,
        prunedParts: isEpoch ? 5 : 0,
      });
    }

    const cost = estimateTimelineCost(timeline, 'claude-sonnet-4');
    assert.equal(cost.modelId, 'claude-sonnet-4');
    assert.equal(cost.perTurn.length, 20);
    assert.ok(cost.baselineUsd > 0, `expected baselineUsd > 0, got ${cost.baselineUsd}`);
    assert.ok(cost.optimizedUsd < cost.baselineUsd, `expected optimizedUsd (${cost.optimizedUsd}) < baselineUsd (${cost.baselineUsd})`);
    assert.ok(cost.savedUsd > 0, `expected savedUsd > 0, got ${cost.savedUsd}`);
    assert.ok(cost.savingsPct > 0, `expected savingsPct > 0, got ${cost.savingsPct}`);
    assert.ok(cost.cacheHitRatePct > 50, `expected high cacheHitRatePct, got ${cost.cacheHitRatePct}`);
    assert.equal(cost.perTurn[5].cacheHit, false); // turn 6 epoch advance
    assert.equal(cost.perTurn[6].cacheHit, true); // turn 7 frozen prefix
  });

  it('surfaces negative savings (cache-invalidation penalty) when every turn mutates the prefix', () => {
    // Over-pruning anti-pattern: every single turn mutates the prefix while only shaving 500 tokens.
    const timeline = [];
    for (let t = 1; t <= 16; t++) {
      const raw = t * 5000;
      timeline.push({
        turn: t,
        cumulativeRawTokens: raw,
        tokensAfter: Math.max(1000, raw - 500),
        epochAdvanced: true,
        prunedParts: 1,
      });
    }

    const cost = estimateTimelineCost(timeline, 'claude-sonnet-4');
    assert.ok(
      cost.optimizedUsd > cost.baselineUsd,
      `expected over-pruning optimizedUsd (${cost.optimizedUsd}) > baselineUsd (${cost.baselineUsd})`,
    );
    assert.ok(cost.savedUsd < 0, `expected negative savedUsd, got ${cost.savedUsd}`);
    assert.ok(cost.savingsPct < 0, `expected negative savingsPct, got ${cost.savingsPct}`);
    assert.equal(cost.cacheReadTokens, 0);
    assert.equal(cost.cacheHitRatePct, 0);
    assert.ok(cost.perTurn.every((row) => row.cacheHit === false));
  });

  it('preserves cacheHit: true and reduces optimizedUsd < baselineUsd on frontier-only pruning (prefixMutated: false, prunedParts: 1)', () => {
    const timeline = [];
    for (let t = 1; t <= 10; t++) {
      const raw = t * 10000;
      const isFrontierTrim = t > 1;
      timeline.push({
        turn: t,
        cumulativeRawTokens: raw,
        tokensAfter: isFrontierTrim ? raw - (t - 1) * 2000 : raw,
        epochAdvanced: false,
        prefixMutated: false,
        prunedParts: isFrontierTrim ? 1 : 0,
      });
    }

    const cost = estimateTimelineCost(timeline, 'claude-sonnet-4');
    assert.ok(
      cost.optimizedUsd < cost.baselineUsd,
      `expected optimizedUsd (${cost.optimizedUsd}) < baselineUsd (${cost.baselineUsd})`,
    );
    assert.ok(cost.savedUsd > 0, `expected savedUsd > 0, got ${cost.savedUsd}`);
    assert.ok(cost.cacheReadTokens > 0, 'expected positive cacheReadTokens');
    assert.equal(cost.perTurn[0].cacheHit, false);
    for (let i = 1; i < cost.perTurn.length; i++) {
      assert.equal(cost.perTurn[i].cacheHit, true, `turn ${i + 1} should preserve cacheHit: true`);
    }
  });

  it('handles an empty timeline gracefully', () => {
    const empty = estimateTimelineCost([], 'gpt-5');
    assert.equal(empty.modelId, 'gpt-5');
    assert.equal(empty.baselineUsd, 0);
    assert.equal(empty.optimizedUsd, 0);
    assert.equal(empty.savedUsd, 0);
    assert.equal(empty.cacheHitRatePct, 0);
    assert.deepEqual(empty.perTurn, []);
  });
});

describe('src/lab/compare.mjs', () => {
  it('runs baseline, standard, and accelerated arms on identical input and reduces tokens vs baseline', () => {
    const report = runComparison({
      // Include an adaptive rewrite in addition to frontier-only savings.
      turns: 36,
      outputKb: 6,
      model: 'claude-sonnet-4',
    });

    assert.equal(report.model, 'claude-sonnet-4');
    assert.equal(report.turns, 36);
    assert.ok(report.rawBaselineTokens > 5000);
    assert.equal(report.arms.length, 3);
    assert.deepEqual(
      report.arms.map((a) => a.id),
      ['baseline', 'standard', 'accelerated'],
    );

    const [baseline, standard, accelerated] = report.arms;

    assert.equal(baseline.finalTokens, report.rawBaselineTokens);
    assert.equal(baseline.tokensSaved, 0);
    assert.equal(baseline.reductionPct, 0);
    assert.equal(baseline.vaultRefs, 0);
    assert.equal(baseline.timeline.length, report.turns);

    for (const arm of [standard, accelerated]) {
      assert.equal(arm.timeline.length, report.turns);
      assert.ok(
        arm.finalTokens < baseline.finalTokens,
        `${arm.id} finalTokens (${arm.finalTokens}) should be < baseline (${baseline.finalTokens})`,
      );
      assert.ok(arm.tokensSaved > 0, `${arm.id} should save tokens`);
      assert.ok(arm.reductionPct > 0, `${arm.id} should have positive reductionPct`);
      assert.ok(arm.vaultRefs > 0, `${arm.id} should store entries in Vault`);
      assert.ok(arm.cacheEpochsAdvanced >= 1, `${arm.id} should advance at least one epoch`);
      assert.ok(arm.cost.baselineUsd > 0 && arm.cost.optimizedUsd > 0, `${arm.id} should have valid USD costs`);
      assert.equal(arm.cost.modelId, 'claude-sonnet-4');
    }

    assert.ok(report.winner && ['baseline', 'standard', 'accelerated'].includes(report.winner.id));
    assert.equal(typeof report.winner.optimizedUsd, 'number');
  });

  it('supports an optional 4th custom arm and preserves caller-provided transcripts untouched', () => {
    const sharedTranscript = buildFullLifecycleTranscript('compare-custom-session', 'gpt-5');
    const beforeJson = JSON.stringify(sharedTranscript);

    const report = runComparison({
      model: 'gpt-5',
      transcript: sharedTranscript,
      customConfig: {
        label: 'Agressivo Custom',
        hotTurns: 3,
        cacheEpochStep: 3,
        minEpochSavingsTokens: 1500,
        maxOldToolOutputChars: 800,
        frontierLogChars: 900,
        cacheRoiGate: true,
      },
    });

    assert.equal(JSON.stringify(sharedTranscript), beforeJson, 'caller transcript must not be mutated');
    assert.equal(report.arms.length, 4);
    assert.equal(report.arms[0].configUsed, undefined);
    assert.ok(report.arms[0].timeline.every((t) => t.prefixMutated === false));
    for (const arm of report.arms.slice(1)) {
      assert.ok(arm.configUsed && typeof arm.configUsed === 'object', `${arm.id} should attach configUsed`);
      for (const key of [
        'hotTurns',
        'cacheEpochStep',
        'minEpochSavingsTokens',
        'maxOldToolOutputChars',
        'maxWriteInputChars',
        'maxHotToolOutputChars',
        'frontierLogChars',
        'frontierNoiseClean',
        'cacheRoiGate',
        'minEpochSavingsRatio',
        'pressureBypassRatio',
      ]) {
        assert.ok(Object.prototype.hasOwnProperty.call(arm.configUsed, key), `${arm.id}.configUsed missing ${key}`);
      }
      assert.ok(arm.timeline.every((t) => typeof t.prefixMutated === 'boolean'));
    }
    assert.equal(report.arms[3].id, 'custom');
    assert.equal(report.arms[3].label, 'Agressivo Custom');
    assert.equal(report.arms[3].configUsed.frontierLogChars, 900);
    assert.equal(report.arms[3].configUsed.cacheRoiGate, true);
    assert.ok(report.arms[3].finalTokens < report.rawBaselineTokens);
  });
});

describe('src/lab/replay.mjs', () => {
  it('keeps exit codes for V1, V2 and simplified command results during replay', () => {
    const replay = runCustomReplay({
      messages: [
        { tool: 'bash', command: 'demo', content: 'FAIL example', exitCode: 0 },
        { info: { role: 'assistant' }, parts: [{
          type: 'tool', tool: 'bash',
          state: { status: 'completed', input: { command: 'build' }, output: 'done', metadata: { exit: 1 } },
        }] },
        { role: 'assistant', content: [
          { type: 'tool-result', toolName: 'bash', args: { command: 'lint' }, result: 'done', exit_code: 2 },
        ] },
      ],
    });
    assert.match(replay.compactionBlock, /\[PASS\] `demo`/);
    assert.match(replay.compactionBlock, /\[FAIL\] `build`/);
    assert.match(replay.compactionBlock, /\[FAIL\] `lint`/);
  });

  it('replays raw OpenCode V1 JSON messages with Vault archiving and Anti-Amnesia compaction block', () => {
    const rawV1 = buildFullLifecycleTranscript('replay-v1-test', 'claude-sonnet-4');
    const rawSnapshot = JSON.stringify(rawV1);
    let recalledCanary = '';

    const result = runCustomReplay({
      messages: rawV1,
      config: {
        hotTurns: 4,
        cacheEpochStep: 3,
        minEpochSavingsTokens: 1000,
        maxOldToolOutputChars: 1200,
      },
      model: 'claude-sonnet-4',
      dryRun: false,
      onBeforeCleanup: ({ sandboxDir, sessionId, vaultIndex }) => {
        const authEntry = vaultIndex.find((e) => e.target?.includes('session.ts')) || vaultIndex[0];
        if (authEntry) {
          const rec = recallFromVault(sessionId, authEntry.refId, { query: 'AUTH_V1_CANARY' }, sandboxDir);
          recalledCanary = rec.content || '';
        }
      },
    });

    assert.equal(JSON.stringify(rawV1), rawSnapshot, 'input messages array must remain unmutated');
    assert.equal(result.dryRun, false);
    assert.equal(result.turnsCount, rawV1.length);
    assert.ok(result.finalTokens < result.rawBaselineTokens, 'replay should reduce token count');
    assert.ok(result.tokensSaved > 0);
    assert.ok(result.reductionPct > 0);
    assert.ok(result.vaultIndex.length > 0, 'expected archived vault entries');
    assert.ok(result.prunedDetails.length > 0, 'expected pruned rule details');
    assert.ok(result.compactionBlock.includes('<lucidsieve-anchor-ledger>'));
    assert.ok(result.compactionBlock.includes('sessionToken nulo'));
    assert.ok(result.compactionBlock.includes('src/auth/session.ts'));
    assert.ok(result.compactionBlock.includes('Lossless Vault Index'));
    assert.ok(recalledCanary.includes('AUTH_V1_CANARY'), 'exact archived content should be recoverable from Vault');
    assert.ok(result.messagesPreview.some((m) => m.isStub), 'expected distilled stubs in messagesPreview');
    assert.equal(result.cost.modelId, 'claude-sonnet-4');
  });

  it('normalizes and replays simplified lab turn-builder arrays cleanly', () => {
    const simplifiedTurns = [
      { role: 'user', content: 'Refatorar módulo de pagamentos em src/billing/checkout.ts com zero regressão.' },
      {
        role: 'assistant',
        tool: 'read',
        target: 'src/billing/checkout.ts',
        content: makeLargeCodeFile('src/billing/checkout.ts', 55, 'BILLING_MARKER_V1'),
      },
      {
        role: 'assistant',
        tool: 'bash',
        command: 'npm test -- billing',
        content: makeNoisyErrorLog(),
        isError: true,
      },
      {
        role: 'assistant',
        tool: 'bash',
        command: 'npm run build',
        content: makeHugeBuildLog(6400),
      },
      {
        role: 'assistant',
        tool: 'edit',
        target: 'src/billing/checkout.ts',
        content: 'Updated src/billing/checkout.ts (+8 -3 lines)',
        inputContent: 'export function checkout() { return true; }',
      },
      {
        role: 'assistant',
        tool: 'bash',
        command: 'npm test -- billing',
        content: 'PASS tests/billing.spec.ts (14 passed, 0 failed)',
      },
      { role: 'assistant', content: 'Refatoração concluída e testes aprovados.' },
      { role: 'user', content: 'Ótimo, gere um resumo para handoff.' },
    ];

    const normalized = normalizeReplayMessages(simplifiedTurns, 'turn-builder-demo');
    assert.equal(normalized.length, simplifiedTurns.length);
    assert.equal(normalized[0].info.role, 'user');
    assert.equal(normalized[1].parts[0].type, 'tool');
    assert.equal(normalized[1].parts[0].state.input.filePath, 'src/billing/checkout.ts');
    assert.equal(normalized[2].parts[0].state.status, 'error');
    assert.equal(normalized[4].parts[0].state.input.content, 'export function checkout() { return true; }');

    const result = runCustomReplay({
      turns: simplifiedTurns,
      config: {
        hotTurns: 2,
        cacheEpochStep: 2,
        minEpochSavingsTokens: 800,
        maxOldToolOutputChars: 1000,
      },
      model: 'gemini-2.5-pro',
      keepSandbox: true,
    });

    try {
      assert.equal(result.turnsCount, simplifiedTurns.length);
      assert.ok(result.finalTokens < result.rawBaselineTokens);
      assert.ok(result.vaultIndex.length >= 2, `expected >= 2 vault entries, got ${result.vaultIndex.length}`);
      assert.ok(result.compactionBlock.includes('src/billing/checkout.ts'));
      assert.ok(result.compactionBlock.includes('Refatorar módulo de pagamentos'));
      assert.ok(result.compactionBlock.includes('[PASS] `npm test -- billing`'));
      assert.ok(result.messagesPreview.some((m) => m.isStub));
      assert.equal(result.cost.modelId, 'gemini-2.5-pro');
      assert.ok(fs.existsSync(result.sandboxDir), 'sandboxDir should exist when keepSandbox=true');
    } finally {
      cleanupReplaySandbox(result.sandboxDir);
      assert.equal(fs.existsSync(result.sandboxDir), false, 'sandboxDir should be cleaned up');
    }
  });

  it('enforces zero-mutation and zero Vault writes when dryRun is true', () => {
    const rawV1 = buildFullLifecycleTranscript('replay-dry-run-test', 'claude-sonnet-4');

    const result = runCustomReplay({
      messages: rawV1,
      config: {
        hotTurns: 4,
        cacheEpochStep: 3,
        minEpochSavingsTokens: 1000,
        maxOldToolOutputChars: 1200,
      },
      model: 'claude-sonnet-4',
      dryRun: true,
    });

    assert.equal(result.dryRun, true);
    assert.equal(result.mutatedBytes, 0, 'dryRun must perform zero byte mutations');
    assert.equal(result.vaultIndex.length, 0, 'dryRun must not persist any vault files');
    assert.ok(
      result.messagesPreview.every((m) => !m.isStub),
      'dryRun messagesPreview must contain zero distilled stubs',
    );
    assert.ok(result.prunedDetails.length > 0, 'dryRun should still report simulated prune details');
    assert.ok(result.tokensSaved > 0, 'dryRun should report simulated token savings');
  });

  it('does not duplicate the same prunedDetails entry across turns during dryRun replay', () => {
    const rawV1 = buildFullLifecycleTranscript('replay-dry-dedup-test', 'claude-sonnet-4');

    const result = runCustomReplay({
      messages: rawV1,
      config: {
        hotTurns: 4,
        cacheEpochStep: 3,
        minEpochSavingsTokens: 1000,
        maxOldToolOutputChars: 1200,
      },
      model: 'claude-sonnet-4',
      dryRun: true,
    });

    assert.equal(result.dryRun, true);
    assert.ok(result.prunedDetails.length > 0, 'expected simulated prunedDetails');
    const keys = result.prunedDetails.map(
      (d) => `${d.mIdx}:${d.pIdx}:${d.rule}:${d.field || ''}`,
    );
    assert.equal(
      new Set(keys).size,
      keys.length,
      'dryRun prunedDetails must not contain duplicate entries across turns',
    );
    assert.ok(result.timeline.every((t) => typeof t.prefixMutated === 'boolean'));
  });

  it('supports OpenCode V2 message arrays natively', () => {
    const v2Messages = [
      { role: 'user', content: [{ type: 'text', text: 'Investigar gargalo no pipeline V2.' }] },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-result',
            toolName: 'read',
            args: { filePath: 'src/v2/worker.ts' },
            result: makeLargeCodeFile('src/v2/worker.ts', 55, 'V2_REPLAY_CANARY'),
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-result',
            toolName: 'edit',
            args: { filePath: 'src/v2/worker.ts' },
            result: 'Patched src/v2/worker.ts',
          },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'Hot window message 1' }] },
      { role: 'user', content: [{ type: 'text', text: 'Hot window message 2' }] },
    ];

    const result = runCustomReplay({
      messages: v2Messages,
      config: {
        hotTurns: 2,
        cacheEpochStep: 2,
        minEpochSavingsTokens: 400,
        maxOldToolOutputChars: 800,
      },
      model: 'claude-sonnet-4',
    });

    assert.equal(result.turnsCount, 5);
    assert.ok(result.finalTokens < result.rawBaselineTokens);
    assert.ok(result.vaultIndex.length >= 1);
    assert.ok(result.compactionBlock.includes('src/v2/worker.ts'));
    assert.ok(result.compactionBlock.includes('Investigar gargalo no pipeline V2.'));
  });
});
