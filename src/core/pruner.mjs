import path from 'path';
import { matchesProtectedFile, sanitizeSessionId } from './config.mjs';
import {
  commandKey,
  extractAllTargetPathsFromArgs,
  extractTargetPathFromArgs,
  loadLedger,
  updateLedgerStats,
} from './ledger.mjs';
import {
  buildDedupStub,
  buildHotTrimStub,
  buildReasoningStub,
  buildVaultStub,
  buildWriteInputStub,
  collapseDuplicateLines,
  extractExitCode,
  extractSignalSummary,
  firstFailureLine,
  isAlreadyDistilled,
} from './noise-trimmer.mjs';
import {
  adaptConfigForContextLimit,
  estimateConversationTokens,
  estimateTokens,
  resolveCacheWritePenalty,
  resolveContextLimit,
} from './tokens.mjs';
import { adaptiveWindow, evaluateEpochCost, selectAdaptiveEpoch } from './epoch-cost.mjs';
import { storeInVault } from './vault.mjs';

const RUNTIME_STATE_MAX = 256;
const sessionRuntimeState = new Map();

function getRuntimeState(runtimeKey) {
  return sessionRuntimeState.get(runtimeKey) || null;
}

function setRuntimeState(runtimeKey, patch) {
  if (sessionRuntimeState.size >= RUNTIME_STATE_MAX) {
    const oldest = sessionRuntimeState.keys().next().value;
    sessionRuntimeState.delete(oldest);
  }
  const prev = sessionRuntimeState.get(runtimeKey) || {};
  sessionRuntimeState.set(runtimeKey, { ...prev, ...patch });
}

const BOOTSTRAP_MARKERS = ['<EXTREMELY_IMPORTANT>', '<lucidsieve-anchor-ledger>'];
const WRITE_INPUT_FIELDS = [
  'content',
  'newString',
  'new_string',
  'oldString',
  'old_string',
  'patchText',
  'Replacement',
  'Target',
];

function getRole(msg) {
  return msg?.info?.role || msg?.role || 'unknown';
}

function getParts(msg) {
  if (Array.isArray(msg?.parts)) return msg.parts;
  if (Array.isArray(msg?.content)) return msg.content;
  return [];
}

function isBootstrapText(text) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trimStart();
  return BOOTSTRAP_MARKERS.some((marker) => trimmed.startsWith(marker));
}

function normalizeArgsKey(tool, args) {
  if (tool === 'unknown' || !args) return null;
  try {
    const keys = Object.keys(args);
    if (!keys.length) return null;
    const sorted = Object.create(null);
    for (const k of keys.sort()) {
      sorted[k] = args[k];
    }
    return `${tool}::${JSON.stringify(sorted)}`;
  } catch {
    return null;
  }
}

/**
 * Normalizes tool part access across OpenCode V1 (`part.type === "tool"` with `part.state`)
 * and V2 / generic tool-result shapes while preserving in-place mutability.
 */
function inspectToolPart(part) {
  if (!part || typeof part !== 'object') return null;

  // OpenCode V1 native tool part shape
  if (part.type === 'tool' && part.state && typeof part.state === 'object') {
    const status = String(part.state.status || '');
    if (status && status !== 'completed' && status !== 'error') return null;
    const toolName = String(part.tool || 'unknown');
    const args =
      part.state.input && typeof part.state.input === 'object'
        ? part.state.input
        : part.input && typeof part.input === 'object'
          ? part.input
          : null;
    const isError = status === 'error' || Boolean(part.state.error);
    const hasOutput = typeof part.state.output === 'string' && part.state.output.length > 0;
    const hasError = typeof part.state.error === 'string' && part.state.error.length > 0;
    if (!hasOutput && !hasError) {
      if (!args || !isWriteLikeTool(toolName)) return null;
      return {
        tool: toolName,
        args,
        isError,
        getContent: () => '',
        setContent: () => {},
      };
    }

    const field = hasOutput ? 'output' : 'error';
    return {
      tool: toolName,
      args: args || {},
      isError,
      getContent: () => part.state[field],
      setContent: (val) => {
        part.state[field] = val;
      },
    };
  }

  // OpenCode V2 / AI SDK tool-invocation or tool-result part shapes
  if (
    part.type === 'tool-invocation' ||
    part.type === 'tool-result' ||
    part.type === 'tool_result' ||
    part.type === 'tool-call' ||
    part.type === 'tool_use'
  ) {
    const toolName = String(part.toolName || part.tool || part.name || 'unknown');
    const args =
      part.args && typeof part.args === 'object'
        ? part.args
        : part.input && typeof part.input === 'object'
          ? part.input
          : null;
    const isError = Boolean(part.isError || part.is_error || part.state === 'error');
    if (typeof part.output === 'string' && part.output.length > 0) {
      return {
        tool: toolName,
        args: args || {},
        isError,
        getContent: () => part.output,
        setContent: (val) => {
          part.output = val;
        },
      };
    }
    if (typeof part.result === 'string' && part.result.length > 0) {
      return {
        tool: toolName,
        args: args || {},
        isError,
        getContent: () => part.result,
        setContent: (val) => {
          part.result = val;
        },
      };
    }
    if (typeof part.content === 'string' && part.content.length > 0) {
      return {
        tool: toolName,
        args: args || {},
        isError,
        getContent: () => part.content,
        setContent: (val) => {
          part.content = val;
        },
      };
    }
    if (args && isWriteLikeTool(toolName)) {
      return {
        tool: toolName,
        args,
        isError,
        getContent: () => '',
        setContent: () => {},
      };
    }
  }

  return null;
}

