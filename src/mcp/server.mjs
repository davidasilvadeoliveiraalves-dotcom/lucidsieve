#!/usr/bin/env node
/**
 * LucidSieve Companion Local MCP Server (Zero External Dependencies)
 *
 * Implements MCP JSON-RPC 2.0 over stdio (supports both standard newline-delimited JSON
 * and Content-Length framing automatically).
 *
 * Tools exposed:
 *  - lucidsieve_vault_recall  : Retrieve exact line ranges or regex matches from archived outputs
 *  - lucidsieve_vault_search  : Search across all archived outputs of a session
 *  - lucidsieve_anchor_pin    : Pin/unpin/list indestructible decisions & invariants for compaction
 *  - lucidsieve_context_pulse : Compact telemetry on token savings, cache epochs, pins, and vault
 */

import { getDataDir, loadConfig, projectMemoryDir, resolveSessionId } from '../core/config.mjs';
import { loadLedger, pinAnchor, unpinAnchor } from '../core/ledger.mjs';
import { adaptConfigForContextLimit } from '../core/tokens.mjs';
import { archiveToolOutput, listVaultIndex, recallFromVault, searchVault } from '../core/vault.mjs';

const SERVER_INFO = {
  name: 'lucidsieve',
  version: '6.0.0',
};

const PROTOCOL_VERSION = '2024-11-05';

export const TOOLS = [
  {
    name: 'lucidsieve_vault_recall',
    description:
      'Retrieve exact raw lines or regex matches from an archived tool output stub ([LucidSieve Vault #vNNN]) so no detail is ever lost after pruning or compaction.',
    inputSchema: {
      type: 'object',
      properties: {
        ref_id: {
          type: 'string',
          description: 'Vault reference ID shown in a stub or compaction ledger (e.g. "v001" or "#v001").',
        },
        session_id: {
          type: 'string',
          description: 'Optional session ID. Omit to automatically use the active session.',
        },
        start_line: {
          type: 'integer',
          description: '1-based start line to retrieve (default 1). Ignored when query is provided.',
        },
        end_line: {
          type: 'integer',
          description: '1-based inclusive end line to retrieve (max 400 lines per call).',
        },
        query: {
          type: 'string',
          description: 'Optional regex or substring filter to return only matching lines with surrounding context.',
        },
        offset: { type: 'integer', minimum: 0, description: 'Zero-based UTF-16 offset for raw paging, without line or query filters.' },
        length: { type: 'integer', minimum: 1, maximum: 48000, description: 'Raw page length in UTF-16 units.' },
        max_chars: {
          type: 'integer',
          description: 'Optional safety cap on returned characters (500 to 48000, default 16000).',
        },
      },
      required: ['ref_id'],
    },
  },
  {
    name: 'lucidsieve_vault_search',
    description:
      'Search across all lossless archived tool outputs in the current session vault by keyword or regex.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Keyword or regex to search for inside archived outputs.',
        },
        session_id: {
          type: 'string',
          description: 'Optional session ID. Omit to automatically use the active session.',
        },
        mode: { type: 'string', enum: ['regex', 'bm25'], description: 'Use bm25 to rank results for a natural language query.' },
        limit: {
          type: 'integer',
          description: 'Maximum number of vault references to return (default 10, max 30).',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'lucidsieve_anchor_pin',
    description:
      'Pin, unpin, or list critical decisions, user constraints, invariants, or next steps in the Anti-Amnesia State Ledger so compaction NEVER forgets them.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['session', 'project'], description: 'Defaults to session. Use project only for explicitly shared decisions.' },
        action: {
          type: 'string',
          enum: ['pin', 'unpin', 'list'],
          description: 'Operation to perform (default: "pin").',
        },
        category: {
          type: 'string',
          enum: ['objective', 'decision', 'constraint', 'invariant', 'architecture', 'bug', 'next_step', 'file_contract'],
          description: 'Category of the anchored fact (default: "decision").',
        },
        key: {
          type: 'string',
          description: 'Short unique label for this anchor (e.g. "auth-strategy", "do-not-touch-db").',
        },
        value: {
          type: 'string',
          description: 'Concise factual content that must survive compaction verbatim.',
        },
        session_id: {
          type: 'string',
          description: 'Optional session ID. Omit to automatically use the active session.',
        },
      },
    },
  },
  {
    name: 'lucidsieve_context_pulse',
    description:
      'Show a compact 5-line diagnostic summary of LucidSieve context health: estimated tokens, tokens saved by pruning, cache epoch, active pins, and vault entries.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'Optional session ID. Omit to automatically use the active session.',
        },
      },
    },
  },
  {
    name: 'lucidsieve_session_handoff',
    description:
      'Generate a crisp, ready-to-paste session handoff summary (objective, pinned invariants, modified files, verified commands, active errors, and key vault refs) for starting a fresh session without losing state.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'Optional session ID. Omit to automatically use the active session.',
        },
        next_step: {
          type: 'string',
          description: 'Optional immediate next concrete action to include in the handoff.',
        },
      },
    },
  },
  {
    name: 'lucidsieve_vault_store',
    description:
      'Archive a large raw log, code snippet, or JSON payload losslessly into the session Vault and return a compact distilled stub with its #vNNN reference ID. Useful across Claude Code, Gemini CLI, Codex, Cursor, and OpenCode.',
    inputSchema: {
      type: 'object',
      properties: {
        content: {
          type: 'string',
          description: 'Raw content to store losslessly in the Vault.',
        },
        tool: {
          type: 'string',
          description: 'Source label or tool name (e.g. "bash", "grep", "read", "http_get").',
        },
        target: {
          type: 'string',
          description: 'Optional file path, command, or label for the archived payload.',
        },
        summary: {
          type: 'string',
          description: 'Optional short summary (auto-extracted if omitted).',
        },
        is_error: {
          type: 'boolean',
          description: 'Set true if the payload is an error log.',
        },
        session_id: {
          type: 'string',
          description: 'Optional session ID. Omit to automatically use the active session.',
        },
      },
      required: ['content'],
    },
  },
];

