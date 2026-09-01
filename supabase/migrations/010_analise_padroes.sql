-- ============================================================================
-- Migration 010 — Nuvem de Palavras (Fase 2): análise de padrões
-- ============================================================================
-- Extrai os PADRÕES (palavras e frases que se repetem) das transcrições
-- gravadas pela Fase 1 (migration 009, `videos.transcricao`). Todo o trabalho
-- pesado (tokenização, n-grams, agregação) roda em SQL — o Apps Script só
-- chama duas funções RPC em loop, ficando leve. Sem front-end ainda: esta
-- fase só deixa os termos extraídos e agrupados em cluster semântico no
-- banco, para a Fase 3 (aba "Nuvem de Palavras") consumir depois.
--
-- Peças novas:
--   `stopwords_pt`      — lista (semente embutida) de palavras vazias do
--                         pt-BR, para não poluir a nuvem com "de", "que",
--                         "né", "tá" etc. Comparação é feita SEM ACENTO
--                         (extensão `unaccent`) e em minúsculas — a coluna
--                         guarda a forma já normalizada.
--   `videos.analisado_em` — timestamp que marca quando um vídeo teve seus
--                         termos extraídos; NULL = ainda não passou pela
--                         análise. Mesmo padrão de "campo de progresso" que
--                         `status_transcricao` já usa na Fase 1.
--   `video_termos`      — um registro por (vídeo, termo, tamanho do n-gram),
--                         com a contagem de ocorrências NAQUELE vídeo.
--   `termos_globais`    — view que soma `video_termos` por termo (ver
--                         justificativa "view vs. materializada" abaixo).
--   `analisar_videos_pendentes(limite)` — processa até `limite` vídeos
--                         concluídos e ainda não analisados: tokeniza,
--                         gera n-grams de 1 a 5 palavras, descarta stopwords
--                         e grava em `video_termos`. Chamada em loop pelo
--                         Apps Script (RPC) até não sobrar pendência.
--   `clusters` / `cluster_termos` — agrupamento semântico dos termos mais
--                         frequentes (embedding do Gemini, mesmo padrão do
--                         Code.gs: gemini-embedding-001, 768d, normalizado
--                         L2). `atribuir_termo_cluster(termo, embedding,
--                         limiar)` acha o cluster mais parecido (cosseno) ou
--                         cria um novo, e atualiza o centro incrementalmente.
--
-- Preenchimento: apps-script/YouTubeAnalise.gs (analisarPadroes()), rodando a
-- cada 30 min — veja o README (seção "Nuvem de Palavras — Fase 2").
--
-- Como aplicar: automático no merge se o secret SUPABASE_DB_URL estiver
-- configurado (workflow migrations.yml); senão, cole este arquivo inteiro no
-- SQL Editor do Supabase e execute (DEPOIS da 009 — usa `videos` e reaproveita
-- a extensão `vector` já habilitada pela 004).
-- ============================================================================

-- Extensão para comparar palavras ignorando acento ("é"/"e", "não"/"nao") —
-- disponível no Supabase free, só precisa ser habilitada (mesmo padrão da
-- `vector` na migration 004).
create extension if not exists unaccent;

-- ----------------------------------------------------------------------------
-- stopwords_pt: palavras vazias do pt-BR (semente embutida)
-- ----------------------------------------------------------------------------
-- Guardada já em minúsculas e SEM ACENTO — é exatamente o formato que
-- `analisar_videos_pendentes` produz para comparar (unaccent(lower(palavra))),
-- então a checagem de stopword é uma igualdade direta, sem função na cláusula
-- WHERE do lado da tabela.

create table public.stopwords_pt (
  palavra text primary key
);

comment on table public.stopwords_pt is
  'Palavras vazias do pt-BR (artigos, preposições, pronomes, conjunções, contrações, marcadores de fala coloquial) — já em minúsculas e sem acento. Usada por analisar_videos_pendentes() para descartar n-grams que começam ou terminam numa palavra vazia. Semente embutida nesta migration; dá para acrescentar palavras depois com um INSERT direto.';

