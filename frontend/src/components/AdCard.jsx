import { useState } from 'react';
import { thumbnailUrl } from '../lib/drive';
import { labelDe, semAnotacao, FUNIL, FORMATO, STATUS_PERFORMANCE, PROCESSING_STATUS } from '../lib/constants';

/**
 * Thumbnail do Drive com fallback: a URL exige sessão Google ativa no
 * navegador — sem ela o carregamento falha e mostramos um placeholder.
 */
export function ThumbDrive({ driveFileId, alt, size = 'w400' }) {
  const [falhou, setFalhou] = useState(false);

  if (!driveFileId || falhou) {
    return (
      <div className="thumb thumb-placeholder" title="Thumbnail indisponível (faça login no Google nesta sessão)">
        <span>sem preview</span>
      </div>
    );
  }
  return (
    <img
      className="thumb"
      src={thumbnailUrl(driveFileId, size)}
      alt={alt}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFalhou(true)}
    />
  );
}

function primeirasPalavras(texto, n = 12) {
  if (!texto) return null;
  const palavras = texto.trim().split(/\s+/);
  const corte = palavras.slice(0, n).join(' ');
  return palavras.length > n ? `${corte}…` : corte;
}

/** Card da galeria: thumbnail + badges + começo do hook. */
export default function AdCard({ ad, onClick }) {
  const proprio = ad.origem === 'proprio';
  const hook = primeirasPalavras(ad.hook_3s);

  return (
    <article className="card" onClick={onClick} tabIndex={0}
      onKeyDown={(e) => { if (e.key === 'Enter') onClick(); }}>
      <div className="card-thumb">
        <ThumbDrive driveFileId={ad.drive_file_id} alt={ad.file_name || 'anúncio'} />
        <span className="badge badge-origem" title={proprio ? 'Anúncio próprio' : 'Referência externa'}>
          {proprio ? '★ próprio' : '⤴ externo'}
        </span>
        {ad.media_type === 'video' && <span className="badge badge-play">▶</span>}
      </div>
      <div className="card-body">
        <div className="card-badges">
          {ad.funil && <span className="badge badge-funil">{labelDe(FUNIL, ad.funil)}</span>}
          {ad.formato && <span className="badge badge-formato">{labelDe(FORMATO, ad.formato)}</span>}
          {proprio && ad.status_performance && (
            <span className={`badge badge-perf badge-perf-${ad.status_performance}`}>
              {labelDe(STATUS_PERFORMANCE, ad.status_performance)}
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
