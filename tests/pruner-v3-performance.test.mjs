import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildCompactionBlock } from '../src/core/compaction.mjs';
import { createConfigLoader, DEFAULT_CONFIG, resolveEffectiveConfig, PERFORMANCE_PRESET } from '../src/core/config.mjs';
import { loadLedger, pinAnchor, recordToolObservation } from '../src/core/ledger.mjs';
import { buildHotTrimStub, buildVaultStub, isAlreadyDistilled } from '../src/core/noise-trimmer.mjs';
import { pruneMessagesInPlace } from '../src/core/pruner.mjs';
import { estimateMessageTokens, estimateTokens, resolveCacheWritePenalty } from '../src/core/tokens.mjs';
import { adaptConfigForContextLimit, resolveContextLimit } from '../src/core/tokens.mjs';
import { recallFromVault, searchVault, storeInVault } from '../src/core/vault.mjs';
import { handleToolCall } from '../src/mcp/server.mjs';
import { runVersionSimulation } from '../src/lab/versions.mjs';
import { startLabServer } from '../src/lab/web-server.mjs';
import { LucidSievePlugin } from '../src/plugin/index.mjs';

function mkTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lucidsieve-v3-'));
}

function makeCode(label, lines = 40, startLine = 1) {
  return Array.from(
    { length: lines },
    (_, i) => `export function ${label}_${startLine + i}() { return "val_${startLine + i}"; }`,
  ).join('\n');
}

function v1UserMsg(sessionID, text, modelID = 'claude-sonnet-4') {
  return {
    info: { role: 'user', sessionID, modelID },
    parts: [{ type: 'text', text }],
  };
}

function v1ToolMsg(sessionID, tool, input, output = '', { status = 'completed', modelID = 'claude-sonnet-4' } = {}) {
  return {
    info: { role: 'assistant', sessionID, modelID },
    parts: [{ type: 'tool', tool, state: { status, input, output } }],
  };
}

