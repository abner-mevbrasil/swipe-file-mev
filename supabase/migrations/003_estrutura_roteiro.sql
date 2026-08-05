-- Migration 003 — estrutura do roteiro como template reutilizável.
-- Guarda o roteiro do anúncio reescrito como template: a mesma sequência de
-- beats, mas com tudo que é específico (marca, produto, números, promessas)
-- trocado por placeholders descritivos entre colchetes, ex.:
-- "[PERGUNTA provocativa sobre a DOR do público]... [CTA com urgência]".
-- Preenchida pelo Apps Script na ingestão; para os registros antigos, rode
-- backfillEstruturas() no Apps Script (veja apps-script/README.md).
-- Como aplicar: cole a linha abaixo no SQL Editor do Supabase e execute.

alter table public.ads add column if not exists estrutura_roteiro text;
