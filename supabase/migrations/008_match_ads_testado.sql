-- ============================================================================
-- Migration 008 — match_ads devolve também o campo `testado`
-- ============================================================================
-- A match_ads da migration 005 lista as colunas de ads explicitamente no seu
-- `returns table`, e a coluna `testado` só nasceu DEPOIS (migration 006) — a
-- função nunca foi atualizada. Consequência no modo "Por ideia" (semântico):
-- os resultados chegavam ao front SEM `testado`, então o badge "✓ testado"
-- não aparecia nos cards e o filtro "Testado" nunca casava (compara
-- String(ad.testado), que era "undefined"). Esta migration recria a função
-- incluindo `testado`, deixando o retorno com TODAS as colunas atuais de ads.
--
-- Conferência de completude (por que só `testado` faltava): a 005 já devolve
-- thumb_base64 (002), estrutura_roteiro (003) e embedding (004); a fts
-- recriada pela 007 mantém nome e tipo, então `a.fts` continua resolvendo.
-- A única coluna criada depois da 005 é `testado` (006) — nada mais a somar.
--
-- O front NÃO precisa mudar: o filtro genérico da galeria e o badge do card
-- já leem ad.testado; só faltava o campo chegar. A Edge Function
-- busca-semantica repassa todas as colunas (menos embedding/fts) — também
-- fica como está.
--
-- Como aplicar: automático no merge se o secret SUPABASE_DB_URL estiver
-- configurado (workflow migrations.yml); senão, cole este arquivo inteiro no
-- SQL Editor do Supabase e execute (DEPOIS da 007).
-- ============================================================================

-- O tipo de retorno muda (ganha a coluna `testado`), e o Postgres não aceita
-- trocar o retorno num CREATE OR REPLACE — derruba a versão da 005 primeiro.
-- A assinatura é exatamente a criada lá (query_embedding vector, match_count
-- int, min_similarity float); o IF EXISTS deixa a migration reaplicável.
drop function if exists public.match_ads(vector, int, float);

-- ----------------------------------------------------------------------------
-- RPC match_ads: vizinhos mais próximos + similaridade + piso (agora completa)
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
  -- Todas as colunas de public.ads, na ordem física da tabela após a
  -- migration 007 (a fts recriada foi para o fim), seguidas da coluna
  -- calculada `similarity`. A ordem aqui é só documentação: o corpo seleciona
  -- POR NOME e o consumo é via PostgREST (JSON por nome de campo).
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
  thumb_base64         text,
  estrutura_roteiro    text,
  embedding            vector(768),
  testado              boolean,
  fts                  tsvector,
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
    a.thumb_base64,
    a.estrutura_roteiro,
    a.embedding,
    a.testado,
    a.fts,
    1 - (a.embedding <=> query_embedding) as similarity
  from public.ads a
  where a.embedding is not null                            -- ignora linhas ainda sem embedding
    and 1 - (a.embedding <=> query_embedding) >= min_similarity -- piso absoluto opcional
  order by similarity desc                                  -- mais afim primeiro
  limit match_count;
$$;

comment on function public.match_ads(vector, int, float) is
  'Busca semântica: retorna os match_count anúncios com embedding mais próximo (cosseno) do vetor da consulta, com TODAS as colunas de ads (incluindo testado, da migration 006), a coluna similarity (1 - distância) e piso opcional min_similarity. SECURITY INVOKER: RLS da tabela ads se aplica normalmente.';
