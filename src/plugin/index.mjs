/**
 * LucidSieve Plugin for OpenCode & Gambiarra Infinite
 *
 * Dual-compatible with OpenCode V1 (1.x) and V2 (2.x) with zero external dependencies.
 * - V1: named export `LucidSievePlugin` (and `default.server`)
 * - V2: default export `{ id, setup }`
 *
 * Capabilities:
 * 1. Cache-stable epoch pruning (`experimental.chat.messages.transform` / V2 session hooks)
 * 2. Lossless disk vault archiving before pruning (reversible via LucidSieve MCP)
 * 3. Anti-Amnesia State Ledger injection during compaction (`experimental.session.compacting`)
 * 4. Proactive pre-rot compaction orchestration with anti-loop cooldown & lock guards
 * 5. Automatic `lucidsieve` skill registration
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  createConfigLoader,
  getDataDir,
  resolveEffectiveConfig,
  sanitizeSessionId,
  projectSessionId,
  touchActiveSession,
} from '../core/config.mjs';
import {
  buildCompactionBlock,
  clearCompactionLock,
  evaluateCompactionNeed,
  extractModelIdFromMessages,
  extractProviderAndModel,
  markCompactionFinished,
  markCompactionStarted,
} from '../core/compaction.mjs';
import {
  captureObjectiveFromMessages,
  extractTargetPathFromArgs,
  recordToolObservation,
} from '../core/ledger.mjs';
import { extractExitCode, extractSignalSummary, isAlreadyDistilled } from '../core/noise-trimmer.mjs';
import { pruneMessagesInPlace } from '../core/pruner.mjs';
import { appendTraceEvent } from '../core/trace.mjs';
import { pruneExpiredVaultSessions, storeInVault } from '../core/vault.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = path.resolve(__dirname, '../../skills');

const CHILD_SESSION_CACHE_MAX = 512;
const childSessionCache = new Map();

function cacheChildSession(sessionId, isChild) {
  if (childSessionCache.size >= CHILD_SESSION_CACHE_MAX) {
    let drop = Math.ceil(CHILD_SESSION_CACHE_MAX / 4);
    for (const k of childSessionCache.keys()) {
      if (drop-- <= 0) break;
      childSessionCache.delete(k);
    }
  }
  childSessionCache.set(sessionId, isChild);
}

async function isChildSession(fetchSession, sessionId) {
  if (!sessionId || typeof fetchSession !== 'function') return false;
  if (childSessionCache.has(sessionId)) return childSessionCache.get(sessionId);

  let isChild = false;
  try {
    const res = await fetchSession(sessionId);
    if (!res || typeof res !== 'object' || Array.isArray(res)) return false;
    if (res.error != null || res.response?.ok === false) return false;
    const session = 'data' in res ? res.data : res;
    if (!session || typeof session !== 'object' || session.id !== sessionId) return false;
    isChild = typeof session.parentID === 'string' && session.parentID.length > 0;
  } catch {
    return false;
  }
  cacheChildSession(sessionId, isChild);
  return isChild;
}

function extractFrontmatter(raw) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { frontmatter: {}, content: raw };
  const fm = {};
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx > 0 && !/^\s/.test(line)) {
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim().replace(/^(["'])([\s\S]*)\1$/, '$2');
      fm[k] = v;
    }
  }
  return { frontmatter: fm, content: match[2] };
}

function createHostModelLimitResolver() {
  const TTL_MS = 5 * 60 * 1000;
  const limitsByKey = new Map();
  let lastFetchedAt = 0;

  const extractLimit = (modelObj) => {
    if (!modelObj || typeof modelObj !== 'object') return null;
    const raw =
      modelObj?.limit?.context ??
      modelObj?.contextWindow ??
      modelObj?.contextLength ??
      modelObj?.context_length ??
      modelObj?.max_context_tokens;
    const num = Number(raw);
    return Number.isFinite(num) && num >= 1024 ? Math.round(num) : null;
  };

  const recordModel = (providerId, modelId, modelObj) => {
    const limit = extractLimit(modelObj);
    if (!limit) return;
    const mid = String(modelId || modelObj?.id || modelObj?.modelID || '').trim().toLowerCase();
    if (!mid) return;
    const pid = String(providerId || '').trim().toLowerCase();
    if (pid) {
      limitsByKey.set(`${pid}::${mid}`, limit);
    }
    if (!limitsByKey.has(mid)) {
      limitsByKey.set(mid, limit);
    }
  };

  const ingest = (payload) => {
    if (!payload || typeof payload !== 'object') return;
    if (Array.isArray(payload)) {
      for (const prov of payload) {
        if (!prov || typeof prov !== 'object') continue;
        const pid = prov.id || prov.providerID || '';
        const models = prov.models;
        if (Array.isArray(models)) {
          for (const m of models) recordModel(pid, m?.id, m);
        } else if (models && typeof models === 'object') {
          for (const [mid, m] of Object.entries(models)) recordModel(pid, mid, m);
        }
      }
      return;
    }

    for (const [pid, prov] of Object.entries(payload)) {
      if (!prov || typeof prov !== 'object') continue;
      const models = prov.models;
      if (Array.isArray(models)) {
        for (const m of models) recordModel(pid, m?.id, m);
      } else if (models && typeof models === 'object') {
        for (const [mid, m] of Object.entries(models)) recordModel(pid, mid, m);
      }
    }
  };

  const refreshFromClient = async (client) => {
    const now = Date.now();
    if (!client || now - lastFetchedAt < TTL_MS) return;
    lastFetchedAt = now;
    try {
      if (typeof client?.config?.providers === 'function') {
        const res = await client.config.providers();
        ingest(res?.data?.providers ?? res?.providers ?? res?.data ?? res);
      }
    } catch {
      // Non-fatal
    }
    if (limitsByKey.size === 0) {
      try {
        if (typeof client?.provider?.list === 'function') {
          const res = await client.provider.list();
          ingest(res?.data?.all ?? res?.all ?? res?.data?.providers ?? res?.providers ?? res?.data ?? res);
        }
      } catch {
        // Non-fatal
      }
    }
  };

  const lookup = (providerID, modelID) => {
    const mid = String(modelID || '').trim().toLowerCase();
    if (!mid) return null;
    const pid = String(providerID || '').trim().toLowerCase();
    if (pid && limitsByKey.has(`${pid}::${mid}`)) {
      return limitsByKey.get(`${pid}::${mid}`);
    }
    if (limitsByKey.has(mid)) {
      return limitsByKey.get(mid);
    }
    return null;
  };

  return { ingest, refreshFromClient, lookup };
}

function toolOutputText(result) {
  if (typeof result === 'string') return result;
  return [result?.output, result?.result, result?.error, result?.error?.message]
    .find(value => typeof value === 'string' && value.length) || '';
}

function resolveSessionIdFromMessages(input, messages, directory) {
  if (input?.sessionID) return sanitizeSessionId(input.sessionID);
  if (Array.isArray(messages)) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const sid = messages[i]?.info?.sessionID || messages[i]?.sessionID;
      if (sid) return sanitizeSessionId(sid);
    }
  }
  return projectSessionId(directory);
}

/**
 * OpenCode V1 Plugin Entrypoint
 */