function textResult(text, isError = false) {
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}

export function handleToolCall(name, args = {}, dataDir = getDataDir()) {
  const projectPin = name === 'lucidsieve_anchor_pin' && args?.scope === 'project';
  const sessionId = projectPin ? 'project' : resolveSessionId(args?.session_id, dataDir);

  if (name === 'lucidsieve_vault_recall') {
    const res = recallFromVault(
      sessionId,
      args?.ref_id,
      {
        startLine: args?.start_line,
        endLine: args?.end_line,
        query: args?.query,
        offset: args?.offset,
        length: args?.length,
        maxChars: args?.max_chars,
      },
      dataDir,
    );
    if (!res.ok) return textResult(`Error: ${res.error}`, true);
    if (res.mode === 'chars') {
      return textResult('[LucidSieve Recall #' + res.entry.refId + ' | session=' + sessionId +
        ' | offset=' + res.offset + ' | next_offset=' + (res.nextOffset ?? 'end') + ']\n' + res.content);
    }
    const metaHeader =
      res.mode === 'query'
        ? `[LucidSieve Recall #${res.entry.refId} | ${res.entry.tool} ${res.entry.target || ''} | session=${sessionId} | query="${res.query}" | ${res.matchCount} lines shown / ${res.totalLines} total${res.truncated ? ' (clipped)' : ''}]`
        : `[LucidSieve Recall #${res.entry.refId} | ${res.entry.tool} ${res.entry.target || ''} | session=${sessionId} | lines ${res.startLine}-${res.endLine} of ${res.totalLines}${res.truncated ? ' (more available)' : ''}]`;
    return textResult(`${metaHeader}\n${res.content}`);
  }

  if (name === 'lucidsieve_vault_search') {
    const res = searchVault(sessionId, args?.query, { limit: args?.limit, mode: args?.mode }, dataDir);
    if (!res.ok) return textResult(`Error: ${res.error}`, true);
    if (res.results.length === 0) {
      return textResult(
        `No matches for "${res.query}" across ${res.searchedRefs} vaulted ref(s) in session "${res.sessionId}".`,
      );
    }
    const lines = [
      `Matches for "${res.query}" (${res.results.length} ref(s) of ${res.searchedRefs} in session "${res.sessionId}"):`,
    ];
    for (const r of res.results) {
      lines.push(`- #${r.refId} [${r.tool}${r.target ? ' ' + r.target : ''} | ${r.lines}L]`);
      for (const h of r.hits) {
        lines.push(`    L${h.line}:${h.column}: ${h.text}`);
      }
    }
    return textResult(lines.join('\n'));
  }

  if (name === 'lucidsieve_anchor_pin') {
    const memoryDir = projectPin ? projectMemoryDir(dataDir) : dataDir;
    const action = String(args?.action || 'pin').toLowerCase();
    if (action === 'list') {
      const ledger = loadLedger(sessionId, memoryDir);
      if (ledger.pins.length === 0 && !ledger.objective) {
        return textResult(`No anchored pins yet for session "${sessionId}".`);
      }
      const lines = [`Anchored Ledger for session "${sessionId}":`];
      if (ledger.objective) lines.push(`- [objective] ${ledger.objective}`);
      for (const p of ledger.pins) {
        lines.push(`- [${p.category}] ${p.key}: ${p.value}`);
      }
      return textResult(lines.join('\n'));
    }
    if (action === 'unpin') {
      const res = unpinAnchor(sessionId, { category: args?.category, key: args?.key }, memoryDir);
      if (!res.ok) return textResult(`Error: ${res.error}`, true);
      return textResult(`Unpinned ${res.removed} item(s) for key "${args.key}". Active pins: ${res.totalPins}.`);
    }
    const res = pinAnchor(
      sessionId,
      { category: args?.category || 'decision', key: args?.key, value: args?.value },
      memoryDir,
    );
    if (!res.ok) return textResult(`Error: ${res.error}`, true);
    return textResult(
      `Pinned [${res.pin.category}] "${res.pin.key}" into session "${sessionId}" Anti-Amnesia Ledger (total pins: ${res.totalPins}).`,
    );
  }

  if (name === 'lucidsieve_context_pulse') {
    const config = loadConfig();
    const ledger = loadLedger(sessionId, dataDir);
    const vault = listVaultIndex(sessionId, dataDir);
    const est = ledger.stats.lastEstimatedTokens || 0;
    const limit = ledger.stats.lastContextLimit || config.defaultContextLimit;
    const trigger = ledger.stats.lastTriggerRatio
      ?? adaptConfigForContextLimit(config, limit).compaction?.triggerRatio ?? 0.68;
    const pct = limit > 0 ? ((est / limit) * 100).toFixed(1) : '0.0';
    const touchedCount = Object.keys(ledger.filesTouched || {}).length;
    const lines = [
      `LucidSieve Pulse (session: ${sessionId})`,
      `- Pressure: ~${est.toLocaleString()} / ${limit.toLocaleString()} tokens (${pct}% | compact trigger: ${Math.round(trigger * 100)}%)`,
      `- Savings: ~${(ledger.stats.totalTokensSaved || 0).toLocaleString()} tokens pruned across ${ledger.stats.prunePasses || 0} passes (${ledger.stats.cacheEpochsAdvanced || 0} cache epochs)`,
      `- Memory: ${ledger.pins.length} pins, ${touchedCount} files tracked, ${ledger.activeErrors.length} active errors, ${ledger.stats.compactionsRecorded || 0} compactions`,
      `- Vault: ${vault.length} lossless refs stored (latest: ${vault.length > 0 ? '#' + vault[vault.length - 1].refId : 'none'})`,
    ];
    const decision = ledger.stats.lastAdaptiveDecision;
    if (decision) {
      lines.push(`- Adaptive last decision (${decision.reason}) · ${decision.horizon} future turns · ${decision.hotTurns} recent messages protected · ${decision.affected} cached tokens affected · ${decision.recallTokens} recent recall tokens`);
    }
    return textResult(lines.join('\n'));
  }

  if (name === 'lucidsieve_session_handoff') {
    const ledger = loadLedger(sessionId, dataDir);
    const vault = listVaultIndex(sessionId, dataDir);
    const lines = [`# LucidSieve Session Handoff (${sessionId})`];

    if (ledger.objective) {
      lines.push(`\n## Primary Objective\n${ledger.objective}`);
    }
    if (ledger.pins.length > 0) {
      lines.push('\n## Pinned Decisions & Invariants');
      for (const p of ledger.pins) {
        lines.push(`- [${p.category}] **${p.key}**: ${p.value}`);
      }
    }
    const touched = Object.entries(ledger.filesTouched || {});
    if (touched.length > 0) {
      lines.push('\n## Modified Files');
      for (const [filePath, info] of touched.slice(-20)) {
        lines.push(`- \`${filePath}\` (${info.action} ×${info.count})`);
      }
    }
    if (ledger.verifiedCommands.length > 0) {
      lines.push('\n## Recent Verified Commands');
      for (const cmd of ledger.verifiedCommands.slice(-6)) {
        lines.push(`- [${cmd.ok ? 'PASS' : 'FAIL'}] \`${cmd.command}\` → ${cmd.summary || 'done'}`);
      }
    }
    if (ledger.activeErrors.length > 0) {
      lines.push('\n## Active Unresolved Errors');
      for (const err of ledger.activeErrors) {
        lines.push(`- \`${err.source}\`${err.refId ? ` (vault #${err.refId})` : ''}: ${err.message}`);
      }
    }
    const nextStep = typeof args?.next_step === 'string' ? args.next_step.trim() : '';
    if (nextStep) {
      lines.push(`\n## Immediate Next Step\n${nextStep}`);
    }
    if (vault.length > 0) {
      lines.push('\n## Key Vault References');
      for (const entry of vault.slice(-15)) {
        const target = entry.target ? ` ${entry.target}` : '';
        lines.push(`- \`#${entry.refId}\` [${entry.tool}${target} | ${entry.lines}L] ${entry.summary}`);
      }
    }
    return textResult(lines.join('\n'));
  }

  if (name === 'lucidsieve_vault_store') {
    const rawContent = typeof args?.content === 'string' ? args.content : '';
    if (!rawContent) {
      return textResult('Error: "content" must be a non-empty string.', true);
    }
    const toolLabel = String(args?.tool || 'archive').trim() || 'archive';
    const target = String(args?.target || '').trim();
    const isError = Boolean(args?.is_error);
    const summary = typeof args?.summary === 'string' ? args.summary.trim() : '';
    const stub = archiveToolOutput(sessionId, {
      tool: toolLabel,
      target,
      content: rawContent,
      summary,
      isError,
    }, dataDir);
    return textResult(stub);
  }

  return textResult(`Unknown tool: ${name}`, true);
}

export function handleJsonRpcMessage(msg, dataDir = getDataDir()) {
  if (!msg || typeof msg !== 'object') return null;
  const { id, method, params } = msg;

  // Notifications have no id and require no response
  if (id === undefined || id === null) {
    return null;
  }

  try {
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    }

    if (method === 'tools/call') {
      const result = handleToolCall(params?.name, params?.arguments || {}, dataDir);
      return { jsonrpc: '2.0', id, result };
    }

    if (method === 'resources/list') {
      return { jsonrpc: '2.0', id, result: { resources: [] } };
    }

    if (method === 'prompts/list') {
      return { jsonrpc: '2.0', id, result: { prompts: [] } };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  } catch (err) {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err?.message || 'Internal server error' },
    };
  }
}

