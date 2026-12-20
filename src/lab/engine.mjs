import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  DEFAULT_CONFIG_PATH,
  getDataDir,
  loadConfig,
  resolveEffectiveConfig,
  resolveSessionId,
} from '../core/config.mjs';
import {
  buildCompactionBlock,
  clearCompactionLock,
  evaluateCompactionNeed,
  markCompactionFinished,
  markCompactionStarted,
} from '../core/compaction.mjs';
import { loadLedger } from '../core/ledger.mjs';
import { pruneMessagesInPlace } from '../core/pruner.mjs';
import { estimateConversationTokens, estimateMessageTokens } from '../core/tokens.mjs';
import { readTraceEvents } from '../core/trace.mjs';
import { listVaultIndex } from '../core/vault.mjs';
import { handleToolCall } from '../mcp/server.mjs';
import pluginDefault, { LucidSievePlugin } from '../plugin/index.mjs';
import { estimateTimelineCost } from './cost-model.mjs';
import {
  buildCustomStressTranscript,
  buildFullLifecycleTranscript,
  buildWriteAndHotTrimTranscript,
  LAB_SCENARIOS,
  makeLargeCodeFile,
  makeV1ToolMsg,
  makeV1UserMsg,
} from './scenarios.mjs';

const activeSandboxes = new Map();
const MAX_KEPT_SANDBOXES = 12;

