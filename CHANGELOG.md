# Changelog

## v5.0.0

### Vault e recuperação de contexto

- As gravações passam a usar exclusão por sessão, reserva exclusiva de referências, publicação atômica do índice e retomada de snapshots pendentes válidos. A limpeza por retenção respeita a trava do escritor.
- A leitura verifica SHA-256. O reenvio de um conteúdo idêntico repara o arquivo ausente ou corrompido. Um índice inválido interrompe a gravação para evitar perda de referências.
- `npm run doctor` detecta travas, referências sem arquivo, corrupção, arquivos de referência órfãos e índices pendentes.
- `lucidsieve_vault_recall` informa a sessão de origem e permite paginar linhas gigantes com `offset`, `length` e `next_offset`. `lucidsieve_vault_search` aceita `mode="bm25"` para ordenar resultados por relevância dentro da sessão.
- `LUCIDSIEVE_BLOCKS=1` ativa deduplicação incremental em blocos de 16 KiB para novos conteúdos de pelo menos 32 KiB. Cada sessão mantém seus próprios blocos.

### Poda e memória de projeto

- A configuração distribuída do perfil `performance` ativa `costAwarePruning`. A decisão considera o sufixo afetado, a relação de preços entre escrita e leitura, o horizonte `expectedTurns` e a margem `rewriteMargin`. A pressão de contexto pode antecipar a poda.
- O perfil opcional `adaptive` ajusta a quantidade de mensagens protegidas conforme a ocupação da janela.
- `lucidsieve_anchor_pin` aceita `scope="project"` para compartilhar decisões entre sessões do mesmo projeto. Esses pins ficam fora da expiração automática das sessões e participam do orçamento de compactação. `LUCIDSIEVE_PROJECT_ROOT` define uma raiz comum para os clientes.

### Laboratório e validação

- O simulador credita mensagens preservadas antes da primeira edição. Traces antigos sem essa informação continuam usando a estimativa binária. Os traces novos registram o prefixo preservado e os parâmetros da decisão.
- `npm run lab:matrix` compara 9, 18, 36 e 72 turnos com as regras antiga e nova, incluindo o perfil adaptativo e os dois modelos de cache.
- `npm run lab:quality` verifica retenção de objetivo e restrição em cinco blocos de compactação e recuperação exata de um arquivo em 100 mensagens. Um adaptador externo é opcional para avaliar respostas de um agente.
- A suíte passa de 61 para 75 testes. A cobertura inclui gravações concorrentes entre processos, reparação, isolamento, paginação, blocos, busca, pins e custo. A inicialização MCP verifica a versão contra `package.json`.

### Compatibilidade e migração

- A recuperação por referência fica restrita à sessão resolvida. A busca regex entre sessões requer `crossSession: true` na API Node. No MCP, informe `session_id` para consultar outra sessão.
- Sessões sem ID usam o projeto como referência. Para dados antigos, informe `default` ou o nome da pasta normalizada anterior. IDs que exigiam substituição, truncamento ou nomes reservados agora usam hash.
- As gravações do Vault passam a persistir imediatamente. `flushVaultIndex` permanece disponível por compatibilidade. Uma trava residual após interrupção abrupta exige verificar se há escritores ativos antes de removê-la.
- Atualize todos os clientes antes de ativar blocos, pois versões anteriores não leem esse formato. O formato de texto continua sendo o padrão. Faça backup dos dados e da configuração antes de migrar.
- Configurações antigas podem ativar a nova política com `costAwarePruning: true`. O perfil `adaptive` sempre usa a decisão econômica.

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
