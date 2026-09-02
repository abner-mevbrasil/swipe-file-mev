/**
 * ============================================================================
 * Nuvem de Palavras — Fase 2: análise de padrões
 * ============================================================================
 *
 * Arquivo autocontido (colar como arquivo NOVO no mesmo projeto Apps Script
 * do Code.gs, junto com apps-script/YouTubeIngest.gs — sem alterar nenhum
 * dos dois). Reaproveita as MESMAS Script Properties da Fase 1
 * (GEMINI_API_KEY, SUPABASE_URL, SUPABASE_SERVICE_KEY, GEMINI_MODEL,
 * EMBEDDING_MODEL) e não precisa de nenhuma propriedade nova nem de nenhum
 * serviço avançado — só UrlFetchApp, PropertiesService, LockService e
 * ScriptApp. Duplica os pequenos helpers de REST/Gemini que precisa (sufixo
 * "YTA", de "YouTube Análise") para não colidir com nomes do Code.gs nem do
 * YouTubeIngest.gs, que dividem o mesmo escopo global do projeto Apps Script.
 *
 * O trabalho PESADO (tokenizar, gerar n-grams, contar ocorrências) roda
 * dentro do Postgres, na função RPC `analisar_videos_pendentes` (migration
 * 010_analise_padroes.sql) — este arquivo só orquestra chamadas REST em
 * loop e cuida da parte que só faz sentido fora do banco: gerar embedding
 * (API do Gemini) e nomear cluster (também Gemini).
 *
 * analisarPadroes() (trigger a cada 30 min) faz 3 etapas, cada uma só
 * rodando se sobrar tempo da anterior (orçamento de execução compartilhado,
 * mesmo padrão do rodarBackfillsOportunistas_ do Code.gs):
 *
 *   1. EXTRAÇÃO: chama o RPC `analisar_videos_pendentes(limite)` em loop até
 *      ele devolver 0 (nada mais pendente) ou faltar pouco tempo para o
 *      orçamento da rodada — o resto fica para a próxima chamada do trigger.
 *      Como o backfill das transcrições da Fase 1 é gradual, esta etapa
 *      acompanha automaticamente: um vídeo entra na fila de análise assim
 *      que `processarTranscricoes()` (Fase 1) termina de transcrevê-lo.
 *
 *   2. CLUSTERIZAÇÃO: busca em `termos_globais` até ~100 termos (n entre 1 e
 *      5 — inclui palavras soltas, não só frases — presentes em pelo menos 3
 *      vídeos distintos) que ainda não têm linha em `cluster_termos`, gera
 *      o embedding de cada um (gemini-embedding-001,
 *      768d, normalizado L2 — mesmo padrão do Code.gs; tenta em LOTE via
 *      batchEmbedContents, caindo para embedContent individual se o lote
 *      falhar por qualquer motivo que não seja cota) e chama o RPC
 *      `atribuir_termo_cluster` para cada um.
 *
 *   3. NOMEAÇÃO: para cada cluster com `nome` NULL e pelo menos 3 termos,
 *      manda a lista de termos do cluster pro Gemini pedindo um nome curto
 *      (2 a 4 palavras, pt-BR) e grava em `clusters.nome`.
 *
 * Cota do Gemini esgotada (HTTP 429) em qualquer etapa: espera 20 s e tenta
 * 1 vez de novo (mesmo padrão do Code.gs/YouTubeIngest.gs); persistindo,
 * encerra SÓ aquela etapa — as outras (e o resto do que sobrou) seguem
 * pendentes para a próxima rodada do trigger, sem perder nada (tudo aqui é
 * idempotente: um termo sem embedding nesta rodada continua candidato na
 * próxima, um vídeo com analisado_em preenchido nunca é reprocessado à toa).
 *
 * configurarGatilhosAnalise(): roda UMA VEZ manualmente para instalar o
 * trigger de 30 min. Idempotente (remove trigger antigo da mesma função
 * antes de criar) — rodar de novo não duplica.
 *
 * Nenhuma chave fica no código. Logs via Logger/console (visíveis em
 * "Execuções" e no Cloud Logging/Stackdriver) — mesmo padrão do Code.gs.
 * ============================================================================
 */

