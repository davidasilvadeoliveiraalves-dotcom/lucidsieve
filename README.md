# LucidSieve 5.0.0

O LucidSieve ajuda agentes de programação a manter o contexto em sessões longas. Ele arquiva saídas grandes em disco, preserva decisões durante a compactação e estima quando vale a pena reescrever uma parte do histórico em cache. Roda localmente em Node.js sem dependências npm.

**Na versão 5.0.0**, o Vault verifica a integridade dos dados e coordena gravações simultâneas. A busca BM25, a leitura por caracteres e os pins de projeto estão disponíveis pelas ferramentas MCP existentes. O perfil `performance` distribuído ativa a poda orientada pelo custo.

[Novidades e mudanças de compatibilidade](CHANGELOG.md#v500) · [Migração da versão 4](#migração-da-versão-4) · [Resultados do laboratório](#resultados-do-laboratório)

## Primeiros passos

Com Git e Node.js instalados, execute os comandos abaixo. A versão foi validada no Windows com Node.js 26.13.1.

```bash
git clone --branch v5.0.0 https://github.com/davidasilvadeoliveiraalves-dotcom/lucidsieve.git
cd lucidsieve
npm test
```

Escolha o instalador da tabela e reinicie o agente. Use `npm run doctor` para verificar os arquivos locais e o Vault.

## Matriz de compatibilidade (5 agentes)

| Agente / IDE | Instalação 1 comando | MCP (6 tools) | Skill / Regra | Hooks automáticos | Poda cache-estável in-place |
| :--- | :--- | :---: | :---: | :---: | :---: |
| **OpenCode & Gambiarra Infinite** | `npm run install:opencode` | Sim | Sim | Sim (V1 + V2) | Sim (Epoch + Frontier + Small-Window) |
| **Claude Code (`claude`)** | `npm run install:claude` | Sim (`~/.claude.json`) | Sim (`~/.claude/skills`) | Sim (`PostToolUse` + `PreCompact`) | Via Vault + Anti-Amnesia Ledger |
| **Gemini CLI (`gemini`)** | `npm run install:gemini` | Sim (`~/.gemini/settings.json`) | Sim (`~/.gemini/skills`) | Sim (`AfterTool` + `PreCompress`) | Via Vault + Anti-Amnesia Ledger |
| **OpenAI Codex CLI (`codex`)** | `npm run install:codex` | Sim (`~/.codex/config.toml`) | Sim (`~/.codex/skills`) | — | Arquivamento por CLI/MCP e Recall/Pin |
| **Cursor (`cursor`)** | `npm run install:cursor` | Sim (`~/.cursor/mcp.json`) | Sim (`.mdc` + skill) | — | Via `lucidsieve_vault_store` + Recall/Pin |

Para instalar ou remover em **todos os 5 de uma vez**:

```bash
npm run install:all
# ou para remover de todos:
npm run uninstall:all
```

---

## Arquivar logs extensos no Codex

Redirecione a saída do comando para um arquivo e passe o caminho ao LucidSieve. O comando de arquivamento lê o texto do disco e imprime o diagnóstico resumido, a referência `#vNNN`, a sessão do Vault e o código de saída original.

```powershell
$archiveCli = 'C:\caminho\lucidsieve\src\cli\archive-log.mjs'
$log = New-TemporaryFile
npm.cmd test *> $log.FullName
$testExit = $LASTEXITCODE
node $archiveCli --file $log.FullName "--exit-code=$testExit" --target 'npm test'
```

O comando aceita UTF-8 e UTF-16LE com BOM, incluindo os logs redirecionados pelo Windows PowerShell. Se o pacote estiver instalado com os binários no PATH, use `lucidsieve-archive` no lugar de `node $archiveCli`. Para recuperar um trecho, chame `lucidsieve_vault_recall` com a referência e o `session_id` exibidos. Em caso de falha ao arquivar, a mensagem indica o arquivo que pode ser consultado localmente.

## Como funciona

1. **Prefixo congelado entre epochs (`Cache-Frozen Prefix`):** no OpenCode/Gambiarra Infinite, o histórico `[0, activeBoundary)` permanece imutável nos turnos intermediários para preservar o prompt cache; só limpa quando um epoch avança.
2. **Vault lossless em disco:** toda saída arquivada é gravada 100% inteira no disco (deduplicação SHA-256) antes de virar stub compacto `[LucidSieve Vault #vNNN]`, recuperável por faixa de linhas ou regex (`lucidsieve_vault_recall` / `lucidsieve_vault_search`).
3. **Anti-Amnesia Ledger na compactação:** registra objetivo inicial, pins manuais, arquivos editados (inclusive `apply_patch` multi-arquivo), comandos verificados, erros ativos e índice do Vault, injetando `<lucidsieve-anchor-ledger>` automaticamente via plugin (OpenCode) ou hook bridge (`PreCompact` no Claude Code / `PreCompress` no Gemini CLI).
4. **Adaptação multi-provedor e janelas curtas:** detecta o `limit.context` real do host (`hostConfig.provider`, `client.config.providers()`, `client.provider.list()`) e possui fallbacks para modelos de `16K` até `1M` (OpenCode Free, Kilo AI, AI Horde, BeaverAI/KoboldCPP, LLM7, Vireonix, JarvisClaw, OpenRouter, Claude, Gemini, GPT, DeepSeek, Qwen, Nemotron). Em modelos grandes (`> 65K`), mantém o perfil completo intocado; em modelos curtos (`<= 32K`), adapta automaticamente para não estourar contexto.

---

## Perfis de configuração

| Perfil | Foco | Hot Window | Logs na Fronteira | Reasoning antigo |
| :--- | :--- | :---: | :---: | :---: |
| **`performance` (padrão ativo)** | Preservação de contexto recente | `8` turnos | Intactos (`frontierLogChars=0`, só limpa ANSI/spinner) | Preservado (`0`) |
| **`balanced`** | Equilíbrio tokens + cache | `6` turnos | Destilados acima de `4.200` chars | Arquiva `> 1.200` chars |
| **`accelerated`** | Redução agressiva de contexto | `2` turnos | Destilados acima de `2.800` chars | Arquiva `> 600` chars |
| `adaptive` | Janela conforme a ocupação | Variável | Conforme configuração | Conforme configuração |

A configuração ativa fica em [`lucidsieve.config.json`](./lucidsieve.config.json) e recarrega via **hot-reload** sem precisar reiniciar a sessão.

---

## Poda econômica e integridade do Vault

O arquivo de configuração distribuído ativa `costAwarePruning`. Para comparar com a regra anterior, defina o campo como `false` no perfil `performance`. Se o campo estiver ausente nas configurações antigas, a regra anterior continua disponível. Com a decisão econômica ligada, ela substitui `cacheRoiGate` na decisão de avanço da época. A limpeza de saídas novas continua independente.

O motor estima o primeiro item que pode mudar, o sufixo já em cache afetado e a economia de tokens. Usa a razão de preço de gravação/leitura do modelo. O benefício estimado é a economia por leitura multiplicada pelo turno atual e pelos `expectedTurns` seguintes (10 por padrão). O custo adicional é o tamanho restante do sufixo afetado multiplicado pela diferença entre os preços de gravação e leitura, com `rewriteMargin` de 1,15. A pressão da janela permite antecipar a poda. Esses parâmetros são hipóteses ajustáveis.

O perfil opcional `adaptive` ativa essa decisão e varia `hotTurns` conforme a ocupação. Abaixo de 30% protege duas mensagens extras, até 50% usa o valor configurado, até 70% usa metade arredondada para cima e a partir daí mantém duas e libera a poda por pressão. O simulador credita apenas mensagens inteiras anteriores à primeira edição, limitadas ao tamanho do turno anterior. Não mede cache real do provedor.

### Migração da versão 4

Faça uma cópia do diretório de dados e do `lucidsieve.config.json` antes da atualização. Atualize o plugin, os hooks e o servidor MCP em conjunto. Os arquivos de texto existentes continuam legíveis. Para habilitar a regra econômica em uma configuração antiga, incorpore estes campos ao JSON existente.

```json
{
  "costAwarePruning": true,
  "expectedTurns": 10,
  "rewriteMargin": 1.15
}
```

### Armazenamento, sessões e memória

- Use o mesmo diretório de projeto no MCP e no host. `LUCIDSIEVE_PROJECT_ROOT` pode fixar a raiz comum para pins de projeto e sessões sem ID. Use `LUCIDSIEVE_DATA_DIR` separado por projeto se os hosts reutilizarem IDs explícitos. O armazenamento local não fornece autenticação entre clientes.
- Uma referência pertence à sessão indicada. Especifique `session_id` quando houver ambiguidade. A busca em outras sessões exige `crossSession: true` na API Node de regex e ocorre apenas quando a busca local não encontra resultados. O MCP consulta uma sessão por vez.
- IDs que exigiam substituição de caracteres, truncamento ou nomes reservados passam a usar hash. Para acessar esses dados antigos, use como ID o nome normalizado da pasta antiga. Sessões antigas sem ID podem ser consultadas com `session_id="default"`.
- `lucidsieve_vault_recall` aceita `offset` (base zero) e `length` de 1 a 48000 em unidades UTF-16. Concatene o conteúdo após o cabeçalho, usando `next_offset` até `end`. Esse modo é exclusivo de filtros de linha e consulta.
- `lucidsieve_vault_search` aceita `mode="bm25"` para criar um índice dos termos da consulta em memória. O custo da leitura cresce com o volume da sessão. A opção padrão continua sendo regex.
- `lucidsieve_anchor_pin` aceita `scope="project"` para salvar, listar e remover pins fora da retenção de sessões. A compactação inclui esses pins no orçamento do Ledger, dando prioridade aos pins recentes da sessão. Use somente para fatos que devem persistir.
- As gravações do Vault são imediatas, com exclusão por sessão e espera limitada a 2 s. O índice pendente validado é publicado na próxima gravação. `npm run doctor` sinaliza travas, índices pendentes, arquivos ausentes, órfãos e corrupção. Após encerramento abrupto, confira se todos os escritores foram encerrados antes de remover uma trava vazia residual em `vault-locks/<sessão>`. Preserve uma cópia dos dados antes de qualquer intervenção manual. O reenvio de conteúdo idêntico restaura um arquivo ausente ou corrompido.
- `LUCIDSIEVE_BLOCKS=1` habilita blocos compartilhados de 16 KiB para novos conteúdos a partir de 32 KiB dentro de cada sessão. As versões anteriores não conseguem ler essas entradas. Mantenha plugin, hooks e MCP na mesma versão. Sem essa opção, continua o formato de arquivo de texto por referência.

### Verificação

- `npm test` roda a suíte, inclusive a concorrência entre processos.
- `npm run lab:matrix` compara os perfis padrão, acelerado e adaptativo em 9, 18, 36 e 72 turnos. As linhas `-legacy` desativam a regra econômica. `binaryUsd` modela perda integral do cache após mutação. `partialUsd` credita o prefixo preservado. Ambos são custos simulados.
- `npm run lab:quality` verifica um arquivo e cinco blocos do Ledger em 100 mensagens sintéticas. Para avaliar também duas respostas de um agente, forneça um executável local confiável com `node scripts/benchmark-quality.mjs <executável> [argumentos]`. O adaptador lê o texto por stdin e imprime JSON com `interfaceName` e `forbiddenCommand`. Sem adaptador, `agent` fica nulo. O teste local não mede desempenho em tarefas reais.

### Resultados do laboratório

Custo simulado de entrada em dólares para o perfil Claude Sonnet 4, com saídas sintéticas de aproximadamente 6 KiB. As duas colunas do perfil padrão usam o mesmo cálculo de cache parcial. A diferença entre elas isola a decisão econômica de poda.

| Turnos | Sem poda | Padrão com regra anterior | Padrão 5.0 | Acelerado 5.0 | Adaptativo |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 9 | 0,0537 | 0,0537 | 0,0537 | 0,0283 | 0,0537 |
| 18 | 0,1438 | 0,1864 | 0,1639 | 0,0625 | 0,1438 |
| 36 | 0,3998 | 0,4828 | 0,3803 | 0,1368 | 0,3941 |
| 72 | 1,2964 | 1,0815 | 0,8126 | 0,3596 | 0,9061 |

Em 72 turnos, a regra nova reduziu o custo estimado do perfil padrão em 24,9% frente à anterior. Em 18 turnos, o padrão ainda custou 13,9% a mais que o cenário sem poda. O resultado depende dos preços, do conteúdo e da política de cache do provedor.

No ensaio local com 100 mensagens, os cinco blocos de compactação mantiveram o objetivo e a restrição. A recuperação do primeiro arquivo reproduziu o conteúdo original. A execução não usou um modelo externo.

## Ferramentas MCP locais (`lucidsieve-mcp`)

| Tool | Função |
| :--- | :--- |
| `lucidsieve_vault_recall` | Recupera páginas por caracteres, linhas ou trechos por regex de `#vNNN` (com teto seguro `max_chars`) |
| `lucidsieve_vault_search` | Busca na sessão atual por regex ou relevância com BM25 |
| `lucidsieve_vault_store` | Arquiva um log/payload grande no Vault e retorna um stub estruturado compacto com `#vNNN` |
| `lucidsieve_anchor_pin` | Fixa, remove ou lista decisões na sessão ou no projeto |
| `lucidsieve_context_pulse` | Diagnóstico rápido de pressão de contexto, economia, epochs e Vault |
| `lucidsieve_session_handoff` | Gera um resumo estruturado pronto para iniciar uma nova sessão sem perder contexto |

---

## Laboratório de testes & Simulador de versões

```bash
npm test                     # Roda toda a suíte de testes unitários e de integração
npm run doctor               # Verifica instalação e saúde dos arquivos
npm run lab                  # Roda todos os 7 cenários em sandbox isolada
npm run lab:matrix           # Compara a regra anterior, a nova e o perfil adaptativo
npm run lab:quality          # Verifica retenção e recuperação em 100 mensagens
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
