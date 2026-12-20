import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ACCELERATED_PRESET, DEFAULT_CONFIG, loadConfig } from '../src/core/config.mjs';
import { extractAllTargetPathsFromArgs, extractTargetPathFromArgs } from '../src/core/ledger.mjs';
import { buildHotTrimStub, buildWriteInputStub, isAlreadyDistilled } from '../src/core/noise-trimmer.mjs';
import { pruneMessagesInPlace } from '../src/core/pruner.mjs';
import { recallFromVault } from '../src/core/vault.mjs';

function mkTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lucidsieve-v2-rules-'));
}

function makeBigCode(label, lines = 90) {
  return Array.from(
    { length: lines },
    (_, i) => `export function ${label}_${i}() { return "payload_${label}_line_${i + 1}"; }`,
  ).join('\n');
}

function v1ToolMsg(sessionID, tool, input, output = '', status = 'completed') {
  return {
    info: { role: 'assistant', sessionID },
    parts: [
      {
        type: 'tool',
        tool,
        state: { status, input, output },
      },
    ],
  };
}

function v2ToolMsg(toolName, args, output = '') {
  return {
    role: 'assistant',
    content: [
      {
        type: 'tool-invocation',
        toolName,
        args,
        output,
      },
    ],
  };
}

function v1UserMsg(sessionID, text) {
  return {
    info: { role: 'user', sessionID },
    parts: [{ type: 'text', text }],
  };
}

