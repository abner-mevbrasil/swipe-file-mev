/**
 * Lógica pura de agregação/tendência da visão "Tendências" (Fase 3c): agrupa
 * ocorrências de termos por período de publicação dos vídeos em buckets
 * (mês ou trimestre), normaliza pelo nº de vídeos publicados em cada bucket
 * (senão "publiquei menos vídeos" seria lido como "falei menos do assunto")
 * e classifica cada termo em alta/estável/queda comparando a metade recente
 * do intervalo com a anterior. Zero I/O aqui — os dados vêm prontos de
 * `lib/nuvem.js` (`buscarSerieTemporalTermos`/`buscarVideosPublicadosNoPeriodo`).
 */

// Abaixo disto (±15%) o termo é "estável" — não entra em nenhuma das duas
// colunas (Em alta / Em queda). Limiar deliberadamente folgado: a métrica já
// normaliza por vídeos publicados, mas ainda é uma comparação de duas somas
// (não uma regressão), então uma faixa "morta" evita que ruído de poucas
// ocorrências vire uma "tendência" falsa.
export const LIMIAR_VARIACAO = 0.15;

// Span do intervalo (em meses) acima do qual a granularidade automática
// passa de mês para trimestre — mantém a sparkline em ~6 a 15 pontos em vez
// de esticar pra dezenas de meses ilegíveis.
const MESES_PARA_TRIMESTRE = 15;

/** 'YYYY-MM-DD' (ou timestamp) -> Date em UTC — evita o vídeo "pular" de
 * bucket por causa do fuso horário local do navegador. */
function paraDataUTC(iso) {
  return new Date(`${String(iso).slice(0, 10)}T00:00:00Z`);
}

