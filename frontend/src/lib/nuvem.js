import { supabase } from './supabase';

/**
 * Camada de dados da aba "Nuvem de Palavras" (Fase 3). Lê as tabelas/view
 * criadas pela Fase 2 (migration 010_analise_padroes.sql): `video_termos`,
 * a view `termos_globais`, `clusters` e `cluster_termos`. Nenhuma escrita
 * aqui — a análise é preenchida só pelo Apps Script (YouTubeAnalise.gs),
 * a UI é 100% leitura.
 */

// Tetos deliberados em toda consulta daqui: o objetivo é nunca puxar
// `video_termos` inteiro (pode chegar a dezenas de milhares de linhas com o
// acervo maduro). Cada função abaixo limita o que busca.
export const LIMITE_NUVEM_PADRAO = 120; // "máx ~120 termos renderizados" (spec da Fase 3)
// Mapa de assuntos: busca MAIS termos do que renderiza porque o topo do ranking
// por nº de vídeos é ocupado por frases-cola ("faz sentido", "pode fazer"),
// podadas depois no cliente (ver FRACAO_MAX_TERMO_RELEVANTE em lib/mapa.js) —
// no acervo real (~276 vídeos) sobram bem mais de 150 relevantes em 450.
export const LIMITE_BUSCA_MAPA = 450;
const LIMITE_LINHAS_AGREGACAO_PERIODO = 8000; // teto de linhas de video_termos ao agregar por período (client-side)
const LIMITE_VIDEOS_POR_TERMO = 200;
const LIMITE_TRECHOS_POR_VIDEO = 300;
const LIMITE_CLUSTERS_PADRAO = 60;
const LIMITE_TERMOS_POR_CLUSTER = 80;
export const LIMITE_TENDENCIAS_TERMOS = 100; // "top ~100 termos" (spec da visão Tendências, Fase 3c)
const LIMITE_LINHAS_TENDENCIA_POR_LOTE = 12000; // mesmo teto de segurança de LIMITE_LINHAS_COOCORRENCIA_POR_LOTE, por lote de termos
// Teto de vídeos ao listar o período inteiro (independente de termo) pra normalizar
// a série por bucket — no volume real do acervo (~276 vídeos, ver comentários acima)
// isto nunca é tocado; é só uma trava de segurança.
const LIMITE_VIDEOS_PERIODO = 5000;
// "6 anúncios parecidos" no painel do termo — cards compactos, cabe bem numa
// linha ou duas do overlay sem exigir scroll extra.
export const LIMITE_ADS_SIMILARES_PADRAO = 6;

// ---- Co-ocorrência e clusters (Mapa de assuntos / Tendências) ------------
// Tamanho de lote dos `IN (...)` batelados contra video_termos/cluster_termos
// — termos vêm da nuvem (até LIMITE_NUVEM_PADRAO), mas uma URL com 120
// termos de uma vez é arriscada (query string longa, termos com espaço/
// acento escapados). 30 por lote mantém a URL curta sem multiplicar demais
// o número de requisições (120 termos ≈ 4 lotes).
const TAMANHO_LOTE_TERMOS = 30;
// Teto de linhas de video_termos por lote: um termo muito frequente pode
// aparecer em quase todo vídeo do acervo (~276 hoje) — 30 termos assim
// nesse volume ainda fica bem abaixo disto. Serve de trava de segurança,
// não de expectativa normal.
const LIMITE_LINHAS_COOCORRENCIA_POR_LOTE = 12000;

/**
 * Lista de `n`s (tamanho do n-grama) que cada modo da aba busca —
 * compartilhada entre a nuvem de spans e Tendências para não divergir.
 */
/** Todos os tamanhos de n-grama (1 palavra a 5) — universo do Mapa de assuntos. */
export const NS_TODOS = [1, 2, 3, 4, 5];

export function nsParaModo(modo, tamanhoFrase) {
  if (modo === 'palavras') return [1];
  if (modo === 'frases') return tamanhoFrase === 'todas' ? [2, 3, 4, 5] : [tamanhoFrase];
  // 'grupos' (e o Mapa de assuntos, que usa NS_TODOS direto): universo
  // completo de termos, palavras + frases — o agrupamento é quem organiza.
  return NS_TODOS;
}

