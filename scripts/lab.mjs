#!/usr/bin/env node
import { runComparison } from '../src/lab/compare.mjs';
import {
  applyConfigPreset,
  getLiveTestModeStatus,
  listScenarios,
  runAllScenarios,
  runScenario,
  setLiveTestMode,
} from '../src/lab/engine.mjs';
import { runVersionSimulation } from '../src/lab/versions.mjs';
import { startLabServer } from '../src/lab/web-server.mjs';

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m',
};

function parseArgs(argv) {
  const opts = {
    ui: false,
    json: false,
    list: false,
    status: false,
    compare: false,
    versions: false,
    applyWinner: false,
    mode: null,
    scenario: null,
    port: 4747,
    turns: undefined,
    outputKb: undefined,
    hotTurns: undefined,
    cacheEpochStep: undefined,
    maxOldToolOutputChars: undefined,
    model: undefined,
    dryRun: false,
    accelerated: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ui' || a === 'ui') opts.ui = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--list') opts.list = true;
    else if (a === '--status') opts.status = true;
    else if (a === '--compare' || a === 'compare') opts.compare = true;
    else if (a === '--versions' || a === 'versions') opts.versions = true;
    else if (a === '--apply-winner') opts.applyWinner = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--accelerated' || a === '--fast') opts.accelerated = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--mode' && argv[i + 1]) opts.mode = argv[++i];
    else if ((a === '--scenario' || a === '-s') && argv[i + 1]) opts.scenario = argv[++i];
    else if (a === '--port' && argv[i + 1]) opts.port = Number(argv[++i]) || 4747;
    else if (a === '--turns' && argv[i + 1]) opts.turns = Number(argv[++i]);
    else if (a === '--output-kb' && argv[i + 1]) opts.outputKb = Number(argv[++i]);
    else if (a === '--hot-turns' && argv[i + 1]) opts.hotTurns = Number(argv[++i]);
    else if (a === '--epoch-step' && argv[i + 1]) opts.cacheEpochStep = Number(argv[++i]);
    else if (a === '--max-chars' && argv[i + 1]) opts.maxOldToolOutputChars = Number(argv[++i]);
    else if (a === '--model' && argv[i + 1]) opts.model = argv[++i];
  }
  return opts;
}

function renderBar(pct, width = 24) {
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  const filled = Math.round((clamped / 100) * width);
  return `${C.green}${'█'.repeat(filled)}${C.dim}${'░'.repeat(width - filled)}${C.reset} ${clamped.toFixed(1)}%`;
}

function fmtUsd(val) {
  const n = Number(val) || 0;
  return `${n < 0 ? '-' : ''}$${Math.abs(n).toFixed(4)}`;
}

function printComparisonReport(cmp) {
  const modelLabel = cmp.arms?.[0]?.cost?.modelLabel || cmp.model;
  console.log(
    `\n${C.bold}=== LucidSieve Comparador A/B/C (${modelLabel} · ${cmp.turns} turnos · Baseline bruto: ${cmp.rawBaselineTokens.toLocaleString()} tok) ===${C.reset}\n`,
  );

  const header = [
    'Braço'.padEnd(28),
    'Tok Finais'.padStart(11),
    'Redução'.padStart(9),
    'Freeze'.padStart(8),
    'CacheHit'.padStart(9),
    'Custo USD'.padStart(11),
    'Delta USD'.padStart(11),
    'Vault'.padStart(6),
    'Hook ms'.padStart(8),
  ].join(' | ');
  const sep = '-'.repeat(header.length);
  console.log(`${C.dim}${header}${C.reset}`);
  console.log(`${C.dim}${sep}${C.reset}`);

  for (const arm of cmp.arms || []) {
    const isWin = cmp.winner && arm.id === cmp.winner.id;
    const savedUsd = arm.cost?.savedUsd ?? 0;
    const deltaStr =
      savedUsd > 0
        ? `-${fmtUsd(savedUsd)}`
        : savedUsd < 0
          ? `+${fmtUsd(Math.abs(savedUsd))}`
          : '$0.0000';
    const row = [
      (isWin ? `* ${arm.label}` : `  ${arm.label}`).padEnd(28),
      arm.finalTokens.toLocaleString().padStart(11),
      (arm.reductionPct > 0 ? `-${arm.reductionPct}%` : '0.0%').padStart(9),
      `${arm.freezeRatioPct}%`.padStart(8),
      `${arm.cost?.cacheHitRatePct ?? 0}%`.padStart(9),
      fmtUsd(arm.cost?.optimizedUsd ?? 0).padStart(11),
      deltaStr.padStart(11),
      String(arm.vaultRefs).padStart(6),
      `${arm.avgHookMs}ms`.padStart(8),
    ].join(' | ');
    console.log(isWin ? `${C.green}${C.bold}${row}${C.reset}` : row);
  }
  console.log(`${C.dim}${sep}${C.reset}`);

  if (cmp.winner) {
    const w = cmp.winner;
    console.log(
      `\n${C.green}${C.bold}[WINNER]${C.reset} ${C.bold}${w.label}${C.reset} — ${fmtUsd(w.optimizedUsd)} (${C.green}economia ${fmtUsd(w.savedUsd)} / ${w.savingsPct}%${C.reset}, ${w.finalTokens.toLocaleString()} tok, cacheHit=${w.cacheHitRatePct}%)`,
    );
  }
}