export const LucidSievePlugin = async ({ client, directory, configOverride } = {}) => {
  const getConfig = configOverride
    ? () => resolveEffectiveConfig(configOverride)
    : createConfigLoader();
  const initialConfig = getConfig();
  const dataDir = getDataDir();
  const hostLimits = createHostModelLimitResolver();

  // Best-effort startup GC of expired session vaults
  try {
    pruneExpiredVaultSessions(initialConfig.vaultRetentionDays, dataDir);
  } catch {
    // Non-fatal
  }

  return {
    // Auto-register bundled `lucidsieve` skill and ingest host model context limits in V1
    config: async (hostConfig) => {
      try {
        if (hostConfig && typeof hostConfig === 'object' && hostConfig.provider) {
          hostLimits.ingest(hostConfig.provider);
        }
        if (!hostConfig || Array.isArray(hostConfig.skills)) return;
        hostConfig.skills = hostConfig.skills || {};
        hostConfig.skills.paths = hostConfig.skills.paths || [];
        if (!hostConfig.skills.paths.includes(SKILLS_DIR)) {
          hostConfig.skills.paths.push(SKILLS_DIR);
        }
      } catch (err) {
        console.error('[lucidsieve] config hook error:', err);
      }
    },

    // Capture file edits, commands, errors, and proactively vault giant tool outputs
    'tool.execute.after': async (input, output) => {
      try {
        const config = getConfig();
        const isDryRun = Boolean(config.testMode?.enabled && config.testMode?.dryRun);
        const isTracing = Boolean(config.testMode?.enabled && (config.testMode?.trace || config.testMode?.dryRun));
        const toolName = String(input?.tool || output?.tool || '');
        if (!toolName) return;
        const sessionId = sanitizeSessionId(input?.sessionID || output?.sessionID || projectSessionId(directory));
        touchActiveSession(sessionId, { directory }, dataDir);

        const args = input?.args || output?.args || {};
        const rawOut = toolOutputText(output);
        const exitCode = extractExitCode(output);
        const isError = Boolean(output?.error || output?.isError || output?.is_error);
        const target = extractTargetPathFromArgs(args);

        let refId = null;
        if (
          rawOut &&
          rawOut.length >= (config.maxImmediateVaultChars || 6000) &&
          !isAlreadyDistilled(rawOut)
        ) {
          if (isDryRun) {
            refId = 'dry-immediate';
          } else {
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
        }

        if (!isDryRun) {
          recordToolObservation(
            sessionId,
            { tool: toolName, args, output: rawOut, isError, exitCode, refId, cwd: directory },
            dataDir,
          );
        }

        if (isTracing) {
          appendTraceEvent(
            sessionId,
            {
              hook: 'tool.execute.after',
              dryRun: isDryRun,
              tool: toolName,
              target,
              outputChars: rawOut.length,
              isError,
              immediateVaultRef: refId,
            },
            dataDir,
          );
        }
      } catch (err) {
        console.error('[lucidsieve] tool.execute.after error:', err);
      }
    },

    // Cache-stable epoch pruning + proactive pre-rot compaction orchestration
    'experimental.chat.messages.transform': async (input, output) => {
      const startedAt = Date.now();
      try {
        if (!output || !Array.isArray(output.messages) || output.messages.length === 0) return;
        const config = getConfig();
        const isDryRun = Boolean(config.testMode?.enabled && config.testMode?.dryRun);
        const isTracing = Boolean(config.testMode?.enabled && (config.testMode?.trace || config.testMode?.dryRun));
        const sessionId = resolveSessionIdFromMessages(input, output.messages, directory);
        touchActiveSession(sessionId, { directory }, dataDir);

        if (!isDryRun) {
          captureObjectiveFromMessages(sessionId, output.messages, dataDir);
        }
        await hostLimits.refreshFromClient(client);
        const modelMeta = extractProviderAndModel(output.messages);
        const hostLimit = modelMeta.hostLimit ?? hostLimits.lookup(modelMeta.providerID, modelMeta.modelID);
        const pruneResult = pruneMessagesInPlace(sessionId, output.messages, config, dataDir, {
          dryRun: isDryRun,
          providerID: modelMeta.providerID,
          hostLimit,
        });

        const isChild = client?.session?.get
          ? await isChildSession((id) => client.session.get({ path: { id } }), sessionId)
          : false;

        const modelId = modelMeta.modelID || extractModelIdFromMessages(output.messages);
        const decision = evaluateCompactionNeed(
          sessionId,
          {
            estimatedTokens: pruneResult.estimatedTokensAfter,
            modelId,
            providerID: modelMeta.providerID,
            hostLimit,
            turnCount: output.messages.length,
            isChild,
            dryRun: isDryRun,
          },
          config,
          dataDir,
        );

        let triggeredSummarize = false;
        if (!isDryRun && decision.shouldCompact && typeof client?.session?.summarize === 'function') {
          triggeredSummarize = true;
          markCompactionStarted(sessionId);
          const { providerID, modelID } = extractProviderAndModel(output.messages);
          const body = providerID && modelID ? { providerID, modelID } : {};
          Promise.resolve()
            .then(() => client.session.summarize({ path: { id: sessionId }, body }))
            .then(() => {
              markCompactionFinished(sessionId, output.messages.length, dataDir);
            })
            .catch((err) => {
              clearCompactionLock(sessionId);
              console.error('[lucidsieve] proactive summarize failed (non-fatal):', err);
            });
        }

        if (isTracing) {
          appendTraceEvent(
            sessionId,
            {
              hook: 'experimental.chat.messages.transform',
              dryRun: isDryRun,
              durationMs: Date.now() - startedAt,
              turns: output.messages.length,
              activeBoundary: pruneResult.activeBoundary,
              epochAdvanced: pruneResult.epochAdvanced,
              prefixMutated: pruneResult.prefixMutated,
              preservedPrefixTokens: pruneResult.preservedPrefixTokens,
              costDecision: pruneResult.costDecision,
              frontierPrunedParts: pruneResult.frontierPrunedParts,
              prunedParts: pruneResult.prunedParts,
              tokensBefore: pruneResult.estimatedTokensBefore,
              tokensAfter: pruneResult.estimatedTokensAfter,
              tokensSaved: pruneResult.tokensSaved,
              rules: pruneResult.details.map((d) => ({
                rule: d.rule,
                tool: d.tool,
                target: d.target,
                refId: d.refId,
                saved: d.tokensSaved,
              })),
              compaction: {
                shouldCompact: decision.shouldCompact,
                wouldTriggerSummarize: decision.shouldCompact,
                triggeredSummarize,
                ratio: Number(decision.ratio.toFixed(4)),
                reason: decision.reason,
              },
            },
            dataDir,
          );
        }
      } catch (err) {
        console.error('[lucidsieve] messages.transform error:', err);
      }
    },

    // Inject Anti-Amnesia State Ledger + Vault Index into every compaction cycle
    'experimental.session.compacting': async (input, output) => {
      try {
        if (!output || typeof output !== 'object') return;
        const config = getConfig();
        const isDryRun = Boolean(config.testMode?.enabled && config.testMode?.dryRun);
        const isTracing = Boolean(config.testMode?.enabled && (config.testMode?.trace || config.testMode?.dryRun));
        const sessionId = sanitizeSessionId(input?.sessionID || projectSessionId(directory));
        const block = buildCompactionBlock(sessionId, config, dataDir, directory);

        if (!isDryRun) {
          if (Array.isArray(output.context)) {
            if (!output.context.some((c) => typeof c === 'string' && c.includes('<lucidsieve-anchor-ledger>'))) {
              output.context.push(block);
            }
          } else if (Array.isArray(output.system)) {
            if (!output.system.some((c) => typeof c === 'string' && c.includes('<lucidsieve-anchor-ledger>'))) {
              output.system.push(block);
            }
          } else {
            output.context = [block];
          }
        }

        if (isTracing) {
          appendTraceEvent(
            sessionId,
            {
              hook: 'experimental.session.compacting',
              dryRun: isDryRun,
              blockChars: block.length,
            },
            dataDir,
          );
        }
      } catch (err) {
        console.error('[lucidsieve] session.compacting error:', err);
      }
    },

    // Track completed compactions to reset prune epochs & cooldowns
    event: async ({ event } = {}) => {
      try {
        const type = event?.type;
        const sessionId = event?.properties?.sessionID || event?.sessionID;
        if (type === 'session.compacted' && sessionId) {
          markCompactionFinished(sanitizeSessionId(sessionId), 0, dataDir);
        }
      } catch (err) {
        console.error('[lucidsieve] event hook error:', err);
      }
    },
  };
};

/**
 * OpenCode V2 PluginSupervisor Setup
 */
async function setup(ctx) {
  if (!ctx || !ctx.skill || typeof ctx.skill.transform !== 'function' || !ctx.session || typeof ctx.session.hook !== 'function') {
    return;
  }

  const getConfig = ctx.configOverride
    ? () => resolveEffectiveConfig(ctx.configOverride)
    : createConfigLoader();
  const initialConfig = getConfig();
  const dataDir = getDataDir();
  const hostLimits = createHostModelLimitResolver();

  try {
    pruneExpiredVaultSessions(initialConfig.vaultRetentionDays, dataDir);
  } catch {
    // Non-fatal
  }

  // 1. Register bundled skill via V2 skill.transform API
  try {
    const skillPath = path.join(SKILLS_DIR, 'lucidsieve', 'SKILL.md');
    if (fs.existsSync(skillPath)) {
      const { frontmatter, content } = extractFrontmatter(fs.readFileSync(skillPath, 'utf8'));
      await ctx.skill.transform((draft) => {
        try {
          draft.add({
            id: 'lucidsieve',
            name: frontmatter.name || 'lucidsieve',
            ...(frontmatter.description ? { description: frontmatter.description } : {}),
            path: skillPath,
            content,
          });
        } catch (err) {
          console.error('[lucidsieve] V2 skill registration skipped:', err);
        }
      });
    }
  } catch (err) {
    console.error('[lucidsieve] V2 skill.transform failed:', err);
  }

  // 2. Attach consistent epoch pruning + compaction ledger across context, compaction, and generate
  const handleV2Messages = async (event, hookName) => {
    const startedAt = Date.now();
    try {
      if (!event || !Array.isArray(event.messages) || event.messages.length === 0) return;
      const config = getConfig();
      const isDryRun = Boolean(config.testMode?.enabled && config.testMode?.dryRun);
      const isTracing = Boolean(config.testMode?.enabled && (config.testMode?.trace || config.testMode?.dryRun));
      const sessionId = sanitizeSessionId(event.sessionID || projectSessionId(ctx.directory));
      touchActiveSession(sessionId, { directory: ctx.directory }, dataDir);
      if (!isDryRun) {
        captureObjectiveFromMessages(sessionId, event.messages, dataDir);
      }
      await hostLimits.refreshFromClient(ctx?.client);
      const modelMeta = extractProviderAndModel(event.messages);
      const hostLimit = modelMeta.hostLimit ?? hostLimits.lookup(modelMeta.providerID, modelMeta.modelID);
      const pruneResult = pruneMessagesInPlace(sessionId, event.messages, config, dataDir, {
        dryRun: isDryRun,
        providerID: modelMeta.providerID,
        hostLimit,
      });

      const decision = evaluateCompactionNeed(sessionId, {
        estimatedTokens: pruneResult.estimatedTokensAfter,
        modelId: modelMeta.modelID,
        providerID: modelMeta.providerID,
        hostLimit,
        turnCount: event.messages.length,
        dryRun: isDryRun,
      }, config, dataDir);

      if (!isDryRun && hookName === 'compaction') {
        const block = buildCompactionBlock(sessionId, config, dataDir, ctx.directory);
        const alreadyPresent = event.messages.some(
          (m) =>
            Array.isArray(m.content) &&
            m.content.some((p) => p?.type === 'text' && typeof p.text === 'string' && p.text.includes('<lucidsieve-anchor-ledger>')),
        );
        if (!alreadyPresent) {
          event.messages.push({
            role: 'user',
            content: [{ type: 'text', text: block }],
          });
        }
        if (event.compacted === true) {
          markCompactionFinished(sessionId, event.messages.length, dataDir);
        }
      }

      if (isTracing) {
        appendTraceEvent(
          sessionId,
          {
            hook: `v2.session.${hookName}`,
            tokensBefore: pruneResult.estimatedTokensBefore,
            tokensAfter: pruneResult.estimatedTokensAfter,
            compaction: decision,
            dryRun: isDryRun,
            durationMs: Date.now() - startedAt,
            turns: event.messages.length,
            activeBoundary: pruneResult.activeBoundary,
            epochAdvanced: pruneResult.epochAdvanced,
            prefixMutated: pruneResult.prefixMutated,
            preservedPrefixTokens: pruneResult.preservedPrefixTokens,
            costDecision: pruneResult.costDecision,
            frontierPrunedParts: pruneResult.frontierPrunedParts,
            prunedParts: pruneResult.prunedParts,
            tokensSaved: pruneResult.tokensSaved,
          },
          dataDir,
        );
      }
    } catch (err) {
      console.error(`[lucidsieve] V2 session hook (${hookName}) error:`, err);
    }
  };

  for (const hookName of ['context', 'compaction', 'generate']) {
    try {
      await ctx.session.hook(hookName, (event) => handleV2Messages(event, hookName));
    } catch (err) {
      console.error(`[lucidsieve] failed to register V2 hook (${hookName}):`, err);
    }
  }

  // 3. Defensively observe tool completions in V2 when host exposes ctx.tool.hook
  if (ctx.tool && typeof ctx.tool.hook === 'function') {
    try {
      await ctx.tool.hook('after', async (event) => {
        try {
          const config = getConfig();
          const isDryRun = Boolean(config.testMode?.enabled && config.testMode?.dryRun);
          const toolName = String(event?.tool || event?.toolName || '');
          if (!toolName || isDryRun) return;
          const sessionId = sanitizeSessionId(event?.sessionID || projectSessionId(ctx.directory));
          const args = event?.args || event?.input || {};
          const rawOut = toolOutputText(event);
          const isError = Boolean(event?.error || event?.isError || event?.is_error);
          const exitCode = extractExitCode(event);
          recordToolObservation(sessionId, { tool: toolName, args, output: rawOut, isError, exitCode, cwd: ctx.directory }, dataDir);
        } catch (err) {
          console.error('[lucidsieve] V2 tool.hook(after) error:', err);
        }
      });
    } catch {
      // Optional V2 hook; ignore if unsupported by host.
    }
  }
}

export default {
  id: 'lucidsieve',
  server: LucidSievePlugin,
  setup,
};
