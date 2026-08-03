-- Migration 002 — miniaturas autocontidas.
-- Guarda a miniatura como data URI (base64) para não depender de cookies do
-- Google no navegador. Preenchida pelo Apps Script na ingestão; para os
-- registros antigos, rode backfillThumbnails() no Apps Script uma vez.
-- Como aplicar: cole a linha abaixo no SQL Editor do Supabase e execute.

alter table public.ads add column if not exists thumb_base64 text;
