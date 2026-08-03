/**
 * ÚNICO ponto do app que monta URLs do Google Drive (thumbnail e playback).
 * Se o Drive mudar o formato dessas URLs, só este arquivo muda.
 *
 * Importante: a URL de thumbnail como <img> é uma requisição third-party e
 * os navegadores bloqueiam os cookies do Google nela — por isso a fonte
 * primária de miniatura é a coluna `thumb_base64` do banco (data URI,
 * capturada na ingestão); a URL abaixo fica só como fallback. O playback
 * usa iframe de preview, que não sofre do bloqueio.
 * Não existe (nem deve existir) proxy de vídeo.
 */

/** Thumbnail para o card da galeria (w400) — fallback quando não há thumb_base64. */
export function thumbnailUrl(driveFileId, size = 'w400') {
  return `https://drive.google.com/thumbnail?id=${driveFileId}&sz=${size}`;
}

/** URL de playback embutido (iframe) para vídeos. */
export function previewUrl(driveFileId) {
  return `https://drive.google.com/file/d/${driveFileId}/preview`;
}

/** Link para abrir o arquivo diretamente no Drive (nova aba). */
export function driveFileUrl(driveFileId) {
  return `https://drive.google.com/file/d/${driveFileId}/view`;
}