/** Escapa "%" e "_" antes de montar um padrão ilike com texto digitado pelo usuário. */
function escaparIlike(texto) {
  return texto.replace(/[%_\\]/g, (c) => `\\${c}`);
}

/**
 * Existe pelo menos um termo extraído em todo o acervo? Independe de
 * qualquer filtro — usado para decidir entre o estado vazio "análise ainda
 * rodando" (Fase 2 sem ter processado nada ainda) e "nada encontrado com
 * esses filtros" (há dados, mas o filtro atual não bate com nada).
 */
export async function existemTermosNoAcervo() {
  const { data, error } = await supabase.from('termos_globais').select('termo').limit(1);
  if (error) throw new Error(error.message);
  return data.length > 0;
}

/**
 * Termos agregados para a nuvem/lista. Sem filtro de período: usa a view
 * `termos_globais` (agregada no banco, rápida). Com filtro de período: não
 * dá para usar a view (ela não sabe de `videos.publicado_em`) — agrega em
 * cima de `video_termos` com join em `videos`, limitado a
 * LIMITE_LINHAS_AGREGACAO_PERIODO linhas.
 */
// Critério padrão de ordenação em toda a aba (nuvem, mapa e a seleção dos
// termos de Tendências): `qtd_videos` (nº de vídeos DISTINTOS onde o termo
// aparece) em vez de `total_ocorrencias` (soma bruta de menções) — sem isto,
// um termo repetido dezenas de vezes num único vídeo (ex.: um jargão que o
// apresentador usa em loop numa aula) sobe ao topo do ranking mesmo
// aparecendo numa fração ínfima do acervo, o que não é "termo relevante do
// canal", é só um vídeo específico com um tique de fala. `total_ocorrencias`
// continua disponível como alternativa (toggle na UI) pra quem quer volume
// bruto mesmo assim.
export const ORDENACAO_PADRAO = 'qtd_videos';

export async function buscarTermos({
  ns, busca, freqMin, periodoDe, periodoAte, limite = LIMITE_NUVEM_PADRAO, ordenarPor = ORDENACAO_PADRAO,
}) {
  const temPeriodo = Boolean(periodoDe || periodoAte);
  return temPeriodo
    ? buscarTermosPorPeriodo({ ns, busca, freqMin, periodoDe, periodoAte, limite, ordenarPor })
    : buscarTermosGlobais({ ns, busca, freqMin, limite, ordenarPor });
}

async function buscarTermosGlobais({ ns, busca, freqMin, limite, ordenarPor }) {
  let q = supabase.from('termos_globais').select('termo,n,total_ocorrencias,qtd_videos');
  if (ns?.length) q = q.in('n', ns);
  if (busca) q = q.ilike('termo', `%${escaparIlike(busca)}%`);
  if (freqMin) q = q.gte('total_ocorrencias', freqMin);
  q = q.order(ordenarPor, { ascending: false }).limit(limite);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return data;
}

