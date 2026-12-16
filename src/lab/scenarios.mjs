import { estimateTokens } from '../core/tokens.mjs';

export const LAB_SCENARIOS = [
  {
    id: 'full-lifecycle',
    name: 'Ciclo Completo E2E (V1 + Vault + MCP + Compactação)',
    category: 'E2E',
    description:
      'Simula uma sessão realista de 14 turnos exercitando as 5 regras de poda, proteções (user/bootstrap/AGENTS.md/todowrite), vault sem perda, pin anti-amnésia, compactação e recall via MCP.',
    defaultOptions: {
      hotTurns: 4,
      cacheEpochStep: 3,
      maxOldToolOutputChars: 1400,
      model: 'claude-sonnet-4',
    },
  },
  {
    id: 'cache-stability',
    name: 'Estabilidade de Prompt Cache (Épocas)',
    category: 'Cache',
    description:
      'Avança turno a turno por 16 turnos medindo quantas vezes o prefixo ficou 100% congelado para preservar Prompt Cache vs. quantas épocas avançaram.',
    defaultOptions: {
      turns: 16,
      hotTurns: 4,
      cacheEpochStep: 4,
      maxOldToolOutputChars: 1200,
      model: 'claude-sonnet-4',
    },
  },
  {
    id: 'compaction-pressure',
    name: 'Pressão de Contexto & Compactação Anti-Amnésia',
    category: 'Compaction',
    description:
      'Testa warnRatio, triggerRatio, bloqueio em child-session, lock in-flight, cooldown anti-loop e injeção do bloco <lucidsieve-anchor-ledger>.',
    defaultOptions: {
      defaultContextLimit: 12000,
      triggerRatio: 0.65,
      warnRatio: 0.45,
      model: 'custom-small',
    },
  },
  {
    id: 'shadow-dry-run',
    name: 'Modo Shadow / Dry-Run (Zero Mutação)',
    category: 'Safety',
    description:
      'Executa o plugin V1 real com testMode.dryRun=true e prova que 0 bytes das mensagens são alterados e summarize não é chamado, enquanto gera trace completo.',
    defaultOptions: {
      hotTurns: 4,
      cacheEpochStep: 2,
      maxOldToolOutputChars: 1200,
      dryRun: true,
    },
  },
  {
    id: 'v2-compatibility',
    name: 'Compatibilidade OpenCode V2 (PluginSupervisor)',
    category: 'V2',
    description:
      'Valida setup(ctx) V2, registro da skill lucidsieve e hooks context/generate/compaction usando partes tool-result nativas do AI SDK.',
    defaultOptions: {
      hotTurns: 2,
      cacheEpochStep: 2,
      maxOldToolOutputChars: 900,
    },
  },
  {
    id: 'write-and-hot-trim',
    name: 'Write Inputs Gigantes & Alívio Hot Window (Regras 6 & 7)',
    category: 'Rules 6-7',
    description:
      'Testa poda de content gigante em write_file fora da hot window (Regra 6), proteção de AGENTS.md, soft-trim RTK de log ANSI ~20KB na hot window (Regra 7), cache-stability em 2ª passada e recall exato via MCP.',
    defaultOptions: {
      hotTurns: 4,
      cacheEpochStep: 2,
      maxWriteInputChars: 1800,
      maxHotToolOutputChars: 10000,
      model: 'claude-sonnet-4',
    },
  },
  {
    id: 'custom-stress',
    name: 'Stress & Benchmark Configurável',
    category: 'Benchmark',
    description:
      'Gera uma sessão sintética de tamanho ajustável (turnos, KB por saída, hotTurns, época, preset acelerado ou dry-run) e mede latência e compressão.',
    defaultOptions: {
      turns: 20,
      outputKb: 6,
      hotTurns: 6,
      cacheEpochStep: 4,
      maxOldToolOutputChars: 1600,
      triggerRatio: 0.68,
      model: 'claude-sonnet-4',
      dryRun: false,
      accelerated: false,
    },
  },
];

export function makeV1UserMsg(text, sessionID, modelID = 'claude-sonnet-4') {
  return {
    info: { role: 'user', sessionID, providerID: 'anthropic', modelID },
    parts: [{ type: 'text', text }],
  };
}

export function makeV1ToolMsg(tool, input, output, { sessionID, isError = false, modelID = 'claude-sonnet-4' } = {}) {
  return {
    info: { role: 'assistant', sessionID, providerID: 'anthropic', modelID },
    parts: [
      {
        type: 'tool',
        tool,
        state: {
          status: isError ? 'error' : 'completed',
          input,
          ...(isError ? { error: output } : { output }),
        },
      },
    ],
  };
}

