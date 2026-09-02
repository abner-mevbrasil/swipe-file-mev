-- ============================================================================
-- Migration 012 — Qualidade dos termos da Nuvem de Palavras
-- ============================================================================
-- Corrige 4 achados de revisão sobre a Fase 2 (migration 010), todos
-- verificados manualmente antes desta migration:
--
--   1. `analisar_videos_pendentes()` mantinha tokens de 1 caractere e termos
--      só-numéricos ("R$ 10.000" → depois de pontuação virar espaço, "r 10
--      000" → termos `r`, `10`, `000`, nenhum deles conteúdo real) — e exigia
--      >= 2 ocorrências NO MESMO VÍDEO para frases de 3+ palavras, o que
--      apaga qualquer bordão dito só 1x por vídeo mesmo que apareça em
--      dezenas de vídeos diferentes (é `termos_globais.qtd_videos`, não
--      `video_termos.ocorrencias`, quem deveria filtrar repetição real).
--   2. Não existia como banir termo/frase (vinhetas de abertura, "se
--      inscreva no canal", genéricos) sem editar SQL — `termos_ignorados` +
--      `termos_globais` recriada para excluí-los.
--   3. Nada registrava a similaridade de cosseno que
--      `atribuir_termo_cluster()` calcula a cada chamada — sem esse
--      histórico não dá pra saber se o limiar 0.80 (escolhido sem dado
--      nenhum) está causando clusters fragmentados demais (limiar alto
--      demais) ou misturados demais (baixo demais). `clusters_similaridade_log`
--      grava a similaridade máxima encontrada em toda chamada, atribuída a
--      um cluster existente ou não.
--
-- (O 4º achado da revisão — candidatos a cluster do YouTubeAnalise.gs só com
-- n>=2 e filtro por total_ocorrencias — é só Apps Script, sem SQL; corrigido
-- direto em apps-script/YouTubeAnalise.gs, sem entrar nesta migration.)
--
-- ============================================================================
-- ATENÇÃO: troque abner@mevbrasil.com pelo e-mail do SEU usuário do Supabase
-- Auth (o mesmo trocado nas migrations 001/009/010/011) antes de aplicar.
-- ============================================================================
--
-- Como aplicar: automático no merge se o secret SUPABASE_DB_URL estiver
-- configurado (workflow migrations.yml); senão, cole este arquivo inteiro no
-- SQL Editor do Supabase e execute (DEPOIS da 011).
--
-- Depois de aplicar, para reprocessar o acervo já analisado com as regras
-- novas: `update public.videos set analisado_em = null;` — o
-- YouTubeAnalise.gs reanalisa tudo na próxima rodada do trigger (só SQL, sem
-- custo de Gemini; só os termos que ainda não têm cluster geram embedding
-- novo).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) analisar_videos_pendentes: descarta ruído de tokenização + para de
--    exigir repetição no mesmo vídeo para frases de 3+ palavras
-- ----------------------------------------------------------------------------
-- Mesmas anotações de SECURITY DEFINER/search_path da versão original
-- (migration 010) — nada mudou nesse ponto, só o corpo da função.
create or replace function public.analisar_videos_pendentes(limite int default 20)
returns int
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v record;
  processados int := 0;
begin
  for v in
    select id, transcricao
    from public.videos
    where status_transcricao = 'concluida'
      and analisado_em is null
      and transcricao is not null
      and trim(transcricao) <> ''
    order by publicado_em desc nulls last
    limit limite
  loop
    delete from public.video_termos where video_id = v.id;

    with palavras as (
      -- lowercase + pontuação fora + tokeniza por espaço (igual à migration
      -- 010) — MAIS `length(t.palavra) > 1`: descarta tokens de 1 caractere
      -- (ex.: o "r" isolado que sobra de "R$ 10.000" depois da pontuação
      -- virar espaço). Nenhuma palavra real do pt-BR tem 1 caractere fora
      -- das já cobertas por stopwords_pt (artigos "o"/"a" etc.), então isto
      -- não perde termo nenhum com conteúdo.
      select t.pos, t.palavra
      from unnest(
        regexp_split_to_array(
          trim(regexp_replace(lower(v.transcricao), '[^[:alnum:]]+', ' ', 'g')),
          '\s+'
        )
      ) with ordinality as t(palavra, pos)
      where t.palavra <> '' and length(t.palavra) > 1
    ),
    com_lead as (
      select
        pos,
        palavra as p0,
        lead(palavra, 1) over (order by pos) as p1,
        lead(palavra, 2) over (order by pos) as p2,
        lead(palavra, 3) over (order by pos) as p3,
        lead(palavra, 4) over (order by pos) as p4
      from palavras
    ),
    ngrams as (
      select 1 as n, p0 as termo, p0 as primeira, p0 as ultima from com_lead
      union all
      select 2, p0 || ' ' || p1, p0, p1 from com_lead where p1 is not null
      union all
      select 3, p0 || ' ' || p1 || ' ' || p2, p0, p2 from com_lead where p2 is not null
      union all
      select 4, p0 || ' ' || p1 || ' ' || p2 || ' ' || p3, p0, p3 from com_lead where p3 is not null
      union all
      select 5, p0 || ' ' || p1 || ' ' || p2 || ' ' || p3 || ' ' || p4, p0, p4 from com_lead where p4 is not null
    ),
    filtrados as (
      -- Descarta n-gram cuja primeira OU última palavra é stopword (igual à
      -- migration 010) MAIS termo composto só de dígitos (ex.: "10 000", o
      -- resto de "R$ 10.000" depois do "r" já ter caído no filtro acima) —
      -- `[^[:alnum:]]+` vira espaço, não remove os dígitos, então sem este
      -- filtro "10" e "000" sobreviviam como termos n=1 sem nenhum conteúdo
      -- lexical.
      select n, termo
      from ngrams
      where not exists (
        select 1 from public.stopwords_pt sw where sw.palavra = unaccent(primeira)
      )
      and not exists (
        select 1 from public.stopwords_pt sw where sw.palavra = unaccent(ultima)
      )
      and termo !~ '^[0-9]+( [0-9]+)*$'
    ),
    agregados as (
      -- SEM o corte "ocorrencias >= 2 para n>=3" da migration 010: aquele
      -- HAVING exigia a frase repetir DENTRO do mesmo vídeo, o que descarta
      -- um bordão dito 1x por vídeo mesmo que ele apareça em dezenas de
      -- vídeos diferentes — quem deve decidir se um termo é ruído é
      -- `termos_globais.qtd_videos` (quantos vídeos distintos usam a frase),
      -- não a repetição dentro de um único vídeo. Agora todo n-gram que
      -- sobrou do filtro acima entra com sua contagem real (>= 1).
      select n, termo, count(*) as ocorrencias
      from filtrados
      group by n, termo
    )
    insert into public.video_termos (video_id, termo, n, ocorrencias)
    select v.id, termo, n, ocorrencias from agregados;

    update public.videos set analisado_em = now() where id = v.id;
    processados := processados + 1;
  end loop;

  return processados;
end;
$$;

comment on function public.analisar_videos_pendentes(int) is
  'Processa até `limite` vídeos com status_transcricao=concluida e analisado_em NULL: tokeniza a transcrição, gera n-grams de 1 a 5 palavras, descarta tokens de 1 caractere, termos só-numéricos e os que começam/terminam em stopword, e grava em video_termos (delete+insert por vídeo). Frases de 3+ palavras não exigem mais repetição dentro do mesmo vídeo (migration 012) — a filtragem de ruído é por qtd_videos em termos_globais. Retorna quantos vídeos processou. Chamada em loop por YouTubeAnalise.gs (analisarPadroes()) até devolver 0.';

-- CREATE OR REPLACE não reseta GRANT/REVOKE já aplicados (migration 010) —
-- reafirmado aqui só por clareza de leitura, não é necessário para o efeito.
revoke all on function public.analisar_videos_pendentes(int) from public, anon, authenticated;
grant execute on function public.analisar_videos_pendentes(int) to service_role;

-- ----------------------------------------------------------------------------
-- 2) termos_ignorados: lista de banimento (vinhetas, genéricos) + view nova
-- ----------------------------------------------------------------------------

