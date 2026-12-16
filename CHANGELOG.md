# Changelog

Todas as evoluções principais do LucidSieve e seus perfis simuláveis via `npm run lab:versions`.

## [v4.0.0] — Suporte Universal Multi-Agente (Gemini, Codex, Cursor, Claude & OpenCode)
- **Ponte universal de hooks (`src/adapters/universal-hook.mjs`):** integração nativa para **Claude Code** (`PostToolUse` + `PreCompact`) e **Gemini CLI** (`AfterTool` + `PreCompress`) gravando no Lossless Vault e injetando `<lucidsieve-anchor-ledger>` na compactação.
- **Instalador e desinstalador multi-agente (`scripts/install-agents.mjs`):** instalação idempotente com backup automático para **OpenCode / Gambiarra Infinite**, **Claude Code** (`~/.claude.json` + `~/.claude/settings.json`), **Gemini CLI** (`~/.gemini/settings.json`), **OpenAI Codex CLI** (`~/.codex/config.toml`) e **Cursor** (`~/.cursor/mcp.json` + `~/.cursor/rules/lucidsieve.mdc`).
- **6ª tool MCP (`lucidsieve_vault_store`):** permite que qualquer agente MCP (incluindo Cursor e Codex) arquive logs/payloads gigantes no Vault e receba um resumo estruturado com `#vNNN`.
- Adicionada licença **MIT** (`LICENSE`) e testes completos dos 5 adaptadores em `tests/multi-agent-adapters.test.mjs`.

## [v3.2.0] — Simulador de Versões & Multi-Provedor Gambiarra Infinite
- **Version Evolution Simulator (`src/lab/versions.mjs`):** compara lado a lado `Baseline`, `v1.0.0`, `v2.0.0`, `v3.0.0`, `v3.1.0 AI-First` e `v3.1.0 Economia` via CLI (`npm run lab:versions`) e API Web (`POST /api/versions`).
- **Cobertura multi-provedor ampliada (`src/core/tokens.mjs`, `src/plugin/index.mjs`):** descoberta de `limit.context` via `hostConfig.provider`, `client.config.providers()` e `client.provider.list()`, além de fallbacks para OpenCode Free, Kilo AI (`Tinsel Alpha 1M`, `Beam 1M`, `Nemotron`, `ERNIE`, `Flint`, `Glyph`, `Particle`), AI Horde, BeaverAI/KoboldCPP/GGUF/NVFP4, LLM7, Vireonix, JarvisClaw e OpenRouter Free.
- **Adaptação automática para janelas curtas (`adaptConfigForContextLimit`):** ajusta `hotTurns`, tetos de saída e compactação apenas quando `contextLimit <= 65536`.

## [v3.1.0] — Perfil AI-First Performance (`performance`)
- Adicionado `PERFORMANCE_PRESET` em `src/core/config.mjs` e ativado em `lucidsieve.config.json`: `hotTurns: 8`, `frontierLogChars: 0`, `maxHotToolOutputChars: 32000`, `maxOldReasoningChars: 0`, `cacheRoiGate: false`, `maxLedgerChars: 7500` e compactação em `62%`.
- Janela de contexto ao redor de falhas ampliada em `distillTestOutput` (`[-4, +4]`, até 40 linhas).

## [v3.0.0] — Cache-Frozen Prefix, Sinais Estruturais & Baixa Latência
- **Prefixo congelado entre epochs**, **Cache-ROI dinâmico por modelo** (`resolveCacheWritePenalty`), **Frontier Distillation multi-mensagem**, **Rule 2 com faixa de linhas**, **Rule 8 (`old-reasoning`)**, **destiladores estruturais** (`distillTestOutput`, `distillSearchOutput`, `distillJsonSummary`), **compactação por orçamento de prioridade**, cache write-through + batch-flush do Vault, hot-reload de config, ReDoS guard, `max_chars` no recall e `lucidsieve_session_handoff`.

## [v2.0.0] — Cache-Profitable & Test Lab
- Regras **Rule 6 (`oversized-write-input`)** e **Rule 7 (`hot-soft-trim`)**, **Frontier Distillation**, **Cache-ROI Gate**, proteção multi-arquivo em `apply_patch` e **Test Lab interativo** com simulador USD.

## [v1.0.0] — Fundação Epoch Pruner, Lossless Vault & Anti-Amnesia Ledger
- Regras 1–5 (`dedup`, `superseded-read`, `resolved-error`, `oversized-output`, `base64-image`), Vault lossless SHA-256, servidor MCP local em Node.js puro e plugin dual OpenCode V1 + V2.