async function buscarTermosPorPeriodo({ ns, busca, freqMin, periodoDe, periodoAte, limite, ordenarPor }) {
  // `videos!inner(...)` faz o join valer como filtro (exclui video_termos sem
  // vídeo dentro do período) — os `.gte`/`.lte` em "videos.publicado_em"
  // filtram pela coluna do lado embutido (sintaxe do PostgREST).
  // Sem ORDER BY, um LIMIT em cima de uma tabela sem índice ordenado devolve
  // um corte ARBITRÁRIO das linhas (não as N maiores) — period grande o
  // bastante pra estourar o teto ficaria com uma amostra instável a cada
  // reload. `order('ocorrencias', desc)` não corrige isso por completo (um
  // termo espalhado em ocorrências pequenas por muitos vídeos ainda pode
  // perder linhas antes de um termo concentrado), mas é a aproximação barata
  // disponível sem RPC — no volume real do acervo (~276 vídeos) o teto nem
  // chega a ser tocado na prática.
  let q = supabase
    .from('video_termos')
    .select('termo,n,ocorrencias,video_id,videos!inner(publicado_em)')
    .order('ocorrencias', { ascending: false })
    .limit(LIMITE_LINHAS_AGREGACAO_PERIODO);
  if (ns?.length) q = q.in('n', ns);
  if (busca) q = q.ilike('termo', `%${escaparIlike(busca)}%`);
  if (periodoDe) q = q.gte('videos.publicado_em', periodoDe);
  if (periodoAte) q = q.lte('videos.publicado_em', periodoAte);
  const { data, error } = await q;
  if (error) throw new Error(error.message);

  // Agregação client-side (não dá para GROUP BY via PostgREST sem RPC): soma
  // ocorrencias por (n, termo) e conta vídeos distintos.
  const agregados = new Map();
  for (const linha of data) {
    const chave = `${linha.n}::${linha.termo}`;
    let ag = agregados.get(chave);
    if (!ag) {
      ag = { termo: linha.termo, n: linha.n, total_ocorrencias: 0, videoIds: new Set() };
      agregados.set(chave, ag);
    }
    ag.total_ocorrencias += linha.ocorrencias;
    ag.videoIds.add(linha.video_id);
  }
  let lista = [...agregados.values()].map((a) => ({
    termo: a.termo,
    n: a.n,
    total_ocorrencias: a.total_ocorrencias,
    qtd_videos: a.videoIds.size,
  }));
  if (freqMin) lista = lista.filter((a) => a.total_ocorrencias >= freqMin);
  lista.sort((a, b) => b[ordenarPor] - a[ordenarPor]);
  return lista.slice(0, limite);
}

/** Clusters (grupos semânticos), ordenados pelos maiores primeiro. */
export async function buscarClusters({ busca, tamanhoMin, limite = LIMITE_CLUSTERS_PADRAO }) {
  let q = supabase.from('clusters').select('id,nome,qtd_termos,criado_em');
  if (busca) q = q.ilike('nome', `%${escaparIlike(busca)}%`);
  if (tamanhoMin) q = q.gte('qtd_termos', tamanhoMin);
  q = q.order('qtd_termos', { ascending: false }).limit(limite);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return data;
}

/**
 * Termos de um cluster, já com `total_ocorrencias`/`qtd_videos` (join manual
 * com `termos_globais`, já que `cluster_termos` só guarda o embedding).
 * Sempre por `total_ocorrencias` (não segue o toggle "Ordenar por" da Nuvem)
 * — esse toggle fica ESCONDIDO justamente na visão de Grupos (`modoClusterUI`
 * em Nuvem.jsx), então não há controle visível pro usuário mudar isto aqui;
 * ligar os dois faria os termos de um grupo expandido mudarem de ordem por
 * causa de um toggle ajustado antes, num modo diferente, sem o usuário ver
 * onde — pior que a ordenação fixa atual.
 */
export async function buscarTermosDoCluster(clusterId, limite = LIMITE_TERMOS_POR_CLUSTER) {
  const { data: membros, error } = await supabase
    .from('cluster_termos')
    .select('termo')
    .eq('cluster_id', clusterId)
    .limit(limite);
  if (error) throw new Error(error.message);
  const termos = membros.map((m) => m.termo);
  if (termos.length === 0) return [];

  const { data: globais, error: error2 } = await supabase
    .from('termos_globais')
    .select('termo,n,total_ocorrencias,qtd_videos')
    .in('termo', termos);
  if (error2) throw new Error(error2.message);

  const porTermo = new Map(globais.map((g) => [g.termo, g]));
  return termos
    .map((t) => porTermo.get(t) || { termo: t, n: null, total_ocorrencias: 0, qtd_videos: 0 })
    .sort((a, b) => b.total_ocorrencias - a.total_ocorrencias);
}

/**
 * Vídeos onde um termo aparece (para o painel lateral), com a contagem de
 * ocorrências naquele vídeo. Respeita o filtro de período ativo, se houver.
 */
export async function buscarVideosDoTermo({ termo, n, periodoDe, periodoAte, limite = LIMITE_VIDEOS_POR_TERMO }) {
  let q = supabase
    .from('video_termos')
    .select('ocorrencias,videos!inner(id,titulo,publicado_em,youtube_id)')
    .eq('termo', termo);
  if (n != null) q = q.eq('n', n);
  if (periodoDe) q = q.gte('videos.publicado_em', periodoDe);
  if (periodoAte) q = q.lte('videos.publicado_em', periodoAte);
  q = q.order('ocorrencias', { ascending: false }).limit(limite);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return data.map((linha) => ({ ...linha.videos, ocorrencias: linha.ocorrencias }));
}

