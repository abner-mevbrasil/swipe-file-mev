import { useEffect, useState } from 'react';
import {
  buscarVideosDoTermo, buscarTrechosComTermo, buscarAdsSimilaresATermo, linkYoutubeComTempo,
  ehErroFuncaoAusente,
} from '../lib/nuvem';
import AdCard from './AdCard';
import AdModal from './AdModal';

/** Destaca as ocorrências (case-insensitive) do termo dentro do texto do trecho. */
function TrechoDestacado({ texto, termo }) {
  const escapado = termo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const partes = texto.split(new RegExp(`(${escapado})`, 'gi'));
  return (
    <p className="trecho-texto">
      {partes.map((parte, i) =>
        parte.toLowerCase() === termo.toLowerCase()
          ? <mark key={i} className="termo-destacado">{parte}</mark>
          : <span key={i}>{parte}</span>
      )}
    </p>
  );
}

function formatarData(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString('pt-BR');
}

// Lista de vídeos colapsada por padrão: um termo frequente pode aparecer em
// até LIMITE_VIDEOS_POR_TERMO (200, ver lib/nuvem.js) vídeos, e cada um deles
// é um <li> de ~50–90px de altura — renderizar todos empurra "Anúncios
// parecidos" (a seção mais nova e, na prática, mais buscada) pra baixo de
// ~9.400px de scroll (achado de revisão). Mostra só as LIMITE_VIDEOS_EXIBIDOS
// primeiras (já ordenadas por ocorrências no vídeo) + "ver mais".
const LIMITE_VIDEOS_EXIBIDOS = 10;

/**
 * Item de vídeo na lista do painel: título, data, contagem de ocorrências e,
 * ao expandir, os trechos da transcrição que contêm o termo — cada um com
 * link direto pro instante exato no YouTube.
 */
