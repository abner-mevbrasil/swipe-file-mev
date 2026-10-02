import { forceCenter, forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY } from 'd3-force';

/**
 * Lógica pura do Mapa de assuntos (visualização padrão da aba Nuvem): poda de
 * frases-cola, agrupamento com fallback por co-ocorrência, arestas agregadas
 * entre grupos e layout. Nenhuma consulta aqui — os dados vêm de
 * `lib/nuvem.js` (buscarTermos, buscarCoOcorrencias, buscarClustersDosTermos,
 * buscarVideosPublicadosNoPeriodo); este módulo só transforma.
 *
 * Substituiu o grafo de força de termos: com frases raras (2–5 vídeos) e cola
 * de fala no topo do ranking, aquele desenho produzia dezenas de componentes
 * soltos, arestas longas cruzando tudo e nós sem rótulo (achado do dono do
 * produto em produção). Aqui a unidade é o GRUPO (assunto), não a palavra.
 */

// ---- Poda de frases-cola --------------------------------------------------
// Um termo presente em mais do que esta fração dos vídeos do recorte é fala do
// apresentador ("faz sentido", "pode fazer", "terça feira"), não assunto: o
// filtro de stopwords barra a palavra isolada ("de", "que"), mas deixa passar
// a frase inteira. Em produção essas frases ocupavam o centro do quadro e
// empurravam os assuntos pra borda. 25% foi calibrado no mock em escala real
// (276 vídeos): separa "faz sentido"/"pode fazer" (30–55%) de "estilo de
// vida"/"atividade física" (20–29%). É um número só, ajustável — e a lista do
// que foi podado fica visível na UI, com botão pra banir de vez em
// `termos_ignorados` (migration 012).
export const FRACAO_MAX_TERMO_RELEVANTE = 0.25;
// Quantos termos relevantes entram no mapa depois da poda (mesmo teto do
// grafo antigo, ~120–150 — acima disso o quadro não ganha leitura).
export const LIMITE_TERMOS_MAPA = 150;

// ---- Agrupamento --------------------------------------------------------
const JACCARD_MIN_COMUNIDADE = 0.06; // aresta mínima pra contar na comunidade
const TAMANHO_MIN_GRUPO_AUTO = 3; // comunidade menor que isto não vira grupo (termo vai pra lista "sem grupo")
const TAMANHO_MAX_GRUPO_AUTO = 22; // comunidade maior é re-dividida com limiar mais alto
const JACCARD_MAX_REDIVISAO = 0.3;
const PASSO_LIMIAR = 0.05;
const RODADAS_PROPAGACAO = 30;
const LIGACOES_POR_GRUPO = 2; // arestas agregadas mantidas por grupo (união), mesmo espírito do top-K antigo, só que entre ~15 grupos

// Paleta categórica fixa (mesma do grafo antigo, já validada — ordem fixa,
// nunca ciclada). Grupos além dos slots ficam no neutro: no mapa a
// identidade do grupo é o RÓTULO grande, a cor só reforça.
export const CORES_GRUPO = ['#2a78d6', '#eb6834', '#1baf7a', '#eda100', '#e87ba4', '#008300', '#4a3aa7', '#e34948'];
export const COR_GRUPO_NEUTRA = '#9aa1b0';

// ---- Layout --------------------------------------------------------------
const ROTULOS_POR_GRUPO = 3; // termos escritos dentro da região (os maiores), em linhas empilhadas
const RAIO_MIOLO = 30; // espaço reservado no centro pras linhas de texto
const PASSO_ESPIRAL = 12;
const ALTURA_LINHA = 13;
const RAIO_MIN_GRUPO = 46;
const TICKS_LAYOUT = 400; // simulação síncrona, resolvida de uma vez — sem animação, sem física em andamento
const MARGEM_ROTULO_X = 40;
const MARGEM_ROTULO_CIMA = 34;
const MARGEM_ROTULO_BAIXO = 18;

/**
 * Separa a lista (já ordenada por qtd_videos desc) em relevantes e genéricos
 * pela fração de vídeos, e corta os relevantes no teto do mapa.
 */
export function separarGenericos(todos, totalVideos, limite = LIMITE_TERMOS_MAPA) {
  const n = Math.max(1, totalVideos);
  const genericos = [];
  const relevantes = [];
  for (const t of todos) {
    const fracao = t.qtd_videos / n;
    (fracao > FRACAO_MAX_TERMO_RELEVANTE ? genericos : relevantes).push({ ...t, fracao });
  }
  return { termos: relevantes.slice(0, limite), genericos };
}

