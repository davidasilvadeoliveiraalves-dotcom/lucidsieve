import { projectMemoryDir } from './config.mjs';
import { loadLedger, saveLedger } from './ledger.mjs';
import { adaptConfigForContextLimit, resolveContextLimit } from './tokens.mjs';
import { listVaultIndex } from './vault.mjs';

const inFlightCompactions = new Set();

function fitSectionItems(header, items, budget, keepNewest = true) {
  if (!items.length || budget <= header.length + 2) return '';
  const ordered = keepNewest ? [...items].reverse() : [...items];
  const selected = [];
  let used = header.length;
  for (const item of ordered) {
    const cost = 1 + item.length;
    if (used + cost > budget) break;
    selected.push(item);
    used += cost;
  }
  if (selected.length === 0) return '';
  if (keepNewest) selected.reverse();
  const omitted = items.length - selected.length;
  const lines = [header];
  if (omitted > 0) {
    const note = `... (${omitted} older omitted)`;
    if (used + 1 + note.length <= budget) {
      lines.push(note);
    }
  }
  lines.push(...selected);
  return lines.join('\n');
}

export function buildCompactionBlock(sessionId, config, dataDir, directory) {
  const ledger = loadLedger(sessionId, dataDir);
  const lastLimit = Number(ledger.stats?.lastContextLimit);
  const effectiveConfig =
    Number.isFinite(lastLimit) && lastLimit > 0
      ? adaptConfigForContextLimit(config, lastLimit)
      : config;
  const vaultEntries = listVaultIndex(sessionId, dataDir);
  const maxVault = effectiveConfig?.compaction?.maxVaultIndexEntries || 25;
  const maxChars = Math.max(400, Number(effectiveConfig?.compaction?.maxLedgerChars) || 4500);

  const headerLines = [
    '<lucidsieve-anchor-ledger>',
    '## Anti-Amnesia Working State (MUST SURVIVE COMPACTION VERBATIM)',
  ];
  if (ledger.objective) {
    headerLines.push(`- **Primary Objective**: ${ledger.objective}`);
  }
  const headerText = headerLines.join('\n');

  const rubricLines = [
    '### Anti-Lobotomy Compaction Rubric',
    'When compacting this session, you MUST preserve:',
    '1. Exact user goal, constraints, and all pinned invariants above without paraphrasing away requirements.',
    '2. Exact file paths, symbol names, line numbers, and what changed vs what remains.',
    '3. Exact unresolved errors, failing tests, and verified command results.',
    '4. The immediate next concrete action so work resumes seamlessly with zero re-exploration.',
    '5. The Vault Ref IDs (`#vNNN`) for any archived detail so you can call `lucidsieve_vault_recall` instead of guessing.',
    '</lucidsieve-anchor-ledger>',
  ];
  const rubricText = rubricLines.join('\n');

  const errorItems = (ledger.activeErrors || []).map((err) => {
    const ref = err.refId ? ` (vault #${err.refId})` : '';
    return `- \`${err.source}\`${ref}: ${err.message}`;
  });
  const errorsText = errorItems.length > 0
    ? `### Active Unresolved Errors\n${errorItems.join('\n')}`
    : '';

  const project = loadLedger('project', projectMemoryDir(dataDir, directory));
  const pinItems = [
    ...project.pins.map(p => ({ ...p, category: 'project/' + p.category })),
    ...(ledger.pins || []),
  ].map((pin) => `- [${pin.category}] **${pin.key}**: ${pin.value}`);
  const pinsText = pinItems.length > 0
    ? `### Pinned Decisions, Constraints & Invariants\n${pinItems.join('\n')}`
    : '';

  let mustKeepParts = [headerText, pinsText, errorsText].filter(Boolean);
  let mustKeepChars = mustKeepParts.join('\n').length + 1 + rubricText.length;

  // If Must-Keep sections alone exceed maxChars, gracefully cap pins/objective while preserving Rubric & closing tag
  if (mustKeepChars > maxChars) {
    const allowedForPinsAndErrors = Math.max(0, maxChars - headerText.length - rubricText.length - 4);
    const trimmedErrors = fitSectionItems('### Active Unresolved Errors', errorItems, allowedForPinsAndErrors, true);
    const leftForPins = Math.max(0, allowedForPinsAndErrors - (trimmedErrors ? trimmedErrors.length + 1 : 0));
    const trimmedPins = fitSectionItems('### Pinned Decisions, Constraints & Invariants', pinItems, leftForPins, true);
    mustKeepParts = [headerText, trimmedPins, trimmedErrors].filter(Boolean);
    let combined = [...mustKeepParts, rubricText].join('\n');
    if (combined.length > maxChars) {
      const availHeader = Math.max(120, maxChars - rubricText.length - 40);
      const clippedHeader = `${headerText.slice(0, availHeader)}...`;
      combined = `${clippedHeader}\n${rubricText}`;
    }
    return combined;
  }

  let remaining = maxChars - mustKeepChars;

  // Elastic sections in priority order: Verified Commands > Modified Files > Vault Index
  const cmdItems = (ledger.verifiedCommands || []).slice(-6).map((item) => {
    const badge = item.ok ? 'PASS' : 'FAIL';
    return `- [${badge}] \`${item.command}\` → ${item.summary || 'done'}`;
  });
  const cmdText = fitSectionItems('### Recent Verified Commands', cmdItems, remaining, true);
  if (cmdText) remaining = Math.max(0, remaining - cmdText.length - 1);

  const touchedItems = Object.entries(ledger.filesTouched || {})
    .slice(-20)
    .map(([filePath, info]) => `- \`${filePath}\` (${info.action} ×${info.count})`);
  const touchedText = fitSectionItems('### Modified Files (Exact Paths)', touchedItems, remaining, true);
  if (touchedText) remaining = Math.max(0, remaining - touchedText.length - 1);

  const vaultItems = vaultEntries.slice(-maxVault).map((entry) => {
    const target = entry.target ? ` ${entry.target}` : '';
    return `- \`#${entry.refId}\` [${entry.tool}${target} | ${entry.lines}L] ${entry.summary}`;
  });
  const vaultText = fitSectionItems(
    '### Lossless Vault Index (Recall Exact Details Anytime via `lucidsieve_vault_recall`)',
    vaultItems,
    remaining,
    true,
  );

  return [headerText, pinsText, touchedText, cmdText, errorsText, vaultText, rubricText]
    .filter(Boolean)
    .join('\n');
}

