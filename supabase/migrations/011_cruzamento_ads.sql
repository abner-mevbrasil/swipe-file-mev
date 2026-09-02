-- ============================================================================
-- Migration 011 — Cruzamento Nuvem × Acervo: anúncios parecidos com um termo
-- ============================================================================
-- Liga os dois lados que já tinham embedding próprio mas nunca se falavam: o
-- `cluster_termos.embedding` (termos do YouTube, clusterizados na migration
-- 010 — gemini-embedding-001, 768d, normalizado L2) e o `ads.embedding` do
-- acervo (migration 004, MESMO modelo e MESMA normalização — ver comentário
-- de `normalizarL2` na Edge Function busca-semantica). Por serem o mesmo
-- espaço vetorial, dá para comparar os dois diretamente por cosseno sem
-- reprocessar nada.
--
-- `ads_similares_a_termo(p_termo, p_limite)`: acha o embedding do termo em
-- `cluster_termos` e devolve os `p_limite` anúncios mais próximos, com o
-- MESMO shape de colunas que `match_ads` (migration 008) devolve ao front —
-- menos `embedding`/`fts` (internos, o front nunca precisa deles: a Edge
-- Function busca-semantica já os descarta antes de responder) — mais
-- `similaridade` (1 - distância de cosseno; mesmo cálculo de `match_ads`, só
-- com nome em português para não colidir com `similarity` no card quando o
-- front decidir misturar os dois resultados). Termo sem cluster (ainda não
-- passou por `atribuir_termo_cluster`, ou é um termo digitado que nunca virou
-- cluster) → devolve zero linhas, não erro; o front usa isso para o estado
-- "termo ainda sem grupo semântico".
--
-- Segurança — por que SECURITY DEFINER aqui, ao contrário de match_ads:
-- match_ads (migrations 004/008) é DELIBERADAMENTE invoker: RODA com o RLS
-- de quem chama, então basta ads ter policy de SELECT para o dono. Esta
-- função faz a MESMA coisa (só leitura, mesmo dono) mas cruza DUAS tabelas
-- com RLS (`cluster_termos` e `ads`) dentro de um `plpgsql` que precisa de
-- `search_path` travado (mesma razão de `analisar_videos_pendentes`/
-- `atribuir_termo_cluster` na migration 010) — e SECURITY DEFINER é o que
-- permite fixar `search_path` num único lugar sem duplicar a checagem em
-- cada tabela tocada. A troca por DEFINER teria o mesmo risco que o
-- comentário de match_ads avisa (qualquer authenticated leria o acervo
-- inteiro) SE a função só confiasse no GRANT — por isso ela reproduz a MESMA
-- condição das policies "dono pode ler" (auth.jwt() ->> 'email' = dono)
-- como primeira linha do corpo: um authenticated que não seja o dono (ex.:
-- signup público reaberto por engano) recebe zero linhas, exatamente como
-- receberia de um SELECT direto sob RLS — o GRANT abaixo só abre a PORTA
-- (quem pode chamar a função), a checagem interna é quem decide o que sai.
--
-- ============================================================================
-- ATENÇÃO: troque abner@mevbrasil.com pelo e-mail do SEU usuário do Supabase
-- Auth (o mesmo trocado nas migrations 001/009/010) antes de aplicar.
-- ============================================================================
--
-- Como aplicar: automático no merge se o secret SUPABASE_DB_URL estiver
-- configurado (workflow migrations.yml); senão, cole este arquivo inteiro no
-- SQL Editor do Supabase e execute (DEPOIS da 010 — usa `cluster_termos` e
-- reaproveita `ads`/`ads_embedding_idx` da migration 004).
-- ============================================================================

create or replace function public.ads_similares_a_termo(
  p_termo text,
  p_limite int default 6
)
returns table (
  -- Mesmas colunas de public.ads que match_ads devolve (migration 008,
  -- ordem física da tabela), MENOS embedding/fts (internas — nunca chegam
  -- ao front), MAIS a coluna calculada `similaridade` no fim.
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
  testado              boolean,
  similaridade         float
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_embedding vector(768);
begin
  -- Reproduz a policy "dono pode ler" das tabelas tocadas (ads, migration
  -- 001; cluster_termos, migration 010): sem isto, SECURITY DEFINER faria
  -- esta função enxergar as duas tabelas INTEIRAS, ignorando RLS — ver
  -- comentário acima. Devolve vazio (não erro) para não authenticated,
  -- igual ao que um SELECT direto sob RLS devolveria.
  if (auth.jwt() ->> 'email') is distinct from 'abner@mevbrasil.com' then
    return;
  end if;

  -- Embedding do termo (cluster_termos.termo é unique — migration 010 — no
  -- máximo uma linha). Termo sem cluster ainda (não passou por
  -- atribuir_termo_cluster, ou nunca vai passar por ser um termo raro demais)
  -- → v_embedding fica NULL e a função devolve vazio abaixo, sem tentar
  -- comparar com nada.
  select ct.embedding into v_embedding
  from public.cluster_termos ct
  where ct.termo = p_termo;

  if v_embedding is null then
    return;
  end if;

  -- `order by a.embedding <=> v_embedding` com v_embedding já resolvido para
  -- uma CONSTANTE de sessão (não uma subquery correlacionada) é o que deixa o
  -- planner usar o índice HNSW existente (ads_embedding_idx, migration 004)
  -- para o ORDER BY + LIMIT — mesmo padrão de match_ads.
  return query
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
      a.testado,
      1 - (a.embedding <=> v_embedding) as similaridade
    from public.ads a
    where a.embedding is not null                 -- ignora linhas ainda sem embedding
    order by a.embedding <=> v_embedding           -- <=> = distância de cosseno (pgvector)
    limit greatest(coalesce(p_limite, 6), 0);
end;
$$;

comment on function public.ads_similares_a_termo(text, int) is
  'Cruzamento Nuvem x Acervo: acha o embedding de p_termo em cluster_termos (migration 010) e devolve os p_limite anúncios (public.ads) mais próximos por cosseno, com similaridade (1 - distância). Termo sem cluster -> vazio. SECURITY DEFINER com checagem manual do dono embutida (ver comentário acima) + search_path travado.';

-- REVOKE de PUBLIC não basta: o Supabase concede EXECUTE em funções novas de
-- public DIRETO para anon/authenticated via default privileges do projeto
-- (mesmo aviso da migration 010) — revoga dos três nominalmente e concede de
-- volta só para quem o front realmente usa: `authenticated` é o MESMO papel
-- com que o front chama match_ads (a Edge Function busca-semantica repassa o
-- JWT do usuário logado, nunca a service_role — ver comentário no topo de
-- supabase/functions/busca-semantica/index.ts); esta função é chamada direto
-- pelo front (sem Edge Function no meio, não precisa gerar embedding novo),
-- então o mesmo papel `authenticated` é quem a invoca via supabase-js.
revoke all on function public.ads_similares_a_termo(text, int) from public, anon, authenticated;
grant execute on function public.ads_similares_a_termo(text, int) to authenticated;
