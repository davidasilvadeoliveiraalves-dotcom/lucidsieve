import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DEFAULT_CONFIG_PATH, loadConfig, resolveEffectiveConfig } from '../src/core/config.mjs';
import { runComparison } from '../src/lab/compare.mjs';
import {
  getLiveTestModeStatus,
  runAllScenarios,
  runScenario,
  setLiveTestMode,
} from '../src/lab/engine.mjs';
import { startLabServer } from '../src/lab/web-server.mjs';

function mkTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lucidsieve-lab-test-'));
}

describe('LucidSieve Test Mode & Test Lab', () => {
  it('applies named profiles to minimal files and to the distributed config', (t) => {
    const dir = mkTempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'profile.json');
    const distributed = JSON.parse(fs.readFileSync(DEFAULT_CONFIG_PATH, 'utf8'));
    for (const base of [{}, distributed]) {
      for (const [profile, turns, trigger] of [
        ['performance', 8, 0.62], ['balanced', 6, 0.68], ['accelerated', 2, 0.35], ['adaptive', 8, 0.62],
      ]) {
        fs.writeFileSync(file, JSON.stringify({ ...base, profile }));
        const config = loadConfig(file);
        assert.equal(config.hotTurns, turns, profile);
        assert.equal(config.compaction.triggerRatio, trigger, profile);
        assert.equal(config.compaction.cooldownMs, profile === 'accelerated' ? 5000 : 120000);
      }
    }
    const explicit = resolveEffectiveConfig({ hotTurns: 5, compaction: { warnRatio: 0.1 } },
      { profile: 'accelerated', protectedTools: ['custom'], costAwarePruning: false });
    assert.equal(explicit.hotTurns, 5);
    assert.equal(explicit.compaction.warnRatio, 0.1);
    assert.equal(explicit.compaction.triggerRatio, 0.35);
    assert.deepEqual(explicit.protectedTools, ['custom']);
    assert.equal(explicit.costAwarePruning, false);
  });

  it('uses the same profile values in the runtime and custom comparison', () => {
    const report = runComparison({ turns: 6, customConfig: { profile: 'accelerated' } });
    const custom = report.arms.find(arm => arm.id === 'custom');
    const fast = report.arms.find(arm => arm.id === 'accelerated');
    assert.equal(custom.configUsed.hotTurns, 2);
    assert.deepEqual(custom.configUsed, fast.configUsed);
    assert.equal(resolveEffectiveConfig({ profile: 'accelerated' }).hotTurns, 2);
    assert.equal(resolveEffectiveConfig({ profile: 'balanced' }).frontierLogChars, 4200);
  });

  it('supports LUCIDSIEVE_TEST_MODE env overrides (shadow, accelerated, off)', () => {
    const prev = process.env.LUCIDSIEVE_TEST_MODE;
    try {
      process.env.LUCIDSIEVE_TEST_MODE = 'shadow';
      const shadowCfg = loadConfig();
      assert.equal(shadowCfg.testMode.enabled, true);
      assert.equal(shadowCfg.testMode.dryRun, true);
      assert.equal(shadowCfg.testMode.trace, true);

      process.env.LUCIDSIEVE_TEST_MODE = 'accelerated';
      const fastCfg = loadConfig();
      assert.equal(fastCfg.testMode.enabled, true);
      assert.equal(fastCfg.testMode.dryRun, false);
      assert.equal(fastCfg.testMode.preset, 'accelerated');
      assert.equal(fastCfg.hotTurns, 2);
      assert.equal(fastCfg.cacheEpochStep, 2);
      assert.equal(fastCfg.compaction.triggerRatio, 0.35);

      process.env.LUCIDSIEVE_TEST_MODE = 'off';
      const offCfg = resolveEffectiveConfig({ testMode: { enabled: true, dryRun: true } });
      assert.equal(offCfg.testMode.enabled, false);
      assert.equal(offCfg.testMode.dryRun, false);
    } finally {
      if (prev === undefined) delete process.env.LUCIDSIEVE_TEST_MODE;
      else process.env.LUCIDSIEVE_TEST_MODE = prev;
    }
  });

  it('runs all 7 Test Lab scenarios cleanly with all assertions passing and USD cost telemetry', async () => {
    const suite = await runAllScenarios();
    assert.equal(suite.totalScenarios, 7);
    const ids = suite.results.map((r) => r.scenarioId);
    assert.ok(ids.includes('write-and-hot-trim'), 'Expected 7th scenario "write-and-hot-trim"');
    for (const r of suite.results) {
      const failed = (r.assertions || []).filter((a) => !a.passed).map((a) => a.label);
      assert.equal(r.passed, true, `Scenario "${r.scenarioId}" failed assertions: ${failed.join('; ')}`);
    }
    for (const costId of ['full-lifecycle', 'cache-stability', 'write-and-hot-trim', 'custom-stress']) {
      const res = suite.results.find((r) => r.scenarioId === costId);
      assert.ok(res?.cost, `Expected cost telemetry on "${costId}"`);
      assert.equal(typeof res.metrics.baselineUsd, 'number');
      assert.equal(typeof res.metrics.optimizedUsd, 'number');
      assert.equal(typeof res.metrics.savedUsd, 'number');
      assert.equal(typeof res.metrics.cacheHitRatePct, 'number');
    }
    assert.equal(suite.passed, true);
  });

  it('toggles live testMode cleanly in an isolated config file', () => {
    const dir = mkTempDir();
    const cfgPath = path.join(dir, 'lucidsieve.config.json');
    try {
      fs.writeFileSync(cfgPath, JSON.stringify({ hotTurns: 6 }, null, 2), 'utf8');

      const resShadow = setLiveTestMode('shadow', cfgPath);
      assert.equal(resShadow.testMode.dryRun, true);
      assert.equal(resShadow.testMode.trace, true);

      const stFast = setLiveTestMode('accelerated', cfgPath);
      assert.equal(stFast.testMode.preset, 'accelerated');
      const liveStatus = getLiveTestModeStatus(cfgPath, dir);
      assert.equal(liveStatus.effectiveSettings.hotTurns, 2);

      setLiveTestMode('off', cfgPath);
      const offStatus = getLiveTestModeStatus(cfgPath, dir);
      assert.equal(offStatus.testMode.enabled, false);
      assert.equal(offStatus.effectiveSettings.hotTurns, 6);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves the interactive Web Test Lab API (scenarios, models, run, search, recall, compare, replay)', async () => {
    const dir = mkTempDir();
    const cfgPath = path.join(dir, 'lucidsieve.config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ hotTurns: 6 }, null, 2), 'utf8');

    const { server, url } = await startLabServer({ port: 0, configPath: cfgPath, dataDir: dir });
    try {
      const htmlRes = await fetch(`${url}/`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.match(html, /LucidSieve Lab/);
      assert.match(html, /Comparador A\/B\/C/);
      assert.match(html, /Replay Customizado/);

      const scRes = await fetch(`${url}/api/scenarios`);
      const scJson = await scRes.json();
      assert.equal(scJson.scenarios.length, 7);
      assert.ok(scJson.scenarios.some((s) => s.id === 'write-and-hot-trim'));

      const modelsRes = await fetch(`${url}/api/models`);
      assert.equal(modelsRes.status, 200);
      const modelsJson = await modelsRes.json();
      assert.ok(Array.isArray(modelsJson.models) && modelsJson.models.length >= 6);
      assert.ok(modelsJson.models.some((m) => m.id === 'claude-sonnet-4'));
      assert.ok(modelsJson.models.some((m) => m.id === 'gpt-5'));

      const runRes = await fetch(`${url}/api/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scenarioId: 'full-lifecycle', options: { keepSandbox: true, model: 'claude-sonnet-4' } }),
      });
      const runJson = await runRes.json();
      assert.equal(runJson.passed, true);
      assert.ok(runJson.runId);
      assert.ok(runJson.vaultIndex.length > 0);
      assert.equal(runJson.cost?.modelId, 'claude-sonnet-4');

      const searchRes = await fetch(`${url}/api/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: runJson.runId, query: 'AUTH_V1_CANARY' }),
      });
      const searchJson = await searchRes.json();
      assert.equal(searchJson.ok, true);
      assert.match(searchJson.text, /AUTH_V1_CANARY/);

      const refId = runJson.vaultIndex.find((e) => e.target?.includes('session.ts'))?.refId || runJson.vaultIndex[0].refId;
      const recallRes = await fetch(`${url}/api/recall`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: runJson.runId, ref_id: refId, start_line: 1, end_line: 20 }),
      });
      const recallJson = await recallRes.json();
      assert.equal(recallJson.ok, true);
      assert.match(recallJson.text, /LucidSieve Recall/);

      // POST /api/compare
      const cmpRes = await fetch(`${url}/api/compare`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          turns: 12,
          outputKb: 4,
          model: 'claude-sonnet-4',
          customConfig: { hotTurns: 3, cacheEpochStep: 3, maxWriteInputChars: 1200 },
        }),
      });
      assert.equal(cmpRes.status, 200);
      const cmpJson = await cmpRes.json();
      assert.equal(cmpJson.model, 'claude-sonnet-4');
      assert.equal(cmpJson.arms.length, 4);
      assert.ok(cmpJson.winner?.id);
      assert.ok(cmpJson.arms.every((a) => typeof a.cost?.optimizedUsd === 'number'));

      // POST /api/replay
      const bigWritePayload = Array.from({ length: 50 }, (_, i) => `export const field_${i} = "PAYLOAD_${i}";`).join('\n');
      const giantHotLog = Array.from({ length: 180 }, (_, i) => `\x1B[32mPASS\x1B[0m test_case_${i}.spec.ts (ok, ${i}ms)`).join('\n');
      const replayRes = await fetch(`${url}/api/replay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'claude-sonnet-4',
          config: { profile: 'performance', hotTurns: 4, cacheEpochStep: 2, maxWriteInputChars: 1200, maxHotToolOutputChars: 5000 },
          turns: [
            { role: 'user', content: 'Generate client and run tests' },
            { role: 'assistant', tool: 'write_file', target: 'src/gen/client.ts', inputContent: bigWritePayload, content: 'Wrote src/gen/client.ts' },
            { role: 'assistant', tool: 'read', target: 'src/index.ts', content: 'export {};' },
            { role: 'user', content: 'Now run tests' },
            { role: 'assistant', tool: 'bash', command: 'npm run lint', content: 'OK' },
            { role: 'assistant', tool: 'bash', command: 'npm test', content: giantHotLog },
            { role: 'user', content: 'Summarize' },
          ],
        }),
      });
      assert.equal(replayRes.status, 200);
      const replayJson = await replayRes.json();
      assert.equal(replayJson.turnsCount, 7);
      assert.ok(replayJson.tokensSaved > 0);
      assert.ok(replayJson.vaultIndex.length >= 2);
      const replayRules = new Set(replayJson.prunedDetails.map((d) => d.rule));
      assert.ok(replayRules.has('oversized-write-input'), 'Expected Rule 6 in replay');
      assert.ok(replayRules.has('hot-soft-trim'), 'Expected Rule 7 in replay');
      assert.equal(replayJson.cost?.modelId, 'claude-sonnet-4');
      assert.match(replayJson.compactionBlock, /<lucidsieve-anchor-ledger>/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports custom-stress dry-run benchmark without vault writes', async () => {
    const res = await runScenario('custom-stress', { turns: 12, outputKb: 4, dryRun: true });
    assert.equal(res.passed, true);
    assert.equal(res.metrics.dryRun, true);
    assert.equal(res.metrics.vaultRefs, 0);
  });

  it('applies allowlisted tuning keys via POST /api/apply-config while preserving protected fields', async () => {
    const dir = mkTempDir();
    const cfgPath = path.join(dir, 'lucidsieve.config.json');
    const initialConfig = {
      hotTurns: 6,
      protectedTools: ['todowrite', 'custom_guard'],
      testMode: { enabled: false, dryRun: false, trace: false, preset: 'none' },
      compaction: { autoTrigger: true, triggerRatio: 0.68 },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(initialConfig, null, 2), 'utf8');

    const { server, url } = await startLabServer({ port: 0, configPath: cfgPath, dataDir: dir });
    try {
      const applyRes = await fetch(`${url}/api/apply-config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          config: {
            frontierLogChars: 4200,
            cacheRoiGate: true,
            maxWriteInputChars: 1200,
            unknownKey: 'should-be-ignored',
            testMode: { enabled: true, dryRun: true },
            protectedTools: ['override-attempt'],
            compaction: { triggerRatio: 0.1 },
          },
        }),
      });
      assert.equal(applyRes.status, 200);
      const applyJson = await applyRes.json();
      assert.equal(applyJson.ok, true);
      assert.deepEqual(applyJson.applied, {
        frontierLogChars: 4200,
        cacheRoiGate: true,
        maxWriteInputChars: 1200,
      });

      const persisted = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      assert.equal(persisted.frontierLogChars, 4200);
      assert.equal(persisted.cacheRoiGate, true);
      assert.equal(persisted.maxWriteInputChars, 1200);
      assert.equal(persisted.hotTurns, 6);
      assert.deepEqual(persisted.protectedTools, ['todowrite', 'custom_guard']);
      assert.deepEqual(persisted.testMode, { enabled: false, dryRun: false, trace: false, preset: 'none' });
      assert.deepEqual(persisted.compaction, { autoTrigger: true, triggerRatio: 0.68 });
      assert.equal('unknownKey' in persisted, false);

      const badRes = await fetch(`${url}/api/apply-config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ unknownOnly: true }),
      });
      assert.equal(badRes.status, 400);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('proves at least one LucidSieve arm beats baseline in both final tokens and USD cost on runComparison', async () => {
    const cmp = runComparison({ turns: 18, outputKb: 6, model: 'claude-sonnet-4' });
    const candidateArms = cmp.arms.filter((a) => a.id === 'standard' || a.id === 'accelerated');
    assert.equal(candidateArms.length, 2);

    const winners = candidateArms.filter(
      (arm) => arm.finalTokens < cmp.rawBaselineTokens && arm.cost.optimizedUsd < arm.cost.baselineUsd,
    );
    assert.ok(
      winners.length >= 1,
      `Expected standard or accelerated to beat baseline in both tokens and USD. Arms: ${JSON.stringify(
        candidateArms.map((a) => ({
          id: a.id,
          finalTokens: a.finalTokens,
          rawBaselineTokens: cmp.rawBaselineTokens,
          optimizedUsd: a.cost.optimizedUsd,
          baselineUsd: a.cost.baselineUsd,
        })),
      )}`,
    );

    for (const scId of ['full-lifecycle', 'cache-stability', 'write-and-hot-trim', 'custom-stress']) {
      const scRes = await runScenario(scId);
      assert.ok(
        scRes.timeline.every((row) => typeof row.prefixMutated === 'boolean'),
        `Expected boolean prefixMutated on all timeline rows in ${scId}`,
      );
    }
  });
});
