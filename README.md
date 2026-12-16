# LucidSieve

> **Peneira de contexto cache-estável, Vault lossless em disco, motor Anti-Amnésia para compactação, ponte universal de hooks e servidor MCP local — em Node.js puro e zero dependências externas.**
>
> Compatível com **OpenCode / Gambiarra Infinite**, **Claude Code**, **Gemini CLI**, **OpenAI Codex CLI** e **Cursor**.

---

## Matriz de compatibilidade (5 agentes)

| Agente / IDE | Instalação 1 comando | MCP (6 tools) | Skill / Regra | Hooks automáticos | Poda cache-estável in-place |
| :--- | :--- | :---: | :---: | :---: | :---: |
| **OpenCode & Gambiarra Infinite** | `npm run install:opencode` | Sim | Sim | Sim (V1 + V2) | Sim (Epoch + Frontier + Small-Window) |
| **Claude Code (`claude`)** | `npm run install:claude` | Sim (`~/.claude.json`) | Sim (`~/.claude/skills`) | Sim (`PostToolUse` + `PreCompact`) | Via Vault + Anti-Amnesia Ledger |
| **Gemini CLI (`gemini`)** | `npm run install:gemini` | Sim (`~/.gemini/settings.json`) | Sim (`~/.gemini/skills`) | Sim (`AfterTool` + `PreCompress`) | Via Vault + Anti-Amnesia Ledger |
| **OpenAI Codex CLI (`codex`)** | `npm run install:codex` | Sim (`~/.codex/config.toml`) | Sim (`~/.codex/skills`) | — | Via `lucidsieve_vault_store` + Recall/Pin |
| **Cursor (`cursor`)** | `npm run install:cursor` | Sim (`~/.cursor/mcp.json`) | Sim (`.mdc` + skill) | — | Via `lucidsieve_vault_store` + Recall/Pin |

Para instalar ou remover em **todos os 5 de uma vez**:

```bash
npm run install:all
# ou para remover de todos:
npm run uninstall:all
```

---

## Como funciona

1. **Prefixo congelado entre epochs (`Cache-Frozen Prefix`):** no OpenCode/Gambiarra Infinite, o histórico `[0, activeBoundary)` permanece imutável nos turnos intermediários para preservar o prompt cache; só limpa quando um epoch avança.
2. **Vault lossless em disco:** toda saída arquivada é gravada 100% inteira no disco (deduplicação SHA-256) antes de virar stub compacto `[LucidSieve Vault #vNNN]`, recuperável por faixa de linhas ou regex (`lucidsieve_vault_recall` / `lucidsieve_vault_search`).
3. **Anti-Amnesia Ledger na compactação:** registra objetivo inicial, pins manuais, arquivos editados (inclusive `apply_patch` multi-arquivo), comandos verificados, erros ativos e índice do Vault, injetando `<lucidsieve-anchor-ledger>` automaticamente via plugin (OpenCode) ou hook bridge (`PreCompact` no Claude Code / `PreCompress` no Gemini CLI).
4. **Adaptação multi-provedor e janelas curtas:** detecta o `limit.context` real do host (`hostConfig.provider`, `client.config.providers()`, `client.provider.list()`) e possui fallbacks para modelos de `16K` até `1M` (OpenCode Free, Kilo AI, AI Horde, BeaverAI/KoboldCPP, LLM7, Vireonix, JarvisClaw, OpenRouter, Claude, Gemini, GPT, DeepSeek, Qwen, Nemotron). Em modelos grandes (`> 65K`), mantém o perfil completo intocado; em modelos curtos (`<= 32K`), adapta automaticamente para não estourar contexto.

---

## Perfis de configuração

| Perfil | Foco | Hot Window | Logs na Fronteira | Reasoning antigo |
| :--- | :--- | :---: | :---: | :---: |
| **`performance` (padrão ativo)** | **Máxima qualidade da IA** | `8` turnos | Intactos (`frontierLogChars=0`, só limpa ANSI/spinner) | Preservado (`0`) |
| **`balanced`** | Equilíbrio tokens + cache | `6` turnos | Destilados acima de `4.200` chars | Arquiva `> 1.200` chars |
| **`accelerated`** | Máxima economia USD | `2` turnos | Destilados acima de `2.800` chars | Arquiva `> 600` chars |

A configuração ativa fica em [`lucidsieve.config.json`](./lucidsieve.config.json) e recarrega via **hot-reload** sem precisar reiniciar a sessão.

---

## Ferramentas MCP locais (`lucidsieve-mcp`)

| Tool | Função |
| :--- | :--- |
| `lucidsieve_vault_recall` | Recupera linhas exatas ou trechos por regex de `#vNNN` (com teto seguro `max_chars`) |
| `lucidsieve_vault_search` | Busca por palavra-chave ou regex (ReDoS-safe) no Vault da sessão e sessões recentes |
| `lucidsieve_vault_store` | Arquiva um log/payload grande no Vault e retorna um stub estruturado compacto com `#vNNN` |
| `lucidsieve_anchor_pin` | Fixa/remove/lista decisões, restrições e invariantes que nunca podem sumir na compactação |
| `lucidsieve_context_pulse` | Diagnóstico rápido de pressão de contexto, economia, epochs e Vault |
| `lucidsieve_session_handoff` | Gera um resumo estruturado pronto para iniciar uma nova sessão sem perder contexto |

---

## Laboratório de testes & Simulador de versões

```bash
npm test                     # Roda toda a suíte de testes unitários e de integração
npm run doctor               # Verifica instalação e saúde dos arquivos
npm run lab                  # Roda todos os 7 cenários em sandbox isolada
npm run lab:versions         # Compara a evolução v1.0 -> v2.0 -> v3.0 -> v3.1 AI-First vs Economia
npm run lab -- --compare     # Comparador A/B/C com simulação de custo USD e cache hit
npm run lab:ui               # Abre o Laboratório Web interativo (http://127.0.0.1:4747)
npm run lab:shadow           # Modo Shadow (0 mutações, apenas observação e trace)
```

---

## Segurança e reversibilidade

- **Zero dependências npm**, **100% local**, **sem API paga externa**.
- Todos os hooks rodam isolados em `try/catch` (*fail-open*): uma falha interna nunca trava o seu agente.
- Todos os instaladores criam backup automático (`*.lucidsieve-bak`) antes da primeira edição e possuem desinstalação limpa.
- Licença **MIT** ([LICENSE](./LICENSE)).
