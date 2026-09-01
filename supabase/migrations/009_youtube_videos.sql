-- ============================================================================
-- Migration 009 — Nuvem de Palavras (Fase 1): ingestão de vídeos do YouTube
-- ============================================================================
-- Cria as tabelas de suporte à Fase 1 da "Nuvem de Palavras": ingestão e
-- transcrição em massa dos vídeos do canal do YouTube da MEV, independente
-- do swipe file de anúncios (tabela `ads`). Sem relação de FK com `ads` —
-- são acervos distintos (anúncios de resposta direta vs. vídeos do canal).
--
-- `videos`: um registro por vídeo do canal (chave `youtube_id`), com a
-- transcrição completa e o status do pipeline de transcrição.
-- `video_trechos`: os trechos com timestamp da transcrição de um vídeo
-- (quando a fonte fornece granularidade — legenda ou blocos do Gemini),
-- usados depois para localizar ONDE no vídeo cada palavra/trecho aparece.
--
-- Preenchimento: apps-script/YouTubeIngest.gs (varrerCanal +
-- processarTranscricoes), com o mesmo padrão de Script Properties e upsert
-- REST via service_role do Code.gs — veja o README (seção "Nuvem de Palavras
-- — Fase 1").
--
-- Como aplicar: automático no merge se o secret SUPABASE_DB_URL estiver
-- configurado (workflow migrations.yml); senão, cole este arquivo inteiro no
-- SQL Editor do Supabase e execute (DEPOIS da 008).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- Tabela videos: um registro por vídeo do canal
-- ----------------------------------------------------------------------------

create table public.videos (
  id                  uuid primary key default gen_random_uuid(),
  youtube_id          text unique not null,
  titulo              text,
  publicado_em        timestamptz,
  duracao_segundos    integer,

  -- Pipeline de transcrição (varrerCanal cria a linha 'pendente';
  -- processarTranscricoes avança o status conforme o resultado).
  status_transcricao  text not null default 'pendente'
    check (status_transcricao in (
      'pendente', 'transcrevendo', 'concluida', 'erro', 'sem_transcricao'
    )),
  fonte_transcricao    text
    check (fonte_transcricao in ('legenda_manual', 'gemini')),
  transcricao          text,
  erro_transcricao     text,

  criado_em            timestamptz not null default now(),
  atualizado_em        timestamptz not null default now()
);

comment on table public.videos is
  'Vídeos do canal do YouTube da MEV: metadados + transcrição completa. Alimentado por apps-script/YouTubeIngest.gs (Fase 1 da Nuvem de Palavras). Sem relação com a tabela ads (swipe file de anúncios) — acervos distintos.';
comment on column public.videos.youtube_id is
  'ID do vídeo no YouTube (ex.: "dQw4w9WgXcQ"). Chave de idempotência do upsert feito por varrerCanal().';
comment on column public.videos.status_transcricao is
  'pendente: aguardando processarTranscricoes(). transcrevendo: marcado durante o processamento (evita disputa entre execuções sobrepostas). concluida: transcricao preenchida. erro: falhou (ver erro_transcricao). sem_transcricao: vídeo sem fala identificável.';
comment on column public.videos.fonte_transcricao is
  'legenda_manual: baixada da legenda em pt enviada por humano (YouTube Captions API). gemini: transcrita pelo Gemini a partir do próprio vídeo (fallback quando não há legenda manual utilizável).';
comment on column public.videos.erro_transcricao is
  'Mensagem do último erro de transcrição (status_transcricao = erro). Preenchido por processarTranscricoes(); não trava o lote — cada vídeo segue isolado.';

create index videos_status_transcricao_idx on public.videos (status_transcricao);
create index videos_publicado_em_idx       on public.videos (publicado_em desc);

-- atualizado_em sempre reflete a última escrita (upsert de metadados ou
-- avanço do pipeline de transcrição) — mesmo padrão de trigger usado em
-- bancos Supabase para colunas de auditoria.
create or replace function public.videos_atualizar_timestamp_()
returns trigger
language plpgsql
as $$
begin
  new.atualizado_em = now();
  return new;
end;
$$;

create trigger videos_atualizado_em_trigger
  before update on public.videos
  for each row
  execute function public.videos_atualizar_timestamp_();

-- ----------------------------------------------------------------------------
-- Tabela video_trechos: trechos com timestamp da transcrição de um vídeo
-- ----------------------------------------------------------------------------

create table public.video_trechos (
  id              bigserial primary key,
  video_id        uuid not null references public.videos (id) on delete cascade,
  ordem           integer,
  inicio_segundos numeric,
  fim_segundos    numeric,
  texto           text not null
);

comment on table public.video_trechos is
  'Trechos com timestamp da transcrição de um vídeo (parser de SRT da legenda manual, ou blocos devolvidos pelo Gemini). Fase 2 usa isso para localizar onde no vídeo cada palavra da nuvem aparece.';
comment on column public.video_trechos.ordem is
  'Posição do trecho na transcrição (0-based), para reconstruir a ordem sem depender só do timestamp.';

create index video_trechos_video_id_idx on public.video_trechos (video_id);

-- ----------------------------------------------------------------------------
-- Row Level Security
-- ----------------------------------------------------------------------------
-- Mesmo padrão da migration 001 (tabela ads): policies exigem role
-- `authenticated` E que o e-mail do JWT da sessão seja o do dono do sistema.
-- O role `anon` não tem policy nenhuma → sem sessão, nada é lido. O Apps
-- Script usa a service_role key, que ignora RLS por padrão.
--
-- ============================================================================
-- ATENÇÃO: troque abner@mevbrasil.com pelo e-mail do SEU usuário do Supabase
-- Auth (o mesmo trocado na migration 001) antes de aplicar.
-- ============================================================================

alter table public.videos enable row level security;
alter table public.video_trechos enable row level security;

create policy "dono pode ler videos"
  on public.videos for select
  to authenticated
  using ((auth.jwt() ->> 'email') = 'abner@mevbrasil.com');

create policy "dono pode ler video_trechos"
  on public.video_trechos for select
  to authenticated
  using ((auth.jwt() ->> 'email') = 'abner@mevbrasil.com');

-- Sem GRANTs explícitos aqui, seguindo o padrão das migrations anteriores
-- (001..008): os privilégios de tabela para anon/authenticated/service_role
-- em novas tabelas de public já vêm das default privileges configuradas pelo
-- próprio Supabase no projeto (fora do controle das migrations deste repo).
