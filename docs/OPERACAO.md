# Operação do dia a dia

## Adicionar um anúncio

1. Baixe o vídeo/imagem do anúncio (o arquivo em si, não o link).
2. Arraste para a pasta **`Swipe File/Inbox`** no Google Drive.
3. Pronto. Em até ~30 minutos o trigger roda, o arquivo é transcrito,
   classificado e aparece na galeria — e é movido para
   `Processados/YYYY-MM`.

### Convenção de nome (opcional, recomendada)

Renomeie o arquivo antes de soltar no Inbox:

```
funil - anotação livre.mp4
```

- Prefixo: `ipa`, `cpa`, `mvc`, `mfo` ou `referencia_geral`
  (maiúsculas/minúsculas tanto faz), separado por " - ".
- Exemplo: `ipa - hook de pergunta muito forte, testar variação.mp4`
- Efeito: os campos **funil** e **por que salvei** já entram preenchidos —
  o card nem passa pela fila de pendências.

Sem a convenção, o arquivo entra normalmente e você preenche a anotação
depois, pela fila de pendências.

## Tratar a pasta Falhas

Todo arquivo em `Swipe File/Falhas` tem um registro correspondente no banco
com o motivo (visível na aba **Pendências** do app):

| Motivo | O que fazer |
|---|---|
| `too_large` (arquivo > 50 MB) | Comprima o vídeo (ex.: HandBrake, ou exportar em 720p) e solte o novo arquivo no **Inbox**. Apague o original de Falhas depois. |
| `gemini_error` (falha na transcrição/classificação) | É um erro **permanente** do arquivo (ex.: pedido inválido, bloqueio de segurança, resposta sem JSON mesmo após retry) — ou um erro "transitório" que **persistiu por 4 rodadas** seguidas do trigger no mesmo arquivo (ex.: um vídeo específico em que o Gemini devolve 500 sempre): ele vai para Falhas para não segurar a fila. Se suspeitar que foi pontual, arraste o arquivo de volta para o **Inbox** para reprocessar. O registro de falha existente é **atualizado** com a transcrição e a classificação (vira `ok`) — não é criada linha duplicada, e o motivo de falha some sozinho da fila de pendências. |

