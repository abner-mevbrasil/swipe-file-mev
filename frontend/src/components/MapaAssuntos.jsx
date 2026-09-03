import { useEffect, useMemo, useState } from 'react';
import {
  buscarTermos, buscarCoOcorrencias, buscarClustersDosTermos, buscarVideosPublicadosNoPeriodo, ignorarTermo,
  NS_TODOS, LIMITE_BUSCA_MAPA,
} from '../lib/nuvem';
import {
  separarGenericos, agruparTermos, arestasEntreGrupos, layoutMapa, curvaEntre, FRACAO_MAX_TERMO_RELEVANTE,
} from '../lib/mapa';

/**
 * Mapa de assuntos — visualização padrão da aba Nuvem. O objeto principal é o
 * GRUPO (assunto), não a palavra: cada grupo é uma região com rótulo grande e
 * os três termos mais frequentes escritos dentro; os demais são pontos
 * (tamanho = nº de vídeos). Arestas só ENTRE grupos, agregadas (espessura =
 * força), curvas e desenhadas por baixo de tudo. SVG com viewBox: o quadro
 * inteiro sempre cabe, sem zoom, pan ou física em andamento.
 *
 * Interação (a mesma em toda a aba): passar o mouse destaca as ligações do
 * grupo; clicar FIXA o grupo e abre o painel com seus termos; clicar num
 * termo (ponto ou linha de texto) abre o PainelTermo — que é renderizado pelo
 * pai (Nuvem.jsx) em modo dock, no mesmo lugar do painel do grupo. × ou clique
 * no fundo desfixa.
 *
 * Toda a transformação (poda, agrupamento, arestas, layout) mora em
 * `lib/mapa.js`; aqui só busca + desenho.
 */
const ALTURA_SVG_DESKTOP = 560;
const ALTURA_SVG_MOBILE = 340;
const LIMITE_CHIPS_SEM_GRUPO = 30;
const LIMITE_TERMOS_PAINEL = 14;

function fmt(n) { return new Intl.NumberFormat('pt-BR').format(n); }

/**
 * Chip "N termos genéricos escondidos": abre a lista do que a poda tirou,
 * com o botão que grava em `termos_ignorados`. Deixa o critério visível
 * (fração de vídeos) em vez de esconder termo sem explicar.
 */
function GenericosEscondidos({ genericos, totalVideos, onIgnorado }) {
  const [aberto, setAberto] = useState(false);
  const [emAndamento, setEmAndamento] = useState(null);
  const [erro, setErro] = useState(null);
  if (genericos.length === 0) return null;

  async function ignorar(termo) {
    setEmAndamento(termo);
    setErro(null);
    try {
      await ignorarTermo(termo);
      onIgnorado(termo);
    } catch (e) {
      setErro(`Não foi possível ignorar “${termo}”: ${e.message}`);
    } finally {
      setEmAndamento(null);
    }
  }

  return (
    <div className="mapa-genericos">
      <button type="button" className="btn-mini" onClick={() => setAberto((v) => !v)} aria-expanded={aberto}>
        {aberto ? '▲' : '▼'} {genericos.length} termo{genericos.length !== 1 ? 's' : ''} genérico{genericos.length !== 1 ? 's' : ''} escondido{genericos.length !== 1 ? 's' : ''}
        <span className="mapa-genericos-sub">
          {' '}(em mais de {Math.round(FRACAO_MAX_TERMO_RELEVANTE * 100)}% dos {fmt(totalVideos)} vídeos — fala do apresentador, não assunto)
        </span>
      </button>
      {aberto && (
        <div className="mapa-genericos-lista">
          {erro && <p className="erro">{erro}</p>}
          {genericos.map((g) => (
            <span key={g.termo} className="chip mapa-chip-generico" title={`${g.qtd_videos} vídeos (${Math.round(g.fracao * 100)}%)`}>
              {g.termo} <small>{Math.round(g.fracao * 100)}%</small>
              <button
                type="button"
                aria-label={`Ignorar “${g.termo}” em toda a Nuvem`}
                title="Ignorar em toda a Nuvem (termos_ignorados)"
                disabled={emAndamento != null}
                onClick={() => ignorar(g.termo)}
              >
                {emAndamento === g.termo ? '…' : '×'}
              </button>
            </span>
          ))}
          <p className="mapa-nota">× grava o termo em <code>termos_ignorados</code>: ele some de todas as visões da Nuvem (não só daqui).</p>
        </div>
      )}
    </div>
  );
}

