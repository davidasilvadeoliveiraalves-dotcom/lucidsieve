import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig, resolveLabConfig } from '../src/core/config.mjs';
import { pruneMessagesInPlace } from '../src/core/pruner.mjs';
import { listVaultIndex, recallFromVault } from '../src/core/vault.mjs';
import { markCompactionFinished } from '../src/core/compaction.mjs';
import { applyConfigPreset } from '../src/lab/engine.mjs';
import { runCustomReplay } from '../src/lab/replay.mjs';
import { handleToolCall } from '../src/mcp/server.mjs';
import { runComparison } from '../src/lab/compare.mjs';
import { makeV1ToolMsg, makeV1UserMsg } from '../src/lab/scenarios.mjs';

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lucid-adaptive-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function read(file, size) {
  return makeV1ToolMsg('read', { filePath: file }, 'z'.repeat(size));
}

function adaptive(overrides = {}) {
  return resolveLabConfig({ profile: 'adaptive', hotTurns: 2, cacheEpochStep: 1, ...overrides });
}

test('the distributed profile saves on new logs while keeping recent code and exact error output available', t => {
  const dir = sandbox(t);
  const log = 'progress\n'.repeat(600) + 'TypeError: bad path\n    at build (src/file.ts:19:2)\n' + 'details\n'.repeat(200);
  const messages = [read('module.ts', 14000), makeV1ToolMsg('bash', { command: 'build' }, log, { isError: true })];
  const result = pruneMessagesInPlace('logs', messages, loadConfig(), dir);
  assert.equal(result.frontierPrunedParts, 1);
  assert.equal(result.prefixMutated, false);
  assert.equal(messages[0].parts[0].state.output, 'z'.repeat(14000));
  assert.match(messages[1].parts[0].state.error, /TypeError: bad path/);
  assert.match(messages[1].parts[0].state.error, /file\.ts:19:2/);
  assert.equal(recallFromVault('logs', result.details[0].refId, { offset: 0, length: 20000 }, dir).content, log);
  assert.equal(pruneMessagesInPlace('logs', messages, loadConfig(), dir).mutated, false);
  assert.equal(listVaultIndex('logs', dir).length, 1);
});

test('adaptive preserves an expensive prefix when a later suffix pays for itself', t => {
  const dir = sandbox(t);
  const messages = [
    read('early.ts', 6400), makeV1UserMsg('protected '.repeat(5500)), read('later.ts', 18000),
    makeV1UserMsg('next'), makeV1UserMsg('continue'),
  ];
  const original = structuredClone(messages);
  const config = adaptive({ expectedTurns: 0 });
  const preview = pruneMessagesInPlace('suffix', messages, config, dir, { dryRun: true });
  assert.deepEqual(messages, original);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.deepEqual(preview.details.map(d => d.mIdx), [2]);
  const result = pruneMessagesInPlace('suffix', messages, config, dir);
  assert.deepEqual(result.costDecision, preview.costDecision);
  assert.equal(result.costDecision.first, 2);
  assert.equal(result.costDecision.horizon, 0);
  assert.ok(result.preservedPrefixTokens > 16000);
  assert.deepEqual(messages.slice(0, 2), original.slice(0, 2));
  assert.equal(listVaultIndex('suffix', dir).length, 1);
});

test('adaptive waits on expensive short histories and grows its horizon only as messages arrive', t => {
  const dir = sandbox(t);
  const msgs = [read('a.ts', 8000), makeV1UserMsg('x'.repeat(4100)), makeV1UserMsg('ok')];
  const cfg = adaptive({ expectedTurns: 8 });
  const first = pruneMessagesInPlace('wait', msgs, cfg, dir);
  assert.equal(first.epochAdvanced, false);
  assert.equal(first.costDecision?.reason, 'rewrite-cost');
  assert.equal(first.costDecision.horizon, 1);
  assert.equal(listVaultIndex('wait', dir).length, 0);
  const same = pruneMessagesInPlace('wait', msgs, cfg, dir);
  assert.equal(same.epochAdvanced, false);
  assert.equal(same.costDecision.horizon, 1);
  for (let i = 0; i < 25; i++) msgs.push(makeV1UserMsg('ok'));
  const later = pruneMessagesInPlace('wait', msgs, cfg, dir);
  assert.equal(later.costDecision.horizon, 8);
  assert.equal(later.epochAdvanced, true);
});