/** Label propagation ponderada por Jaccard (>= limiar) — devolve listas de termos. Determinística. */
function comunidades(lista, arestas, limiar) {
  const ids = new Set(lista.map((t) => t.termo));
  const viz = new Map();
  for (const e of arestas) {
    if (e.jaccard < limiar || !ids.has(e.origem) || !ids.has(e.destino)) continue;
    if (!viz.has(e.origem)) viz.set(e.origem, []);
    if (!viz.has(e.destino)) viz.set(e.destino, []);
    viz.get(e.origem).push([e.destino, e.jaccard]);
    viz.get(e.destino).push([e.origem, e.jaccard]);
  }
  const rotulo = new Map(lista.map((t, i) => [t.termo, i]));
  for (let rodada = 0; rodada < RODADAS_PROPAGACAO; rodada++) {
    let mudou = false;
    for (const t of lista) {
      const vs = viz.get(t.termo);
      if (!vs) continue;
      const soma = new Map();
      for (const [v, w] of vs) soma.set(rotulo.get(v), (soma.get(rotulo.get(v)) || 0) + w);
      let melhor = rotulo.get(t.termo);
      let melhorW = -1;
      // ordem crescente de rótulo desempata sempre do mesmo jeito
      for (const [r, w] of [...soma.entries()].sort((a, b) => a[0] - b[0])) {
        if (w > melhorW) { melhor = r; melhorW = w; }
      }
      if (melhor !== rotulo.get(t.termo)) { rotulo.set(t.termo, melhor); mudou = true; }
    }
    if (!mudou) break;
  }
  const porRotulo = new Map();
  for (const t of lista) {
    const r = rotulo.get(t.termo);
    if (!porRotulo.has(r)) porRotulo.set(r, []);
    porRotulo.get(r).push(t);
  }
  return [...porRotulo.values()];
}

/**
 * Grupos: cluster semântico quando o termo tem um (`origem: 'cluster'`);
 * quem não tem cai em comunidades por co-ocorrência (`origem: 'auto'`,
 * nome = os dois termos mais frequentes). Comunidade pequena demais não vira
 * grupo — o termo vai pra `semGrupo`, que a UI LISTA (nunca desenha solto).
 * Comunidade grande demais é re-dividida com limiar mais alto: sem isto a
 * cola residual faz tudo desabar num grupo só.
 */
export function agruparTermos(termos, clusterPorTermo, arestas) {
  const grupos = new Map();
  function grupo(chave, nome, origem) {
    let g = grupos.get(chave);
    if (!g) { g = { id: chave, nome, origem, termos: [] }; grupos.set(chave, g); }
    return g;
  }
  const semCluster = [];
  for (const t of termos) {
    const info = clusterPorTermo.get(t.termo);
    if (info?.clusterId != null) {
      grupo(`c${info.clusterId}`, info.nome || `Grupo #${info.clusterId} (sem nome)`, 'cluster').termos.push(t);
    } else {
      semCluster.push(t);
    }
  }

  const semGrupo = [];
  function dividir(membros, limiar) {
    for (const c of comunidades(membros, arestas, limiar)) {
      if (c.length > TAMANHO_MAX_GRUPO_AUTO && limiar < JACCARD_MAX_REDIVISAO) {
        // grande demais: tenta de novo com limiar mais alto (termina porque o
        // limiar sempre sobe; se não dividir mais, cai no aceite abaixo)
        dividir(c, limiar + PASSO_LIMIAR);
        continue;
      }
      if (c.length >= TAMANHO_MIN_GRUPO_AUTO) {
        c.sort((a, b) => b.qtd_videos - a.qtd_videos);
        grupo(`a:${c[0].termo}`, `${c[0].termo} · ${c[1].termo}`, 'auto').termos.push(...c);
      } else {
        semGrupo.push(...c);
      }
    }
  }
  dividir(semCluster, JACCARD_MIN_COMUNIDADE);

  const lista = [...grupos.values()];
  for (const g of lista) {
    g.termos.sort((a, b) => b.qtd_videos - a.qtd_videos);
    g.videosMax = g.termos[0]?.qtd_videos || 0;
    g.peso = g.termos.reduce((s, t) => s + t.qtd_videos, 0);
  }
  lista.sort((a, b) => b.peso - a.peso);
  lista.forEach((g, i) => { g.ordem = i; g.cor = i < CORES_GRUPO.length ? CORES_GRUPO[i] : COR_GRUPO_NEUTRA; });
  semGrupo.sort((a, b) => b.qtd_videos - a.qtd_videos);

  const grupoDoTermo = new Map();
  for (const g of lista) for (const t of g.termos) grupoDoTermo.set(t.termo, g);
  return { grupos: lista, semGrupo, grupoDoTermo };
}

/**
 * Arestas agregadas entre grupos: força = soma do Jaccard dos pares de termos
 * cruzados; guarda o par mais forte como exemplo legível ("ex.: 'anamnese' +
 * 'estresse' (6 vídeos)"). Mantém as LIGACOES_POR_GRUPO mais fortes de cada
 * grupo (união) — o resto existe nos dados, só não é desenhado.
 */