function PainelGrupo({ grupo, ligacoes, onFechar, onFixar, onSelecionarTermo }) {
  return (
    <aside className="painel-termo painel-termo-dock mapa-painel-grupo" aria-label={`Assunto ${grupo.nome}`}>
      <button className="modal-fechar" onClick={onFechar} aria-label="Fechar">×</button>
      <span className="mapa-painel-cor" style={{ background: grupo.cor }} />
      <h2 className="painel-termo-titulo">{grupo.nome}</h2>
      <p className="mapa-painel-sub">
        {grupo.origem === 'cluster'
          ? 'Grupo semântico (cluster do banco)'
          : 'Grupo automático — termos que aparecem nos mesmos vídeos, ainda sem cluster no banco'}
        {' · '}{grupo.termos.length} termo{grupo.termos.length !== 1 ? 's' : ''}
      </p>

      <h3 className="mapa-painel-h3">Termos (nº de vídeos) — clique pra ver os vídeos</h3>
      <ul className="mapa-lista-termos">
        {grupo.termos.slice(0, LIMITE_TERMOS_PAINEL).map((t) => (
          <li key={t.termo}>
            <button type="button" className="mapa-link" onClick={() => onSelecionarTermo(t)}>{t.termo}</button>
            <span className="mapa-barra"><span style={{ width: `${Math.max(2, Math.round((t.qtd_videos / grupo.videosMax) * 100))}%`, background: grupo.cor }} /></span>
            <span className="mapa-num">{t.qtd_videos}</span>
          </li>
        ))}
        {grupo.termos.length > LIMITE_TERMOS_PAINEL && (
          <li className="mapa-lista-mais">+{grupo.termos.length - LIMITE_TERMOS_PAINEL} termos menores</li>
        )}
      </ul>

      {ligacoes.length > 0 && (
        <>
          <h3 className="mapa-painel-h3">Anda junto com</h3>
          <ul className="mapa-lista-ligacoes">
            {ligacoes.map((l) => {
              const outro = l.a === grupo ? l.b : l.a;
              return (
                <li key={outro.id}>
                  <button type="button" className="mapa-link" onClick={() => onFixar(outro.id)}>
                    <span className="mapa-dot" style={{ background: outro.cor }} />{outro.nome}
                  </button>
                  <span className="mapa-num">{l.pares} par{l.pares !== 1 ? 'es' : ''} de termos</span>
                  <small className="mapa-exemplo">
                    ex.: “{l.exemplo.origem}” + “{l.exemplo.destino}” ({l.exemplo.peso} vídeo{l.exemplo.peso !== 1 ? 's' : ''})
                  </small>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </aside>
  );
}

export default function MapaAssuntos({ busca, freqMin, periodoDe, periodoAte, mobile, selecionado, onSelecionar }) {
  const [carregando, setCarregando] = useState(true);
  const [erro, setErro] = useState(null);
  const [dados, setDados] = useState(null); // { termos, totalVideos, arestas, clusterPorTermo }
  // Separado de `dados` de propósito: banir um genérico só mexe nesta lista,
  // sem refazer agrupamento e layout (que dependem de `dados`).
  const [genericos, setGenericos] = useState([]);
  const [fixado, setFixado] = useState(null); // id do grupo fixado por clique
  const [hover, setHover] = useState(null);

  useEffect(() => {
    let cancelado = false;
    async function carregar() {
      setCarregando(true);
      setErro(null);
      try {
        const [todos, videosPeriodo] = await Promise.all([
          buscarTermos({
            ns: NS_TODOS, busca, freqMin: freqMin || undefined, periodoDe, periodoAte, limite: LIMITE_BUSCA_MAPA, ordenarPor: 'qtd_videos',
          }),
          buscarVideosPublicadosNoPeriodo({ periodoDe, periodoAte }),
        ]);
        if (cancelado) return;
        const { termos, genericos } = separarGenericos(todos, videosPeriodo.length);
        const textos = termos.map((t) => t.termo);
        const [arestas, clusterPorTermo] = await Promise.all([
          buscarCoOcorrencias(textos, { periodoDe, periodoAte }),
          buscarClustersDosTermos(textos),
        ]);
        if (cancelado) return;
        setDados({ termos, totalVideos: videosPeriodo.length, arestas, clusterPorTermo });
        setGenericos(genericos);
        setFixado(null);
      } catch (e) {
        if (!cancelado) { setErro(`Erro ao carregar o mapa: ${e.message}`); setDados(null); }
      } finally {
        if (!cancelado) setCarregando(false);
      }
    }
    carregar();
    return () => { cancelado = true; };
  }, [busca, freqMin, periodoDe, periodoAte]);

  const modelo = useMemo(() => {
    if (!dados) return null;
    const { grupos, semGrupo, grupoDoTermo } = agruparTermos(dados.termos, dados.clusterPorTermo, dados.arestas);
    const ligacoes = arestasEntreGrupos(grupos, grupoDoTermo, dados.arestas);
    return { grupos, semGrupo, ligacoes, layout: layoutMapa(grupos, ligacoes) };
  }, [dados]);

  /** Depois de banir um termo: tira da lista local (a view do banco já exclui na próxima consulta). */
  function aoIgnorar(termo) {
    setGenericos((lista) => lista.filter((g) => g.termo !== termo));
  }

  const temFiltroAtivo = Boolean(busca || freqMin || periodoDe || periodoAte);

  if (erro) return <p className="erro">{erro}</p>;
  if (carregando || !modelo) return <p className="estado-vazio">Montando o mapa de assuntos…</p>;
  if (dados.termos.length === 0) {
    return (
      <p className="estado-vazio">
        {temFiltroAtivo ? 'Nada encontrado com esses filtros.' : 'Nenhum termo nesta visão ainda.'}
      </p>
    );
  }

  const { grupos, semGrupo, ligacoes, layout } = modelo;
  const ativoId = fixado ?? hover;
  const grupoAtivo = ativoId ? grupos.find((g) => g.id === ativoId) : null;
  const ligacoesDoAtivo = grupoAtivo ? ligacoes.filter((l) => l.a === grupoAtivo || l.b === grupoAtivo) : [];
  const maxForca = Math.max(...ligacoes.map((l) => l.forca), 0.01);
  const [, , vw] = layout.viewBox;
  // O SVG é escalado pelo viewBox (o quadro inteiro cabe sempre); esta escala
  // compensa pra que rótulos e espessuras fiquem do mesmo tamanho em px na
  // tela, independente de quantos grupos há.
  const esc = Math.max(1, vw / (mobile ? 640 : 1180));
  const grupoFixado = fixado ? grupos.find((g) => g.id === fixado) : null;
  // O painel do grupo cede o lugar ao PainelTermo (mesmo dock, renderizado
  // pelo pai) enquanto houver termo selecionado; fechar o termo volta pra ele.
  const mostrarPainelGrupo = Boolean(grupoFixado && !selecionado);

  return (
    <div className="mapa">
      <p className="mapa-lead">
        <strong>{grupos.length} assunto{grupos.length !== 1 ? 's' : ''}</strong> em {fmt(dados.totalVideos)} vídeo{dados.totalVideos !== 1 ? 's' : ''} ·{' '}
        {dados.termos.length} termos · linhas ligam assuntos que aparecem nos mesmos vídeos (mais grossa, mais junto)
      </p>
      <GenericosEscondidos genericos={genericos} totalVideos={dados.totalVideos} onIgnorado={aoIgnorar} />

      <div className="mapa-corpo">
        <div className="mapa-svg-wrap">
          <svg
            className="mapa-svg"
            style={{ height: mobile ? ALTURA_SVG_MOBILE : ALTURA_SVG_DESKTOP }}
            viewBox={layout.viewBox.join(' ')}
            preserveAspectRatio="xMidYMid meet"
            role="img"
            aria-label="Mapa de assuntos do canal"
            onClick={() => setFixado(null)}
          >
            {/* arestas entre grupos — por baixo de regiões e rótulos */}
            <g>
              {ligacoes.map((l) => {
                const a = layout.porId.get(l.a.id);
                const b = layout.porId.get(l.b.id);
                const destaque = grupoAtivo && (l.a === grupoAtivo || l.b === grupoAtivo);
                const apagada = grupoAtivo && !destaque;
                return (
                  <path
                    key={`${l.a.id}|${l.b.id}`}
                    d={curvaEntre(a, b)}
                    fill="none"
                    stroke={destaque ? '#1f5eff' : '#b9bfcb'}
                    strokeWidth={(1.6 + 7 * (l.forca / maxForca)) * esc}
                    strokeOpacity={apagada ? 0.18 : destaque ? 0.85 : 0.6}
                    strokeLinecap="round"
                  />
                );
              })}
            </g>

            {layout.nos.map((n) => {
              const g = n.g;
              const eAtivo = grupoAtivo === g;
              const ligadoAoAtivo = ligacoesDoAtivo.some((l) => l.a === g || l.b === g);
              const apagado = grupoAtivo && !eAtivo && !ligadoAoAtivo;
              const stroke = (w) => ({ paintOrder: 'stroke', stroke: '#ffffff', strokeWidth: w * esc, strokeLinejoin: 'round' });
              return (
                <g
                  key={g.id}
                  className="mapa-grupo"
                  opacity={apagado ? 0.35 : 1}
                  onMouseEnter={() => setHover(g.id)}
                  onMouseLeave={() => setHover(null)}
                  onClick={(e) => { e.stopPropagation(); setFixado(fixado === g.id ? null : g.id); }}
                >
                  <circle
                    cx={n.x} cy={n.y} r={n.r}
                    fill={g.cor} fillOpacity={eAtivo ? 0.16 : 0.09}
                    stroke={g.cor} strokeWidth={(eAtivo ? 2.5 : 1.4) * esc}
                    strokeDasharray={g.origem === 'auto' ? `${5 * esc} ${4 * esc}` : undefined}
                  />
                  {/* rótulo do grupo: sempre visível, acima da região */}
                  <text x={n.x} y={n.y - n.r - 8 * esc} textAnchor="middle" fontSize={13.5 * esc} fontWeight="700" fill="#1d2129" {...stroke(4)}>
                    {g.nome}
                  </text>
                  <text x={n.x} y={n.y + n.r + 13 * esc} textAnchor="middle" fontSize={10 * esc} fill="#626b7a" {...stroke(3)}>
                    {g.termos.length} termos{g.origem === 'auto' ? ' · grupo automático' : ''}
                  </text>
                  {n.linhas.map((l) => (
                    <text
                      key={l.t.termo}
                      className="mapa-termo"
                      x={l.x} y={l.y + 3.5 * esc}
                      textAnchor="middle" fontSize={10.5 * esc} fontWeight="600" fill="#1d2129"
                      {...stroke(3)}
                      onClick={(e) => { e.stopPropagation(); onSelecionar({ termo: l.t.termo, n: l.t.n }); }}
                    >
                      <title>{l.t.termo} · {l.t.qtd_videos} vídeos — clique pra ver os vídeos</title>
                      {l.t.termo}
                    </text>
                  ))}
                  {n.pontos.map((p) => (
                    <g key={p.t.termo} className="mapa-termo" onClick={(e) => { e.stopPropagation(); onSelecionar({ termo: p.t.termo, n: p.t.n }); }}>
                      <circle cx={p.x} cy={p.y} r={p.r * esc} fill={g.cor} fillOpacity="0.85" stroke="#fff" strokeWidth={1.2 * esc}>
                        <title>{p.t.termo} · {p.t.qtd_videos} vídeos — clique pra ver os vídeos</title>
                      </circle>
                      {eAtivo && (
                        <text x={p.x + (p.r + 3) * esc} y={p.y + 3.5 * esc} fontSize={9.5 * esc} fill="#1d2129" {...stroke(3)}>
                          {p.t.termo}
                        </text>
                      )}
                    </g>
                  ))}
                </g>
              );
            })}
          </svg>
          <p className="mapa-dica">
            {grupoFixado
              ? <>Em foco: <strong>{grupoFixado.nome}</strong> · clique num termo pra ver os vídeos, no fundo pra soltar.</>
              : 'Passe o mouse num assunto pra ver com quem ele se conecta; clique pra fixar e ver os termos.'}
          </p>
        </div>

        {mostrarPainelGrupo && (
          <PainelGrupo
            grupo={grupoFixado}
            ligacoes={ligacoesDoAtivo}
            onFechar={() => setFixado(null)}
            onFixar={setFixado}
            onSelecionarTermo={(t) => onSelecionar({ termo: t.termo, n: t.n })}
          />
        )}
      </div>

      {semGrupo.length > 0 && (
        <div className="mapa-sem-grupo">
          <span className="mapa-sem-grupo-titulo">
            {semGrupo.length} termo{semGrupo.length !== 1 ? 's' : ''} sem grupo (raro{semGrupo.length !== 1 ? 's' : ''} demais pra ligar a um assunto):
          </span>
          {semGrupo.slice(0, LIMITE_CHIPS_SEM_GRUPO).map((t) => (
            <button key={t.termo} type="button" className="chip mapa-chip-btn" onClick={() => onSelecionar({ termo: t.termo, n: t.n })}>
              {t.termo} <small>{t.qtd_videos}</small>
            </button>
          ))}
          {semGrupo.length > LIMITE_CHIPS_SEM_GRUPO && <span className="chip mapa-chip-generico">+{semGrupo.length - LIMITE_CHIPS_SEM_GRUPO}</span>}
        </div>
      )}
    </div>
  );
}