export function extractModelIdFromMessages(messages) {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const info = messages[i]?.info || messages[i];
    if (typeof info?.modelID === 'string' && info.modelID) return info.modelID;
    if (typeof info?.model === 'string' && info.model) return info.model;
    if (typeof info?.model?.modelID === 'string' && info.model.modelID) return info.model.modelID;
  }
  return null;
}

function extractInlineHostLimit(info) {
  if (!info || typeof info !== 'object') return null;
  const raw = info?.model?.limit?.context ?? info?.limit?.context ?? info?.contextLimit;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 1024 ? Math.round(num) : null;
}

export function extractProviderAndModel(messages) {
  if (!Array.isArray(messages)) return { providerID: null, modelID: null, hostLimit: null };
  let fallbackHostLimit = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const info = messages[i]?.info || messages[i];
    const hostLimit = extractInlineHostLimit(info);
    if (hostLimit && !fallbackHostLimit) fallbackHostLimit = hostLimit;
    const providerID = info?.providerID || info?.model?.providerID || null;
    const modelID = info?.modelID || info?.model?.modelID || (typeof info?.model === 'string' ? info.model : null);
    if (providerID && modelID) {
      return { providerID, modelID, hostLimit: hostLimit || fallbackHostLimit };
    }
  }
  return { providerID: null, modelID: extractModelIdFromMessages(messages), hostLimit: fallbackHostLimit };
}

export function evaluateCompactionNeed(sessionId, ctx, config, dataDir) {
  const {
    estimatedTokens = 0,
    modelId = null,
    providerID = null,
    hostLimit = null,
    turnCount = 0,
    isChild = false,
    dryRun = false,
  } = ctx || {};
  const contextLimit = resolveContextLimit(modelId, config.defaultContextLimit, { providerID, hostLimit });
  const effectiveConfig = adaptConfigForContextLimit(config, contextLimit);
  const ratio = contextLimit > 0 ? estimatedTokens / contextLimit : 0;
  const triggerRatio = effectiveConfig?.compaction?.triggerRatio ?? 0.68;
  const warnRatio = effectiveConfig?.compaction?.warnRatio ?? 0.55;
  const cooldownMs = effectiveConfig?.compaction?.cooldownMs ?? 120000;
  const minTurnsBetween = effectiveConfig?.compaction?.minTurnsBetween ?? 6;

  const ledger = loadLedger(sessionId, dataDir);
  if (!dryRun) {
    ledger.stats.lastEstimatedTokens = estimatedTokens;
    ledger.stats.lastContextLimit = contextLimit;
    saveLedger(sessionId, ledger, dataDir);
  }

  if (isChild) {
    return { shouldCompact: false, shouldWarn: false, ratio, estimatedTokens, contextLimit, reason: 'child-session' };
  }
  if (!config?.compaction?.autoTrigger) {
    return { shouldCompact: false, shouldWarn: ratio >= warnRatio, ratio, estimatedTokens, contextLimit, reason: 'auto-disabled' };
  }
  if (inFlightCompactions.has(sessionId)) {
    return { shouldCompact: false, shouldWarn: false, ratio, estimatedTokens, contextLimit, reason: 'in-flight' };
  }

  const now = Date.now();
  const lastAt = Number(ledger.stats.lastCompactionAt) || 0;
  const lastTurn = Number(ledger.stats.lastCompactionTurn) || 0;

  if (lastAt > 0 && now - lastAt < cooldownMs) {
    return { shouldCompact: false, shouldWarn: false, ratio, estimatedTokens, contextLimit, reason: 'cooldown' };
  }
  if (lastTurn > 0 && turnCount > 0 && turnCount - lastTurn < minTurnsBetween) {
    return { shouldCompact: false, shouldWarn: false, ratio, estimatedTokens, contextLimit, reason: 'min-turns' };
  }

  if (ratio >= triggerRatio) {
    return { shouldCompact: true, shouldWarn: true, ratio, estimatedTokens, contextLimit, reason: 'threshold-exceeded' };
  }

  return {
    shouldCompact: false,
    shouldWarn: ratio >= warnRatio,
    ratio,
    estimatedTokens,
    contextLimit,
    reason: 'healthy',
  };
}

export function markCompactionStarted(sessionId) {
  inFlightCompactions.add(sessionId);
}

export function markCompactionFinished(sessionId, turnCount = 0, dataDir) {
  inFlightCompactions.delete(sessionId);
  const ledger = loadLedger(sessionId, dataDir);
  ledger.stats.compactionsRecorded = (ledger.stats.compactionsRecorded || 0) + 1;
  ledger.stats.lastCompactionAt = Date.now();
  ledger.stats.lastCompactionTurn = turnCount;
  // Reset prune boundary and frontier watermark cleanly after compaction shrinks the history
  ledger.stats.activePruneBoundary = 0;
  ledger.stats.lastTransformedCount = 0;
  saveLedger(sessionId, ledger, dataDir);
  return ledger;
}

export function clearCompactionLock(sessionId) {
  inFlightCompactions.delete(sessionId);
}
