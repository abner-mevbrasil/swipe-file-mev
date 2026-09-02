/**
 * ============================================================================
 * Nuvem de Palavras — Fase 1: ingestão de vídeos do YouTube
 * ============================================================================
 *
 * Arquivo autocontido (colar como arquivo NOVO no mesmo projeto Apps Script
 * do Code.gs, sem alterar o Code.gs). Ele NÃO chama funções do Code.gs — só
 * reaproveita as MESMAS Script Properties (SUPABASE_URL, SUPABASE_SERVICE_KEY,
 * GEMINI_API_KEY, GEMINI_MODEL) e duplica de propósito os pequenos helpers de
 * REST/Gemini que precisa (com nomes próprios, sufixo "YT"), para poder ser
 * lido e mantido independentemente do pipeline de anúncios.
 *
 * Fluxo:
 *   1. varrerCanal() (trigger a cada 6h): resolve o canal pelo handle,
 *      pagina TODOS os vídeos da playlist de uploads, busca a duração de
 *      cada um e faz UPSERT no Supabase (tabela `videos`) só dos campos de
 *      METADADOS (youtube_id, titulo, publicado_em, duracao_segundos) — o
 *      upsert nunca sobrescreve transcricao/status_transcricao/
 *      fonte_transcricao de um vídeo já processado (esses campos não entram
 *      no payload do upsert).
 *
 *   2. processarTranscricoes() (trigger a cada 30 min): pega os vídeos
 *      pendentes (mais recentes primeiro) e, para cada um, dentro do
 *      orçamento diário de minutos e do limite de execução do Apps Script:
 *        a. Tenta a legenda MANUAL em pt (YouTube Captions API) — não gasta
 *           orçamento nem chama o Gemini.
 *        b. Sem legenda manual utilizável (comum em contas de marca, onde o
 *           download de legenda costuma dar 403): cai para o GEMINI, que
 *           assiste ao vídeo direto pela URL do YouTube e devolve a
 *           transcrição verbatim em trechos com timestamp. Debita a duração
 *           do vídeo do orçamento diário (só o caminho do Gemini gasta
 *           orçamento).
 *        c. Grava `videos.transcricao` (texto completo) + os trechos em
 *           `video_trechos` + status 'concluida' e a fonte usada. Vídeo sem
 *           fala identificável → 'sem_transcricao'. Erro PERMANENTE em
 *           qualquer etapa → 'erro' + `erro_transcricao`, SEM travar o
 *           restante do lote. Erro TRANSITÓRIO do Gemini (cota 429 ou
 *           instabilidade 5xx/UNAVAILABLE) que persista após a única
 *           retentativa de 20 s → o vídeo volta a 'pendente' e é PULADO
 *           (a rodada segue para o próximo — mesmo padrão do Code.gs, para
 *           um vídeo com erro determinístico não travar a fila); só
 *           YT_MAX_TRANSITORIOS_CONSECUTIVOS vídeos SEGUIDOS falhando de
 *           forma transitória encerram a rodada (indisponibilidade geral).
 *           Cada vídeo carrega um contador persistente de rodadas
 *           transitórias (Script Property "yt_transient:<id>"): ao atingir
 *           YT_MAX_RODADAS_TRANSITORIAS, o erro vira permanente e o vídeo
 *           é marcado com status 'erro' (visível em erro_transcricao).
 *      Usa LockService para não deixar duas execuções do trigger rodarem
 *      juntas. Para quando faltar menos de 60 s para os 5 min de orçamento
 *      de execução — o restante fica para a próxima rodada (30 min depois).
 *
 *   3. configurarGatilhosYouTube(): roda UMA VEZ manualmente para instalar
 *      os dois triggers acima. Idempotente (remove triggers antigos das
 *      mesmas funções antes de criar, no mesmo padrão do setupTrigger() do
 *      Code.gs) — rodar de novo não duplica.
 *
 * Pré-requisito: adicionar o serviço avançado "YouTube Data API v3"
 * (Serviços → + → YouTube Data API v3) no projeto Apps Script — veja o
 * README (seção "Nuvem de Palavras — Fase 1").
 *
 * Configuração — Script Properties (Configurações do projeto → Propriedades):
 *   GEMINI_API_KEY          (já existe para o Code.gs) chave da API Gemini
 *   SUPABASE_URL            (já existe) ex.: https://xxxx.supabase.co
 *   SUPABASE_SERVICE_KEY    (já existe) service_role key do Supabase
 *   GEMINI_MODEL             (opcional, já existe) mesmo modelo do Code.gs
 *   YOUTUBE_CHANNEL_HANDLE   (opcional) handle do canal, sem "@"; padrão
 *                            'mevbrasil' (YT_HANDLE_PADRAO abaixo)
 *   YT_DAILY_BUDGET_MIN      (opcional) minutos de VÍDEO transcritos via
 *                            Gemini por dia UTC; padrão 460
 *                            (YT_DAILY_BUDGET_MIN_PADRAO abaixo)
 *
 * Nenhuma chave fica no código. Logs via Logger/console (visíveis em
 * "Execuções" e no Cloud Logging/Stackdriver) — mesmo padrão do Code.gs.
 * ============================================================================
 */

// ---------------------------------------------------------------------------
// Constantes
// ---------------------------------------------------------------------------