export function makeLargeCodeFile(fileName, linesCount = 120, uniqueMarker = 'LUCIDSIEVE_SECRET_LINE') {
  const lines = [
    `// File: ${fileName}`,
    `export class ServiceManager {`,
    `  constructor(config) { this.config = config; }`,
    `  async initializePool() { return true; }`,
    `}`,
  ];
  for (let i = 1; i <= linesCount; i++) {
    if (i === Math.floor(linesCount / 2)) {
      lines.push(`export function criticalInvariant_${i}() { return "${uniqueMarker}:${fileName}"; }`);
    } else {
      lines.push(
        `export function handlerStep_${i}(ctx, payload) { const state = ctx?.step || ${i}; return { ok: true, step: state, size: payload?.length ?? 0 }; }`,
      );
    }
  }
  return lines.join('\n');
}

export function makeNoisyErrorLog() {
  const lines = [
    '\x1B[31mFAIL\x1B[0m tests/auth.spec.ts',
    'Spinner 10%\rSpinner 45%\rSpinner 100% done',
    'TypeError: Cannot read properties of undefined (reading "sessionToken")',
    '    at verifySession (src/auth/session.ts:88:19)',
  ];
  for (let i = 0; i < 28; i++) {
    lines.push('    at processTicksAndRejections (node:internal/process/task_queues:95:5)');
  }
  lines.push('AssertionError: expected status 200 to equal 401');
  lines.push('Exit code 1');
  return lines.join('\n');
}

export function makeHugeBuildLog(targetChars = 7200) {
  const rows = [
    '> lucidsieve-demo@1.0.0 build',
    'Compiling 148 TypeScript modules...',
  ];
  let i = 1;
  while (rows.join('\n').length < targetChars) {
    rows.push(
      `[build ${String(i).padStart(3, '0')}] emitted dist/module_${i}.js (chunk=${i * 17}B, hash=a9f${i}c2e) -- marker=BUILD_CHUNK_${i}`,
    );
    i++;
  }
  rows.push('Build finished cleanly in 2.41s (0 errors, 0 warnings).');
  return rows.join('\n');
}

export function makeFakeBase64Image(len = 22000) {
  return `data:image/png;base64,${'A'.repeat(len)}`;
}

export function makeGiantNoisyHotLog(targetChars = 20500, uniqueMarker = 'HOT_TRIM_CANARY_999') {
  const rows = [
    '\x1B[36m> lucidsieve-demo@1.0.0 test:integration\x1B[0m',
    '\x1B[33mBootstrapping 64 integration suites...\x1B[0m',
    'Spinner 15%\rSpinner 60%\rSpinner 100% ready',
  ];
  let i = 1;
  let injectedCanary = false;
  while (rows.join('\n').length < targetChars) {
    if (!injectedCanary && rows.join('\n').length >= targetChars * 0.48) {
      rows.push(`\x1B[32mPASS\x1B[0m [suite ${i}] critical assertion marker=${uniqueMarker} verified (latency=14ms)`);
      injectedCanary = true;
    } else if (i % 7 === 0) {
      rows.push('    [verbose-worker] polling healthcheck endpoint /readyz -> 200 OK');
      rows.push('    [verbose-worker] polling healthcheck endpoint /readyz -> 200 OK');
      rows.push('    [verbose-worker] polling healthcheck endpoint /readyz -> 200 OK');
    } else {
      rows.push(
        `\x1B[32mPASS\x1B[0m tests/integration/suite_${String(i).padStart(3, '0')}.spec.ts (${12 + (i % 9)} specs, ${(0.12 * ((i % 7) + 1)).toFixed(2)}s) -- traceId=tr_${i}_a8f4`,
      );
    }
    i++;
  }
  if (!injectedCanary) {
    rows.push(`\x1B[32mPASS\x1B[0m critical assertion marker=${uniqueMarker} verified`);
  }
  rows.push('\x1B[32mIntegration suite finished: 64 passed, 0 failed.\x1B[0m');
  return rows.join('\n');
}

