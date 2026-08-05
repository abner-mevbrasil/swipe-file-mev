# Apps Script — Ingestão do Swipe File MEVBrasil

Este script roda dentro da sua conta Google, vigia a pasta `Swipe File/Inbox`
a cada 30 minutos, manda cada vídeo/imagem para o Gemini (transcrição +
classificação) e grava o resultado no Supabase.

> Pré-requisito: as migrations do Supabase já aplicadas
> (`supabase/migrations/001_init.sql`, `002_thumbnails.sql` e
> `003_estrutura_roteiro.sql`) — veja o README na raiz do repositório.

## 1. Criar as pastas no Drive

No Google Drive, crie esta estrutura (os nomes das subpastas importam para a
sua organização; os IDs é que vão na configuração):

```
Swipe File/
├── Inbox/          ← você solta os arquivos aqui
├── Processados/    ← o script move para cá (subpastas YYYY-MM automáticas)
└── Falhas/         ← arquivos que deram problema
```

Para pegar o **ID de cada pasta**: abra a pasta no navegador e copie o trecho
final da URL. Em `https://drive.google.com/drive/folders/1AbC...XyZ`, o ID é
`1AbC...XyZ`. Você vai precisar dos IDs de `Inbox`, `Processados` e `Falhas`.

## 2. Criar o projeto do Apps Script

