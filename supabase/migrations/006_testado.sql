-- ============================================================================
-- Migration 006 — campo manual "testado"
-- ============================================================================
-- Controle manual de quais referências já viraram teste próprio: você marca
-- "Testado" no detalhe do anúncio quando a estrutura/hook daquela referência
-- já foi transformada em anúncio nosso e colocada para rodar. O campo é 100%
-- manual (editado no app); a ingestão não o preenche — o default false cobre
-- o INSERT do Apps Script, então o Code.gs NÃO precisa mudar.
--
-- Como aplicar: automático no merge se o secret SUPABASE_DB_URL estiver
-- configurado (workflow migrations.yml); senão, cole este arquivo inteiro no
-- SQL Editor do Supabase e execute.
-- ============================================================================

alter table public.ads
  add column if not exists testado boolean not null default false;

comment on column public.ads.testado is
  'Controle manual: true quando esta referência já virou teste próprio (anúncio nosso rodando a partir dela).';
