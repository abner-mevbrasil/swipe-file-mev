import { useEffect, useState } from 'react';
import {
  buscarTermos, buscarClusters, buscarTermosDoCluster, existemTermosNoAcervo,
  nsParaModo, LIMITE_NUVEM_PADRAO, ORDENACAO_PADRAO,
} from '../lib/nuvem';
import PainelTermo from './PainelTermo';
import MapaAssuntos from './MapaAssuntos';
import TendenciasView from './TendenciasView';

const MODOS = [
  { valor: 'palavras', rotulo: 'Palavras' },
  { valor: 'frases', rotulo: 'Frases' },
  { valor: 'grupos', rotulo: 'Grupos' },
];

const VISUALIZACOES = [
  { valor: 'mapa', rotulo: 'Mapa' },
  { valor: 'nuvem', rotulo: 'Nuvem' },
  { valor: 'tendencias', rotulo: 'Tendências' },
];

const TAMANHOS_FRASE = [
  { valor: 'todas', rotulo: '2 a 5 palavras' },
  { valor: 2, rotulo: '2 palavras' },
  { valor: 3, rotulo: '3 palavras' },
  { valor: 4, rotulo: '4 palavras' },
  { valor: 5, rotulo: '5 palavras' },
];

// Toggle discreto de ordenação — vale para a nuvem e a seleção dos termos de
// Tendências (todos passam por `buscarTermos`, ver lib/nuvem.js).
// "nº de vídeos" é o padrão (ver ORDENACAO_PADRAO): pesa quantos vídeos
// DISTINTOS citam o termo, não quantas vezes ele aparece — sem isso um termo
// repetido dezenas de vezes num vídeo só sobe ao topo do ranking.
const ORDENACOES = [
  { valor: 'qtd_videos', rotulo: 'nº de vídeos' },
  { valor: 'total_ocorrencias', rotulo: 'ocorrências' },
];

// Escala tipográfica da nuvem: raiz quadrada da contagem (não linear — sem
// isso um termo 10x mais frequente ficaria 10x maior em pixels, ilegível) e
// achatada num intervalo de fonte fixo. Tiers de ênfase (cor) só reforçam a
// ordem que o tamanho já mostra — a cor não carrega informação nova, então
// não precisa de uma rampa própria (ver skill dataviz: "a cor faz UM job").
const FONTE_MIN = 13;
const FONTE_MAX_DESKTOP = 34;
const FONTE_MAX_MOBILE = 22; // teto menor: frases de 5 palavras não estouram a largura em 390px

function escalaFonte(valor, min, max, fonteMax) {
  const r = Math.sqrt(valor);
  const rMin = Math.sqrt(min);
  const rMax = Math.sqrt(max);
  if (rMax <= rMin) return (FONTE_MIN + fonteMax) / 2;
  const t = (r - rMin) / (rMax - rMin);
  return Math.round(FONTE_MIN + t * (fonteMax - FONTE_MIN));
}

/** true abaixo do breakpoint mobile do app (860px, mesmo do styles.css), reativo a resize. */
function useMobile() {
  const [mobile, setMobile] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(max-width: 860px)').matches
  );
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 860px)');
    const aoMudar = (e) => setMobile(e.matches);
    mq.addEventListener('change', aoMudar);
    return () => mq.removeEventListener('change', aoMudar);
  }, []);
  return mobile;
}

/**
 * Nuvem clicável: um <span> por termo, tamanho pela raiz de total_ocorrencias.
 * `mobile` vem de cima (computado uma vez em Nuvem()) — cada grupo expandido
 * na visão "Grupos" renderiza a própria nuvem, e um useMobile() por instância
 * multiplicaria listeners de matchMedia idênticos à toa.
 */
