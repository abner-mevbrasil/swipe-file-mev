# Swipe File Visual de Anúncios — MEV

Repositório consultável de anúncios (vídeos e imagens) para produção
criativa. O ativo central não é o arquivo — é a **transcrição +
classificação pesquisável** de cada anúncio.

Você arrasta um vídeo para uma pasta do Drive; 30 minutos depois ele aparece
na galeria transcrito, classificado (nível de consciência, sofisticação,
tipo de hook, estrutura, formato…) e encontrável por busca full-text em
português.

- **Usuário único** (Abner) — nada é público.
- **Custo zero**: Google Drive (storage), Apps Script (ingestão), Gemini
  Flash (transcrição + classificação), Supabase free (Postgres/FTS/Auth),
  front estático (Cloudflare Pages ou Vercel).
- Os vídeos ficam no Drive; o front usa o Drive para thumbnail e playback
  (depende da sessão Google no navegador). **Não existe proxy de vídeo.**

## Arquitetura

```
        você arrasta o arquivo
                 │
                 ▼
   ┌──────────────────────────┐
   │  Google Drive            │
   │  Swipe File/Inbox        │
   └────────────┬─────────────┘
                │  trigger a cada 30 min
                ▼
   ┌──────────────────────────┐      ┌───────────────────────┐
   │  Google Apps Script      │─────▶│  Gemini API (flash)   │
   │  (ingestão)              │◀─────│  transcrição +        │
   └──────┬───────────┬───────┘      │  classificação (JSON) │
          │           │              └───────────────────────┘
          │           │ INSERT (service_role)
          │           ▼
          │  ┌──────────────────────────┐
          │  │  Supabase (Postgres)     │
          │  │  tabela ads + FTS pt-BR  │
          │  │  + Auth (usuário único)  │
          │  └────────────┬─────────────┘
          │               │ anon key + login
          │               ▼
          │  ┌──────────────────────────┐
          │  │  Front React estático    │
          │  │  (Cloudflare Pages)      │
          │  └────────────┬─────────────┘
          │               │ thumbnail / iframe preview
          ▼               ▼
   Drive: Processados/YYYY-MM  ◀── playback direto do Drive
          Falhas                   (sessão Google do usuário)
```

## Ordem de setup

### 1. Supabase (banco + auth)