insert into public.stopwords_pt (palavra)
select distinct p from unnest(array[
  -- Artigos
  'o', 'a', 'os', 'as', 'um', 'uma', 'uns', 'umas',

  -- Preposições simples
  'de', 'em', 'por', 'para', 'com', 'sem', 'sob', 'sobre', 'entre', 'ate',
  'apos', 'ante', 'contra', 'desde', 'perante', 'tras', 'per',

  -- Contrações de preposição + artigo/pronome
  'do', 'da', 'dos', 'das', 'no', 'na', 'nos', 'nas', 'ao', 'aos',
  'pelo', 'pela', 'pelos', 'pelas',
  'num', 'numa', 'nuns', 'numas', 'dum', 'duma', 'duns', 'dumas',
  'dele', 'dela', 'deles', 'delas', 'nele', 'nela', 'neles', 'nelas',

  -- Pronomes pessoais e de tratamento
  'eu', 'tu', 'ele', 'ela', 'nos', 'vos', 'eles', 'elas',
  'me', 'te', 'se', 'lhe', 'lhes', 'mim', 'ti', 'si',
  'comigo', 'contigo', 'conosco', 'convosco',
  'voce', 'voces', 'vc', 'vcs',

  -- Pronomes possessivos
  'meu', 'minha', 'meus', 'minhas', 'teu', 'tua', 'teus', 'tuas',
  'seu', 'sua', 'seus', 'suas',
  'nosso', 'nossa', 'nossos', 'nossas', 'vosso', 'vossa', 'vossos', 'vossas',

  -- Pronomes demonstrativos
  'este', 'esta', 'estes', 'estas', 'isto',
  'esse', 'essa', 'esses', 'essas', 'isso',
  'aquele', 'aquela', 'aqueles', 'aquelas', 'aquilo',
  'mesmo', 'mesma', 'mesmos', 'mesmas', 'proprio', 'propria', 'proprios', 'proprias',
  'tal', 'tais',

  -- Pronomes relativos e interrogativos
  'que', 'qual', 'quais', 'quem', 'cujo', 'cuja', 'cujos', 'cujas',
  'quanto', 'quanta', 'quantos', 'quantas', 'onde',

  -- Pronomes e advérbios indefinidos
  'algum', 'alguma', 'alguns', 'algumas',
  'nenhum', 'nenhuma', 'nenhuns', 'nenhumas',
  'todo', 'toda', 'todos', 'todas',
  'outro', 'outra', 'outros', 'outras',
  'varios', 'varias', 'qualquer', 'quaisquer', 'cada',
  'ninguem', 'alguem', 'algo', 'nada', 'tudo',

  -- Conjunções
  'e', 'ou', 'mas', 'porem', 'contudo', 'todavia', 'entretanto',
  'portanto', 'logo', 'pois', 'porque', 'porquanto',
  'caso', 'quando', 'enquanto', 'embora', 'conforme',
  'senao', 'nem', 'tampouco',

  -- Advérbios comuns
  'nao', 'sim', 'tambem', 'ainda', 'ja', 'agora', 'aqui', 'ali', 'la', 'ai',
  'assim', 'muito', 'muita', 'muitos', 'muitas',
  'pouco', 'pouca', 'poucos', 'poucas',
  'mais', 'menos', 'bem', 'mal', 'sempre', 'nunca', 'talvez',
  'so', 'apenas', 'quase', 'tanto', 'tanta', 'tantos', 'tantas', 'demais',
  'hoje', 'ontem', 'amanha', 'cedo', 'tarde',
  'dentro', 'fora', 'acima', 'abaixo', 'adiante', 'perto', 'longe', 'como',

  -- Verbos auxiliares/copulativos (formas mais frequentes na fala)
  'ser', 'estar', 'ter', 'haver',
  'eh', 'sao', 'foi', 'foram', 'era', 'eram', 'sera', 'serao', 'seria', 'seriam',
  'esta', 'estao', 'estava', 'estavam', 'esteve', 'estive', 'estivemos',
  'tem', 'tinha', 'tinham', 'teve', 'tiveram', 'temos',
  'ha', 'havia', 'vai', 'vao', 'vou', 'vamos', 'vem', 'vinha', 'vindo',
  'sendo', 'tendo', 'sido',

  -- Marcadores de fala coloquial / muletas de discurso
  'ne', 'ta', 'tava', 'to', 'toh', 'pra', 'pro', 'pras', 'pros',
  'tipo', 'cara', 'mano', 'ok', 'bom', 'viu', 'olha', 'sabe',
  'entendeu', 'certo', 'hum', 'ah', 'oh', 'gente', 'entao', 'e', 'ai', 'tao'
]) as p
on conflict (palavra) do nothing;

