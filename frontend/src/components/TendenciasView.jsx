import { useEffect, useMemo, useState } from 'react';
import { buscarTermos, buscarSerieTemporalTermos, buscarVideosPublicadosNoPeriodo, nsParaModo, LIMITE_TENDENCIAS_TERMOS } from '../lib/nuvem';
import { calcularTendencias, granularidadeAutomatica, rotuloBucket, compararAlta, compararQueda } from '../lib/tendencias';

const GRANULARIDADES = [
  { valor: 'mes', rotulo: 'Mês' },
  { valor: 'trimestre', rotulo: 'Trimestre' },
];

const LIMITE_TENDENCIAS_EXIBICAO = 12; // cards por coluna — os ~100 termos do topo cabem sobrando, isto é só o corte de exibição

function formatarVariacao(item) {
  if (item.novo) return 'Novo';
  if (item.variacao <= -0.999) return 'Sumiu';
  const pct = Math.round(item.variacao * 100);
  return `${pct > 0 ? '+' : ''}${pct}%`;
}

/**
 * Sparkline desenhada à mão (polyline SVG, sem lib de gráfico): a série
 * inteira em tinta suave, com a metade "recente" (a partir do bucket de
 * corte usado no cálculo de tendência) realçada na cor do tier, e uma linha
 * pontilhada marcando onde a comparação anterior/recente corta a série —
 * torna o método visível, não só o resultado.
 */
function Sparkline({ serie, split, tier, mobile }) {
  const w = mobile ? 64 : 100;
  const h = 26;
  const pad = 3;
  const valores = serie.map((p) => p.ocorrencias);
  const max = Math.max(...valores, 1);
  const n = valores.length;

  const pontos = valores.map((v, i) => {
    const x = n <= 1 ? w / 2 : pad + (i / (n - 1)) * (w - pad * 2);
    const y = h - pad - (v / max) * (h - pad * 2);
    return [x, y];
  });

  const todosPontos = pontos.map((p) => p.join(',')).join(' ');
  // Inclui um ponto antes do corte pra linha de destaque emendar com a suave.
  const pontosRecente = pontos.slice(Math.max(0, split - 1)).map((p) => p.join(',')).join(' ');
  const xCorte = split > 0 && split < n ? (pontos[split - 1][0] + pontos[split][0]) / 2 : null;
  const [ultimoX, ultimoY] = pontos[pontos.length - 1] || [w / 2, h / 2];
  const corDestaque = tier === 'alta' ? 'var(--subida)' : tier === 'queda' ? 'var(--descida)' : 'var(--texto-suave)';

  return (
    <svg className="tendencia-sparkline" viewBox={`0 0 ${w} ${h}`} width={w} height={h} aria-hidden="true">
      {xCorte != null && <line x1={xCorte} y1="0" x2={xCorte} y2={h} className="tendencia-sparkline-corte" />}
      <polyline points={todosPontos} className="tendencia-sparkline-linha" />
      {n > 1 && <polyline points={pontosRecente} className="tendencia-sparkline-destaque" stroke={corDestaque} />}
      <circle cx={ultimoX} cy={ultimoY} r="2.5" fill={corDestaque} />
    </svg>
  );
}

function ItemTendencia({ item, split, mobile, selecionado, onSelecionar }) {
  return (
    <li className={selecionado ? 'tendencia-item tendencia-item-selecionado' : 'tendencia-item'}>
      <button
        type="button"
        className="tendencia-item-btn"
        onClick={() => onSelecionar({ termo: item.termo, n: item.n })}
        title={`${item.qtdVideos} vídeo${item.qtdVideos !== 1 ? 's' : ''} · ${item.totalOcorrencias} ocorrência${item.totalOcorrencias !== 1 ? 's' : ''} no período`}
      >
        <span className="tendencia-item-info">
          <span className="tendencia-item-nome">{item.termo}</span>
          <span className="tendencia-item-meta">{item.qtdVideos} vídeo{item.qtdVideos !== 1 ? 's' : ''}</span>
        </span>
        <Sparkline serie={item.serie} split={split} tier={item.tier} mobile={mobile} />
        <span className={`tendencia-badge tendencia-badge-${item.tier}`}>
          {item.tier === 'alta' ? '▲' : '▼'} {formatarVariacao(item)}
        </span>
      </button>
    </li>
  );
}

