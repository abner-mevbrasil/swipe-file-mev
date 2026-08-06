-- ============================================================================
-- Migration 005 — corte de relevância na busca semântica
-- ============================================================================
-- A match_ads da migration 004 era KNN puro: devolvia SEMPRE os match_count
-- vizinhos mais próximos, mesmo que a proximidade fosse baixíssima — com um
-- acervo pequeno, qualquer consulta trazia o acervo inteiro. Esta migration
-- recria a função para:
--   1. devolver também a coluna `similarity` (similaridade de cosseno,
--      1 - distância), para o front exibir o "% afim" de cada card e aplicar
--      o corte de relevância;
--   2. aceitar o parâmetro opcional `min_similarity` (piso absoluto aplicado
--      no banco; o padrão 0.0 mantém o comportamento antigo — o ajuste fino
--      do corte mora no front-end, sem precisar de redeploy).
--
-- Como aplicar: automático no merge se o secret SUPABASE_DB_URL estiver
-- configurado (workflow migrations.yml); senão, cole este arquivo inteiro no
-- SQL Editor do Supabase e execute.
-- ============================================================================

-- O tipo de retorno mudou (de `setof public.ads` para uma tabela com a coluna
-- extra `similarity`), e o Postgres não permite trocar o retorno num CREATE OR
-- REPLACE — é preciso derrubar a versão antiga primeiro. A assinatura abaixo
-- é exatamente a criada na migration 004 (query_embedding vector, match_count
-- int); o IF EXISTS deixa a migration reaplicável sem erro.
drop function if exists public.match_ads(vector, int);

-- ----------------------------------------------------------------------------
-- RPC match_ads: vizinhos mais próximos + similaridade de cosseno + piso
-- ----------------------------------------------------------------------------
-- SECURITY INVOKER (o padrão do Postgres, explicitado aqui de propósito): a
-- função roda com as permissões de QUEM CHAMA, então as policies de RLS da
-- tabela ads continuam valendo — um usuário sem policy de leitura recebe zero
-- linhas, exatamente como num SELECT direto. NÃO troque para SECURITY DEFINER:
-- isso deixaria qualquer autenticado ler o acervo inteiro por esta função.
--
-- similarity = 1 - (embedding <=> query_embedding): o operador <=> do pgvector
-- é a DISTÂNCIA de cosseno (0 = idêntico, 2 = oposto); subtraindo de 1 obtemos
-- a SIMILARIDADE de cosseno (1 = idêntico, -1 = oposto), mais intuitiva para
-- exibir como percentual e comparar com um piso.
create or replace function public.match_ads(
  query_embedding vector(768),
  match_count int default 24,
  min_similarity float default 0.0
)
returns table (
  -- Todas as colunas de public.ads, na ordem física da tabela (migrations
  -- 001 → 004), seguidas da coluna calculada `similarity`.
  id                   uuid,
  created_at           timestamptz,
  drive_file_id        text,
  drive_folder         text,
  file_name            text,
  media_type           media_type,
  processing_status    processing_status,
  transcricao          text,
  hook_3s              text,
  nivel_consciencia    nivel_consciencia,
  sofisticacao_mercado smallint,
  tipo_hook            tipo_hook,
  estrutura            estrutura,
  formato              formato,
  mecanismo_promessa   text,
  duracao_segundos     int,
  tem_legenda_queimada boolean,
  resumo_visual        text,
  plataforma_origem    plataforma_origem,
  por_que_salvei       text,
  funil                funil,
  origem               origem,
  status_performance   status_performance,
  compativel_tom_mev   compativel_tom_mev,
  visto_rodando_em     date[],
  tags                 text[],
  fts                  tsvector,
  thumb_base64         text,
  estrutura_roteiro    text,
  embedding            vector(768),
  similarity           float
)
language sql
stable
security invoker
as $$
  select
    a.id,
    a.created_at,
    a.drive_file_id,
    a.drive_folder,
    a.file_name,
    a.media_type,
    a.processing_status,
    a.transcricao,
    a.hook_3s,
    a.nivel_consciencia,
    a.sofisticacao_mercado,
    a.tipo_hook,
    a.estrutura,
    a.formato,
    a.mecanismo_promessa,
    a.duracao_segundos,
    a.tem_legenda_queimada,
    a.resumo_visual,
    a.plataforma_origem,
    a.por_que_salvei,
    a.funil,
    a.origem,
    a.status_performance,
    a.compativel_tom_mev,
    a.visto_rodando_em,
    a.tags,
    a.fts,
    a.thumb_base64,
    a.estrutura_roteiro,
    a.embedding,
    1 - (a.embedding <=> query_embedding) as similarity
  from public.ads a
  where a.embedding is not null                            -- ignora linhas ainda sem embedding
    and 1 - (a.embedding <=> query_embedding) >= min_similarity -- piso absoluto opcional
  order by similarity desc                                  -- mais afim primeiro
  limit match_count;
$$;

comment on function public.match_ads(vector, int, float) is
  'Busca semântica: retorna os match_count anúncios com embedding mais próximo (cosseno) do vetor da consulta, com a coluna similarity (1 - distância) e piso opcional min_similarity. SECURITY INVOKER: RLS da tabela ads se aplica normalmente.';