function isWriteLikeTool(toolName) {
  return ['write', 'edit', 'apply_patch', 'patch', 'write_file', 'edit_file'].includes(
    String(toolName || '').toLowerCase(),
  );
}

function isReadLikeTool(toolName) {
  return ['read', 'view_file'].includes(String(toolName || '').toLowerCase());
}

function isShellLikeTool(toolName) {
  return ['bash', 'shell', 'run_command'].includes(String(toolName || '').toLowerCase());
}

function isNoisyFrontierTool(lowerTool) {
  return ['bash', 'shell', 'run_command', 'grep', 'glob', 'search'].includes(
    String(lowerTool || '').toLowerCase(),
  );
}

function extractModelContextMeta(messages) {
  if (!Array.isArray(messages)) return { providerID: null, modelID: null, hostLimit: null };
  let fallbackProvider = null;
  let fallbackModel = null;
  let fallbackLimit = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const info = messages[i]?.info || messages[i];
    if (!info || typeof info !== 'object') continue;
    const providerID = info.providerID || info.model?.providerID || null;
    const modelID =
      (typeof info.modelID === 'string' && info.modelID) ||
      (typeof info.model?.modelID === 'string' && info.model.modelID) ||
      (typeof info.model === 'string' && info.model) ||
      null;
    const rawLimit = info?.model?.limit?.context ?? info?.limit?.context ?? info?.contextLimit;
    const numLimit = Number(rawLimit);
    const hostLimit = Number.isFinite(numLimit) && numLimit >= 1024 ? Math.round(numLimit) : null;
    if (providerID && !fallbackProvider) fallbackProvider = providerID;
    if (modelID && !fallbackModel) fallbackModel = modelID;
    if (hostLimit && !fallbackLimit) fallbackLimit = hostLimit;
    if (fallbackProvider && fallbackModel && fallbackLimit) break;
  }
  return { providerID: fallbackProvider, modelID: fallbackModel, hostLimit: fallbackLimit };
}

function extractReadRange(args) {
  if (!args || typeof args !== 'object') {
    return { full: true, start: 1, end: Infinity };
  }
  const rawStart = args.startLine ?? args.StartLine ?? args.start_line;
  const rawEnd = args.endLine ?? args.EndLine ?? args.end_line;
  const rawOffset = args.offset;
  const rawLimit = args.limit;

  const hasStart = rawStart !== undefined && rawStart !== null && Number.isFinite(Number(rawStart));
  const hasEnd = rawEnd !== undefined && rawEnd !== null && Number.isFinite(Number(rawEnd));
  const hasOffset = rawOffset !== undefined && rawOffset !== null && Number.isFinite(Number(rawOffset));
  const hasLimit = rawLimit !== undefined && rawLimit !== null && Number.isFinite(Number(rawLimit));

  if (hasStart || hasEnd) {
    const start = hasStart ? Math.max(1, Number(rawStart)) : 1;
    const end = hasEnd ? Math.max(start, Number(rawEnd)) : Infinity;
    return { full: !hasStart && !hasEnd, start, end };
  }
  if (hasOffset || hasLimit) {
    const start = hasOffset ? Math.max(1, Number(rawOffset)) : 1;
    const end = hasLimit ? start + Math.max(1, Number(rawLimit)) - 1 : Infinity;
    return { full: false, start, end };
  }
  return { full: true, start: 1, end: Infinity };
}

function rangesOverlap(a, b) {
  return a.start <= b.end && b.start <= a.end;
}

function isReadSuperseded(rec, scan) {
  if (!rec.target || !isReadLikeTool(rec.lowerTool)) return false;
  const key = rec.target.toLowerCase();
  const laterWrite = scan.latestFileWriteIdx.get(key);
  if (laterWrite !== undefined && laterWrite > rec.mIdx) return true;

  const reads = scan.fileReadsByPath.get(key);
  if (!reads || reads.length < 2) return false;
  const recRange = rec.readRange || { full: true, start: 1, end: Infinity };
  for (const r of reads) {
    if (r.mIdx <= rec.mIdx) continue;
    if (r.range.full || recRange.full || rangesOverlap(recRange, r.range)) {
      return true;
    }
  }
  return false;
}