export function arestasEntreGrupos(grupos, grupoDoTermo, arestas) {
  const porPar = new Map();
  for (const e of arestas) {
    const ga = grupoDoTermo.get(e.origem);
    const gb = grupoDoTermo.get(e.destino);
    if (!ga || !gb || ga === gb) continue;
    const [a, b] = ga.ordem < gb.ordem ? [ga, gb] : [gb, ga];
    const chave = `${a.id}|${b.id}`;
    let f = porPar.get(chave);
    if (!f) { f = { a, b, forca: 0, pares: 0, exemplo: e }; porPar.set(chave, f); }
    f.forca += e.jaccard;
    f.pares += 1;
    if (e.peso > f.exemplo.peso) f.exemplo = e;
  }
  const todas = [...porPar.values()].sort((x, y) => y.forca - x.forca);
  const escolhidas = new Set();
  for (const g of grupos) {
    todas.filter((f) => f.a === g || f.b === g).slice(0, LIGACOES_POR_GRUPO).forEach((f) => escolhidas.add(f));
  }
  return todas.filter((f) => escolhidas.has(f));
}

/**
 * Posições dos grupos (círculos) e dos termos dentro deles, mais o viewBox que
 * enquadra tudo — quem desenha só precisa aplicar. d3-force rodado de uma vez
 * (`tick` síncrono, sem timer): nada se move depois, não há zoom nem pan, e o
 * viewBox garante que o quadro inteiro cabe — o grafo antigo cortava porque
 * enquadrava um layout em movimento e descartava outliers.
 */
export function layoutMapa(grupos, ligacoes) {
  const nos = grupos.map((g) => ({
    id: g.id,
    g,
    r: Math.max(RAIO_MIN_GRUPO, RAIO_MIOLO + PASSO_ESPIRAL * Math.sqrt(Math.max(0, g.termos.length - ROTULOS_POR_GRUPO)) + 14),
  }));
  const porId = new Map(nos.map((n) => [n.id, n]));
  if (nos.length === 0) return { nos, porId, viewBox: [0, 0, 10, 10] };

  const links = ligacoes.map((l) => ({ source: l.a.id, target: l.b.id, forca: l.forca }));
  const maxForca = Math.max(...links.map((l) => l.forca), 0.01);
  const raioDe = (ref) => porId.get(typeof ref === 'object' ? ref.id : ref).r;
  const sim = forceSimulation(nos)
    .force('charge', forceManyBody().strength(-120))
    .force('link', forceLink(links).id((d) => d.id)
      .distance((l) => raioDe(l.source) + raioDe(l.target) + 40)
      .strength((l) => 0.15 + 0.5 * (l.forca / maxForca)))
    .force('collide', forceCollide().radius((d) => d.r + 22).strength(1).iterations(3))
    .force('x', forceX(0).strength(0.05))
    .force('y', forceY(0).strength(0.16)) // achata pro formato da tela (mais largo que alto)
    .force('center', forceCenter(0, 0))
    .stop();
  for (let i = 0; i < TICKS_LAYOUT; i++) sim.tick();

  // termos dentro do grupo: os ROTULOS_POR_GRUPO maiores viram linhas de texto
  // empilhadas no miolo (sempre legíveis, nunca sobrepostas); o resto vira
  // ponto numa espiral de Fermat ao redor do miolo (tamanho = nº de vídeos).
  for (const n of nos) {
    const max = Math.max(...n.g.termos.map((t) => t.qtd_videos), 1);
    const min = Math.min(...n.g.termos.map((t) => t.qtd_videos), 1);
    const tamanho = (t) => 3.5 + 6.5 * Math.sqrt((t.qtd_videos - min) / Math.max(1, max - min));
    const linhas = n.g.termos.slice(0, ROTULOS_POR_GRUPO);
    n.linhas = linhas.map((t, k) => ({ t, x: n.x, y: n.y + (k - (linhas.length - 1) / 2) * ALTURA_LINHA }));
    n.pontos = n.g.termos.slice(ROTULOS_POR_GRUPO).map((t, k) => {
      const rad = RAIO_MIOLO + 6 + PASSO_ESPIRAL * Math.sqrt(k + 0.3) * 0.9;
      const ang = k * 2.39996 + n.g.ordem; // ângulo áureo + deslocamento por grupo (espirais não ficam idênticas)
      return { t, x: n.x + rad * Math.cos(ang), y: n.y + rad * Math.sin(ang), r: tamanho(t) };
    });
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const n of nos) {
    minX = Math.min(minX, n.x - n.r - MARGEM_ROTULO_X);
    maxX = Math.max(maxX, n.x + n.r + MARGEM_ROTULO_X);
    minY = Math.min(minY, n.y - n.r - MARGEM_ROTULO_CIMA);
    maxY = Math.max(maxY, n.y + n.r + MARGEM_ROTULO_BAIXO);
  }
  return { nos, porId, viewBox: [minX, minY, Math.max(maxX - minX, 10), Math.max(maxY - minY, 10)] };
}

/** Curva quadrática levemente arqueada entre dois centros (arestas não passam retas por cima de tudo). */
export function curvaEntre(a, b) {
  const mx = (a.x + b.x) / 2;
  const my = (a.y + b.y) / 2;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const d = Math.hypot(dx, dy) || 1;
  return `M${a.x},${a.y} Q${mx - (dy / d) * d * 0.12},${my + (dx / d) * d * 0.12} ${b.x},${b.y}`;
}
