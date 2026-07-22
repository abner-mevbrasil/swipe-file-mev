/**
 * ÚNICO ponto do app que monta URLs do Google Drive (thumbnail e playback).
 * Se o Drive mudar o formato dessas URLs, só este arquivo muda.
 *
 * Importante: essas URLs dependem da sessão Google do usuário no navegador
 * (nada é público). Sem sessão, o thumbnail falha — a UI trata com fallback.
 * Não existe (nem deve existir) proxy de vídeo.
 */

/** Thumbnail para o card da galeria (w400). */
export function thumbnailUrl(driveFileId, size = 'w400') {
  return `https://drive.google.com/thumbnail?id=${driveFileId}&sz=${size}`;
}

/** Imagem em alta para o detail view (w1600). */
export function imagemAltaUrl(driveFileId) {
  return thumbnailUrl(driveFileId, 'w1600');
}

/** URL de playback embutido (iframe) para vídeos. */
export function previewUrl(driveFileId) {
  return `https://drive.google.com/file/d/${driveFileId}/preview`;
}

/** Link para abrir o arquivo diretamente no Drive (nova aba). */
export function driveFileUrl(driveFileId) {
  return `https://drive.google.com/file/d/${driveFileId}/view`;
}