var YT_GEMINI_MODEL_PADRAO = 'gemini-flash-latest'; // mesmo padrão do Code.gs;
                                                    // sobrescrevível pela MESMA
                                                    // Script Property GEMINI_MODEL
var YT_HANDLE_PADRAO = 'mevbrasil';           // sobrescrevível por YOUTUBE_CHANNEL_HANDLE
var YT_DAILY_BUDGET_MIN_PADRAO = 460;         // minutos de vídeo/dia UTC transcritos
                                              // via Gemini; sobrescrevível por
                                              // YT_DAILY_BUDGET_MIN
var GEMINI_BASE_YT = 'https://generativelanguage.googleapis.com';
var YT_ESPERA_TRANSITORIA_MS = 20 * 1000;     // mesma espera do Code.gs após um erro
                                              // transitório do Gemini (429 de cota ou
                                              // 5xx/UNAVAILABLE de instabilidade)
var YT_MAX_TRANSITORIOS_CONSECUTIVOS = 2;     // vídeos SEGUIDOS falhando de forma
                                              // transitória na mesma rodada para
                                              // concluir indisponibilidade GERAL do
                                              // Gemini e encerrar a rodada; abaixo
                                              // disso o vídeo é só pulado
var YT_MAX_RODADAS_TRANSITORIAS = 4;          // rodadas em que UM MESMO vídeo pode
                                              // falhar de forma transitória antes de
                                              // o erro virar permanente (status
                                              // 'erro') — sem isso, um vídeo com 500
                                              // determinístico reciclaria em
                                              // 'pendente' para sempre
var YT_PROP_TRANSITORIO_PREFIXO = 'yt_transient:'; // prefixo da Script Property que
                                                   // guarda, por vídeo
                                                   // ("yt_transient:<id>"), o nº de
                                                   // rodadas com erro transitório
var YT_LIMITE_EXECUCAO_MS = 5 * 60 * 1000;    // orçamento de execução da rodada
var YT_MARGEM_EXECUCAO_MS = 60 * 1000;        // para faltando isso, encerra a rodada
var YT_LOTE_PENDENTES = 30;                   // vídeos pendentes buscados por rodada
                                              // de processarTranscricoes()
var YT_LOTE_UPSERT_METADADOS = 100;           // tamanho do lote de upsert de metadados
var YT_STALE_TRANSCREVENDO_MS = 10 * 60 * 1000; // acima disso, um vídeo travado em
                                                // 'transcrevendo' (execução morta no
                                                // meio) volta a ser elegível

// ---------------------------------------------------------------------------
// Configuração
// ---------------------------------------------------------------------------

function getConfigYouTube_() {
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
  // Propriedades OPCIONAIS.
  cfg.GEMINI_MODEL = props.getProperty('GEMINI_MODEL') || YT_GEMINI_MODEL_PADRAO;
  cfg.YOUTUBE_CHANNEL_HANDLE = (props.getProperty('YOUTUBE_CHANNEL_HANDLE') || YT_HANDLE_PADRAO)
    .replace(/^@/, '').trim();
  var orcamentoProp = parseInt(props.getProperty('YT_DAILY_BUDGET_MIN'), 10);
  cfg.YT_DAILY_BUDGET_MIN = (isNaN(orcamentoProp) || orcamentoProp <= 0)
    ? YT_DAILY_BUDGET_MIN_PADRAO
    : orcamentoProp;
  return cfg;
}

/**
 * Rode UMA VEZ manualmente para instalar os dois triggers desta ingestão.
 * Remove triggers antigos das MESMAS funções antes de criar — rodar de novo
 * não duplica (mesmo padrão do setupTrigger() do Code.gs).
 */
function configurarGatilhosYouTube() {
  ['varrerCanal', 'processarTranscricoes'].forEach(function (nomeFuncao) {
    ScriptApp.getProjectTriggers().forEach(function (t) {
      if (t.getHandlerFunction() === nomeFuncao) ScriptApp.deleteTrigger(t);
    });
  });
  ScriptApp.newTrigger('varrerCanal').timeBased().everyHours(6).create();
  ScriptApp.newTrigger('processarTranscricoes').timeBased().everyMinutes(30).create();
  Logger.log('Triggers instalados: varrerCanal a cada 6 h, processarTranscricoes a cada 30 min.');
}

// ---------------------------------------------------------------------------
// varrerCanal() — descoberta de vídeos + upsert de metadados
// ---------------------------------------------------------------------------

/**
 * Varre o canal inteiro (via serviço avançado YouTube) e faz upsert dos
 * metadados de cada vídeo no Supabase. Idempotente: pode rodar quantas vezes
 * quiser, inclusive manualmente para popular o acervo pela primeira vez —
 * o upsert (on_conflict=youtube_id) só grava campos de METADADOS, nunca
 * transcricao/status_transcricao/fonte_transcricao de um vídeo já
 * processado (esses campos simplesmente não entram no payload).
 */