function startStdioServer() {
  let buffer = Buffer.alloc(0);
  let useContentLength = false;

  const sendResponse = (response) => {
    if (!response) return;
    const json = JSON.stringify(response);
    if (useContentLength) {
      const bytes = Buffer.byteLength(json, 'utf8');
      process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  };

  const processBuffer = () => {
    while (buffer.length > 0) {
      const preview = buffer.toString('utf8', 0, Math.min(buffer.length, 64));
      if (/^Content-Length:\s*\d+/i.test(preview)) {
        useContentLength = true;
        const sepIdx = buffer.indexOf('\r\n\r\n');
        if (sepIdx === -1) return;
        const header = buffer.toString('utf8', 0, sepIdx);
        const match = header.match(/Content-Length:\s*(\d+)/i);
        if (!match) {
          buffer = buffer.subarray(sepIdx + 4);
          continue;
        }
        const len = parseInt(match[1], 10);
        const bodyStart = sepIdx + 4;
        if (buffer.length < bodyStart + len) return;
        const body = buffer.toString('utf8', bodyStart, bodyStart + len);
        buffer = buffer.subarray(bodyStart + len);
        try {
          const parsed = JSON.parse(body);
          sendResponse(handleJsonRpcMessage(parsed));
        } catch (err) {
          process.stderr.write(`[lucidsieve-mcp] invalid JSON body: ${err.message}\n`);
        }
      } else {
        const nlIdx = buffer.indexOf(0x0a); // '\n'
        if (nlIdx === -1) return;
        const line = buffer.toString('utf8', 0, nlIdx).trim();
        buffer = buffer.subarray(nlIdx + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          sendResponse(handleJsonRpcMessage(parsed));
        } catch (err) {
          process.stderr.write(`[lucidsieve-mcp] invalid JSON line: ${err.message}\n`);
        }
      }
    }
  };

  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    processBuffer();
  });

  process.stdin.on('error', (err) => {
    process.stderr.write(`[lucidsieve-mcp] stdin error: ${err.message}\n`);
  });

  process.stdin.resume();
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isMain) {
  startStdioServer();
}
