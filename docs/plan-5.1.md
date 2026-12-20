# LucidSieve 5.1.0 — confiabilidade

Objetivo da revisão local em 20/12/2026. Preservar resultados, memória e diagnósticos nas entradas V1, V2, MCP e CLI. Manter os limites econômicos do perfil distribuído. A publicação e a instalação em agentes ficam fora desta etapa.

## Critérios e andamento

- [x] Poda. A estimativa e a alteração exigem igualdade de saída e sucesso para deduplicar. Testes V1 e V2 confirmaram a preservação de resultados diferentes, de uma execução seguida de erro e de resultados sem argumentos.
- [x] Memória. O teste com quatro processos preservou todos os 20 pins, 20 registros de edição e 20 compactações. Antes, só 9 pins sobreviveram nesse cenário. Os testes de remoção confirmaram a restauração do objetivo anterior ou capturado e a remoção de pins da versão 5.0. Um arquivo com JSON incompleto permanece intacto.
- [x] Diagnósticos. Os 37 testes focados passaram, incluindo códigos de saída, títulos de testes aprovados e contadores zerados. As falhas aguardam uma execução bem-sucedida do mesmo comando no mesmo diretório.
- [x] Contexto e configuração. O Pulse V2 mediu 62,8% e depois 6,3% de uma janela de 16.384 tokens, com limiar de 58% e zero podas. Os quatro perfis, ajustes explícitos e o modo de teste passaram. A configuração efetiva distribuída é igual ao JSON completo da 5.0.
- [x] Recuperação. A busca por expressão regular e BM25 encontra o termo acentuado na coluna 1.501. O recall por consulta respeita o limite de 500 caracteres e prioriza o resultado mesmo após uma linha longa de contexto.
- [x] Fechamento. No Windows com Node.js 26.13.1, `npm test` passou nos 96 testes. `npm run lab` aprovou os sete cenários. `npm run lab:quality` preservou o objetivo e a restrição nos cinco blocos e recuperou o arquivo original em 100 mensagens. A matriz completa de `npm run lab:matrix` está no [README](../README.md#resultados-do-laboratório). Diff revisado e `git diff --check` sem erros.

## Verificações adicionais

- Na entrada MCP, três rodadas de quatro escritores simultâneos com cinco pins cada preservaram 20 de 20 pins. A gravação de uma cópia antiga por `saveLedger` foi recusada sem alterar o pin mais recente.
- A CLI arquivou o log real dos 96 testes. A recuperação foi idêntica ao original. Sem fornecer código de saída ao Ledger, o comando também foi identificado como aprovado e nenhum erro foi aberto.
- A matriz compara custos simulados de entrada. O perfil padrão ficou 20% acima do custo sem poda em 18 turnos, 9% abaixo em 36 e 34,9% abaixo em 72. A hipótese de custo em sessões curtas continua pendente para uma etapa futura.
- Dados temporários isolados, sem modelo externo ou instalação em agentes. Alterações locais na branch `codex/archive-local-logs`, sem integração ou publicação.

## Decisões

- O cenário sintético contém falhas sem nova execução bem-sucedida. A estimativa anterior tratava esses erros como resolvidos. Com as falhas em aberto, a primeira poda econômica passou do turno 16 para o 18. Os dois testes de comparação passaram a incluir o turno 18, mantendo as exigências de economia, uso do Vault e preservação de prefixo.
- Reutilizar a exclusão por sessão que protege o Vault. Uma gravação atômica isolada ainda permite sobrescrever um estado mais recente. Manter a análise de mensagens fora da seção crítica e aplicar as mudanças no estado mais recente.
- Conservar em contexto resultados diferentes que caibam nos limites. As regras de arquivamento continuam guardando uma cópia recuperável dos resultados maiores.
- Distribuir só as opções necessárias no JSON. Assim, o perfil define os padrões e arquivos antigos continuam podendo especificar seus próprios valores.