function printVersionSimulationReport(sim) {
  console.log(
    `\n${C.bold}=== LucidSieve Simulador de Evolução de Versões (${sim.modelLabel} · ${sim.turns} turnos · Baseline bruto: ${sim.rawBaselineTokens.toLocaleString()} tok) ===${C.reset}\n`,
  );

  const header = [
    'Versão'.padEnd(23),
    'Foco'.padEnd(18),
    'Tok Finais'.padStart(11),
    'Redução'.padStart(9),
    'Freeze'.padStart(8),
    'CacheHit'.padStart(9),
    'Custo USD'.padStart(11),
    'Delta USD'.padStart(11),
    'Vault'.padStart(6),
    'Hook ms'.padStart(8),
  ].join(' | ');
  const sep = '-'.repeat(header.length);
  console.log(`${C.dim}${header}${C.reset}`);
  console.log(`${C.dim}${sep}${C.reset}`);

  for (const v of sim.versions || []) {
    const isBestCost = sim.bestCost && v.id === sim.bestCost.id;
    const isBestQuality = sim.bestQuality && v.id === sim.bestQuality.id;
    const badge = isBestQuality ? '★ ' : isBestCost ? '$ ' : '  ';
    const savedUsd = v.cost?.savedUsd ?? 0;
    const deltaStr =
      savedUsd > 0
        ? `-${fmtUsd(savedUsd)}`
        : savedUsd < 0
          ? `+${fmtUsd(Math.abs(savedUsd))}`
          : '$0.0000';

    const row = [
      `${badge}${v.label}`.padEnd(23),
      String(v.focus || '').padEnd(18),
      v.finalTokens.toLocaleString().padStart(11),
      (v.reductionPct > 0 ? `-${v.reductionPct}%` : '0.0%').padStart(9),
      `${v.freezeRatioPct}%`.padStart(8),
      `${v.cost?.cacheHitRatePct ?? 0}%`.padStart(9),
      fmtUsd(v.cost?.optimizedUsd ?? 0).padStart(11),
      deltaStr.padStart(11),
      String(v.vaultRefs).padStart(6),
      `${v.avgHookMs}ms`.padStart(8),
    ].join(' | ');

    if (isBestQuality) {
      console.log(`${C.cyan}${C.bold}${row}${C.reset}`);
    } else if (isBestCost) {
      console.log(`${C.green}${C.bold}${row}${C.reset}`);
    } else {
      console.log(row);
    }
  }
  console.log(`${C.dim}${sep}${C.reset}`);
  console.log(`\n${C.bold}Resumo por versão:${C.reset}`);
  for (const v of sim.versions || []) {
    const rules = v.rulesFired?.length > 0 ? ` | regras=[${v.rulesFired.join(', ')}]` : '';
    console.log(`  ${C.cyan}${v.version.padEnd(10)}${C.reset} ${v.summary}${C.dim}${rules}${C.reset}`);
  }
  if (sim.bestQuality) {
    console.log(
      `\n${C.cyan}${C.bold}[★ QUALIDADE IA]${C.reset} ${sim.bestQuality.label} — ${sim.bestQuality.finalTokens.toLocaleString()} tok (-${sim.bestQuality.reductionPct}%), Freeze=${sim.bestQuality.freezeRatioPct}%, CacheHit=${sim.bestQuality.cacheHitRatePct}%`,
    );
  }
  if (sim.bestCost) {
    console.log(
      `${C.green}${C.bold}[$ MENOR CUSTO]${C.reset}  ${sim.bestCost.label} — ${fmtUsd(sim.bestCost.optimizedUsd)} (economia ${fmtUsd(sim.bestCost.savedUsd)} / ${sim.bestCost.savingsPct}%)`,
    );
  }
}

