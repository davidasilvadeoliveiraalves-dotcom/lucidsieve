import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DEFAULT_CONFIG } from '../src/core/config.mjs';
import { pruneMessagesInPlace } from '../src/core/pruner.mjs';
import { recallFromVault } from '../src/core/vault.mjs';

function mkTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lucidsieve-pruner-'));
}

function makeBigText(label, lines = 120) {
  return Array.from({ length: lines }, (_, i) => `${label} line ${i + 1}: const x${i} = "payload_${i}";`).join('\n');
}

function v1ToolMsg(sessionID, tool, input, output, status = 'completed') {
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

function v1UserMsg(sessionID, text) {
  return {
    info: { role: 'user', sessionID },
    parts: [{ type: 'text', text }],
  };
}

describe('Cache-Stable Epoch Pruner', () => {
  it('keeps changed results and successful output followed by an error, even during an epoch', (t) => {
    const dir = mkTempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const original = 'before'.repeat(100);
    const bash = (command, text, status) => v1ToolMsg('changes', 'bash', { command }, text, status);
    const v2 = (result) => ({ role: 'assistant', content: [{ type: 'tool-result', toolName: 'bash', result }] });
    const messages = [
      bash('git status', original),
      bash('npm test', original),
      v2(original),
      bash('npm run build', 'x'.repeat(7000)),
      bash('git status', 'after'.repeat(120)),
      bash('npm test', original, 'error'),
      v2(original),
    ];
    const result = pruneMessagesInPlace('changes', messages, { ...DEFAULT_CONFIG, hotTurns: 2 }, dir);
    assert.equal(result.epochAdvanced, true);
    assert.equal(result.costDecision.first, 3);
    assert.equal(messages[0].parts[0].state.output, original);
    assert.equal(messages[1].parts[0].state.output, original);
    assert.equal(messages[2].content[0].result, original);
  });

  it('keeps errors open after unrelated successes, edits and failed retries', (t) => {
    const dir = mkTempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const error = 'FAIL auth test\n' + 'x'.repeat(600);
    const messages = [
      v1ToolMsg('checks', 'bash', { command: 'npm test', cwd: 'api' }, error, 'error'),
      v1ToolMsg('checks', 'bash', { command: 'pwd' }, '/home'),
      v1ToolMsg('checks', 'edit', { filePath: 'readme.md' }, 'ok'),
      v1ToolMsg('checks', 'bash', { command: 'npm test', cwd: 'ui' }, 'PASS'),
      v1ToolMsg('checks', 'bash', { command: 'npm test', cwd: 'api' }, 'FAIL auth test'),
    ];
    const cfg = { ...DEFAULT_CONFIG, hotTurns: 2, cacheEpochStep: 1 };
    const pending = pruneMessagesInPlace('checks', messages, cfg, dir);
    assert.equal(pending.epochAdvanced, false);
    assert.equal(messages[0].parts[0].state.output, error);
    messages.push(v1ToolMsg('checks', 'bash', { command: 'npm test', cwd: 'api' }, 'PASS'));
    const verified = pruneMessagesInPlace('checks', messages, cfg, dir);
    assert.equal(verified.details[0].rule, 'resolved-error');
  });

  it('prunes duplicate calls, superseded reads, resolved errors, and huge outputs while shielding user/bootstrap/protected/hot window', () => {
    const dir = mkTempDir();
    try {
      const cfg = {
        ...DEFAULT_CONFIG,
        hotTurns: 4,
        cacheEpochStep: 2,
        maxOldToolOutputChars: 800,
      };

      const bigApp = makeBigText('export function appHandler()', 100);
      const bigAgents = makeBigText('AGENTS RULE', 80);
      const bigErr = 'FAIL src/app.test.ts\nAssertionError: expected 1 to equal 2\n' + makeBigText('stack frame', 60);
      const bigGrep = makeBigText('grep match token', 20);

      const messages = [
        v1UserMsg('s1', '<EXTREMELY_IMPORTANT>\nYou have superpowers.\n</EXTREMELY_IMPORTANT>'),
        v1UserMsg('s1', 'Fix authentication and keep AGENTS.md intact'),
        v1ToolMsg('s1', 'read', { filePath: 'src/app.ts' }, bigApp),
        v1ToolMsg('s1', 'read', { filePath: 'AGENTS.md' }, bigAgents),
        v1ToolMsg('s1', 'grep', { pattern: 'token' }, bigGrep),
        v1ToolMsg('s1', 'bash', { command: 'npm test' }, bigErr, 'error'),
        v1ToolMsg('s1', 'edit', { filePath: 'src/app.ts' }, 'Edited src/app.ts successfully'),
        v1ToolMsg('s1', 'bash', { command: 'npm test' }, 'All 12 tests passed', 'completed'),
        // Hot window starts here (last 4 turns)
        v1ToolMsg('s1', 'read', { filePath: 'src/hot.ts' }, makeBigText('hot file', 100)),
        v1UserMsg('s1', 'Now check edge cases'),
        v1ToolMsg('s1', 'grep', { pattern: 'token' }, bigGrep),
        v1UserMsg('s1', 'Looks good'),
      ];

      const originalArrayRef = messages;
      const res = pruneMessagesInPlace('s1', messages, cfg, dir);

      // Must mutate strictly in-place
      assert.equal(messages, originalArrayRef);
      assert.equal(res.mutated, true);
      assert.ok(res.tokensSaved > 1000);

      // User messages & bootstrap untouched
      assert.match(messages[0].parts[0].text, /^<EXTREMELY_IMPORTANT>/);
      assert.equal(messages[1].parts[0].text, 'Fix authentication and keep AGENTS.md intact');

      // Superseded read of src/app.ts collapsed to reversible Vault stub
      const appStub = messages[2].parts[0].state.output;
      assert.match(appStub, /^\[LucidSieve Vault #v\d+/);
      assert.match(appStub, /superseded/);
      const refMatch = appStub.match(/#(v\d+)/);
      assert.ok(refMatch);
      const recalled = recallFromVault('s1', refMatch[1], { startLine: 1, endLine: 2 }, dir);
      assert.equal(recalled.ok, true);
      assert.match(recalled.content, /export function appHandler/);

      // Protected AGENTS.md NOT pruned
      assert.equal(messages[3].parts[0].state.output, bigAgents);

      // Duplicate grep collapsed to Dedup stub
      assert.match(messages[4].parts[0].state.output, /^\[LucidSieve Dedup \| grep/);

      // Resolved error collapsed cleanly with headline + Vault ref
      assert.match(messages[5].parts[0].state.output, /resolved-error/);
      assert.match(messages[5].parts[0].state.output, /AssertionError/);

      // Hot window read untouched
      assert.match(messages[8].parts[0].state.output, /hot file line 100/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('maintains cache-epoch stability and does not shift prune boundary on intermediate turns', () => {
    const dir = mkTempDir();
    try {
      const cfg = {
        ...DEFAULT_CONFIG,
        hotTurns: 2,
        cacheEpochStep: 4,
        minEpochSavingsTokens: 50000,
        maxOldToolOutputChars: 500,
      };

      const msgs = [
        v1UserMsg('s-cache', 'Start'),
        v1ToolMsg('s-cache', 'read', { filePath: 'a.ts' }, makeBigText('A', 40)),
        v1ToolMsg('s-cache', 'read', { filePath: 'b.ts' }, makeBigText('B', 40)),
        v1ToolMsg('s-cache', 'read', { filePath: 'c.ts' }, makeBigText('C', 40)),
        v1ToolMsg('s-cache', 'read', { filePath: 'd.ts' }, makeBigText('D', 40)),
        v1UserMsg('s-cache', 'Hot 1'),
        v1UserMsg('s-cache', 'Hot 2'),
      ];

      // eligibleBoundary = 5 >= cacheEpochStep (4) -> advances epoch to 5
      const pass1 = pruneMessagesInPlace('s-cache', msgs, cfg, dir);
      assert.equal(pass1.epochAdvanced, true);
      assert.equal(pass1.activeBoundary, 5);

      // Add 1 turn -> eligibleBoundary = 6, delta = 1 < cacheEpochStep (4) -> MUST NOT shift boundary!
      msgs.splice(5, 0, v1ToolMsg('s-cache', 'read', { filePath: 'e.ts' }, makeBigText('E', 40)));
      const pass2 = pruneMessagesInPlace('s-cache', msgs, cfg, dir);
      assert.equal(pass2.epochAdvanced, false);
      assert.equal(pass2.activeBoundary, 5);
      // Message at index 5 remains untouched until next epoch
      assert.match(msgs[5].parts[0].state.output, /E line 40/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