function varrerCanal() {
  var cfg = getConfigYouTube_();
  var uploadsPlaylistId = resolverPlaylistUploads_(cfg.YOUTUBE_CHANNEL_HANDLE);
  Logger.log('Playlist de uploads resolvida para @%s: %s', cfg.YOUTUBE_CHANNEL_HANDLE, uploadsPlaylistId);

  var itensPlaylist = listarTodosVideoIds_(uploadsPlaylistId);
  Logger.log('Playlist de uploads: %s vídeos encontrados.', String(itensPlaylist.length));
  if (!itensPlaylist.length) return;

  var duracoesPorId = buscarDuracoesVideos_(itensPlaylist.map(function (v) { return v.id; }));

  var registros = itensPlaylist.map(function (v) {
    return {
      youtube_id: v.id,
      titulo: v.title || null,
      publicado_em: v.publishedAt || null,
      duracao_segundos: duracoesPorId[v.id] != null ? duracoesPorId[v.id] : null
    };
  });

  upsertVideosMetadados_(cfg, registros);
  Logger.log('Varredura concluída: %s vídeos upsertados (metadados).', String(registros.length));
}

/** Resolve o canal pelo handle e devolve o ID da playlist de uploads. */
function resolverPlaylistUploads_(handle) {
  var resp = YouTube.Channels.list('contentDetails,snippet', { forHandle: '@' + handle });
  var itens = (resp && resp.items) || [];
  if (!itens.length) {
    throw new Error('Canal não encontrado para o handle @' + handle + '.');
  }
  var uploads = itens[0].contentDetails &&
    itens[0].contentDetails.relatedPlaylists &&
    itens[0].contentDetails.relatedPlaylists.uploads;
  if (!uploads) {
    throw new Error('Canal @' + handle + ' não tem playlist de uploads.');
  }
  return uploads;
}

/**
 * Pagina PlaylistItems.list até o fim (nextPageToken) e devolve
 * [{ id, title, publishedAt }, ...] — um por vídeo da playlist de uploads.
 */
function listarTodosVideoIds_(playlistId) {
  var videos = [];
  var pageToken = null;
  do {
    var optionalArgs = { playlistId: playlistId, maxResults: 50 };
    if (pageToken) optionalArgs.pageToken = pageToken;
    var resp = YouTube.PlaylistItems.list('contentDetails,snippet', optionalArgs);
    (resp.items || []).forEach(function (item) {
      var videoId = item.contentDetails && item.contentDetails.videoId;
      if (!videoId) return;
      videos.push({
        id: videoId,
        title: item.snippet && item.snippet.title,
        publishedAt: (item.contentDetails && item.contentDetails.videoPublishedAt) ||
          (item.snippet && item.snippet.publishedAt) || null
      });
    });
    pageToken = resp.nextPageToken;
  } while (pageToken);
  return videos;
}

/**
 * Busca a duração de cada vídeo (Videos.list em lotes de 50, o máximo por
 * chamada) e devolve um mapa videoId → duração em segundos.
 */
function buscarDuracoesVideos_(videoIds) {
  var mapa = {};
  for (var i = 0; i < videoIds.length; i += 50) {
    var lote = videoIds.slice(i, i + 50);
    var resp = YouTube.Videos.list('contentDetails,snippet', { id: lote.join(',') });
    (resp.items || []).forEach(function (v) {
      mapa[v.id] = parseDuracaoISO8601_(v.contentDetails && v.contentDetails.duration);
    });
  }
  return mapa;
}

/** Converte duração ISO 8601 (ex.: "PT1H2M10S") em segundos. */
function parseDuracaoISO8601_(iso) {
  if (!iso) return null;
  var m = String(iso).match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!m) return null;
  var horas = parseInt(m[1] || '0', 10);
  var minutos = parseInt(m[2] || '0', 10);
  var segundos = parseInt(m[3] || '0', 10);
  return horas * 3600 + minutos * 60 + segundos;
}

/**
 * Upsert em lotes na tabela `videos` (on_conflict=youtube_id,
 * resolution=merge-duplicates). Como o payload só contém campos de
 * METADADOS, o PostgREST só atualiza essas colunas no conflito — transcricao,
 * status_transcricao, fonte_transcricao e erro_transcricao de um vídeo já
 * processado ficam intocados.
 */
function upsertVideosMetadados_(cfg, registros) {
  for (var i = 0; i < registros.length; i += YT_LOTE_UPSERT_METADADOS) {
    var lote = registros.slice(i, i + YT_LOTE_UPSERT_METADADOS);
    var headers = supabaseHeadersYT_(cfg);
    headers.Prefer = 'resolution=merge-duplicates,return=minimal';
    var res = UrlFetchApp.fetch(
      cfg.SUPABASE_URL + '/rest/v1/videos?on_conflict=youtube_id', {
        method: 'post',
        contentType: 'application/json',
        headers: headers,
        payload: JSON.stringify(lote),
        muteHttpExceptions: true
      });
    if (res.getResponseCode() >= 300) {
      throw new Error('Supabase upsert de videos falhou (' + res.getResponseCode() + '): ' + res.getContentText());
    }
  }
}

// ---------------------------------------------------------------------------
// processarTranscricoes() — pipeline de transcrição
// ---------------------------------------------------------------------------

/**
 * Processa vídeos pendentes de transcrição, mais recentes primeiro, dentro
 * do orçamento diário de minutos e do limite de execução da rodada. Usa
 * LockService para não deixar duas execuções (trigger sobreposto, ou
 * execução manual em cima do trigger) rodarem juntas.
 */
