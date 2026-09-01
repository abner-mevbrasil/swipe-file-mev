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
const LIMITE_LINHAS_AGREGACAO_PERIODO = 8000; // teto de linhas de video_termos ao agregar por período (client-side)
const LIMITE_VIDEOS_POR_TERMO = 200;
const LIMITE_TRECHOS_POR_VIDEO = 300;
const LIMITE_CLUSTERS_PADRAO = 60;
const LIMITE_TERMOS_POR_CLUSTER = 80;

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
export async function buscarTermos({ ns, busca, freqMin, periodoDe, periodoAte, limite = LIMITE_NUVEM_PADRAO }) {
  const temPeriodo = Boolean(periodoDe || periodoAte);
  return temPeriodo
    ? buscarTermosPorPeriodo({ ns, busca, freqMin, periodoDe, periodoAte, limite })
    : buscarTermosGlobais({ ns, busca, freqMin, limite });
}

async function buscarTermosGlobais({ ns, busca, freqMin, limite }) {
  let q = supabase.from('termos_globais').select('termo,n,total_ocorrencias,qtd_videos');
  if (ns?.length) q = q.in('n', ns);
  if (busca) q = q.ilike('termo', `%${escaparIlike(busca)}%`);
  if (freqMin) q = q.gte('total_ocorrencias', freqMin);
  q = q.order('total_ocorrencias', { ascending: false }).limit(limite);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return data;
}

async function buscarTermosPorPeriodo({ ns, busca, freqMin, periodoDe, periodoAte, limite }) {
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
  lista.sort((a, b) => b.total_ocorrencias - a.total_ocorrencias);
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

/** Link do YouTube pro instante exato do trecho (nova aba). */
export function linkYoutubeComTempo(youtubeId, inicioSegundos) {
  const base = `https://www.youtube.com/watch?v=${youtubeId}`;
  if (inicioSegundos == null) return base;
  return `${base}&t=${Math.max(0, Math.round(inicioSegundos))}s`;
}