create table public.termos_ignorados (
  termo      text primary key,
  criado_em  timestamptz not null default now()
);

comment on table public.termos_ignorados is
  'Termos/frases banidos manualmente da Nuvem (vinhetas de abertura/fechamento, "se inscreva no canal", genéricos demais para servir de insight). termos_globais (abaixo) exclui qualquer termo presente aqui. Sem coluna `n`: bane o texto do termo, não uma combinação (termo, n) específica.';

-- termos_globais (migration 010) recriada: MESMAS colunas/tipos (termo, n,
-- total_ocorrencias, qtd_videos) — só o filtro novo muda, então
-- `create or replace view` é seguro aqui (Postgres só recusa OR REPLACE
-- quando a lista de colunas de saída muda; nada depende desta view além do
-- YouTubeAnalise.gs, que lê por nome de coluna via PostgREST).
create or replace view public.termos_globais
  with (security_invoker = true) as
select
  vt.termo,
  vt.n,
  sum(vt.ocorrencias)::bigint      as total_ocorrencias,
  count(distinct vt.video_id)::bigint as qtd_videos
from public.video_termos vt
where not exists (
  select 1 from public.termos_ignorados ti where ti.termo = vt.termo
)
group by vt.termo, vt.n;

comment on view public.termos_globais is
  'Agregado de video_termos por termo, excluindo termos presentes em termos_ignorados (migration 012): total_ocorrencias (soma entre todos os vídeos) e qtd_videos (em quantos vídeos distintos o termo aparece). View comum (não materializada) — ver justificativa na migration 010.';