function processarTranscricoes() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(0)) {
    Logger.log('processarTranscricoes já está em execução em outra instância — pulando esta rodada.');
    return;
  }
  try {
    var inicio = Date.now();
    var cfg = getConfigYouTube_();
    var orcamentoRestanteMin = obterOrcamentoRestanteMin_(cfg);
    var pendentes = buscarVideosPendentes_(cfg, YT_LOTE_PENDENTES);

    if (!pendentes.length) {
      Logger.log('Nenhum vídeo pendente de transcrição nesta rodada.');
      return;
    }
    Logger.log('Transcrevendo: %s vídeo(s) pendente(s) nesta rodada (orçamento restante do dia: %s min).',
      String(pendentes.length), orcamentoRestanteMin.toFixed(1));

    var prazo = inicio + YT_LIMITE_EXECUCAO_MS - YT_MARGEM_EXECUCAO_MS;
    var contagem = { concluida: 0, sem_transcricao: 0, erro: 0, pulado_orcamento: 0 };
    var transitoriosConsecutivos = 0;
    for (var i = 0; i < pendentes.length; i++) {
      if (Date.now() > prazo) {
        Logger.log('Perto do limite de execução da rodada; o restante fica para a próxima (30 min).');
        break;
      }
      var video = pendentes[i];
      var resultado = processarUmVideo_(cfg, video, orcamentoRestanteMin, prazo);
      orcamentoRestanteMin = resultado.orcamentoRestanteMin;
      contagem[resultado.status] = (contagem[resultado.status] || 0) + 1;
      if (resultado.status === 'gemini_indisponivel') {
        // Erro transitório NESTE vídeo (cota ou instabilidade tipo 503): ele
        // já voltou a 'pendente' e é PULADO — a rodada segue para o próximo,
        // para um vídeo que o Gemini rejeita sempre (ex.: 500 determinístico)
        // não travar a fila. Só YT_MAX_TRANSITORIOS_CONSECUTIVOS vídeos
        // SEGUIDOS falhando de forma transitória indicam indisponibilidade
        // GERAL — aí sim a rodada encerra, sem marcar nada como erro.
        transitoriosConsecutivos++;
        if (transitoriosConsecutivos >= YT_MAX_TRANSITORIOS_CONSECUTIVOS) {
          Logger.log('%s vídeos seguidos com erro transitório — provável indisponibilidade geral do Gemini; encerrando a rodada (os vídeos restantes ficam pendentes para a próxima).',
            String(transitoriosConsecutivos));
          break;
        }
        continue;
      }
      transitoriosConsecutivos = 0;
    }

    Logger.log('Rodada concluída: %s concluídos, %s sem transcrição, %s com erro, %s pulados por orçamento.',
      String(contagem.concluida), String(contagem.sem_transcricao),
      String(contagem.erro), String(contagem.pulado_orcamento));
  } finally {
    lock.releaseLock();
  }
}

/**
 * Busca vídeos elegíveis: status 'pendente', OU 'transcrevendo' há mais de
 * YT_STALE_TRANSCREVENDO_MS (execução anterior morta no meio do
 * processamento — evita que o vídeo fique travado para sempre). Mais
 * recentes primeiro.
 */
function buscarVideosPendentes_(cfg, limite) {
  var cutoffIso = new Date(Date.now() - YT_STALE_TRANSCREVENDO_MS).toISOString();
  var filtro = 'or=(status_transcricao.eq.pendente,and(status_transcricao.eq.transcrevendo,atualizado_em.lt.' +
    cutoffIso + '))';
  var url = cfg.SUPABASE_URL + '/rest/v1/videos?select=id,youtube_id,titulo,duracao_segundos&' +
    filtro + '&order=publicado_em.desc.nullslast&limit=' + String(limite);
  var res = UrlFetchApp.fetch(url, { headers: supabaseHeadersYT_(cfg), muteHttpExceptions: true });
  if (res.getResponseCode() >= 300) {
    throw new Error('Supabase GET (videos pendentes) falhou (' + res.getResponseCode() + '): ' + res.getContentText());
  }
  return JSON.parse(res.getContentText());
}

/**
 * Processa um único vídeo: legenda manual → fallback Gemini → grava
 * resultado. Todo caminho termina em exatamente um status final gravado no
 * Supabase ('concluida', 'sem_transcricao', 'erro' ou de volta a 'pendente');
 * erro PERMANENTE num vídeo NUNCA para o lote — quem chama segue para o
 * próximo. Exceção: erro TRANSITÓRIO do Gemini (cota ou instabilidade tipo
 * 503) que persista após a retentativa NÃO marca 'erro' — o vídeo volta a
 * 'pendente' com o contador de rodadas transitórias incrementado, e o status
 * 'gemini_indisponivel' avisa o chamador para PULAR o vídeo (a próxima rodada
 * tenta de novo). Ao atingir YT_MAX_RODADAS_TRANSITORIAS, o erro deixa de ser
 * tratado como transitório e o vídeo é marcado com 'erro'. Em todo desfecho
 * terminal (concluida/sem_transcricao/erro) o contador é apagado.
 */