function NuvemDeSpans({ termos, onSelecionar, mobile }) {
  if (termos.length === 0) return null;
  const valores = termos.map((t) => t.total_ocorrencias);
  const min = Math.min(...valores);
  const max = Math.max(...valores);
  const fonteMax = mobile ? FONTE_MAX_MOBILE : FONTE_MAX_DESKTOP;
  return (
    <div className="nuvem-spans" role="list">
      {termos.map((t, i) => {
        // Tier de ênfase pela posição no ranking (já vem ordenado
        // total_ocorrencias desc do backend) — top ~15% ganha o acento,
        // próximos ~35% ficam em tinta plena, o resto em tinta suave.
        const percentil = i / termos.length;
        const tier = percentil < 0.15 ? 'alto' : percentil < 0.5 ? 'medio' : 'baixo';
        return (
          <button
            key={`${t.n}::${t.termo}`}
            type="button"
            role="listitem"
            className={`termo-cloud termo-cloud-${tier}`}
            style={{ fontSize: `${escalaFonte(t.total_ocorrencias, min, max, fonteMax)}px` }}
            title={`${t.total_ocorrencias} ocorrência${t.total_ocorrencias !== 1 ? 's' : ''} em ${t.qtd_videos} vídeo${t.qtd_videos !== 1 ? 's' : ''}`}
            onClick={() => onSelecionar(t)}
          >
            {t.termo}
          </button>
        );
      })}
    </div>
  );
}

function GrupoCard({ cluster, onSelecionarTermo, mobile }) {
  const [aberto, setAberto] = useState(false);
  const [termos, setTermos] = useState(null);
  const [carregando, setCarregando] = useState(false);
  const [erro, setErro] = useState(null);

  async function alternar() {
    const abrindo = !aberto;
    setAberto(abrindo);
    if (abrindo && termos === null) {
      setCarregando(true);
      setErro(null);
      try {
        setTermos(await buscarTermosDoCluster(cluster.id));
      } catch (e) {
        setErro(`Não foi possível carregar os termos: ${e.message}`);
      } finally {
        setCarregando(false);
      }
    }
  }

  return (
    <li className="grupo-card">
      <button type="button" className="grupo-cabecalho" onClick={alternar} aria-expanded={aberto}>
        <span className="grupo-nome">{cluster.nome || `Grupo #${cluster.id} (ainda sem nome)`}</span>
        <span className="badge">{cluster.qtd_termos} termo{cluster.qtd_termos !== 1 ? 's' : ''}</span>
        <span className="grupo-seta">{aberto ? '▲' : '▼'}</span>
      </button>
      {aberto && (
        <div className="grupo-termos">
          {erro && <p className="erro">{erro}</p>}
          {carregando ? (
            <p className="estado-vazio-mini">Carregando…</p>
          ) : (
            <NuvemDeSpans termos={termos || []} onSelecionar={onSelecionarTermo} mobile={mobile} />
          )}
        </div>
      )}
    </li>
  );
}

/**
 * Aba "Nuvem": termos extraídos das transcrições dos vídeos do YouTube
 * (Fase 2 — video_termos/termos_globais/clusters), em três visualizações
 * (Mapa de assuntos / Nuvem / Tendências, ver `visualizacao` abaixo), com
 * filtros de período, frequência mínima e busca textual. Nuvem e Tendências
 * ainda têm os modos Palavras / Frases / Grupos; o Mapa usa palavras e frases
 * juntas (o agrupamento é quem organiza). Clicar num termo abre o painel com
 * os vídeos e trechos onde ele aparece.
 */