test('recent successful recalls reserve room for the next retrieval and remain intact', t => {
  const dir = sandbox(t);
  const calls = [read('a.ts', 15000),
    makeV1ToolMsg('lucidsieve_vault_recall', { ref_id: 'v123' }, 'r'.repeat(1400)),
    makeV1UserMsg('ok')];
  const cfg = adaptive();
  const result = pruneMessagesInPlace('reserve', calls, cfg, dir);
  assert.ok(result.costDecision?.recallTokens >= 370);
  assert.equal(result.costDecision.reason, 'recall-cost');
  assert.equal(result.epochAdvanced, false);
  assert.equal(calls[1].parts[0].state.output, 'r'.repeat(1400));
  calls.push(makeV1UserMsg('step'), makeV1UserMsg('done'));
  const later = pruneMessagesInPlace('reserve', calls, cfg, dir);
  assert.equal(later.costDecision.recallTokens, 0);
  assert.equal(later.epochAdvanced, true);
});

test('adaptive frees space by the host trigger even when the cost forecast would defer', t => {
  const dir = sandbox(t);
  const cfg = adaptive({ hotTurns: 8, rewriteMargin: 1000, pressureBypassRatio: 0.8, compaction: { triggerRatio: 0.4 } });
  const msgs = [read('b.ts', 18000), makeV1UserMsg('x'.repeat(94000)), makeV1UserMsg('done')];
  const result = pruneMessagesInPlace('tight', msgs, cfg, dir, { hostLimit: 70000 });
  assert.equal(result.costDecision?.reason, 'pressure');
  assert.equal(result.costDecision.profitable, false);
  assert.equal(result.epochAdvanced, true);
  assert.ok(result.estimatedTokensAfter < 28000);
});

test('adaptive keeps cached hot logs frozen when a threshold changes', t => {
  const dir = sandbox(t);
  const messages = [makeV1ToolMsg('bash', { command: 'run' }, 'x'.repeat(8000))];
  const cfg = adaptive({ frontierLogChars: 0 });
  pruneMessagesInPlace('cached', messages, cfg, dir);
  messages.push(makeV1UserMsg('done'));
  const result = pruneMessagesInPlace('cached', messages, adaptive({ maxHotToolOutputChars: 4000 }), dir);
  assert.equal(result.mutated, false);
  assert.equal(result.epochAdvanced, false);
  assert.equal(listVaultIndex('cached', dir).length, 0);
});

test('the default profile beats the 5.1 session at 18 and 72 turns without assuming future input', () => {
  const { arms: [baseline, current, , previous] } = runComparison({ turns: 72, customConfig: { profile: 'performance' } });
  const cost = (arm, n) => arm.cost.perTurn.slice(0, n).reduce((sum, row) => sum + row.optimizedTurnUsd, 0);
  assert.ok(cost(previous, 18) > cost(baseline, 18));
  for (const n of [9, 18, 36, 72]) {
    assert.ok(cost(current, n) < cost(baseline, n), 'baseline at ' + n);
    assert.ok(cost(current, n) < cost(previous, n), '5.1 at ' + n);
  }
  assert.ok(current.cacheEpochsAdvanced > 0);
  assert.ok(current.timeline.some(row => row.epochAdvanced && row.preservedPrefixTokens > 0));
});

test('replay uses the selected model for both the adaptive policy and the simulated cache', () => {
  const turns = [
    makeV1UserMsg('first'), read('b.ts', 12000), makeV1UserMsg('x'.repeat(3800)), makeV1UserMsg('done'),
  ];
  const replay = model => runCustomReplay({ turns, model, config: adaptive() });
  const cheap = replay('gpt-4o');
  const expensive = replay('claude-sonnet-4');
  assert.equal(cheap.timeline.at(-1).costDecision?.penalty, 2);
  assert.equal(cheap.timeline.at(-1).epochAdvanced, true);
  assert.ok(cheap.timeline.at(-1).preservedPrefixTokens > 0);
  assert.equal(expensive.timeline.at(-1).costDecision.penalty, 12.5);
  assert.equal(expensive.timeline.at(-1).epochAdvanced, false);
});

