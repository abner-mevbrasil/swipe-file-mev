-- ============================================================================
-- Swipe File Visual de Anúncios — Migration inicial
-- ============================================================================
-- Como aplicar: cole este arquivo inteiro no SQL Editor do Supabase e execute.
--
-- IMPORTANTE (pós-migration, feito no dashboard — não é SQL):
--   1. Desabilite o signup público em Authentication → Providers → Email
--      (desmarque "Allow new users to sign up"). Este sistema é de usuário
--      único e o front-end não tem tela de cadastro.
--   2. Crie o usuário único manualmente em Authentication → Users →
--      "Add user" (e-mail + senha). É com ele que se faz login no front.
--
-- Sobre segurança:
--   - RLS está habilitado: as policies exigem usuário autenticado E que o
--     e-mail do JWT seja o do dono (veja a seção "Row Level Security" abaixo
--     e troque o e-mail antes de aplicar).
--   - O Apps Script usa a service_role key, que faz bypass de RLS
--     nativamente — não precisa de policy própria.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- Tipos enumerados
-- ----------------------------------------------------------------------------

create type media_type as enum ('video', 'image');

create type processing_status as enum ('ok', 'too_large', 'gemini_error', 'pending');

-- Níveis de consciência (Eugene Schwartz)
create type nivel_consciencia as enum (
  'unaware',
  'problem_aware',
  'solution_aware',
  'product_aware',
  'most_aware'
);

create type tipo_hook as enum (
  'pergunta',
  'afirmacao_polemica',
  'historia',
  'dado',
  'pattern_interrupt',
  'outro'
);

create type estrutura as enum (
  'pas',
  'aida',
  'depoimento',
  'demonstracao',
  'lista',
  'outro'
);

create type formato as enum (
  'talking_head',
  'ugc',
  'motion',
  'estatico',
  'screencast',
  'outro'
);

create type plataforma_origem as enum (
  'instagram',
  'facebook',
  'tiktok',
  'youtube',
  'outro'
);

-- Funis da MEV
create type funil as enum ('ipa', 'cpa', 'mvc', 'mfo', 'referencia_geral');

create type origem as enum ('externo', 'proprio');

create type status_performance as enum ('winner', 'loser', 'inconclusivo');

create type compativel_tom_mev as enum ('adaptavel', 'so_estrutura', 'incompativel');

-- ----------------------------------------------------------------------------
-- Tabela única: ads
-- ----------------------------------------------------------------------------

create table public.ads (
  -- Campos de sistema
  id                  uuid primary key default gen_random_uuid(),
  created_at          timestamptz not null default now(),
  drive_file_id       text unique,
  drive_folder        text,
  file_name           text,
  media_type          media_type,
  processing_status   processing_status not null default 'pending',

  -- Campos automáticos (preenchidos pelo Gemini via Apps Script)
  transcricao         text,          -- áudio integral; para imagem = OCR
  hook_3s             text,          -- primeiros 3 segundos; para imagem = headline
  nivel_consciencia   nivel_consciencia,
  sofisticacao_mercado smallint check (sofisticacao_mercado between 1 and 5),
  tipo_hook           tipo_hook,
  estrutura           estrutura,
  formato             formato,
  mecanismo_promessa  text,
  duracao_segundos    int,
  tem_legenda_queimada boolean,
  resumo_visual       text,
  plataforma_origem   plataforma_origem,

  -- Campos manuais (editáveis no front-end)
  por_que_salvei      text,          -- ausência gera badge "sem anotação" na UI
  funil               funil,
  origem              origem not null default 'externo',
  status_performance  status_performance,  -- só aplicável quando origem = 'proprio'
  compativel_tom_mev  compativel_tom_mev,
  visto_rodando_em    date[],
  tags                text[]
);

comment on table public.ads is
  'Swipe file de anúncios: um registro por arquivo do Drive, com transcrição e classificação do Gemini + anotações manuais.';
comment on column public.ads.por_que_salvei is
  'Anotação manual. Quando vazio, o front exibe o badge "sem anotação" e o card entra na fila de pendências.';
comment on column public.ads.status_performance is
  'Só faz sentido quando origem = proprio (o front bloqueia a edição nos demais casos).';

-- ----------------------------------------------------------------------------
-- Busca full-text em português (coluna gerada + índice GIN)
-- ----------------------------------------------------------------------------

alter table public.ads
  add column fts tsvector generated always as (
    to_tsvector(
      'portuguese',
      coalesce(transcricao, '') || ' ' ||
      coalesce(hook_3s, '') || ' ' ||
      coalesce(mecanismo_promessa, '') || ' ' ||
      coalesce(por_que_salvei, '')
    )
  ) stored;

create index ads_fts_idx on public.ads using gin (fts);

-- ----------------------------------------------------------------------------
-- Índices para os filtros da galeria
-- ----------------------------------------------------------------------------

create index ads_funil_idx              on public.ads (funil);
create index ads_nivel_consciencia_idx  on public.ads (nivel_consciencia);
create index ads_formato_idx            on public.ads (formato);
create index ads_origem_idx             on public.ads (origem);
create index ads_status_performance_idx on public.ads (status_performance);

-- ----------------------------------------------------------------------------
-- Row Level Security
-- ----------------------------------------------------------------------------
-- As policies exigem role `authenticated` E que o e-mail do JWT da sessão
-- (claim `email`, via auth.jwt() ->> 'email') seja o do dono do sistema.
-- Assim, mesmo que o signup público fique habilitado por engano, um usuário
-- estranho autenticado não lê nem escreve nada.
-- O role `anon` não tem policy nenhuma → sem sessão, nada é lido.
-- O Apps Script usa a service_role key, que ignora RLS por padrão.
--
-- ============================================================================
-- ATENÇÃO: troque abner@mevbrasil.com pelo e-mail do SEU usuário do Supabase
-- Auth (o mesmo usado no login do front-end) antes de aplicar. O e-mail
-- aparece nas 4 policies abaixo (cláusulas USING / WITH CHECK).
-- ============================================================================

alter table public.ads enable row level security;

create policy "dono pode ler"
  on public.ads for select
  to authenticated
  using ((auth.jwt() ->> 'email') = 'abner@mevbrasil.com');

create policy "dono pode inserir"
  on public.ads for insert
  to authenticated
  with check ((auth.jwt() ->> 'email') = 'abner@mevbrasil.com');

create policy "dono pode atualizar"
  on public.ads for update
  to authenticated
  using ((auth.jwt() ->> 'email') = 'abner@mevbrasil.com')
  with check ((auth.jwt() ->> 'email') = 'abner@mevbrasil.com');

create policy "dono pode deletar"
  on public.ads for delete
  to authenticated
  using ((auth.jwt() ->> 'email') = 'abner@mevbrasil.com');

-- ============================================================================
-- Lembrete final (não é SQL): desabilitar signup no dashboard
-- (Authentication → Providers → Email → "Allow new users to sign up" = OFF)
-- e criar o usuário único manualmente em Authentication → Users.
-- ============================================================================
