#!/usr/bin/env node
/**
 * LucidSieve Universal Hook Bridge (Zero External Dependencies)
 *
 * Bridges native CLI hooks from Claude Code (`PostToolUse`, `PreCompact`) and
 * Gemini CLI (`AfterTool`, `PreCompress`) directly into LucidSieve's Lossless Vault
 * and Anti-Amnesia State Ledger.
 *
 * Usage (configured automatically by `npm run install:claude` / `npm run install:gemini`):
 *   node src/adapters/universal-hook.mjs --host claude --event post-tool
 *   node src/adapters/universal-hook.mjs --host claude --event pre-compact
 *   node src/adapters/universal-hook.mjs --host gemini --event post-tool
 *   node src/adapters/universal-hook.mjs --host gemini --event pre-compact
 */

import { getDataDir, loadConfig, projectSessionId, sanitizeSessionId, touchActiveSession } from '../core/config.mjs';
import { buildCompactionBlock } from '../core/compaction.mjs';
import { extractTargetPathFromArgs, recordToolObservation } from '../core/ledger.mjs';
import { extractExitCode, extractSignalSummary, isAlreadyDistilled } from '../core/noise-trimmer.mjs';
import { storeInVault } from '../core/vault.mjs';

function normalizeEvent(rawEvent) {
  const clean = String(rawEvent || '').trim().toLowerCase();
  if (['post-tool', 'posttooluse', 'aftertool', 'tool.execute.after'].includes(clean)) {
    return 'post-tool';
  }
  if (['pre-compact', 'precompact', 'precompress', 'session.compacting'].includes(clean)) {
    return 'pre-compact';
  }
  return '';
}

function extractOutputText(candidate) {
  if (typeof candidate === 'string') return candidate;
  if (candidate && typeof candidate === 'object') {
    if (typeof candidate.output === 'string') return candidate.output;
    if (typeof candidate.stdout === 'string') {
      const stderr = typeof candidate.stderr === 'string' && candidate.stderr ? `\n${candidate.stderr}` : '';
      return `${candidate.stdout}${stderr}`;
    }
    if (typeof candidate.content === 'string') return candidate.content;
    if (typeof candidate.text === 'string') return candidate.text;
    if (Array.isArray(candidate.content)) {
      return candidate.content
        .map((c) => (typeof c === 'string' ? c : typeof c?.text === 'string' ? c.text : ''))
        .filter(Boolean)
        .join('\n');
    }
    try {
      return JSON.stringify(candidate);
    } catch {
      return '';
    }
  }
  return '';
}

export function handleHookPayload(payload = {}, options = {}) {
  const host = String(options.host || 'claude').trim().toLowerCase();
  const event = normalizeEvent(options.event || payload?.hook_event_name || payload?.event);
  const dataDir = options.dataDir || getDataDir();
  const config = options.config || loadConfig();
  const isDryRun = Boolean(config?.testMode?.enabled && config?.testMode?.dryRun);

  const directory = payload?.cwd || payload?.working_directory || process.cwd();
  const sessionId = sanitizeSessionId(
    payload?.session_id || payload?.sessionID || payload?.sessionId || projectSessionId(directory),
  );

  if (event === 'post-tool') {
    const toolName = String(payload?.tool_name || payload?.tool || payload?.name || '').trim();
    if (!toolName) {
      return { ok: true, skipped: true, reason: 'missing-tool-name' };
    }
    touchActiveSession(sessionId, { directory }, dataDir);
    const args =
      payload?.tool_input && typeof payload.tool_input === 'object'
        ? payload.tool_input
        : payload?.args && typeof payload.args === 'object'
          ? payload.args
          : payload?.input && typeof payload.input === 'object'
            ? payload.input
            : {};
    const result = payload.tool_response ?? payload.tool_output ?? payload.response ??
      payload.output ?? payload.result ?? payload.error;
    const rawOut = extractOutputText(result);
    const exitCode = extractExitCode(result) ?? extractExitCode(payload);
    const isError = Boolean(payload.is_error || payload.isError || payload.error ||
      result?.is_error || result?.isError || result?.error);
    const target = extractTargetPathFromArgs(args);

    let refId = null;
    if (
      !isDryRun &&
      rawOut &&
      rawOut.length >= (config.maxImmediateVaultChars || 12000) &&
      !isAlreadyDistilled(rawOut)
    ) {
      const entry = storeInVault(
        sessionId,
        {
          tool: toolName,
          target,
          summary: extractSignalSummary(toolName, rawOut, target, exitCode),
          content: rawOut,
        },
        dataDir,
      );
      refId = entry.refId;
    }

    if (!isDryRun) {
      recordToolObservation(
        sessionId,
        { tool: toolName, args, output: rawOut, isError, exitCode, refId, cwd: directory },
        dataDir,
      );
    }

    return {
      ok: true,
      event: 'post-tool',
      host,
      sessionId,
      tool: toolName,
      refId,
      stdoutPayload: null,
    };
  }

  if (event === 'pre-compact') {
    touchActiveSession(sessionId, { directory }, dataDir);
    const block = buildCompactionBlock(sessionId, config, dataDir, directory);
    const hookEventName = host === 'gemini' ? 'PreCompress' : 'PreCompact';
    const stdoutPayload = isDryRun
      ? null
      : {
          systemMessage: block,
          hookSpecificOutput: {
            hookEventName,
            additionalContext: block,
          },
        };

    return {
      ok: true,
      event: 'pre-compact',
      host,
      sessionId,
      block,
      stdoutPayload,
    };
  }

  return { ok: true, skipped: true, reason: 'unknown-event' };
}

function parseCliArgs(argv) {
  const opts = { host: 'claude', event: '' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--host' && argv[i + 1]) opts.host = argv[++i];
    else if (argv[i] === '--event' && argv[i + 1]) opts.event = argv[++i];
  }
  return opts;
}

async function runCli() {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const chunks = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    let payload = {};
    if (raw) {
      try {
        payload = JSON.parse(raw);
      } catch {
        payload = {};
      }
    }
    const res = handleHookPayload(payload, opts);
    if (res?.stdoutPayload) {
      process.stdout.write(`${JSON.stringify(res.stdoutPayload)}\n`);
    }
  } catch {
    // Always fail open so host CLI sessions are never disrupted.
  }
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isMain) {
  runCli();
}
