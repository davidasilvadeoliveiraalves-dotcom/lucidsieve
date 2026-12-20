import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  installClaude,
  installCodex,
  installCursor,
  installGemini,
  uninstallClaude,
  uninstallCodex,
  uninstallCursor,
  uninstallGemini,
} from '../scripts/install-agents.mjs';
import { handleHookPayload } from '../src/adapters/universal-hook.mjs';
import { loadLedger, pinAnchor } from '../src/core/ledger.mjs';
import { listVaultIndex } from '../src/core/vault.mjs';

function mkTempDir(prefix = 'lucidsieve-agents-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Universal Hook Adapter (Claude Code & Gemini CLI)', () => {
  it('prefers the process exit code and recognizes test counters without a code', (t) => {
    const dir = mkTempDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const post = (tool_response) => {
      handleHookPayload({
        session_id: 'status', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response,
      }, { event: 'PostToolUse', dataDir: dir });
      return loadLedger('status', dir).verifiedCommands.at(-1).ok;
    };
    assert.equal(post('ℹ tests 78\nℹ pass 78\nℹ fail 0'), true);
    assert.equal(post('✔ handles AssertionError and FAIL markers\n# fail 0'), true);
    assert.equal(post('Tests: 13 passed, 0 failed. Errors: 0'), true);
    assert.equal(post('Tests: 13 passed, 1 failed. Errors: 0'), false);
    assert.equal(post('ℹ pass 0\nℹ fail 1'), false);
    assert.equal(post({ stdout: 'FAIL fixture', exit_code: 0 }), true);
    assert.equal(post({ stdout: 'No output', exitCode: 7 }), false);
    assert.equal(post({ stdout: 'PASS', is_error: true }), false);
    handleHookPayload({
      session_id: 'status', tool_name: 'Bash', tool_input: { command: 'demo' },
      output: { stdout: 'FAIL fixture', exit_code: 0 },
    }, { event: 'PostToolUse', dataDir: dir });
    assert.equal(loadLedger('status', dir).verifiedCommands.at(-1).ok, true);
  });

  it('captures tool observations, vaults oversized outputs, and injects Anti-Amnesia Ledger on PreCompact / PreCompress', () => {
    const dir = mkTempDir('lucidsieve-hook-');
    try {
      // 1. Claude Code PostToolUse with file edit
      const editRes = handleHookPayload(
        {
          session_id: 'claude-sess-1',
          tool_name: 'Edit',
          tool_input: { file_path: 'src/auth.ts' },
          tool_response: 'Edited src/auth.ts successfully',
        },
        { host: 'claude', event: 'PostToolUse', dataDir: dir },
      );
      assert.equal(editRes.ok, true);

      // 2. Gemini CLI AfterTool with oversized bash log -> proactive Vault archive + error capture
      const bigFailLog = `FAIL tests/login.spec.ts\nAssertionError: invalid token\n${'log line\n'.repeat(1600)}`;
      const bashRes = handleHookPayload(
        {
          session_id: 'claude-sess-1',
          tool_name: 'run_command',
          tool_input: { command: 'npm test' },
          tool_response: { stdout: bigFailLog, is_error: true },
        },
        { host: 'gemini', event: 'AfterTool', dataDir: dir },
      );
      assert.equal(bashRes.ok, true);
      assert.ok(bashRes.refId && bashRes.refId.startsWith('v'));

      const ledger = loadLedger('claude-sess-1', dir);
      assert.ok(ledger.filesTouched['src/auth.ts']);
      assert.equal(ledger.activeErrors.length, 1);
      assert.equal(listVaultIndex('claude-sess-1', dir).length, 1);

      pinAnchor('claude-sess-1', { category: 'invariant', key: 'auth', value: 'Preserve legacy Bearer tokens' }, dir);

      // 3. Claude Code PreCompact returns structured hook output with Anti-Amnesia Ledger
      const claudeCompact = handleHookPayload(
        { session_id: 'claude-sess-1' },
        { host: 'claude', event: 'PreCompact', dataDir: dir },
      );
      assert.equal(claudeCompact.stdoutPayload.hookSpecificOutput.hookEventName, 'PreCompact');
      assert.match(claudeCompact.stdoutPayload.systemMessage, /<lucidsieve-anchor-ledger>/);
      assert.match(claudeCompact.stdoutPayload.systemMessage, /Preserve legacy Bearer tokens/);
      assert.match(claudeCompact.stdoutPayload.systemMessage, /src\/auth\.ts/);

      // 4. Gemini CLI PreCompress returns PreCompress hookEventName
      const geminiCompact = handleHookPayload(
        { session_id: 'claude-sess-1' },
        { host: 'gemini', event: 'PreCompress', dataDir: dir },
      );
      assert.equal(geminiCompact.stdoutPayload.hookSpecificOutput.hookEventName, 'PreCompress');
      assert.match(geminiCompact.stdoutPayload.hookSpecificOutput.additionalContext, /<lucidsieve-anchor-ledger>/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Multi-Agent Installers & Uninstallers (Claude, Gemini, Codex, Cursor)', () => {
  it('installs and cleanly uninstalls Claude Code MCP, hooks, and skill while preserving existing config', () => {
    const home = mkTempDir('lucidsieve-claude-');
    try {
      fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { existing: { command: 'echo' } } }), 'utf8');
      fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
      fs.writeFileSync(
        path.join(home, '.claude', 'settings.json'),
        JSON.stringify({ theme: 'dark', hooks: { PostToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'echo keep' }] }] } }),
        'utf8',
      );

      const res1 = installClaude({ homeDir: home });
      assert.equal(res1.ok, true);
      // Idempotency check: run twice without duplicating hooks
      installClaude({ homeDir: home });

      const claudeJson = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
      assert.ok(claudeJson.mcpServers.existing);
      assert.equal(claudeJson.mcpServers.lucidsieve.command, 'node');

      const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
      assert.equal(settings.theme, 'dark');
      assert.equal(settings.hooks.PostToolUse.length, 2); // 1 existing + 1 lucidsieve (not duplicated!)
      assert.equal(settings.hooks.PreCompact.length, 1);
      assert.equal(fs.existsSync(path.join(home, '.claude', 'skills', 'lucidsieve', 'SKILL.md')), true);

      uninstallClaude({ homeDir: home });
      const afterClaude = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
      assert.ok(afterClaude.mcpServers.existing);
      assert.equal(afterClaude.mcpServers.lucidsieve, undefined);
      const afterSettings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
      assert.equal(afterSettings.hooks.PostToolUse.length, 1);
      assert.equal(afterSettings.hooks.PreCompact, undefined);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('installs and cleanly uninstalls Gemini CLI MCP, hooks, and skill', () => {
    const home = mkTempDir('lucidsieve-gemini-');
    try {
      fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
      fs.writeFileSync(path.join(home, '.gemini', 'settings.json'), JSON.stringify({ model: 'gemini-2.5-pro' }), 'utf8');

      installGemini({ homeDir: home });
      installGemini({ homeDir: home });

      const settings = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'settings.json'), 'utf8'));
      assert.equal(settings.model, 'gemini-2.5-pro');
      assert.equal(settings.mcpServers.lucidsieve.command, 'node');
      assert.equal(settings.hooks.AfterTool.length, 1);
      assert.equal(settings.hooks.PreCompress.length, 1);
      assert.equal(fs.existsSync(path.join(home, '.gemini', 'skills', 'lucidsieve', 'SKILL.md')), true);

      uninstallGemini({ homeDir: home });
      const after = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'settings.json'), 'utf8'));
      assert.equal(after.mcpServers.lucidsieve, undefined);
      assert.equal(after.hooks.AfterTool, undefined);
      assert.equal(after.hooks.PreCompress, undefined);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('installs and cleanly uninstalls Codex CLI TOML MCP config and skill without corrupting existing TOML', () => {
    const home = mkTempDir('lucidsieve-codex-');
    try {
      fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
      const initialToml = 'model = "gpt-5-codex"\n\n[mcp_servers.other]\ncommand = "npx"\n';
      fs.writeFileSync(path.join(home, '.codex', 'config.toml'), initialToml, 'utf8');

      installCodex({ homeDir: home });
      installCodex({ homeDir: home }); // Idempotent

      const content = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
      assert.match(content, /model = "gpt-5-codex"/);
      assert.match(content, /\[mcp_servers\.other\]/);
      assert.equal((content.match(/\[mcp_servers\.lucidsieve\]/g) || []).length, 1);
      const skill = fs.readFileSync(path.join(home, '.codex', 'skills', 'lucidsieve', 'SKILL.md'), 'utf8');
      assert.match(skill, /Run the local archive CLI with Node at \`[^\r\n]+archive-log\.mjs\`/);
      assert.equal((skill.match(/Run the local archive CLI with Node/g) || []).length, 1);

      uninstallCodex({ homeDir: home });
      const after = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
      assert.match(after, /\[mcp_servers\.other\]/);
      assert.equal(after.includes('[mcp_servers.lucidsieve]'), false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('installs and cleanly uninstalls Cursor MCP, .mdc rule, and skill', () => {
    const home = mkTempDir('lucidsieve-cursor-');
    try {
      fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });
      fs.writeFileSync(path.join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { keepme: { command: 'npx' } } }), 'utf8');

      installCursor({ homeDir: home });
      const mcp = JSON.parse(fs.readFileSync(path.join(home, '.cursor', 'mcp.json'), 'utf8'));
      assert.ok(mcp.mcpServers.keepme);
      assert.equal(mcp.mcpServers.lucidsieve.command, 'node');
      assert.equal(fs.existsSync(path.join(home, '.cursor', 'rules', 'lucidsieve.mdc')), true);
      assert.equal(fs.existsSync(path.join(home, '.cursor', 'skills', 'lucidsieve', 'SKILL.md')), true);

      uninstallCursor({ homeDir: home });
      const after = JSON.parse(fs.readFileSync(path.join(home, '.cursor', 'mcp.json'), 'utf8'));
      assert.ok(after.mcpServers.keepme);
      assert.equal(after.mcpServers.lucidsieve, undefined);
      assert.equal(fs.existsSync(path.join(home, '.cursor', 'rules', 'lucidsieve.mdc')), false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