/** Trechos de um vídeo que contêm o termo (para o link com timestamp). */
export async function buscarTrechosComTermo(videoId, termo, limite = LIMITE_TRECHOS_POR_VIDEO) {
  const { data, error } = await supabase
    .from('video_trechos')
    .select('id,ordem,inicio_segundos,fim_segundos,texto')
    .eq('video_id', videoId)
    .ilike('texto', `%${escaparIlike(termo)}%`)
    .order('ordem', { ascending: true })
    .limit(limite);
  if (error) throw new Error(error.message);
  return data;
}

// ---- Cruzamento com o acervo de anúncios (migration 011) ---------------

/**
 * Anúncios do swipe file (tabela `ads`) mais parecidos semanticamente com um
 * termo da Nuvem — cruza `cluster_termos.embedding` (migration 010, mesmo
 * modelo/normalização do embedding de `ads`, migration 004) via a RPC
 * `ads_similares_a_termo` (migration 011). Termo ainda sem cluster semântico
 * (não passou por `atribuir_termo_cluster`, ou é raro demais) → a RPC devolve
 * zero linhas, não erro; o chamador usa lista vazia para o estado "termo
 * ainda sem grupo semântico" (não dá pra distinguir de "tem cluster mas
 * nenhum anúncio parecido" — na prática ambos viram a mesma mensagem no
 * painel, ver comentário em PainelTermo.jsx).
 *
 * A RPC devolve a coluna `similaridade` (nome em português, só para não
 * colidir com `similarity` caso o front algum dia misture com resultados de
 * match_ads) — remapeada aqui para `similarity` para o AdCard (usado também
 * pela Galeria) funcionar sem precisar saber de onde os dados vieram.
 */
export async function buscarAdsSimilaresATermo(termo, limite = LIMITE_ADS_SIMILARES_PADRAO) {
  const { data, error } = await supabase.rpc('ads_similares_a_termo', {
    p_termo: termo,
    p_limite: limite,
  });
  if (error) throw new Error(error.message, { cause: error });
  return (data ?? []).map(({ similaridade, ...resto }) => ({ ...resto, similarity: similaridade }));
}

/**
 * Bane um termo da Nuvem: insere em `termos_ignorados` (migration 012 — a view
 * `termos_globais` já exclui quem está lá, então some de todas as visões na
 * próxima consulta). Policy de insert pro dono existe na mesma migration
 * ("dono pode inserir termos_ignorados"). Termo já banido (PK) não é erro.
 */
export async function ignorarTermo(termo) {
  const { error } = await supabase.from('termos_ignorados').insert({ termo });
  if (error && error.code !== '23505') throw new Error(error.message);
}

/**
 * A RPC (função) `ads_similares_a_termo` não existe no schema cache do
 * PostgREST — o caso mais comum é este banco ainda não ter rodado a
 * migration 011 (que cria a função) e/ou a 012. PostgREST devolve isto como
 * um 404 com `code: 'PGRST202'`; a mensagem já vem descritiva o bastante
 * ("Could not find the function ...") pra quem lê os logs, mas é jargão de
 * banco pra quem só está usando o painel — por isso o chamador (PainelTermo)
 * usa este helper pra trocar por um aviso acionável, preservando a causa
 * original em `error.cause` para quem for depurar via console.
 */
export function ehErroFuncaoAusente(error) {
  return Boolean(
    error &&
      (error.cause?.code === 'PGRST202' || /could not find the function/i.test(error.message || ''))
  );
}

/** Link do YouTube pro instante exato do trecho (nova aba). */
export function linkYoutubeComTempo(youtubeId, inicioSegundos) {
  const base = `https://www.youtube.com/watch?v=${youtubeId}`;
  if (inicioSegundos == null) return base;
  return `${base}&t=${Math.max(0, Math.round(inicioSegundos))}s`;
}

/** Fatia `lista` em pedaços de até `tamanho` itens. */
function emLotes(lista, tamanho) {
  const lotes = [];
  for (let i = 0; i < lista.length; i += tamanho) lotes.push(lista.slice(i, i + tamanho));
  return lotes;
}