-- ----------------------------------------------------------------------------
-- videos.analisado_em: marca de progresso da análise de padrões
-- ----------------------------------------------------------------------------

alter table public.videos add column if not exists analisado_em timestamptz;

comment on column public.videos.analisado_em is
  'Quando este vídeo teve seus termos extraídos para video_termos (analisar_videos_pendentes()). NULL = ainda não analisado. Independente de status_transcricao: só entra na fila quando status_transcricao = ''concluida''.';

-- Índice parcial: cobre exatamente a consulta de analisar_videos_pendentes()
-- (vídeos concluídos e ainda não analisados, mais recentes primeiro) sem
-- varrer o restante da tabela.
create index videos_pendente_analise_idx
  on public.videos (publicado_em desc nulls last)
  where status_transcricao = 'concluida' and analisado_em is null;

-- ----------------------------------------------------------------------------
-- video_termos: termos (1 a 5 palavras) extraídos de cada vídeo
-- ----------------------------------------------------------------------------

create table public.video_termos (
  id           bigserial primary key,
  video_id     uuid not null references public.videos (id) on delete cascade,
  termo        text not null,
  n            smallint not null check (n between 1 and 5),
  ocorrencias  int not null check (ocorrencias > 0)
);

comment on table public.video_termos is
  'Termos extraídos da transcrição de um vídeo por analisar_videos_pendentes(): n=1 é uma palavra, n=2..5 é uma frase de n palavras. ocorrencias conta repetições DENTRO do vídeo. Gravado como delete+insert por vídeo (idempotente) — reprocessar um vídeo nunca duplica.';
comment on column public.video_termos.n is
  'Tamanho do n-gram em palavras (1 a 5).';

create index video_termos_termo_idx    on public.video_termos (termo);
create index video_termos_video_id_idx on public.video_termos (video_id);

-- ----------------------------------------------------------------------------
-- termos_globais: agregado de video_termos por termo
-- ----------------------------------------------------------------------------
-- VIEW comum, não materializada — decisão deliberada:
--   1. Frescor: a análise roda incrementalmente (analisar_videos_pendentes()
--      a cada 30 min do trigger do Apps Script, um punhado de vídeos por
--      rodada). Uma view materializada ficaria desatualizada entre REFRESHes
--      e exigiria mais uma chamada RPC (REFRESH MATERIALIZED VIEW) no
--      YouTubeAnalise.gs só para isso — complexidade sem ganho aqui.
--   2. Escala: o acervo é ~276 vídeos e a agregação é um GROUP BY simples
--      sobre video_termos (indexada por termo), com HNSW/pgvector nem
--      envolvido nesta consulta — o plano é rápido mesmo recalculado a cada
--      leitura. Se o acervo crescer bastante, materializar é uma migration
--      isolada (troca o "create view" por "create materialized view" + um
--      REFRESH no fim de analisarPadroes()) sem mudar quem consome.
-- `security_invoker = true` (Postgres 15+): a view aplica a RLS de QUEM
-- CONSULTA (a de video_termos), não a do dono da view — mesmo espírito do
-- "SECURITY INVOKER" explicitado nas funções match_ads (migrations 004/005/008).
create view public.termos_globais
  with (security_invoker = true) as
select
  termo,
  n,
  sum(ocorrencias)::bigint      as total_ocorrencias,
  count(distinct video_id)::bigint as qtd_videos
from public.video_termos
group by termo, n;

comment on view public.termos_globais is
  'Agregado de video_termos por termo: total_ocorrencias (soma entre todos os vídeos) e qtd_videos (em quantos vídeos distintos o termo aparece). View comum (não materializada) — ver justificativa na migration 010.';