/**
 * Aba "Nuvem" → visualização "Tendências" (Fase 3c): quais termos/assuntos
 * estão em alta ou em queda ao longo do tempo de publicação dos vídeos — o
 * que o canal passou a falar mais, e o que abandonou. Reaproveita a mesma
 * camada de dados da nuvem/grafo (`lib/nuvem.js`, termos do modo/filtros
 * atuais via `buscarTermos`), busca a série temporal desses termos e a
 * agrega/classifica com `lib/tendencias.js` (lógica pura, sem I/O). Clicar
 * num termo abre o mesmo `PainelTermo` do Grafo/Nuvem — `selecionado`/
 * `onSelecionar` são controlados pelo pai (Nuvem.jsx), mesmo contrato do
 * GrafoTermos.
 */
export default function TendenciasView({
  modo, tamanhoFrase, busca, freqMin, periodoDe, periodoAte, ordenarPor, mobile, selecionado, onSelecionar,
}) {
  const [carregandoTermos, setCarregandoTermos] = useState(true);
  const [carregandoVideos, setCarregandoVideos] = useState(true);
  const carregando = carregandoTermos || carregandoVideos;
  const [erro, setErro] = useState(null);
  const [linhasSerie, setLinhasSerie] = useState([]);
  const [videosPeriodo, setVideosPeriodo] = useState([]);
  const [granularidade, setGranularidade] = useState('mes');
  // false = ainda não escolhida à mão neste período — a granularidade
  // automática pode assumir; true = usuário escolheu, respeita até o
  // período mudar de novo (efeito abaixo reseta pra false). Só depende de
  // periodoDe/periodoAte (não de modo/busca/freqMin): são eles que decidem
  // quais vídeos existem e portanto os buckets — trocar só o texto buscado
  // não deveria reverter uma escolha manual de granularidade.
  const [granularidadeTocada, setGranularidadeTocada] = useState(false);

  useEffect(() => { setGranularidadeTocada(false); }, [periodoDe, periodoAte]);

  // Vídeos publicados no período: só depende de periodoDe/periodoAte (é o
  // universo pra normalizar por bucket, ver lib/tendencias.js) — separado do
  // efeito abaixo pra não refazer essa busca (e recalcular a granularidade
  // automática) a cada tecla digitada em "Buscar termo" ou troca de modo.
  useEffect(() => {
    let cancelado = false;
    setCarregandoVideos(true);
    buscarVideosPublicadosNoPeriodo({ periodoDe, periodoAte })
      .then((videos) => { if (!cancelado) setVideosPeriodo(videos); })
      .catch((e) => {
        if (!cancelado) { setErro(`Erro ao carregar tendências: ${e.message}`); setVideosPeriodo([]); }
      })
      .finally(() => { if (!cancelado) setCarregandoVideos(false); });
    return () => { cancelado = true; };
  }, [periodoDe, periodoAte]);

  useEffect(() => {
    let cancelado = false;
    async function carregar() {
      setCarregandoTermos(true);
      setErro(null);
      try {
        const ns = nsParaModo(modo, tamanhoFrase);
        const lista = await buscarTermos({
          ns, busca, freqMin: freqMin || undefined, periodoDe, periodoAte, limite: LIMITE_TENDENCIAS_TERMOS, ordenarPor,
        });
        if (cancelado) return;
        const termosTexto = lista.map((t) => t.termo);
        const linhas = await buscarSerieTemporalTermos({ termos: termosTexto, periodoDe, periodoAte });
        if (cancelado) return;
        setLinhasSerie(linhas);
      } catch (e) {
        if (!cancelado) {
          setErro(`Erro ao carregar tendências: ${e.message}`);
          setLinhasSerie([]);
        }
      } finally {
        if (!cancelado) setCarregandoTermos(false);
      }
    }
    carregar();
    return () => { cancelado = true; };
  }, [modo, tamanhoFrase, busca, freqMin, periodoDe, periodoAte, ordenarPor]);

  // Granularidade automática: só decide sozinha enquanto o usuário não mexeu
  // no seletor pra este período (ver reset acima).
  useEffect(() => {
    if (granularidadeTocada || videosPeriodo.length === 0) return;
    const datas = videosPeriodo.map((v) => v.publicado_em).filter(Boolean).sort();
    if (datas.length === 0) return;
    setGranularidade(granularidadeAutomatica(datas[0], datas[datas.length - 1]));
  }, [videosPeriodo, granularidadeTocada]);

  const { termos, buckets, podeCalcular } = useMemo(
    () => calcularTendencias({ linhasTermos: linhasSerie, videosPeriodo, granularidade }),
    [linhasSerie, videosPeriodo, granularidade]
  );
  const split = Math.floor(buckets.length / 2);

  const altaOrdenada = useMemo(() => termos.filter((t) => t.tier === 'alta').sort(compararAlta), [termos]);
  const quedaOrdenada = useMemo(() => termos.filter((t) => t.tier === 'queda').sort(compararQueda), [termos]);
  const emAlta = altaOrdenada.slice(0, LIMITE_TENDENCIAS_EXIBICAO);
  const emQueda = quedaOrdenada.slice(0, LIMITE_TENDENCIAS_EXIBICAO);
  const totalEstavel = Math.max(0, termos.length - altaOrdenada.length - quedaOrdenada.length);

  const temFiltroAtivo = Boolean(busca || freqMin || periodoDe || periodoAte);

  return (
    <div className="tendencias">
      <div className="tendencias-controles">
        {/* Pílula de botões, mesmo padrão de .modo-busca do resto da aba (Visualização/
            Modo) — sem <label> envolvendo (um <label> em volta de dois <button>,
            ambos "labelable", é ambíguo pro navegador associar e para leitores de
            tela/testes de acessibilidade só um deles fica de fato exposto). */}
        <div className="filtro tendencias-granularidade">
          <span className="tendencias-granularidade-rotulo">Granularidade</span>
          <div className="modo-busca" role="group" aria-label="Granularidade da série temporal">
            {GRANULARIDADES.map((g) => (
              <button
                key={g.valor}
                type="button"
                className={granularidade === g.valor ? 'ativo' : ''}
                aria-pressed={granularidade === g.valor}
                onClick={() => { setGranularidadeTocada(true); setGranularidade(g.valor); }}
              >
                {g.rotulo}
              </button>
            ))}
          </div>
        </div>
        {buckets.length > 0 && (
          <span className="tendencias-periodo-info">
            {rotuloBucket(buckets[0], granularidade)} – {rotuloBucket(buckets[buckets.length - 1], granularidade)}
            {' '}· metade recente vs. anterior
          </span>
        )}
      </div>

      {erro && <p className="erro">{erro}</p>}

      {carregando ? (
        <p className="estado-vazio">Carregando…</p>
      ) : termos.length === 0 ? (
        <p className="estado-vazio">
          {temFiltroAtivo ? 'Nada encontrado com esses filtros.' : 'Nenhum termo nesta visão ainda.'}
        </p>
      ) : !podeCalcular ? (
        <p className="estado-vazio">
          Período selecionado é curto demais para comparar tendência — amplie o intervalo de datas.
        </p>
      ) : emAlta.length === 0 && emQueda.length === 0 ? (
        <p className="estado-vazio">
          Nenhuma tendência clara neste recorte — os termos estão estáveis (variação menor que 15%).
        </p>
      ) : (
        <>
          <div className="tendencias-colunas">
            <section className="tendencia-coluna" aria-label="Termos em alta">
              <h3 className="tendencia-coluna-titulo tendencia-coluna-titulo-alta">▲ Em alta</h3>
              {emAlta.length === 0 ? (
                <p className="estado-vazio-mini">Nada subindo neste recorte.</p>
              ) : (
                <ul className="tendencia-lista">
                  {emAlta.map((t) => (
                    <ItemTendencia
                      key={`${t.n}::${t.termo}`} item={t} split={split} mobile={mobile}
                      selecionado={selecionado?.termo === t.termo}
                      onSelecionar={onSelecionar}
                    />
                  ))}
                </ul>
              )}
            </section>

            <section className="tendencia-coluna" aria-label="Termos em queda">
              <h3 className="tendencia-coluna-titulo tendencia-coluna-titulo-queda">▼ Em queda</h3>
              {emQueda.length === 0 ? (
                <p className="estado-vazio-mini">Nada caindo neste recorte.</p>
              ) : (
                <ul className="tendencia-lista">
                  {emQueda.map((t) => (
                    <ItemTendencia
                      key={`${t.n}::${t.termo}`} item={t} split={split} mobile={mobile}
                      selecionado={selecionado?.termo === t.termo}
                      onSelecionar={onSelecionar}
                    />
                  ))}
                </ul>
              )}
            </section>
          </div>

          {totalEstavel > 0 && (
            <p className="contagem">
              {totalEstavel} termo{totalEstavel !== 1 ? 's' : ''} {totalEstavel === 1 ? 'estável' : 'estáveis'} não
              exibido{totalEstavel !== 1 ? 's' : ''} (variação menor que 15%)
            </p>
          )}
        </>
      )}
    </div>
  );
}