function printScenarioReport(res) {
  const badge = res.passed ? `${C.green}[PASS]${C.reset}` : `${C.red}[FAIL]${C.reset}`;
  console.log(`\n${badge} ${C.bold}${res.name}${C.reset} ${C.dim}(${res.scenarioId} · ${res.durationMs}ms)${C.reset}`);

  const m = res.metrics || {};
  if (m.rawBaselineTokens && m.finalTokens !== undefined) {
    console.log(
      `  Tokens : ${m.rawBaselineTokens.toLocaleString()} -> ${m.finalTokens.toLocaleString()} (${C.green}-${(m.tokensSaved || 0).toLocaleString()} tok${C.reset})  ${renderBar(m.reductionPct)}`,
    );
  } else if (m.wouldSaveTokens) {
    console.log(
      `  Shadow : 0 bytes mutados | simulação economizaria ${C.yellow}~${m.wouldSaveTokens.toLocaleString()} tok${C.reset} (${m.wouldPruneParts} partes)`,
    );
  } else if (m.freezeRatioPct !== undefined) {
    console.log(
      `  Cache  : prefixo congelado em ${m.frozenTurns}/${m.turns} turnos (${renderBar(m.freezeRatioPct)}) | épocas avançadas: ${m.epochAdvanceTurns}`,
    );
  }

  if (res.cost) {
    const c = res.cost;
    const deltaColor = c.savedUsd >= 0 ? C.green : C.yellow;
    const sign = c.savedUsd >= 0 ? '-' : '+';
    console.log(
      `  Cost   : ${fmtUsd(c.baselineUsd)} -> ${fmtUsd(c.optimizedUsd)} (${deltaColor}${sign}${fmtUsd(Math.abs(c.savedUsd))} / ${c.savingsPct}%${C.reset}) | cacheHit=${c.cacheHitRatePct}% ${C.dim}[${c.modelLabel}]${C.reset}`,
    );
  }

  const extra = [];
  if (m.vaultRefs !== undefined) extra.push(`vault=${m.vaultRefs} refs`);
  if (m.cacheEpochsAdvanced !== undefined) extra.push(`epochs=${m.cacheEpochsAdvanced}`);
  if (m.avgHookMs !== undefined) extra.push(`avgHook=${m.avgHookMs}ms`);
  if (m.p95HookMs !== undefined) extra.push(`p95=${m.p95HookMs}ms`);
  if (Array.isArray(m.rulesFired) && m.rulesFired.length > 0) extra.push(`rules=[${m.rulesFired.join(', ')}]`);
  if (extra.length > 0) console.log(`  Stats  : ${C.cyan}${extra.join(' | ')}${C.reset}`);

  for (const a of res.assertions || []) {
    const icon = a.passed ? `${C.green}✓${C.reset}` : `${C.red}✗${C.reset}`;
    const detail = a.detail ? ` ${C.dim}(${a.detail})${C.reset}` : '';
    console.log(`    ${icon} ${a.label}${detail}`);
  }
}

