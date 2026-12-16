# LucidSieve

> **Peneira de contexto cache-estável, Vault lossless em disco, motor Anti-Amnésia para compactação e servidor MCP local para Gambiarra Infinite & OpenCode (V1 e V2) — em Node.js puro e zero dependências externas.**

---

## O que o LucidSieve faz

- **Mantém o prefixo congelado entre epochs (`Cache-Frozen Prefix`):** só limpa mensagens antigas quando um epoch avança, preservando o prompt cache do provedor.
- **Vault lossless em disco:** antes de substituir qualquer saída antiga por um stub compacto (`[LucidSieve Vault #vNNN]`), salva o texto bruto 100% intacto em disco com deduplicação SHA-256.
- **Anti-Amnesia Ledger:** registra automaticamente objetivo inicial, pins, arquivos editados (inclusive patches multi-arquivo), comandos verificados, erros ativos e índices do Vault, injetando `<lucidsieve-anchor-ledger>` na compactação.
- **Adaptação multi-provedor e janelas pequenas:** lê o limite real de contexto do host (`hostConfig.provider`, `client.config.providers()`, `client.provider.list()`) e adapta automaticamente a janela em modelos menores (AI Horde, BeaverAI/KoboldCPP, LLM7, OpenRouter Free, Kilo Auto, GGUF/0.8B–8B), mantendo o perfil completo intocado em modelos grandes (`128K–1M`).
- **Destiladores estruturais & proteção total:** protege mensagens de usuário, blocos `<EXTREMELY_IMPORTANT>`, `AGENTS.md`/`CLAUDE.md`/`GEMINI.md`/`HANDOFF.md`/`*.spec.md`, `todowrite`, `skill` e todas as leituras ativas da Hot Window.

---

## Perfis de uso

| Perfil | Foco | Hot Window | Logs na Fronteira | Reasoning antigo |
| :--- | :--- | :---: | :---: | :---: |
| **`performance` (padrão ativo)** | **Máxima qualidade da IA** | `8` turnos | Intactos (`frontierLogChars=0`, só limpa ANSI/spinner) | Preservado (`0`) |
| **`balanced`** | Equilíbrio tokens + cache | `6` turnos | Destilados acima de `4.200` chars | Arquiva `> 1.200` chars |
| **`accelerated`** | Máxima economia USD | `2` turnos | Destilados acima de `2.800` chars | Arquiva `> 600` chars |

A configuração ativa fica em [`lucidsieve.config.json`](./lucidsieve.config.json) e recarrega via **hot-reload** sem precisar reiniciar o OpenCode/Gambiarra Infinite.

---

## Comandos principais

```bash
# Rodar toda a suíte de testes
npm test

# Instalar / verificar / remover no Gambiarra Infinite & OpenCode
npm run install:opencode
npm run doctor
npm run uninstall:opencode

# Laboratório de testes e simuladores
npm run lab                 # Roda todos os 7 cenários em sandbox isolada
npm run lab:versions        # Simula e compara as versões (v1.0 -> v2.0 -> v3.0 -> v3.1 AI-First vs Economia)
npm run lab -- --compare    # Comparador A/B/C com custo USD e cache hit
npm run lab:ui              # Abre o Laboratório Web interativo (http://127.0.0.1:4747)
npm run lab:shadow          # Modo Shadow (0 mutações, apenas observação e trace)
npm run lab:off             # Desativa Test Mode / Tracing
```

---

## Ferramentas MCP locais (`lucidsieve-mcp`)

| Tool | Função |
| :--- | :--- |
| `lucidsieve_vault_recall` | Recupera linhas exatas ou trechos por regex de `#vNNN` (com teto seguro `max_chars`) |
| `lucidsieve_vault_search` | Busca por palavra-chave ou regex (ReDoS-safe) em todo o Vault da sessão e sessões recentes |
| `lucidsieve_anchor_pin` | Fixa/remove/lista decisões, restrições e invariantes que nunca podem sumir na compactação |
| `lucidsieve_context_pulse` | Diagnóstico rápido de pressão de contexto, economia, epochs e Vault |
| `lucidsieve_session_handoff` | Gera um resumo estruturado pronto para iniciar uma nova sessão sem perder contexto |

---

## Segurança e reversibilidade

- **Zero dependências externas**, **100% local**, **custo zero** além da sua própria sessão do OpenCode/Gambiarra Infinite.
- Todos os hooks são isolados em `try/catch`: qualquer falha interna nunca interrompe a conversa.
- Antes de instalar, o script cria backup automático do seu `opencode.json` em `opencode.json.lucidsieve-bak`.
