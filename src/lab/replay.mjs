import fs from 'fs';
import os from 'os';
import path from 'path';
import { ACCELERATED_PRESET, DEFAULT_CONFIG, loadConfig, sanitizeSessionId } from '../core/config.mjs';
import { buildCompactionBlock } from '../core/compaction.mjs';
import { captureObjectiveFromMessages, recordToolObservation } from '../core/ledger.mjs';
import { pruneMessagesInPlace } from '../core/pruner.mjs';
import { estimateConversationTokens, estimateMessageTokens } from '../core/tokens.mjs';
import { listVaultIndex } from '../core/vault.mjs';
import { estimateTimelineCost, resolveModelPricing } from './cost-model.mjs';

function mergeDeep(base, override) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) {
    return base;
  }
  const result = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      base[key] !== null &&
      typeof base[key] === 'object' &&
      !Array.isArray(base[key])
    ) {
      result[key] = mergeDeep(base[key], value);
    } else if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

function buildReplayConfig(config = {}, dryRun = false) {
  const loaded = loadConfig();
  const baseStandard =
    loaded?.testMode?.enabled && loaded?.testMode?.preset === 'accelerated'
      ? mergeDeep(DEFAULT_CONFIG, {
          protectedTools: loaded.protectedTools,
          protectedFilePatterns: loaded.protectedFilePatterns,
          defaultContextLimit: loaded.defaultContextLimit,
          vaultRetentionDays: loaded.vaultRetentionDays,
          testMode: { enabled: false, dryRun: false, trace: false, preset: 'none' },
        })
      : {
          ...loaded,
          compaction: { ...(loaded?.compaction || DEFAULT_CONFIG.compaction) },
          testMode: { enabled: false, dryRun: false, trace: false, preset: 'none' },
        };

  const userCfg = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  const { accelerated, ...restConfig } = userCfg;
  let effective = mergeDeep(baseStandard, restConfig);

  const wantsAccelerated =
    Boolean(accelerated) ||
    Boolean(effective?.testMode?.enabled && effective?.testMode?.preset === 'accelerated');
  const effectiveDryRun = Boolean(dryRun || effective?.testMode?.dryRun);

  if (wantsAccelerated) {
    effective = mergeDeep(effective, ACCELERATED_PRESET);
  }

  effective.testMode = {
    ...(effective.testMode || DEFAULT_CONFIG.testMode),
    enabled: Boolean(effective?.testMode?.enabled || wantsAccelerated || effectiveDryRun),
    dryRun: effectiveDryRun,
    preset: wantsAccelerated ? 'accelerated' : effective?.testMode?.preset || 'none',
  };

  return effective;
}

function coerceInputArray(input) {
  let raw = input;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    raw = JSON.parse(trimmed);
  }
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') {
    if (Array.isArray(raw.messages)) return raw.messages;
    if (Array.isArray(raw.turns)) return raw.turns;
  }
  return [];
}