/**
 * Co-ocorrências: para cada par de termos (dentro de `termos`), quantos
 * vídeos distintos os dois têm em comum, mais um peso NORMALIZADO (`jaccard`)
 * pra filtrar por afinidade em vez de frequência bruta. Busca `video_termos`
 * batelado (`termo=in.(...)`), com o mesmo `videos!inner(publicado_em)` das
 * outras buscas por período (sem isto os NÓS respeitam o filtro de período e
 * as ARESTAS não — inconsistência que já foi reportada em revisão), e agrega
 * client-side (não dá para fazer um GROUP BY de "pares de linhas do mesmo
 * grupo" via PostgREST sem RPC) — mesmo padrão de `buscarTermosPorPeriodo`
 * acima.
 *
 * `peso` (contagem bruta de vídeos em comum) mede FREQUÊNCIA, não afinidade:
 * dois termos genéricos que aparecem em quase todo vídeo do acervo têm `peso`
 * alto só por serem comuns, não por andarem juntos mais que o esperado — daí
 * o `jaccard` (interseção / união dos conjuntos de vídeos de cada termo, 0–1)
 * como critério de corte: penaliza esse caso (união grande, jaccard baixo) e
 * favorece pares raros que aparecem quase sempre juntos (união pequena,
 * jaccard alto) — é a normalização mais simples que resolve o problema sem
 * exigir um corpus de referência (ao contrário de PMI/NPMI, que pede uma
 * frequência esperada sob independência: mais correto em tese, mas overkill
 * pro volume de dados daqui). Devolve TODOS os pares com peso >= 1; quem
 * chama decide o corte de exibição (o Mapa de assuntos agrega por grupo e
 * corta lá — ver lib/mapa.js; não refiltra aqui).
 */
export async function buscarCoOcorrencias(termos, { periodoDe, periodoAte } = {}) {
  const termosUnicos = [...new Set(termos)];
  if (termosUnicos.length < 2) return [];

  const linhasPorLote = await Promise.all(
    emLotes(termosUnicos, TAMANHO_LOTE_TERMOS).map(async (lote) => {
      let q = supabase
        .from('video_termos')
        .select('video_id,termo,videos!inner(publicado_em)')
        .in('termo', lote)
        .limit(LIMITE_LINHAS_COOCORRENCIA_POR_LOTE);
      if (periodoDe) q = q.gte('videos.publicado_em', periodoDe);
      if (periodoAte) q = q.lte('videos.publicado_em', periodoAte);
      const { data, error } = await q;
      if (error) throw new Error(error.message);
      return data;
    })
  );

  // Agrupa por vídeo (quais termos do conjunto pedido aparecem nele) E por
  // termo (em quantos vídeos distintos cada um aparece, dentro do período) —
  // o segundo é o denominador do Jaccard abaixo (|A|, |B|).
  const termosPorVideo = new Map();
  const videosPorTermo = new Map();
  for (const linhas of linhasPorLote) {
    for (const { video_id, termo } of linhas) {
      let conjunto = termosPorVideo.get(video_id);
      if (!conjunto) { conjunto = new Set(); termosPorVideo.set(video_id, conjunto); }
      conjunto.add(termo);

      let videosDoTermo = videosPorTermo.get(termo);
      if (!videosDoTermo) { videosDoTermo = new Set(); videosPorTermo.set(termo, videosDoTermo); }
      videosDoTermo.add(video_id);
    }
  }

  // Para cada vídeo, soma 1 em cada par de termos que aparecem juntos nele.
  // Map aninhado (origem -> destino -> peso), sem chave-string concatenada
  // — evita qualquer risco de colisão entre pares diferentes.
  const pesos = new Map();
  function somarPar(a, b) {
    let porDestino = pesos.get(a);
    if (!porDestino) { porDestino = new Map(); pesos.set(a, porDestino); }
    porDestino.set(b, (porDestino.get(b) || 0) + 1);
  }
  for (const conjunto of termosPorVideo.values()) {
    const arr = [...conjunto];
    for (let i = 0; i < arr.length; i++) {
      for (let j = i + 1; j < arr.length; j++) {
        const [a, b] = arr[i] < arr[j] ? [arr[i], arr[j]] : [arr[j], arr[i]];
        somarPar(a, b);
      }
    }
  }

  const arestas = [];
  for (const [origem, porDestino] of pesos) {
    const totalOrigem = videosPorTermo.get(origem)?.size || 0;
    for (const [destino, peso] of porDestino) {
      const totalDestino = videosPorTermo.get(destino)?.size || 0;
      const uniao = totalOrigem + totalDestino - peso;
      const jaccard = uniao > 0 ? peso / uniao : 0;
      arestas.push({ origem, destino, peso, jaccard });
    }
  }
  return arestas;
}

