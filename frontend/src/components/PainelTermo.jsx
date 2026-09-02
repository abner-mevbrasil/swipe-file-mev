import { useEffect, useState } from 'react';
import { buscarVideosDoTermo, buscarTrechosComTermo, linkYoutubeComTempo } from '../lib/nuvem';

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

  async function alternar() {
    const abrindo = !aberto;
    setAberto(abrindo);
    if (abrindo && trechos === null) {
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
          {erro && <p className="erro">{erro}</p>}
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
}) {
  const [videos, setVideos] = useState([]);
  const [carregando, setCarregando] = useState(true);
  const [erro, setErro] = useState(null);

  useEffect(() => {
    let cancelado = false;
    async function carregar() {
      setCarregando(true);
      setErro(null);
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
  }, [termo, n, periodoDe, periodoAte]);

  useEffect(() => {
    function aoTeclar(e) {
      if (e.key === 'Escape') onFechar();
    }
    window.addEventListener('keydown', aoTeclar);
    return () => window.removeEventListener('keydown', aoTeclar);
  }, [onFechar]);

  return (
    <div className="modal-backdrop" onClick={onFechar}>
      <div className="painel-termo" onClick={(e) => e.stopPropagation()}>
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

        {erro && <p className="erro">{erro}</p>}
        {carregando ? (
          <p className="estado-vazio">Carregando…</p>
        ) : videos.length === 0 ? (
          <p className="estado-vazio">Nenhum vídeo encontrado (talvez o período filtrado exclua todos).</p>
        ) : (
          <>
            <p className="contagem">
              {videos.length} vídeo{videos.length !== 1 ? 's' : ''}
            </p>
            <ul className="lista-videos-termo">
              {videos.map((v) => (
                <VideoDoTermo key={v.id} video={v} termo={termo} />
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}
