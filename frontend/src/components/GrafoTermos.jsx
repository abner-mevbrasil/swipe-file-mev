import { useCallback, useEffect, useRef, useState } from 'react';
import { forceCenter, forceCollide, forceLink, forceManyBody, forceSimulation } from 'd3-force';
import {
  buscarTermos, buscarCoOcorrencias, buscarClustersDosTermos, buscarVideosDoTermo,
  linkYoutubeComTempo, nsParaModo, LIMITE_NUVEM_PADRAO,
} from '../lib/nuvem';

/**
 * Grafo 2D de conexões entre termos (Fase 3b): alternativa à nuvem de spans,
 * navegável (pan/zoom/arrastar) e clicável. Física com d3-force, desenho em
 * <canvas> (não SVG — ~120 nós + arestas é pesado demais pro DOM reconciliar
 * a cada tick). Sem lib de grafo pronta: a simulação já vem do d3-force, o
 * resto (transform de pan/zoom, hit-test, drag) é o de sempre pra um canvas
 * interativo em React — não há gambiarra aqui, só não tinha razão de puxar
 * uma lib maior (react-force-graph etc.) pra isto.
 *
 * Reaproveita a mesma camada de dados da nuvem (`lib/nuvem.js`): os termos
 * vêm de `buscarTermos` (mesmo universo Palavras/Frases/Grupos que a nuvem
 * usa, via `nsParaModo`), só que aqui também busca as ARESTAS (vídeos em
 * comum entre pares de termos, `buscarCoOcorrencias`) e o CLUSTER de cada
 * termo (`buscarClustersDosTermos`, só pra colorir o nó — no modo "Grupos"
 * o grafo não lista cards de cluster, a cor do nó já expressa o grupo).
 *
 * `selecionado`/`onSelecionar` são controlados pelo pai (Nuvem.jsx) — o
 * mesmo estado que abre o PainelTermo ali, então fechar o painel também
 * limpa o destaque no grafo e vice-versa, sem duplicar estado. `mostrarVideos`
 * também vem do pai pelo mesmo motivo: o toggle mora dentro do PainelTermo
 * (não nos controles daqui — ver comentário em PainelTermo.jsx).
 */

// Paleta categórica fixa (skill dataviz: ordem fixa, nunca ciclada) pra
// colorir nós por cluster semântico. Passou no validador (adjacent-pairs,
// light, superfície #ffffff — ver notas do PR); mais clusters do que slots
// caem no cinza neutro junto dos termos sem cluster, nunca gera um hue novo.
const CORES_CLUSTER = [
  '#2a78d6', '#eb6834', '#1baf7a', '#eda100',
  '#e87ba4', '#008300', '#4a3aa7', '#e34948',
];
const COR_SEM_CLUSTER = '#9aa1b0';
const COR_NO_VIDEO = '#c7cad3';
const COR_ARESTA = '#c7cbd3';
const COR_ARESTA_DESTAQUE = 'rgba(31, 94, 255, 0.55)';
const COR_ARESTA_VIDEO = '#b7bcc7';
const COR_ANEL = 'rgba(11, 11, 11, 0.18)';
const COR_ANEL_DESTAQUE = '#1f5eff';

const RAIO_MIN = 4;
const RAIO_MAX_DESKTOP = 24;
const RAIO_MAX_MOBILE = 18;
const RAIO_VIDEO = 5;

// Corte RELATIVO (não um nº fixo de vídeos em comum — ver comentário em
// `filtrarArestasPorTopK` e `buscarCoOcorrencias`/lib/nuvem.js): cada termo
// entra no grafo só com as suas TOP_K conexões mais afins (Jaccard). Um corte
// fixo de contagem bruta densifica demais Palavras (termos comuns aparecem
// juntos em dezenas de vídeos só por serem comuns) e apaga quase tudo em
// Frases (n-gramas raros raramente co-ocorrem 2+ vezes) — o top-K por nó
// resolve os dois: sempre pega as melhores conexões de cada termo, não uma
// contagem absoluta. TOP_K_PADRAO = 2 foi calibrado contra um acervo
// sintético em escala realista (276 vídeos, 120 termos em distribuição
// zipf, ver scratchpad do PR): a UNIÃO de "top-2 de cada nó" já fecha um
// grau médio de ~2,85 arestas/nó no cenário mais denso (Palavras) — dentro
// do alvo de ~2–4 pedido na revisão —, porque um nó também herda ser o
// top-K de vizinhos que o escolheram, então o grau final fica sempre um
// pouco acima do K nominal.
const TOP_K_PADRAO = 2;
const TOP_K_MAX = 6;

const LIMITE_VIDEOS_EXPANDIDOS = 15; // teto de nós de vídeo ao expandir um termo (não vira bola)

const K_MIN = 0.2;
const K_MAX = 4.5;

function clamp(v, min, max) { return Math.min(max, Math.max(min, v)); }

function escalaRaio(valor, min, max, raioMax) {
  const r = Math.sqrt(Math.max(valor, 0));
  const rMin = Math.sqrt(min);
  const rMax = Math.sqrt(max);
  if (rMax <= rMin) return (RAIO_MIN + raioMax) / 2;
  const t = (r - rMin) / (rMax - rMin);
  return RAIO_MIN + t * (raioMax - RAIO_MIN);
}

function truncar(texto, max) {
  if (!texto) return '';
  return texto.length > max ? `${texto.slice(0, max - 1)}…` : texto;
}