test('Pulse explains a deferred adaptive decision without recording source text, and resets on compaction', t => {
  const dir = sandbox(t);
  const messages = [read('private.ts', 8000), makeV1UserMsg('x'.repeat(4700)), makeV1UserMsg('ok')];
  const pulse = () => handleToolCall('lucidsieve_context_pulse', { session_id: 'pulse' }, dir).content[0].text;
  pruneMessagesInPlace('pulse', messages, adaptive(), dir, { dryRun: true });
  assert.doesNotMatch(pulse(), /Adaptive/);
  pruneMessagesInPlace('pulse', messages, adaptive(), dir);
  assert.match(pulse(), /Adaptive.*rewrite-cost.*1 future/);
  assert.doesNotMatch(pulse(), /private\.ts|xxxx|zzzz/);
  markCompactionFinished('pulse', messages.length, dir);
  assert.doesNotMatch(pulse(), /rewrite-cost/);
});

test('comparison accounts for one additional retrieval without changing the no-recall estimate', () => {
  const { arms: [baseline, current, , performance] } = runComparison({
    turns: 9, customConfig: { profile: 'performance' }, recallChars: 1024,
  });
  assert.equal(current.configUsed.profile, 'adaptive');
  assert.equal(performance.configUsed.profile, 'performance');
  assert.equal(performance.vaultRefs, 0);
  assert.equal(performance.recall, null);
  assert.ok(current.recall.tokens > 200);
  assert.ok(current.recall.totalUsd > current.cost.optimizedUsd);
  assert.ok(current.recall.totalUsd < baseline.cost.optimizedUsd);
  assert.equal(current.timeline.length, 9);
});

test('the lab applies only known profiles and keeps explicitly protected fields', t => {
  const file = path.join(sandbox(t), 'config.json');
  fs.writeFileSync(file, JSON.stringify({ profile: 'adaptive', protectedTools: ['special'] }));
  applyConfigPreset({ profile: 'performance', protectedTools: [] }, file);
  assert.equal(loadConfig(file).profile, 'performance');
  assert.deepEqual(loadConfig(file).protectedTools, ['special']);
  assert.throws(() => applyConfigPreset({ profile: 'invalid' }, file));
});

test('short failing logs fold repeated frames without cropping unique diagnostics or losing the raw text', t => {
  const dir = sandbox(t);
  const location = 'at parse (src/parser.ts:101:17)';
  const lines = Array.from({ length: 45 }, (_, i) => 'Unique diagnostic ' + i);
  const log = ['TypeError: parser stopped', ...lines, location, 'frame repeated in parser\n'.repeat(55)].join('\n');
  const part = { type: 'tool-result', toolName: 'bash', args: { command: 'build' }, result: log, isError: true };
  const messages = [{ role: 'tool', content: [part] }];
  const disabled = pruneMessagesInPlace('off', messages, adaptive({ frontierNoiseClean: false }), dir);
  assert.equal(disabled.mutated, false);
  const result = pruneMessagesInPlace('short-error', messages, adaptive(), dir);
  assert.ok(result.tokensSaved > 200);
  assert.ok(part.result.includes(location));
  assert.ok(lines.every(line => part.result.includes(line + '\n')));
  assert.match(part.result, /TypeError: parser stopped/);
  const [entry] = listVaultIndex('short-error', dir);
  assert.equal(recallFromVault('short-error', entry.refId, { offset: 0, length: 5000 }, dir).content, log);
});

test('small logs do not cause a net cache surcharge in a short Gemini session', () => {
  const { arms: [baseline, standard] } = runComparison({ turns: 18, outputKb: 2, model: 'gemini-2.5-pro' });
  assert.ok(standard.cost.optimizedUsd <= baseline.cost.optimizedUsd);
});
