import { useState } from 'react';
import { thumbnailUrl } from '../lib/drive';
import { labelDe, semAnotacao, FUNIL, FORMATO, STATUS_PERFORMANCE, PROCESSING_STATUS } from '../lib/constants';

/**
 * Miniatura com cadeia de fallback:
 *   1. thumb_base64 (data URI gravada no banco na ingestão) — autocontida,
 *      não depende de cookies do Google;
 *   2. URL de thumbnail do Drive — costuma falhar porque o navegador bloqueia
 *      cookies third-party, mas não custa tentar;
 *   3. placeholder.
 */
export function ThumbDrive({ driveFileId, thumbBase64, alt, size = 'w400' }) {
  const [falhouBase64, setFalhouBase64] = useState(false);
  const [falhouDrive, setFalhouDrive] = useState(false);

  const usarBase64 = Boolean(thumbBase64) && !falhouBase64;
  const usarDrive = !usarBase64 && Boolean(driveFileId) && !falhouDrive;

  if (!usarBase64 && !usarDrive) {
    return (
      <div className="thumb thumb-placeholder" title="Thumbnail indisponível">
        <span>sem preview</span>
      </div>
    );
  }
  return (
    <img
      className="thumb"
      src={usarBase64 ? thumbBase64 : thumbnailUrl(driveFileId, size)}
      alt={alt}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => (usarBase64 ? setFalhouBase64(true) : setFalhouDrive(true))}
    />
  );
}

function primeirasPalavras(texto, n = 12) {
  if (!texto) return null;
  const palavras = texto.trim().split(/\s+/);
  const corte = palavras.slice(0, n).join(' ');
  return palavras.length > n ? `${corte}…` : corte;
}

/**
 * Card da galeria: thumbnail + badges + começo do hook.
 * `mostrarAfinidade` (busca "Por ideia"): exibe um badge discreto com a
 * similaridade de cosseno do resultado em percentual, ex.: "87% afim".
 */
export default function AdCard({ ad, onClick, mostrarAfinidade = false }) {
  const proprio = ad.origem === 'proprio';
  const hook = primeirasPalavras(ad.hook_3s);
  const afinidade = mostrarAfinidade && typeof ad.similarity === 'number'
    ? Math.round(ad.similarity * 100)
    : null;

  return (
    <article className="card" onClick={onClick} tabIndex={0}
      onKeyDown={(e) => { if (e.key === 'Enter') onClick(); }}>
      <div className="card-thumb">
        <ThumbDrive driveFileId={ad.drive_file_id} thumbBase64={ad.thumb_base64} alt={ad.file_name || 'anúncio'} />
        <span className="badge badge-origem" title={proprio ? 'Anúncio próprio' : 'Referência externa'}>
          {proprio ? '★ próprio' : '⤴ externo'}
        </span>
        {ad.media_type === 'video' && <span className="badge badge-play">▶</span>}
      </div>
      <div className="card-body">
        <div className="card-badges">
          {afinidade !== null && (
            <span className="badge badge-afinidade" title="Afinidade com a ideia buscada (similaridade)">
              {afinidade}% afim
            </span>
          )}
          {ad.funil && <span className="badge badge-funil">{labelDe(FUNIL, ad.funil)}</span>}
          {ad.formato && <span className="badge badge-formato">{labelDe(FORMATO, ad.formato)}</span>}
          {proprio && ad.status_performance && (
            <span className={`badge badge-perf badge-perf-${ad.status_performance}`}>
              {labelDe(STATUS_PERFORMANCE, ad.status_performance)}
            </span>
          )}
          {/* Marcação manual: esta referência já virou teste próprio.
              Discreto e num tom próprio (lilás) para não confundir com
              winner/loser (verde/vermelho). */}
          {ad.testado && (
            <span className="badge badge-testado" title="Já virou teste próprio">
              ✓ testado
            </span>
          )}
          {semAnotacao(ad) && <span className="badge badge-sem-anotacao">sem anotação</span>}
          {ad.processing_status !== 'ok' && (
            <span className="badge badge-status-erro">
              {labelDe(PROCESSING_STATUS, ad.processing_status)}
            </span>
          )}
        </div>
        {hook ? (
          <p className="card-hook">{hook}</p>
        ) : (
          <p className="card-hook card-hook-vazio">{ad.file_name || 'sem hook'}</p>
        )}
      </div>
    </article>
  );
}
