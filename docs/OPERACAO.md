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
| `gemini_error` (falha na transcrição/classificação) | Normalmente é intermitente: arraste o arquivo de volta para o **Inbox** para reprocessar. O registro de falha existente é **atualizado** com a transcrição e a classificação (vira `ok`) — não é criada linha duplicada, e o motivo de falha some sozinho da fila de pendências. |

## Cota do Gemini (free tier)

O free tier do Gemini limita quantas requisições podem ser feitas por minuto
e por dia. Ao processar um lote grande de uma vez (ex.: 20+ vídeos), é normal
a cota estourar no meio da rodada.

**O que acontece:** o script espera 20 segundos e tenta mais uma vez; se a
cota continuar esgotada, ele encerra a rodada e **deixa os arquivos restantes
no Inbox**, sem marcar nada como falha. Nas próximas rodadas do trigger
(a cada 30 minutos) os arquivos entram sozinhos, conforme a cota se recompõe.

**O que você precisa fazer:** nada. É transitório e se resolve sozinho — em
lotes grandes, pode levar algumas horas (ou até o dia seguinte, no caso do
limite diário) para a fila esvaziar.

## Estrutura do roteiro (template com colchetes)

No detalhe de cada anúncio, a seção **Estrutura do roteiro** mostra o roteiro
reescrito como template reutilizável: a mesma sequência de trechos, mas com
tudo que é específico do anúncio (marca, produto, números, promessas, público)
trocado por placeholders entre colchetes, ex.:
`[PERGUNTA provocativa sobre a DOR do público]… [MECANISMO em 1 frase]…
[CTA com urgência]`. Os colchetes marcam o que trocar/adaptar ao reutilizar a
estrutura num anúncio seu — o botão **Copiar** leva o template inteiro.

O campo é preenchido automaticamente na ingestão. Para anúncios salvos antes
do campo existir, rode `backfillEstruturas()` no Apps Script (uma chamada só
de texto ao Gemini por anúncio — veja o README do apps-script); se a cota do
free tier estourar no meio, rode de novo mais tarde que ele continua de onde
parou.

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

## Nota sobre o free tier do Supabase

O plano gratuito do Supabase **pausa projetos após ~1 semana sem atividade**.
Na prática isso não deve acontecer aqui: o trigger do Apps Script consulta o
banco a cada 30 minutos (checagem de idempotência), o que conta como
atividade e mantém o projeto acordado. Se mesmo assim o projeto pausar
(ex.: trigger desativado por engano), reative no dashboard do Supabase —
nenhum dado é perdido — e confira em **Acionadores** no Apps Script se o
trigger de `processInbox` continua ativo.