function createSandbox(keepSandbox = false) {
  const runId = `lab-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `lucidsieve-${runId}-`));
  if (keepSandbox) {
    if (activeSandboxes.size >= MAX_KEPT_SANDBOXES) {
      const oldestKey = activeSandboxes.keys().next().value;
      const oldest = activeSandboxes.get(oldestKey);
      if (oldest) {
        try { fs.rmSync(oldest.dir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      activeSandboxes.delete(oldestKey);
    }
    activeSandboxes.set(runId, { dir, sessionId: null, createdAt: Date.now() });
  }
  return { runId, dir };
}

export function cleanupSandboxes() {
  for (const [, entry] of activeSandboxes) {
    try { fs.rmSync(entry.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  activeSandboxes.clear();
}

function check(label, passed, detail = '') {
  return { label, passed: Boolean(passed), detail };
}

function withEnvDataDir(dir, fn) {
  const prev = process.env.LUCIDSIEVE_DATA_DIR;
  process.env.LUCIDSIEVE_DATA_DIR = dir;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (prev === undefined) delete process.env.LUCIDSIEVE_DATA_DIR;
      else process.env.LUCIDSIEVE_DATA_DIR = prev;
    });
}

async function execFullLifecycle(sandboxDir, options = {}) {
  const sessionId = 'lab-full-lifecycle';
  const cfg = resolveEffectiveConfig({
    hotTurns: Number(options.hotTurns) || 4,
    cacheEpochStep: Number(options.cacheEpochStep) || 3,
    minEpochSavingsTokens: Number(options.minEpochSavingsTokens) || 1000,
    maxOldToolOutputChars: Number(options.maxOldToolOutputChars) || 1400,
    maxImmediateVaultChars: 6000,
    // Keep the failed trace intact until its successful retry exercises Rule 3.
    frontierNoiseClean: false,
    testMode: { enabled: true, dryRun: false, trace: true, preset: options.accelerated ? 'accelerated' : 'none' },
  });

  const model = options.model || 'claude-sonnet-4';
  const fullTranscript = buildFullLifecycleTranscript(sessionId, model);
  const messages = [];
  const timeline = [];
  const prunedDetails = [];
  let summarizeCalls = 0;

  return withEnvDataDir(sandboxDir, async () => {
    const hooks = await LucidSievePlugin({
      directory: sandboxDir,
      configOverride: cfg,
      client: {
        session: {
          get: async ({ path: p }) => ({ data: { id: p.id } }),
          summarize: async () => {
            summarizeCalls++;
            return { ok: true };
          },
        },
      },
    });

    // Pin an architectural invariant via real MCP server handler
    const pinRes = handleToolCall(
      'lucidsieve_anchor_pin',
      {
        action: 'pin',
        category: 'invariant',
        key: 'auth-backwards-compat',
        value: 'Never break legacy Bearer tokens while guarding null sessionToken.',
        session_id: sessionId,
      },
      sandboxDir,
    );

    // Feed transcript turn by turn through real V1 plugin hooks
    let cumulativeRawTokens = 0;
    for (let i = 0; i < fullTranscript.length; i++) {
      const msg = structuredClone(fullTranscript[i]);
      cumulativeRawTokens += estimateMessageTokens(fullTranscript[i]);
      messages.push(msg);

      // Fire tool.execute.after for tool turns
      const toolPart = msg.parts?.find((p) => p.type === 'tool');
      if (toolPart) {
        const isErr = toolPart.state?.status === 'error';
        await hooks['tool.execute.after'](
          { sessionID: sessionId, tool: toolPart.tool, args: toolPart.state?.input || {} },
          isErr ? { error: toolPart.state.error, isError: true } : { output: toolPart.state.output },
        );
      }

      const tokensBefore = estimateConversationTokens(messages);
      const t0 = performance.now();
      await hooks['experimental.chat.messages.transform']({ sessionID: sessionId }, { messages });
      const durationMs = Number((performance.now() - t0).toFixed(2));
      const tokensAfter = estimateConversationTokens(messages);

      const traces = readTraceEvents(sessionId, { limit: 1 }, sandboxDir);
      const lastTrace = traces[traces.length - 1] || {};
      if (Array.isArray(lastTrace.rules)) {
        for (const r of lastTrace.rules) {
          prunedDetails.push({ turn: i + 1, ...r });
        }
      }

      const rules = Array.isArray(lastTrace.rules) ? lastTrace.rules : [];
      const frontierOnly =
        rules.length > 0 &&
        rules.every((r) => r.rule === 'frontier-noise-clean' || r.rule === 'frontier-log-trim');
      const prefixMutated =
        typeof lastTrace.prefixMutated === 'boolean'
          ? lastTrace.prefixMutated
          : Boolean(lastTrace.epochAdvanced) || (!frontierOnly && (lastTrace.prunedParts || 0) > 0);

      timeline.push({
        turn: i + 1,
        role: msg.info.role,
        tool: toolPart?.tool || (msg.parts.some((p) => p.url) ? 'image' : 'text'),
        cumulativeRawTokens,
        tokensBefore,
        tokensAfter,
        tokensSaved: Math.max(0, tokensBefore - tokensAfter),
        cumulativeSaved: Math.max(0, cumulativeRawTokens - tokensAfter),
        activeBoundary: lastTrace.activeBoundary ?? 0,
        epochAdvanced: Boolean(lastTrace.epochAdvanced),
        prefixMutated,
        preservedPrefixTokens: lastTrace.preservedPrefixTokens,
        costDecision: lastTrace.costDecision,
        prunedParts: lastTrace.prunedParts ?? 0,
        durationMs,
      });
    }

    // Trigger compaction hook and verify Anti-Amnesia block
    const compactOut = { context: [] };
    await hooks['experimental.session.compacting']({ sessionID: sessionId }, compactOut);
    const compactionBlock = compactOut.context[0] || '';

    // Verify MCP vault search & recall recover exact archived data
    const searchRes = handleToolCall(
      'lucidsieve_vault_search',
      { query: 'AUTH_V1_CANARY', session_id: sessionId },
      sandboxDir,
    );
    const vaultIndex = listVaultIndex(sessionId, sandboxDir);
    const firstAuthRef = vaultIndex.find((e) => e.target?.includes('session.ts'))?.refId || vaultIndex[0]?.refId;
    const recallRes = firstAuthRef
      ? handleToolCall(
          'lucidsieve_vault_recall',
          { ref_id: firstAuthRef, query: 'AUTH_V1_CANARY', session_id: sessionId },
          sandboxDir,
        )
      : { content: [{ text: 'No vault ref available' }], isError: true };

    const pulseRes = handleToolCall('lucidsieve_context_pulse', { session_id: sessionId }, sandboxDir);
    const ledger = loadLedger(sessionId, sandboxDir);
    const traces = readTraceEvents(sessionId, { limit: 100 }, sandboxDir);

    // Inspect protected items remained intact
    const bootstrapText = messages[0].parts[0].text;
    const userObjText = messages[1].parts[0].text;
    const agentsText = messages[2].parts[0].state.output;
    const todoText = messages[3].parts[0].state.output;
    const dedupText = messages[4].parts[0].state.output;
    const supersededText = messages[5].parts[0].state.output;
    const resolvedErrText = messages[6].parts[0].state.error;
    const oversizedText = messages[7].parts[0].state.output;
    const imageReplaced = messages[8].parts[1]?.type === 'text' && messages[8].parts[1].text.includes('archived base64 image');

    const rulesFired = [...new Set(prunedDetails.map((d) => d.rule))];
    const totalSaved = timeline.reduce((s, t) => s + t.tokensSaved, 0);
    const rawBaselineTokens = estimateConversationTokens(fullTranscript);
    const finalTokens = estimateConversationTokens(messages);
    const cost = estimateTimelineCost(timeline, model);

    const assertions = [
      check('Bootstrap <EXTREMELY_IMPORTANT> preservado intacto', bootstrapText.startsWith('<EXTREMELY_IMPORTANT>')),
      check('Mensagem original do usuário preservada intacta', userObjText.includes('sessionToken nulo')),
      check('Arquivo protegido AGENTS.md não foi podado', !agentsText.startsWith('[LucidSieve')),
      check('Tool protegida todowrite não foi podada', !todoText.startsWith('[LucidSieve')),
      check('Regra 1 (Dedup) aplicada em grep duplicado', dedupText.startsWith('[LucidSieve Dedup')),
      check('Regra 2 (Superseded Read) arquivou leitura antiga no Vault', supersededText.includes('superseded')),
      check('Regra 3 (Resolved Error) resumiu erro já corrigido', resolvedErrText.includes('resolved-error')),
      check('Regra 4 (Oversized Output) destilou build log gigante', oversizedText.includes('[LucidSieve Vault #')),
      check('Regra 5 (Base64 Image) substituiu PNG inline por stub do Vault', imageReplaced),
      check('MCP anchor_pin registrou invariante no Ledger', !pinRes.isError && compactionBlock.includes('auth-backwards-compat')),
      check('Bloco <lucidsieve-anchor-ledger> inclui arquivo editado e Vault Index', compactionBlock.includes('src/auth/session.ts') && compactionBlock.includes('Lossless Vault Index')),
      check('MCP vault_search localizou marcador AUTH_V1_CANARY', searchRes.content[0].text.includes('AUTH_V1_CANARY')),
      check('MCP vault_recall recuperou linha exata sem perda', recallRes.content[0].text.includes('AUTH_V1_CANARY')),
      check('Trace JSONL gravou telemetria de todos os hooks', traces.length >= fullTranscript.length),
    ];

    return {
      sessionId,
      passed: assertions.every((a) => a.passed),
      assertions,
      metrics: {
        turns: fullTranscript.length,
        rawBaselineTokens,
        finalTokens,
        tokensSaved: Math.max(totalSaved, rawBaselineTokens - finalTokens),
        reductionPct: rawBaselineTokens > 0 ? Number((((rawBaselineTokens - finalTokens) / rawBaselineTokens) * 100).toFixed(1)) : 0,
        baselineUsd: cost.baselineUsd,
        optimizedUsd: cost.optimizedUsd,
        savedUsd: cost.savedUsd,
        cacheHitRatePct: cost.cacheHitRatePct,
        vaultRefs: vaultIndex.length,
        cacheEpochsAdvanced: ledger.stats.cacheEpochsAdvanced,
        rulesFired,
        summarizeCalls,
        avgHookMs: Number((timeline.reduce((s, t) => s + t.durationMs, 0) / timeline.length).toFixed(2)),
      },
      cost,
      timeline,
      prunedDetails,
      vaultIndex,
      compactionBlock,
      pulse: pulseRes.content[0].text,
      recallSample: recallRes.content[0].text,
      messagesPreview: messages.map((m, idx) => {
        const p = m.parts[0];
        const txt = p?.text || p?.state?.output || p?.state?.error || (m.parts[1]?.text ?? '');
        return {
          turn: idx + 1,
          role: m.info.role,
          tool: p?.tool || (m.parts[1]?.text?.includes('base64') ? 'image' : 'text'),
          preview: String(txt).slice(0, 260),
          isStub: String(txt).startsWith('[LucidSieve'),
        };
      }),
    };
  });
}

async function execCacheStability(sandboxDir, options = {}) {
  const sessionId = 'lab-cache-stability';
  const turns = Math.max(10, Math.min(40, Number(options.turns) || 20));
  const hotTurns = Math.max(2, Number(options.hotTurns) || 4);
  const cacheEpochStep = Math.max(2, Number(options.cacheEpochStep) || 4);
  const cfg = resolveEffectiveConfig({
    hotTurns,
    cacheEpochStep,
    minEpochSavingsTokens: 50000, // force step-based epochs so cache stability is strictly tested
    maxOldToolOutputChars: Number(options.maxOldToolOutputChars) || 1200,
  });

  const messages = [];
  const timeline = [];
  let frozenTurns = 0;
  let epochAdvanceTurns = 0;
  let cumulativeRawTokens = 0;

  for (let t = 1; t <= turns; t++) {
    const file = `src/cache_mod_${t}.ts`;
    const msg =
      t === 1
        ? makeV1UserMsg('Manter prefixo estável para maximizar Prompt Cache.', sessionId)
        : makeV1ToolMsg('read', { filePath: file }, makeLargeCodeFile(file, 30, `CACHE_${t}`), { sessionID: sessionId });
    cumulativeRawTokens += estimateMessageTokens(msg);
    messages.push(msg);

    const t0 = performance.now();
    const res = pruneMessagesInPlace(sessionId, messages, cfg, sandboxDir);
    const durationMs = Number((performance.now() - t0).toFixed(2));

    if (res.epochAdvanced) epochAdvanceTurns++;
    if (!res.mutated) frozenTurns++;

    timeline.push({
      turn: t,
      role: msg.info.role,
      tool: t === 1 ? 'text' : 'read',
      cumulativeRawTokens,
      tokensBefore: res.estimatedTokensBefore,
      tokensAfter: res.estimatedTokensAfter,
      tokensSaved: res.tokensSaved,
      cumulativeSaved: Math.max(0, cumulativeRawTokens - res.estimatedTokensAfter),
      activeBoundary: res.activeBoundary,
      epochAdvanced: res.epochAdvanced,
      prefixMutated: Boolean(res.prefixMutated),
      preservedPrefixTokens: res.preservedPrefixTokens,
      costDecision: res.costDecision,
      prunedParts: res.prunedParts,
      durationMs,
    });
  }

  const freezeRatio = Number(((frozenTurns / turns) * 100).toFixed(1));
  const expectedMaxEpochs = Math.ceil(Math.max(0, turns - hotTurns) / cacheEpochStep);

  const assertions = [
    check('Pelo menos 1 época avançou ao ultrapassar hotTurns + cacheEpochStep', epochAdvanceTurns >= 1, `epochs=${epochAdvanceTurns}`),
    check(`Número de avanços de época respeita passo=${cacheEpochStep}`, epochAdvanceTurns <= expectedMaxEpochs, `actual=${epochAdvanceTurns}, max=${expectedMaxEpochs}`),
    check('Maioria dos turnos manteve prefixo 100% congelado (cache hit)', freezeRatio >= 60, `frozen=${freezeRatio}%`),
    check('Nenhuma mutação ocorreu em turnos intermediários sem avanço de época', timeline.every((row) => row.epochAdvanced || row.prunedParts === 0)),
  ];

  const vaultIndex = listVaultIndex(sessionId, sandboxDir);
  const ledger = loadLedger(sessionId, sandboxDir);
  const model = options.model || 'claude-sonnet-4';
  const cost = estimateTimelineCost(timeline, model);

  return {
    sessionId,
    passed: assertions.every((a) => a.passed),
    assertions,
    metrics: {
      turns,
      frozenTurns,
      freezeRatioPct: freezeRatio,
      epochAdvanceTurns,
      baselineUsd: cost.baselineUsd,
      optimizedUsd: cost.optimizedUsd,
      savedUsd: cost.savedUsd,
      cacheHitRatePct: cost.cacheHitRatePct,
      vaultRefs: vaultIndex.length,
      tokensSaved: ledger.stats.totalTokensSaved,
      finalTokens: timeline[timeline.length - 1]?.tokensAfter || 0,
      avgHookMs: Number((timeline.reduce((s, r) => s + r.durationMs, 0) / timeline.length).toFixed(2)),
    },
    cost,
    timeline,
    vaultIndex,
    compactionBlock: buildCompactionBlock(sessionId, cfg, sandboxDir),
  };
}

async function execCompactionPressure(sandboxDir, options = {}) {
  const sessionId = 'lab-compaction-pressure';
  const contextLimit = Number(options.defaultContextLimit) || 12000;
  const triggerRatio = Number(options.triggerRatio) || 0.65;
  const warnRatio = Number(options.warnRatio) || 0.45;
  const cfg = resolveEffectiveConfig({
    defaultContextLimit: contextLimit,
    compaction: {
      autoTrigger: true,
      triggerRatio,
      warnRatio,
      cooldownMs: 60000,
      minTurnsBetween: 4,
    },
  });

  // Pin critical facts first
  handleToolCall(
    'lucidsieve_anchor_pin',
    { action: 'pin', category: 'constraint', key: 'zero-downtime', value: 'Migrations must be backwards-compatible.', session_id: sessionId },
    sandboxDir,
  );
  handleToolCall(
    'lucidsieve_anchor_pin',
    { action: 'pin', category: 'next_step', key: 'run-smoke', value: 'Run smoke tests on staging after deploy.', session_id: sessionId },
    sandboxDir,
  );

  // 1. Healthy
  const dHealthy = evaluateCompactionNeed(sessionId, { estimatedTokens: Math.round(contextLimit * 0.25), turnCount: 4, isChild: false }, cfg, sandboxDir);
  // 2. Warn zone
  const dWarn = evaluateCompactionNeed(sessionId, { estimatedTokens: Math.round(contextLimit * (warnRatio + 0.05)), turnCount: 8, isChild: false }, cfg, sandboxDir);
  // 3. Child session blocked even over threshold
  const dChild = evaluateCompactionNeed(sessionId, { estimatedTokens: Math.round(contextLimit * 0.9), turnCount: 12, isChild: true }, cfg, sandboxDir);
  // 4. Parent over threshold -> triggers!
  const dTrigger = evaluateCompactionNeed(sessionId, { estimatedTokens: Math.round(contextLimit * (triggerRatio + 0.1)), turnCount: 12, isChild: false }, cfg, sandboxDir);
  // 5. In-flight lock blocks concurrent trigger
  markCompactionStarted(sessionId);
  const dInFlight = evaluateCompactionNeed(sessionId, { estimatedTokens: Math.round(contextLimit * 0.85), turnCount: 13, isChild: false }, cfg, sandboxDir);
  // 6. Finish compaction -> resets boundary and activates cooldown
  markCompactionFinished(sessionId, 13, sandboxDir);
  const dCooldown = evaluateCompactionNeed(sessionId, { estimatedTokens: Math.round(contextLimit * 0.85), turnCount: 14, isChild: false }, cfg, sandboxDir);
  clearCompactionLock(sessionId);

  const block = buildCompactionBlock(sessionId, cfg, sandboxDir);
  const ledger = loadLedger(sessionId, sandboxDir);

  const assertions = [
    check('Zona saudável (25%): não alerta nem compacta', !dHealthy.shouldWarn && !dHealthy.shouldCompact && dHealthy.reason === 'healthy'),
    check('Zona de alerta: ativa shouldWarn sem compactar', dWarn.shouldWarn && !dWarn.shouldCompact),
    check('Child session (subagente) nunca dispara compactação', !dChild.shouldCompact && dChild.reason === 'child-session'),
    check('Acima do triggerRatio: dispara compactação proativa', dTrigger.shouldCompact && dTrigger.reason === 'threshold-exceeded'),
    check('Lock in-flight impede compactação concorrente', !dInFlight.shouldCompact && dInFlight.reason === 'in-flight'),
    check('Cooldown anti-loop bloqueia compactação imediata após concluir', !dCooldown.shouldCompact && dCooldown.reason === 'cooldown'),
    check('Ledger resetou activePruneBoundary para 0 após compactação', ledger.stats.activePruneBoundary === 0 && ledger.stats.compactionsRecorded === 1),
    check('Bloco Anti-Amnésia preserva pins e rubrica verbatim', block.includes('zero-downtime') && block.includes('run-smoke') && block.includes('Anti-Lobotomy Compaction Rubric')),
  ];

  return {
    sessionId,
    passed: assertions.every((a) => a.passed),
    assertions,
    metrics: {
      contextLimit,
      warnRatioPct: Math.round(warnRatio * 100),
      triggerRatioPct: Math.round(triggerRatio * 100),
      compactionsRecorded: ledger.stats.compactionsRecorded,
      pinsPreserved: ledger.pins.length,
    },
    timeline: [
      { turn: 1, role: 'probe', tool: 'healthy', tokensBefore: dHealthy.estimatedTokens, tokensAfter: dHealthy.estimatedTokens, tokensSaved: 0, activeBoundary: 0, epochAdvanced: false, prunedParts: 0, reason: dHealthy.reason },
      { turn: 2, role: 'probe', tool: 'warn', tokensBefore: dWarn.estimatedTokens, tokensAfter: dWarn.estimatedTokens, tokensSaved: 0, activeBoundary: 0, epochAdvanced: false, prunedParts: 0, reason: dWarn.reason },
      { turn: 3, role: 'probe', tool: 'child-skip', tokensBefore: dChild.estimatedTokens, tokensAfter: dChild.estimatedTokens, tokensSaved: 0, activeBoundary: 0, epochAdvanced: false, prunedParts: 0, reason: dChild.reason },
      { turn: 4, role: 'probe', tool: 'trigger', tokensBefore: dTrigger.estimatedTokens, tokensAfter: dTrigger.estimatedTokens, tokensSaved: 0, activeBoundary: 0, epochAdvanced: true, prunedParts: 0, reason: dTrigger.reason },
      { turn: 5, role: 'probe', tool: 'in-flight-lock', tokensBefore: dInFlight.estimatedTokens, tokensAfter: dInFlight.estimatedTokens, tokensSaved: 0, activeBoundary: 0, epochAdvanced: false, prunedParts: 0, reason: dInFlight.reason },
      { turn: 6, role: 'probe', tool: 'cooldown', tokensBefore: dCooldown.estimatedTokens, tokensAfter: dCooldown.estimatedTokens, tokensSaved: 0, activeBoundary: 0, epochAdvanced: false, prunedParts: 0, reason: dCooldown.reason },
    ],
    compactionBlock: block,
  };
}

async function execShadowDryRun(sandboxDir, options = {}) {
  const sessionId = 'lab-shadow-dry-run';
  const cfg = resolveEffectiveConfig({
    hotTurns: Number(options.hotTurns) || 4,
    cacheEpochStep: Number(options.cacheEpochStep) || 2,
    minEpochSavingsTokens: 800,
    maxOldToolOutputChars: Number(options.maxOldToolOutputChars) || 1200,
    defaultContextLimit: 5000, // Force compaction threshold to be evaluated
    compaction: { autoTrigger: true, triggerRatio: 0.4 },
    testMode: { enabled: true, dryRun: true, trace: true, preset: 'none' },
  });

  const messages = buildFullLifecycleTranscript(sessionId, 'custom-small-model');
  const snapshotBefore = JSON.stringify(messages);
  let summarizeCalls = 0;

  return withEnvDataDir(sandboxDir, async () => {
    const hooks = await LucidSievePlugin({
      directory: sandboxDir,
      configOverride: cfg,
      client: {
        session: {
          get: async ({ path: p }) => ({ data: { id: p.id } }),
          summarize: async () => {
            summarizeCalls++;
            return { ok: true };
          },
        },
      },
    });

    await hooks['tool.execute.after'](
      { sessionID: sessionId, tool: 'bash', args: { command: 'npm run build' } },
      { output: 'X'.repeat(7000) },
    );
    await hooks['experimental.chat.messages.transform']({ sessionID: sessionId }, { messages });

    const compactOut = { context: [] };
    await hooks['experimental.session.compacting']({ sessionID: sessionId }, compactOut);

    const snapshotAfter = JSON.stringify(messages);
    const traces = readTraceEvents(sessionId, { limit: 20 }, sandboxDir);
    const transformTrace = traces.find((t) => t.hook === 'experimental.chat.messages.transform');
    const vaultIndex = listVaultIndex(sessionId, sandboxDir);

    const assertions = [
      check('Zero bytes mutados em output.messages durante Shadow Mode', snapshotBefore === snapshotAfter),
      check('client.session.summarize NÃO foi invocado em Shadow Mode', summarizeCalls === 0),
      check('Nenhuma injeção mutou output.context em session.compacting', compactOut.context.length === 0),
      check('Vault em disco não recebeu arquivos reais durante Dry-Run', vaultIndex.length === 0),
      check('Trace JSONL registrou exatamente o que teria sido podado', Boolean(transformTrace && transformTrace.prunedParts > 0 && transformTrace.tokensSaved > 0)),
      check('Trace detectou que compactação teria sido disparada', Boolean(transformTrace?.compaction?.wouldTriggerSummarize && !transformTrace?.compaction?.triggeredSummarize)),
    ];

    return {
      sessionId,
      passed: assertions.every((a) => a.passed),
      assertions,
      metrics: {
        turns: messages.length,
        mutatedBytes: snapshotBefore === snapshotAfter ? 0 : Math.abs(snapshotAfter.length - snapshotBefore.length),
        wouldPruneParts: transformTrace?.prunedParts || 0,
        wouldSaveTokens: transformTrace?.tokensSaved || 0,
        wouldTriggerCompaction: Boolean(transformTrace?.compaction?.wouldTriggerSummarize),
        tracesRecorded: traces.length,
      },
      prunedDetails: transformTrace?.rules || [],
      traces,
    };
  });
}

async function execV2Compatibility(sandboxDir, options = {}) {
  const sessionId = 'lab-v2-compat';
  const cfg = resolveEffectiveConfig({
    hotTurns: Number(options.hotTurns) || 2,
    cacheEpochStep: Number(options.cacheEpochStep) || 2,
    minEpochSavingsTokens: 500,
    maxOldToolOutputChars: Number(options.maxOldToolOutputChars) || 900,
    testMode: { enabled: true, dryRun: false, trace: true, preset: 'none' },
  });

  return withEnvDataDir(sandboxDir, async () => {
    const addedSkills = [];
    const hooks = new Map();

    await pluginDefault.setup({
      directory: sandboxDir,
      configOverride: cfg,
      skill: {
        transform: async (fn) => fn({ add: (s) => addedSkills.push(s) }),
      },
      session: {
        hook: async (name, cb) => hooks.set(name, cb),
      },
    });

    const bigOutput = makeLargeCodeFile('src/v2_renderer.ts', 55, 'V2_CANARY_TOKEN');
    const event = {
      sessionID: sessionId,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Refatorar pipeline V2 sem regressão.' }] },
        { role: 'assistant', content: [{ type: 'tool-result', toolName: 'read', args: { filePath: 'src/v2_renderer.ts' }, result: bigOutput }] },
        { role: 'assistant', content: [{ type: 'tool-result', toolName: 'edit', args: { filePath: 'src/v2_renderer.ts' }, result: 'Edited ok' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Working inside hot window...' }] },
        { role: 'user', content: [{ type: 'text', text: 'Continue.' }] },
      ],
    };

    const beforeTokens = estimateConversationTokens(event.messages);
    await hooks.get('context')(event);
    const afterContextTokens = estimateConversationTokens(event.messages);
    await hooks.get('compaction')(event);

    const prunedResult = event.messages[1].content[0].result;
    const injectedLedger = event.messages[event.messages.length - 1]?.content?.[0]?.text || '';
    const vaultIndex = listVaultIndex(sessionId, sandboxDir);
    const recall = vaultIndex[0]
      ? handleToolCall('lucidsieve_vault_recall', { ref_id: vaultIndex[0].refId, query: 'V2_CANARY_TOKEN', session_id: sessionId }, sandboxDir)
      : { content: [{ text: '' }], isError: true };

    const assertions = [
      check('Skill lucidsieve registrada via ctx.skill.transform', addedSkills.length === 1 && addedSkills[0].id === 'lucidsieve'),
      check('Hooks V2 registrados: context, compaction e generate', hooks.has('context') && hooks.has('compaction') && hooks.has('generate')),
      check('Parte tool-result V2 podada e arquivada no Vault', prunedResult.startsWith('[LucidSieve Vault #')),
      check('Hook compaction injetou <lucidsieve-anchor-ledger> com objetivo', injectedLedger.includes('<lucidsieve-anchor-ledger>') && injectedLedger.includes('Refatorar pipeline V2')),
      check('Recall MCP recuperou V2_CANARY_TOKEN do Vault', recall.content[0].text.includes('V2_CANARY_TOKEN')),
    ];

    return {
      sessionId,
      passed: assertions.every((a) => a.passed),
      assertions,
      metrics: {
        turns: event.messages.length,
        tokensBefore: beforeTokens,
        tokensAfter: afterContextTokens,
        tokensSaved: Math.max(0, beforeTokens - afterContextTokens),
        vaultRefs: vaultIndex.length,
      },
      vaultIndex,
      compactionBlock: injectedLedger,
      recallSample: recall.content[0].text,
    };
  });
}

async function execWriteAndHotTrim(sandboxDir, options = {}) {
  const sessionId = 'lab-write-and-hot-trim';
  const model = options.model || 'claude-sonnet-4';
  const hotTurns = Math.max(2, Number(options.hotTurns) || 4);
  const cacheEpochStep = Math.max(1, Number(options.cacheEpochStep) || 2);
  const maxWriteInputChars = Math.max(400, Number(options.maxWriteInputChars) || 1800);
  const maxHotToolOutputChars = Math.max(1500, Number(options.maxHotToolOutputChars) || 10000);

  const cfg = resolveEffectiveConfig({
    hotTurns,
    cacheEpochStep,
    // Exercise write archiving independently of session length and provider prices.
    costAwarePruning: false,
    cacheRoiGate: false,
    minEpochSavingsTokens: 1200,
    maxWriteInputChars,
    maxHotToolOutputChars,
    maxOldToolOutputChars: Number(options.maxOldToolOutputChars) || 1400,
    testMode: {
      enabled: Boolean(options.accelerated),
      dryRun: false,
      trace: false,
      preset: options.accelerated ? 'accelerated' : 'none',
    },
  });

  const fullTranscript = buildWriteAndHotTrimTranscript(sessionId, model);
  const rawBaselineTokens = estimateConversationTokens(fullTranscript);
  const messages = [];
  const timeline = [];
  const prunedDetails = [];
  let cumulativeRawTokens = 0;

  for (let i = 0; i < fullTranscript.length; i++) {
    const msg = structuredClone(fullTranscript[i]);
    cumulativeRawTokens += estimateMessageTokens(fullTranscript[i]);
    messages.push(msg);

    const t0 = performance.now();
    const res = pruneMessagesInPlace(sessionId, messages, cfg, sandboxDir);
    const durationMs = Number((performance.now() - t0).toFixed(2));

    for (const d of res.details) {
      prunedDetails.push({ turn: i + 1, ...d });
    }

    const toolPart = msg.parts?.find((p) => p.type === 'tool');
    timeline.push({
      turn: i + 1,
      role: msg.info.role,
      tool: toolPart?.tool || 'text',
      cumulativeRawTokens,
      tokensBefore: res.estimatedTokensBefore,
      tokensAfter: res.estimatedTokensAfter,
      tokensSaved: res.tokensSaved,
      cumulativeSaved: Math.max(0, cumulativeRawTokens - res.estimatedTokensAfter),
      activeBoundary: res.activeBoundary,
      epochAdvanced: res.epochAdvanced,
      prefixMutated: Boolean(res.prefixMutated),
      preservedPrefixTokens: res.preservedPrefixTokens,
      costDecision: res.costDecision,
      prunedParts: res.prunedParts,
      durationMs,
    });
  }

  // Second pass on the exact same hot window -> must be 100% cache-stable (0 new mutations)
  const secondPassRes = pruneMessagesInPlace(sessionId, messages, cfg, sandboxDir);

  const schemaWriteInput = messages[1]?.parts?.[0]?.state?.input?.content || '';
  const agentsWriteInput = messages[2]?.parts?.[0]?.state?.input?.content || '';
  const hotLogOutput = messages[7]?.parts?.[0]?.state?.output || '';

  const vaultIndex = listVaultIndex(sessionId, sandboxDir);
  const writeRef = vaultIndex.find((e) => e.target?.includes('schema.ts'))?.refId;
  const hotLogRef = vaultIndex.find((e) => e.tool === 'bash' || e.target?.includes('integration'))?.refId;

  const recallWriteRes = writeRef
    ? handleToolCall(
        'lucidsieve_vault_recall',
        { ref_id: writeRef, query: 'WRITE_INPUT_CANARY_777', session_id: sessionId },
        sandboxDir,
      )
    : { content: [{ text: 'Missing write_file vault ref' }], isError: true };

  const recallHotRes = hotLogRef
    ? handleToolCall(
        'lucidsieve_vault_recall',
        { ref_id: hotLogRef, query: 'HOT_TRIM_CANARY_999', session_id: sessionId },
        sandboxDir,
      )
    : { content: [{ text: 'Missing hot-trim vault ref' }], isError: true };

  const ledger = loadLedger(sessionId, sandboxDir);
  const compactionBlock = buildCompactionBlock(sessionId, cfg, sandboxDir);
  const finalTokens = estimateConversationTokens(messages);
  const tokensSaved = Math.max(0, rawBaselineTokens - finalTokens);
  const reductionPct = rawBaselineTokens > 0 ? Number(((tokensSaved / rawBaselineTokens) * 100).toFixed(1)) : 0;
  const rulesFired = [...new Set(prunedDetails.map((d) => d.rule))];
  const cost = estimateTimelineCost(timeline, model);

  const assertions = [
    check(
      'Regra 6 (oversized-write-input) podou input.content gigante em write_file antigo',
      rulesFired.includes('oversized-write-input') &&
        schemaWriteInput.startsWith('[LucidSieve Vault #') &&
        schemaWriteInput.includes('input.content archived'),
      writeRef ? `ref=#${writeRef}` : '',
    ),
    check(
      'Proteção preservou write_file em AGENTS.md 100% intacto',
      !agentsWriteInput.startsWith('[LucidSieve') && agentsWriteInput.includes('AGENTS_PROTECTED_CANARY'),
    ),
    check(
      'Regra 7 (hot-soft-trim) aliviou log ANSI ~20KB dentro da Hot Window',
      rulesFired.includes('hot-soft-trim') &&
        hotLogOutput.startsWith('[LucidSieve Vault #') &&
        hotLogOutput.includes('hot-trim') &&
        hotLogOutput.length < 3500,
      hotLogRef ? `ref=#${hotLogRef}, stubChars=${hotLogOutput.length}` : '',
    ),
    check(
      '2ª passada na mesma Hot Window manteve 100% cache-stability (0 mutações)',
      !secondPassRes.mutated && secondPassRes.prunedParts === 0 && !secondPassRes.epochAdvanced,
      `mutated=${secondPassRes.mutated}, pruned=${secondPassRes.prunedParts}`,
    ),
    check(
      'MCP vault_recall recuperou WRITE_INPUT_CANARY_777 exato do write_file arquivado',
      !recallWriteRes.isError && recallWriteRes.content[0].text.includes('WRITE_INPUT_CANARY_777'),
    ),
    check(
      'MCP vault_recall recuperou HOT_TRIM_CANARY_999 exato do log ANSI arquivado',
      !recallHotRes.isError && recallHotRes.content[0].text.includes('HOT_TRIM_CANARY_999'),
    ),
  ];

  return {
    sessionId,
    passed: assertions.every((a) => a.passed),
    assertions,
    metrics: {
      turns: fullTranscript.length,
      rawBaselineTokens,
      finalTokens,
      tokensSaved,
      reductionPct,
      baselineUsd: cost.baselineUsd,
      optimizedUsd: cost.optimizedUsd,
      savedUsd: cost.savedUsd,
      cacheHitRatePct: cost.cacheHitRatePct,
      vaultRefs: vaultIndex.length,
      cacheEpochsAdvanced: ledger.stats.cacheEpochsAdvanced,
      rulesFired,
      secondPassMutations: secondPassRes.prunedParts,
      avgHookMs: Number((timeline.reduce((s, t) => s + t.durationMs, 0) / timeline.length).toFixed(2)),
    },
    cost,
    timeline,
    prunedDetails,
    vaultIndex,
    compactionBlock,
    recallSample: `${recallWriteRes.content[0].text}\n\n---\n\n${recallHotRes.content[0].text}`,
    messagesPreview: messages.map((m, idx) => {
      const p = m.parts[0];
      const txt =
        p?.tool === 'write_file'
          ? `input.content: ${String(p?.state?.input?.content || '').slice(0, 220)}`
          : p?.text || p?.state?.output || p?.state?.error || '';
      return {
        turn: idx + 1,
        role: m.info.role,
        tool: p?.tool || 'text',
        preview: String(txt).slice(0, 260),
        isStub: String(p?.state?.input?.content || p?.state?.output || '').startsWith('[LucidSieve'),
      };
    }),
  };
}