function processarUmVideo_(cfg, video, orcamentoRestanteMin, prazo) {
  marcarTranscrevendo_(cfg, video.id);
  try {
    var trechos = tentarLegendaManual_(video.youtube_id);
    var fonte = 'legenda_manual';

    if (!trechos || !trechos.length) {
      var duracaoMin = (video.duracao_segundos || 0) / 60;
      // orcamentoRestanteMin <= 0 bloqueia SEMPRE, mesmo vídeo sem duração
      // conhecida (duracaoMin 0) — sem isso, um vídeo com duracao_segundos
      // null (ex.: ficou privado/apagado depois de descoberto) furaria o
      // orçamento zerado, já que 0 > 0 é falso.
      if (orcamentoRestanteMin <= 0 || duracaoMin > orcamentoRestanteMin) {
        Logger.log('Orçamento diário insuficiente para "%s" (precisa de ~%s min, restam %s min) — fica pendente para amanhã.',
          video.titulo || video.youtube_id, duracaoMin.toFixed(1), orcamentoRestanteMin.toFixed(1));
        atualizarVideo_(cfg, video.id, { status_transcricao: 'pendente' });
        return { status: 'pulado_orcamento', orcamentoRestanteMin: orcamentoRestanteMin };
      }
      trechos = transcreverComGeminiComRetry_(cfg, video, prazo);
      fonte = 'gemini';
      orcamentoRestanteMin = debitarOrcamentoDiario_(cfg, duracaoMin);
    }

    gravarTranscricao_(cfg, video, trechos || [], fonte);
    limparRodadasTransitoriasYT_(video.id);
    var statusFinal = (trechos && trechos.length) ? 'concluida' : 'sem_transcricao';
    return { status: statusFinal, orcamentoRestanteMin: orcamentoRestanteMin };
  } catch (e) {
    if (e && e.erroTransitorio) {
      // Contador persistente de rodadas transitórias deste vídeo (Script
      // Property "yt_transient:<id>"): não dá para guardar no banco — o
      // contrato do erro transitório é voltar a 'pendente' sem registrar
      // falha nenhuma. Ao atingir YT_MAX_RODADAS_TRANSITORIAS, o erro deixa
      // de ser transitório: na prática é persistente DAQUELE vídeo (ex.: 500
      // determinístico do Gemini) e ele vai para 'erro', liberando a fila.
      var rodadas = lerRodadasTransitoriasYT_(video.id) + 1;
      if (rodadas >= YT_MAX_RODADAS_TRANSITORIAS) {
        Logger.log('Erro transitório persistente após %s rodadas — marcando "%s" com erro.',
          String(YT_MAX_RODADAS_TRANSITORIAS), video.titulo || video.youtube_id);
        atualizarVideo_(cfg, video.id, {
          status_transcricao: 'erro',
          erro_transcricao: ('Erro transitório persistente após ' +
            String(YT_MAX_RODADAS_TRANSITORIAS) + ' rodadas: ' + e.message).slice(0, 2000)
        });
        limparRodadasTransitoriasYT_(video.id);
        return { status: 'erro', orcamentoRestanteMin: orcamentoRestanteMin };
      }
      PropertiesService.getScriptProperties()
        .setProperty(YT_PROP_TRANSITORIO_PREFIXO + video.id, String(rodadas));
      Logger.log('Gemini instável — "%s" volta a pendente para a próxima rodada (rodada com erro transitório %s/%s).',
        video.titulo || video.youtube_id, String(rodadas), String(YT_MAX_RODADAS_TRANSITORIAS));
      atualizarVideo_(cfg, video.id, { status_transcricao: 'pendente' });
      return { status: 'gemini_indisponivel', orcamentoRestanteMin: orcamentoRestanteMin };
    }
    Logger.log('Falha ao transcrever "%s": %s', video.titulo || video.youtube_id, e.message);
    atualizarVideo_(cfg, video.id, {
      status_transcricao: 'erro',
      erro_transcricao: String(e.message).slice(0, 2000)
    });
    limparRodadasTransitoriasYT_(video.id);
    return { status: 'erro', orcamentoRestanteMin: orcamentoRestanteMin };
  }
}

/** Lê o nº de rodadas em que o vídeo já falhou de forma transitória (0 se nunca). */
function lerRodadasTransitoriasYT_(videoId) {
  var v = PropertiesService.getScriptProperties()
    .getProperty(YT_PROP_TRANSITORIO_PREFIXO + videoId);
  var n = parseInt(v, 10);
  return (isNaN(n) || n < 0) ? 0 : n;
}

/**
 * Apaga o contador de rodadas transitórias do vídeo — chamado em TODO
 * desfecho terminal (concluida/sem_transcricao/erro), para o contador não
 * vazar para um eventual reprocesso futuro do mesmo vídeo.
 */
function limparRodadasTransitoriasYT_(videoId) {
  PropertiesService.getScriptProperties()
    .deleteProperty(YT_PROP_TRANSITORIO_PREFIXO + videoId);
}

// ---------------------------------------------------------------------------
// Legenda manual (YouTube Captions API)
// ---------------------------------------------------------------------------

/**
 * Tenta baixar a legenda MANUAL em português (trackKind != 'ASR', ou seja,
 * enviada por humano — não a legenda automática do YouTube) e devolve os
 * trechos parseados do SRT, ou null se não houver faixa em pt ou o download
 * falhar (comum em contas de marca: a API costuma devolver 403 mesmo com o
 * dono autenticado). Falha aqui NUNCA sobe como exceção — quem chama cai
 * para o fallback do Gemini.
 */