function stringifyContent(value) {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/**
 * Normalizes either:
 * a) Full OpenCode V1 (`{ info, parts }`) or V2 (`{ role, content: [...] }`) message arrays, OR
 * b) Simplified lab turn builder items (`{ role, tool?, target?, command?, content, inputContent?, isError? }`)
 * into clean message objects ready for `pruneMessagesInPlace`.
 *
 * @param {Array<object>|object|string} input
 * @param {string} [sessionId='lab-replay']
 * @returns {Array<object>}
 */
export function normalizeReplayMessages(input, sessionId = 'lab-replay') {
  const cleanSession = sanitizeSessionId(sessionId);
  const items = coerceInputArray(input);
  const normalized = [];

  for (const rawItem of items) {
    if (!rawItem || typeof rawItem !== 'object') continue;

    // Case 1: Full OpenCode V1 message shape (`parts` array)
    if (Array.isArray(rawItem.parts)) {
      const cloned = structuredClone(rawItem);
      const role = cloned.info?.role || cloned.role || 'assistant';
      cloned.info = {
        providerID: 'anthropic',
        modelID: 'claude-sonnet-4',
        ...(cloned.info || {}),
        role,
        sessionID: cloned.info?.sessionID || cleanSession,
      };
      normalized.push(cloned);
      continue;
    }

    // Case 2: OpenCode V2 / AI SDK message shape (`content` array)
    if (Array.isArray(rawItem.content)) {
      const cloned = structuredClone(rawItem);
      if (!cloned.role) cloned.role = 'assistant';
      normalized.push(cloned);
      continue;
    }

    // Case 3: Simplified lab turn object -> convert to OpenCode V1 message
    const hasTool = typeof rawItem.tool === 'string' && rawItem.tool.trim().length > 0;
    const modelID = rawItem.modelID || rawItem.model || 'claude-sonnet-4';
    const providerID = rawItem.providerID || 'anthropic';

    if (hasTool) {
      const toolName = rawItem.tool.trim();
      const inputObj = {
        ...(rawItem.args && typeof rawItem.args === 'object' ? rawItem.args : {}),
        ...(rawItem.input && typeof rawItem.input === 'object' ? rawItem.input : {}),
      };
      if (rawItem.target && inputObj.filePath === undefined && inputObj.path === undefined) {
        inputObj.filePath = String(rawItem.target);
      }
      if (rawItem.command && inputObj.command === undefined) {
        inputObj.command = String(rawItem.command);
      }
      if (rawItem.pattern && inputObj.pattern === undefined) {
        inputObj.pattern = String(rawItem.pattern);
      }
      if (rawItem.inputContent !== undefined) {
        inputObj.content = rawItem.inputContent;
      }

      const isError = Boolean(rawItem.isError);
      const outputStr = stringifyContent(
        rawItem.content !== undefined ? rawItem.content : rawItem.output ?? rawItem.error ?? '',
      );

      normalized.push({
        info: {
          role: 'assistant',
          sessionID: cleanSession,
          providerID,
          modelID,
        },
        parts: [
          {
            type: 'tool',
            tool: toolName,
            state: {
              status: isError ? 'error' : 'completed',
              input: inputObj,
              ...(isError ? { error: outputStr } : { output: outputStr }),
            },
          },
        ],
      });
    } else {
      const role = rawItem.role === 'assistant' || rawItem.role === 'system' ? rawItem.role : 'user';
      const text = stringifyContent(
        rawItem.content !== undefined ? rawItem.content : rawItem.text ?? '',
      );
      normalized.push({
        info: {
          role,
          sessionID: cleanSession,
          providerID,
          modelID,
        },
        parts: [{ type: 'text', text }],
      });
    }
  }

  return normalized;
}

function getMessageRole(msg) {
  return msg?.info?.role || msg?.role || 'unknown';
}

function getMessageParts(msg) {
  if (Array.isArray(msg?.parts)) return msg.parts;
  if (Array.isArray(msg?.content)) return msg.content;
  return [];
}

function extractToolObservations(msg) {
  const observations = [];
  for (const part of getMessageParts(msg)) {
    if (!part || typeof part !== 'object') continue;

    if (part.type === 'tool' && part.state && typeof part.state === 'object') {
      const isError = part.state.status === 'error' || Boolean(part.state.error);
      const output = isError
        ? part.state.error ?? part.state.output ?? ''
        : part.state.output ?? '';
      observations.push({
        tool: String(part.tool || 'unknown'),
        args: part.state.input || part.input || {},
        output,
        isError,
      });
      continue;
    }

    if (
      part.type === 'tool-result' ||
      part.type === 'tool-invocation' ||
      part.type === 'tool_result'
    ) {
      const isError = Boolean(part.isError || part.state === 'error');
      const output = part.output ?? part.result ?? part.content ?? '';
      observations.push({
        tool: String(part.toolName || part.tool || part.name || 'unknown'),
        args: part.args || part.input || {},
        output,
        isError,
      });
    }
  }
  return observations;
}

function extractPrimaryToolLabel(msg) {
  const parts = getMessageParts(msg);
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'tool') return String(part.tool || 'tool');
    if (part.type === 'tool-result' || part.type === 'tool-invocation' || part.type === 'tool_result') {
      return String(part.toolName || part.tool || part.name || 'tool');
    }
    if (typeof part.url === 'string' && part.url.startsWith('data:image/')) {
      return 'image';
    }
    if (typeof part.text === 'string' && part.text.includes('archived base64 image')) {
      return 'image';
    }
  }
  return 'text';
}