function printHelp() {
  console.log(`
${C.bold}LucidSieve — Laboratório de Teste${C.reset}

Uso:
  npm run lab                                   Roda todos os 7 cenários em sandbox isolada
  npm run lab:ui                                Abre o Laboratório Web interativo (http://127.0.0.1:4747)
  npm run lab -- --compare [--turns 18 --output-kb 6 --model claude-sonnet-4] [--apply-winner]
                                                Compara Baseline vs Padrão vs Acelerado com custo USD (e opcionalmente aplica o vencedor)
  npm run lab:versions [--turns 24 --output-kb 8 --model claude-sonnet-4]
                                                Simula a evolução entre versões (v1.0 -> v2.0 -> v3.0 -> v3.1 AI-First vs Economia)
  npm run lab -- --scenario <id>                Roda um cenário específico
  npm run lab -- --scenario custom-stress --turns 30 --output-kb 8 --accelerated
  npm run lab -- --mode shadow|trace|accelerated|off   Alterna o modo de teste ao vivo em lucidsieve.config.json
  npm run lab -- --status                       Mostra o status ao vivo e últimos traces
  npm run lab -- --list                         Lista os cenários disponíveis
  npm run lab -- --json                         Saída estruturada em JSON
`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.help) {
    printHelp();
    return;
  }

  if (opts.list) {
    for (const s of listScenarios()) {
      console.log(`${C.cyan}${s.id.padEnd(22)}${C.reset} [${s.category}] ${s.name}`);
      console.log(`  ${C.dim}${s.description}${C.reset}`);
    }
    return;
  }

  if (opts.mode) {
    const res = setLiveTestMode(opts.mode);
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`${C.green}[OK]${C.reset} Modo de teste ao vivo atualizado para ${C.bold}${res.mode.toUpperCase()}${C.reset}`);
      console.log(`     Config: ${res.configPath}`);
      console.log(`     testMode: ${JSON.stringify(res.testMode)}`);
    }
    return;
  }

  if (opts.status) {
    const status = getLiveTestModeStatus();
    if (opts.json) {
      console.log(JSON.stringify(status, null, 2));
    } else {
      console.log(`${C.bold}=== LucidSieve Live Test Mode ===${C.reset}`);
      console.log(`Config        : ${status.configPath}`);
      console.log(`testMode      : ${JSON.stringify(status.testMode)}`);
      console.log(`Effective     : ${JSON.stringify(status.effectiveSettings)}`);
      console.log(`Active Session: ${status.activeSession} (vault=${status.liveVaultCount} refs, traces=${status.recentTraces.length})`);
      if (status.recentTraces.length > 0) {
        console.log(`\nÚltimos ${Math.min(5, status.recentTraces.length)} eventos de trace:`);
        for (const ev of status.recentTraces.slice(-5)) {
          console.log(`  ${C.dim}${ev.ts}${C.reset} ${C.cyan}${ev.hook}${C.reset} dryRun=${Boolean(ev.dryRun)} saved=${ev.tokensSaved ?? 0}`);
        }
      }
    }
    return;
  }

  if (opts.versions) {
    const sim = runVersionSimulation({
      turns: opts.turns,
      outputKb: opts.outputKb,
      model: opts.model,
    });
    if (opts.json) {
      console.log(JSON.stringify(sim, null, 2));
    } else {
      printVersionSimulationReport(sim);
    }
    return;
  }

  if (opts.compare) {
    const cmp = runComparison({
      turns: opts.turns,
      outputKb: opts.outputKb,
      model: opts.model,
    });
    const winnerArm = cmp.arms?.find((a) => a.id === cmp.winner?.id);
    const winnerConfig = cmp.winner?.configUsed || winnerArm?.configUsed;
    let appliedConfig = null;
    if (opts.applyWinner && cmp.winner && cmp.winner.id !== 'baseline' && winnerConfig) {
      appliedConfig = applyConfigPreset(winnerConfig);
    }

    if (opts.json) {
      console.log(JSON.stringify(appliedConfig ? { ...cmp, appliedConfig } : cmp, null, 2));
    } else {
      printComparisonReport(cmp);
      if (appliedConfig) {
        console.log(
          `\n${C.green}[APPLIED]${C.reset} Config vencedora (${C.bold}${cmp.winner.label}${C.reset}) salva em ${appliedConfig.configPath}`,
        );
      } else if (opts.applyWinner) {
        console.log(`\n${C.yellow}[INFO]${C.reset} Baseline venceu ou não possui config aplicável; nenhuma alteração gravada.`);
      } else {
        console.log(
          `${C.dim}Dica: adicione --apply-winner para aplicar a config vencedora em lucidsieve.config.json.${C.reset}`,
        );
      }
    }
    return;
  }

  if (opts.ui) {
    const { url } = await startLabServer({ port: opts.port });
    console.log(`${C.bold}${C.cyan}LucidSieve Web Test Lab rodando em ${url}${C.reset}`);
    console.log(`${C.dim}Pressione Ctrl+C para encerrar (todas as sandboxes temporárias serão limpas).${C.reset}`);
    process.on('SIGINT', () => process.exit(0));
    process.on('SIGTERM', () => process.exit(0));
    return;
  }

  if (opts.scenario) {
    const res = await runScenario(opts.scenario, opts);
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`${C.bold}=== LucidSieve Test Lab ===${C.reset}`);
      printScenarioReport(res);
    }
    if (!res.passed) process.exitCode = 1;
    return;
  }

  const suite = await runAllScenarios(opts);
  if (opts.json) {
    console.log(JSON.stringify(suite, null, 2));
  } else {
    console.log(`${C.bold}=== LucidSieve Test Lab (Suíte Completa) ===${C.reset}`);
    for (const r of suite.results) {
      printScenarioReport(r);
    }
    const summaryColor = suite.passed ? C.green : C.red;
    console.log(
      `\n${summaryColor}${C.bold}=== RESULTADO: ${suite.passedScenarios}/${suite.totalScenarios} CENÁRIOS APROVADOS (${suite.totalDurationMs}ms) ===${C.reset}`,
    );
    console.log(`${C.dim}Dica: rode "npm run lab:ui" para abrir o Laboratório Web interativo.${C.reset}`);
  }
  if (!suite.passed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`${C.red}[FAIL]${C.reset} ${err.message}`);
  process.exitCode = 1;
});
