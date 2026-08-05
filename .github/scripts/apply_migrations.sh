#!/usr/bin/env bash
# ============================================================================
# Aplicador de migrations do Supabase (chamado pelo workflow migrations.yml)
# ============================================================================
# - Controle em public._migrations (name primary key, applied_at).
# - Baseline: se a tabela de controle está vazia mas o schema já existe
#   (banco criado à mão pelo SQL Editor, antes da automação), pré-marca como
#   aplicadas as migrations cujo efeito já está no banco — nada não-idempotente
#   roda de novo.
# - Aplica supabase/migrations/*.sql em ordem de nome, pulando as já
#   registradas; registra cada uma após sucesso; para no primeiro erro.
# - Cada migration roda em transação única (--single-transaction): ou aplica
#   inteira, ou nada. Se uma migration futura precisar de comando que não
#   roda em transação (ex.: CREATE INDEX CONCURRENTLY), ajuste aqui.
#
# Requer: SUPABASE_DB_URL no ambiente (connection string URI do Postgres).
# ============================================================================
set -euo pipefail

: "${SUPABASE_DB_URL:?SUPABASE_DB_URL não definido no ambiente}"

MIGRATIONS_DIR="supabase/migrations"

# psql para consultas internas do aplicador: silencioso, sem alinhamento,
# só o valor (-tA), e falhando em qualquer erro SQL.
q() {
  psql "${SUPABASE_DB_URL}" --no-psqlrc --quiet -tA \
    --set ON_ERROR_STOP=1 -c "$1"
}

echo "== Aplicador de migrations =="

# ----------------------------------------------------------------------------
# 1. Tabela de controle
# ----------------------------------------------------------------------------
q "create table if not exists public._migrations (
     name text primary key,
     applied_at timestamptz not null default now()
   );" >/dev/null

# ----------------------------------------------------------------------------
# 2. Baseline para banco pré-existente (tabela de controle vazia)
# ----------------------------------------------------------------------------
registradas=$(q "select count(*) from public._migrations;")
if [ "${registradas}" -eq 0 ]; then
  echo "Tabela _migrations vazia — sondando o schema para detectar baseline..."

  # 001_init.sql → tabela public.ads existe
  q "insert into public._migrations (name)
     select '001_init.sql'
     where to_regclass('public.ads') is not null
     on conflict (name) do nothing;" >/dev/null

  # 002_thumbnails.sql → coluna ads.thumb_base64 existe
  q "insert into public._migrations (name)
     select '002_thumbnails.sql'
     where exists (
       select 1 from information_schema.columns
       where table_schema = 'public'
         and table_name  = 'ads'
         and column_name = 'thumb_base64'
     )
     on conflict (name) do nothing;" >/dev/null

  # 003_estrutura_roteiro.sql → coluna ads.estrutura_roteiro existe
  q "insert into public._migrations (name)
     select '003_estrutura_roteiro.sql'
     where exists (
       select 1 from information_schema.columns
       where table_schema = 'public'
         and table_name  = 'ads'
         and column_name = 'estrutura_roteiro'
     )
     on conflict (name) do nothing;" >/dev/null

  baseline=$(q "select count(*) from public._migrations;")
  echo "Baseline: ${baseline} migration(s) pré-marcadas como já aplicadas."
fi

# ----------------------------------------------------------------------------
# 3. Aplicar as pendentes, em ordem de nome de arquivo
# ----------------------------------------------------------------------------
aplicadas=0
puladas=0

shopt -s nullglob
arquivos=("${MIGRATIONS_DIR}"/*.sql)
if [ "${#arquivos[@]}" -eq 0 ]; then
  echo "Nenhum arquivo .sql em ${MIGRATIONS_DIR}/ — nada a fazer."
  exit 0
fi

for arquivo in "${arquivos[@]}"; do
  nome=$(basename "${arquivo}")
  # Literal SQL seguro: dobra aspas simples do nome do arquivo. (Os nomes vêm
  # do próprio repositório, mas nenhum nome deve conseguir quebrar o SQL.)
  nome_sql=${nome//\'/\'\'}

  ja_aplicada=$(q "select count(*) from public._migrations where name = '${nome_sql}';")
  if [ "${ja_aplicada}" -ne 0 ]; then
    echo "— ${nome}: já aplicada, pulando."
    puladas=$((puladas + 1))
    continue
  fi

  echo "→ Aplicando ${nome}..."
  if ! psql "${SUPABASE_DB_URL}" --no-psqlrc --quiet \
       --set ON_ERROR_STOP=1 --single-transaction --file "${arquivo}"; then
    echo "::error title=Migration falhou::FALHA ao aplicar ${nome} — execução interrompida (nada dela foi aplicado: transação única). Migrations seguintes NÃO foram executadas. Corrija o SQL e faça novo push, ou aplique manualmente no SQL Editor e registre com: insert into public._migrations (name) values ('${nome_sql}');"
    exit 1
  fi

  q "insert into public._migrations (name) values ('${nome_sql}');" >/dev/null
  aplicadas=$((aplicadas + 1))
  echo "✓ ${nome} aplicada e registrada."
done

echo "== Concluído: ${aplicadas} aplicada(s), ${puladas} pulada(s). =="