export function buildWriteAndHotTrimTranscript(sessionID, modelID = 'claude-sonnet-4') {
  const giantSchemaWrite = makeLargeCodeFile('src/generated/schema.ts', 48, 'WRITE_INPUT_CANARY_777');
  const protectedAgentsWrite = `# AGENTS.md\n# Repository Operational Invariants (AGENTS_PROTECTED_CANARY)\n${'Rule: never prune or alter protected repository governance docs.\n'.repeat(48)}`;
  const giantHotAnsiLog = makeGiantNoisyHotLog(20500, 'HOT_TRIM_CANARY_999');

  return [
    // Turn 0: Primary user objective
    makeV1UserMsg('Gerar src/generated/schema.ts, atualizar AGENTS.md e validar a suíte de integração.', sessionID, modelID),
    // Turn 1: Early write_file with ~4.5KB content input (outside hot window -> Rule 6 oversized-write-input)
    makeV1ToolMsg(
      'write_file',
      { filePath: 'src/generated/schema.ts', content: giantSchemaWrite },
      'Wrote src/generated/schema.ts (53 lines, 4.8 KB)',
      { sessionID, modelID },
    ),
    // Turn 2: Protected write_file to AGENTS.md (must remain 100% untouched even outside hot window!)
    makeV1ToolMsg(
      'write_file',
      { filePath: 'AGENTS.md', content: protectedAgentsWrite },
      'Wrote AGENTS.md (50 lines)',
      { sessionID, modelID },
    ),
    // Turn 3: Small read
    makeV1ToolMsg(
      'read',
      { filePath: 'src/index.ts' },
      'export { ServiceManager } from "./generated/schema.ts";\n',
      { sessionID, modelID },
    ),
    // Turn 4: User follow-up
    makeV1UserMsg('Ótimo, agora rode typecheck, lint e os testes de integração completos.', sessionID, modelID),
    // Turn 5: Quick typecheck
    makeV1ToolMsg('bash', { command: 'npm run typecheck' }, 'Typecheck OK (0 errors)', { sessionID, modelID }),
    // Turn 6: Quick lint
    makeV1ToolMsg('bash', { command: 'npm run lint' }, 'Lint OK (0 warnings)', { sessionID, modelID }),
    // Turn 7: Giant ~20KB noisy ANSI bash log INSIDE hot window (-> Rule 7 hot-soft-trim)
    makeV1ToolMsg('bash', { command: 'npm run test:integration' }, giantHotAnsiLog, { sessionID, modelID }),
    // Turn 8: Assistant analysis inside hot window
    {
      info: { role: 'assistant', sessionID, providerID: 'anthropic', modelID },
      parts: [{ type: 'text', text: 'Todos os 64 testes de integração passaram. Log completo arquivado no Vault.' }],
    },
    // Turn 9: Final user confirmation inside hot window
    makeV1UserMsg('Valide estabilidade de cache em segunda passada e recall lossless dos dois payloads.', sessionID, modelID),
  ];
}