-- ----------------------------------------------------------------------------
-- analisar_videos_pendentes: tokeniza + gera n-grams + grava video_termos
-- ----------------------------------------------------------------------------
-- SECURITY DEFINER (ao contrário de match_ads, que é INVOKER de propósito):
-- aqui não é sobre RLS — quem chama isto é sempre o Apps Script com a
-- service_role key, que já ignora RLS por padrão — é sobre travar o
-- search_path (`set search_path = public, pg_temp`) contra shadowing de
-- schema, uma boa prática padrão para funções DEFINER. Por escrever nas
-- tabelas (video_termos, videos), o EXECUTE é revogado de PUBLIC/anon/
-- authenticated e concedido só a service_role logo abaixo (o Supabase
-- concede EXECUTE em funções novas de public direto para anon/authenticated,
-- não só via PUBLIC — revogar só de PUBLIC não seria suficiente) — bem
-- diferente do "sem GRANTs explícitos"
-- das tabelas comuns (aquele padrão vale para SELECT em tabelas com RLS
-- própria; aqui é uma função DEFINER com efeito colateral, que não pode ficar
-- aberta a anon/authenticated).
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
    -- delete+insert por vídeo: idempotente mesmo que este vídeo já tivesse
    -- termos de uma tentativa anterior (ex.: reprocessamento manual após
    -- zerar analisado_em).
    delete from public.video_termos where video_id = v.id;

    with palavras as (
      -- lowercase + pontuação fora ([:alnum:] é ciente de locale: mantém
      -- acentos — "ação", "não" saem inteiros) + tokeniza por espaço.
      select t.pos, t.palavra
      from unnest(
        regexp_split_to_array(
          trim(regexp_replace(lower(v.transcricao), '[^[:alnum:]]+', ' ', 'g')),
          '\s+'
        )
      ) with ordinality as t(palavra, pos)
      where t.palavra <> ''
    ),
    -- Uma linha por posição, com as próximas 4 palavras ao lado via LEAD —
    -- de onde os n-grams de 2 a 5 palavras são montados sem outro self-join.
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
    -- Descarta n-gram cuja primeira OU última palavra é stopword — cobre
    -- também o unigrama-stopword sozinho, já que aí primeira = última = termo.
    filtrados as (
      select n, termo
      from ngrams
      where not exists (
        select 1 from public.stopwords_pt sw where sw.palavra = unaccent(primeira)
      )
      and not exists (
        select 1 from public.stopwords_pt sw where sw.palavra = unaccent(ultima)
      )
    ),
    -- n=1 e n=2 entram com 1 ocorrência já; frases maiores (n>=3) só valem a
    -- pena guardar se repetiram pelo menos 2x no vídeo (senão é ruído — uma
    -- transcrição de ~10 min gera milhares de 5-gramas únicos).
    agregados as (
      select n, termo, count(*) as ocorrencias
      from filtrados
      group by n, termo
      having count(*) >= (case when n >= 3 then 2 else 1 end)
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
  'Processa até `limite` vídeos com status_transcricao=concluida e analisado_em NULL: tokeniza a transcrição, gera n-grams de 1 a 5 palavras, descarta os que começam/terminam em stopword, e grava em video_termos (delete+insert por vídeo). Retorna quantos vídeos processou. Chamada em loop por YouTubeAnalise.gs (analisarPadroes()) até devolver 0.';

-- REVOKE de PUBLIC não basta: o Supabase concede EXECUTE em funções novas de
-- public DIRETO para anon/authenticated (via default privileges do projeto),
-- não através do pseudo-role PUBLIC — então uma função SECURITY DEFINER com
-- efeito colateral fica alcançável por qualquer sessão autenticada (ou até
-- anônima) até que os dois sejam revogados nominalmente, como abaixo.
revoke all on function public.analisar_videos_pendentes(int) from public, anon, authenticated;
grant execute on function public.analisar_videos_pendentes(int) to service_role;

-- ----------------------------------------------------------------------------
-- Clusters semânticos dos termos mais frequentes
-- ----------------------------------------------------------------------------

create table public.clusters (
  id          bigserial primary key,
  nome        text,
  centro      vector(768) not null,
  qtd_termos  int not null default 0,
  criado_em   timestamptz not null default now()
);

comment on table public.clusters is
  'Cluster semântico de termos (agrupados por proximidade de embedding, não por texto igual — ex.: "prova social" e "depoimento de cliente" no mesmo cluster). `centro` é a média (re-normalizada) dos embeddings dos termos do cluster. `nome` fica NULL até YouTubeAnalise.gs nomear o cluster via Gemini (qtd_termos >= 3).';
comment on column public.clusters.centro is
  'Centroide do cluster: média incremental (re-normalizada L2) dos embeddings de cluster_termos. Atualizado por atribuir_termo_cluster() a cada novo termo.';

create table public.cluster_termos (
  id          bigserial primary key,
  cluster_id  bigint not null references public.clusters (id) on delete cascade,
  termo       text not null unique,
  embedding   vector(768) not null,
  criado_em   timestamptz not null default now()
);

comment on table public.cluster_termos is
  'Um registro por termo já atribuído a um cluster (atribuir_termo_cluster()). `termo` é unique: um termo pertence a no máximo um cluster.';

create index cluster_termos_cluster_id_idx on public.cluster_termos (cluster_id);

-- Sem índice ANN (HNSW/IVFFlat) em clusters.centro de propósito: o número de
-- clusters é pequeno (dezenas a poucas centenas, uma linha por tema
-- recorrente no canal) e a tabela muda a cada chamada de
-- atribuir_termo_cluster() — um índice ANN reconstruído o tempo todo custaria
-- mais do que economizaria. O `order by centro <=> embedding limit 1` abaixo
-- faz scan sequencial, rápido nessa escala.

-- ----------------------------------------------------------------------------
-- Helpers de aritmética vetorial (pgvector não tem escalar * vetor nativo)
-- ----------------------------------------------------------------------------

create or replace function public.vector_multiplicar_(v vector, escalar float)
returns vector
language sql
immutable
as $$
  select (array(select x * escalar from unnest(v::float4[]) as x))::vector
$$;

comment on function public.vector_multiplicar_(vector, float) is
  'Multiplica cada componente de v por escalar. pgvector expõe + e - entre vetores mas não vetor*escalar nativamente; via array é o jeito direto. Usada só pelo centro incremental de atribuir_termo_cluster().';

create or replace function public.vector_normalizar_l2_(v vector)
returns vector
language sql
immutable
as $$
  select case
    when vector_norm(v) = 0 then v
    else public.vector_multiplicar_(v, 1.0 / vector_norm(v))
  end
$$;

comment on function public.vector_normalizar_l2_(vector) is
  'Normalização L2 em SQL — mesmo contrato de normalizarL2_() no Code.gs/YouTubeAnalise.gs: divide pela norma (vetor de norma zero volta como está).';

-- ----------------------------------------------------------------------------
-- atribuir_termo_cluster: acha o cluster mais parecido ou cria um novo
-- ----------------------------------------------------------------------------
-- Mesma razão de SECURITY DEFINER + search_path fixo de
-- analisar_videos_pendentes() acima (não é sobre RLS — é sobre search_path
-- travado, e o EXECUTE é revogado de PUBLIC/anon/authenticated logo abaixo).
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
  -- Idempotência: se p_termo JÁ tem cluster (chamada repetida — reprocesso
  -- manual, retry do YouTubeAnalise.gs em cima de uma etapa que já tinha
  -- avançado etc.), não reatribui nem mexe no centro/qtd_termos de cluster
  -- nenhum — só devolve o cluster que ele já tem. Sem esta checagem, um
  -- ON CONFLICT (termo) DO UPDATE moveria o termo para outro cluster sem
  -- decrementar qtd_termos/centro do cluster antigo, deixando os dois
  -- contadores errados (o de origem inflado, o de destino incompleto).
  select cluster_id into v_cluster_id
  from public.cluster_termos
  where termo = p_termo;

  if v_cluster_id is not null then
    return v_cluster_id;
  end if;

  -- Cluster com centro mais parecido (cosseno) do embedding — scan
  -- sequencial de propósito, ver comentário acima da tabela clusters.
  -- Sem linha nenhuma (primeiro termo de todos): v_cluster_id fica NULL e
  -- cai direto no ramo "cria cluster novo" abaixo.
  select id, centro, qtd_termos, 1 - (centro <=> p_embedding)
    into v_cluster_id, v_centro, v_qtd_termos, v_similaridade
  from public.clusters
  order by centro <=> p_embedding asc
  limit 1;

  if v_cluster_id is not null and v_similaridade >= p_limiar then
    insert into public.cluster_termos (cluster_id, termo, embedding)
    values (v_cluster_id, p_termo, p_embedding);

    -- Média incremental re-normalizada: trata o centro atual (já normalizado)
    -- como aproximação da soma direcional dos termos já vistos — escala por
    -- qtd_termos, soma o novo embedding e re-normaliza. Mesma ideia da
    -- normalização L2 do Code.gs, só que incremental.
    update public.clusters
    set centro = public.vector_normalizar_l2_(
          public.vector_multiplicar_(v_centro, v_qtd_termos::float) + p_embedding
        ),
        qtd_termos = v_qtd_termos + 1
    where id = v_cluster_id;

    return v_cluster_id;
  end if;

  insert into public.clusters (nome, centro, qtd_termos)
  values (null, p_embedding, 1)
  returning id into v_cluster_id;

  insert into public.cluster_termos (cluster_id, termo, embedding)
  values (v_cluster_id, p_termo, p_embedding);

  return v_cluster_id;
end;
$$;

comment on function public.atribuir_termo_cluster(text, vector, float) is
  'Acha o cluster com centro mais parecido (similaridade de cosseno) de p_embedding; se >= p_limiar (padrão 0.80), atribui p_termo a ele e atualiza o centro (média incremental re-normalizada). Senão, cria um cluster novo (nome NULL, a nomear) com p_termo como centro inicial. Retorna o cluster_id. Chamada por YouTubeAnalise.gs para cada termo novo de termos_globais.';

revoke all on function public.atribuir_termo_cluster(text, vector, float) from public, anon, authenticated;
grant execute on function public.atribuir_termo_cluster(text, vector, float) to service_role;

-- ----------------------------------------------------------------------------
-- Row Level Security
-- ----------------------------------------------------------------------------
-- Mesmo padrão das migrations 001/009: só leitura, só para o dono
-- (authenticated com o e-mail certo). Nenhuma dessas tabelas é editada pelo
-- front — quem escreve são as funções DEFINER acima (chamadas com a
-- service_role key, que ignora RLS) — por isso só existe policy de SELECT.
--
-- ============================================================================
-- ATENÇÃO: troque abner@mevbrasil.com pelo e-mail do SEU usuário do Supabase
-- Auth (o mesmo trocado nas migrations 001 e 009) antes de aplicar.
-- ============================================================================

alter table public.stopwords_pt  enable row level security;
alter table public.video_termos  enable row level security;
alter table public.clusters      enable row level security;
alter table public.cluster_termos enable row level security;

create policy "dono pode ler stopwords_pt"
  on public.stopwords_pt for select
  to authenticated
  using ((auth.jwt() ->> 'email') = 'abner@mevbrasil.com');

create policy "dono pode ler video_termos"
  on public.video_termos for select
  to authenticated
  using ((auth.jwt() ->> 'email') = 'abner@mevbrasil.com');

create policy "dono pode ler clusters"
  on public.clusters for select
  to authenticated
  using ((auth.jwt() ->> 'email') = 'abner@mevbrasil.com');

create policy "dono pode ler cluster_termos"
  on public.cluster_termos for select
  to authenticated
  using ((auth.jwt() ->> 'email') = 'abner@mevbrasil.com');

-- Sem GRANTs explícitos de tabela aqui (mesmo padrão das migrations 001..009):
-- os privilégios de SELECT/INSERT/UPDATE/DELETE em novas tabelas de public já
-- vêm das default privileges do projeto Supabase; RLS acima é quem decide o
-- que cada role realmente enxerga. As duas funções DEFINER acima são a
-- exceção deliberada (comentada em cada uma): têm efeito colateral e por
-- isso o EXECUTE é revogado de PUBLIC/anon/authenticated e concedido só a
-- service_role.