function collectToolScan(messages) {
  const occurrences = [];
  const latestBySignature = new Map();
  const latestFileWriteIdx = new Map();
  const latestSuccessByCommand = new Map();
  const fileReadsByPath = new Map();

  for (let mIdx = 0; mIdx < messages.length; mIdx++) {
    const parts = getParts(messages[mIdx]);
    for (let pIdx = 0; pIdx < parts.length; pIdx++) {
      const meta = inspectToolPart(parts[pIdx]);
      if (!meta) continue;
      const lowerTool = meta.tool.toLowerCase();
      const target = extractTargetPathFromArgs(meta.args);
      const signature = normalizeArgsKey(lowerTool, meta.args);
      const shell = isShellLikeTool(lowerTool);
      const check = shell ? commandKey(meta.args) : null;
      const exitCode = extractExitCode(parts[pIdx].state) ?? extractExitCode(parts[pIdx]);
      if (shell && !meta.isError) {
        meta.isError = exitCode != null ? exitCode !== 0 : Boolean(firstFailureLine(meta.getContent()));
      }
      const readRange = isReadLikeTool(lowerTool) ? extractReadRange(meta.args) : null;

      const record = {
        mIdx,
        pIdx,
        part: parts[pIdx],
        meta,
        lowerTool,
        target,
        signature,
        check,
        exitCode,
        readRange,
      };
      occurrences.push(record);
      if (signature) latestBySignature.set(signature, record);

      if (target && isWriteLikeTool(lowerTool)) {
        latestFileWriteIdx.set(target.toLowerCase(), mIdx);
      }
      if (target && isReadLikeTool(lowerTool)) {
        const key = target.toLowerCase();
        let list = fileReadsByPath.get(key);
        if (!list) {
          list = [];
          fileReadsByPath.set(key, list);
        }
        list.push({ mIdx, range: readRange });
      }
      if (check && !meta.isError && !isAlreadyDistilled(meta.getContent())) {
        latestSuccessByCommand.set(check, mIdx);
      }
    }
  }

  return {
    occurrences,
    latestBySignature,
    latestFileWriteIdx,
    fileReadsByPath,
    latestSuccessByCommand,
  };
}

function isDuplicate(rec, scan, content) {
  if (rec.meta.isError || content.length <= 200 || !rec.signature) return false;
  const latest = scan.latestBySignature.get(rec.signature);
  return latest.mIdx > rec.mIdx && !latest.meta.isError && latest.meta.getContent() === content;
}

function isResolvedError(rec, scan, content) {
  return rec.meta.isError && content.length > 450 && scan.latestSuccessByCommand.get(rec.check) > rec.mIdx;
}

function isProtectedRecord(record, config, protectedToolsSet) {
  if (protectedToolsSet.has(record.lowerTool)) return true;
  if (record.target && matchesProtectedFile(record.target, config.protectedFilePatterns)) return true;
  if (
    extractAllTargetPathsFromArgs(record.meta?.args).some((p) =>
      matchesProtectedFile(p, config.protectedFilePatterns),
    )
  ) {
    return true;
  }
  const content = record.meta.getContent();
  if (isBootstrapText(content)) return true;
  return false;
}

function getReasoningEntriesFromPart(part) {
  if (!part || typeof part !== 'object') return [];
  const entries = [];
  const isReasoningType = part.type === 'reasoning' || part.type === 'thinking';
  if (isReasoningType && typeof part.text === 'string') {
    entries.push({ field: 'text', value: part.text });
  }
  if (typeof part.reasoning === 'string') {
    entries.push({ field: 'reasoning', value: part.reasoning });
  }
  if (typeof part.thinking === 'string') {
    entries.push({ field: 'thinking', value: part.thinking });
  }
  return entries;
}

function outputRule(rec, scan, content, config) {
  if (isDuplicate(rec, scan, content)) return 'dedup';
  if (content.length > 350 && isReadSuperseded(rec, scan)) return 'superseded-read';
  if (isResolvedError(rec, scan, content)) return 'resolved-error';
  return content.length > config.maxOldToolOutputChars ? 'oversized-output' : null;
}

function outputStub(rec, content, rule, refId) {
  const tool = rec.meta.tool;
  const target = rec.target;
  if (rule === 'dedup') return buildDedupStub({ tool, target, latestRefId: refId });
  const reason = rule === 'superseded-read' ? 'superseded' : rule === 'resolved-error' ? rule : 'archived';
  return buildVaultStub({
    refId, tool, target, content, reason, isError: rec.meta.isError,
    exitCode: rule === 'oversized-output' ? rec.exitCode : undefined,
  });
}

// Keep the fixed 5.1 estimates for comparisons with the non-adaptive profiles.
const LEGACY_STUB_TOKENS = { dedup: 35, 'superseded-read': 60, 'resolved-error': 75, 'oversized-output': 90 };