function VideoDoTermo({ video, termo }) {
  const [aberto, setAberto] = useState(false);
  const [trechos, setTrechos] = useState(null);
  const [carregando, setCarregando] = useState(false);
  const [erro, setErro] = useState(null);

  async function carregarTrechos() {
    setCarregando(true);
    setErro(null);
    try {
      setTrechos(await buscarTrechosComTermo(video.id, termo));
    } catch (e) {
      setErro(`Não foi possível carregar os trechos: ${e.message}`);
    } finally {
      setCarregando(false);
    }
  }

  async function alternar() {
    const abrindo = !aberto;
    setAberto(abrindo);
    // (re)tenta tanto na 1ª abertura (trechos === null) quanto depois de um
    // erro anterior (trechos continua null nesse caso, então a condição já
    // cobre os dois — só não refaz a busca quando já carregou com sucesso).
    if (abrindo && trechos === null) await carregarTrechos();
  }

  return (
    <li className="video-do-termo">
      <button type="button" className="video-do-termo-cabecalho" onClick={alternar} aria-expanded={aberto}>
        <span className="video-do-termo-titulo">{video.titulo || video.youtube_id}</span>
        <span className="video-do-termo-meta">
          {formatarData(video.publicado_em)} · {video.ocorrencias}×
        </span>
        <span className="video-do-termo-seta">{aberto ? '▲' : '▼'}</span>
      </button>

      {aberto && (
        <div className="video-do-termo-trechos">
          {erro && (
            <p className="erro">
              {erro}{' '}
              <button type="button" className="btn-mini" onClick={carregarTrechos}>
                Tentar de novo
              </button>
            </p>
          )}
          {carregando ? (
            <p className="estado-vazio-mini">Carregando trechos…</p>
          ) : trechos && trechos.length === 0 ? (
            <p className="estado-vazio-mini">
              Termo contado na transcrição, mas nenhum trecho com timestamp bate literalmente
              (pode ser uma variação de forma). <a
                href={linkYoutubeComTempo(video.youtube_id, null)}
                target="_blank" rel="noopener noreferrer"
              >Abrir o vídeo mesmo assim</a>.
            </p>
          ) : (
            <ul className="lista-trechos">
              {trechos?.map((t) => (
                <li key={t.id} className="trecho-item">
                  <TrechoDestacado texto={t.texto} termo={termo} />
                  <a
                    className="trecho-link"
                    href={linkYoutubeComTempo(video.youtube_id, t.inicio_segundos)}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    ▶ assistir neste trecho
                  </a>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </li>
  );
}

/**
 * Seção "Anúncios parecidos": cruza o termo com o acervo de anúncios salvos
 * (cluster_termos.embedding × ads.embedding, migration 011 — RPC
 * `ads_similares_a_termo`). Cards no mesmo padrão visual da Galeria (reusa
 * `AdCard`, com o badge de afinidade que a busca "Por ideia" já mostra) —
 * clicar num card abre o `AdModal` completo, exatamente como na Galeria.
 * Não há como o banco distinguir "termo sem cluster ainda" de "tem cluster
 * mas nenhum anúncio ficou parecido o bastante" — as duas viram lista vazia,
 * então a mensagem de estado vazio cobre as duas.
 *
 * `selecionado`/`onSelecionar` vêm de fora (do PainelTermo) só para o
 * atalho de Esc coordenar as duas camadas de overlay: com o AdModal aberto,
 * Esc precisa fechar SÓ ele, não o painel inteiro por trás.
 */
function AdsParecidos({ termo, selecionado, onSelecionar }) {
  const [ads, setAds] = useState(null); // null = ainda carregando a 1ª vez
  const [carregando, setCarregando] = useState(true);
  const [erro, setErro] = useState(null);
  const [tentativa, setTentativa] = useState(0);

  useEffect(() => {
    let cancelado = false;
    async function carregar() {
      setCarregando(true);
      setErro(null);
      try {
        const lista = await buscarAdsSimilaresATermo(termo);
        if (!cancelado) setAds(lista);
      } catch (e) {
        // "Função não encontrada" (migration 011/012 ainda não aplicada neste
        // banco) é um caso distinto de qualquer outra falha (rede, RLS, 500
        // genérico) — merece um aviso que já aponta a causa provável, não o
        // erro cru do Postgrest ("Could not find the function...").
        if (!cancelado) {
          setErro(
            ehErroFuncaoAusente(e)
              ? 'Recurso indisponível: a busca de anúncios parecidos depende da migration 011/012 (cruzamento Nuvem × Acervo), que ainda não foi aplicada neste banco.'
              : `Não foi possível carregar os anúncios parecidos: ${e.message}`
          );
        }
      } finally {
        if (!cancelado) setCarregando(false);
      }
    }
    carregar();
    return () => { cancelado = true; };
  }, [termo, tentativa]);

  /**
   * Reflete uma edição feita no AdModal (ex.: marcar "testado", editar tags)
   * de volta no card por trás — mesmo padrão de `aoSalvarNoModal` na Galeria.
   * Merge (não substituição): `atualizarAd` devolve só as colunas de `ads`
   * (`.update().select()` direto na tabela), sem `similarity` — substituir o
   * item inteiro apagaria o badge "% afim" do card até o painel reabrir.
   */
  function aoSalvarNoModal(atualizado) {
    setAds((lista) => (lista ?? []).map((a) => (a.id === atualizado.id ? { ...a, ...atualizado } : a)));
    onSelecionar((sel) => (sel ? { ...sel, ...atualizado } : sel));
  }

  return (
    <section className="ads-parecidos">
      <h3 className="ads-parecidos-titulo">Anúncios parecidos</h3>

      {carregando ? (
        <p className="estado-vazio-mini">Carregando anúncios parecidos…</p>
      ) : erro ? (
        <p className="erro">
          {erro}{' '}
          <button type="button" className="btn-mini" onClick={() => setTentativa((t) => t + 1)}>
            Tentar de novo
          </button>
        </p>
      ) : ads.length === 0 ? (
        <p className="estado-vazio-mini">termo ainda sem grupo semântico</p>
      ) : (
        <div className="grid grid-compacta">
          {ads.map((ad) => (
            <AdCard key={ad.id} ad={ad} mostrarAfinidade onClick={() => onSelecionar(ad)} />
          ))}
        </div>
      )}

      {selecionado && (
        <AdModal ad={selecionado} onFechar={() => onSelecionar(null)} onSaved={aoSalvarNoModal} />
      )}
    </section>
  );
}

/**
 * Painel (overlay) do termo clicado: lista os vídeos onde ele aparece,
 * ordenados pela contagem no vídeo; cada vídeo expande para os trechos com
 * timestamp que contêm o termo.
 *
 * `mostrarToggleVideos`/`videosNoGrafo`/`onAlternarVideosNoGrafo` só vêm
 * preenchidos quando o painel foi aberto a partir do Grafo — o toggle liga
 * aqui dentro (e não nos controles do grafo, atrás do canvas) porque este
 * overlay é `position: fixed; inset: 0` e bloqueia clique em qualquer coisa
 * por trás dele enquanto está aberto.
 */
export default function PainelTermo({
  termo, n, periodoDe, periodoAte, onFechar,
  mostrarToggleVideos = false, videosNoGrafo = false, onAlternarVideosNoGrafo,
  // 'overlay' (padrão, usado pela Nuvem de spans e por Tendências): modal
  // centralizado com fundo escurecido, cobrindo a tela toda. 'dock' (usado
  // pelo Grafo, ver Nuvem.jsx): sem escurecer nada por trás — o próprio pai
  // posiciona este componente ao lado do grafo (desktop) ou como bottom-sheet
  // (mobile, via CSS) — o grafo continua visível e interativo atrás/ao lado
  // dele (achado do dono do produto: o overlay cheio tornava impossível ver
  // as ligações do termo enquanto o painel estava aberto).
  modo = 'overlay',
}) {
  const [videos, setVideos] = useState([]);
  const [carregando, setCarregando] = useState(true);
  const [erro, setErro] = useState(null);
  const [tentativaVideos, setTentativaVideos] = useState(0);
  // "ver mais" da lista de vídeos — reseta pra colapsada a cada termo novo
  // (efeito de carregamento abaixo).
  const [mostrarTodosVideos, setMostrarTodosVideos] = useState(false);
  // Anúncio aberto no AdModal da seção "Anúncios parecidos" — vive aqui (não
  // dentro de AdsParecidos) só para o atalho de Esc abaixo coordenar as duas
  // camadas de overlay.
  const [adSelecionado, setAdSelecionado] = useState(null);

  useEffect(() => {
    let cancelado = false;
    async function carregar() {
      setCarregando(true);
      setErro(null);
      setMostrarTodosVideos(false);
      try {
        const lista = await buscarVideosDoTermo({ termo, n, periodoDe, periodoAte });
        if (!cancelado) setVideos(lista);
      } catch (e) {
        if (!cancelado) setErro(`Erro ao carregar: ${e.message}`);
      } finally {
        if (!cancelado) setCarregando(false);
      }
    }
    carregar();
    return () => { cancelado = true; };
  }, [termo, n, periodoDe, periodoAte, tentativaVideos]);

  useEffect(() => {
    function aoTeclar(e) {
      if (e.key !== 'Escape') return;
      // Com o AdModal (anúncio parecido) aberto por cima, Esc fecha só ele
      // — o próprio AdModal também escuta Esc e faz o mesmo fechamento
      // (chamada dupla e idempotente, sem efeito colateral); sem este guard,
      // o painel inteiro fecharia junto por trás do modal do anúncio.
      if (adSelecionado) { setAdSelecionado(null); return; }
      onFechar();
    }
    window.addEventListener('keydown', aoTeclar);
    return () => window.removeEventListener('keydown', aoTeclar);
  }, [onFechar, adSelecionado]);

  const conteudo = (
    <div
      className={modo === 'dock' ? 'painel-termo painel-termo-dock' : 'painel-termo'}
      onClick={(e) => e.stopPropagation()}
    >
      <button className="modal-fechar" onClick={onFechar} aria-label="Fechar">×</button>
      <h2 className="painel-termo-titulo">“{termo}”</h2>

      {mostrarToggleVideos && (
        <label className={videosNoGrafo ? 'grafo-toggle-videos ativo' : 'grafo-toggle-videos'}>
          <input
            type="checkbox"
            checked={videosNoGrafo}
            onChange={(e) => onAlternarVideosNoGrafo(e.target.checked)}
          />
          Mostrar estes vídeos como nós no grafo
        </label>
      )}

      {/* "Anúncios parecidos" ANTES da lista de vídeos (achado de revisão:
          com um termo frequente citado em até 200 vídeos, a seção ficava
          enterrada sob ~9.400px de scroll) — é a seção mais buscada a
          partir daqui, então fica logo no topo do painel. */}
      <AdsParecidos termo={termo} selecionado={adSelecionado} onSelecionar={setAdSelecionado} />

      <h3 className="painel-termo-subtitulo">Vídeos com este termo</h3>
      {erro && (
        <p className="erro">
          {erro}{' '}
          <button type="button" className="btn-mini" onClick={() => setTentativaVideos((t) => t + 1)}>
            Tentar de novo
          </button>
        </p>
      )}
      {carregando ? (
        <p className="estado-vazio">Carregando…</p>
      ) : erro ? null : videos.length === 0 ? (
        <p className="estado-vazio">Nenhum vídeo encontrado (talvez o período filtrado exclua todos).</p>
      ) : (
        <>
          <p className="contagem">
            {videos.length} vídeo{videos.length !== 1 ? 's' : ''}
          </p>
          <ul className="lista-videos-termo">
            {(mostrarTodosVideos ? videos : videos.slice(0, LIMITE_VIDEOS_EXIBIDOS)).map((v) => (
              <VideoDoTermo key={v.id} video={v} termo={termo} />
            ))}
          </ul>
          {!mostrarTodosVideos && videos.length > LIMITE_VIDEOS_EXIBIDOS && (
            <button type="button" className="btn-mini btn-ver-mais-videos" onClick={() => setMostrarTodosVideos(true)}>
              Ver mais {videos.length - LIMITE_VIDEOS_EXIBIDOS} vídeo{videos.length - LIMITE_VIDEOS_EXIBIDOS !== 1 ? 's' : ''}
            </button>
          )}
        </>
      )}
    </div>
  );

  if (modo === 'dock') {
    // Sem backdrop escuro cobrindo o grafo: no desktop o painel fica ao lado
    // (CSS, ver .painel-termo-dock em styles.css), interativo junto do grafo;
    // no mobile vira bottom-sheet com um scrim próprio (só visível abaixo do
    // breakpoint de 860px) — clicar nele fecha o painel, igual ao "clique no
    // fundo" do modo overlay.
    return (
      <>
        <div className="painel-termo-scrim" onClick={onFechar} />
        {conteudo}
      </>
    );
  }

  return (
    <div className="modal-backdrop" onClick={onFechar}>
      {conteudo}
    </div>
  );
}
