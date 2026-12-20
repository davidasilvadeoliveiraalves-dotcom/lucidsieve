# LucidSieve 6.0.0 — otimização adaptativa

## Objetivo

Reduzir o custo de entrada de sessões curtas sem perder o benefício em sessões longas. Na matriz da 5.1, a poda de histórico no turno 18 encareceu a sessão em 20%. A referência é a mesma transcrição de 9, 18, 36 e 72 mensagens usada em [5.1](plan-5.1.md), com o simulador de cache parcial do repositório.

## Decisões

- Distribuir o perfil `adaptive` e manter `performance` para reproduzir o comportamento da 5.1. Preservar a precedência dos valores explícitos.
- Resumir logs extensos na chegada, preservando o original no Vault. Antes de mudar o histórico, estimar os próximos turnos pelo tamanho da sessão e pelo espaço até a compactação. Usar `expectedTurns` como teto. Reduzir a previsão em sessões curtas evita contar dez leituras futuras em todas as decisões.
- Comparar os possíveis pontos de início da poda em uma passagem, preservando o prefixo de maior valor. Incluir uma reserva para recuperações recentes. Dar prioridade ao espaço quando a janela estiver sob pressão.
- Reutilizar as estimativas e hipóteses de preço de [tokens.mjs](../src/core/tokens.mjs) e [cost-model.mjs](../src/lab/cost-model.mjs). Verificar o efeito de uma recuperação adicional separadamente para evitar contá-la duas vezes. As simulações não medem faturamento.

## Marcos e critérios de aceite

- [x] Confirmar o custo da 5.1. A reprodução local mostrou 0%, −20%, 9% e 34,9% de economia, respectivamente. Reduzir apenas a previsão fixa não resolve as diferenças entre transcrições.
- [x] Testar e implementar as decisões adaptativas. Cobrir custo do sufixo, limite de previsão, pressão, recuperação recente, logs novos, repetição sem alterações e simulação sem gravação. Os sete testes iniciais falharam na 5.1 e passaram com a nova política. A primeira execução de 72 mensagens economizou 57,9% no perfil adaptativo.
- [x] Expor a decisão nos diagnósticos e no laboratório. Comparar com a 5.1, medir recuperação de um trecho real do Vault e validar a retenção em 100 mensagens. Os cinco blocos conservaram o objetivo e a restrição. A primeira leitura foi recuperada integralmente.
- [x] Exercitar tamanhos de saída diferentes. O ensaio de 2 KiB revelou aumento de até 12,5% em 18 turnos. Depois de preservar no Vault os erros com linhas repetidas e apresentar as linhas únicas, os 72 pontos de `npm run lab:adaptive` apresentaram economia de 19,9% a 83,2%.
- [x] Conferir versão e documentação. Os 109 testes, os sete cenários do laboratório e a verificação de sintaxe dos 42 módulos passaram. A matriz de 6 KiB apresentou economia nos quatro pontos, mesmo com uma recuperação extra. Os comandos de verificação estão no [README](../README.md#verificação).

## Validação do comportamento

- O simulador manteve o perfil `performance` como referência da 5.1. Em 18 turnos o perfil adaptativo fez apenas alterações em logs novos. A primeira alteração de histórico ocorreu no turno 27. O teste de comparação que exige reescrita inclui agora 36 turnos. O ensaio de estabilidade foi ampliado de 16 para 20 para incluir uma reescrita econômica.
- Os ensaios que dependem de comportamentos específicos isolam as respectivas regras. O cenário de ciclo completo mantém o erro bruto até uma execução bem-sucedida. O de arquivamento de escrita verifica as proteções e a recuperação sem depender do custo do modelo. A suíte testa também a recuperação dos erros resumidos no momento da chegada.
- Em 100 mensagens, o laboratório manteve cinco de cinco objetivos e restrições e recuperou integralmente o primeiro arquivo. Não foi usado agente externo.
- O [README](../README.md#resultados-do-laboratório) registra a comparação com a 5.1 e uma leitura adicional do Vault. Os números valem para o padrão de carga simulado. Esta etapa não altera a instalação de agentes.

## Distribuição no GitHub

A [release v6.0.0](https://github.com/davidasilvadeoliveiraalves-dotcom/lucidsieve/releases/tag/v6.0.0) reúne a otimização adaptativa e as correções de confiabilidade da 5.1. A tag identifica o commit de lançamento na `main`. O pacote `lucidsieve-6.0.0.tgz` acompanha a release com o arquivo de verificação `SHA256SUMS.txt`.

Para conferir o pacote, compare o SHA-256 do download com o valor publicado, extraia o arquivo em uma pasta vazia e rode `npm test` no diretório `package`. A publicação no GitHub não altera instalações locais.