function tentarLegendaManual_(videoId) {
  try {
    var lista = YouTube.Captions.list('snippet', videoId);
    var itens = (lista && lista.items) || [];
    var faixaPt = null;
    for (var i = 0; i < itens.length; i++) {
      var snippet = itens[i].snippet;
      if (snippet && String(snippet.language || '').toLowerCase().indexOf('pt') === 0 &&
        snippet.trackKind !== 'ASR') {
        faixaPt = itens[i];
        break;
      }
    }
    if (!faixaPt) {
      Logger.log('Sem faixa de legenda manual em pt para %s.', videoId);
      return null;
    }
    var blob = YouTube.Captions.download(faixaPt.id, { tfmt: 'srt' });
    var srt = blob.getDataAsString('UTF-8');
    var trechos = parseSrt_(srt);
    if (!trechos.length) {
      Logger.log('Legenda manual de %s baixou vazia — caindo para o Gemini.', videoId);
      return null;
    }
    return trechos;
  } catch (e) {
    Logger.log('Legenda manual indisponível/erro para %s (%s) — caindo para o Gemini.', videoId, e.message);
    return null;
  }
}

/**
 * Parser de SRT → [{ ordem, inicio_segundos, fim_segundos, texto }, ...].
 * Tolerante: bloco sem timestamp reconhecível é ignorado (não derruba o
 * parse dos demais); tags de estilo (<b>, <i>...) são removidas do texto.
 */
function parseSrt_(conteudo) {
  var blocos = String(conteudo).replace(/\r\n/g, '\n').trim().split(/\n\n+/);
  var trechos = [];
  blocos.forEach(function (bloco) {
    var linhas = bloco.split('\n').filter(function (l) { return l.trim() !== ''; });
    if (linhas.length < 2) return;
    var idx = /^\d+$/.test(linhas[0].trim()) ? 1 : 0; // pula o número sequencial do SRT, se houver
    var linhaTempo = linhas[idx];
    if (!linhaTempo) return;
    var m = linhaTempo.match(/(\d{2}):(\d{2}):(\d{2}),(\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2}),(\d{3})/);
    if (!m) return;
    var inicio = (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) + (+m[4]) / 1000;
    var fim = (+m[5]) * 3600 + (+m[6]) * 60 + (+m[7]) + (+m[8]) / 1000;
    var texto = linhas.slice(idx + 1).join(' ').replace(/<[^>]+>/g, '').trim();
    if (!texto) return;
    trechos.push({ ordem: trechos.length, inicio_segundos: inicio, fim_segundos: fim, texto: texto });
  });
  return trechos;
}

// ---------------------------------------------------------------------------
// Fallback Gemini (o modelo assiste ao vídeo direto pela URL do YouTube)
// ---------------------------------------------------------------------------

var YT_PROMPT_TRANSCRICAO = [
  'Você é um transcritor profissional. Transcreva TODO o áudio deste vídeo do',
  'YouTube, na ÍNTEGRA e VERBATIM, em português do Brasil (pt-BR). NÃO',
  'traduza, NÃO resuma, NÃO corrija a fala — transcreva exatamente o que é',
  'dito, do início ao fim do vídeo.',
  '',
  'Divida a transcrição em trechos curtos com timestamp, seguindo a fala',
  'natural (frases ou pausas) — não devolva um único bloco gigante.',
  '',
  'Se o vídeo não tiver fala identificável (só música/silêncio/instrumental),',
  'devolva um array vazio: [].',
  '',
  'Responda EXCLUSIVAMENTE com um JSON no formato ARRAY (sem objeto',
  'envolvente, sem markdown, sem cercas de código, sem texto antes ou',
  'depois), no formato:',
  '[',
  '  { "inicio_segundos": number, "fim_segundos": number, "texto": string },',
  '  ...',
  ']'
].join('\n');

/**
 * Chama o Gemini com 1 retentativa específica para erro TRANSITÓRIO (mesmo
 * padrão do Code.gs): cota 429 ou instabilidade 5xx/UNAVAILABLE → espera
 * YT_ESPERA_TRANSITORIA_MS (se couber no prazo da rodada) e tenta 1 vez de
 * novo; qualquer outro erro (ou a 2ª falha transitória) sobe para quem
 * chamou — o erro transitório sobe com a marca erroTransitorio, para o
 * chamador deixar o vídeo pendente em vez de marcá-lo com erro.
 */
function transcreverComGeminiComRetry_(cfg, video, prazo) {
  try {
    return chamarGeminiTranscricao_(cfg, video);
  } catch (e) {
    if (e && e.erroTransitorio) {
      if (prazo && Date.now() + YT_ESPERA_TRANSITORIA_MS > prazo) {
        Logger.log('Erro transitório do Gemini transcrevendo "%s" e sem tempo para retentativa nesta rodada.',
          video.titulo || video.youtube_id);
        throw e;
      }
      Logger.log('Erro transitório do Gemini (cota ou instabilidade) transcrevendo "%s"; aguardando %s s para 1 retentativa.',
        video.titulo || video.youtube_id, String(YT_ESPERA_TRANSITORIA_MS / 1000));
      Utilities.sleep(YT_ESPERA_TRANSITORIA_MS);
      return chamarGeminiTranscricao_(cfg, video);
    }
    throw e;
  }
}