export function buildFullLifecycleTranscript(sessionID, modelID = 'claude-sonnet-4') {
  const authOldCode = makeLargeCodeFile('src/auth/session.ts', 65, 'AUTH_V1_CANARY');
  const authNewCode = makeLargeCodeFile('src/auth/session.ts', 40, 'AUTH_V2_FIXED');
  const hugeLog = makeHugeBuildLog(7400);
  const noisyError = makeNoisyErrorLog();
  const grepDump = Array.from({ length: 16 }, (_, i) => `src/api/route_${i}.ts:${i + 10}: verifySession(req)`).join('\n');
  const agentsMd = `# AGENTS.md\n${'Critical repo rule: never bypass auth middleware.\n'.repeat(45)}`;
  const todoPayload = JSON.stringify({
    todos: [
      { id: '1', status: 'completed', content: 'Fix sessionToken null check' },
      { id: '2', status: 'in_progress', content: 'Verify compaction anti-amnesia block' },
    ],
    notes: 'keep this protected tool intact '.repeat(40),
  });

  return [
    // Turn 0: Bootstrap block (must stay untouched)
    makeV1UserMsg('<EXTREMELY_IMPORTANT>\nFollow all project invariants.\n</EXTREMELY_IMPORTANT>', sessionID, modelID),
    // Turn 1: Primary user objective (must stay untouched & captured in ledger)
    makeV1UserMsg('Corrigir bug de sessionToken nulo em src/auth/session.ts sem quebrar compatibilidade.', sessionID, modelID),
    // Turn 2: Protected file read AGENTS.md (must stay untouched)
    makeV1ToolMsg('read', { filePath: 'AGENTS.md' }, agentsMd, { sessionID, modelID }),
    // Turn 3: Protected tool todowrite (must stay untouched)
    makeV1ToolMsg('todowrite', { mode: 'update' }, todoPayload, { sessionID, modelID }),
    // Turn 4: Duplicate grep #1 (Rule 1 -> Dedup)
    makeV1ToolMsg('grep', { pattern: 'verifySession' }, grepDump, { sessionID, modelID }),
    // Turn 5: Initial read of src/auth/session.ts (Rule 2 -> Superseded Read)
    makeV1ToolMsg('read', { filePath: 'src/auth/session.ts' }, authOldCode, { sessionID, modelID }),
    // Turn 6: Failing test run with ANSI & spam (Rule 3 -> Resolved Error)
    makeV1ToolMsg('bash', { command: 'npm test' }, noisyError, { sessionID, isError: true, modelID }),
    // Turn 7: Huge build log > 6000 chars (Immediate Vault + Rule 4 -> Oversized Output)
    makeV1ToolMsg('bash', { command: 'npm run build' }, hugeLog, { sessionID, modelID }),
    // Turn 8: Oversized base64 screenshot in assistant message (Rule 5 -> Base64 Image Strip)
    {
      info: { role: 'assistant', sessionID, providerID: 'anthropic', modelID },
      parts: [
        { type: 'text', text: 'Captured diagnostic screenshot:' },
        { type: 'file', mime: 'image/png', url: makeFakeBase64Image(22000) },
      ],
    },
    // Turn 9: Edit src/auth/session.ts (triggers Rule 2 & Rule 3 resolution)
    makeV1ToolMsg('edit', { filePath: 'src/auth/session.ts' }, 'Updated src/auth/session.ts (+4 -2 lines)', { sessionID, modelID }),
    // Turn 10: Passing test run (resolves error in ledger)
    makeV1ToolMsg('bash', { command: 'npm test' }, 'PASS tests/auth.spec.ts (12 passed, 0 failed)', { sessionID, modelID }),
    // Turn 11: Newer identical grep #2 (inside hot window, supersedes Turn 4)
    makeV1ToolMsg('grep', { pattern: 'verifySession' }, grepDump, { sessionID, modelID }),
    // Turn 12: Newer read of src/auth/session.ts (inside hot window)
    makeV1ToolMsg('read', { filePath: 'src/auth/session.ts' }, authNewCode, { sessionID, modelID }),
    // Turn 13: Final user follow-up (inside hot window)
    makeV1UserMsg('Perfeito, agora valide o recall do vault e o estado de compactação.', sessionID, modelID),
  ];
}

export function buildCustomStressTranscript(sessionID, { turns = 20, outputKb = 6, model = 'claude-sonnet-4' } = {}) {
  const totalTurns = Math.max(6, Math.min(80, Number(turns) || 20));
  const charsPerOutput = Math.max(400, Math.min(40000, Math.round((Number(outputKb) || 6) * 1024)));
  const messages = [
    makeV1UserMsg(`Benchmark stress session (${totalTurns} turns, ~${outputKb}KB/output)`, sessionID, model),
  ];

  for (let t = 1; t < totalTurns; t++) {
    const mod = t % 5;
    if (mod === 1) {
      const file = `src/modules/mod_${Math.floor(t / 5)}.ts`;
      const lines = Math.max(12, Math.floor(charsPerOutput / 95));
      messages.push(makeV1ToolMsg('read', { filePath: file }, makeLargeCodeFile(file, lines, `STRESS_MARK_${t}`), { sessionID, modelID: model }));
    } else if (mod === 2) {
      messages.push(makeV1ToolMsg('bash', { command: `npm test -- mod_${t}` }, makeNoisyErrorLog() + '\n' + 'x'.repeat(Math.max(0, charsPerOutput - 1200)), { sessionID, isError: true, modelID: model }));
    } else if (mod === 3) {
      const file = `src/modules/mod_${Math.floor((t - 2) / 5)}.ts`;
      messages.push(makeV1ToolMsg('edit', { filePath: file }, `Applied patch to ${file} at turn ${t}`, { sessionID, modelID: model }));
    } else if (mod === 4) {
      messages.push(makeV1ToolMsg('bash', { command: 'npm run build' }, makeHugeBuildLog(charsPerOutput), { sessionID, modelID: model }));
    } else {
      messages.push(makeV1UserMsg(`Follow-up user instruction at turn ${t}: continue refactor safely.`, sessionID, model));
    }
  }

  return {
    messages,
    approxRawTokens: messages.reduce((acc, m) => acc + estimateTokens(m), 0),
  };
}
