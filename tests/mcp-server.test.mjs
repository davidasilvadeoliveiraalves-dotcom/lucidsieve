import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { touchActiveSession } from '../src/core/config.mjs';
import { storeInVault } from '../src/core/vault.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, '../src/mcp/server.mjs');

function mkTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lucidsieve-mcp-'));
}

function runMcpSession(requests, dataDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_PATH], {
      env: { ...process.env, LUCIDSIEVE_DATA_DIR: dataDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const responses = [];
    let stdoutBuf = '';
    let stderrBuf = '';

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() || '';
      for (const line of lines) {
        if (line.trim()) responses.push(JSON.parse(line));
      }
      if (responses.length >= requests.length) {
        child.stdin.end();
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
    });

    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0 && responses.length < requests.length) {
        reject(new Error(`MCP exited ${code}: ${stderrBuf}`));
      } else {
        resolve(responses);
      }
    });

    for (const req of requests) {
      child.stdin.write(`${JSON.stringify(req)}\n`);
    }
  });
}

describe('LucidSieve Local MCP Server (stdio JSON-RPC 2.0)', () => {
  it('handles initialize, tools/list, anchor_pin, vault_recall, vault_search, and context_pulse', async () => {
    const dir = mkTempDir();
    try {
      touchActiveSession('mcp-sess', {}, dir);
      storeInVault(
        'mcp-sess',
        {
          tool: 'read',
          target: 'src/engine.js',
          summary: 'engine.js',
          content: 'line1\nexport function runEngine() {\n  return 42;\n}\nline5',
        },
        dir,
      );

      const requests = [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'lucidsieve_anchor_pin',
            arguments: { action: 'pin', category: 'invariant', key: 'zero-deps', value: 'Keep zero npm dependencies' },
          },
        },
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'lucidsieve_vault_recall',
            arguments: { ref_id: 'v001', start_line: 2, end_line: 4 },
          },
        },
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'lucidsieve_vault_search',
            arguments: { query: 'runEngine' },
          },
        },
        {
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: {
            name: 'lucidsieve_context_pulse',
            arguments: {},
          },
        },
        {
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: {
            name: 'lucidsieve_session_handoff',
            arguments: { next_step: 'Verify final release checks' },
          },
        },
        {
          jsonrpc: '2.0',
          id: 8,
          method: 'tools/call',
          params: {
            name: 'lucidsieve_vault_store',
            arguments: {
              tool: 'bash',
              target: 'npm test',
              content: 'line1\nAssertionError: broken auth\nline3\n',
              is_error: true,
            },
          },
        },
      ];

      const responses = await runMcpSession(requests, dir);
      assert.equal(responses.length, 8);

      // 1. initialize
      assert.equal(responses[0].result.serverInfo.name, 'lucidsieve');
      const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'));
      assert.equal(responses[0].result.serverInfo.version, pkg.version);
      // 2. tools/list
      assert.equal(responses[1].result.tools.length, 6);
      // 3. anchor_pin
      assert.match(responses[2].result.content[0].text, /Pinned \[invariant\] "zero-deps"/);
      // 4. vault_recall
      assert.match(responses[3].result.content[0].text, /export function runEngine/);
      // 5. vault_search
      assert.match(responses[4].result.content[0].text, /#v001/);
      // 6. context_pulse
      assert.match(responses[5].result.content[0].text, /LucidSieve Pulse \(session: mcp-sess\)/);
      assert.match(responses[5].result.content[0].text, /1 pins/);
      assert.match(responses[5].result.content[0].text, /1 lossless refs/);
      // 7. session_handoff
      assert.match(responses[6].result.content[0].text, /LucidSieve Session Handoff \(mcp-sess\)/);
      assert.match(responses[6].result.content[0].text, /zero-deps/);
      assert.match(responses[6].result.content[0].text, /#v001/);
      assert.match(responses[6].result.content[0].text, /Verify final release checks/);
      // 8. vault_store
      assert.match(responses[7].result.content[0].text, /\[LucidSieve Vault #v002 \| bash npm test/);
      assert.match(responses[7].result.content[0].text, /AssertionError: broken auth/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