function buildMessagePreview(msg, idx) {
  const parts = getMessageParts(msg);
  let text = '';
  let tool = 'text';

  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'tool' && part.state) {
      tool = String(part.tool || 'tool');
      text = String(part.state.output ?? part.state.error ?? '');
      break;
    }
    if (part.type === 'tool-result' || part.type === 'tool-invocation' || part.type === 'tool_result') {
      tool = String(part.toolName || part.tool || part.name || 'tool');
      text = String(part.output ?? part.result ?? part.content ?? '');
      break;
    }
    if (typeof part.text === 'string' && part.text.includes('archived base64 image')) {
      tool = 'image';
      text = part.text;
      break;
    }
    if (typeof part.url === 'string' && part.url.startsWith('data:image/')) {
      tool = 'image';
      text = `${part.url.slice(0, 80)}... (${part.url.length} chars)`;
      break;
    }
    if (typeof part.text === 'string' && !text) {
      text = part.text;
    }
  }

  return {
    turn: idx + 1,
    role: getMessageRole(msg),
    tool,
    preview: text.slice(0, 260),
    isStub: text.startsWith('[LucidSieve'),
  };
}

/**
 * Helper to clean up a replay sandbox directory when `keepSandbox: true` was used.
 *
 * @param {string} sandboxDir
 */
