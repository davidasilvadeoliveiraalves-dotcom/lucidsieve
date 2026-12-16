import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  listVaultIndex,
  pruneExpiredVaultSessions,
  recallFromVault,
  searchVault,
  storeInVault,
} from '../src/core/vault.mjs';

function mkTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lucidsieve-vault-'));
}

describe('Lossless Vault', () => {
  it('stores content losslessly and deduplicates identical payloads via SHA-256', () => {
    const dir = mkTempDir();
    try {
      const sample = Array.from({ length: 50 }, (_, i) => `line-${i + 1}: export const val${i + 1} = ${i};`).join('\n');
      const first = storeInVault('sess-1', { tool: 'read', target: 'src/a.js', summary: 'a.js', content: sample }, dir);
      const second = storeInVault('sess-1', { tool: 'read', target: 'src/a.js', summary: 'a.js', content: sample }, dir);

      assert.equal(first.refId, 'v001');
      assert.equal(second.refId, 'v001');
      assert.equal(second.hits, 2);
      assert.equal(listVaultIndex('sess-1', dir).length, 1);

      const recalled = recallFromVault('sess-1', 'v001', { startLine: 10, endLine: 12 }, dir);
      assert.equal(recalled.ok, true);
      assert.match(recalled.content, /10: line-10: export const val10 = 9;/);
      assert.match(recalled.content, /12: line-12: export const val12 = 11;/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recalls by regex query and searches across multiple vaulted refs', () => {
    const dir = mkTempDir();
    try {
      storeInVault('sess-2', { tool: 'bash', target: 'npm test', content: 'ok 1\nTypeError: boom in auth.ts:42\nok 3' }, dir);
      storeInVault('sess-2', { tool: 'read', target: 'src/auth.ts', content: 'export function verifyToken() {\n  return true;\n}' }, dir);

      const byQuery = recallFromVault('sess-2', '#v001', { query: 'TypeError' }, dir);
      assert.equal(byQuery.ok, true);
      assert.match(byQuery.content, /TypeError: boom in auth\.ts:42/);

      const search = searchVault('sess-2', 'auth\\.ts|verifyToken', {}, dir);
      assert.equal(search.ok, true);
      assert.equal(search.results.length, 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prunes expired session folders cleanly', () => {
    const dir = mkTempDir();
    try {
      storeInVault('old-sess', { tool: 'read', content: 'stale content' }, dir);
      const oldDir = path.join(dir, 'sessions', 'old-sess');
      const oldTime = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
      fs.utimesSync(oldDir, oldTime, oldTime);

      const res = pruneExpiredVaultSessions(14, dir);
      assert.equal(res.removed, 1);
      assert.equal(fs.existsSync(oldDir), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