/**
 * Uma chamada generateContent com fileData apontando direto para a URL do
 * YouTube (o Gemini baixa e assiste ao vídeo publicamente, sem upload pela
 * File API). Retorna os trechos já normalizados.
 */
function chamarGeminiTranscricao_(cfg, video) {
  var res = UrlFetchApp.fetch(
    GEMINI_BASE_YT + '/v1beta/models/' + cfg.GEMINI_MODEL + ':generateContent', {
      method: 'post',
      contentType: 'application/json',
      // Chave no header, nunca na URL (erros do UrlFetchApp embutem a URL
      // completa na mensagem — vazaria a chave nos logs).
      headers: { 'x-goog-api-key': cfg.GEMINI_API_KEY },
      payload: JSON.stringify({
        contents: [{
          parts: [
            { file_data: { file_uri: 'https://www.youtube.com/watch?v=' + video.youtube_id } },
            { text: YT_PROMPT_TRANSCRICAO }
          ]
        }],
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.2
        }
      }),
      muteHttpExceptions: true
    });

  if (res.getResponseCode() >= 300) {
    lancarErroGeminiYT_('generateContent (transcrição YouTube)', res);
  }

  var body = JSON.parse(res.getContentText());
  var texto = body && body.candidates && body.candidates[0] &&
    body.candidates[0].content && body.candidates[0].content.parts &&
    body.candidates[0].content.parts[0] && body.candidates[0].content.parts[0].text;
  if (!texto) throw new Error('Resposta do Gemini sem texto utilizável.');

  return parseJsonArrayDefensivo_(texto);
}

/**
 * Mesmo contrato do lancarErroGemini_ do Code.gs: erroTransitorio=true para
 * cota esgotada (429/RESOURCE_EXHAUSTED) e instabilidade do serviço
 * (500/502/503/504, UNAVAILABLE/INTERNAL — ex.: 503 "This model is currently
 * experiencing high demand"). O resto é permanente e sobe sem a marca.
 */
function lancarErroGeminiYT_(etapa, res) {
  var code = res.getResponseCode();
  var body = res.getContentText() || '';
  var err = new Error(etapa + ' falhou (' + code + '): ' + body.slice(0, 500));
  var transitorio =
    code === 429 || code === 500 || code === 502 || code === 503 || code === 504 ||
    body.indexOf('RESOURCE_EXHAUSTED') !== -1 ||
    body.indexOf('UNAVAILABLE') !== -1 ||
    body.indexOf('"INTERNAL"') !== -1;
  if (transitorio) {
    err.erroTransitorio = true;
  }
  throw err;
}

/**
 * Parsing defensivo do array JSON de trechos: remove cercas de markdown se
 * existirem e recorta do primeiro "[" ao último "]". Se o modelo embrulhar o
 * array numa chave de objeto (ex.: {"trechos": [...]}) mesmo pedindo array
 * puro, procura o primeiro array dentro do objeto antes de desistir.
 */
function parseJsonArrayDefensivo_(texto) {
  var t = String(texto).trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');

  var ini = t.indexOf('[');
  var fim = t.lastIndexOf(']');
  if (ini !== -1 && fim !== -1 && fim > ini) {
    var parsed = JSON.parse(t.slice(ini, fim + 1));
    if (Array.isArray(parsed)) return normalizarTrechosGemini_(parsed);
  }

  var iniObj = t.indexOf('{');
  var fimObj = t.lastIndexOf('}');
  if (iniObj !== -1 && fimObj !== -1 && fimObj > iniObj) {
    var obj = JSON.parse(t.slice(iniObj, fimObj + 1));
    var chaveArray = Object.keys(obj).filter(function (k) { return Array.isArray(obj[k]); })[0];
    if (chaveArray) return normalizarTrechosGemini_(obj[chaveArray]);
  }

  throw new Error('Resposta do Gemini não contém um array JSON reconhecível.');
}

function normalizarTrechosGemini_(arr) {
  return arr.map(function (item, idx) {
    return {
      ordem: idx,
      inicio_segundos: numeroOuNull_(item && item.inicio_segundos),
      fim_segundos: numeroOuNull_(item && item.fim_segundos),
      texto: String((item && item.texto) || '').trim()
    };
  }).filter(function (t) { return t.texto !== ''; });
}

function numeroOuNull_(v) {
  if (v == null || v === '') return null;
  var n = Number(v);
  return isNaN(n) ? null : n;
}

// ---------------------------------------------------------------------------
// Orçamento diário de minutos (só o caminho do Gemini gasta orçamento)
// ---------------------------------------------------------------------------
// Guardado em 2 Script Properties: a data UTC do "dia orçamentário" corrente
// e os minutos já gastos nele. Vira o dia (UTC) → o gasto reseta sozinho na
// próxima leitura/escrita, sem precisar de trigger dedicado.

var YT_PROP_ORCAMENTO_DATA = 'YT_ORCAMENTO_DATA_UTC';
var YT_PROP_ORCAMENTO_GASTO = 'YT_ORCAMENTO_GASTO_MIN';

function hojeUtc_() {
  return Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd');
}

