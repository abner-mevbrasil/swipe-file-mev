// ============================================================================
// Edge Function: busca-semantica
// ============================================================================
// Recebe POST { q: string, min_similarity?: number }, gera o embedding da
// consulta na API do Gemini e devolve os anúncios mais próximos via RPC
// match_ads (migrations 004/005), cada um com sua `similarity` (similaridade
// de cosseno, 0–1) — o front usa esse número para o corte de relevância e o
// badge de "% afim". O `min_similarity` opcional é só repassado à RPC (piso
// absoluto no banco); o padrão 0 mantém o ajuste do corte no front-end, sem
// precisar de redeploy desta função para calibrar.
//
// Segurança:
//   - JWT obrigatório: a verificação nativa do Supabase (verify_jwt = true,
//     o padrão) rejeita chamadas anônimas antes deste código rodar. Ainda
//     assim conferimos o header, por defesa em profundidade.
//   - O client do Supabase é criado com o Authorization DO PRÓPRIO CHAMADOR
//     (anon key + JWT do usuário), NUNCA com a service_role: assim o RLS da
//     tabela ads se aplica normalmente dentro do match_ads (SECURITY INVOKER).
//   - CORS liberado para qualquer origem: aceitável aqui porque os dados já
//     são protegidos pelo RLS — sem JWT válido, nada é lido.
//
// Deploy (dashboard do Supabase): Edge Functions → Deploy new function →
// nome `busca-semantica` → colar este arquivo. Depois, em Edge Functions →
// Secrets, adicionar GEMINI_API_KEY (a mesma chave usada no Apps Script).
// SUPABASE_URL e SUPABASE_ANON_KEY são injetadas automaticamente pelo runtime.
// ============================================================================

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

// Modelo de embeddings — substitui o modelo anterior, aposentado pelo
// Google em jan/2026. Precisa ser o MESMO usado na ingestão (Apps Script,
// EMBEDDING_MODEL_PADRAO / Script Property EMBEDDING_MODEL): mesmo espaço
// vetorial. Sobrescrevível pelo secret opcional EMBEDDING_MODEL.
const EMBEDDING_MODEL = Deno.env.get('EMBEDDING_MODEL') ?? 'gemini-embedding-001';
// outputDimensionality pedido ao modelo — precisa bater com a coluna
// vector(768) da migration 004 e com EMBEDDING_DIMENSOES do Apps Script.
const EMBEDDING_DIMENSOES = 768;
const GEMINI_EMBED_URL =
  `https://generativelanguage.googleapis.com/v1beta/models/${EMBEDDING_MODEL}:embedContent`;

/**
 * Normalização L2 (norma 1 no resultado). Com outputDimensionality < 3072 o
 * gemini-embedding-001 NÃO devolve o vetor normalizado — a documentação manda
 * re-normalizar vetores truncados. A distância de cosseno do pgvector não
 * exige norma 1, mas normalizamos para seguir a doc e ficar idêntico ao que a
 * ingestão (Apps Script) grava. Vetor de norma zero volta como está.
 */
function normalizarL2(valores: number[]): number[] {
  const norma = Math.sqrt(valores.reduce((soma, v) => soma + v * v, 0));
  if (norma === 0) return valores;
  return valores.map((v) => v / norma);
}

// Cabeçalhos CORS: o front roda em outro domínio (Cloudflare Pages), então o
// navegador faz preflight OPTIONS antes do POST.
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

/** Resposta JSON com os cabeçalhos CORS. */
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req: Request) => {
  // Preflight do navegador.
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: CORS });
  }
  if (req.method !== 'POST') {
    return json({ error: 'Use POST.' }, 405);
  }

  // Defesa em profundidade: o gateway já valida o JWT (verify_jwt = true),
  // mas rejeitamos explicitamente se o header não chegou até aqui.
  const authHeader = req.headers.get('Authorization');
  if (!authHeader) {
    return json({ error: 'Não autenticado.' }, 401);
  }

  let q = '';
  // Piso absoluto de similaridade aplicado NO BANCO (parâmetro min_similarity
  // da RPC). Opcional; 0 = sem piso. O corte fino (relativo ao melhor
  // resultado) fica no front-end, então calibrar não exige redeploy daqui.
  let minSimilarity = 0;
  try {
    const body = await req.json();
    q = typeof body?.q === 'string' ? body.q.trim() : '';
    if (typeof body?.min_similarity === 'number' && Number.isFinite(body.min_similarity)) {
      // Similaridade de cosseno vive em [-1, 1]; clamp evita valores absurdos.
      minSimilarity = Math.min(1, Math.max(-1, body.min_similarity));
    }
  } catch {
    return json({ error: 'Corpo inválido: envie JSON { q: string }.' }, 400);
  }
  if (!q) {
    return json({ error: 'Informe a consulta em { q: string }.' }, 400);
  }

  const geminiKey = Deno.env.get('GEMINI_API_KEY');
  if (!geminiKey) {
    return json({ error: 'GEMINI_API_KEY não configurada nos secrets da função.' }, 500);
  }

  // 1) Embedding da consulta (mesmo modelo usado na ingestão — precisa ser o
  //    mesmo espaço vetorial para a distância de cosseno fazer sentido).
  const embRes = await fetch(GEMINI_EMBED_URL, {
    method: 'POST',
    headers: {
      // Chave no header (nunca na URL), mesmo padrão do Apps Script.
      'x-goog-api-key': geminiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      content: { parts: [{ text: q.slice(0, 8000) }] },
      outputDimensionality: EMBEDDING_DIMENSOES,
    }),
  });
  if (!embRes.ok) {
    const detalhe = (await embRes.text()).slice(0, 300);
    return json(
      { error: `Falha ao gerar o embedding da consulta (${embRes.status}): ${detalhe}` },
      502,
    );
  }
  const embBody = await embRes.json();
  const valores: number[] | undefined = embBody?.embedding?.values;
  if (!Array.isArray(valores) || valores.length === 0) {
    return json({ error: 'Resposta do Gemini sem embedding utilizável.' }, 502);
  }
  // Mesma normalização aplicada na ingestão (ver comentário em normalizarL2).
  const queryEmbedding = normalizarL2(valores);

  // 2) RPC match_ads com a autorização DO CHAMADOR: o client usa a anon key +
  //    o JWT do usuário, então o RLS da tabela ads vale dentro da função SQL.
  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_ANON_KEY')!,
    { global: { headers: { Authorization: authHeader } } },
  );
  const { data, error } = await supabase.rpc('match_ads', {
    query_embedding: queryEmbedding,
    match_count: 24,
    min_similarity: minSimilarity,
  });
  if (error) {
    return json({ error: `match_ads falhou: ${error.message}` }, 500);
  }

  // Remove colunas pesadas/inúteis para o front (o embedding tem 768 floats
  // por linha e o fts é interno do Postgres). A `similarity` (migration 005)
  // passa adiante: o front usa para o corte de relevância e o badge "% afim".
  const ads = (data ?? []).map((linha: Record<string, unknown>) => {
    const { embedding: _e, fts: _f, ...resto } = linha;
    return resto;
  });

  return json({ ads });
});
