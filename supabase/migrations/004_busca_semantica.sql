-- ============================================================================
-- Migration 004 — busca semântica (pgvector + embeddings do Gemini)
-- ============================================================================
-- Adiciona a coluna `embedding` (vetor de 768 dimensões, gerado pela API de
-- embeddings do Gemini a partir de transcrição + hook + mecanismo + resumo
-- visual) e a função RPC `match_ads`, usada pela Edge Function
-- `busca-semantica` para buscar os anúncios mais próximos de uma ideia
-- descrita em texto livre.
--
-- Preenchimento: o Apps Script grava o embedding na ingestão de cada arquivo;
-- para o acervo antigo, o próprio trigger de 30 min completa as pendências em
-- lotes pequenos (ou rode backfillEmbeddings() manualmente para acelerar).
--
-- Como aplicar: automático no merge se o secret SUPABASE_DB_URL estiver
-- configurado (workflow migrations.yml); senão, cole este arquivo inteiro no
-- SQL Editor do Supabase e execute.
-- ============================================================================

-- Extensão pgvector (disponível no Supabase free; só precisa ser habilitada).
create extension if not exists vector;

-- Vetor de 768 dimensões — dimensão fixa do modelo de embeddings do Gemini.
alter table public.ads add column if not exists embedding vector(768);

comment on column public.ads.embedding is
  'Embedding (768d, Gemini) do texto do anúncio: transcrição + hook + mecanismo + resumo visual. Preenchido pelo Apps Script; usado pela busca semântica.';

-- Índice HNSW por distância de cosseno: busca aproximada rápida mesmo com o
-- acervo crescendo (e sem exigir re-treino como o IVFFlat).
create index if not exists ads_embedding_idx
  on public.ads using hnsw (embedding vector_cosine_ops);

-- ----------------------------------------------------------------------------
-- RPC match_ads: os `match_count` anúncios mais próximos do vetor da consulta
-- ----------------------------------------------------------------------------
-- SECURITY INVOKER (o padrão do Postgres, explicitado aqui de propósito): a
-- função roda com as permissões de QUEM CHAMA, então as policies de RLS da
-- tabela ads continuam valendo — um usuário sem policy de leitura recebe zero
-- linhas, exatamente como num SELECT direto. NÃO troque para SECURITY DEFINER:
-- isso deixaria qualquer autenticado ler o acervo inteiro por esta função.
create or replace function public.match_ads(
  query_embedding vector(768),
  match_count int default 24
)
returns setof public.ads
language sql
stable
security invoker
as $$
  select *
  from public.ads
  where embedding is not null           -- ignora linhas ainda sem embedding
  order by embedding <=> query_embedding -- <=> = distância de cosseno (pgvector)
  limit match_count;
$$;

comment on function public.match_ads(vector, int) is
  'Busca semântica: retorna os match_count anúncios com embedding mais próximo (cosseno) do vetor da consulta. SECURITY INVOKER: RLS da tabela ads se aplica normalmente.';