1. Crie um projeto free em [supabase.com](https://supabase.com).
2. No **SQL Editor**, cole o conteúdo de
   [`supabase/migrations/001_init.sql`](supabase/migrations/001_init.sql),
   **troque o e-mail das policies de RLS pelo e-mail do seu usuário** (veja o
   bloco "ATENÇÃO" no arquivo) e execute.
3. **Desabilite o signup**: Authentication → Providers → Email → desmarque
   "Allow new users to sign up".
4. **Crie o usuário único**: Authentication → Users → Add user
   (e-mail + senha — são as credenciais de login do front).
5. Anote em Project Settings → API: **Project URL**, **anon key** (front) e
   **service_role key** (Apps Script).

### 2. Google Drive + Apps Script (ingestão)

Siga o passo a passo em [`apps-script/README.md`](apps-script/README.md):
pastas do Drive (`Swipe File/Inbox`, `Processados`, `Falhas`), projeto no
script.google.com, Script Properties, autorização e `setupTrigger()`.

### 3. Front-end (galeria)

Siga [`frontend/README.md`](frontend/README.md): rodar local com
`npm run dev` e deploy no Cloudflare Pages (ou Vercel) com as env vars
`VITE_SUPABASE_URL` e `VITE_SUPABASE_ANON_KEY`.

Depois, para o dia a dia: [`docs/OPERACAO.md`](docs/OPERACAO.md).

## Automação

### Migrations aplicadas sozinhas no merge

O workflow [`.github/workflows/migrations.yml`](.github/workflows/migrations.yml)
roda em todo push na `main` que toque `supabase/migrations/**` e aplica no
banco as migrations ainda não aplicadas (controle na tabela
`public._migrations`, com detecção de baseline para bancos criados à mão
antes da automação). Depois de configurado, **merge de PR com migration =
migration aplicada** — sem colar SQL no editor.

Ele depende de um único secret. Para criar:

1. No Supabase: **Settings → Database → Connection string → URI** e copie a
   connection string **incluindo a senha** (recomendada a do **pooler em modo
   session** — é a que funciona de qualquer rede, inclusive dos runners do
   GitHub).
2. No GitHub, no repositório: **Settings → Secrets and variables → Actions →
   New repository secret**.
3. **Name**: `SUPABASE_DB_URL` · **Value**: a connection string copiada.

Sem o secret, o workflow termina **em verde** com um aviso no log
("secret não configurado — migrations não aplicadas automaticamente") e você
segue aplicando as migrations manualmente no SQL Editor, como antes.

### Auto-merge dos PRs

Com **Allow auto-merge** habilitado nas Settings do repositório
(**Settings → General → Pull Requests → Allow auto-merge**), os PRs abertos
pelo Claude podem ser marcados para merge automático — o merge acontece
sozinho assim que os checks passam, e a migration entra no banco na
sequência, pelo workflow acima.

### Backfills automáticos no trigger

Os backfills de miniaturas (`thumb_base64`) e de estruturas de roteiro
(`estrutura_roteiro`) **não precisam mais ser rodados à mão**: o próprio
trigger de 30 minutos do Apps Script, depois de processar o Inbox, usa o
tempo restante da rodada para completar pendências em lotes pequenos. Ao
longo das rodadas, todo o acervo converge sozinho. As funções manuais
(`backfillThumbnails()` / `backfillEstruturas()`) continuam existindo para
acelerar acervos grandes — detalhes em
[`docs/OPERACAO.md`](docs/OPERACAO.md).

## Critérios de aceite (checklist de validação)

- [ ] Arquivo de vídeo solto no `Inbox` aparece na galeria em até ~35 min,
      transcrito e classificado, e o arquivo foi movido para
      `Processados/YYYY-MM`.
- [ ] Imagem solta no `Inbox` entra com OCR em `transcricao` e headline em
      `hook_3s`.
- [ ] Nome `ipa - teste de hook.mp4` preenche `funil = ipa` e
      `por_que_salvei = "teste de hook"` automaticamente.
- [ ] Arquivo > 50 MB vai para `Falhas` com `processing_status = too_large`.
- [ ] Falha do Gemini (após 1 retry) gera `processing_status = gemini_error`
      e o arquivo vai para `Falhas`.
- [ ] Reprocessar o mesmo arquivo não duplica o registro (idempotência por
      `drive_file_id`).
- [ ] Login funciona com o usuário único; sem login nada é lido (RLS);
      não existe tela de cadastro.
- [ ] Busca em português encontra palavras da transcrição, do hook, do
      mecanismo e da anotação (FTS `websearch`).
- [ ] Filtros combináveis funcionam (funil, consciência, hook, estrutura,
      formato, origem, performance, tom MEV) + ordenação por recência e
      duração.
- [ ] Card sem `por_que_salvei` exibe o badge "sem anotação" e aparece na
      fila de pendências, onde a anotação pode ser preenchida direto na
      lista.
- [ ] No detail view: player do Drive funciona (logado no Google),
      transcrição tem botão copiar, campos manuais salvam inline com estado
      otimista, "adicionar avistamento" registra a data de hoje.
- [ ] `status_performance` só é editável quando `origem = proprio`; quando
      `origem = externo`, o aviso "Referência estrutural — não reutilizar
      assets." aparece no detail view.

## Estrutura do repositório

```
README.md                        ← este arquivo
supabase/migrations/             ← schema, FTS pt-BR, RLS (001..003)
apps-script/Code.gs              ← ingestão (colar no script.google.com)
apps-script/README.md            ← instalação passo a passo
frontend/                        ← app React + Vite (galeria)
docs/OPERACAO.md                 ← operação do dia a dia
.github/workflows/migrations.yml ← aplica migrations no Supabase no merge
.github/scripts/apply_migrations.sh ← aplicador (baseline + ordem + registro)
```
