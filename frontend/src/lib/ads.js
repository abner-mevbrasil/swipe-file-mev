import { supabase } from './supabase';

/**
 * Atualiza campos manuais de um ad e devolve a linha atualizada.
 * Strings vazias viram null (mantém a semântica de "sem anotação").
 */
export async function atualizarAd(id, patch) {
  const limpo = {};
  for (const [campo, valor] of Object.entries(patch)) {
    limpo[campo] = typeof valor === 'string' && valor.trim() === '' ? null : valor;
  }
  const { data, error } = await supabase
    .from('ads')
    .update(limpo)
    .eq('id', id)
    .select()
    .single();
  if (error) throw new Error(error.message);
  return data;
}

/** Data de hoje no formato date do Postgres (YYYY-MM-DD, fuso local). */
export function hojeISO() {
  const d = new Date();
  const mes = String(d.getMonth() + 1).padStart(2, '0');
  const dia = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mes}-${dia}`;
}