// ---------------------------------------------------------------------------
// Constantes
// ---------------------------------------------------------------------------

var YTA_GEMINI_MODEL_PADRAO = 'gemini-flash-latest';   // mesmo padrão do Code.gs;
                                                        // sobrescrevível pela MESMA
                                                        // Script Property GEMINI_MODEL
var YTA_EMBEDDING_MODEL_PADRAO = 'gemini-embedding-001'; // mesmo padrão do Code.gs;
                                                          // sobrescrevível pela MESMA
                                                          // Script Property EMBEDDING_MODEL
var YTA_EMBEDDING_DIMENSOES = 768;             // igual à coluna vector(768) das migrations
var GEMINI_BASE_YTA = 'https://generativelanguage.googleapis.com';
var YTA_ESPERA_COTA_MS = 20 * 1000;            // mesma espera do Code.gs após um 429
var YTA_LIMITE_EXECUCAO_MS = 5 * 60 * 1000;    // orçamento de execução da rodada
var YTA_MARGEM_EXECUCAO_MS = 60 * 1000;        // para faltando isso, encerra a rodada

var YTA_LOTE_ANALISE = 20;               // vídeos por chamada do RPC analisar_videos_pendentes
var YTA_MIN_QTD_VIDEOS_CLUSTER = 3;      // qtd_videos mínimo em termos_globais p/ virar candidato a cluster (revisão: total_ocorrencias premiava repetição num vídeo só; qtd_videos é a métrica de "repete de verdade")
var YTA_POOL_CANDIDATOS_CLUSTER = 200;   // candidatos buscados em termos_globais antes de excluir os já clusterizados
var YTA_MAX_TERMOS_CLUSTER_RODADA = 100; // no máximo esses termos NOVOS clusterizados por rodada
var YTA_LOTE_EMBEDDING = 20;             // termos por chamada de batchEmbedContents
var YTA_LOTE_JA_CLUSTERIZADOS = 50;      // termos por chamada ao checar cluster_termos (tamanho da URL)

var YTA_LOTE_NOMEACAO = 20;              // clusters (nome NULL) buscados por rodada
var YTA_MIN_QTD_TERMOS_NOMEAR = 3;       // qtd_termos mínimo para um cluster já poder ser nomeado
var YTA_MAX_TERMOS_PROMPT_NOMEACAO = 30; // no máximo esses termos do cluster entram no prompt de nomeação

var YTA_PROMPT_NOMEAR_CLUSTER = [
  'Estes são termos e frases (extraídos de transcrições de vídeos de',
  'marketing/publicidade em português do Brasil) que formam um mesmo grupo',
  'temático, um por linha:',
  '',
  '{TERMOS}',
  '',
  'Dê um NOME CURTO (2 a 4 palavras, em português do Brasil) que resuma o',
  'tema comum desses termos — como o rótulo de uma categoria numa nuvem de',
  'palavras. Responda APENAS com o nome, sem aspas, sem pontuação final,',
  'sem explicação nenhuma.'
].join('\n');

// ---------------------------------------------------------------------------
// Configuração
// ---------------------------------------------------------------------------

function getConfigAnaliseYTA_() {
  var props = PropertiesService.getScriptProperties();
  var obrigatorias = ['GEMINI_API_KEY', 'SUPABASE_URL', 'SUPABASE_SERVICE_KEY'];
  var cfg = {};
  var faltando = [];
  obrigatorias.forEach(function (k) {
    var v = props.getProperty(k);
    if (!v) faltando.push(k);
    cfg[k] = v;
  });
  if (faltando.length) {
    throw new Error('Script Properties faltando: ' + faltando.join(', ') +
      '. Configure em Configurações do projeto → Propriedades do script (as mesmas usadas pelo Code.gs).');
  }
  cfg.SUPABASE_URL = cfg.SUPABASE_URL.replace(/\/+$/, '');
  // Propriedades OPCIONAIS — mesmas do Code.gs, nenhuma nova.
  cfg.GEMINI_MODEL = props.getProperty('GEMINI_MODEL') || YTA_GEMINI_MODEL_PADRAO;
  cfg.EMBEDDING_MODEL = props.getProperty('EMBEDDING_MODEL') || YTA_EMBEDDING_MODEL_PADRAO;
  return cfg;
}

