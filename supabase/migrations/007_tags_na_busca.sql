-- ============================================================================
-- Migration 007 — tags na busca full-text (modo "Exata")
-- ============================================================================
-- A coluna gerada `fts` (migration 001) cobre transcrição + hook + mecanismo
-- + anotação, mas NÃO as tags — buscar "prova social" no modo Exata não acha
-- um anúncio taggeado "PROVA SOCIAL". O Postgres não permite alterar a
-- expressão de uma coluna gerada STORED existente, então é preciso derrubar a
-- coluna (e seu índice GIN) e recriá-la incluindo as tags.
--
-- Duas decisões desta migration que merecem explicação:
--
-- 1. FUNÇÃO WRAPPER `tags_para_texto` — por que ela existe:
--    a expressão de uma coluna gerada precisa ser IMMUTABLE, e o
--    array_to_string do core é marcado apenas STABLE (por poder invocar
--    funções de saída de tipos arbitrários). Usar
--    `coalesce(array_to_string(tags, ' '), '')` direto na expressão falha com
--    "ERROR: generation expression is not immutable" (reproduzido num
--    Postgres 16 local com esta mesma cadeia de migrations). Para text[] o
--    resultado é de fato determinístico, então o wrapper declarado IMMUTABLE
--    é seguro e é a solução canônica para esse caso.
--
-- 2. match_ads (migration 005) NÃO precisa ser recriada — raciocínio:
--    derrubar e recriar `fts` muda a ORDEM FÍSICA das colunas de ads (fts sai
--    da posição 27 e vai para o fim, depois de embedding). Isso quebraria
--    qualquer código que dependesse da ordem posicional das colunas, mas nada
--    aqui depende:
--      - o corpo de match_ads é `language sql` clássico (texto, re-analisado
--        a cada chamada) e seleciona TODAS as colunas explicitamente POR NOME
--        (a.id, ..., a.fts, ...), casando com a lista do `returns table` da
--        própria função — que define a forma do retorno independentemente da
--        ordem física da tabela. Não há `select a.*` nem cast posicional;
--      - o Postgres não registra dependência entre o texto do corpo e a
--        coluna, então o DROP COLUMN abaixo não é bloqueado pela função, e a
--        coluna recriada (mesmo nome, mesmo tipo tsvector) volta a resolver
--        normalmente na próxima chamada;
--      - o front-end consome tudo via PostgREST (JSON por nome de campo) —
--        ordem física é irrelevante.
--    Verificado na prática (Postgres 16 local): match_ads chamada após esta
--    migration devolve as mesmas linhas, com a fts nova populada.
--
-- Custo: recriar a coluna gerada reescreve a tabela (recalcula a fts de todas
-- as linhas) e o índice GIN é reconstruído — instantâneo num acervo deste
-- tamanho.
--
-- Como aplicar: automático no merge se o secret SUPABASE_DB_URL estiver
-- configurado (workflow migrations.yml); senão, cole este arquivo inteiro no
-- SQL Editor do Supabase e execute.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- Wrapper IMMUTABLE para array_to_string (ver decisão 1 no cabeçalho)
-- ----------------------------------------------------------------------------
create or replace function public.tags_para_texto(tags text[])
returns text
language sql
immutable
as $$ select coalesce(array_to_string(tags, ' '), '') $$;

comment on function public.tags_para_texto(text[]) is
  'Junta as tags num texto único para a coluna gerada fts. Wrapper IMMUTABLE sobre array_to_string (que é apenas STABLE e por isso não pode aparecer direto numa coluna gerada).';

-- ----------------------------------------------------------------------------
-- Recria a coluna gerada fts, agora com as tags, e o índice GIN
-- ----------------------------------------------------------------------------

drop index if exists public.ads_fts_idx;

alter table public.ads drop column if exists fts;

alter table public.ads
  add column fts tsvector generated always as (
    to_tsvector(
      'portuguese',
      coalesce(transcricao, '') || ' ' ||
      coalesce(hook_3s, '') || ' ' ||
      coalesce(mecanismo_promessa, '') || ' ' ||
      coalesce(por_que_salvei, '') || ' ' ||
      public.tags_para_texto(tags)
    )
  ) stored;

create index ads_fts_idx on public.ads using gin (fts);