1. Acesse [script.google.com](https://script.google.com) e clique em
   **Novo projeto**.
2. Dê um nome ao projeto (ex.: "Swipe File Ingestão").
3. Apague o conteúdo do arquivo `Código.gs` que vem por padrão e cole o
   conteúdo completo de [`Code.gs`](./Code.gs).
4. Salve (Ctrl+S).

## 3. Configurar as Script Properties

No editor do Apps Script: **Configurações do projeto** (ícone de engrenagem)
→ seção **Propriedades do script** → **Adicionar propriedade do script**.
Crie as 6 propriedades abaixo:

| Propriedade | Valor | Onde obter |
|---|---|---|
| `GEMINI_API_KEY` | chave da API Gemini | [Google AI Studio](https://aistudio.google.com/) → **Get API key** → criar chave (o free tier basta) |
| `SUPABASE_URL` | ex.: `https://xxxx.supabase.co` | Dashboard do Supabase → **Project Settings → API → Project URL** |
| `SUPABASE_SERVICE_KEY` | service_role key | Dashboard do Supabase → **Project Settings → API → Project API keys → `service_role`** (⚠️ é a secreta, não a `anon`; ela nunca vai no front-end) |
| `FOLDER_INBOX_ID` | ID da pasta Inbox | URL da pasta no Drive (passo 1) |
| `FOLDER_PROCESSADOS_ID` | ID da pasta Processados | URL da pasta no Drive |
| `FOLDER_FALHAS_ID` | ID da pasta Falhas | URL da pasta no Drive |

Nenhuma chave fica no código — tudo vem dessas propriedades.

### Propriedade opcional: `GEMINI_MODEL`

Permite trocar o modelo do Gemini sem editar o código. Se a propriedade não
existir, vale o padrão definido no topo do `Code.gs` (`GEMINI_MODEL_PADRAO`).

Dica: `gemini-flash-lite-latest` costuma ter um free tier maior (mais
requisições por minuto e por dia) que o flash cheio — é uma boa opção para
quem processa lotes grandes sem billing ativado e está esbarrando na cota.

### Propriedade opcional: `EMBEDDING_MODEL`

Mesmo padrão da `GEMINI_MODEL`, mas para o modelo de **embeddings** da busca
semântica. Se a propriedade não existir, vale o padrão definido no topo do
`Code.gs` (`EMBEDDING_MODEL_PADRAO`, hoje `gemini-embedding-001` — o modelo
de embeddings anterior foi aposentado pelo Google em janeiro de 2026).

⚠️ Se trocar o modelo aqui, troque TAMBÉM na Edge Function `busca-semantica`
(secret `EMBEDDING_MODEL`) e regenere os embeddings existentes: vetores de
modelos diferentes não vivem no mesmo espaço e a busca perde o sentido.

## 4. Autorizar os escopos

1. No editor, selecione a função `processInbox` no menu suspenso da barra
   superior e clique em **Executar**.
2. O Google vai pedir autorização (Drive + requisições externas). Aceite.
   Se aparecer "app não verificado", clique em **Avançado → Acessar (não
   seguro)** — o app é seu, rodando na sua conta.
3. A primeira execução pode terminar sem processar nada se o Inbox estiver
   vazio — o objetivo aqui é só conceder as permissões.

## 5. Instalar o trigger de 30 minutos

1. Selecione a função `setupTrigger` no menu suspenso e clique em
   **Executar** (uma única vez).
2. Confira em **Acionadores** (ícone de relógio na barra lateral): deve
   existir um acionador de `processInbox` baseado em tempo, a cada 30 minutos.

Rodar `setupTrigger()` de novo não duplica: ele remove o acionador antigo
antes de criar o novo.

## 6. Testar manualmente

1. Solte um vídeo curto (ou uma imagem) na pasta `Swipe File/Inbox`.
   Dica: use a convenção de nome `ipa - hook forte de pergunta.mp4` para já
   preencher funil e anotação.
2. No editor, selecione `processInbox` e clique em **Executar**.
3. Acompanhe em **Execuções** (barra lateral) — os logs mostram cada etapa.
4. Verifique:
   - o arquivo saiu do Inbox e está em `Processados/YYYY-MM`;
   - no Supabase (**Table Editor → ads**) existe uma linha nova com
     `processing_status = 'ok'`, transcrição e classificação preenchidas.

## Backfill de miniaturas (`backfillThumbnails`)

Na ingestão, o script grava em `thumb_base64` a miniatura do arquivo como
data URI — é ela que a galeria do front-end exibe (a URL de thumbnail do
Drive não funciona como `<img>` porque o navegador bloqueia cookies
third-party). Registros gravados **antes** da migration
`002_thumbnails.sql` ficaram sem essa coluna preenchida.

> **Não é mais obrigatório rodar à mão**: o próprio trigger de 30 minutos,
> depois de processar o Inbox, completa as miniaturas pendentes em lotes
> pequenos (backfill oportunista). A função manual continua útil para
> acelerar um acervo grande.

Para preenchê-los manualmente (opcional):

1. Aplique a migration `supabase/migrations/002_thumbnails.sql` no SQL Editor
   (ou deixe o workflow de migrations aplicar — veja o README na raiz).
2. No editor do Apps Script, selecione a função `backfillThumbnails` e clique
   em **Executar**.

Detalhes:

- **Não chama o Gemini** — só lê o Supabase (linhas com `thumb_base64` null),
  busca a miniatura de cada arquivo no Drive e atualiza a linha.
- Respeita um orçamento de ~4,5 minutos por execução; se houver mais registros
  do que dá para processar, os logs avisam e basta rodar de novo — ele
  continua de onde parou.
- Arquivo sem miniatura no Drive (ou miniatura grande demais) fica com
  `thumb_base64` null e o front usa o fallback/placeholder — os logs mostram
  quantos ficaram nessa situação.

## Backfill da estrutura do roteiro (`backfillEstruturas`)

Na ingestão, o Gemini também gera `estrutura_roteiro`: o roteiro do anúncio
reescrito como **template reutilizável** — mesma sequência e função de cada
trecho, mas com tudo que é específico (marca, produto, números, promessas,
público) trocado por placeholders descritivos entre colchetes, ex.:
`[PERGUNTA provocativa sobre a DOR do público]… [MECANISMO em 1 frase]…
[CTA com urgência]`. Registros gravados **antes** da migration
`003_estrutura_roteiro.sql` ficaram sem essa coluna preenchida.

> **Não é mais obrigatório rodar à mão**: o próprio trigger de 30 minutos,
> depois de processar o Inbox, completa as estruturas pendentes em lotes
> pequenos (backfill oportunista, com o mesmo tratamento de cota). A função
> manual continua útil para acelerar um acervo grande.

Para preenchê-los manualmente (opcional):

1. Aplique a migration `supabase/migrations/003_estrutura_roteiro.sql` no
   SQL Editor (ou deixe o workflow de migrations aplicar — veja o README na
   raiz).
2. No editor do Apps Script, selecione a função `backfillEstruturas` e clique
   em **Executar**.

Detalhes:

- **Não faz upload de arquivo nenhum**: usa a transcrição já gravada no
  Supabase e faz uma chamada só de texto ao Gemini (bem mais leve na cota que
  o processamento normal). Só considera linhas com `estrutura_roteiro` null,
  `transcricao` preenchida e `processing_status = 'ok'`.
- **Cota do Gemini (429)**: mesmo tratamento do fluxo normal — espera 20
  segundos e tenta uma vez de novo; se a cota continuar esgotada, encerra a
  rodada sem marcar nada. Rode de novo mais tarde para continuar.
- Respeita um orçamento de ~4,5 minutos por execução; se houver mais registros
  do que dá para processar, os logs avisam e basta rodar de novo — ele
  continua de onde parou.
- Ao final, os logs mostram o resumo da rodada: quantos foram atualizados,
  quantos ficaram sem estrutura gerada e quantos ainda restam com a coluna
  null.

## Backfill de embeddings (`backfillEmbeddings`)

Na ingestão, o script também gera o **embedding** do anúncio (API de
embeddings do Gemini, modelo `gemini-embedding-001` truncado para 768
dimensões via `outputDimensionality`) a partir de transcrição + hook +
mecanismo + resumo visual — é o que alimenta a busca semântica ("Por ideia")
do front. Registros gravados **antes** da migration
`004_busca_semantica.sql` ficaram sem essa coluna preenchida.

> **Não é obrigatório rodar à mão**: o próprio trigger de 30 minutos,
> depois de processar o Inbox, completa os embeddings pendentes em lotes
> pequenos (backfill oportunista). A função manual continua útil para
> acelerar um acervo grande.

Para preenchê-los manualmente (opcional):

1. Aplique a migration `supabase/migrations/004_busca_semantica.sql` no
   SQL Editor (ou deixe o workflow de migrations aplicar — veja o README na
   raiz).
2. No editor do Apps Script, selecione a função `backfillEmbeddings` e clique
   em **Executar**.

Detalhes:

- Usa os textos já gravados no Supabase (sem upload de arquivo) e faz uma
  chamada `embedContent` por registro. A **cota de embeddings é separada** da
  cota de transcrição (`generateContent`) e bem mais generosa — dá para
  completar um acervo grande numa execução.
- **429**: mesmo tratamento gracioso do resto do script — espera 20 segundos,
  tenta uma vez de novo e, se persistir, encerra a rodada sem marcar nada.
- Só considera linhas com `embedding` null, `transcricao` preenchida e
  `processing_status = 'ok'`. Respeita o orçamento de ~4,5 minutos e continua
  de onde parou na próxima execução; os logs mostram o resumo da rodada.

## Comportamentos importantes

- **Só vídeo e imagem** (por MIME type) são processados; outros arquivos são
  ignorados e permanecem no Inbox.
- **Arquivos > 50 MB** não são enviados ao Gemini: vão para `Falhas` com
  `processing_status = 'too_large'`. Comprima e solte de novo no Inbox.
- **Falha do Gemini** (após 1 retry automático): o arquivo vai para `Falhas`
  com `processing_status = 'gemini_error'`. Para reprocessar, arraste-o de
  volta para o Inbox — o script detecta o registro de falha existente e o
  **atualiza** (não cria linha duplicada).
- **Cota do Gemini esgotada (HTTP 429)**: não é tratada como falha do arquivo.
  O script espera 20 segundos e tenta uma vez de novo; se a cota continuar
  esgotada, encerra a rodada sem registrar nem mover nada — os arquivos ficam
  no Inbox e entram nas próximas rodadas do trigger (a cota se recompõe
  sozinha, por minuto ou no dia seguinte).
- **Miniatura (`thumb_base64`)**: capturada do Drive na ingestão e gravada
  como data URI. Qualquer falha na miniatura (Drive sem thumbnail, imagem
  grande demais) grava null e **nunca** derruba o processamento do arquivo.
- **Idempotência**: antes de gravar, o script consulta o Supabase pelo
  `drive_file_id`. Registro com `processing_status = 'ok'` → o arquivo só é
  movido para Processados, sem reprocessar. Registro de falha → reprocessa e
  atualiza a linha existente. A unique constraint no banco é a segunda
  barreira: rodar duas vezes não duplica registros.
- **Logs**: tudo via `Logger`/`console`, visível em **Execuções** e no
  Cloud Logging (Stackdriver).
