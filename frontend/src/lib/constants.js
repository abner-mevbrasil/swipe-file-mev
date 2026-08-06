/**
 * Enums do banco + labels em pt-BR para a UI.
 * A ordem dos arrays é a ordem exibida nos filtros e selects.
 */

export const FUNIL = [
  { value: 'ipa', label: 'IPA' },
  { value: 'cpa', label: 'CPA' },
  { value: 'mvc', label: 'MVC' },
  { value: 'mfo', label: 'MFO' },
  { value: 'referencia_geral', label: 'Referência geral' },
];

export const NIVEL_CONSCIENCIA = [
  { value: 'unaware', label: 'Inconsciente' },
  { value: 'problem_aware', label: 'Consciente do problema' },
  { value: 'solution_aware', label: 'Consciente da solução' },
  { value: 'product_aware', label: 'Consciente do produto' },
  { value: 'most_aware', label: 'Mais consciente' },
];

export const TIPO_HOOK = [
  { value: 'pergunta', label: 'Pergunta' },
  { value: 'afirmacao_polemica', label: 'Afirmação polêmica' },
  { value: 'historia', label: 'História' },
  { value: 'dado', label: 'Dado' },
  { value: 'pattern_interrupt', label: 'Pattern interrupt' },
  { value: 'outro', label: 'Outro' },
];

export const ESTRUTURA = [
  { value: 'pas', label: 'PAS' },
  { value: 'aida', label: 'AIDA' },
  { value: 'depoimento', label: 'Depoimento' },
  { value: 'demonstracao', label: 'Demonstração' },
  { value: 'lista', label: 'Lista' },
  { value: 'outro', label: 'Outro' },
];

export const FORMATO = [
  { value: 'talking_head', label: 'Talking head' },
  { value: 'ugc', label: 'UGC' },
  { value: 'motion', label: 'Motion' },
  { value: 'estatico', label: 'Estático' },
  { value: 'screencast', label: 'Screencast' },
  { value: 'outro', label: 'Outro' },
];

export const ORIGEM = [
  { value: 'externo', label: 'Externo' },
  { value: 'proprio', label: 'Próprio' },
];

export const STATUS_PERFORMANCE = [
  { value: 'winner', label: 'Winner' },
  { value: 'loser', label: 'Loser' },
  { value: 'inconclusivo', label: 'Inconclusivo' },
];

export const COMPATIVEL_TOM_MEV = [
  { value: 'adaptavel', label: 'Adaptável' },
  { value: 'so_estrutura', label: 'Só estrutura' },
  { value: 'incompativel', label: 'Incompatível' },
];

/**
 * Campo booleano `testado` exposto como filtro de 3 estados (Todos / Testados /
 * Não testados). Os values são strings 'true'/'false' de propósito: o filtro
 * genérico da galeria compara com String(ad.testado) no modo semântico e passa
 * o valor cru ao .eq() do PostgREST no modo exato — ambos entendem a string.
 */
export const TESTADO = [
  { value: 'true', label: 'Testados' },
  { value: 'false', label: 'Não testados' },
];

export const PLATAFORMA_ORIGEM = [
  { value: 'instagram', label: 'Instagram' },
  { value: 'facebook', label: 'Facebook' },
  { value: 'tiktok', label: 'TikTok' },
  { value: 'youtube', label: 'YouTube' },
  { value: 'outro', label: 'Outro' },
];

export const PROCESSING_STATUS = [
  { value: 'ok', label: 'OK' },
  { value: 'pending', label: 'Pendente' },
  { value: 'too_large', label: 'Arquivo grande demais' },
  { value: 'gemini_error', label: 'Erro do Gemini' },
];

/** Devolve o label pt-BR de um valor de enum (ou o valor cru como fallback). */
export function labelDe(lista, value) {
  const item = lista.find((i) => i.value === value);
  return item ? item.label : value;
}

/** true quando por_que_salvei está efetivamente vazio (badge "sem anotação"). */
export function semAnotacao(ad) {
  return !ad.por_que_salvei || !ad.por_que_salvei.trim();
}