describe('LucidSieve v3: Cache-Frozen Prefix, Model-Aware ROI & Token Accuracy', () => {
  it('strictly freezes cached prefix [0, activeBoundary) on non-epoch turns even when an older file is edited later', () => {
    const dir = mkTempDir();
    try {
      const cfg = {
        ...DEFAULT_CONFIG,
        hotTurns: 2,
        cacheEpochStep: 4,
        minEpochSavingsTokens: 50000,
        maxOldToolOutputChars: 1200,
        cacheRoiGate: false,
      };

      const smallRead = makeCode('helper', 15);
      assert.ok(smallRead.length > 400 && smallRead.length < 1200);

      const messages = [
        v1UserMsg('s-freeze', 'Start'),
        v1ToolMsg('s-freeze', 'read', { filePath: 'src/helper.ts' }, smallRead),
        v1ToolMsg('s-freeze', 'read', { filePath: 'src/a.ts' }, makeCode('a', 30)),
        v1ToolMsg('s-freeze', 'read', { filePath: 'src/b.ts' }, makeCode('b', 30)),
        v1ToolMsg('s-freeze', 'read', { filePath: 'src/c.ts' }, makeCode('c', 30)),
        v1UserMsg('s-freeze', 'Hot 1'),
        v1UserMsg('s-freeze', 'Hot 2'),
      ];

      // Pass 1 advances epoch to 5 (src/helper.ts kept intact because < maxOldToolOutputChars and not superseded)
      const pass1 = pruneMessagesInPlace('s-freeze', messages, cfg, dir);
      assert.equal(pass1.epochAdvanced, true);
      assert.equal(pass1.activeBoundary, 5);
      assert.equal(messages[1].parts[0].state.output, smallRead);

      // Append 1 edit of src/helper.ts inside the hot window -> turnsAhead = 1 < cacheEpochStep (4)
      // Must NOT mutate messages[1] mid-epoch!
      messages.splice(5, 0, v1ToolMsg('s-freeze', 'edit', { filePath: 'src/helper.ts' }, 'Edited src/helper.ts'));
      const pass2 = pruneMessagesInPlace('s-freeze', messages, cfg, dir);
      assert.equal(pass2.epochAdvanced, false);
      assert.equal(pass2.prefixMutated, false);
      assert.equal(pass2.mutated, false);
      assert.equal(messages[1].parts[0].state.output, smallRead);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('applies model-aware Cache-ROI and subordinates bigChunk to roiPassed', () => {
    const dir = mkTempDir();
    try {
      assert.equal(resolveCacheWritePenalty('claude-sonnet-4'), 12.5);
      assert.equal(resolveCacheWritePenalty('gemini-2.5-pro'), 4.0);
      assert.equal(resolveCacheWritePenalty('gpt-4o'), 2.0);

      // Build a large protected prefix (~12k tokens) + ~2k tokens reclaimable (ratio ~16.6% < 28% Claude ROI, >= 10% GPT-4o ROI)
      const hugeProtected = Array.from(
        { length: 450 },
        (_, i) => `AGENTS constraint ${i + 1}: keep architecture invariants deterministic and fully backwards compatible.`,
      ).join('\n');
      const reclaimableChunk = makeCode('bigChunkTarget', 220);

      const makeMsgs = (modelID) => [
        v1UserMsg('s-roi-model', 'Inspect large codebase', modelID),
        v1ToolMsg('s-roi-model', 'read', { filePath: 'AGENTS.md' }, hugeProtected, { modelID }),
        v1ToolMsg('s-roi-model', 'read', { filePath: 'src/reclaim.ts' }, reclaimableChunk, { modelID }),
        v1ToolMsg('s-roi-model', 'edit', { filePath: 'src/reclaim.ts' }, 'Edited src/reclaim.ts', { modelID }),
        v1UserMsg('s-roi-model', 'Hot 1', modelID),
        v1UserMsg('s-roi-model', 'Hot 2', modelID),
      ];

      const cfg = {
        ...DEFAULT_CONFIG,
        hotTurns: 2,
        cacheEpochStep: 2,
        minEpochSavingsTokens: 1500, // bigChunk threshold easily met (~4k tokens)
        maxOldToolOutputChars: 800,
        cacheRoiGate: true,
        minEpochSavingsRatio: 0.28,
        pressureBypassRatio: 0.90, // keep pressure bypass inactive
        defaultContextLimit: 200000,
      };

      // On Claude (12.5x write penalty): ~16% savings is below 28% ROI -> bigChunk MUST NOT bust cache
      const claudeRes = pruneMessagesInPlace('s-roi-claude', makeMsgs('claude-sonnet-4'), cfg, dir);
      assert.equal(claudeRes.epochAdvanced, false);
      assert.equal(claudeRes.prefixMutated, false);

      // On GPT-4o (2x write penalty): effective ratio scales down to 0.10 -> ~16% passes ROI and prunes cleanly
      const gpt4oRes = pruneMessagesInPlace('s-roi-gpt4o', makeMsgs('gpt-4o'), cfg, dir);
      assert.equal(gpt4oRes.epochAdvanced, true);
      assert.equal(gpt4oRes.mutated, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accurately counts thinking/tool_result parts and non-ASCII tokens in tokens.mjs', () => {
    const asciiTokens = estimateTokens('hello world '.repeat(20));
    const cjkTokens = estimateTokens('你好世界测试上下文优化'.repeat(20));
    assert.ok(cjkTokens > asciiTokens, 'Dense non-ASCII text should yield higher token estimate per char');

    const msg = {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'x'.repeat(370) },
        { type: 'tool_result', content: 'y'.repeat(370) },
      ],
    };
    assert.ok(estimateMessageTokens(msg) >= 212);
  });
});

describe('LucidSieve v3: Multi-Message Frontier, Line-Range Rule 2 & Rule 8 Reasoning', () => {
  it('distills ALL newly arrived noisy messages in a multi-message batch with prefixMutated: false', () => {
    const dir = mkTempDir();
    try {
      const cfg = {
        ...DEFAULT_CONFIG,
        hotTurns: 6,
        frontierNoiseClean: true,
        frontierLogChars: 2000,
        maxHotToolOutputChars: 12000,
      };

      const messages = [v1UserMsg('s-frontier-batch', 'Start session')];
      const t1 = pruneMessagesInPlace('s-frontier-batch', messages, cfg, dir);
      assert.equal(t1.mutated, false);

      // Append 3 messages in one batch before next LLM transform
      const noisy1 = Array.from({ length: 40 }, () => '\x1b[90mCompiling chunk_a.js ... ok\x1b[0m').join('\n');
      const noisy2 = Array.from({ length: 60 }, (_, i) => `step_${i + 1}: executed task item_${i + 1} with long details`).join('\n');
      messages.push(
        v1ToolMsg('s-frontier-batch', 'bash', { command: 'npm run step1' }, noisy1),
        v1ToolMsg('s-frontier-batch', 'bash', { command: 'npm run step2' }, noisy2),
        v1UserMsg('s-frontier-batch', 'Proceed'),
      );

      const t2 = pruneMessagesInPlace('s-frontier-batch', messages, cfg, dir);
      assert.equal(t2.mutated, true);
      assert.equal(t2.prefixMutated, false);
      assert.equal(t2.frontierPrunedParts, 2);
      assert.equal(t2.details.some((d) => d.rule === 'frontier-noise-clean' && d.mIdx === 1), true);
      assert.equal(t2.details.some((d) => d.rule === 'frontier-log-trim' && d.mIdx === 2), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('spares disjoint line-range reads while superseding overlapping reads and post-write reads', () => {
    const dir = mkTempDir();
    try {
      const cfg = {
        ...DEFAULT_CONFIG,
        hotTurns: 2,
        cacheEpochStep: 2,
        maxOldToolOutputChars: 8000,
        cacheRoiGate: false,
      };

      const slice1 = makeCode('sliceA', 20, 1);
      const slice2 = makeCode('sliceB', 20, 101);
      const sliceOverlap = makeCode('sliceOv', 20, 50);

      const messages = [
        v1UserMsg('s-ranges', 'Read disjoint slices'),
        v1ToolMsg('s-ranges', 'read', { filePath: 'src/big.ts', startLine: 1, endLine: 100 }, slice1),
        v1ToolMsg('s-ranges', 'read', { filePath: 'src/big.ts', startLine: 101, endLine: 200 }, slice2),
        v1UserMsg('s-ranges', 'Hot 1'),
        v1UserMsg('s-ranges', 'Hot 2'),
      ];

      // Disjoint slices 1-100 and 101-200 must NOT supersede each other!
      const res1 = pruneMessagesInPlace('s-ranges', messages, cfg, dir);
      assert.equal(res1.details.some((d) => d.rule === 'superseded-read'), false);
      assert.equal(messages[1].parts[0].state.output, slice1);

      // Now add overlapping read 50-150 and advance epoch
      messages.splice(3, 0,
        v1ToolMsg('s-ranges', 'read', { filePath: 'src/big.ts', startLine: 50, endLine: 150 }, sliceOverlap),
        v1ToolMsg('s-ranges', 'read', { filePath: 'src/other.ts', startLine: 1, endLine: 20 }, makeCode('o', 10)),
      );
      const res2 = pruneMessagesInPlace('s-ranges', messages, cfg, dir);
      assert.equal(res2.epochAdvanced, true);
      assert.equal(res2.details.some((d) => d.rule === 'superseded-read' && d.mIdx === 1), true);
      assert.equal(res2.details.some((d) => d.rule === 'superseded-read' && d.mIdx === 2), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('archives oversized old reasoning blocks (Rule 8) while keeping assistant text intact and honoring maxOldReasoningChars: 0', () => {
    const dir = mkTempDir();
    try {
      const longThought = Array.from({ length: 45 }, (_, i) => `Thought step ${i + 1}: analyzing edge cases carefully.`).join('\n');
      const makeMsgs = () => [
        v1UserMsg('s-reason', 'Solve bug'),
        {
          info: { role: 'assistant', sessionID: 's-reason', modelID: 'claude-sonnet-4' },
          parts: [
            { type: 'reasoning', text: longThought },
            { type: 'text', text: 'Final concise answer: guard null token.' },
          ],
        },
        v1ToolMsg('s-reason', 'read', { filePath: 'src/a.ts' }, makeCode('a', 15)),
        v1UserMsg('s-reason', 'Hot 1'),
        v1UserMsg('s-reason', 'Hot 2'),
      ];

      const enabledCfg = {
        ...DEFAULT_CONFIG,
        hotTurns: 2,
        cacheEpochStep: 2,
        maxOldReasoningChars: 800,
        cacheRoiGate: false,
      };
      const msgs1 = makeMsgs();
      const res1 = pruneMessagesInPlace('s-reason-on', msgs1, enabledCfg, dir);
      assert.equal(res1.details.some((d) => d.rule === 'old-reasoning'), true);
      const stub = msgs1[1].parts[0].text;
      assert.match(stub, /^\[LucidSieve Vault #v\d+ \| reasoning \| 45 lines \| archived\]/);
      assert.equal(isAlreadyDistilled(stub), true);
      assert.equal(msgs1[1].parts[1].text, 'Final concise answer: guard null token.');

      const refId = stub.match(/#(v\d+)/)[1];
      const recalled = recallFromVault('s-reason-on', refId, { query: 'Thought step 45' }, dir);
      assert.equal(recalled.ok, true);
      assert.match(recalled.content, /Thought step 45/);

      const disabledCfg = { ...enabledCfg, maxOldReasoningChars: 0 };
      const msgs2 = makeMsgs();
      const res2 = pruneMessagesInPlace('s-reason-off', msgs2, disabledCfg, dir);
      assert.equal(res2.details.some((d) => d.rule === 'old-reasoning'), false);
      assert.equal(msgs2[1].parts[0].text, longThought);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('LucidSieve v3: Structural Distillers, Priority Compaction, Bounded Vault & Hot-Reload', () => {
  it('distills test runner logs, grouped grep output, and large JSON payloads cleanly', () => {
    const testLines = [
      'Running suite...',
      ...Array.from({ length: 100 }, (_, i) => `✔ test case ${i + 1} passed`),
      '✖ FAIL tests/auth.spec.ts',
      'AssertionError: expected 401 to equal 200',
      'Tests: 100 passed, 1 failed',
    ].join('\n');
    const testStub = buildHotTrimStub({ refId: 'v010', tool: 'bash', content: testLines, isError: true });
    assert.match(testStub, /Test digest: 100 passing lines collapsed/);
    assert.match(testStub, /AssertionError: expected 401 to equal 200/);
    assert.equal(testStub.includes('test case 50 passed'), false);

    const grepLines = [
      ...Array.from({ length: 14 }, (_, i) => `src/core/pruner.mjs:${i + 1}: match_${i}`),
      ...Array.from({ length: 6 }, (_, i) => `src/core/vault.mjs:${i + 1}: match_${i}`),
    ].join('\n');
    const grepStub = buildVaultStub({ refId: 'v011', tool: 'grep', content: grepLines });
    assert.match(grepStub, /Files matched \(2 files, 20 lines\): src\/core\/pruner\.mjs \(14\), src\/core\/vault\.mjs \(6\)/);

    const bigJson = JSON.stringify(
      Array.from({ length: 45 }, (_, i) => ({ id: i, name: `item_${i}`, active: true, payload: 'x'.repeat(25) })),
    );
    const jsonStub = buildVaultStub({ refId: 'v012', tool: 'http_get', content: bigJson });
    assert.match(jsonStub, /JSON Array \(45 items\)/);
    assert.match(jsonStub, /Item\[0\] keys \(4\): id, name, active, payload/);
  });

  it('tracks all files in multi-file apply_patch and preserves must-keep sections under tight maxLedgerChars', () => {
    const dir = mkTempDir();
    try {
      const patchText = [
        '*** Begin Patch',
        '*** Update File: src/one.ts',
        '@@',
        '+export const one = 1;',
        '*** Update File: src/two.ts',
        '@@',
        '+export const two = 2;',
        '*** End Patch',
      ].join('\n');
      recordToolObservation('s-comp', { tool: 'apply_patch', args: { patchText }, output: 'ok' }, dir);
      const ledger = loadLedger('s-comp', dir);
      assert.ok(ledger.filesTouched['src/one.ts']);
      assert.ok(ledger.filesTouched['src/two.ts']);

      pinAnchor('s-comp', { category: 'objective', key: 'goal', value: 'Migrate auth safely without breaking legacy tokens' }, dir);
      pinAnchor('s-comp', { category: 'invariant', key: 'strict-mode', value: 'Never drop existing columns' }, dir);
      recordToolObservation('s-comp', { tool: 'bash', args: { command: 'npm test' }, output: 'FAIL: auth spec', isError: true }, dir);

      for (let i = 0; i < 20; i++) {
        storeInVault('s-comp', { tool: 'read', target: `src/file_${i}.ts`, summary: `summary_${i}`.repeat(4), content: `line ${i}` }, dir);
      }

      const block = buildCompactionBlock('s-comp', { compaction: { maxLedgerChars: 1350, maxVaultIndexEntries: 25 } }, dir);
      assert.ok(block.length <= 1350, `Expected <= 1350 chars, got ${block.length}`);
      assert.match(block, /Migrate auth safely without breaking legacy tokens/);
      assert.match(block, /Never drop existing columns/);
      assert.match(block, /FAIL: auth spec/);
      assert.match(block, /### Anti-Lobotomy Compaction Rubric/);
      assert.ok(block.endsWith('</lucidsieve-anchor-ledger>'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces maxChars on Vault recall, resists ReDoS regexes, searches cross-session, and exposes lucidsieve_session_handoff', () => {
    const dir = mkTempDir();
    try {
      const giantMinifiedLine = 'A'.repeat(30000);
      const entry = storeInVault('s-vault-1', { tool: 'bash', target: 'bundle.js', summary: 'minified', content: giantMinifiedLine }, dir);

      const bounded = recallFromVault('s-vault-1', entry.refId, { startLine: 1, endLine: 10, maxChars: 2000 }, dir);
      assert.equal(bounded.ok, true);
      assert.equal(bounded.truncated, true);
      assert.ok(bounded.content.length <= 2100);

      // Catastrophic ReDoS pattern completes instantaneously
      const t0 = performance.now();
      const redosRes = searchVault('s-vault-1', '(a+)+$', {}, dir);
      const elapsed = performance.now() - t0;
      assert.equal(redosRes.ok, true);
      assert.ok(elapsed < 200, `Expected fast ReDoS-safe search, took ${elapsed}ms`);

      // Cross-session search fallback from an empty newer session finds s-vault-1 content
      storeInVault('s-vault-1', { tool: 'read', target: 'src/x.ts', summary: 'canary', content: 'CROSS_SESSION_CANARY_TOKEN' }, dir);
      assert.equal(searchVault('s-vault-empty', 'CROSS_SESSION_CANARY_TOKEN', {}, dir).results.length, 0);
      const crossRes = searchVault('s-vault-empty', 'CROSS_SESSION_CANARY_TOKEN', { crossSession: true }, dir);
      assert.equal(crossRes.ok, true);
      assert.equal(crossRes.results.length, 1);
      assert.equal(crossRes.results[0].sessionId, 's-vault-1');

      pinAnchor('s-vault-1', { category: 'decision', key: 'cache', value: 'Freeze prefix between epochs' }, dir);
      const handoff = handleToolCall('lucidsieve_session_handoff', { session_id: 's-vault-1', next_step: 'Deploy v3' }, dir);
      assert.equal(Boolean(handoff.isError), false);
      assert.match(handoff.content[0].text, /Freeze prefix between epochs/);
      assert.match(handoff.content[0].text, /Deploy v3/);
      assert.match(handoff.content[0].text, /#v001/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('executes frozen turns in <3ms average and hot-reloads lucidsieve.config.json changes', () => {
    const dir = mkTempDir();
    const cfgPath = path.join(dir, 'lucidsieve.config.json');
    try {
      fs.writeFileSync(cfgPath, JSON.stringify({ hotTurns: 6, maxOldReasoningChars: 1200 }, null, 2), 'utf8');
      const getConfig = createConfigLoader(cfgPath);
      assert.equal(getConfig().hotTurns, 6);

      // Update config on disk (force bypasses 1s stat debounce while checking mtimeMs change)
      fs.writeFileSync(cfgPath, JSON.stringify({ hotTurns: 3, maxOldReasoningChars: 500 }, null, 2), 'utf8');
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(cfgPath, future, future);
      assert.equal(getConfig({ force: true }).hotTurns, 3);
      assert.equal(getConfig({ force: true }).maxOldReasoningChars, 500);

      const cfg = {
        ...DEFAULT_CONFIG,
        hotTurns: 4,
        cacheEpochStep: 8,
        minEpochSavingsTokens: 50000,
      };
      const msgs = [
        v1UserMsg('s-perf', 'Start'),
        v1ToolMsg('s-perf', 'read', { filePath: 'src/a.ts' }, makeCode('a', 30)),
        v1ToolMsg('s-perf', 'read', { filePath: 'src/b.ts' }, makeCode('b', 30)),
        v1ToolMsg('s-perf', 'read', { filePath: 'src/c.ts' }, makeCode('c', 30)),
        v1ToolMsg('s-perf', 'read', { filePath: 'src/d.ts' }, makeCode('d', 30)),
        v1UserMsg('s-perf', 'Hot 1'),
        v1UserMsg('s-perf', 'Hot 2'),
        v1UserMsg('s-perf', 'Hot 3'),
        v1UserMsg('s-perf', 'Hot 4'),
      ];
      // Warmup
      pruneMessagesInPlace('s-perf', msgs, cfg, dir);

      const t0 = performance.now();
      for (let i = 0; i < 20; i++) {
        const r = pruneMessagesInPlace('s-perf', msgs, cfg, dir);
        assert.equal(r.mutated, false);
      }
      const avgMs = (performance.now() - t0) / 20;
      assert.ok(avgMs < 3.0, `Expected frozen no-op turns <3ms avg, got ${avgMs.toFixed(2)}ms`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('AI-First PERFORMANCE_PRESET keeps 10KB frontier logs and reasoning intact while still removing stale context rot', () => {
    const dir = mkTempDir();
    try {
      const activeCfg = resolveEffectiveConfig({ profile: 'performance' });
      assert.equal(activeCfg.profile, 'performance');
      assert.equal(PERFORMANCE_PRESET.hotTurns, 8);
      assert.equal(PERFORMANCE_PRESET.frontierLogChars, 0);
      assert.equal(PERFORMANCE_PRESET.maxOldReasoningChars, 0);
      assert.equal(PERFORMANCE_PRESET.cacheRoiGate, false);

      const tenKbBash = Array.from(
        { length: 220 },
        (_, i) => `[step ${String(i + 1).padStart(3, '0')}] PASS check_${i + 1}: unique detail payload_${i}`,
      ).join('\n');
      assert.ok(tenKbBash.length > 10000 && tenKbBash.length < 32000, `got ${tenKbBash.length}`);

      const longThought = Array.from({ length: 45 }, (_, i) => `Reasoning step ${i + 1}: deep analysis`).join('\n');
      const staleRead = makeCode('staleTarget', 30);

      const msgs = [
        v1UserMsg('s-ai-perf', 'Debug complex architecture'),
        {
          info: { role: 'assistant', sessionID: 's-ai-perf', modelID: 'claude-sonnet-4' },
          parts: [
            { type: 'reasoning', text: longThought },
            { type: 'text', text: 'Inspecting staleTarget.' },
          ],
        },
        v1ToolMsg('s-ai-perf', 'read', { filePath: 'src/stale.ts' }, staleRead),
        v1ToolMsg('s-ai-perf', 'edit', { filePath: 'src/stale.ts' }, 'Edited src/stale.ts'),
        // 8 hot turns follow (indices 4..11)
        v1ToolMsg('s-ai-perf', 'read', { filePath: 'src/live1.ts' }, makeCode('live1', 10)),
        v1ToolMsg('s-ai-perf', 'read', { filePath: 'src/live2.ts' }, makeCode('live2', 10)),
        v1ToolMsg('s-ai-perf', 'read', { filePath: 'src/live3.ts' }, makeCode('live3', 10)),
        v1ToolMsg('s-ai-perf', 'read', { filePath: 'src/live4.ts' }, makeCode('live4', 10)),
        v1ToolMsg('s-ai-perf', 'read', { filePath: 'src/live5.ts' }, makeCode('live5', 10)),
        v1ToolMsg('s-ai-perf', 'read', { filePath: 'src/live6.ts' }, makeCode('live6', 10)),
        v1ToolMsg('s-ai-perf', 'bash', { command: 'npm test' }, tenKbBash),
        v1UserMsg('s-ai-perf', 'Analyze results'),
      ];

      const res = pruneMessagesInPlace('s-ai-perf', msgs, activeCfg, dir);
      assert.equal(res.epochAdvanced, true);
      assert.equal(res.activeBoundary, 4);

      // 1. Old reasoning preserved 100% intact
      assert.equal(msgs[1].parts[0].text, longThought);
      assert.equal(res.details.some((d) => d.rule === 'old-reasoning'), false);

      // 2. Stale overwritten read outside 8-turn hot window pruned cleanly (no context rot)
      assert.equal(res.details.some((d) => d.rule === 'superseded-read' && d.mIdx === 2), true);

      // 3. Fresh 10KB bash log inside hot window NOT trimmed (frontierLogChars=0, maxHotToolOutputChars=32000)
      assert.equal(msgs[10].parts[0].state.output, tenKbBash);
      assert.equal(res.details.some((d) => d.rule === 'frontier-log-trim'), false);
      assert.equal(res.details.some((d) => d.rule === 'hot-soft-trim'), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('LucidSieve Adaptive Multi-Provider & Small-Window Support', () => {
  it('resolves Gambiarra Infinite model context limits accurately across providers and small workers', () => {
    assert.equal(resolveContextLimit('any-model', 200000, { hostLimit: 40960 }), 40960);
    assert.equal(resolveContextLimit('Beam 1.0 Contributor (1M)'), 1000000);
    assert.equal(resolveContextLimit('beam-1.0-contributor'), 1000000);
    assert.equal(resolveContextLimit('Tinsel Alpha (1M)'), 1000000);
    assert.equal(resolveContextLimit('tinsel-alpha'), 1000000);
    assert.equal(resolveContextLimit('Some Model (32k)'), 32768);

    // AI Horde / Uncensored / Community workers
    assert.equal(resolveContextLimit('AI Horde Auto (Fastest Live)'), 24576);
    assert.equal(resolveContextLimit('G4 MeroMero 26B Uncensored'), 24576);
    assert.equal(resolveContextLimit('Qwen 4 35B A3B (Horde)'), 24576);
    assert.equal(resolveContextLimit('Skyfall 31B v4.2 Uncensored (Horde)'), 24576);

    // BeaverAI / KoboldCPP / tiny / quantized models
    assert.equal(resolveContextLimit('Maya Eary/koboldcpp/L3-8B-Stheno-v3.2'), 16384);
    assert.equal(resolveContextLimit('pixel.dust/Qwen3.5-0.8B-Weight-Space-Programming'), 16384);
    assert.equal(resolveContextLimit('Kinoman/qwen3.8-flash-next-nvfp4-nvfp4'), 16384);
    assert.equal(resolveContextLimit('Davizig10jojo/mradermacher/S5-nano-uncensored'), 16384);
    assert.equal(resolveContextLimit('gordy12gg/qwen3.6:27b', 200000, { providerID: 'BeaverAI' }), 16384);
    assert.equal(resolveContextLimit('Liquid LFM-3 1.7B', 200000, { providerID: 'kilo' }), 16384);

    // Free routers (display names + internal slugs)
    assert.equal(resolveContextLimit('LLM7 Default (Auto Free)'), 32768);
    assert.equal(resolveContextLimit('JarvisClaw Auto Free'), 32768);
    assert.equal(resolveContextLimit('Vireonix Auto'), 32768);
    assert.equal(resolveContextLimit('OpenRouter Free Router'), 32768);
    assert.equal(resolveContextLimit('openrouter/free'), 32768);
    assert.equal(resolveContextLimit('kilo/auto'), 32768);
    assert.equal(resolveContextLimit('free-ai-35b'), 32768);

    // Large free/frontier models (including Kilo AI provider models)
    assert.equal(resolveContextLimit('DeepSeek V4.1 Flash 1214 Free'), 128000);
    assert.equal(resolveContextLimit('Nemotron 3.5 Super VL Free'), 128000);
    assert.equal(resolveContextLimit('Qwen 3.8 27B'), 128000);
    assert.equal(resolveContextLimit('Flint v1.1', 200000, { providerID: 'kilo' }), 128000);
    assert.equal(resolveContextLimit('Glyph Cluster', 200000, { providerID: 'kilo' }), 128000);
    assert.equal(resolveContextLimit('Particle 1', 200000, { providerID: 'kilo' }), 128000);
    assert.equal(resolveContextLimit('Big Pickle'), 200000);
    assert.equal(resolveContextLimit('Nemotron 3 Ultra 550B', 200000, { providerID: 'kilo-ai' }), 200000);
  });

  it('adaptConfigForContextLimit leaves PERFORMANCE_PRESET intact on >65K models and scales down safely on 16K-32K models', () => {
    const perfCfg = { ...DEFAULT_CONFIG, ...PERFORMANCE_PRESET };
    assert.equal(adaptConfigForContextLimit(perfCfg, 128000), perfCfg);
    assert.equal(adaptConfigForContextLimit(perfCfg, 200000), perfCfg);
    assert.equal(adaptConfigForContextLimit(perfCfg, 1000000), perfCfg);

    const tight16k = adaptConfigForContextLimit(perfCfg, 16384);
    assert.equal(tight16k.hotTurns, 3);
    assert.equal(tight16k.maxOldToolOutputChars, 1000);
    assert.ok(tight16k.maxHotToolOutputChars <= 12000);
    assert.equal(tight16k.compaction.maxLedgerChars, 2600);
    assert.equal(tight16k.compaction.triggerRatio, 0.58);

    const mid32k = adaptConfigForContextLimit(perfCfg, 32768);
    assert.equal(mid32k.hotTurns, 4);
    assert.equal(mid32k.maxOldToolOutputChars, 1800);
    assert.equal(mid32k.compaction.maxLedgerChars, 4000);

    // Respects maxHotToolOutputChars: 0 disabled setting
    const hotDisabled = adaptConfigForContextLimit({ ...perfCfg, maxHotToolOutputChars: 0 }, 16384);
    assert.equal(hotDisabled.maxHotToolOutputChars, 0);
  });

  it('V1 plugin discovers host model limits from config hook and client.config.providers() for adaptive pruning & compaction', async () => {
    const dir = mkTempDir();
    const prevDataDir = process.env.LUCIDSIEVE_DATA_DIR;
    process.env.LUCIDSIEVE_DATA_DIR = dir;
    try {
      let summarizeCount = 0;
      const hooks = await LucidSievePlugin({
        directory: dir,
        configOverride: { ...PERFORMANCE_PRESET, compaction: { ...PERFORMANCE_PRESET.compaction, autoTrigger: true, cooldownMs: 0, minTurnsBetween: 1 } },
        client: {
          config: {
            providers: async () => ({
              providers: {
                llm7: {
                  models: {
                    'custom-free-router': { limit: { context: 16384 } },
                  },
                },
              },
            }),
          },
          session: {
            summarize: async () => {
              summarizeCount++;
              return { ok: true };
            },
          },
        },
      });

      // Also feed a provider model via config hook
      await hooks.config({
        skills: { paths: [] },
        provider: {
          myhorde: {
            models: {
              'custom-horde-worker': { limit: { context: 16384 } },
            },
          },
        },
      });

      // Build 5 turns with ~11K tokens total (> 58% of 16384 = 9502 tokens) using myhorde/custom-horde-worker
      const messages = [
        { info: { role: 'user', sessionID: 's-host-lim', providerID: 'myhorde', modelID: 'custom-horde-worker' }, parts: [{ type: 'text', text: 'Work on module' }] },
        { info: { role: 'assistant', sessionID: 's-host-lim', providerID: 'myhorde', modelID: 'custom-horde-worker' }, parts: [{ type: 'tool', tool: 'read', state: { status: 'completed', input: { filePath: 'src/a.ts' }, output: makeCode('a', 180) } }] },
        { info: { role: 'assistant', sessionID: 's-host-lim', providerID: 'myhorde', modelID: 'custom-horde-worker' }, parts: [{ type: 'tool', tool: 'edit', state: { status: 'completed', input: { filePath: 'src/a.ts' }, output: 'Edited' } }] },
        { info: { role: 'assistant', sessionID: 's-host-lim', providerID: 'myhorde', modelID: 'custom-horde-worker' }, parts: [{ type: 'tool', tool: 'bash', state: { status: 'completed', input: { command: 'npm test' }, output: 'x'.repeat(28000) } }] },
        { info: { role: 'user', sessionID: 's-host-lim', providerID: 'myhorde', modelID: 'custom-horde-worker' }, parts: [{ type: 'text', text: 'Continue' }] },
      ];

      await hooks['experimental.chat.messages.transform']({ sessionID: 's-host-lim' }, { messages });
      const ledger = loadLedger('s-host-lim', dir);
      assert.equal(ledger.stats.lastContextLimit, 16384);
      // Adapted hotTurns=3 allowed pruning index 1 (superseded read of src/a.ts) even though PERFORMANCE_PRESET normally has hotTurns=8!
      assert.match(messages[1].parts[0].state.output, /^\[LucidSieve Vault #v\d+/);
      // Adapted maxHotToolOutputChars scaled below 28KB so hot-soft-trim also protected the 16K window!
      assert.match(messages[3].parts[0].state.output, /^\[LucidSieve Vault #v\d+.*hot-trim\]/);

      // Second session using client.config.providers() limit (llm7/custom-free-router = 16384)
      const msgs2 = [
        { info: { role: 'user', sessionID: 's-client-lim', providerID: 'llm7', modelID: 'custom-free-router' }, parts: [{ type: 'text', text: 'x'.repeat(38000) }] },
      ];
      await hooks['experimental.chat.messages.transform']({ sessionID: 's-client-lim' }, { messages: msgs2 });
      const ledger2 = loadLedger('s-client-lim', dir);
      assert.equal(ledger2.stats.lastContextLimit, 16384);
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(summarizeCount >= 1);
    } finally {
      if (prevDataDir === undefined) delete process.env.LUCIDSIEVE_DATA_DIR;
      else process.env.LUCIDSIEVE_DATA_DIR = prevDataDir;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('simulates LucidSieve version evolution (v1 -> v2 -> v3 -> v3.1 -> v5.1 -> v6.0) via runVersionSimulation and /api/versions', async () => {
    const sim = runVersionSimulation({ turns: 36, outputKb: 6, model: 'claude-sonnet-4' });
    assert.equal(sim.versions.length, 8);
    assert.deepEqual(
      sim.versions.map((v) => v.id),
      ['baseline', 'v1', 'v2', 'v3', 'v3-performance', 'v3-accelerated', 'v5-performance', 'v6-adaptive'],
    );
    for (const v of sim.versions.filter((x) => x.id !== 'baseline')) {
      assert.ok(v.finalTokens < sim.rawBaselineTokens, `Expected ${v.id} to reduce tokens vs baseline`);
    }
    const adaptive = sim.versions.find(v => v.id === 'v6-adaptive');
    const previous = sim.versions.find(v => v.id === 'v5-performance');
    assert.ok(adaptive.cost.optimizedUsd < previous.cost.optimizedUsd);
    assert.equal(adaptive.rulesFired.includes('frontier-log-trim'), true);
    const perfVer = sim.versions.find((v) => v.id === 'v3-performance');
    assert.equal(perfVer.rulesFired.includes('frontier-log-trim'), false);
    assert.equal(perfVer.rulesFired.includes('old-reasoning'), false);
    assert.ok(sim.bestCost?.id);
    assert.equal(sim.bestQuality?.id, 'v3-performance');

    const { server, url } = await startLabServer({ port: 0 });
    try {
      const res = await fetch(`${url}/api/versions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ turns: 12, outputKb: 4, model: 'claude-sonnet-4' }),
      });
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.versions.length, 8);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