alter table public.termos_ignorados enable row level security;

create policy "dono pode ler termos_ignorados"
  on public.termos_ignorados for select
  to authenticated
  using ((auth.jwt() ->> 'email') = 'abner@mevbrasil.com');

create policy "dono pode inserir termos_ignorados"
  on public.termos_ignorados for insert
  to authenticated
  with check ((auth.jwt() ->> 'email') = 'abner@mevbrasil.com');

create policy "dono pode deletar termos_ignorados"
  on public.termos_ignorados for delete
  to authenticated
  using ((auth.jwt() ->> 'email') = 'abner@mevbrasil.com');

-- Sem GRANT explícito de tabela (mesmo padrão de todas as outras — ver nota
-- no fim da migration 010): default privileges do projeto Supabase + RLS
-- acima é quem decide o que cada role enxerga/edita.

-- ----------------------------------------------------------------------------
-- 3) clusters_similaridade_log + atribuir_termo_cluster: log de similaridade
--    para calibrar o limiar (hoje 0.80, escolhido sem dado nenhum)
-- ----------------------------------------------------------------------------

create table public.clusters_similaridade_log (
  id               bigserial primary key,
  termo            text not null,
  similaridade_max float,
  cluster_id       bigint references public.clusters (id) on delete set null,
  criado_em        timestamptz not null default now()
);

comment on table public.clusters_similaridade_log is
  'Uma linha por chamada de atribuir_termo_cluster() que efetivamente calcula similaridade (não a checagem de idempotência no topo da função, que devolve cedo sem calcular nada): similaridade_max é a maior similaridade de cosseno encontrada entre p_embedding e algum cluster existente (NULL só no primeiríssimo termo, quando ainda não existe cluster nenhum), e cluster_id é onde o termo acabou (existente, se similaridade_max >= limiar da chamada, ou o cluster novo criado por não bater o limiar). Existe para calibrar o limiar (`atribuir_termo_cluster.p_limiar`, hoje 0.80 sem dado nenhum por trás) depois de acumular volume: um histograma de similaridade_max mostra se o limiar está fragmentando clusters demais (muita massa logo abaixo do limiar) ou misturando termos diferentes demais (muita massa logo acima).';