export function cleanupReplaySandbox(sandboxDir) {
  if (!sandboxDir || typeof sandboxDir !== 'string') return;
  try {
    fs.rmSync(sandboxDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup
  }
}

/**
 * Replays a custom V1, V2, or simplified turn-builder transcript turn-by-turn
 * through real LucidSieve pruning, ledger tracking, vault archiving, compaction
 * block generation, and USD cost simulation inside an isolated temp sandbox.
 *
 * @param {object} [options]
 * @param {Array<object>|object|string} [options.messages]
 * @param {Array<object>} [options.turns]
 * @param {object} [options.config={}]
 * @param {string} [options.model='claude-sonnet-4']
 * @param {boolean} [options.dryRun=false]
 * @param {string} [options.sessionId='lab-replay']
 * @param {boolean} [options.keepSandbox=false]
 * @param {Function|null} [options.onBeforeCleanup=null]
 */
export function runCustomReplay({
  messages,
  turns,
  config = {},
  model = 'claude-sonnet-4',
  dryRun = false,
  sessionId = 'lab-replay',
  keepSandbox = false,
  onBeforeCleanup = null,
} = {}) {
  const cleanSession = sanitizeSessionId(sessionId || 'lab-replay');
  const resolvedModel = resolveModelPricing(model);
  const rawInput = messages !== undefined ? messages : turns;
  const normalized = normalizeReplayMessages(rawInput || [], cleanSession);
  const effectiveConfig = buildReplayConfig(config, dryRun);
  const effectiveDryRun = Boolean(effectiveConfig.testMode?.dryRun);

  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lucidsieve-replay-'));
  let completed = false;

  try {
    const originalSnapshot = JSON.stringify(normalized);
    const workingTranscript = structuredClone(normalized);
    const rawBaselineTokens = estimateConversationTokens(normalized);

    const liveMessages = [];
    const timeline = [];
    const prunedDetails = [];
    const seenDryKeys = new Set();
    let cumulativeRawTokens = 0;

    for (let i = 0; i < workingTranscript.length; i++) {
      const msg = workingTranscript[i];
      cumulativeRawTokens += estimateMessageTokens(msg);
      liveMessages.push(msg);

      if (!effectiveDryRun) {
        captureObjectiveFromMessages(cleanSession, liveMessages, sandboxDir);
        for (const obs of extractToolObservations(msg)) {
          recordToolObservation(cleanSession, obs, sandboxDir);
        }
      }

      const t0 = performance.now();
      const pruneRes = pruneMessagesInPlace(
        cleanSession,
        liveMessages,
        effectiveConfig,
        sandboxDir,
        { dryRun: effectiveDryRun },
      );
      const durationMs = Number((performance.now() - t0).toFixed(2));

      let prefixMutated;
      if (effectiveDryRun) {
        let newPrefixHits = 0;
        for (const d of pruneRes.details) {
          const key = `${d.mIdx}:${d.pIdx}:${d.rule}:${d.field || ''}`;
          if (seenDryKeys.has(key)) continue;
          seenDryKeys.add(key);
          prunedDetails.push({ turn: i + 1, ...d });
          if (d.mIdx < liveMessages.length - 1) {
            newPrefixHits++;
          }
        }
        prefixMutated = newPrefixHits > 0;
      } else {
        for (const detail of pruneRes.details) {
          prunedDetails.push({ turn: i + 1, ...detail });
        }
        prefixMutated = Boolean(pruneRes.prefixMutated);
      }

      timeline.push({
        turn: i + 1,
        role: getMessageRole(msg),
        tool: extractPrimaryToolLabel(msg),
        cumulativeRawTokens,
        tokensBefore: pruneRes.estimatedTokensBefore,
        tokensAfter: pruneRes.estimatedTokensAfter,
        tokensSaved: pruneRes.tokensSaved,
        cumulativeSaved: Math.max(0, cumulativeRawTokens - pruneRes.estimatedTokensAfter),
        activeBoundary: pruneRes.activeBoundary,
        epochAdvanced: Boolean(pruneRes.epochAdvanced),
        prefixMutated,
        prunedParts: pruneRes.prunedParts,
        durationMs,
      });
    }

    const finalSnapshot = JSON.stringify(liveMessages);
    const mutatedBytes =
      originalSnapshot === finalSnapshot
        ? 0
        : Math.abs(finalSnapshot.length - originalSnapshot.length) || 1;

    const finalTokens =
      timeline.length > 0 ? timeline[timeline.length - 1].tokensAfter : 0;
    const tokensSaved = Math.max(0, rawBaselineTokens - finalTokens);
    const reductionPct =
      rawBaselineTokens > 0 ? Number(((tokensSaved / rawBaselineTokens) * 100).toFixed(1)) : 0;

    const vaultIndex = listVaultIndex(cleanSession, sandboxDir);
    const compactionBlock = buildCompactionBlock(cleanSession, effectiveConfig, sandboxDir);
    const cost = estimateTimelineCost(timeline, resolvedModel.id);
    const messagesPreview = liveMessages.map((m, idx) => buildMessagePreview(m, idx));

    if (typeof onBeforeCleanup === 'function') {
      onBeforeCleanup({
        sandboxDir,
        sessionId: cleanSession,
        messages: liveMessages,
        vaultIndex,
      });
    }

    const result = {
      sessionId: cleanSession,
      dryRun: effectiveDryRun,
      turnsCount: normalized.length,
      rawBaselineTokens,
      finalTokens,
      tokensSaved,
      reductionPct,
      mutatedBytes,
      cost,
      timeline,
      prunedDetails,
      vaultIndex,
      compactionBlock,
      messagesPreview,
    };

    if (keepSandbox) {
      result.sandboxDir = sandboxDir;
    }

    completed = true;
    return result;
  } finally {
    if (!keepSandbox || !completed) {
      cleanupReplaySandbox(sandboxDir);
    }
  }
}
