# LucidSieve 6.0.0

O LucidSieve ajuda agentes de programação a manter o contexto em sessões longas. Ele arquiva saídas grandes em disco, preserva decisões durante a compactação e estima quando vale a pena reescrever uma parte do histórico em cache. Roda localmente em Node.js sem dependências npm.

**O perfil padrão da 6.0 é `adaptive`.** O plugin resume logs novos antes de entrarem no cache. Para o histórico antigo, compara quanto cada corte economiza com o custo de regravar o trecho alterado. Em uma simulação local de 18 mensagens, o custo de entrada passou de 20% acima da referência sem poda na 5.1 para 43,7% abaixo na 6.0.

[Novidades](CHANGELOG.md#v600) · [Perfis e migração](#perfis-de-configuração) · [Resultados do laboratório](#resultados-do-laboratório)

## Primeiros passos

Na raiz desta cópia do projeto, confira a versão e execute os testes. A validação local usou Windows e Node.js 26.13.1.

```bash
node -p "require('./package.json').version"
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

Passe `--exit-code` para informar o resultado do processo. Um código zero evita que o LucidSieve interprete exemplos de erro como falhas. Sem o parâmetro, o resumo usa os sinais do texto e a CLI retorna zero se conseguir arquivar o log.

O comando aceita UTF-8 e UTF-16LE com BOM, incluindo os logs redirecionados pelo Windows PowerShell. Se o pacote estiver instalado com os binários no PATH, use `lucidsieve-archive` no lugar de `node $archiveCli`. Para recuperar um trecho, chame `lucidsieve_vault_recall` com a referência e o `session_id` exibidos. Em caso de falha ao arquivar, a mensagem indica o arquivo que pode ser consultado localmente.

## Como funciona

1. **Prefixo congelado entre epochs (`Cache-Frozen Prefix`):** no OpenCode/Gambiarra Infinite, o histórico `[0, activeBoundary)` permanece imutável nos turnos intermediários para preservar o prompt cache; só limpa quando um epoch avança.
2. **Vault lossless em disco:** toda saída arquivada é gravada 100% inteira no disco (deduplicação SHA-256) antes de virar stub compacto `[LucidSieve Vault #vNNN]`, recuperável por faixa de linhas ou regex (`lucidsieve_vault_recall` / `lucidsieve_vault_search`).
3. **Anti-Amnesia Ledger na compactação:** registra objetivo inicial, pins manuais, arquivos editados (inclusive `apply_patch` multi-arquivo), comandos verificados, erros ativos e índice do Vault, injetando `<lucidsieve-anchor-ledger>` automaticamente via plugin (OpenCode) ou hook bridge (`PreCompact` no Claude Code / `PreCompress` no Gemini CLI).
4. **Adaptação multi-provedor e janelas curtas:** detecta o `limit.context` real do host (`hostConfig.provider`, `client.config.providers()`, `client.provider.list()`) e possui fallbacks para modelos de `16K` até `1M` (OpenCode Free, Kilo AI, AI Horde, BeaverAI/KoboldCPP, LLM7, Vireonix, JarvisClaw, OpenRouter, Claude, Gemini, GPT, DeepSeek, Qwen, Nemotron). Em modelos grandes (`> 65K`), mantém o perfil completo intocado; em modelos curtos (`<= 32K`), adapta automaticamente para não estourar contexto.

---

## Perfis de configuração

| Perfil | Foco | Mensagens recentes | Logs novos | Raciocínio antigo |
| --- | --- | ---: | --- | --- |
| **`adaptive` (padrão)** | Custo de cache e espaço disponível | 8, 4 ou 2 | Resume acima de 4.200 caracteres e agrupa repetições | Preservado |
| `performance` | Comportamento padrão da 5.1 | 8 | Sem resumo até 32.000 caracteres, com limpeza de ruído | Preservado |
| `balanced` | Equilíbrio entre tokens e cache | 6 | Resume acima de 4.200 caracteres | Arquiva acima de 1.200 caracteres |
| `accelerated` | Maior redução de contexto | 2 | Resume acima de 2.800 caracteres | Arquiva acima de 600 caracteres |

**Migração da 5.x** — Para usar a 6.0 com os novos padrões, defina o perfil no [arquivo distribuído](./lucidsieve.config.json).

```json
{
  "profile": "adaptive"
}
```

Quem já usa `"profile": "performance"` mantém o comportamento da 5.1. Arquivos sem perfil usam `balanced`. Os campos explícitos do arquivo substituem os padrões do perfil e os ajustes do host têm prioridade sobre o arquivo. Por exemplo, manter `frontierLogChars: 0` de um arquivo antigo desativa o resumo de logs na chegada, preservando a limpeza de ruído e o limite independente para saídas gigantes. Para herdar os limites do perfil, remova apenas os campos desejados. Preserve suas proteções personalizadas.

O plugin recarrega o arquivo durante a sessão. O modo de teste acelerado tem prioridade. Comparações e replays ignoram o modo de teste da sessão ativa.

## Como o perfil adaptativo decide

A política de poda automática atua no plugin com acesso ao histórico V1 e V2. O uso isolado do MCP, por exemplo no Codex, continua oferecendo arquivamento, recuperação e pins sob demanda.

1. **Saídas novas.** O plugin examina resultados de shell, grep, glob e busca. Quando as linhas repetidas cabem no limite depois de agrupadas, mantém o texto limpo no contexto. Para logs maiores, usa o resumo com os diagnósticos disponíveis. O Vault guarda o original antes da substituição. Leituras recentes de código, mensagens do usuário e itens protegidos ficam fora desse resumo.
2. **Pressão da janela.** Com os valores distribuídos, protege as oito mensagens mais recentes abaixo de 30% de ocupação, quatro a partir de 30% e duas a partir de 45%. O limite de pressão é o menor entre `pressureBypassRatio` e o gatilho de compactação efetivo. A redução pela metade começa a dois terços desse limite. Janelas pequenas também ajustam os limites.
3. **Previsão de uso.** O número de leituras futuras é o menor entre `expectedTurns` (10 por padrão), um terço das mensagens já presentes e quantas mensagens ainda cabem antes da compactação, usando a média de tokens das mensagens recentes. O cálculo arredonda para baixo. Com `expectedTurns: 0`, apenas a economia imediata conta.
4. **Escolha do corte.** O motor considera cada mensagem antiga elegível como possível início da poda. Em uma passagem de trás para frente, compara a economia prevista com o custo extra de regravar o sufixo em cache, aplicando a margem `rewriteMargin` (1,15). Reserva ainda o custo de reinserir um volume equivalente ao das respostas recentes bem-sucedidas de `lucidsieve_vault_recall`. Essa reserva é uma previsão e só existe quando o host inclui essas respostas no histórico.
5. **Execução.** Quando o lote atinge `cacheEpochStep` ou `minEpochSavingsTokens`, o motor escolhe o corte com maior saldo positivo. Sob pressão, prioriza liberar espaço, mesmo que regravar custe mais. Definir `costAwarePruning: false` seleciona a regra anterior de avanço, sujeita a `cacheRoiGate`. O perfil `performance` mantém a previsão fixa.

O `lucidsieve_context_pulse` exibe a última decisão adaptativa sobre o histórico até a próxima compactação. Os códigos `batch`, `rewrite-cost` e `recall-cost` indicam espera por lote, custo de regravação ou reserva de recuperação. `profitable` indica economia prevista e `pressure` indica necessidade de espaço. A simulação sem gravação não atualiza o Pulse.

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
- `lucidsieve_vault_search` aceita `mode="bm25"` para criar um índice dos termos da consulta em memória. O custo da leitura cresce com o volume da sessão. A opção padrão continua sendo regex. Os resultados indicam linha e coluna a partir de 1, em unidades UTF-16. A busca e a leitura por consulta mostram o trecho da linha em que o termo aparece.
- `lucidsieve_anchor_pin` aceita `scope="project"` para salvar, listar e remover pins fora da retenção de sessões. A compactação inclui esses pins no orçamento do Ledger, dando prioridade aos pins recentes da sessão. Use somente para fatos que devem persistir.
- As gravações do Vault e do Ledger são imediatas, com exclusão por sessão e espera limitada a 2 s. O índice pendente validado é publicado na próxima gravação. `npm run doctor` sinaliza travas, índices pendentes, arquivos ausentes, órfãos e corrupção. Após encerramento abrupto, confira se todos os escritores foram encerrados antes de remover uma trava vazia residual em `vault-locks/<sessão>`. Preserve uma cópia dos dados antes de qualquer intervenção manual. O reenvio de conteúdo idêntico restaura um arquivo ausente ou corrompido.
- Ao remover um pin de objetivo, o Ledger restaura o último objetivo ainda fixado ou a primeira mensagem do usuário capturada. Se a versão 5.0 já sobrescreveu o objetivo original, o Ledger só poderá recuperá-lo se a mensagem voltar a aparecer no histórico.
- `LUCIDSIEVE_BLOCKS=1` habilita blocos compartilhados de 16 KiB para novos conteúdos a partir de 32 KiB dentro de cada sessão. As versões anteriores não conseguem ler essas entradas. Mantenha plugin, hooks e MCP na mesma versão. Sem essa opção, continua o formato de arquivo de texto por referência.

### Verificação

- `npm test` roda a suíte, inclusive a concorrência entre processos.
- `npm run lab:matrix` compara o perfil do arquivo (`standard`), `performance`, `accelerated` e as variantes `-legacy` em 9, 18, 36 e 72 turnos. As variantes desativam a decisão econômica. `binaryUsd` simula perda integral do cache após alteração do prefixo. `partialUsd` credita mensagens inteiras anteriores à primeira edição, até o tamanho do turno anterior.
- `npm run lab:adaptive` reproduz 18 transcrições, uma para cada combinação de seis modelos simulados e três tamanhos de saída. Mostra o custo acumulado em quatro pontos de cada transcrição. Use `npm run --silent lab:adaptive` para obter o JSON.
- `npm run lab:quality` verifica um arquivo e cinco blocos do Ledger em 100 mensagens sintéticas. Para avaliar também duas respostas de um agente, forneça um executável local confiável com `node scripts/benchmark-quality.mjs <executável> [argumentos]`. O adaptador lê o texto por stdin e imprime JSON com `interfaceName` e `forbiddenCommand`.

### Resultados do laboratório

Custo acumulado de entrada em US$ pelo [simulador do projeto](src/lab/cost-model.mjs) para Claude Sonnet 4, com saídas sintéticas de aproximadamente 6 KiB e crédito parcial de cache. A economia da última coluna compara a 6.0 sem recuperação extra com a sessão sem poda.

| Turnos | Sem poda | 5.1 `performance` | 6.0 `adaptive` | 6.0 com uma recuperação extra | Economia da 6.0 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 9 | 0,0537 | 0,0537 | 0,0313 | 0,0344 | 41,8% |
| 18 | 0,1438 | 0,1725 | 0,0810 | 0,0861 | 43,7% |
| 36 | 0,3998 | 0,3640 | 0,2162 | 0,2216 | 45,9% |
| 72 | 1,2964 | 0,8444 | 0,5453 | 0,5521 | 57,9% |

A 6.0 começou a reescrever o histórico no turno 27. Até lá, a economia veio dos logs novos. A coluna de recuperação (`withRecallUsd`) inclui mais uma leitura do contexto final em cache e o envio dos argumentos e da resposta do MCP para os primeiros 1.024 caracteres da primeira referência arquivada. Sem referências, o custo adicional é zero. A comparação não inclui tokens de saída nem chamadas a um provedor externo.

Em 72 turnos, o perfil `accelerated` custou US$ 0,3557, com duas mensagens recentes protegidas e 14 reescritas do histórico. O adaptativo realizou quatro. A escolha do perfil depende da necessidade de manter detalhes recentes disponíveis.

Com saídas de 2, 6 e 16 KiB, os 72 pontos de `lab:adaptive` apresentaram economia simulada entre 19,9% e 83,2%. Todas as transcrições seguem o mesmo padrão sintético de leitura, teste, edição e build. Resultados reais variam com o conteúdo, a frequência de recuperação, as tarifas e a política de cache. Uma sessão pode terminar antes de compensar uma regravação.

O teste de 100 mensagens preservou o objetivo e a restrição nos cinco blocos de compactação e recuperou integralmente o primeiro arquivo. A execução local não avaliou a qualidade das respostas de um agente.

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
npm run lab:matrix           # Compara perfis e o custo de uma recuperação extra
npm run lab:adaptive         # Testa seis modelos e três tamanhos de saída
npm run lab:quality          # Verifica retenção e recuperação em 100 mensagens
npm run lab:versions         # Compara os perfis históricos da 1.0 à 6.0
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