function estimateReclaimableInRange(scan, messages, startIdx, endIdx, config, protectedToolsSet, adaptiveGate) {
  const savings = adaptiveGate ? new Float64Array(endIdx) : null;
  let reclaimable = 0;
  let first = endIdx;
  function include(index, amount) {
    if (amount > 0) first = Math.min(first, index);
    if (savings) savings[index] += amount;
    reclaimable += amount;
  }
  const maxWriteInputChars = config.maxWriteInputChars || 1800;
  const rawReasoningLimit = config.maxOldReasoningChars;
  const maxOldReasoningChars =
    rawReasoningLimit === undefined || rawReasoningLimit === null || !Number.isFinite(Number(rawReasoningLimit))
      ? 1200
      : Number(rawReasoningLimit);

  for (const rec of scan.occurrences) {
    if (rec.mIdx < startIdx || rec.mIdx >= endIdx) continue;
    if (getRole(messages[rec.mIdx]) === 'user') continue;
    if (isProtectedRecord(rec, config, protectedToolsSet)) continue;

    const content = rec.meta.getContent();
    if (content && !isAlreadyDistilled(content)) {
      const rule = outputRule(rec, scan, content, config);
      if (rule) {
        let stubTokens = LEGACY_STUB_TOKENS[rule];
        if (adaptiveGate) {
          const needsRef = rule !== 'dedup' || content.length > config.maxOldToolOutputChars;
          const stub = outputStub(rec, content, rule, needsRef ? 'v000' : null);
          stubTokens = stub.length < content.length ? estimateTokens(stub) : Infinity;
        }
        include(rec.mIdx, Math.max(0, estimateTokens(content) - stubTokens));
      }
    }

    if (isWriteLikeTool(rec.lowerTool) && rec.meta.args && typeof rec.meta.args === 'object') {
      for (const field of WRITE_INPUT_FIELDS) {
        const val = rec.meta.args[field];
        if (
          typeof val === 'string' &&
          val.length > maxWriteInputChars &&
          !isAlreadyDistilled(val) &&
          !isBootstrapText(val)
        ) {
          include(rec.mIdx, Math.max(0, estimateTokens(val) - 70));
        }
      }
    }
  }
  for (let mIdx = startIdx; mIdx < endIdx; mIdx++) {
    if (getRole(messages[mIdx]) === 'user') continue;
    for (const part of getParts(messages[mIdx])) {
      if (part && typeof part === 'object' && typeof part.url === 'string' && part.url.startsWith('data:image/') && part.url.length > 16000) {
        include(mIdx, Math.max(0, Math.ceil(part.url.length / 6) - 30));
      }
      if (maxOldReasoningChars > 0) {
        for (const rEntry of getReasoningEntriesFromPart(part)) {
          if (rEntry.value.length > maxOldReasoningChars && !isAlreadyDistilled(rEntry.value) && !isBootstrapText(rEntry.value)) {
            include(mIdx, Math.max(0, estimateTokens(rEntry.value) - 35));
          }
        }
      }
    }
  }
  return { reclaimable, first, savings };
}

export { evaluateEpochCost };

/**
 * Applies cache-stable epoch pruning strictly in-place on `messages` (or simulates without mutating when `dryRun: true`).
 * Keeps user messages and protected records intact. New noisy logs can be trimmed before caching.
 */
