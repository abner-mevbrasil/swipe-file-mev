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
| `gemini_error` (falha na transcrição/classificação) | Normalmente é intermitente: arraste o arquivo de volta para o **Inbox** para reprocessar. O sistema é idempotente — não cria registro duplicado. |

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