/** Chave do bucket temporal de uma data, na granularidade dada. */
export function chaveBucket(iso, granularidade) {
  const d = paraDataUTC(iso);
  const ano = d.getUTCFullYear();
  if (granularidade === 'trimestre') {
    const tri = Math.floor(d.getUTCMonth() / 3) + 1;
    return `${ano}-Q${tri}`;
  }
  const mes = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${ano}-${mes}`;
}

const NOMES_MES = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

/** Rótulo curto de um bucket, pra exibir (ex.: "mar/25", "T2/25"). */
export function rotuloBucket(chave, granularidade) {
  if (granularidade === 'trimestre') {
    const [ano, tri] = chave.split('-Q');
    return `T${tri}/${ano.slice(2)}`;
  }
  const [ano, mes] = chave.split('-');
  return `${NOMES_MES[Number(mes) - 1]}/${ano.slice(2)}`;
}

/** Todos os buckets contíguos entre duas datas (inclusive), preenchendo os vazios. */
export function gerarBuckets(dataMin, dataMax, granularidade) {
  const buckets = [];
  const cursor = paraDataUTC(dataMin);
  const fim = paraDataUTC(dataMax);
  if (granularidade === 'trimestre') {
    cursor.setUTCMonth(Math.floor(cursor.getUTCMonth() / 3) * 3, 1);
    while (cursor <= fim) {
      buckets.push(chaveBucket(cursor.toISOString(), granularidade));
      cursor.setUTCMonth(cursor.getUTCMonth() + 3);
    }
  } else {
    cursor.setUTCDate(1);
    while (cursor <= fim) {
      buckets.push(chaveBucket(cursor.toISOString(), granularidade));
      cursor.setUTCMonth(cursor.getUTCMonth() + 1);
    }
  }
  // Salvaguarda: garante que o bucket de dataMax sempre esteja presente
  // mesmo se o passo do loop acima tiver parado um passo antes dele.
  const ultimo = chaveBucket(dataMax, granularidade);
  if (buckets[buckets.length - 1] !== ultimo) buckets.push(ultimo);
  return buckets;
}

/** Nº de meses (aproximado) entre duas datas — só pra decidir a granularidade automática. */
function spanEmMeses(dataMin, dataMax) {
  const a = paraDataUTC(dataMin);
  const b = paraDataUTC(dataMax);
  return (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth());
}

/** 'mes' por padrão; 'trimestre' quando o intervalo é longo (ver MESES_PARA_TRIMESTRE). */
export function granularidadeAutomatica(dataMin, dataMax) {
  if (!dataMin || !dataMax) return 'mes';
  return spanEmMeses(dataMin, dataMax) > MESES_PARA_TRIMESTRE ? 'trimestre' : 'mes';
}

function somaFaixa(arr, ini, fim) {
  let s = 0;
  for (let i = ini; i < fim; i++) s += arr[i];
  return s;
}

/**
 * Agrega linhas de `video_termos` (com `publicado_em` do vídeo embutido) e a
 * contagem de vídeos publicados por bucket numa série por termo, e classifica
 * cada um comparando a metade recente do intervalo com a anterior —
 * ocorrências normalizadas por vídeos publicados na faixa (a "intensidade",
 * não o volume bruto, pra não confundir "postei menos" com "falei menos").
 *
 * `linhasTermos`: [{ termo, n, ocorrencias, video_id, videos: { publicado_em } }]
 * `videosPeriodo`: [{ id, publicado_em }] — TODOS os vídeos do período (não só
 * os que citam algum termo do topo), pra normalizar corretamente.
 *
 * Devolve `{ termos, buckets, podeCalcular }`. `podeCalcular` é falso quando
 * o intervalo tem menos de 2 buckets (não dá pra comparar duas metades) —
 * nesse caso todo termo sai com `tier: 'estavel'` e `variacao: 0`.
 */
export function calcularTendencias({ linhasTermos, videosPeriodo, granularidade }) {
  const datas = videosPeriodo.map((v) => v.publicado_em).filter(Boolean).sort();
  if (datas.length === 0) return { termos: [], buckets: [], podeCalcular: false };

  const buckets = gerarBuckets(datas[0], datas[datas.length - 1], granularidade);
  const indiceBucket = new Map(buckets.map((b, i) => [b, i]));

  const videosPorBucket = new Array(buckets.length).fill(0);
  for (const v of videosPeriodo) {
    if (!v.publicado_em) continue;
    const idx = indiceBucket.get(chaveBucket(v.publicado_em, granularidade));
    if (idx != null) videosPorBucket[idx] += 1;
  }

  // termo -> { n, ocorrenciasPorBucket: number[], videoIds: Set }
  const porTermo = new Map();
  for (const linha of linhasTermos) {
    const publicadoEm = linha.videos?.publicado_em;
    if (!publicadoEm) continue;
    const idx = indiceBucket.get(chaveBucket(publicadoEm, granularidade));
    if (idx == null) continue;
    const chave = `${linha.n}::${linha.termo}`;
    let ag = porTermo.get(chave);
    if (!ag) {
      ag = { termo: linha.termo, n: linha.n, ocorrenciasPorBucket: new Array(buckets.length).fill(0), videoIds: new Set() };
      porTermo.set(chave, ag);
    }
    ag.ocorrenciasPorBucket[idx] += linha.ocorrencias;
    ag.videoIds.add(linha.video_id);
  }

  const split = Math.floor(buckets.length / 2);
  const podeCalcular = buckets.length >= 2;
  const totalVideosAnterior = podeCalcular ? somaFaixa(videosPorBucket, 0, split) : 0;
  const totalVideosRecente = podeCalcular ? somaFaixa(videosPorBucket, split, buckets.length) : 0;

  const termos = [...porTermo.values()].map((ag) => {
    const serie = buckets.map((b, i) => ({ bucket: b, ocorrencias: ag.ocorrenciasPorBucket[i] }));
    const totalOcorrencias = ag.ocorrenciasPorBucket.reduce((a, b) => a + b, 0);

    let tier = 'estavel';
    let variacao = 0;
    let novo = false;

    if (podeCalcular) {
      const ocA = somaFaixa(ag.ocorrenciasPorBucket, 0, split);
      const ocR = somaFaixa(ag.ocorrenciasPorBucket, split, buckets.length);
      const taxaA = totalVideosAnterior > 0 ? ocA / totalVideosAnterior : 0;
      const taxaR = totalVideosRecente > 0 ? ocR / totalVideosRecente : 0;

      if (taxaA === 0 && taxaR > 0) {
        tier = 'alta';
        variacao = Infinity;
        novo = true;
      } else if (taxaA > 0) {
        variacao = (taxaR - taxaA) / taxaA;
        if (variacao >= LIMIAR_VARIACAO) tier = 'alta';
        else if (variacao <= -LIMIAR_VARIACAO) tier = 'queda';
      }
      // taxaA === 0 && taxaR === 0: termo sem ocorrência normalizável em
      // nenhuma metade (caiu fora das duas faixas por algum motivo de borda)
      // — fica 'estavel' por padrão, não deveria ocorrer na prática já que
      // todo termo aqui veio do topo do período.
    }

    return { termo: ag.termo, n: ag.n, serie, tier, variacao, novo, qtdVideos: ag.videoIds.size, totalOcorrencias };
  });

  return { termos, buckets, podeCalcular };
}

/** Ordena "Em alta": termos novos (sem histórico na metade anterior) primeiro
 * — entre si, pelo volume recente —, depois os demais por variação decrescente. */
export function compararAlta(a, b) {
  if (a.novo !== b.novo) return a.novo ? -1 : 1;
  if (a.novo) return b.totalOcorrencias - a.totalOcorrencias;
  return b.variacao - a.variacao;
}

/** Ordena "Em queda": maior declínio (variação mais negativa) primeiro. */
export function compararQueda(a, b) {
  return a.variacao - b.variacao;
}