**Instabilidade do Gemini (503 e afins) NÃO trava a fila.** Quando o
Gemini devolve um erro transitório — HTTP 503/500/502/504 ou status
`UNAVAILABLE`/`INTERNAL` (ex.: *"This model is currently experiencing high
demand"*) —, o arquivo é **pulado**: fica no Inbox sem marcar nada como
falha, e a rodada **segue para os próximos arquivos**; o trigger seguinte
tenta o arquivo pulado de novo. Se o MESMO arquivo falhar de forma
transitória por 4 rodadas seguidas (é o caso do erro "transitório" que na
verdade é determinístico daquele arquivo), ele é promovido a `gemini_error`
e vai para **Falhas**, com registro visível na fila de pendências — a fila
dos demais nunca fica presa atrás dele. Se você encontrar arquivos em Falhas
que caíram por 503, basta arrastá-los de volta ao Inbox.

## Cota e instabilidade do Gemini (erros transitórios)

O free tier do Gemini limita quantas requisições podem ser feitas por minuto
e por dia. Ao processar um lote grande de uma vez (ex.: 20+ vídeos), é normal
a cota estourar no meio da rodada. Além da cota, o serviço às vezes fica
instável (HTTP 503 "high demand", 500/502/504) — o tratamento é o mesmo.

**O que acontece:** o script espera 20 segundos e tenta mais uma vez (se
ainda couber no orçamento de tempo da rodada); se o erro transitório
persistir, aquele arquivo é **pulado** — fica no Inbox, sem marcar nada como
falha — e a rodada **segue para o próximo**. Só quando 2 arquivos SEGUIDOS
falham de forma transitória (sinal de indisponibilidade geral: cota do dia
esgotada ou instabilidade do serviço) a rodada encerra e **deixa os arquivos
restantes no Inbox**. Nas próximas rodadas do trigger (a cada 30 minutos) os
arquivos entram sozinhos, conforme a cota se recompõe ou o serviço se
estabiliza.

**O que você precisa fazer:** nada. É transitório e se resolve sozinho — em
lotes grandes, pode levar algumas horas (ou até o dia seguinte, no caso do
limite diário) para a fila esvaziar. E se um arquivo específico falhar de
forma "transitória" por 4 rodadas seguidas, ele vai sozinho para **Falhas**
com `gemini_error` (visível em Pendências) — a fila nunca fica travada atrás
de um único arquivo. Na ingestão do YouTube o comportamento é o mesmo: o
vídeo problemático é pulado nas rodadas e, após 4 rodadas falhando, é marcado
com status `erro` (o motivo fica em `erro_transcricao`).

## Busca: modo "Exata" e modo "Por ideia"

A barra de busca da galeria tem um seletor de modo:

- **Exata** (padrão): busca full-text em português — encontra as palavras
  literais na transcrição, no hook, no mecanismo e na anotação. Os filtros e
  a ordenação funcionam normalmente, direto no banco.
- **Por ideia** (semântica): descreva a ideia com suas palavras — ex.:
  "hook de medo para dor no joelho" — e o sistema devolve os anúncios mais
  PRÓXIMOS da ideia, mesmo sem nenhuma palavra em comum. Os resultados vêm
  em ordem de similaridade (o select "Ordenar" não se aplica) e os filtros
  são aplicados sobre esse conjunto.

Como funciona por baixo: cada anúncio ganha um *embedding* (vetor numérico
gerado pelo Gemini a partir de transcrição + hook + mecanismo + resumo
visual), gravado na ingestão. A consulta vira um embedding também, e o banco
compara por distância de cosseno (pgvector).

**Corte de relevância e "% afim"**: a comparação por cosseno sempre acha os
vizinhos "mais próximos", mesmo quando nada no acervo tem a ver com a ideia —
sem corte, qualquer consulta devolveria o acervo inteiro. Por isso o front só
mostra resultados genuinamente relacionados: cada resultado vem com uma
similaridade (exibida no card como o badge **"% afim"**), e ficam apenas os
que passam de um piso absoluto E de uma fração da similaridade do melhor
resultado. Se nada passa no corte, a busca mostra o estado vazio normal.

Para **apertar** o corte (menos resultados, mais parecidos) ou **afrouxar**
(mais resultados), edite as constantes `CORTE_SIMILARIDADE_MINIMA` (piso
absoluto, padrão 0.4) e `CORTE_FRACAO_DO_MELHOR` (fração do melhor resultado,
padrão 0.85) no topo de `frontend/src/components/Galeria.jsx` — subir aperta,
descer afrouxa. É só editar e publicar o front: banco e Edge Function não
precisam mudar para calibrar.

**Anúncios antigos**: quem foi salvo antes da migration 004 ainda não tem
embedding — o próprio trigger de 30 minutos completa as pendências em lotes
pequenos (veja "Backfills automáticos" abaixo). Enquanto isso, a busca por
ideia só enxerga os anúncios que já têm embedding; se vier vazia, o app
avisa que os embeddings podem ainda estar sendo gerados. Para acelerar,
rode `backfillEmbeddings()` no Apps Script.

## Copiar briefing (detail view)

No topo do detalhe de cada anúncio, o botão **Copiar briefing** copia um
bloco de texto puro pronto para colar num doc de roteiro:

```
BRIEFING — nome-do-arquivo.mp4
Hook (3s): …
Estrutura do roteiro: …
Mecanismo/Promessa: …
Classificação: Consciente do problema · sofisticação 3/5 · hook Pergunta · PAS · UGC
Por que salvei: …
```

Campos vazios são omitidos — o bloco só traz o que existe no registro.

## Estrutura do roteiro (arquitetura coringa)

No detalhe de cada anúncio, a seção **Estrutura do roteiro** mostra a
**arquitetura persuasiva "coringa"** do anúncio — não um resumo do que
acontece nele: cada bloco nomeia a função narrativa e o gatilho psicológico,
no formato `[FUNÇÃO NARRATIVA — gatilho psicológico: instrução do que
encaixar]`, e tudo que é específico do nicho (produto, marca, persona,
cenário) vira um `{PLACEHOLDER}` descritivo entre chaves, ex.:
`[HOOK — medo de julgamento social: abre com uma crítica que o público teme
receber sobre {COMPORTAMENTO QUE FINGE}]`. A promessa do campo é ser
transplantável: a mesma estrutura serve para vender qualquer produto em
qualquer nicho — o botão **Copiar** leva a arquitetura inteira.

O campo é preenchido automaticamente na ingestão. Anúncios salvos antes do
campo existir também são completados sozinhos: o próprio trigger de 30
minutos preenche as pendências em lotes pequenos (veja "Backfills
automáticos" abaixo). Se quiser acelerar um acervo grande, rode
`backfillEstruturas()` manualmente no Apps Script — mas não é necessário.

Para **regenerar estruturas antigas** (geradas antes do prompt coringa), rode
`update public.ads set estrutura_roteiro = null;` no SQL Editor do Supabase —
o robô de 30 minutos regenera aos poucos (ou rode `backfillEstruturas()`
manual para acelerar; lembre que cada regeneração entra na cota diária do
Gemini).

## Backfills automáticos (miniaturas, estruturas e embeddings)

Depois de processar o Inbox, cada rodada do trigger de 30 minutos usa o tempo
que sobrar para completar registros antigos, em lotes pequenos:

- **Miniaturas** (`thumb_base64` null): busca a miniatura no Drive e grava —
  sem chamar o Gemini.
- **Estruturas de roteiro** (`estrutura_roteiro` null, com transcrição e
  `processing_status = 'ok'`): uma chamada só de texto ao Gemini por
  registro. Se a cota estourar (429) ou o serviço estiver instável (503 e
  afins), a fase encerra graciosamente — sem marcar nada como falha — e o
  restante entra nas próximas rodadas.
- **Embeddings da busca semântica** (`embedding` null, com transcrição e
  `processing_status = 'ok'`): uma chamada à API de embeddings do Gemini por
  registro (cota separada da de transcrição, e bem mais generosa). Mesmo
  tratamento gracioso de 429/instabilidade.

**O que você precisa fazer: nada.** Ao longo das rodadas o acervo converge
sozinho; os logs de cada execução mostram uma linha de resumo por fase. As
funções manuais `backfillThumbnails()`, `backfillEstruturas()` e
`backfillEmbeddings()` continuam existindo no Apps Script (lotes maiores,
úteis para acelerar), mas **não são mais necessárias**. Uma falha de
backfill nunca afeta o processamento do Inbox.

## Migrations do banco (aplicadas sozinhas no merge)

Com o secret `SUPABASE_DB_URL` configurado (veja a seção **Automação** do
README na raiz), todo merge na `main` que inclua arquivo novo em
`supabase/migrations/` aplica a migration no banco automaticamente, via
GitHub Actions — sem colar SQL no editor. Sem o secret, o workflow só avisa
no log e você aplica manualmente, como antes.

**Atenção:** o `Code.gs` do Apps Script **não se atualiza sozinho** — quando
um PR alterar o `apps-script/Code.gs`, continue colando o conteúdo novo no
editor do script.google.com (Ctrl+A, colar, salvar).

## Rotina de revisão (fila de pendências)

Uma vez por semana (ou quando salvar vários ads de uma vez):

1. Abra a aba **Pendências** no app.
2. Para cada card **sem anotação**, preencha o "por que salvei" direto na
   lista — é o campo que torna o swipe file útil daqui a 6 meses.
3. Clique no card para abrir o detalhe e completar o resto quando fizer
   sentido: funil, origem (próprio/externo), compatibilidade com o tom MEV,
   tags e avistamentos ("visto rodando em").
4. Para anúncios **próprios**, marque o `status_performance`
   (winner/loser/inconclusivo) assim que tiver dado suficiente.
5. Quando uma referência já tiver virado teste próprio, marque **Testado** no
   detalhe do anúncio — o card ganha o selo "✓ testado" e o filtro **Testado**
   da galeria separa o que já virou teste do que ainda não.

## Nota sobre o free tier do Supabase

O plano gratuito do Supabase **pausa projetos após ~1 semana sem atividade**.
Na prática isso não deve acontecer aqui: o trigger do Apps Script consulta o
banco a cada 30 minutos (checagem de idempotência), o que conta como
atividade e mantém o projeto acordado. Se mesmo assim o projeto pausar
(ex.: trigger desativado por engano), reative no dashboard do Supabase —
nenhum dado é perdido — e confira em **Acionadores** no Apps Script se o
trigger de `processInbox` continua ativo.