export default function Nuvem() {
  const mobile = useMobile();
  // Mapa de assuntos é o padrão (decisão de produto: o assunto antes da
  // palavra) — a nuvem de spans e Tendências continuam como alternativas.
  const [visualizacao, setVisualizacao] = useState('mapa');
  const [modo, setModo] = useState('palavras');
  const [tamanhoFrase, setTamanhoFrase] = useState('todas');
  const [buscaDigitada, setBuscaDigitada] = useState('');
  const [busca, setBusca] = useState('');
  const [freqMinDigitada, setFreqMinDigitada] = useState('');
  const [freqMin, setFreqMin] = useState('');
  const [periodoDe, setPeriodoDe] = useState('');
  const [periodoAte, setPeriodoAte] = useState('');
  const [ordenarPor, setOrdenarPor] = useState(ORDENACAO_PADRAO);

  const [termos, setTermos] = useState([]);
  const [clusters, setClusters] = useState([]);
  const [carregando, setCarregando] = useState(true);
  const [erro, setErro] = useState(null);
  const [selecionado, setSelecionado] = useState(null); // { termo, n } | null
  // Mesmo padrão da Galeria: em telas estreitas os filtros ficam atrás de um
  // botão "Filtros" (a barra reaproveita a classe .barra-filtros, que já vem
  // escondida em mobile por padrão — sem este estado ela ficaria inacessível).
  const [filtrosAbertos, setFiltrosAbertos] = useState(false);

  // null = ainda checando; true/false = resultado da checagem "há algum
  // termo em todo o acervo" (independente de filtro), decide o estado vazio.
  const [temAlgumTermo, setTemAlgumTermo] = useState(null);

  useEffect(() => {
    existemTermosNoAcervo()
      .then(setTemAlgumTermo)
      .catch(() => setTemAlgumTermo(true)); // erro na checagem não deve esconder a UI
  }, []);

  // Debounce dos dois campos digitados (busca e frequência mínima) — evita
  // uma query por tecla; período e modo/tamanho de frase já são eventos
  // discretos (select/date), sem precisar de debounce.
  useEffect(() => {
    const t = setTimeout(() => setBusca(buscaDigitada.trim()), 300);
    return () => clearTimeout(t);
  }, [buscaDigitada]);

  useEffect(() => {
    const t = setTimeout(() => {
      const n = Number(freqMinDigitada);
      setFreqMin(freqMinDigitada && Number.isFinite(n) && n > 0 ? n : '');
    }, 300);
    return () => clearTimeout(t);
  }, [freqMinDigitada]);

  useEffect(() => {
    // Preguiçoso: só busca os dados da nuvem de spans quando ela está de
    // fato em tela — no modo padrão (Mapa), MapaAssuntos busca os próprios
    // dados, e duplicar a consulta aqui seria desperdício.
    if (visualizacao !== 'nuvem' || temAlgumTermo !== true) return undefined;
    let cancelado = false;

    async function carregar() {
      setCarregando(true);
      setErro(null);
      try {
        if (modo === 'grupos') {
          const lista = await buscarClusters({ busca, tamanhoMin: freqMin || undefined });
          if (!cancelado) setClusters(lista);
        } else {
          const lista = await buscarTermos({
            ns: nsParaModo(modo, tamanhoFrase), busca, freqMin: freqMin || undefined, periodoDe, periodoAte,
            limite: LIMITE_NUVEM_PADRAO, ordenarPor,
          });
          if (!cancelado) setTermos(lista);
        }
      } catch (e) {
        if (!cancelado) {
          setErro(`Erro ao carregar: ${e.message}`);
          setTermos([]);
          setClusters([]);
        }
      } finally {
        if (!cancelado) setCarregando(false);
      }
    }
    carregar();
    return () => { cancelado = true; };
  }, [visualizacao, modo, tamanhoFrase, busca, freqMin, periodoDe, periodoAte, ordenarPor, temAlgumTermo]);

  function limparFiltros() {
    setBuscaDigitada('');
    setBusca('');
    setFreqMinDigitada('');
    setFreqMin('');
    setPeriodoDe('');
    setPeriodoAte('');
  }

  const temFiltroAtivo = Boolean(busca || freqMin || periodoDe || periodoAte);
  const qtdFiltrosAtivos = [busca, freqMin, periodoDe, periodoAte].filter(Boolean).length;
  const listaAtual = modo === 'grupos' ? clusters : termos;
  // Os rótulos/campos de filtro "de grupo" só fazem sentido quando a nuvem
  // de spans está de fato renderizando cards de cluster.
  const modoClusterUI = modo === 'grupos' && visualizacao === 'nuvem';
  // O Mapa não tem modo (palavras + frases juntas, agrupadas por assunto) nem
  // ordenação (ranking fixo por nº de vídeos) — esses controles somem nele.
  const emMapa = visualizacao === 'mapa';

  if (temAlgumTermo === false) {
    return (
      <p className="estado-vazio">
        Ainda não há termos extraídos — a análise de padrões (Fase 2) roda a cada 30
        minutos conforme os vídeos vão sendo transcritos e processados. Volte mais
        tarde, ou confira o progresso em <code>videos.analisado_em</code> no Supabase.
      </p>
    );
  }

  return (
    <div className="nuvem">
      <div className="nuvem-cabecalho">
        <div className="modo-busca" role="group" aria-label="Visualização">
          {VISUALIZACOES.map((v) => (
            <button
              key={v.valor}
              type="button"
              className={visualizacao === v.valor ? 'ativo' : ''}
              aria-pressed={visualizacao === v.valor}
              onClick={() => setVisualizacao(v.valor)}
            >
              {v.rotulo}
            </button>
          ))}
        </div>

        {!emMapa && (
        <div className="modo-busca" role="group" aria-label="Modo de visualização">
          {MODOS.map((m) => (
            <button
              key={m.valor}
              type="button"
              className={modo === m.valor ? 'ativo' : ''}
              aria-pressed={modo === m.valor}
              onClick={() => setModo(m.valor)}
            >
              {m.rotulo}
            </button>
          ))}
        </div>
        )}
      </div>

      {/* Só aparece em telas estreitas (CSS, mesma regra da Galeria): abre/fecha
          a barra de filtros escondida atrás do botão. */}
      <button
        type="button"
        className="btn-filtros"
        aria-expanded={filtrosAbertos}
        onClick={() => setFiltrosAbertos((v) => !v)}
      >
        {filtrosAbertos ? '▲' : '▼'} Filtros{qtdFiltrosAtivos > 0 ? ` (${qtdFiltrosAtivos})` : ''}
      </button>

      <div className={filtrosAbertos ? 'barra-filtros barra-filtros-nuvem aberta' : 'barra-filtros barra-filtros-nuvem'}>
        {modo === 'frases' && !emMapa && (
          <label className="filtro">
            <span>Tamanho da frase</span>
            <select
              value={tamanhoFrase}
              onChange={(e) => {
                const v = e.target.value;
                setTamanhoFrase(v === 'todas' ? 'todas' : Number(v));
              }}
            >
              {TAMANHOS_FRASE.map((t) => (
                <option key={t.valor} value={t.valor}>{t.rotulo}</option>
              ))}
            </select>
          </label>
        )}

        {!modoClusterUI && (
          <>
            <label className="filtro">
              <span>Publicado de</span>
              <input type="date" value={periodoDe} onChange={(e) => setPeriodoDe(e.target.value)} />
            </label>
            <label className="filtro">
              <span>até</span>
              <input type="date" value={periodoAte} onChange={(e) => setPeriodoAte(e.target.value)} />
            </label>
          </>
        )}

        <label className="filtro">
          <span>{modoClusterUI ? 'Tamanho mínimo do grupo' : 'Frequência mínima'}</span>
          <input
            type="number"
            min="1"
            placeholder="ex.: 3"
            value={freqMinDigitada}
            onChange={(e) => setFreqMinDigitada(e.target.value)}
          />
        </label>

        <label className="filtro filtro-busca">
          <span>{modoClusterUI ? 'Buscar nome do grupo' : 'Buscar termo'}</span>
          <input
            type="search"
            placeholder={modoClusterUI ? 'ex.: prova social' : 'ex.: gatilho mental'}
            value={buscaDigitada}
            onChange={(e) => setBuscaDigitada(e.target.value)}
          />
        </label>

        {/* Ordena por nº de vídeos (padrão) ou por ocorrências brutas — não
            se aplica à listagem de GRUPOS (cards de cluster, ordenados por
            tamanho do grupo), só a termos individuais. */}
        {!modoClusterUI && !emMapa && (
          <div className="filtro">
            <span>Ordenar por</span>
            <div className="modo-busca" role="group" aria-label="Ordenar termos por">
              {ORDENACOES.map((o) => (
                <button
                  key={o.valor}
                  type="button"
                  className={ordenarPor === o.valor ? 'ativo' : ''}
                  aria-pressed={ordenarPor === o.valor}
                  onClick={() => setOrdenarPor(o.valor)}
                >
                  {o.rotulo}
                </button>
              ))}
            </div>
          </div>
        )}

        {temFiltroAtivo && (
          <button type="button" className="btn-mini" onClick={limparFiltros}>
            Limpar filtros
          </button>
        )}
      </div>

      {temAlgumTermo === null ? (
        // Ainda checando se há QUALQUER termo no acervo — sem esperar por
        // isso, o Mapa já dispararia sua própria busca (que devolveria
        // vazio do mesmo jeito) e piscaria "Nenhum termo nesta visão ainda"
        // por um instante antes da explicação melhor acima assumir.
        <p className="estado-vazio">Carregando…</p>
      ) : emMapa ? (
        // Mapa + painel do termo lado a lado (dock), não um modal por cima —
        // ver comentário de `.mapa-com-painel`/`.painel-termo-dock` em
        // styles.css e o prop `modo="dock"` em PainelTermo.jsx: o mapa
        // continua visível e clicável com o painel aberto, pra dar pra
        // navegar entre termos do mesmo assunto sem fechar nada primeiro.
        <div className="mapa-com-painel">
          <div className="mapa-area-principal">
            <MapaAssuntos
              busca={busca}
              freqMin={freqMin}
              periodoDe={periodoDe}
              periodoAte={periodoAte}
              mobile={mobile}
              selecionado={selecionado}
              onSelecionar={setSelecionado}
            />
          </div>
          {selecionado && (
            <PainelTermo
              modo="dock"
              termo={selecionado.termo}
              n={selecionado.n}
              periodoDe={periodoDe}
              periodoAte={periodoAte}
              onFechar={() => setSelecionado(null)}
            />
          )}
        </div>
      ) : visualizacao === 'tendencias' ? (
        <TendenciasView
          modo={modo}
          tamanhoFrase={tamanhoFrase}
          busca={busca}
          freqMin={freqMin}
          periodoDe={periodoDe}
          periodoAte={periodoAte}
          ordenarPor={ordenarPor}
          mobile={mobile}
          selecionado={selecionado}
          onSelecionar={setSelecionado}
        />
      ) : (
        <>
          {erro && <p className="erro">{erro}</p>}

          {carregando ? (
            <p className="estado-vazio">Carregando…</p>
          ) : listaAtual.length === 0 ? (
            <p className="estado-vazio">
              {temFiltroAtivo ? 'Nada encontrado com esses filtros.' : 'Nenhum termo nesta visão ainda.'}
            </p>
          ) : modo === 'grupos' ? (
            <>
              <p className="contagem">{clusters.length} grupo{clusters.length !== 1 ? 's' : ''}</p>
              <ul className="grupos-lista">
                {clusters.map((c) => (
                  <GrupoCard key={c.id} cluster={c} onSelecionarTermo={setSelecionado} mobile={mobile} />
                ))}
              </ul>
            </>
          ) : (
            <>
              <p className="contagem">
                {termos.length} termo{termos.length !== 1 ? 's' : ''}
                {termos.length >= LIMITE_NUVEM_PADRAO ? ' (mostrando os mais frequentes)' : ''}
              </p>
              <NuvemDeSpans termos={termos} onSelecionar={setSelecionado} mobile={mobile} />
            </>
          )}
        </>
      )}

      {/* Nuvem de spans e Tendências continuam com o painel em modal (overlay
          padrão): não há um quadro ao lado pra preservar visível ali, então
          o overlay cheio não tem a desvantagem que tinha no Mapa. O caso do
          Mapa é tratado acima, inline (modo="dock"), não aqui. */}
      {selecionado && !emMapa && (
        <PainelTermo
          termo={selecionado.termo}
          n={selecionado.n}
          periodoDe={periodoDe}
          periodoAte={periodoAte}
          onFechar={() => setSelecionado(null)}
        />
      )}
    </div>
  );
}