function obterOrcamentoRestanteMin_(cfg) {
  var props = PropertiesService.getScriptProperties();
  var hoje = hojeUtc_();
  var gastoMin = (props.getProperty(YT_PROP_ORCAMENTO_DATA) === hoje)
    ? Number(props.getProperty(YT_PROP_ORCAMENTO_GASTO) || '0')
    : 0; // dia UTC novo (ou primeira execução): gasto zerado
  return Math.max(0, cfg.YT_DAILY_BUDGET_MIN - gastoMin);
}

/** Debita `minutos` do orçamento do dia UTC corrente e devolve o restante. */
function debitarOrcamentoDiario_(cfg, minutos) {
  var props = PropertiesService.getScriptProperties();
  var hoje = hojeUtc_();
  var gastoAnterior = (props.getProperty(YT_PROP_ORCAMENTO_DATA) === hoje)
    ? Number(props.getProperty(YT_PROP_ORCAMENTO_GASTO) || '0')
    : 0;
  var gastoNovo = gastoAnterior + minutos;
  props.setProperty(YT_PROP_ORCAMENTO_DATA, hoje);
  props.setProperty(YT_PROP_ORCAMENTO_GASTO, String(gastoNovo));
  return Math.max(0, cfg.YT_DAILY_BUDGET_MIN - gastoNovo);
}

// ---------------------------------------------------------------------------
// Supabase REST (service_role — bypassa RLS)
// ---------------------------------------------------------------------------

function supabaseHeadersYT_(cfg) {
  return {
    apikey: cfg.SUPABASE_SERVICE_KEY,
    Authorization: 'Bearer ' + cfg.SUPABASE_SERVICE_KEY
  };
}

function marcarTranscrevendo_(cfg, id) {
  atualizarVideo_(cfg, id, { status_transcricao: 'transcrevendo' });
}

/** PATCH genérico da linha de `videos` (filtro por id). */
function atualizarVideo_(cfg, id, campos) {
  var headers = supabaseHeadersYT_(cfg);
  headers.Prefer = 'return=minimal';
  var res = UrlFetchApp.fetch(
    cfg.SUPABASE_URL + '/rest/v1/videos?id=eq.' + encodeURIComponent(id), {
      method: 'patch',
      contentType: 'application/json',
      headers: headers,
      payload: JSON.stringify(campos),
      muteHttpExceptions: true
    });
  if (res.getResponseCode() >= 300) {
    throw new Error('Supabase PATCH (videos) falhou (' + res.getResponseCode() + '): ' + res.getContentText());
  }
}

/**
 * Grava o resultado final: sem texto nenhum (array vazio ou só trechos sem
 * texto) → 'sem_transcricao'. Com texto → apaga trechos antigos (caso seja
 * um reprocesso, ex.: recuperado de um 'transcrevendo' travado), insere os
 * novos e marca 'concluida' com a fonte usada.
 */
function gravarTranscricao_(cfg, video, trechos, fonte) {
  var transcricaoCompleta = trechos.map(function (t) { return t.texto; }).join(' ').trim();
  // Limpa qualquer trecho de uma tentativa anterior ANTES de decidir o
  // resultado desta — cobre o caso de recuperação de um 'transcrevendo'
  // travado (execução morta depois de inserirTrechos_ mas antes de marcar
  // o status final): sem isso, uma segunda tentativa que termina em
  // 'sem_transcricao' deixaria os trechos da tentativa anterior órfãos.
  removerTrechos_(cfg, video.id);
  if (!transcricaoCompleta) {
    atualizarVideo_(cfg, video.id, {
      status_transcricao: 'sem_transcricao',
      fonte_transcricao: null,
      transcricao: null,
      erro_transcricao: null
    });
    return;
  }
  inserirTrechos_(cfg, video.id, trechos);
  atualizarVideo_(cfg, video.id, {
    status_transcricao: 'concluida',
    fonte_transcricao: fonte,
    transcricao: transcricaoCompleta,
    erro_transcricao: null
  });
}

function removerTrechos_(cfg, videoId) {
  var headers = supabaseHeadersYT_(cfg);
  headers.Prefer = 'return=minimal';
  var res = UrlFetchApp.fetch(
    cfg.SUPABASE_URL + '/rest/v1/video_trechos?video_id=eq.' + encodeURIComponent(videoId), {
      method: 'delete',
      headers: headers,
      muteHttpExceptions: true
    });
  if (res.getResponseCode() >= 300) {
    throw new Error('Supabase DELETE (video_trechos) falhou (' + res.getResponseCode() + '): ' + res.getContentText());
  }
}

function inserirTrechos_(cfg, videoId, trechos) {
  var payload = trechos.map(function (t) {
    return {
      video_id: videoId,
      ordem: t.ordem,
      inicio_segundos: t.inicio_segundos,
      fim_segundos: t.fim_segundos,
      texto: t.texto
    };
  });
  var headers = supabaseHeadersYT_(cfg);
  headers.Prefer = 'return=minimal';
  var res = UrlFetchApp.fetch(
    cfg.SUPABASE_URL + '/rest/v1/video_trechos', {
      method: 'post',
      contentType: 'application/json',
      headers: headers,
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });
  if (res.getResponseCode() >= 300) {
    throw new Error('Supabase INSERT (video_trechos) falhou (' + res.getResponseCode() + '): ' + res.getContentText());
  }
}