function distancia(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
function pontoMedio(a, b) { return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; }

/**
 * Monta os nós de termo a partir da lista já filtrada, com raio (∝ raiz de
 * total_ocorrencias, mesmo espírito da escala tipográfica da nuvem de spans)
 * e cor por cluster. `ordemClusters` sai ordenado pelos clusters mais
 * prevalentes NESTE recorte — só os primeiros CORES_CLUSTER.length ganham
 * cor própria (regra da paleta categórica: nunca gerar um hue novo).
 */
function construirNos(termosLista, clusterPorTermo, raioMax) {
  const valores = termosLista.map((t) => t.total_ocorrencias);
  const min = Math.min(...valores);
  const max = Math.max(...valores);

  const contagemPorCluster = new Map();
  for (const t of termosLista) {
    const clusterId = clusterPorTermo.get(t.termo)?.clusterId;
    if (clusterId != null) contagemPorCluster.set(clusterId, (contagemPorCluster.get(clusterId) || 0) + 1);
  }
  const ordemClusters = [...contagemPorCluster.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => id);

  const nos = termosLista.map((t, i) => {
    const info = clusterPorTermo.get(t.termo);
    const clusterId = info?.clusterId ?? null;
    const idxCor = clusterId == null ? -1 : ordemClusters.indexOf(clusterId);
    // já vem ordenado por total_ocorrencias desc (mesma API da nuvem de spans)
    const percentil = i / termosLista.length;
    return {
      id: t.termo,
      tipo: 'termo',
      termo: t.termo,
      n: t.n,
      totalOcorrencias: t.total_ocorrencias,
      qtdVideos: t.qtd_videos,
      clusterId,
      raio: escalaRaio(t.total_ocorrencias, min, max, raioMax),
      rotuloSempre: percentil < 0.15,
      cor: idxCor >= 0 && idxCor < CORES_CLUSTER.length ? CORES_CLUSTER[idxCor] : COR_SEM_CLUSTER,
    };
  });
  return { nos, ordemClusters };
}

/**
 * Corte relativo: mantém, para cada termo, só as suas `topK` conexões de
 * maior afinidade (Jaccard — ver comentário de `buscarCoOcorrencias` em
 * lib/nuvem.js), e devolve a UNIÃO dessas escolhas como o conjunto final de
 * arestas (uma aresta sobrevive se estiver no top-K de QUALQUER um dos dois
 * termos que ela liga — "OR", não "AND" — senão um termo poderia ficar
 * totalmente isolado quando ele é a conexão favorita de alguém mas o inverso
 * não é verdade). Arestas com Jaccard 0 (não deveria ocorrer — a query já só
 * devolve pares com >= 1 vídeo em comum — mas é defensivo) são descartadas
 * antes de rankear.
 */
function filtrarArestasPorTopK(arestasBrutas, idsTermo, topK) {
  const validas = arestasBrutas.filter(
    (e) => e.jaccard > 0 && idsTermo.has(e.origem) && idsTermo.has(e.destino)
  );
  const porNo = new Map();
  for (const e of validas) {
    if (!porNo.has(e.origem)) porNo.set(e.origem, []);
    if (!porNo.has(e.destino)) porNo.set(e.destino, []);
    porNo.get(e.origem).push(e);
    porNo.get(e.destino).push(e);
  }
  // Guarda os próprios objetos de aresta no Set (não uma chave-string tipo
  // `${origem} ${destino}`) — no modo Frases os termos TÊM espaço ("prova
  // social"), então uma concatenação por espaço pode colidir entre pares
  // diferentes (origem="prova social"+destino="hoje" e origem="prova"+
  // destino="social hoje" gerariam a mesma chave). `e` já é a mesma
  // referência nas duas listas de `porNo` (empurrada por origem E por
  // destino acima), então `Set`/`has` por identidade funciona sem esse
  // risco — mesmo cuidado que o comentário de `buscarCoOcorrencias` em
  // lib/nuvem.js já registra pro Map de pesos.
  const selecionadas = new Set();
  for (const vizinhos of porNo.values()) {
    for (const e of [...vizinhos].sort((a, b) => b.jaccard - a.jaccard).slice(0, topK)) selecionadas.add(e);
  }
  return validas.filter((e) => selecionadas.has(e));
}

/**
 * Monta nós + arestas prontos pra simulação: aplica o corte relativo
 * (top-K por nó, ver `filtrarArestasPorTopK`), acrescenta os nós de vídeo (se
 * o toggle estiver ligado e o termo selecionado ainda existir neste recorte)
 * e restaura posição/velocidade de quem já existia (continuidade visual
 * entre re-simulações, em vez de todo mundo pular pro centro de novo a cada
 * filtro/corte).
 *
 * MODO FOCO (clicar num termo): quando `selecionado` existe e ainda está no
 * recorte atual, o subgrafo simulado/desenhado se reduz a ELE + seus vizinhos
 * diretos (dentro do corte top-K já ativo) e só às arestas DELE — os demais
 * nós/arestas somem de verdade (não é só esmaecer no desenho, ver `desenhar`
 * em GrafoTermos) — pedido do dono do produto: "fica difícil isolar a
 * palavra e ver as ligações dela" com o grafo inteiro sempre visível por
 * trás. Clicar num vizinho troca `selecionado` (mesmo caminho de sempre) e
 * este mesmo filtro recalcula o foco em cadeia, pro novo termo.
 */
function construirGrafo({
  termosLista, clusterPorTermo, arestasBrutas, topK, raioMax,
  mostrarVideos, selecionado, videosExpandidos, posicoesAnteriores,
}) {
  const { nos: nosTermo, ordemClusters } = construirNos(termosLista, clusterPorTermo, raioMax);
  const idsTermo = new Set(nosTermo.map((n) => n.id));

  const arestasCortadas = filtrarArestasPorTopK(arestasBrutas, idsTermo, topK);
  let links = arestasCortadas.map(({ origem, destino, peso, jaccard }) => (
    { source: origem, target: destino, peso, jaccard, tipo: 'termo' }
  ));

  let nos = nosTermo;
  const emFoco = Boolean(selecionado && idsTermo.has(selecionado.termo));
  if (emFoco) {
    const focoId = selecionado.termo;
    const linksDoFoco = links.filter((l) => l.source === focoId || l.target === focoId);
    const idsVisiveis = new Set([focoId, ...linksDoFoco.flatMap((l) => [l.source, l.target])]);
    nos = nosTermo.filter((n) => idsVisiveis.has(n.id));
    links = linksDoFoco;
  }

  if (mostrarVideos && selecionado && idsTermo.has(selecionado.termo) && videosExpandidos.length > 0) {
    const nosVideo = videosExpandidos.map((v) => ({ id: `video:${v.id}`, tipo: 'video', video: v, raio: RAIO_VIDEO }));
    nos = [...nos, ...nosVideo];
    for (const v of videosExpandidos) {
      links.push({ source: selecionado.termo, target: `video:${v.id}`, tipo: 'video' });
    }
  }

  for (const no of nos) {
    const prev = posicoesAnteriores.get(no.id);
    if (prev) { no.x = prev.x; no.y = prev.y; no.vx = prev.vx || 0; no.vy = prev.vy || 0; }
  }

  const qtdVizinhosFoco = emFoco ? nos.filter((n) => n.tipo === 'termo').length - 1 : 0;
  return { nos, links, ordemClusters, emFoco, qtdVizinhosFoco };
}

export default function GrafoTermos({
  modo, tamanhoFrase, busca, freqMin, periodoDe, periodoAte, ordenarPor, mobile, selecionado, onSelecionar,
  // Controlado pelo pai (Nuvem.jsx) — o toggle em si mora dentro do
  // PainelTermo, não aqui (ver comentário em PainelTermo.jsx: o overlay do
  // painel bloqueia clique em qualquer controle atrás dele).
  mostrarVideos,
}) {
  const [carregando, setCarregando] = useState(true);
  const [erro, setErro] = useState(null);
  const [termosLista, setTermosLista] = useState([]);
  const [clusterPorTermo, setClusterPorTermo] = useState(new Map());
  const [arestasBrutas, setArestasBrutas] = useState([]);
  const [topK, setTopK] = useState(TOP_K_PADRAO);
  const [videosExpandidos, setVideosExpandidos] = useState([]);
  const [legenda, setLegenda] = useState([]);
  // Quantos vizinhos diretos o nó focado tem neste corte — só pra mostrar na
  // barra de foco acima do canvas (ver JSX no fim do componente).
  const [qtdVizinhosFoco, setQtdVizinhosFoco] = useState(0);

  const wrapRef = useRef(null);
  const canvasRef = useRef(null);
  const simRef = useRef(null);
  const nosAtuaisRef = useRef([]);
  const linksAtuaisRef = useRef([]);
  const posicoesRef = useRef(new Map()); // continuidade de layout entre re-simulações
  const termosFitadosRef = useRef(null); // qual termosLista já ganhou fit-to-view (evita refazer à toa)
  const focoFitadoRef = useRef(undefined); // qual termo (ou null) já ganhou fit-to-view do modo foco
  const transformRef = useRef({ x: 0, y: 0, k: 1 });
  const tamanhoRef = useRef({ w: 0, h: 0 });
  const dprRef = useRef(1);
  const hoverIdRef = useRef(null);
  const selecionadoRef = useRef(null);
  const arrastoRef = useRef(null);
  const panRef = useRef(null);
  const pinchRef = useRef(null);
  const ponteirosRef = useRef(new Map());
  const tweenRef = useRef(null);
  // true durante e logo após um gesto de pinça (2+ dedos) — soltar o
  // primeiro dedo de uma pinça vira um "pan de 1 dedo" residual (ver
  // aoPointerUp: `ponteirosRef.current.size === 1` arma um novo `panRef`
  // pro dedo que sobrou); se esse dedo também soltar sem se mover, sem este
  // guard o clique-no-fundo-sai-do-foco dispararia por engano ao FIM de um
  // simples pinch-zoom, não só num clique de verdade no fundo do canvas.
  const houvePinchRef = useRef(false);

  useEffect(() => { selecionadoRef.current = selecionado; }, [selecionado]);

  // ---- Desenho (imperativo — só lê refs, identidade estável) ----------
  const desenhar = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const dpr = dprRef.current;
    const { w, h } = tamanhoRef.current;
    if (w === 0 || h === 0) return;

    ctx.save();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.scale(dpr, dpr);
    const { x: panX, y: panY, k } = transformRef.current;
    ctx.translate(w / 2 + panX, h / 2 + panY);
    ctx.scale(k, k);

    const nos = nosAtuaisRef.current;
    const links = linksAtuaisRef.current;
    const hoverId = hoverIdRef.current;
    const idsPresentes = new Set(nos.map((n) => n.id));
    // Só conta como "em foco" se o nó selecionado ainda existir neste
    // recorte — senão (filtro mudou e o termo saiu da lista) `construirGrafo`
    // já devolveu o grafo INTEIRO sem filtrar (ver `emFoco` lá), então não há
    // nada pra destacar aqui também.
    const focoId = selecionadoRef.current && idsPresentes.has(selecionadoRef.current.termo)
      ? selecionadoRef.current.termo
      : null;
    // Nada mais é esmaecido: em modo foco, `nos`/`links` já vêm PRÉ-FILTRADOS
    // por `construirGrafo` a só o nó focado + vizinhos diretos — o que está
    // em `nos` aqui é sempre "relevante", não precisa de uma segunda camada
    // de opacidade reduzida por cima (era assim antes, quando o filtro só
    // existia no desenho — ver histórico do arquivo).

    // arestas — espessura sempre proporcional à afinidade (jaccard); em foco,
    // toda aresta desenhada já é uma aresta DO nó focado (é o que sobrou do
    // filtro), por isso a cor de destaque se aplica a todas elas.
    for (const l of links) {
      const s = typeof l.source === 'object' ? l.source : nos.find((n) => n.id === l.source);
      const t = typeof l.target === 'object' ? l.target : nos.find((n) => n.id === l.target);
      if (!s || !t || s.x == null || t.x == null) continue;
      ctx.beginPath();
      ctx.moveTo(s.x, s.y);
      ctx.lineTo(t.x, t.y);
      if (l.tipo === 'video') {
        ctx.setLineDash([3 / k, 3 / k]);
        ctx.strokeStyle = COR_ARESTA_VIDEO;
        ctx.lineWidth = 1 / k;
        ctx.globalAlpha = 0.75;
      } else {
        const largura = 1 + l.jaccard * 4; // afinidade -> espessura
        ctx.setLineDash([]);
        ctx.strokeStyle = focoId != null ? COR_ARESTA_DESTAQUE : COR_ARESTA;
        ctx.lineWidth = (focoId != null ? Math.min(6, largura + 1.5) : Math.min(3, largura)) / k;
        ctx.globalAlpha = focoId != null ? 0.85 : 0.55;
      }
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;

    // nós
    for (const n of nos) {
      if (n.x == null) continue;
      const éFocal = n.id === focoId;
      const destacado = éFocal || n.id === hoverId;

      // Halo atrás do nó focal — "estado visual claro de qual nó está
      // focado" além do anel de destaque (que também marca hover, sozinho
      // não bastava pra diferenciar os dois casos à primeira vista).
      if (éFocal) {
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.raio + 7 / k, 0, Math.PI * 2);
        ctx.fillStyle = COR_ANEL_DESTAQUE;
        ctx.globalAlpha = 0.16;
        ctx.fill();
        ctx.globalAlpha = 1;
      }

      ctx.beginPath();
      ctx.arc(n.x, n.y, n.raio, 0, Math.PI * 2);
      ctx.fillStyle = n.tipo === 'video' ? COR_NO_VIDEO : n.cor;
      ctx.fill();
      ctx.lineWidth = (destacado ? 2.5 : 1) / k;
      ctx.strokeStyle = destacado ? COR_ANEL_DESTAQUE : COR_ANEL;
      ctx.stroke();

      // Em foco, todo mundo em cena é relevante (nó focal + vizinhos diretos)
      // — "rótulos de todos os vizinhos visíveis" (pedido do dono do
      // produto), não só do topo do ranking ou de quem está sob o mouse.
      const mostrarRotulo = n.tipo === 'video' || n.rotuloSempre || destacado || k > 1.6 || focoId != null;
      if (mostrarRotulo) {
        const texto = n.tipo === 'video' ? truncar(n.video.titulo || n.video.youtube_id, 24) : n.termo;
        const tamanhoFonte = (n.tipo === 'video' ? 10 : 11) / k;
        ctx.font = `${n.tipo === 'video' ? 400 : 600} ${tamanhoFonte}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
        const largura = ctx.measureText(texto).width;
        const px = n.x + n.raio + 4 / k;
        const py = n.y + 3.5 / k;
        ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
        ctx.fillRect(px - 2 / k, py - 10.5 / k, largura + 4 / k, 13 / k);
        ctx.fillStyle = n.tipo === 'video' ? '#52586b' : (destacado ? '#1f5eff' : '#1d2129');
        ctx.fillText(texto, px, py);
      }
    }
    ctx.globalAlpha = 1;
    ctx.restore();
  }, []);

  // ---- Enquadrar (fit-to-view), animado --------------------------------
  const animarTransform = useCallback((alvo) => {
    if (tweenRef.current) cancelAnimationFrame(tweenRef.current);
    const inicio = { ...transformRef.current };
    const t0 = performance.now();
    const duracao = 450;
    function passo(agora) {
      const t = Math.min(1, (agora - t0) / duracao);
      const e = 1 - (1 - t) ** 3; // ease-out cúbico
      transformRef.current = {
        k: inicio.k + (alvo.k - inicio.k) * e,
        x: inicio.x + (alvo.x - inicio.x) * e,
        y: inicio.y + (alvo.y - inicio.y) * e,
      };
      desenhar();
      if (t < 1) tweenRef.current = requestAnimationFrame(passo);
    }
    tweenRef.current = requestAnimationFrame(passo);
  }, [desenhar]);

  const ajustarView = useCallback((instantaneo) => {
    const todos = nosAtuaisRef.current.filter((n) => n.tipo === 'termo' && n.x != null);
    const { w, h } = tamanhoRef.current;
    if (todos.length === 0 || w === 0 || h === 0) return;

    // Descarta quem estiver bem mais longe do centro do que a maioria antes
    // de enquadrar: um termo sem nenhuma conexão acima do corte fica só com
    // a repulsão (nada de link puxando de volta) e a força de centro é fraca
    // de propósito (não pode competir com o layout do resto) — sem este
    // corte, um punhado de nós assim isolados obrigaria o zoom a encolher o
    // miolo conectado do grafo (que é o que importa) só pra caber quem
    // fugiu. Eles continuam no grafo, ainda alcançáveis com scroll/pinça —
    // só não ditam o enquadramento inicial. Mediana (não média) de x/y e um
    // limiar de 3x a distância mediana ao centro: robusto ao número de
    // outliers, ao contrário de um corte fixo por percentual.
    const xs = todos.map((n) => n.x).sort((a, b) => a - b);
    const ys = todos.map((n) => n.y).sort((a, b) => a - b);
    const medX = xs[Math.floor(xs.length / 2)];
    const medY = ys[Math.floor(ys.length / 2)];
    const porDistancia = todos
      .map((n) => ({ n, d: Math.hypot(n.x - medX, n.y - medY) }))
      .sort((a, b) => a.d - b.d);
    const medianaDist = porDistancia[Math.floor(porDistancia.length / 2)].d;
    const limiar = Math.max(medianaDist * 3, 60);
    const nos = porDistancia.filter((e) => e.d <= limiar).map((e) => e.n);

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const n of nos) {
      minX = Math.min(minX, n.x - n.raio); maxX = Math.max(maxX, n.x + n.raio);
      minY = Math.min(minY, n.y - n.raio); maxY = Math.max(maxY, n.y + n.raio);
    }
    const largura = Math.max(maxX - minX, 40);
    const altura = Math.max(maxY - minY, 40);
    const margem = 56;
    const kAlvo = clamp(Math.min((w - margem) / largura, (h - margem) / altura), K_MIN, K_MAX);
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const alvo = { k: kAlvo, x: -cx * kAlvo, y: -cy * kAlvo };
    if (instantaneo) { transformRef.current = alvo; desenhar(); }
    else animarTransform(alvo);
  }, [animarTransform, desenhar]);

  // ---- Carrega termos + arestas + clusters (respeita os filtros da aba) ----
  useEffect(() => {
    let cancelado = false;
    async function carregar() {
      setCarregando(true);
      setErro(null);
      try {
        const ns = nsParaModo(modo, tamanhoFrase);
        const lista = await buscarTermos({
          ns, busca, freqMin: freqMin || undefined, periodoDe, periodoAte, limite: LIMITE_NUVEM_PADRAO, ordenarPor,
        });
        if (cancelado) return;
        const termosTexto = lista.map((t) => t.termo);
        // periodoDe/periodoAte também nas ARESTAS (não só nos nós) — antes as
        // conexões do grafo ignoravam o filtro de período (achado de revisão).
        const [pares, clusters] = await Promise.all([
          buscarCoOcorrencias(termosTexto, { periodoDe, periodoAte }),
          buscarClustersDosTermos(termosTexto),
        ]);
        if (cancelado) return;
        setTermosLista(lista);
        setArestasBrutas(pares);
        setClusterPorTermo(clusters);
      } catch (e) {
        if (!cancelado) {
          setErro(`Erro ao carregar o grafo: ${e.message}`);
          setTermosLista([]);
          setArestasBrutas([]);
          setClusterPorTermo(new Map());
        }
      } finally {
        if (!cancelado) setCarregando(false);
      }
    }
    carregar();
    return () => { cancelado = true; };
  }, [modo, tamanhoFrase, busca, freqMin, periodoDe, periodoAte, ordenarPor]);

  // ---- Vídeos do termo selecionado (toggle "mostrar vídeos") ----------
  useEffect(() => {
    if (!mostrarVideos || !selecionado) { setVideosExpandidos([]); return undefined; }
    let cancelado = false;
    buscarVideosDoTermo({
      termo: selecionado.termo, n: selecionado.n, periodoDe, periodoAte, limite: LIMITE_VIDEOS_EXPANDIDOS,
    })
      .then((lista) => { if (!cancelado) setVideosExpandidos(lista); })
      .catch(() => { if (!cancelado) setVideosExpandidos([]); });
    return () => { cancelado = true; };
  }, [mostrarVideos, selecionado, periodoDe, periodoAte]);

  // ---- (Re)monta a simulação física quando dados/corte/tela mudam -----
  useEffect(() => {
    const raioMax = mobile ? RAIO_MAX_MOBILE : RAIO_MAX_DESKTOP;
    const { nos, links, ordemClusters, emFoco, qtdVizinhosFoco } = construirGrafo({
      termosLista, clusterPorTermo, arestasBrutas, topK, raioMax,
      mostrarVideos, selecionado, videosExpandidos, posicoesAnteriores: posicoesRef.current,
    });
    setQtdVizinhosFoco(qtdVizinhosFoco);
    // Chave do foco atual (o termo focado, ou null fora do modo foco) — usada
    // pra saber quando precisa refazer o fit-to-view (entrar em foco, trocar
    // de foco em cadeia pro vizinho clicado, ou sair do foco de volta pro
    // grafo inteiro), sem refazer à toa a cada corte/toggle de vídeos.
    const focoChave = emFoco ? selecionado.termo : null;

    const nomePorCluster = new Map();
    for (const info of clusterPorTermo.values()) {
      if (info.clusterId != null && !nomePorCluster.has(info.clusterId)) nomePorCluster.set(info.clusterId, info.nome);
    }
    setLegenda(
      ordemClusters.slice(0, CORES_CLUSTER.length).map((id, i) => ({
        clusterId: id,
        nome: nomePorCluster.get(id) || `Grupo #${id}`,
        cor: CORES_CLUSTER[i],
      }))
    );

    if (simRef.current) simRef.current.stop();
    nosAtuaisRef.current = nos;
    linksAtuaisRef.current = links;

    if (nos.length === 0) { desenhar(); return undefined; }

    const sim = forceSimulation(nos)
      .force('charge', forceManyBody().strength((d) => (d.tipo === 'video' ? -60 : -420)))
      .force('link', forceLink(links).id((d) => d.id)
        // Distância/força agora em função do JACCARD (0–1), não da contagem
        // bruta de vídeos em comum — o peso normalizado é o que decide quais
        // arestas sobrevivem ao corte (top-K), então também é ele que deve
        // reger o quão "apertado" o layout puxa cada par.
        .distance((d) => (d.tipo === 'video' ? 70 : Math.max(35, 110 - d.jaccard * 75)))
        .strength((d) => (d.tipo === 'video' ? 0.55 : Math.min(0.4, 0.05 + d.jaccard * 0.35))))
      .force('collide', forceCollide().radius((d) => d.raio + 6).strength(1).iterations(2))
      .force('center', forceCenter(0, 0).strength(0.06))
      .alpha(1)
      .alphaDecay(0.028)
      .on('tick', () => {
        for (const n of nos) posicoesRef.current.set(n.id, { x: n.x, y: n.y, vx: n.vx, vy: n.vy });
        desenhar();
        // Enquadra a vista assim que a física esfriar o bastante (não num
        // timer fixo — um timer cedo demais captura um layout que ainda vai
        // se espalhar bastante depois, e o resultado fica pequeno/desalinhado
        // no meio de um canvas grande). Refaz o fit quando a LISTA de termos
        // mudou de fato (busca/filtro) OU quando o FOCO mudou (entrou, saiu,
        // ou trocou de nó em cadeia) — não a cada corte/toggle de vídeos
        // sozinho, que só reaquece a física sem mexer na câmera do usuário.
        if ((termosFitadosRef.current !== termosLista || focoFitadoRef.current !== focoChave) && sim.alpha() < 0.06) {
          termosFitadosRef.current = termosLista;
          focoFitadoRef.current = focoChave;
          ajustarView(false);
        }
      });

    simRef.current = sim;
    // simulação esfria e para sozinha (alpha < alphaMin) — d3-force usa um
    // d3-timer interno que se desliga nesse ponto, sem CPU gasta em repouso.
    //
    // Sem fit instantâneo aqui: as posições herdadas de `posicoesAnteriores`
    // (continuidade) são as do layout do GRAFO CHEIO — enquadrar o subgrafo
    // do foco com elas ainda cruas (antes de a física relaxar pro tamanho
    // novo) pode cortar nó fora por engano (bounding box calculado num
    // espaço de coordenadas que não é mais o do subgrafo pequeno). O refit
    // do tick acima, batendo só quando `sim.alpha()` já esfriou, usa
    // posições de fato relaxadas pro subgrafo — a transição fica visível
    // (nós se soltando do resto e a câmera alcançando ~1–2s depois), mas
    // sempre correta.

    return () => { sim.stop(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [termosLista, clusterPorTermo, arestasBrutas, topK, mobile, mostrarVideos, videosExpandidos, selecionado, desenhar, ajustarView]);

  // ---- Canvas: dimensiona pro container (ResizeObserver) ---------------
  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return undefined;
    function ajustarTamanho() {
      const rect = wrap.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const altura = mobile ? 380 : 560;
      dprRef.current = dpr;
      tamanhoRef.current = { w: rect.width, h: altura };
      canvas.width = Math.max(1, Math.round(rect.width * dpr));
      canvas.height = Math.max(1, Math.round(altura * dpr));
      canvas.style.width = `${rect.width}px`;
      canvas.style.height = `${altura}px`;
      desenhar();
    }
    ajustarTamanho();
    const ro = new ResizeObserver(ajustarTamanho);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [mobile, desenhar]);

  // ---- Interação: pan/zoom (roda/pinça), arrastar nó, clicar, dblclick ----
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;

    function paraCoordsGrafo(clientX, clientY) {
      const rect = canvas.getBoundingClientRect();
      const { w, h } = tamanhoRef.current;
      const { x: panX, y: panY, k } = transformRef.current;
      return { x: (clientX - rect.left - w / 2 - panX) / k, y: (clientY - rect.top - h / 2 - panY) / k };
    }

    function noEm(gx, gy) {
      const nos = nosAtuaisRef.current;
      for (let i = nos.length - 1; i >= 0; i--) {
        const n = nos[i];
        if (n.x == null) continue;
        const alvo = Math.max(n.raio, 9); // hit target mínimo maior que o raio visual pros nós pequenos
        if ((gx - n.x) ** 2 + (gy - n.y) ** 2 <= alvo ** 2) return n;
      }
      return null;
    }

    function aoPointerDown(e) {
      canvas.setPointerCapture(e.pointerId);
      const rect = canvas.getBoundingClientRect();
      ponteirosRef.current.set(e.pointerId, { x: e.clientX - rect.left, y: e.clientY - rect.top });

      if (ponteirosRef.current.size >= 2) {
        arrastoRef.current = null;
        panRef.current = null;
        houvePinchRef.current = true;
        const pts = [...ponteirosRef.current.values()];
        pinchRef.current = {
          dist0: Math.max(1, distancia(pts[0], pts[1])),
          k0: transformRef.current.k,
          meio0: pontoMedio(pts[0], pts[1]),
          pan0: { ...transformRef.current },
        };
        return;
      }

      const { x: gx, y: gy } = paraCoordsGrafo(e.clientX, e.clientY);
      const alvo = noEm(gx, gy);
      if (alvo) {
        arrastoRef.current = { id: alvo.id, moveu: false, inicioClientX: e.clientX, inicioClientY: e.clientY };
        alvo.fx = alvo.x; alvo.fy = alvo.y;
        simRef.current?.alphaTarget(0.25).restart();
      } else {
        arrastoRef.current = null;
        panRef.current = { clientX: e.clientX, clientY: e.clientY, transformInicio: { ...transformRef.current } };
      }
    }

    function aoPointerMove(e) {
      const rect = canvas.getBoundingClientRect();
      if (ponteirosRef.current.has(e.pointerId)) {
        ponteirosRef.current.set(e.pointerId, { x: e.clientX - rect.left, y: e.clientY - rect.top });
      }

      if (arrastoRef.current) {
        const dxTela = e.clientX - arrastoRef.current.inicioClientX;
        const dyTela = e.clientY - arrastoRef.current.inicioClientY;
        if (Math.abs(dxTela) > 3 || Math.abs(dyTela) > 3) arrastoRef.current.moveu = true;
        const no = nosAtuaisRef.current.find((n) => n.id === arrastoRef.current.id);
        if (no) {
          const { x: gx, y: gy } = paraCoordsGrafo(e.clientX, e.clientY);
          no.fx = gx; no.fy = gy;
        }
        desenhar();
        return;
      }

      if (ponteirosRef.current.size >= 2 && pinchRef.current) {
        const pts = [...ponteirosRef.current.values()];
        const distAtual = Math.max(1, distancia(pts[0], pts[1]));
        const kNovo = clamp(pinchRef.current.k0 * (distAtual / pinchRef.current.dist0), K_MIN, K_MAX);
        const meioAtual = pontoMedio(pts[0], pts[1]);
        const { w, h } = tamanhoRef.current;
        const { k0, meio0, pan0 } = pinchRef.current;
        const gx0 = (meio0.x - w / 2 - pan0.x) / k0;
        const gy0 = (meio0.y - h / 2 - pan0.y) / k0;
        transformRef.current = { k: kNovo, x: meioAtual.x - w / 2 - gx0 * kNovo, y: meioAtual.y - h / 2 - gy0 * kNovo };
        desenhar();
        return;
      }

      if (panRef.current) {
        const { clientX, clientY, transformInicio } = panRef.current;
        transformRef.current = {
          ...transformInicio,
          x: transformInicio.x + (e.clientX - clientX),
          y: transformInicio.y + (e.clientY - clientY),
        };
        desenhar();
        return;
      }

      const { x: gx, y: gy } = paraCoordsGrafo(e.clientX, e.clientY);
      const alvo = noEm(gx, gy);
      const novoHover = alvo?.id ?? null;
      if (novoHover !== hoverIdRef.current) {
        hoverIdRef.current = novoHover;
        canvas.style.cursor = alvo ? 'pointer' : 'grab';
        desenhar();
      }
    }

    function aoPointerUp(e) {
      ponteirosRef.current.delete(e.pointerId);
      try { canvas.releasePointerCapture(e.pointerId); } catch { /* ponteiro já solto */ }

      if (arrastoRef.current) {
        const { id, moveu } = arrastoRef.current;
        const no = nosAtuaisRef.current.find((n) => n.id === id);
        if (no) { no.fx = null; no.fy = null; }
        simRef.current?.alphaTarget(0);
        if (!moveu && no) {
          if (no.tipo === 'video') {
            window.open(linkYoutubeComTempo(no.video.youtube_id, null), '_blank', 'noopener,noreferrer');
          } else {
            onSelecionar({ termo: no.termo, n: no.n });
          }
        }
        arrastoRef.current = null;
      } else if (panRef.current && selecionadoRef.current && !houvePinchRef.current) {
        // "Clique no fundo" sai do modo foco — só quando NÃO houve arrasto
        // (mesmo limiar de 3px do drag de nó acima; um pan de verdade não
        // deve fechar o foco no meio do gesto) e NÃO veio de uma pinça (ver
        // `houvePinchRef`: soltar o 1º dedo de um pinch-zoom arma um `panRef`
        // residual pro dedo que sobrou, e se ele soltar sem se mover — comum
        // ao terminar um pinch — isto dispararia por engano). `panRef.
        // current.clientX/Y` é a âncora do gesto (não muda durante o move,
        // ver aoPointerMove), então dá pra comparar direto com a posição de
        // soltura.
        const { clientX, clientY } = panRef.current;
        const moveu = Math.abs(e.clientX - clientX) > 3 || Math.abs(e.clientY - clientY) > 3;
        if (!moveu) onSelecionar(null);
      }
      panRef.current = null;
      pinchRef.current = null;

      if (ponteirosRef.current.size === 1) {
        const [restante] = [...ponteirosRef.current.values()];
        const rect = canvas.getBoundingClientRect();
        panRef.current = {
          clientX: restante.x + rect.left,
          clientY: restante.y + rect.top,
          transformInicio: { ...transformRef.current },
        };
      } else if (ponteirosRef.current.size === 0) {
        houvePinchRef.current = false; // gesto todo encerrado — próximo clique já vale de novo
      }
    }

    function aoRoda(e) {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const { w, h } = tamanhoRef.current;
      const { x: panX, y: panY, k } = transformRef.current;
      const gx = (sx - w / 2 - panX) / k;
      const gy = (sy - h / 2 - panY) / k;
      const kNovo = clamp(k * Math.exp(-e.deltaY * 0.0015), K_MIN, K_MAX);
      transformRef.current = { k: kNovo, x: sx - w / 2 - gx * kNovo, y: sy - h / 2 - gy * kNovo };
      desenhar();
    }

    function aoDoisCliques() {
      onSelecionar(null);
    }

    canvas.addEventListener('pointerdown', aoPointerDown);
    canvas.addEventListener('pointermove', aoPointerMove);
    canvas.addEventListener('pointerup', aoPointerUp);
    canvas.addEventListener('pointercancel', aoPointerUp);
    canvas.addEventListener('wheel', aoRoda, { passive: false });
    canvas.addEventListener('dblclick', aoDoisCliques);
    return () => {
      canvas.removeEventListener('pointerdown', aoPointerDown);
      canvas.removeEventListener('pointermove', aoPointerMove);
      canvas.removeEventListener('pointerup', aoPointerUp);
      canvas.removeEventListener('pointercancel', aoPointerUp);
      canvas.removeEventListener('wheel', aoRoda);
      canvas.removeEventListener('dblclick', aoDoisCliques);
    };
    // onSelecionar (setState do pai) e desenhar (useCallback estável) —
    // handlers só leem estado mutável via refs, não precisam re-anexar.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => () => {
    if (tweenRef.current) cancelAnimationFrame(tweenRef.current);
    if (simRef.current) simRef.current.stop();
  }, []);

  const temFiltroAtivo = Boolean(busca || freqMin || periodoDe || periodoAte);

  return (
    <div className="grafo">
      <div className="grafo-controles">
        <label className="filtro grafo-corte">
          <span>
            Conexões por termo (top {topK} mais afins de cada um — corte relativo,
            não contagem bruta)
          </span>
          <input
            type="range"
            min="1"
            max={TOP_K_MAX}
            step="1"
            value={topK}
            onChange={(e) => setTopK(Number(e.target.value))}
          />
        </label>
      </div>

      {/* Modo foco: some por completo fora do foco (sem reservar espaço) —
          substitui o antigo botão "Limpar seleção" (achado do dono do
          produto: a saída do foco precisa ser óbvia, não um botão genérico
          perdido nos controles de filtro). Sair também funciona por Esc
          (PainelTermo escuta) e por clique no fundo do canvas (ver
          aoPointerUp acima). */}
      {selecionado && (
        <div className="grafo-foco-barra">
          <span className="grafo-foco-info">
            Em foco: <strong>“{selecionado.termo}”</strong> · {qtdVizinhosFoco}{' '}
            {qtdVizinhosFoco !== 1 ? 'conexões diretas' : 'conexão direta'}
          </span>
          <button type="button" className="btn-mini" onClick={() => onSelecionar(null)}>
            ← voltar ao grafo completo
          </button>
        </div>
      )}

      <div className="grafo-canvas-area" ref={wrapRef}>
        <canvas ref={canvasRef} className="grafo-canvas" />
        {erro && <p className="erro grafo-overlay-msg">{erro}</p>}
        {!erro && carregando && <p className="estado-vazio grafo-overlay-msg">Carregando…</p>}
        {!erro && !carregando && termosLista.length === 0 && (
          <p className="estado-vazio grafo-overlay-msg">
            {temFiltroAtivo ? 'Nada encontrado com esses filtros.' : 'Nenhum termo nesta visão ainda.'}
          </p>
        )}
      </div>

      {!carregando && termosLista.length > 0 && (
        <p className="contagem">
          {termosLista.length} termo{termosLista.length !== 1 ? 's' : ''} · arraste pra reorganizar, role/belisque
          pra zoom, clique num nó pra focar nele e ver os vídeos
        </p>
      )}

      {legenda.length > 0 && (
        <div className="grafo-legenda" aria-label="Grupos semânticos (cor dos nós)">
          {legenda.map((item) => (
            <span key={item.clusterId} className="grafo-legenda-item">
              <span className="grafo-legenda-cor" style={{ background: item.cor }} />
              {item.nome}
            </span>
          ))}
          <span className="grafo-legenda-item">
            <span className="grafo-legenda-cor" style={{ background: COR_SEM_CLUSTER }} />
            Sem grupo
          </span>
        </div>
      )}
    </div>
  );
}