async function execCustomStress(sandboxDir, options = {}) {
  const sessionId = 'lab-custom-stress';
  const turns = Math.max(6, Math.min(80, Number(options.turns) || 20));
  const outputKb = Math.max(1, Math.min(32, Number(options.outputKb) || 6));
  const dryRun = Boolean(options.dryRun);
  const accelerated = Boolean(options.accelerated);
  const model = options.model || 'claude-sonnet-4';

  const cfg = resolveEffectiveConfig({
    ...(options.hotTurns ? { hotTurns: Number(options.hotTurns) } : {}),
    ...(options.cacheEpochStep ? { cacheEpochStep: Number(options.cacheEpochStep) } : {}),
    ...(options.maxOldToolOutputChars ? { maxOldToolOutputChars: Number(options.maxOldToolOutputChars) } : {}),
    ...(options.maxWriteInputChars ? { maxWriteInputChars: Number(options.maxWriteInputChars) } : {}),
    ...(options.maxHotToolOutputChars ? { maxHotToolOutputChars: Number(options.maxHotToolOutputChars) } : {}),
    ...(options.frontierLogChars !== undefined &&
    options.frontierLogChars !== null &&
    options.frontierLogChars !== '' &&
    Number.isFinite(Number(options.frontierLogChars))
      ? { frontierLogChars: Math.max(0, Number(options.frontierLogChars)) }
      : {}),
    ...(options.cacheRoiGate !== undefined && options.cacheRoiGate !== null
      ? { cacheRoiGate: Boolean(options.cacheRoiGate) }
      : {}),
    ...(options.triggerRatio ? { compaction: { triggerRatio: Number(options.triggerRatio) } } : {}),
    testMode: {
      enabled: accelerated || dryRun,
      dryRun,
      trace: false,
      preset: accelerated ? 'accelerated' : 'none',
    },
  });

  const { messages: fullTranscript } = buildCustomStressTranscript(sessionId, {
    turns,
    outputKb,
    model,
  });
  const rawBaselineTokens = estimateConversationTokens(fullTranscript);
  const liveMessages = [];
  const timeline = [];
  const prunedDetails = [];
  const latencies = [];
  let cumulativeRawTokens = 0;

  for (let i = 0; i < fullTranscript.length; i++) {
    cumulativeRawTokens += estimateMessageTokens(fullTranscript[i]);
    liveMessages.push(structuredClone(fullTranscript[i]));
    const t0 = performance.now();
    const res = pruneMessagesInPlace(sessionId, liveMessages, cfg, sandboxDir, { dryRun });
    const ms = Number((performance.now() - t0).toFixed(2));
    latencies.push(ms);

    for (const d of res.details) {
      prunedDetails.push({ turn: i + 1, ...d });
    }

    timeline.push({
      turn: i + 1,
      role: fullTranscript[i].info.role,
      tool: fullTranscript[i].parts[0]?.tool || 'text',
      cumulativeRawTokens,
      tokensBefore: res.estimatedTokensBefore,
      tokensAfter: res.estimatedTokensAfter,
      tokensSaved: res.tokensSaved,
      cumulativeSaved: Math.max(0, cumulativeRawTokens - res.estimatedTokensAfter),
      activeBoundary: res.activeBoundary,
      epochAdvanced: res.epochAdvanced,
      prefixMutated: Boolean(res.prefixMutated),
      preservedPrefixTokens: res.preservedPrefixTokens,
      costDecision: res.costDecision,
      prunedParts: res.prunedParts,
      durationMs: ms,
    });
  }

  const finalTokens = timeline[timeline.length - 1]?.tokensAfter || 0;
  const totalSaved = Math.max(0, rawBaselineTokens - finalTokens);
  const sortedLat = [...latencies].sort((a, b) => a - b);
  const p95Ms = sortedLat[Math.min(sortedLat.length - 1, Math.floor(sortedLat.length * 0.95))] || 0;
  const avgMs = Number((latencies.reduce((a, b) => a + b, 0) / latencies.length).toFixed(2));
  const vaultIndex = listVaultIndex(sessionId, sandboxDir);
  const ledger = loadLedger(sessionId, sandboxDir);
  const cost = estimateTimelineCost(timeline, model);

  const assertions = [
    check('Todos os turnos processados sem erro', timeline.length === fullTranscript.length),
    check('Latência média por turno abaixo de 50ms', avgMs < 50, `avg=${avgMs}ms, p95=${p95Ms}ms`),
    check(
      dryRun ? 'Dry-run simulou economia sem gravar no Vault' : 'Compressão efetiva aplicada com arquivos no Vault',
      dryRun ? vaultIndex.length === 0 : totalSaved > 0 && vaultIndex.length > 0,
      `saved=${totalSaved} tok, vault=${vaultIndex.length}`,
    ),
  ];

  return {
    sessionId,
    passed: assertions.every((a) => a.passed),
    assertions,
    metrics: {
      turns: fullTranscript.length,
      outputKb,
      dryRun,
      accelerated,
      rawBaselineTokens,
      finalTokens,
      tokensSaved: totalSaved,
      reductionPct: rawBaselineTokens > 0 ? Number(((totalSaved / rawBaselineTokens) * 100).toFixed(1)) : 0,
      baselineUsd: cost.baselineUsd,
      optimizedUsd: cost.optimizedUsd,
      savedUsd: cost.savedUsd,
      cacheHitRatePct: cost.cacheHitRatePct,
      vaultRefs: vaultIndex.length,
      cacheEpochsAdvanced: ledger.stats.cacheEpochsAdvanced,
      prunedPartsTotal: prunedDetails.length,
      avgHookMs: avgMs,
      p95HookMs: p95Ms,
    },
    cost,
    effectiveConfig: {
      hotTurns: cfg.hotTurns,
      cacheEpochStep: cfg.cacheEpochStep,
      maxOldToolOutputChars: cfg.maxOldToolOutputChars,
      frontierLogChars: cfg.frontierLogChars,
      cacheRoiGate: cfg.cacheRoiGate,
      triggerRatio: cfg.compaction.triggerRatio,
    },
    timeline,
    prunedDetails: prunedDetails.slice(0, 60),
    vaultIndex,
    compactionBlock: buildCompactionBlock(sessionId, cfg, sandboxDir),
  };
}