alter table public.clusters_similaridade_log enable row level security;

create policy "dono pode ler clusters_similaridade_log"
  on public.clusters_similaridade_log for select
  to authenticated
  using ((auth.jwt() ->> 'email') = 'abner@mevbrasil.com');

-- Sem GRANT explícito de tabela (mesma razão do bloco acima): é escrita só
-- pela função DEFINER abaixo, chamada com a service_role key.

-- Mesmas anotações de SECURITY DEFINER/search_path/revoke+grant nominal da
-- versão original (migration 010) — nada mudou nesse ponto, só o corpo
-- ganhou os 2 INSERTs de log (um em cada ramo que calcula similaridade; o
-- ramo de idempotência no topo continua sem logar nada, por não calcular
-- similaridade nenhuma).
create or replace function public.atribuir_termo_cluster(
  p_termo text,
  p_embedding vector(768),
  p_limiar float default 0.80
)
returns bigint
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_cluster_id   bigint;
  v_centro       vector(768);
  v_qtd_termos   int;
  v_similaridade float;
begin
  -- Idempotência (igual à migration 010): termo já tem cluster, devolve sem
  -- recalcular nada e sem logar (não houve similaridade calculada agora).
  select cluster_id into v_cluster_id
  from public.cluster_termos
  where termo = p_termo;

  if v_cluster_id is not null then
    return v_cluster_id;
  end if;

  -- Cluster com centro mais parecido (cosseno) do embedding — scan
  -- sequencial de propósito, ver comentário da tabela clusters na migration
  -- 010. Sem linha nenhuma (primeiro termo de todos): v_cluster_id e
  -- v_similaridade ficam NULL e caem no ramo "cria cluster novo" abaixo.
  select id, centro, qtd_termos, 1 - (centro <=> p_embedding)
    into v_cluster_id, v_centro, v_qtd_termos, v_similaridade
  from public.clusters
  order by centro <=> p_embedding asc
  limit 1;

  if v_cluster_id is not null and v_similaridade >= p_limiar then
    insert into public.cluster_termos (cluster_id, termo, embedding)
    values (v_cluster_id, p_termo, p_embedding);

    update public.clusters
    set centro = public.vector_normalizar_l2_(
          public.vector_multiplicar_(v_centro, v_qtd_termos::float) + p_embedding
        ),
        qtd_termos = v_qtd_termos + 1
    where id = v_cluster_id;

    insert into public.clusters_similaridade_log (termo, similaridade_max, cluster_id)
    values (p_termo, v_similaridade, v_cluster_id);

    return v_cluster_id;
  end if;

  insert into public.clusters (nome, centro, qtd_termos)
  values (null, p_embedding, 1)
  returning id into v_cluster_id;

  insert into public.cluster_termos (cluster_id, termo, embedding)
  values (v_cluster_id, p_termo, p_embedding);

  insert into public.clusters_similaridade_log (termo, similaridade_max, cluster_id)
  values (p_termo, v_similaridade, v_cluster_id);

  return v_cluster_id;
end;
$$;

comment on function public.atribuir_termo_cluster(text, vector, float) is
  'Acha o cluster com centro mais parecido (similaridade de cosseno) de p_embedding; se >= p_limiar (padrão 0.80), atribui p_termo a ele e atualiza o centro (média incremental re-normalizada). Senão, cria um cluster novo (nome NULL, a nomear) com p_termo como centro inicial. Registra a similaridade máxima encontrada em clusters_similaridade_log (migration 012) nos dois ramos acima (não no ramo de idempotência, que não calcula nada). Retorna o cluster_id. Chamada por YouTubeAnalise.gs para cada termo novo de termos_globais.';

revoke all on function public.atribuir_termo_cluster(text, vector, float) from public, anon, authenticated;
grant execute on function public.atribuir_termo_cluster(text, vector, float) to service_role;
