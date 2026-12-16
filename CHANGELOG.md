# Changelog

Todas as evoluções principais do LucidSieve e seus perfis simuláveis via `npm run lab:versions`.

## [v3.2.0] — Simulador de Versões & Repositório Git
- **Version Evolution Simulator (`src/lab/versions.mjs`):** compara lado a lado `Baseline`, `v1.0.0`, `v2.0.0`, `v3.0.0`, `v3.1.0 AI-First` e `v3.1.0 Economia` na mesma transcrição via CLI (`npm run lab:versions`) e API Web (`POST /api/versions`).
- **Cobertura multi-provedor ampliada (`src/core/tokens.mjs`, `src/plugin/index.mjs`):** descoberta de `limit.context` via `hostConfig.provider`, `client.config.providers()` e `client.provider.list()`, além de fallbacks para OpenCode Free, Kilo AI (`Tinsel Alpha 1M`, `Beam 1M`, `Nemotron`, `ERNIE`, `Flint`, `Glyph`, `Particle`), AI Horde, BeaverAI/KoboldCPP/GGUF/NVFP4, LLM7, Vireonix, JarvisClaw e OpenRouter Free.
- **Adaptação automática para janelas curtas (`adaptConfigForContextLimit`):** ajusta `hotTurns`, tetos de saída e compactação apenas quando `contextLimit <= 65536`.

## [v3.1.0] — Perfil AI-First Performance (`performance`)
- Adicionado `PERFORMANCE_PRESET` em `src/core/config.mjs` e ativado em `lucidsieve.config.json`: `hotTurns: 8`, `frontierLogChars: 0`, `maxHotToolOutputChars: 32000`, `maxOldReasoningChars: 0`, `cacheRoiGate: false`, `maxLedgerChars: 7500` e compactação em `62%`.
- Janela de contexto ao redor de falhas ampliada em `distillTestOutput` (`[-4, +4]`, até 40 linhas).

## [v3.0.0] — Cache-Frozen Prefix, Sinais Estruturais & Baixa Latência
- **Prefixo congelado entre epochs:** bloqueio de mutações em `[0, activeBoundary)` fora de turnos com avanço de epoch.
- **Cache-ROI dinâmico por modelo** (`resolveCacheWritePenalty`) e `bigChunk` subordinado ao ROI.
- **Frontier Distillation multi-mensagem** e **Rule 2 com faixa de linhas** (`extractReadRange` / `isReadSuperseded` poupando leituras disjuntas).
- **Rule 8 (`old-reasoning`):** arquivamento opcional de `reasoning`/`thinking` antigo fora da Hot Window.
- **Destiladores estruturais:** `distillTestOutput`, `distillSearchOutput` (agrupamento por arquivo) e `distillJsonSummary`.
- **Compactação por orçamento de prioridade** preservando sempre Objetivo, Erros Ativos, Pins e Rubrica.
- **Performance de I/O:** cache write-through para `ledger.json` e `vault-index.json`, `flushVaultIndex` em lote, throttle de `touchActiveSession`, hot-reload de config (`createConfigLoader`), ReDoS guard (`buildSafeRegex`), `max_chars` no `lucidsieve_vault_recall` e nova tool `lucidsieve_session_handoff`.

## [v2.0.0] — Cache-Profitable & Test Lab
- Regras **Rule 6 (`oversized-write-input`)** e **Rule 7 (`hot-soft-trim`)**.
- **Frontier Distillation** (`frontier-noise-clean` e `frontier-log-trim`) com `prefixMutated: false`.
- **Cache-ROI Gate** e proteção multi-arquivo em `apply_patch`.
- **Test Lab interativo** com simulador de custo USD/Prompt-Cache, comparador A/B/C e replay customizado.

## [v1.0.0] — Fundação Epoch Pruner, Lossless Vault & Anti-Amnesia Ledger
- Regras 1–5 (`dedup`, `superseded-read`, `resolved-error`, `oversized-output`, `base64-image`) com `hotTurns` e epoch stepping.
- Vault lossless com deduplicação SHA-256 e servidor MCP local em Node.js puro (zero dependências).
- Plugin dual OpenCode V1 + V2 com orquestração proativa de compactação e injeção de `<lucidsieve-anchor-ledger>`.