/**
 * Rode UMA VEZ manualmente para instalar o trigger desta análise. Remove
 * trigger antigo da MESMA função antes de criar — rodar de novo não
 * duplica (mesmo padrão do configurarGatilhosYouTube() da Fase 1).
 */
function configurarGatilhosAnalise() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'analisarPadroes') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('analisarPadroes').timeBased().everyMinutes(30).create();
  Logger.log('Trigger instalado: analisarPadroes a cada 30 min.');
}

// ---------------------------------------------------------------------------
// analisarPadroes() — orquestra as 3 etapas dentro do orçamento da rodada
// ---------------------------------------------------------------------------

/**
 * Ponto de entrada do trigger de 30 min. Usa LockService para não deixar
 * duas execuções (trigger sobreposto, ou execução manual em cima do
 * trigger) rodarem juntas — mesmo padrão do processarTranscricoes() da
 * Fase 1.
 */
function analisarPadroes() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(0)) {
    Logger.log('analisarPadroes já está em execução em outra instância — pulando esta rodada.');
    return;
  }
  try {
    var inicio = Date.now();
    var prazo = inicio + YTA_LIMITE_EXECUCAO_MS - YTA_MARGEM_EXECUCAO_MS;
    var cfg = getConfigAnaliseYTA_();

    var videosProcessados = rodarExtracaoTermosYTA_(cfg, prazo);
    Logger.log('Extração de termos: %s vídeo(s) processado(s) nesta rodada.', String(videosProcessados));

    if (Date.now() < prazo) {
      rodarClusterizacaoYTA_(cfg, prazo);
    } else {
      Logger.log('Sem tempo restante para a etapa de clusterização nesta rodada; fica para a próxima.');
    }

    if (Date.now() < prazo) {
      rodarNomeacaoClustersYTA_(cfg, prazo);
    } else {
      Logger.log('Sem tempo restante para a etapa de nomeação de clusters nesta rodada; fica para a próxima.');
    }
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------------------
// Etapa 1 — extração de termos (RPC analisar_videos_pendentes em loop)
// ---------------------------------------------------------------------------

/**
 * Chama analisar_videos_pendentes(YTA_LOTE_ANALISE) repetidamente até ele
 * devolver 0 (nada mais pendente) ou faltar pouco para o prazo da rodada —
 * o restante fica pendente (analisado_em continua NULL) para a próxima
 * chamada do trigger, sem duplicar trabalho (a função SQL já é idempotente
 * por vídeo).
 */
function rodarExtracaoTermosYTA_(cfg, prazo) {
  var totalProcessados = 0;
  while (Date.now() < prazo) {
    var processados = chamarRpcAnalisarPendentesYTA_(cfg, YTA_LOTE_ANALISE);
    totalProcessados += processados;
    if (processados === 0) break; // nada mais pendente agora
  }
  return totalProcessados;
}

function chamarRpcAnalisarPendentesYTA_(cfg, limite) {
  var res = UrlFetchApp.fetch(
    cfg.SUPABASE_URL + '/rest/v1/rpc/analisar_videos_pendentes', {
      method: 'post',
      contentType: 'application/json',
      headers: supabaseHeadersYTA_(cfg),
      payload: JSON.stringify({ limite: limite }),
      muteHttpExceptions: true
    });
  if (res.getResponseCode() >= 300) {
    throw new Error('Supabase RPC analisar_videos_pendentes falhou (' + res.getResponseCode() + '): ' + res.getContentText());
  }
  return Number(JSON.parse(res.getContentText())) || 0;
}

// ---------------------------------------------------------------------------
// Etapa 2 — clusterização (embedding + RPC atribuir_termo_cluster)
// ---------------------------------------------------------------------------

/**
 * Busca os termos mais frequentes de termos_globais que ainda não têm
 * cluster, gera embedding de cada um e chama atribuir_termo_cluster.
 * Verifica o prazo antes de cada lote de embeddings — parando no meio, os
 * termos restantes simplesmente continuam sem linha em cluster_termos e
 * voltam a ser candidatos na próxima rodada (sem bookkeeping extra).
 */
function rodarClusterizacaoYTA_(cfg, prazo) {
  var candidatos = buscarTermosCandidatosClusterYTA_(cfg, YTA_POOL_CANDIDATOS_CLUSTER);
  if (!candidatos.length) {
    Logger.log('Clusterização: nenhum termo candidato em termos_globais (presente em >= %s vídeo(s)).', String(YTA_MIN_QTD_VIDEOS_CLUSTER));
    return;
  }

  var jaClusterizados = buscarTermosJaClusterizadosYTA_(cfg, candidatos.map(function (c) { return c.termo; }));
  var novos = candidatos
    .filter(function (c) { return !jaClusterizados[c.termo]; })
    .slice(0, YTA_MAX_TERMOS_CLUSTER_RODADA)
    .map(function (c) { return c.termo; });

  if (!novos.length) {
    Logger.log('Clusterização: todos os %s candidato(s) já estão em algum cluster.', String(candidatos.length));
    return;
  }
  Logger.log('Clusterização: %s termo(s) novo(s) para atribuir a um cluster.', String(novos.length));

  var atribuidos = 0;
  for (var i = 0; i < novos.length && Date.now() < prazo; i += YTA_LOTE_EMBEDDING) {
    var lote = novos.slice(i, i + YTA_LOTE_EMBEDDING);
    var embeddings;
    try {
      embeddings = gerarEmbeddingsLoteYTA_(cfg, lote);
    } catch (e) {
      if (e && e.cotaEsgotada) {
        Logger.log('Cota de embeddings atingida (429) na clusterização; encerrando a etapa nesta rodada.');
        break;
      }
      Logger.log('Falha ao gerar embeddings do lote (%s termo(s)): %s — pulando o lote.', String(lote.length), e.message);
      continue;
    }
    for (var j = 0; j < lote.length; j++) {
      if (!embeddings[j]) continue; // sem embedding: continua candidato na próxima rodada
      try {
        atribuirTermoClusterYTA_(cfg, lote[j], embeddings[j]);
        atribuidos++;
      } catch (e) {
        Logger.log('Falha ao atribuir cluster para "%s": %s', lote[j], e.message);
      }
    }
  }
  Logger.log('Clusterização: %s termo(s) atribuído(s) a um cluster nesta rodada.', String(atribuidos));
}

/**
 * Até `limite` termos de termos_globais (n 1..5 — inclui palavras soltas,
 * não só frases; ver revisão: com n>=2 uma palavra sozinha nunca ganhava
 * cluster, o que matava o cruzamento Nuvem×Acervo no modo padrão para
 * qualquer busca de 1 palavra — >= YTA_MIN_QTD_VIDEOS_CLUSTER vídeos
 * distintos), mais presentes primeiro. qtd_videos no lugar de
 * total_ocorrencias: total_ocorrencias premia um termo repetido várias vezes
 * NUM SÓ vídeo, não um termo que repete de verdade pelo canal.
 */
function buscarTermosCandidatosClusterYTA_(cfg, limite) {
  var url = cfg.SUPABASE_URL + '/rest/v1/termos_globais?select=termo,n,qtd_videos' +
    '&n=gte.1&n=lte.5&qtd_videos=gte.' + String(YTA_MIN_QTD_VIDEOS_CLUSTER) +
    '&order=qtd_videos.desc&limit=' + String(limite);
  var res = UrlFetchApp.fetch(url, { headers: supabaseHeadersYTA_(cfg), muteHttpExceptions: true });
  if (res.getResponseCode() >= 300) {
    throw new Error('Supabase GET (termos_globais) falhou (' + res.getResponseCode() + '): ' + res.getContentText());
  }
  return JSON.parse(res.getContentText());
}

/**
 * Devolve um mapa termo → true para os termos (dentre os passados) que já
 * têm linha em cluster_termos. Em lotes de YTA_LOTE_JA_CLUSTERIZADOS para
 * não estourar o tamanho da URL do filtro `in.()`.
 */
function buscarTermosJaClusterizadosYTA_(cfg, termos) {
  var jaClusterizados = {};
  for (var i = 0; i < termos.length; i += YTA_LOTE_JA_CLUSTERIZADOS) {
    var lote = termos.slice(i, i + YTA_LOTE_JA_CLUSTERIZADOS);
    var csv = lote.map(codificarValorInFilterYTA_).join(',');
    var url = cfg.SUPABASE_URL + '/rest/v1/cluster_termos?select=termo&termo=in.(' + encodeURIComponent(csv) + ')';
    var res = UrlFetchApp.fetch(url, { headers: supabaseHeadersYTA_(cfg), muteHttpExceptions: true });
    if (res.getResponseCode() >= 300) {
      throw new Error('Supabase GET (cluster_termos) falhou (' + res.getResponseCode() + '): ' + res.getContentText());
    }
    JSON.parse(res.getContentText()).forEach(function (row) { jaClusterizados[row.termo] = true; });
  }
  return jaClusterizados;
}

/** Aspas duplas ao redor do valor (sintaxe do filtro in.() do PostgREST p/ valores com espaço/vírgula); "" escapa aspa literal. */
function codificarValorInFilterYTA_(valor) {
  return '"' + String(valor).replace(/"/g, '""') + '"';
}

function atribuirTermoClusterYTA_(cfg, termo, embeddingJson) {
  var res = UrlFetchApp.fetch(
    cfg.SUPABASE_URL + '/rest/v1/rpc/atribuir_termo_cluster', {
      method: 'post',
      contentType: 'application/json',
      headers: supabaseHeadersYTA_(cfg),
      payload: JSON.stringify({ p_termo: termo, p_embedding: embeddingJson }),
      muteHttpExceptions: true
    });
  if (res.getResponseCode() >= 300) {
    throw new Error('Supabase RPC atribuir_termo_cluster falhou (' + res.getResponseCode() + '): ' + res.getContentText());
  }
}

// ---------------------------------------------------------------------------
// Embeddings (gemini-embedding-001, 768d, normalizado L2 — padrão do Code.gs)
// ---------------------------------------------------------------------------

/**
 * Gera o embedding de cada texto do lote. Tenta 1 chamada de
 * batchEmbedContents primeiro (mais barato em requisições); se falhar por
 * qualquer motivo que NÃO seja cota (ex.: formato de resposta inesperado),
 * cai para embedContent individual — o mesmo caminho, já comprovado no
 * Code.gs, um por um. Cota esgotada (429) sobe para quem chamou (a etapa de
 * clusterização decide encerrar a rodada).
 *
 * Devolve um array na MESMA ordem de `textos`, cada posição com a string
 * JSON do vetor normalizado ("[0.1,0.2,...]" — formato aceito pelo
 * PostgREST para parâmetro vector) ou null se aquele texto específico não
 * gerou embedding utilizável.
 */
function gerarEmbeddingsLoteYTA_(cfg, textos) {
  try {
    return chamarGeminiEmbeddingLoteComRetryYTA_(cfg, textos);
  } catch (e) {
    if (e && e.cotaEsgotada) throw e;
    Logger.log('batchEmbedContents falhou (%s) — caindo para embedContent individual.', e.message);
    return textos.map(function (texto) {
      try {
        return gerarEmbeddingIndividualComRetryYTA_(cfg, texto);
      } catch (e2) {
        if (e2 && e2.cotaEsgotada) throw e2; // propaga p/ a etapa encerrar a rodada
        Logger.log('Embedding individual falhou para "%s": %s', texto, e2.message);
        return null;
      }
    });
  }
}

function chamarGeminiEmbeddingLoteComRetryYTA_(cfg, textos) {
  try {
    return chamarGeminiEmbeddingLoteYTA_(cfg, textos);
  } catch (e) {
    if (e && e.cotaEsgotada) {
      Logger.log('Cota de embeddings atingida (429); aguardando %s s para 1 retentativa.', String(YTA_ESPERA_COTA_MS / 1000));
      Utilities.sleep(YTA_ESPERA_COTA_MS);
      return chamarGeminiEmbeddingLoteYTA_(cfg, textos);
    }
    throw e;
  }
}

/** 1 chamada de batchEmbedContents para todo o lote (até YTA_LOTE_EMBEDDING textos). */
function chamarGeminiEmbeddingLoteYTA_(cfg, textos) {
  var requests = textos.map(function (texto) {
    return {
      model: 'models/' + cfg.EMBEDDING_MODEL,
      content: { parts: [{ text: texto }] },
      outputDimensionality: YTA_EMBEDDING_DIMENSOES
    };
  });
  var res = UrlFetchApp.fetch(
    GEMINI_BASE_YTA + '/v1beta/models/' + cfg.EMBEDDING_MODEL + ':batchEmbedContents', {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': cfg.GEMINI_API_KEY }, // chave no header, nunca na URL
      payload: JSON.stringify({ requests: requests }),
      muteHttpExceptions: true
    });
  if (res.getResponseCode() >= 300) {
    lancarErroGeminiYTA_('batchEmbedContents', res);
  }
  var body = JSON.parse(res.getContentText());
  var embeddings = body && body.embeddings;
  if (!embeddings || embeddings.length !== textos.length) {
    throw new Error('batchEmbedContents devolveu ' + (embeddings ? embeddings.length : 0) +
      ' embedding(s) para ' + textos.length + ' texto(s) — formato inesperado.');
  }
  return embeddings.map(function (e) {
    var valores = e && e.values;
    return (valores && valores.length) ? JSON.stringify(normalizarL2YTA_(valores)) : null;
  });
}

function gerarEmbeddingIndividualComRetryYTA_(cfg, texto) {
  try {
    return gerarEmbeddingIndividualYTA_(cfg, texto);
  } catch (e) {
    if (e && e.cotaEsgotada) {
      Logger.log('Cota de embeddings atingida (429); aguardando %s s para 1 retentativa.', String(YTA_ESPERA_COTA_MS / 1000));
      Utilities.sleep(YTA_ESPERA_COTA_MS);
      return gerarEmbeddingIndividualYTA_(cfg, texto);
    }
    throw e;
  }
}

/** Mesma chamada embedContent do Code.gs (gerarEmbedding_), com nome próprio p/ não colidir. */
function gerarEmbeddingIndividualYTA_(cfg, texto) {
  var res = UrlFetchApp.fetch(
    GEMINI_BASE_YTA + '/v1beta/models/' + cfg.EMBEDDING_MODEL + ':embedContent', {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': cfg.GEMINI_API_KEY },
      payload: JSON.stringify({
        content: { parts: [{ text: texto }] },
        outputDimensionality: YTA_EMBEDDING_DIMENSOES
      }),
      muteHttpExceptions: true
    });
  if (res.getResponseCode() >= 300) {
    lancarErroGeminiYTA_('embedContent', res);
  }
  var body = JSON.parse(res.getContentText());
  var valores = body && body.embedding && body.embedding.values;
  return (valores && valores.length) ? JSON.stringify(normalizarL2YTA_(valores)) : null;
}

/** Normalização L2 — mesmo contrato de normalizarL2_() no Code.gs. */
function normalizarL2YTA_(valores) {
  var somaQuadrados = 0;
  for (var i = 0; i < valores.length; i++) {
    somaQuadrados += valores[i] * valores[i];
  }
  var norma = Math.sqrt(somaQuadrados);
  if (norma === 0) return valores;
  return valores.map(function (v) { return v / norma; });
}

// ---------------------------------------------------------------------------
// Etapa 3 — nomeação dos clusters (Gemini generateContent, texto curto)
// ---------------------------------------------------------------------------

/**
 * Nomeia até YTA_LOTE_NOMEACAO clusters com nome NULL e qtd_termos >= 3.
 * Verifica o prazo antes de cada cluster — os restantes ficam para a
 * próxima rodada (continuam com nome NULL, a busca os acha de novo).
 */
function rodarNomeacaoClustersYTA_(cfg, prazo) {
  var clusters = buscarClustersParaNomearYTA_(cfg, YTA_LOTE_NOMEACAO);
  if (!clusters.length) {
    Logger.log('Nomeação de clusters: nenhum cluster pendente (nome NULL e >= %s termos).', String(YTA_MIN_QTD_TERMOS_NOMEAR));
    return;
  }

  var nomeados = 0;
  for (var i = 0; i < clusters.length; i++) {
    if (Date.now() >= prazo) {
      Logger.log('Nomeação de clusters: sem tempo restante nesta rodada; o restante fica para a próxima.');
      break;
    }
    var cluster = clusters[i];
    var termos = buscarTermosDoClusterYTA_(cfg, cluster.id);
    if (!termos.length) continue; // não deveria acontecer (qtd_termos >= 3), mas não trava o lote

    var nome;
    try {
      nome = nomearClusterComRetryYTA_(cfg, termos);
    } catch (e) {
      if (e && e.cotaEsgotada) {
        Logger.log('Cota do Gemini atingida (429) nomeando clusters; encerrando a etapa nesta rodada.');
        break;
      }
      Logger.log('Falha ao nomear cluster %s: %s', String(cluster.id), e.message);
      continue;
    }
    if (!nome) continue;

    patchClusterNomeYTA_(cfg, cluster.id, nome);
    nomeados++;
  }
  Logger.log('Nomeação de clusters: %s cluster(s) nomeado(s) nesta rodada.', String(nomeados));
}

function buscarClustersParaNomearYTA_(cfg, limite) {
  var url = cfg.SUPABASE_URL + '/rest/v1/clusters?select=id&nome=is.null&qtd_termos=gte.' +
    String(YTA_MIN_QTD_TERMOS_NOMEAR) + '&order=qtd_termos.desc&limit=' + String(limite);
  var res = UrlFetchApp.fetch(url, { headers: supabaseHeadersYTA_(cfg), muteHttpExceptions: true });
  if (res.getResponseCode() >= 300) {
    throw new Error('Supabase GET (clusters a nomear) falhou (' + res.getResponseCode() + '): ' + res.getContentText());
  }
  return JSON.parse(res.getContentText());
}

function buscarTermosDoClusterYTA_(cfg, clusterId) {
  var url = cfg.SUPABASE_URL + '/rest/v1/cluster_termos?select=termo&cluster_id=eq.' +
    encodeURIComponent(clusterId) + '&order=criado_em.asc&limit=' + String(YTA_MAX_TERMOS_PROMPT_NOMEACAO);
  var res = UrlFetchApp.fetch(url, { headers: supabaseHeadersYTA_(cfg), muteHttpExceptions: true });
  if (res.getResponseCode() >= 300) {
    throw new Error('Supabase GET (cluster_termos p/ nomear) falhou (' + res.getResponseCode() + '): ' + res.getContentText());
  }
  return JSON.parse(res.getContentText()).map(function (row) { return row.termo; });
}

function nomearClusterComRetryYTA_(cfg, termos) {
  try {
    return chamarGeminiNomeacaoYTA_(cfg, termos);
  } catch (e) {
    if (e && e.cotaEsgotada) {
      Logger.log('Cota do Gemini atingida (429) nomeando cluster; aguardando %s s para 1 retentativa.', String(YTA_ESPERA_COTA_MS / 1000));
      Utilities.sleep(YTA_ESPERA_COTA_MS);
      return chamarGeminiNomeacaoYTA_(cfg, termos);
    }
    throw e;
  }
}

function chamarGeminiNomeacaoYTA_(cfg, termos) {
  var prompt = YTA_PROMPT_NOMEAR_CLUSTER.replace('{TERMOS}', termos.join('\n'));
  var res = UrlFetchApp.fetch(
    GEMINI_BASE_YTA + '/v1beta/models/' + cfg.GEMINI_MODEL + ':generateContent', {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': cfg.GEMINI_API_KEY },
      payload: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.3 }
      }),
      muteHttpExceptions: true
    });
  if (res.getResponseCode() >= 300) {
    lancarErroGeminiYTA_('generateContent (nomear cluster)', res);
  }
  var body = JSON.parse(res.getContentText());
  var texto = body && body.candidates && body.candidates[0] &&
    body.candidates[0].content && body.candidates[0].content.parts &&
    body.candidates[0].content.parts[0] && body.candidates[0].content.parts[0].text;
  return texto ? limparNomeClusterYTA_(texto) : null;
}