export function listScenarios() {
  return LAB_SCENARIOS;
}

export async function runScenario(scenarioId, options = {}) {
  const meta = LAB_SCENARIOS.find((s) => s.id === scenarioId);
  if (!meta) {
    throw new Error(`Unknown lab scenario "${scenarioId}". Available: ${LAB_SCENARIOS.map((s) => s.id).join(', ')}`);
  }

  const keepSandbox = Boolean(options.keepSandbox);
  const { runId, dir } = createSandbox(keepSandbox);
  const startedAt = performance.now();

  try {
    let result;
    if (scenarioId === 'full-lifecycle') result = await execFullLifecycle(dir, options);
    else if (scenarioId === 'cache-stability') result = await execCacheStability(dir, options);
    else if (scenarioId === 'compaction-pressure') result = await execCompactionPressure(dir, options);
    else if (scenarioId === 'shadow-dry-run') result = await execShadowDryRun(dir, options);
    else if (scenarioId === 'v2-compatibility') result = await execV2Compatibility(dir, options);
    else if (scenarioId === 'write-and-hot-trim') result = await execWriteAndHotTrim(dir, options);
    else if (scenarioId === 'custom-stress') result = await execCustomStress(dir, options);

    if (keepSandbox && activeSandboxes.has(runId)) {
      activeSandboxes.get(runId).sessionId = result.sessionId;
    }

    return {
      runId,
      scenarioId: meta.id,
      name: meta.name,
      category: meta.category,
      durationMs: Number((performance.now() - startedAt).toFixed(2)),
      ...result,
    };
  } finally {
    if (!keepSandbox) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

export async function runAllScenarios(options = {}) {
  const startedAt = performance.now();
  const results = [];
  for (const meta of LAB_SCENARIOS) {
    results.push(await runScenario(meta.id, { ...meta.defaultOptions, ...options, keepSandbox: false }));
  }
  const passedCount = results.filter((r) => r.passed).length;
  return {
    passed: passedCount === results.length,
    totalScenarios: results.length,
    passedScenarios: passedCount,
    failedScenarios: results.length - passedCount,
    totalDurationMs: Number((performance.now() - startedAt).toFixed(2)),
    results,
  };
}

export function recallInRun(runId, args = {}) {
  const entry = activeSandboxes.get(runId);
  if (!entry) return { ok: false, error: `Sandbox run "${runId}" expired or not found. Run a scenario again.` };
  const res = handleToolCall(
    'lucidsieve_vault_recall',
    { ...args, session_id: entry.sessionId },
    entry.dir,
  );
  return { ok: !res.isError, text: res.content?.[0]?.text || '' };
}

export function searchInRun(runId, args = {}) {
  const entry = activeSandboxes.get(runId);
  if (!entry) return { ok: false, error: `Sandbox run "${runId}" expired or not found. Run a scenario again.` };
  const res = handleToolCall(
    'lucidsieve_vault_search',
    { ...args, session_id: entry.sessionId },
    entry.dir,
  );
  return { ok: !res.isError, text: res.content?.[0]?.text || '' };
}

export function setLiveTestMode(mode, configPath = DEFAULT_CONFIG_PATH) {
  const clean = String(mode || '').trim().toLowerCase();
  const presets = {
    off: { enabled: false, dryRun: false, trace: false, preset: 'none' },
    shadow: { enabled: true, dryRun: true, trace: true, preset: 'none' },
    trace: { enabled: true, dryRun: false, trace: true, preset: 'none' },
    accelerated: { enabled: true, dryRun: false, trace: true, preset: 'accelerated' },
  };
  if (!presets[clean]) {
    throw new Error(`Invalid live test mode "${mode}". Use: off | shadow | trace | accelerated`);
  }

  let raw = {};
  if (fs.existsSync(configPath)) {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  }
  raw.testMode = presets[clean];
  fs.writeFileSync(configPath, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
  return { mode: clean, testMode: presets[clean], configPath };
}

export function getLiveTestModeStatus(configPath = DEFAULT_CONFIG_PATH, dataDir = getDataDir()) {
  const cfg = loadConfig(configPath);
  const activeSession = resolveSessionId(null, dataDir);
  const traces = readTraceEvents(activeSession, { limit: 25 }, dataDir);
  const ledger = loadLedger(activeSession, dataDir);
  const vault = listVaultIndex(activeSession, dataDir);
  return {
    configPath,
    dataDir,
    testMode: cfg.testMode,
    effectiveSettings: {
      profile: cfg.profile,
      hotTurns: cfg.hotTurns,
      cacheEpochStep: cfg.cacheEpochStep,
      maxOldToolOutputChars: cfg.maxOldToolOutputChars,
      triggerRatio: cfg.compaction.triggerRatio,
    },
    activeSession,
    liveStats: ledger.stats,
    liveVaultCount: vault.length,
    recentTraces: traces,
  };
}

const SAFE_TUNING_SPECS = new Map([
  ['profile', { type: 'profile' }],
  ['hotTurns', { type: 'number', min: 1, max: 100 }],
  ['cacheEpochStep', { type: 'number', min: 1, max: 100 }],
  ['minEpochSavingsTokens', { type: 'number', min: 0, max: 1000000 }],
  ['maxOldToolOutputChars', { type: 'number', min: 0, max: 200000 }],
  ['maxWriteInputChars', { type: 'number', min: 0, max: 200000 }],
  ['maxHotToolOutputChars', { type: 'number', min: 0, max: 500000 }],
  ['maxOldReasoningChars', { type: 'number', min: 0, max: 200000 }],
  ['frontierLogChars', { type: 'number', min: 0, max: 200000 }],
  ['frontierNoiseClean', { type: 'boolean' }],
  ['costAwarePruning', { type: 'boolean' }],
  ['expectedTurns', { type: 'number', min: 0, max: 1000 }],
  ['rewriteMargin', { type: 'number', min: 1, max: 10 }],
  ['cacheRoiGate', { type: 'boolean' }],
  ['adaptiveSmallWindow', { type: 'boolean' }],
  ['minEpochSavingsRatio', { type: 'number', min: 0, max: 1 }],
  ['pressureBypassRatio', { type: 'number', min: 0, max: 1 }],
]);

/**
 * Safely applies allowlisted tuning keys to lucidsieve.config.json while preserving
 * protected fields (testMode, compaction, protectedTools, protectedFilePatterns, etc.).
 */
export function applyConfigPreset(patch, configPath = DEFAULT_CONFIG_PATH) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('No valid tuning keys provided');
  }

  const applied = {};
  for (const [key, spec] of SAFE_TUNING_SPECS.entries()) {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
    const val = patch[key];
    if (val === undefined || val === null || val === '') continue;

    if (spec.type === 'profile') {
      if (['adaptive', 'performance', 'accelerated', 'balanced'].includes(val)) applied[key] = val;
      continue;
    }
    if (spec.type === 'boolean') {
      if (typeof val === 'boolean') {
        applied[key] = val;
      }
      continue;
    }

    if (typeof val === 'boolean') continue;
    const num = Number(val);
    if (Number.isFinite(num) && num >= spec.min && num <= spec.max) {
      applied[key] = num;
    }
  }

  if (Object.keys(applied).length === 0) {
    throw new Error('No valid tuning keys provided');
  }

  let raw = {};
  if (fs.existsSync(configPath)) {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      raw = {};
    }
  }

  Object.assign(raw, applied);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
  return { ok: true, configPath, applied };
}