describe('Config & Stub Builders for Pruner V2 Rules', () => {
  it('exposes maxWriteInputChars and maxHotToolOutputChars in DEFAULT_CONFIG, ACCELERATED_PRESET, and lucidsieve.config.json', () => {
    assert.equal(DEFAULT_CONFIG.maxWriteInputChars, 1800);
    assert.equal(DEFAULT_CONFIG.maxHotToolOutputChars, 12000);
    assert.equal(DEFAULT_CONFIG.frontierNoiseClean, true);
    assert.equal(DEFAULT_CONFIG.frontierLogChars, 4200);
    assert.equal(DEFAULT_CONFIG.cacheRoiGate, true);
    assert.equal(DEFAULT_CONFIG.minEpochSavingsRatio, 0.28);
    assert.equal(DEFAULT_CONFIG.pressureBypassRatio, 0.45);
    assert.equal(ACCELERATED_PRESET.maxWriteInputChars, 800);
    assert.equal(ACCELERATED_PRESET.maxHotToolOutputChars, 4500);
    assert.equal(ACCELERATED_PRESET.frontierLogChars, 2800);
    assert.equal(ACCELERATED_PRESET.minEpochSavingsRatio, 0.22);

    const loaded = loadConfig();
    assert.equal(loaded.profile, 'adaptive');
    assert.equal(loaded.hotTurns, 8);
    assert.equal(loaded.maxOldToolOutputChars, 6000);
    assert.equal(loaded.maxWriteInputChars, 8000);
    assert.equal(loaded.maxHotToolOutputChars, 32000);
    assert.equal(loaded.maxOldReasoningChars, 0);
    assert.equal(loaded.frontierNoiseClean, true);
    assert.equal(loaded.frontierLogChars, 4200);
    assert.equal(loaded.cacheRoiGate, false);
    assert.equal(loaded.minEpochSavingsRatio, 0.28);
    assert.equal(loaded.pressureBypassRatio, 0.45);
  });

  it('builds cache-stable stubs recognized by isAlreadyDistilled', () => {
    const writeStub = buildWriteInputStub({
      refId: 'v001',
      tool: 'write_file',
      target: 'src/engine.mjs',
      field: 'content',
      content: makeBigCode('engine', 40),
    });
    assert.ok(writeStub.startsWith('[LucidSieve Vault #v001 | write_file src/engine.mjs | input.content archived | 40 lines]'));
    assert.ok(writeStub.includes('lucidsieve_vault_recall(ref_id="v001")'));
    assert.equal(isAlreadyDistilled(writeStub), true);

    const hotStub = buildHotTrimStub({
      refId: 'v002',
      tool: 'bash',
      target: '',
      content: '\x1b[32mline1\x1b[0m\nrepeated frame\nrepeated frame\nrepeated frame\nAssertionError: boom\nline3\n',
      isError: true,
    });
    assert.ok(hotStub.startsWith('[LucidSieve Vault #v002 | bash | 7 lines | hot-trim]'));
    assert.equal(/\x1b\[/.test(hotStub), false);
    assert.ok(hotStub.includes('repeated frame (×3)'));
    assert.ok(hotStub.includes('AssertionError: boom'));
    assert.ok(hotStub.endsWith('lucidsieve_vault_recall(ref_id="v002")'));
    assert.equal(isAlreadyDistilled(hotStub), true);
  });
});

describe('Rule 6: oversized-write-input', () => {
  it('prunes giant write_file content, edit newString, and apply_patch patchText outside Hot Window, spares AGENTS.md, and recalls losslessly', () => {
    const dir = mkTempDir();
    try {
      const cfg = {
        ...DEFAULT_CONFIG,
        hotTurns: 2,
        cacheEpochStep: 2,
        maxWriteInputChars: 1200,
        maxOldToolOutputChars: 1800,
      };

      const bigWriteContent = makeBigCode('widget', 60);
      const bigEditNewString = makeBigCode('patchedHelper', 55);
      const bigPatchText = `*** Begin Patch\n*** Update File: src/router.ts\n@@\n${makeBigCode('route', 55)}\n*** End Patch`;
      const bigAgentsContent = makeBigCode('agentsPolicy', 60);
      const hotWriteContent = makeBigCode('hotModule', 60);

      const messages = [
        v1UserMsg('s-r6', 'Refactor widget, router, and docs'),
        // Empty output write_file should STILL have its giant input.content pruned
        v1ToolMsg('s-r6', 'write_file', { filePath: 'src/widget.ts', content: bigWriteContent }, ''),
        // Protected file AGENTS.md must remain untouched
        v1ToolMsg('s-r6', 'write_file', { filePath: 'AGENTS.md', content: bigAgentsContent }, 'Wrote AGENTS.md'),
        // V1 edit with oversized newString
        v1ToolMsg('s-r6', 'edit', { filePath: 'src/helper.ts', oldString: 'old()', newString: bigEditNewString }, 'Edited'),
        // V2 apply_patch with oversized patchText and empty output
        v2ToolMsg('apply_patch', { patchText: bigPatchText }, ''),
        // Hot Window (last 2 turns)
        v1ToolMsg('s-r6', 'write_file', { filePath: 'src/hot.ts', content: hotWriteContent }, 'Wrote src/hot.ts'),
        v1UserMsg('s-r6', 'Verify tests'),
      ];

      const res = pruneMessagesInPlace('s-r6', messages, cfg, dir);
      assert.equal(res.mutated, true);
      assert.equal(res.epochAdvanced, true);
      assert.equal(res.activeBoundary, 5);

      const rule6Details = res.details.filter((d) => d.rule === 'oversized-write-input');
      assert.equal(rule6Details.length, 3);

      // 1. write_file content archived + lossless recall
      const writeStub = messages[1].parts[0].state.input.content;
      assert.match(writeStub, /^\[LucidSieve Vault #v\d+ \| write_file src\/widget\.ts \| input\.content archived \| 60 lines\]/);
      assert.match(writeStub, /lucidsieve_vault_recall\(ref_id="v\d+"\)/);
      const writeRef = writeStub.match(/#(v\d+)/)[1];
      const recalledWrite = recallFromVault('s-r6', writeRef, { startLine: 1, endLine: 60 }, dir);
      assert.equal(recalledWrite.ok, true);
      assert.match(recalledWrite.content, /widget_0/);
      assert.match(recalledWrite.content, /widget_59/);

      // 2. Protected AGENTS.md completely untouched
      assert.equal(messages[2].parts[0].state.input.content, bigAgentsContent);

      // 3. edit newString archived + lossless recall
      const editStub = messages[3].parts[0].state.input.newString;
      assert.match(editStub, /^\[LucidSieve Vault #v\d+ \| edit src\/helper\.ts \| input\.newString archived \| 55 lines\]/);
      const editRef = editStub.match(/#(v\d+)/)[1];
      const recalledEdit = recallFromVault('s-r6', editRef, { query: 'patchedHelper_54' }, dir);
      assert.equal(recalledEdit.ok, true);
      assert.match(recalledEdit.content, /patchedHelper_54/);

      // 4. V2 apply_patch patchText archived + lossless recall
      const patchStub = messages[4].content[0].args.patchText;
      assert.match(patchStub, /^\[LucidSieve Vault #v\d+ \| apply_patch src\/router\.ts \| input\.patchText archived \|/);
      const patchRef = patchStub.match(/#(v\d+)/)[1];
      const recalledPatch = recallFromVault('s-r6', patchRef, { query: 'route_54' }, dir);
      assert.equal(recalledPatch.ok, true);
      assert.match(recalledPatch.content, /route_54/);

      // 5. Hot window write input untouched
      assert.equal(messages[5].parts[0].state.input.content, hotWriteContent);

      // 6. Second pass is idempotent / cache-stable
      const pass2 = pruneMessagesInPlace('s-r6', messages, cfg, dir);
      assert.equal(pass2.mutated, false);
      assert.equal(pass2.prunedParts, 0);
      assert.equal(pass2.tokensSaved, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports oversized-write-input in dryRun without mutating a single byte', () => {
    const dir = mkTempDir();
    try {
      const cfg = {
        ...DEFAULT_CONFIG,
        hotTurns: 2,
        cacheEpochStep: 2,
        maxWriteInputChars: 1000,
      };

      const bigContent = makeBigCode('dryRunTarget', 70);
      const messages = [
        v1UserMsg('s-dry', 'Write module'),
        v1ToolMsg('s-dry', 'write_file', { filePath: 'src/dry.ts', content: bigContent }, 'ok'),
        v1ToolMsg('s-dry', 'edit', { filePath: 'src/dry.ts', patchText: makeBigCode('patch', 50) }, ''),
        v1UserMsg('s-dry', 'Hot 1'),
        v1UserMsg('s-dry', 'Hot 2'),
      ];

      const beforeSnapshot = JSON.stringify(messages);
      const res = pruneMessagesInPlace('s-dry', messages, cfg, dir, { dryRun: true });
      const afterSnapshot = JSON.stringify(messages);

      assert.equal(res.dryRun, true);
      assert.equal(res.mutated, false);
      assert.equal(afterSnapshot, beforeSnapshot);
      assert.ok(res.tokensSaved > 500);

      const r6 = res.details.filter((d) => d.rule === 'oversized-write-input');
      assert.equal(r6.length, 2);
      assert.equal(r6[0].tool, 'write_file');
      assert.equal(r6[0].target, 'src/dry.ts');
      assert.ok(r6[0].tokensSaved > 0);
      assert.ok(r6[0].beforePreview.length > 0);
      assert.ok(r6[0].afterPreview.startsWith('[LucidSieve Vault #dry-'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('counts oversized write inputs in estimateReclaimableInRange to advance epoch when savings exceed minEpochSavingsTokens', () => {
    const dir = mkTempDir();
    try {
      const cfg = {
        ...DEFAULT_CONFIG,
        hotTurns: 2,
        cacheEpochStep: 10, // High turn step so only savings threshold can trigger epoch
        minEpochSavingsTokens: 1000,
        maxWriteInputChars: 1000,
      };

      const hugeWrite = makeBigCode('epochTrigger', 150);
      const messages = [
        v1UserMsg('s-est', 'Generate large file'),
        v1ToolMsg('s-est', 'write_file', { filePath: 'src/huge.ts', content: hugeWrite }, 'ok'),
        v1UserMsg('s-est', 'Hot 1'),
        v1UserMsg('s-est', 'Hot 2'),
      ];

      const res = pruneMessagesInPlace('s-est', messages, cfg, dir);
      assert.equal(res.epochAdvanced, true);
      assert.equal(res.activeBoundary, 2);
      assert.equal(res.details.some((d) => d.rule === 'oversized-write-input'), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Rule 7: hot-soft-trim', () => {
  it('soft-trims a 20KB+ hot-window bash log with ANSI + repeated frames, preserves errors + head/tail + lossless recall, and is cache-stable on pass 2', () => {
    const dir = mkTempDir();
    try {
      const cfg = {
        ...DEFAULT_CONFIG,
        hotTurns: 4,
        cacheEpochStep: 4,
        maxHotToolOutputChars: 12000,
      };

      const headLines = Array.from({ length: 14 }, (_, i) => `\x1b[32m[INFO]\x1b[0m boot step ${i + 1} initialized`);
      const spinnerAndNoise = [
        '\rProgress 10%\rProgress 50%\rProgress 100% complete',
        ...Array.from({ length: 420 }, () => '\x1b[90mCompiling chunk vendor-bundle-0042.js ... ok\x1b[0m'),
      ];
      const errorLines = [
        '\x1b[31mFAIL src/auth/session.test.ts\x1b[0m',
        'AssertionError: expected token TTL 3600 to equal 7200',
        'TypeError: Cannot read properties of undefined (reading "refresh")',
      ];
      const tailLines = Array.from({ length: 14 }, (_, i) => `[SUMMARY] suite tail marker ${i + 1}`);

      const giantBashLog = [...headLines, ...spinnerAndNoise, ...errorLines, ...tailLines].join('\n');
      assert.ok(giantBashLog.length > 20000, `Expected >20KB log, got ${giantBashLog.length}`);

      const messages = [
        v1UserMsg('s-hot', 'Run the full test suite'),
        v1ToolMsg('s-hot', 'bash', { command: 'npm test' }, giantBashLog, 'error'),
        v1UserMsg('s-hot', 'Analyze the failure'),
      ];

      // Pass 1: activeBoundary stays 0, yet Rule 7 soft-trims the giant hot-window output
      const pass1 = pruneMessagesInPlace('s-hot', messages, cfg, dir);
      assert.equal(pass1.mutated, true);
      assert.equal(pass1.activeBoundary, 0);
      assert.equal(pass1.epochAdvanced, false);
      assert.equal(pass1.prunedParts, 1);
      assert.ok(pass1.tokensSaved > 4000);
      assert.equal(pass1.details.length, 1);
      assert.equal(pass1.details[0].rule, 'hot-soft-trim');

      const trimmed = messages[1].parts[0].state.output;
      assert.match(trimmed, /^\[LucidSieve Vault #v\d+ \| bash \| \d+ lines \| hot-trim\]/);
      // ANSI stripped
      assert.equal(/\x1b\[/.test(trimmed), false);
      // Error lines preserved
      assert.match(trimmed, /FAIL src\/auth\/session\.test\.ts/);
      assert.match(trimmed, /AssertionError: expected token TTL 3600/);
      assert.match(trimmed, /TypeError: Cannot read properties of undefined/);
      // Head and tail preserved
      assert.match(trimmed, /\[INFO\] boot step 1 initialized/);
      assert.match(trimmed, /\[SUMMARY\] suite tail marker 14/);
      // Exact recall hint at end
      const refMatch = trimmed.match(/#(v\d+)/);
      assert.ok(refMatch);
      assert.ok(trimmed.endsWith(`lucidsieve_vault_recall(ref_id="${refMatch[1]}")`));

      // Lossless Vault recall returns exact raw content (including ANSI & repeated lines)
      const recalled = recallFromVault('s-hot', refMatch[1], { query: 'AssertionError' }, dir);
      assert.equal(recalled.ok, true);
      assert.match(recalled.content, /AssertionError: expected token TTL 3600/);
      assert.equal(recalled.totalLines, giantBashLog.split(/\r?\n/).length);

      // Pass 2: strictly cache-stable no-op!
      const snapshotAfterPass1 = trimmed;
      const pass2 = pruneMessagesInPlace('s-hot', messages, cfg, dir);
      assert.equal(pass2.mutated, false);
      assert.equal(pass2.prunedParts, 0);
      assert.equal(pass2.tokensSaved, 0);
      assert.equal(messages[1].parts[0].state.output, snapshotAfterPass1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is completely disabled when maxHotToolOutputChars is 0', () => {
    const dir = mkTempDir();
    try {
      const cfg = {
        ...DEFAULT_CONFIG,
        hotTurns: 4,
        maxHotToolOutputChars: 0,
      };

      const giantOutput = Array.from({ length: 450 }, (_, i) => `hot log output line ${i + 1} with padding payload`).join('\n');
      assert.ok(giantOutput.length > 20000);

      const messages = [
        v1UserMsg('s-hot-off', 'Run verbose build'),
        v1ToolMsg('s-hot-off', 'bash', { command: 'npm run build' }, giantOutput),
      ];

      const res = pruneMessagesInPlace('s-hot-off', messages, cfg, dir);
      assert.equal(res.mutated, false);
      assert.equal(res.prunedParts, 0);
      assert.equal(res.tokensSaved, 0);
      assert.equal(messages[1].parts[0].state.output, giantOutput);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('spares protected files like AGENTS.md even when oversized inside Hot Window', () => {
    const dir = mkTempDir();
    try {
      const cfg = {
        ...DEFAULT_CONFIG,
        hotTurns: 4,
        maxHotToolOutputChars: 12000,
      };

      const giantAgents = Array.from({ length: 500 }, (_, i) => `AGENTS policy rule ${i + 1} mandatory constraint`).join('\n');
      assert.ok(giantAgents.length > 20000);

      const messages = [
        v1UserMsg('s-hot-prot', 'Read AGENTS.md'),
        v1ToolMsg('s-hot-prot', 'read', { filePath: 'AGENTS.md' }, giantAgents),
      ];

      const res = pruneMessagesInPlace('s-hot-prot', messages, cfg, dir);
      assert.equal(res.mutated, false);
      assert.equal(res.prunedParts, 0);
      assert.equal(messages[1].parts[0].state.output, giantAgents);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('v2 Cache-Profitable: Frontier Distillation, Multi-file Patch Protection & Cache-ROI Gate', () => {
  it('frontier-noise-clean strips ANSI, spinners, and repeated frames losslessly at tail with prefixMutated: false and frontierPrunedParts: 1', () => {
    const dir = mkTempDir();
    try {
      const cfg = {
        ...DEFAULT_CONFIG,
        hotTurns: 6,
        frontierNoiseClean: true,
        frontierLogChars: 4200,
      };

      const noisyTailOutput = [
        '\x1b[36m> build:client\x1b[0m',
        '\rDownloading 10%\rDownloading 60%\rDownloading 100% done',
        ...Array.from({ length: 45 }, () => '\x1b[90mCompiling shared chunk vendor.js ... ok\x1b[0m'),
        '\x1b[32mBuild succeeded in 1.2s\x1b[0m',
      ].join('\n');
      assert.ok(noisyTailOutput.length > 1500 && noisyTailOutput.length < 4200);

      const messages = [
        v1UserMsg('s-fnc', 'Build the project'),
        v1ToolMsg('s-fnc', 'read', { filePath: 'src/index.ts' }, 'export const version = 1;\n'),
        v1ToolMsg('s-fnc', 'bash', { command: 'npm run build' }, noisyTailOutput),
      ];

      const pass1 = pruneMessagesInPlace('s-fnc', messages, cfg, dir);
      assert.equal(pass1.mutated, true);
      assert.equal(pass1.prefixMutated, false);
      assert.equal(pass1.frontierPrunedParts, 1);
      assert.equal(pass1.prunedParts, 1);
      assert.equal(pass1.epochAdvanced, false);
      assert.equal(pass1.details.length, 1);
      assert.equal(pass1.details[0].rule, 'frontier-noise-clean');
      assert.equal(pass1.details[0].refId, null);

      const cleaned = messages[2].parts[0].state.output;
      assert.equal(/\x1b\[/.test(cleaned), false);
      assert.match(cleaned, /Downloading 100% done/);
      assert.match(cleaned, /Compiling shared chunk vendor\.js \.\.\. ok \(×45\)/);
      assert.match(cleaned, /Build succeeded in 1\.2s/);

      // Second pass must be a clean no-op
      const pass2 = pruneMessagesInPlace('s-fnc', messages, cfg, dir);
      assert.equal(pass2.mutated, false);
      assert.equal(pass2.prefixMutated, false);
      assert.equal(pass2.frontierPrunedParts, 0);
      assert.equal(pass2.prunedParts, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('frontier-log-trim trims ~6KB bash output at tail with prefixMutated: false, while ~6KB read of source code at tail stays 100% untouched', () => {
    const dir = mkTempDir();
    try {
      const cfg = {
        ...DEFAULT_CONFIG,
        hotTurns: 6,
        frontierNoiseClean: true,
        frontierLogChars: 4200,
        maxHotToolOutputChars: 12000,
      };

      // ~6KB unique bash log (exceeds frontierLogChars=4200 even after collapseDuplicateLines)
      const bashLines = Array.from(
        { length: 95 },
        (_, i) => `[test ${String(i + 1).padStart(3, '0')}] PASS integration/suite_${i + 1}.spec.ts (${10 + i}ms) -- hash=${i}abc`,
      );
      const sixKbBash = bashLines.join('\n');
      assert.ok(sixKbBash.length > 5500 && sixKbBash.length < 8000, `Expected ~6KB bash log, got ${sixKbBash.length}`);

      const bashMessages = [
        v1UserMsg('s-flt-bash', 'Run integration suite'),
        v1ToolMsg('s-flt-bash', 'bash', { command: 'npm test' }, sixKbBash),
      ];

      const bashRes = pruneMessagesInPlace('s-flt-bash', bashMessages, cfg, dir);
      assert.equal(bashRes.mutated, true);
      assert.equal(bashRes.prefixMutated, false);
      assert.equal(bashRes.frontierPrunedParts, 1);
      assert.equal(bashRes.prunedParts, 1);
      assert.equal(bashRes.details[0].rule, 'frontier-log-trim');

      const trimmed = bashMessages[1].parts[0].state.output;
      assert.match(trimmed, /^\[LucidSieve Vault #v\d+ \| bash \| 95 lines \| hot-trim\]/);
      const refMatch = trimmed.match(/#(v\d+)/);
      assert.ok(refMatch);
      const recalled = recallFromVault('s-flt-bash', refMatch[1], { startLine: 1, endLine: 95 }, dir);
      assert.equal(recalled.ok, true);
      assert.equal(recalled.totalLines, 95);
      assert.match(recalled.content, /1: \[test 001\] PASS integration\/suite_1\.spec\.ts/);
      assert.match(recalled.content, /95: \[test 095\] PASS integration\/suite_95\.spec\.ts/);

      // ~6KB read of source code at tail must remain 100% untouched
      const sixKbCode = makeBigCode('activeSource', 75);
      assert.ok(sixKbCode.length > 5500 && sixKbCode.length < 8000, `Expected ~6KB code read, got ${sixKbCode.length}`);

      const readMessages = [
        v1UserMsg('s-flt-read', 'Inspect source file'),
        v1ToolMsg('s-flt-read', 'read', { filePath: 'src/engine.ts' }, sixKbCode),
      ];

      const readRes = pruneMessagesInPlace('s-flt-read', readMessages, cfg, dir);
      assert.equal(readRes.mutated, false);
      assert.equal(readRes.prefixMutated, false);
      assert.equal(readRes.frontierPrunedParts, 0);
      assert.equal(readRes.prunedParts, 0);
      assert.equal(readMessages[1].parts[0].state.output, sixKbCode);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('protects multi-file apply_patch touching src/app.ts first and AGENTS.md second from Rule 6', () => {
    const dir = mkTempDir();
    try {
      const cfg = {
        ...DEFAULT_CONFIG,
        hotTurns: 2,
        cacheEpochStep: 2,
        maxWriteInputChars: 800,
      };

      const multiFilePatch = [
        '*** Begin Patch',
        '*** Update File: src/app.ts',
        '@@',
        makeBigCode('appUpdate', 40),
        '*** Update File: AGENTS.md',
        '@@',
        '+Always keep repository governance invariants intact.',
        '*** End Patch',
      ].join('\n');

      assert.deepEqual(extractAllTargetPathsFromArgs({ patchText: multiFilePatch }), ['src/app.ts', 'AGENTS.md']);
      assert.equal(extractTargetPathFromArgs({ patchText: multiFilePatch }), 'src/app.ts');

      const messages = [
        v1UserMsg('s-multipatch', 'Update app and AGENTS.md'),
        v2ToolMsg('apply_patch', { patchText: multiFilePatch }, 'Applied patch to 2 files'),
        v1ToolMsg('s-multipatch', 'read', { filePath: 'src/other.ts' }, 'export const ok = true;\n'),
        v1UserMsg('s-multipatch', 'Hot 1'),
        v1UserMsg('s-multipatch', 'Hot 2'),
      ];

      const res = pruneMessagesInPlace('s-multipatch', messages, cfg, dir);
      assert.equal(res.mutated, false);
      assert.equal(res.details.some((d) => d.rule === 'oversized-write-input'), false);
      assert.equal(messages[1].content[0].args.patchText, multiFilePatch);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cacheRoiGate skips low-ROI prefix invalidation when cachedPrefixTokens >= 3000 and ratio < 0.28, while pressureBypassRatio >= 0.45 still advances', () => {
    const dir = mkTempDir();
    try {
      // Build a large cached prefix (>= 3000 tokens) where only a small ~700-token output is reclaimable (< 28% ROI)
      const largeProtectedAgents = Array.from(
        { length: 240 },
        (_, i) => `AGENTS invariant ${i + 1}: never discard architectural specification constraints or break compatibility.`,
      ).join('\n');
      const smallReclaimable = Array.from(
        { length: 30 },
        (_, i) => `old read line ${i + 1}: export const item_${i} = "some_module_value_${i}";`,
      ).join('\n');

      const makeMessages = (modelID = 'claude-sonnet-4') => [
        { info: { role: 'user', sessionID: 's-roi', modelID }, parts: [{ type: 'text', text: 'Analyze architecture' }] },
        {
          info: { role: 'assistant', sessionID: 's-roi', modelID },
          parts: [{ type: 'tool', tool: 'read', state: { status: 'completed', input: { filePath: 'AGENTS.md' }, output: largeProtectedAgents } }],
        },
        {
          info: { role: 'assistant', sessionID: 's-roi', modelID },
          parts: [{ type: 'tool', tool: 'read', state: { status: 'completed', input: { filePath: 'src/small.ts' }, output: smallReclaimable } }],
        },
        {
          info: { role: 'assistant', sessionID: 's-roi', modelID },
          parts: [{ type: 'tool', tool: 'edit', state: { status: 'completed', input: { filePath: 'src/small.ts' }, output: 'Edited src/small.ts' } }],
        },
        { info: { role: 'user', sessionID: 's-roi', modelID }, parts: [{ type: 'text', text: 'Hot 1' }] },
        { info: { role: 'user', sessionID: 's-roi', modelID }, parts: [{ type: 'text', text: 'Hot 2' }] },
      ];

      // 1. High context limit (claude-sonnet-4 = 200k): pressure < 0.45, cachedPrefixTokens >= 3000, savings ratio < 0.28 -> ROI gate blocks epoch
      const lowPressureMessages = makeMessages('claude-sonnet-4');
      const lowPressureCfg = {
        ...DEFAULT_CONFIG,
        hotTurns: 2,
        cacheEpochStep: 2,
        minEpochSavingsTokens: 6000,
        maxOldToolOutputChars: 800,
        cacheRoiGate: true,
        minEpochSavingsRatio: 0.28,
        pressureBypassRatio: 0.45,
      };
      const blockedRes = pruneMessagesInPlace('s-roi-block', lowPressureMessages, lowPressureCfg, dir);
      assert.equal(blockedRes.epochAdvanced, false);
      assert.equal(blockedRes.activeBoundary, 0);
      assert.equal(blockedRes.prefixMutated, false);
      assert.equal(blockedRes.mutated, false);

      // 2. Tight context limit (custom-small falling back to defaultContextLimit=12000): pressure >= 0.45 -> pressure bypass advances epoch!
      const highPressureMessages = makeMessages('custom-small-model');
      const highPressureCfg = {
        ...lowPressureCfg,
        defaultContextLimit: 12000,
      };
      const bypassRes = pruneMessagesInPlace('s-roi-bypass', highPressureMessages, highPressureCfg, dir);
      assert.equal(bypassRes.epochAdvanced, true);
      assert.equal(bypassRes.activeBoundary, 4);
      assert.equal(bypassRes.prefixMutated, true);
      assert.equal(bypassRes.mutated, true);
      assert.match(highPressureMessages[2].parts[0].state.output, /^\[LucidSieve Vault #v\d+ \| read src\/small\.ts/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