/**
 * Mapa termo -> { clusterId, nome } para os termos dados (quem não estiver
 * no mapa devolvido não pertence a nenhum cluster ainda). Usado pelo Mapa de
 * assuntos para formar os grupos (quem não tem cluster cai no agrupamento
 * por co-ocorrência, ver lib/mapa.js).
 */
export async function buscarClustersDosTermos(termos) {
  const termosUnicos = [...new Set(termos)];
  if (termosUnicos.length === 0) return new Map();

  const lotes = await Promise.all(
    emLotes(termosUnicos, TAMANHO_LOTE_TERMOS).map(async (lote) => {
      const { data, error } = await supabase
        .from('cluster_termos')
        .select('termo,cluster_id,clusters(nome)')
        .in('termo', lote);
      if (error) throw new Error(error.message);
      return data;
    })
  );

  const mapa = new Map();
  for (const linhas of lotes) {
    for (const linha of linhas) {
      mapa.set(linha.termo, { clusterId: linha.cluster_id, nome: linha.clusters?.nome || null });
    }
  }
  return mapa;
}

// ---- Tendências (Fase 3c) ----------------------------------------------
// Vê termos em alta/queda ao longo do tempo de publicação. A classificação
// em si (bucket temporal, normalização, comparação de metades) é lógica pura
// e mora em `lib/tendencias.js` — aqui só a busca dos dados brutos de que ela
// precisa, no mesmo espírito de `buscarCoOcorrencias`/`buscarTermosPorPeriodo`.

/**
 * Linhas de `video_termos` para os termos dados, com `publicado_em` do vídeo
 * embutido (`videos!inner(...)`) — para agregar por bucket temporal do lado
 * do cliente (não dá pra fazer GROUP BY por mês/trimestre via PostgREST sem
 * RPC). Mesmo padrão de lote de `buscarCoOcorrencias` (até TAMANHO_LOTE_TERMOS
 * termos por `IN (...)`, batelado pra manter a URL curta).
 */
export async function buscarSerieTemporalTermos({ termos, periodoDe, periodoAte }) {
  const termosUnicos = [...new Set(termos)];
  if (termosUnicos.length === 0) return [];

  const lotes = await Promise.all(
    emLotes(termosUnicos, TAMANHO_LOTE_TERMOS).map(async (lote) => {
      let q = supabase
        .from('video_termos')
        .select('termo,n,ocorrencias,video_id,videos!inner(publicado_em)')
        .in('termo', lote)
        .limit(LIMITE_LINHAS_TENDENCIA_POR_LOTE);
      if (periodoDe) q = q.gte('videos.publicado_em', periodoDe);
      if (periodoAte) q = q.lte('videos.publicado_em', periodoAte);
      const { data, error } = await q;
      if (error) throw new Error(error.message);
      return data;
    })
  );
  return lotes.flat();
}

/**
 * Todos os vídeos publicados no período filtrado (id + data), independente
 * de citarem algum dos termos do topo — usado só para normalizar a série por
 * bucket (ocorrências / vídeos publicados naquele bucket, ver
 * `lib/tendencias.js`): sem isto, "publiquei menos vídeos naquele mês" seria
 * lido como "falei menos do assunto naquele mês", o que é outra coisa.
 */
export async function buscarVideosPublicadosNoPeriodo({ periodoDe, periodoAte, limite = LIMITE_VIDEOS_PERIODO }) {
  let q = supabase.from('videos').select('id,publicado_em').order('publicado_em', { ascending: true }).limit(limite);
  if (periodoDe) q = q.gte('publicado_em', periodoDe);
  if (periodoAte) q = q.lte('publicado_em', periodoAte);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return data;
}