/**
 * Tira aspas (retas ou tipográficas) e pontuação final que o modelo às
 * vezes devolve mesmo pedindo só o nome — numa ORDEM que cobre o caso comum
 * de vir os dois juntos (ex.: '"Prova Social".'): primeiro tira aspas do
 * início, depois pontuação/aspas do FIM juntas num só padrão (senão
 * '“Roteiro”.' perderia só o ponto e ficaria com um ” sobrando). Trunca por
 * segurança.
 */
function limparNomeClusterYTA_(texto) {
  var nome = String(texto)
    .replace(/^[\s"'“”]+/, '')
    .replace(/[\s"'“”.]+$/, '')
    .trim();
  return nome ? nome.slice(0, 80) : null;
}

function patchClusterNomeYTA_(cfg, clusterId, nome) {
  var headers = supabaseHeadersYTA_(cfg);
  headers.Prefer = 'return=minimal';
  var res = UrlFetchApp.fetch(
    cfg.SUPABASE_URL + '/rest/v1/clusters?id=eq.' + encodeURIComponent(clusterId), {
      method: 'patch',
      contentType: 'application/json',
      headers: headers,
      payload: JSON.stringify({ nome: nome }),
      muteHttpExceptions: true
    });
  if (res.getResponseCode() >= 300) {
    throw new Error('Supabase PATCH (clusters.nome) falhou (' + res.getResponseCode() + '): ' + res.getContentText());
  }
}

// ---------------------------------------------------------------------------
// Supabase REST (service_role — as duas RPCs desta fase exigem service_role;
// as tabelas ignoram RLS por padrão com esta chave também)
// ---------------------------------------------------------------------------

function supabaseHeadersYTA_(cfg) {
  return {
    apikey: cfg.SUPABASE_SERVICE_KEY,
    Authorization: 'Bearer ' + cfg.SUPABASE_SERVICE_KEY
  };
}

/** Mesmo contrato de lancarErroGemini_ (Code.gs) e lancarErroGeminiYT_ (Fase 1): cotaEsgotada em 429/RESOURCE_EXHAUSTED. */
function lancarErroGeminiYTA_(etapa, res) {
  var code = res.getResponseCode();
  var body = res.getContentText() || '';
  var err = new Error(etapa + ' falhou (' + code + '): ' + body.slice(0, 500));
  if (code === 429 || body.indexOf('RESOURCE_EXHAUSTED') !== -1) {
    err.cotaEsgotada = true;
  }
  throw err;
}