export function pruneMessagesInPlace(sessionId, messages, rawConfig, dataDir, options = {}) {
  const dryRun = Boolean(options?.dryRun);
  if (!Array.isArray(messages) || messages.length === 0) {
    return {
      mutated: false,
      prefixMutated: false,
      dryRun,
      prunedParts: 0,
      frontierPrunedParts: 0,
      tokensSaved: 0,
      activeBoundary: 0,
      epochAdvanced: false,
      estimatedTokensBefore: 0,
      estimatedTokensAfter: 0,
      details: [],
    };
  }

  const meta = extractModelContextMeta(messages);
  const providerID = options?.providerID || meta.providerID;
  const modelId = options?.modelID || meta.modelID;
  const hostLimit = options?.hostLimit ?? meta.hostLimit;
  const contextLimit = resolveContextLimit(modelId, rawConfig.defaultContextLimit, { providerID, hostLimit });
  const config = adaptConfigForContextLimit(rawConfig, contextLimit);

  const estimatedTokensBefore = estimateConversationTokens(messages);
  const pressure = contextLimit > 0 ? estimatedTokensBefore / contextLimit : 0;
  const adaptive = config.profile === 'adaptive' && !(config.testMode?.enabled && config.testMode.preset === 'accelerated');
  const adaptiveGate = adaptive && config.costAwarePruning !== false;
  const baseHot = Math.max(2, Math.floor(Number(config.hotTurns) || 6));
  const window = adaptive ? adaptiveWindow(config, pressure, baseHot) : null;
  const hotTurns = window?.hotTurns ?? baseHot;
  const cacheEpochStep = Math.max(1, Number(config.cacheEpochStep) || 4);
  const eligibleBoundary = Math.max(0, messages.length - hotTurns);
  const protectedToolsSet = new Set((config.protectedTools || []).map((t) => String(t).toLowerCase()));

  const ledger = loadLedger(sessionId, dataDir);
  let activeBoundary = Number(ledger.stats.activePruneBoundary) || 0;

  // If session was compacted or reset, clamp boundary cleanly.
  if (activeBoundary > eligibleBoundary) {
    activeBoundary = eligibleBoundary;
  }

  const runtimeKey = `${path.resolve(dataDir || '.')}::${sanitizeSessionId(sessionId)}`;
  const runtime = getRuntimeState(runtimeKey);
  const hasRuntime = runtime?.compactionsRecorded === ledger.stats.compactionsRecorded;
  let prevTransformedCount = hasRuntime && (adaptive || !dryRun)
    ? runtime.lastTransformedCount : Number(ledger.stats.lastTransformedCount) || 0;
  if (prevTransformedCount > messages.length) prevTransformedCount = 0;
  // A first call can be a resumed session. Only assume the newest message is uncached.
  const frontierStartIdx = prevTransformedCount > 0 && (adaptive || prevTransformedCount < messages.length)
    ? Math.max(activeBoundary, prevTransformedCount) : messages.length - 1;

  const scan = collectToolScan(messages);
  let epochAdvanced = false;
  let costDecision = null;
  let epochStart = 0;

  if (eligibleBoundary > 0) {
    const turnsAhead = Math.max(0, eligibleBoundary - activeBoundary);
    const { reclaimable: pendingSavings, first, savings } = estimateReclaimableInRange(
      scan, messages, 0, eligibleBoundary, config, protectedToolsSet, adaptiveGate,
    );
    const penalty = resolveCacheWritePenalty(modelId);
    if (adaptiveGate && pendingSavings > 0) {
      let recallTokens = 0;
      for (const rec of scan.occurrences) {
        if (rec.mIdx >= eligibleBoundary && rec.lowerTool === 'lucidsieve_vault_recall' && !rec.meta.isError) {
          recallTokens += estimateTokens(rec.meta.getContent());
        }
      }
      costDecision = selectAdaptiveEpoch({
        messages, savings, cachedCount: frontierStartIdx, penalty, config, window,
        contextLimit, tokensBefore: estimatedTokensBefore, recallTokens, turnsAhead,
      });
      epochStart = costDecision.first;
      epochAdvanced = costDecision.pressureBypass || (costDecision.due && costDecision.profitable);
    } else if (!adaptiveGate) {
      const cachedPrefixTokens = estimateConversationTokens(messages.slice(0, frontierStartIdx));
      const pressureBypass = window?.pressureBypass ?? (pressure >= (config.pressureBypassRatio ?? 0.45));
      const baseRatio = config.minEpochSavingsRatio ?? 0.28;
      const effectiveRoiRatio = Math.max(0.10, Math.min(baseRatio, baseRatio * (penalty / 12.5)));
      const roiThreshold = Math.round(cachedPrefixTokens * effectiveRoiRatio);
      const roiPassed = config.cacheRoiGate === false || cachedPrefixTokens < 3000 || pendingSavings >= roiThreshold;
      const affected = estimateConversationTokens(messages.slice(first, prevTransformedCount));
      const estimate = evaluateEpochCost(pendingSavings, affected, penalty, config);
      const gate = config.costAwarePruning === true;
      const due = pendingSavings >= (config.minEpochSavingsTokens || 6000) || turnsAhead >= cacheEpochStep;
      const allowed = gate ? estimate.profitable : roiPassed;
      costDecision = { ...estimate, gate, pressureBypass, due, first, penalty };
      epochAdvanced = pendingSavings > 0 && (pressureBypass || (allowed && due));
    }
    if (epochAdvanced) activeBoundary = eligibleBoundary;
  }

  let prunedParts = 0;
  let frontierPrunedParts = 0;
  let prefixMutated = false;
  let tokensSaved = 0;
  let dryRefSeq = 1;
  const details = [];
  const frontierHandledParts = new Set();

  const maybeVault = (payload) => {
    if (dryRun) {
      return { refId: `dry-${String(dryRefSeq++).padStart(3, '0')}` };
    }
    return storeInVault(sessionId, payload, dataDir);
  };

  // Strictly freeze the cached prefix [0, activeBoundary) on non-epoch turns
  if (epochAdvanced && activeBoundary > 0) {
    for (const rec of scan.occurrences) {
      if (rec.mIdx < epochStart || rec.mIdx >= activeBoundary) continue;
      const role = getRole(messages[rec.mIdx]);
      if (role === 'user') continue;
      if (isProtectedRecord(rec, config, protectedToolsSet)) continue;

      const content = rec.meta.getContent();
      if (content && !isAlreadyDistilled(content)) {
        const beforeTokens = estimateTokens(content);
        const rule = outputRule(rec, scan, content, config);
        let vaultRefId = null;
        if (rule && (rule !== 'dedup' || content.length > config.maxOldToolOutputChars)) {
          const entry = maybeVault({
            tool: rec.meta.tool,
            target: rec.target,
            summary: extractSignalSummary(rec.meta.tool, content, rec.target, rec.exitCode),
            content,
          });
          vaultRefId = entry.refId;
        }
        const replacement = rule && outputStub(rec, content, rule, vaultRefId);

        if (replacement && replacement.length < content.length) {
          if (!dryRun) {
            rec.meta.setContent(replacement);
          }
          const afterTokens = estimateTokens(replacement);
          const saved = Math.max(0, beforeTokens - afterTokens);
          tokensSaved += saved;
          prunedParts++;
          if (rec.mIdx < frontierStartIdx) {
            if (!dryRun) prefixMutated = true;
          } else {
            frontierPrunedParts++;
          }
          details.push({
            rule,
            mIdx: rec.mIdx,
            pIdx: rec.pIdx,
            tool: rec.meta.tool,
            target: rec.target || '',
            refId: vaultRefId,
            tokensBefore: beforeTokens,
            tokensAfter: afterTokens,
            tokensSaved: saved,
            beforePreview: content.slice(0, 260),
            afterPreview: replacement.slice(0, 320),
          });
        }
      }

      // Rule 6: Oversized write/edit/patch tool input payloads outside Hot Window
      if (isWriteLikeTool(rec.lowerTool) && rec.meta.args && typeof rec.meta.args === 'object') {
        const maxWriteInputChars = config.maxWriteInputChars || 1800;
        for (const field of WRITE_INPUT_FIELDS) {
          const val = rec.meta.args[field];
          if (typeof val !== 'string' || val.length <= maxWriteInputChars) continue;
          if (isAlreadyDistilled(val) || isBootstrapText(val)) continue;

          const beforeTokens = estimateTokens(val);
          const probeStub = buildWriteInputStub({
            refId: 'v000',
            tool: rec.meta.tool,
            target: rec.target,
            field,
            content: val,
          });
          if (!probeStub || probeStub.length >= val.length) continue;

          const entry = maybeVault({
            tool: rec.meta.tool,
            target: rec.target,
            summary: `input.${field}: ${extractSignalSummary(rec.meta.tool, val, rec.target)}`,
            content: val,
          });
          const stub = buildWriteInputStub({
            refId: entry.refId,
            tool: rec.meta.tool,
            target: rec.target,
            field,
            content: val,
          });

          if (stub && stub.length < val.length) {
            if (!dryRun) {
              rec.meta.args[field] = stub;
            }
            const afterTokens = estimateTokens(stub);
            const saved = Math.max(0, beforeTokens - afterTokens);
            tokensSaved += saved;
            prunedParts++;
            if (rec.mIdx < frontierStartIdx) {
              if (!dryRun) prefixMutated = true;
            } else {
              frontierPrunedParts++;
            }
            details.push({
              rule: 'oversized-write-input',
              mIdx: rec.mIdx,
              pIdx: rec.pIdx,
              tool: rec.meta.tool,
              target: rec.target || '',
              field,
              refId: entry.refId,
              tokensBefore: beforeTokens,
              tokensAfter: afterTokens,
              tokensSaved: saved,
              beforePreview: val.slice(0, 260),
              afterPreview: stub.slice(0, 320),
            });
          }
        }
      }
    }

    // Rule 5 & Rule 8: Strip oversized inline base64 images and old reasoning blocks from old assistant/tool messages
    const rawReasoningLimit = config.maxOldReasoningChars;
    const maxOldReasoningChars =
      rawReasoningLimit === undefined || rawReasoningLimit === null || !Number.isFinite(Number(rawReasoningLimit))
        ? 1200
        : Number(rawReasoningLimit);

    for (let mIdx = epochStart; mIdx < activeBoundary; mIdx++) {
      if (getRole(messages[mIdx]) === 'user') continue;
      const parts = getParts(messages[mIdx]);
      for (let pIdx = 0; pIdx < parts.length; pIdx++) {
        const part = parts[pIdx];
        if (!part || typeof part !== 'object') continue;
        if (typeof part.url === 'string' && part.url.startsWith('data:image/') && part.url.length > 16000) {
          const beforeTok = Math.ceil(part.url.length / 6);
          const entry = maybeVault({
            tool: 'image',
            target: part.mime || 'data:image',
            summary: `archived base64 image (${part.url.length} chars)`,
            content: part.url,
          });
          const stubText = `[LucidSieve Vault #${entry.refId} | archived base64 image (${part.url.length} chars) | recall via lucidsieve_vault_recall("${entry.refId}")]`;
          if (!dryRun) {
            parts.splice(pIdx, 1, {
              type: 'text',
              text: stubText,
            });
          }
          const saved = Math.max(0, beforeTok - 30);
          tokensSaved += saved;
          prunedParts++;
          if (mIdx < frontierStartIdx) {
            if (!dryRun) prefixMutated = true;
          } else {
            frontierPrunedParts++;
          }
          details.push({
            rule: 'base64-image',
            mIdx,
            pIdx,
            tool: 'image',
            target: part.mime || 'data:image',
            refId: entry.refId,
            tokensBefore: beforeTok,
            tokensAfter: 30,
            tokensSaved: saved,
            beforePreview: `${part.url.slice(0, 80)}... (${part.url.length} chars)`,
            afterPreview: stubText,
          });
          continue;
        }

        if (maxOldReasoningChars > 0) {
          for (const rEntry of getReasoningEntriesFromPart(part)) {
            const rawReasoning = rEntry.value;
            if (rawReasoning.length <= maxOldReasoningChars) continue;
            if (isAlreadyDistilled(rawReasoning) || isBootstrapText(rawReasoning)) continue;

            const beforeTokens = estimateTokens(rawReasoning);
            const probeStub = buildReasoningStub({ refId: 'v000', content: rawReasoning });
            if (probeStub.length >= rawReasoning.length) continue;

            const entry = maybeVault({
              tool: 'reasoning',
              target: 'thought-trace',
              summary: `archived reasoning (${rawReasoning.length} chars)`,
              content: rawReasoning,
            });
            const stub = buildReasoningStub({ refId: entry.refId, content: rawReasoning });
            if (stub.length < rawReasoning.length) {
              if (!dryRun) {
                part[rEntry.field] = stub;
              }
              const afterTokens = estimateTokens(stub);
              const saved = Math.max(0, beforeTokens - afterTokens);
              tokensSaved += saved;
              prunedParts++;
              if (mIdx < frontierStartIdx) {
                if (!dryRun) prefixMutated = true;
              } else {
                frontierPrunedParts++;
              }
              details.push({
                rule: 'old-reasoning',
                mIdx,
                pIdx,
                tool: 'reasoning',
                target: rEntry.field,
                refId: entry.refId,
                tokensBefore: beforeTokens,
                tokensAfter: afterTokens,
                tokensSaved: saved,
                beforePreview: rawReasoning.slice(0, 260),
                afterPreview: stub.slice(0, 320),
              });
            }
          }
        }
      }
    }
  }

  // Frontier Distillation (Rules 7a/7b) & Rule 7: Hot-window RTK soft-trim for giant tool outputs (mIdx >= activeBoundary)
  const rawHotLimit = config.maxHotToolOutputChars;
  const maxHotToolOutputChars =
    rawHotLimit === undefined || rawHotLimit === null || !Number.isFinite(Number(rawHotLimit))
      ? 12000
      : Number(rawHotLimit);

  if (maxHotToolOutputChars > 0) {
    const frontierLogChars = Number(config.frontierLogChars ?? 4200);

    for (const rec of scan.occurrences) {
      if (rec.mIdx < Math.max(frontierStartIdx, activeBoundary)) continue;
      const role = getRole(messages[rec.mIdx]);
      if (role === 'user') continue;
      if (isProtectedRecord(rec, config, protectedToolsSet)) continue;
      if (!isNoisyFrontierTool(rec.lowerTool)) continue;

      const content = rec.meta.getContent();
      if (!content || isAlreadyDistilled(content)) continue;

      const beforeTokens = estimateTokens(content);
      const cleaned = config.frontierNoiseClean !== false ? collapseDuplicateLines(content) : content;

      const canFold = content.length - cleaned.length >= 120 &&
        (frontierLogChars <= 0 || cleaned.length <= frontierLogChars);
      const keepLines = adaptive && frontierLogChars > 0 && canFold;
      const trimLog = frontierLogChars > 0 && content.length > frontierLogChars && content.length <= maxHotToolOutputChars;
      let replacement;
      let refId = null;
      if (canFold && !keepLines && !rec.meta.isError) {
        replacement = cleaned;
      } else if (keepLines || trimLog) {
        const stubFor = (refId) => buildHotTrimStub({
          refId,
          tool: rec.meta.tool,
          target: rec.target,
          content,
          isError: rec.meta.isError,
          exitCode: rec.exitCode,
          foldedLines: keepLines ? cleaned : undefined,
        });
        const probe = stubFor('v000');
        if (probe.length >= content.length || estimateTokens(probe) >= beforeTokens) continue;
        const entry = maybeVault({
          tool: rec.meta.tool,
          target: rec.target,
          summary: extractSignalSummary(rec.meta.tool, content, rec.target, rec.exitCode),
          content,
        });
        refId = entry.refId;
        replacement = stubFor(refId);
      } else {
        continue;
      }

      if (replacement.length >= content.length) continue;
      if (!dryRun) rec.meta.setContent(replacement);
      const afterTokens = estimateTokens(replacement);
      const saved = Math.max(0, beforeTokens - afterTokens);
      tokensSaved += saved;
      prunedParts++;
      frontierPrunedParts++;
      frontierHandledParts.add(`${rec.mIdx}:${rec.pIdx}`);
      details.push({
        rule: keepLines || !refId ? 'frontier-noise-clean' : 'frontier-log-trim',
        mIdx: rec.mIdx,
        pIdx: rec.pIdx,
        tool: rec.meta.tool,
        target: rec.target || '',
        refId,
        tokensBefore: beforeTokens,
        tokensAfter: afterTokens,
        tokensSaved: saved,
        beforePreview: content.slice(0, 260),
        afterPreview: replacement.slice(0, 320),
      });
    }

    for (const rec of scan.occurrences) {
      if (rec.mIdx < activeBoundary || (adaptive && rec.mIdx < frontierStartIdx)) continue;
      if (frontierHandledParts.has(`${rec.mIdx}:${rec.pIdx}`)) continue;
      if (isReadLikeTool(rec.lowerTool)) continue;
      const role = getRole(messages[rec.mIdx]);
      if (role === 'user') continue;
      if (isProtectedRecord(rec, config, protectedToolsSet)) continue;

      const content = rec.meta.getContent();
      if (!content || isAlreadyDistilled(content)) continue;
      if (content.length <= maxHotToolOutputChars) continue;

      const beforeTokens = estimateTokens(content);
      const probeStub = buildHotTrimStub({
        refId: 'v000',
        tool: rec.meta.tool,
        target: rec.target,
        content,
        isError: rec.meta.isError,
        exitCode: rec.exitCode,
      });
      if (!probeStub || probeStub.length >= content.length) continue;

      const entry = maybeVault({
        tool: rec.meta.tool,
        target: rec.target,
        summary: extractSignalSummary(rec.meta.tool, content, rec.target, rec.exitCode),
        content,
      });
      const replacement = buildHotTrimStub({
        refId: entry.refId,
        tool: rec.meta.tool,
        target: rec.target,
        content,
        isError: rec.meta.isError,
        exitCode: rec.exitCode,
      });

      if (replacement && replacement.length < content.length) {
        if (!dryRun) {
          rec.meta.setContent(replacement);
        }
        const afterTokens = estimateTokens(replacement);
        const saved = Math.max(0, beforeTokens - afterTokens);
        tokensSaved += saved;
        prunedParts++;
        if (rec.mIdx < frontierStartIdx) {
          if (!dryRun) prefixMutated = true;
        } else {
          frontierPrunedParts++;
        }
        details.push({
          rule: 'hot-soft-trim',
          mIdx: rec.mIdx,
          pIdx: rec.pIdx,
          tool: rec.meta.tool,
          target: rec.target || '',
          refId: entry.refId,
          tokensBefore: beforeTokens,
          tokensAfter: afterTokens,
          tokensSaved: saved,
          beforePreview: content.slice(0, 260),
          afterPreview: replacement.slice(0, 320),
        });
      }
    }
  }

  // Only complete messages preceding the earliest edit count as reusable.
  const firstEdit = details.reduce((n, d) => Math.min(n, d.mIdx), messages.length);
  const preservedPrefixTokens = firstEdit === messages.length ? estimatedTokensBefore : estimateConversationTokens(messages.slice(0, firstEdit));
  const estimatedTokensAfter = dryRun
    ? Math.max(0, estimatedTokensBefore - tokensSaved)
    : estimateConversationTokens(messages);

  if (!dryRun) {
    setRuntimeState(runtimeKey, { lastTransformedCount: messages.length, compactionsRecorded: ledger.stats.compactionsRecorded });
    const decisionChanged = adaptiveGate && costDecision && (
      ledger.stats.lastTransformedCount !== messages.length ||
      ledger.stats.lastAdaptiveDecision?.reason !== costDecision.reason
    );
    if (decisionChanged || epochAdvanced || prunedParts > 0 || ledger.stats.activePruneBoundary !== activeBoundary) {
      updateLedgerStats(sessionId, stats => ({
        ...(stats.compactionsRecorded === ledger.stats.compactionsRecorded && {
          activePruneBoundary: activeBoundary,
          ...(decisionChanged && { lastAdaptiveDecision: costDecision }),
          lastTransformedCount: messages.length,
          lastEstimatedTokens: estimatedTokensAfter,
          lastContextLimit: contextLimit,
          lastTriggerRatio: config.compaction?.triggerRatio,
        }),
        cacheEpochsAdvanced: stats.cacheEpochsAdvanced + Number(epochAdvanced),
        prunePasses: stats.prunePasses + Number(prunedParts > 0),
        totalTokensSaved: stats.totalTokensSaved + tokensSaved,
      }), dataDir);
    }
  }

  return {
    mutated: !dryRun && prunedParts > 0,
    prefixMutated,
    preservedPrefixTokens,
    costDecision,
    dryRun,
    prunedParts,
    frontierPrunedParts,
    tokensSaved,
    activeBoundary,
    epochAdvanced,
    estimatedTokensBefore,
    estimatedTokensAfter,
    details,
  };
}
