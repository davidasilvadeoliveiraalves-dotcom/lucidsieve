import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DEFAULT_CONFIG } from '../src/core/config.mjs';
import {
  buildCompactionBlock,
  evaluateCompactionNeed,
  markCompactionFinished,
  markCompactionStarted,
} from '../src/core/compaction.mjs';
import {
  captureObjectiveFromMessages,
  loadLedger,
  pinAnchor,
  recordToolObservation,
  unpinAnchor,
} from '../src/core/ledger.mjs';
import { storeInVault } from '../src/core/vault.mjs';

function mkTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lucidsieve-ledger-'));
}

describe('Anti-Amnesia State Ledger & Compaction Orchestrator', () => {
  it('tracks objective, pins, edited files, verified commands, errors, and renders compaction block', () => {
    const dir = mkTempDir();
    try {
      captureObjectiveFromMessages(
        's-led',
        [
          { info: { role: 'user' }, parts: [{ type: 'text', text: '<EXTREMELY_IMPORTANT>bootstrap</EXTREMELY_IMPORTANT>' }] },
          { info: { role: 'user' }, parts: [{ type: 'text', text: 'Build payment retry queue without altering DB schema' }] },
        ],
        dir,
      );

      pinAnchor('s-led', { category: 'constraint', key: 'db-lock', value: 'Never drop existing columns' }, dir);
      pinAnchor('s-led', { category: 'decision', key: 'backoff', value: 'Exponential backoff capped at 30s' }, dir);

      recordToolObservation('s-led', { tool: 'edit', args: { filePath: 'src/retry.ts' }, output: 'ok' }, dir);
      recordToolObservation('s-led', { tool: 'bash', args: { command: 'npm test' }, output: 'FAIL: timeout', isError: true }, dir);
      storeInVault('s-led', { tool: 'bash', target: 'npm test', summary: 'timeout trace', content: 'FAIL: timeout\nline2' }, dir);

      const block = buildCompactionBlock('s-led', DEFAULT_CONFIG, dir);
      assert.match(block, /<lucidsieve-anchor-ledger>/);
      assert.match(block, /Build payment retry queue without altering DB schema/);
      assert.match(block, /Never drop existing columns/);
      assert.match(block, /src\/retry\.ts/);
      assert.match(block, /#v001/);
      assert.match(block, /Anti-Lobotomy Compaction Rubric/);

      // Passing test command clears active errors
      recordToolObservation('s-led', { tool: 'bash', args: { command: 'npm test' }, output: 'All tests passed', isError: false }, dir);
      const ledger = loadLedger('s-led', dir);
      assert.equal(ledger.activeErrors.length, 0);

      const unpin = unpinAnchor('s-led', { key: 'backoff' }, dir);
      assert.equal(unpin.removed, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces threshold, child-session skip, in-flight lock, and anti-loop cooldown', () => {
    const dir = mkTempDir();
    try {
      const cfg = {
        ...DEFAULT_CONFIG,
        defaultContextLimit: 100000,
        compaction: {
          ...DEFAULT_CONFIG.compaction,
          autoTrigger: true,
          triggerRatio: 0.68,
          cooldownMs: 60000,
          minTurnsBetween: 6,
        },
      };

      // Child subagent never triggers auto compaction
      const child = evaluateCompactionNeed('s-c', { estimatedTokens: 90000, turnCount: 20, isChild: true }, cfg, dir);
      assert.equal(child.shouldCompact, false);
      assert.equal(child.reason, 'child-session');

      // Below threshold stays healthy
      const low = evaluateCompactionNeed('s-c', { estimatedTokens: 40000, turnCount: 10, isChild: false }, cfg, dir);
      assert.equal(low.shouldCompact, false);

      // Above 68% triggers compaction
      const high = evaluateCompactionNeed('s-c', { estimatedTokens: 70000, turnCount: 12, isChild: false }, cfg, dir);
      assert.equal(high.shouldCompact, true);

      // While in-flight, blocks re-entry
      markCompactionStarted('s-c');
      const locked = evaluateCompactionNeed('s-c', { estimatedTokens: 75000, turnCount: 13, isChild: false }, cfg, dir);
      assert.equal(locked.shouldCompact, false);
      assert.equal(locked.reason, 'in-flight');

      // After finishing, cooldown prevents immediate loop
      markCompactionFinished('s-c', 13, dir);
      const cooled = evaluateCompactionNeed('s-c', { estimatedTokens: 75000, turnCount: 14, isChild: false }, cfg, dir);
      assert.equal(cooled.shouldCompact, false);
      assert.equal(cooled.reason, 'cooldown');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
