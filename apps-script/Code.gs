/**
 * ============================================================================
 * Swipe File MEVBrasil — Ingestão via Google Apps Script
 * ============================================================================
 *
 * Fluxo (executado a cada 30 min pelo trigger):
 *   1. Lista os arquivos da pasta Inbox (só vídeo/imagem por MIME type).
 *   2. Arquivo > 50 MB → move para Falhas + registra processing_status='too_large'.
 *   3. Demais: upload para a Gemini File API (resumable), poll até ACTIVE,
 *      chamada ao modelo flash com prompt de transcrição + classificação.
 *   4. Parsing defensivo do JSON (1 retry). Falhou de novo →
 *      processing_status='gemini_error' + move para Falhas.
 *   5. Erro TRANSITÓRIO do Gemini — cota esgotada (HTTP 429/RESOURCE_EXHAUSTED)
 *      ou instabilidade do serviço (HTTP 500/502/503/504, status UNAVAILABLE/
 *      INTERNAL, ex.: "model is currently experiencing high demand") — em
 *      QUALQUER chamada (upload start, upload, poll, generateContent,
 *      embeddings): espera 20 s e tenta 1 vez de novo (se couber no orçamento
 *      de tempo). Se continuar falhando de forma transitória, o arquivo é
 *      PULADO (fica no Inbox, sem registrar nem mover nada) e a rodada segue
 *      para o PRÓXIMO arquivo — um arquivo que o Gemini rejeita sempre (ex.:
 *      500 determinístico em certos vídeos) não trava a fila dos demais. Só
 *      quando MAX_TRANSITORIOS_CONSECUTIVOS arquivos SEGUIDOS falham de forma
 *      transitória (provável indisponibilidade GERAL: cota do dia esgotada ou
 *      instabilidade do serviço) a rodada encerra. Cada arquivo carrega um
 *      contador persistente de rodadas transitórias (Script Property
 *      "transient:<fileId>"): ao atingir MAX_RODADAS_TRANSITORIAS_POR_ARQUIVO,
 *      o erro deixa de ser tratado como transitório e o arquivo vai a Falhas
 *      com processing_status='gemini_error' (visível na fila de pendências).
 *      Erros PERMANENTES (400 inválido, 404 de modelo, bloqueio de segurança,
 *      JSON inválido após retry) vão a Falhas direto.
 *   6. Captura a miniatura do Drive como data URI (thumb_base64) — o front
 *      não consegue carregar a URL de thumbnail do Drive como <img> porque o
 *      navegador bloqueia cookies third-party. Tenta getThumbnail() e, se
 *      vier vazio (caso comum em vídeos), busca o thumbnailLink pela Drive
 *      API v3 com o token OAuth do próprio script. Miniatura grande demais
 *      (base64 > 500k chars): tenta a versão menor (=s220) antes de desistir.
 *      Falha na miniatura NUNCA derruba o arquivo: grava null e segue.
 *   7. Gera o EMBEDDING do anúncio (API de embeddings do Gemini) a partir de
 *      transcrição + hook + mecanismo + resumo visual — é o que alimenta a
 *      busca semântica ("por ideia") do front. Falha no embedding NUNCA
 *      derruba o arquivo: grava null e o backfill completa depois.
 *   8. Valida enums, grava no Supabase (REST, service_role key) — INSERT para
 *      arquivo novo, UPDATE quando já existe registro de falha (reprocesso) —
 *      e move o arquivo para Processados/YYYY-MM.
 *   9. Se sobrar tempo na rodada, roda os BACKFILLS OPORTUNISTAS em lotes
 *      pequenos: (a) miniaturas (thumb_base64 null — só Drive API, sem
 *      Gemini), (b) estruturas de roteiro (estrutura_roteiro null — chamada
 *      só de texto ao Gemini) e (c) embeddings (embedding null — chamada à
 *      API de embeddings, cota separada da de generateContent). Cada fase é
 *      isolada por try/catch: falha de backfill nunca afeta o processamento
 *      do Inbox. Ao longo das rodadas do trigger, todo o acervo converge sem
 *      intervenção manual.
 *
 * backfillThumbnails(), backfillEstruturas() e backfillEmbeddings() continuam
 * disponíveis para execução manual (lotes maiores, útil para acelerar), mas
 * não são mais obrigatórias: o trigger completa as pendências sozinho.
 *
 * Configuração — Script Properties (Configurações do projeto → Propriedades):
 *   GEMINI_API_KEY        chave da API Gemini (Google AI Studio)
 *   SUPABASE_URL          ex.: https://xxxx.supabase.co (sem barra no final)
 *   SUPABASE_SERVICE_KEY  service_role key do Supabase (NUNCA a anon key aqui)
 *   FOLDER_INBOX_ID       ID da pasta "Swipe File/Inbox"
 *   FOLDER_PROCESSADOS_ID ID da pasta "Swipe File/Processados"
 *   FOLDER_FALHAS_ID      ID da pasta "Swipe File/Falhas"
 *   GEMINI_MODEL          (opcional) nome do modelo Gemini; sem ela, vale o
 *                         padrão definido em GEMINI_MODEL_PADRAO abaixo
 *   EMBEDDING_MODEL       (opcional) nome do modelo de embeddings; sem ela,
 *                         vale o padrão definido em EMBEDDING_MODEL_PADRAO
 *                         abaixo. Precisa ser o MESMO da Edge Function
 *                         busca-semantica (mesmo espaço vetorial)
 *
 * Nenhuma chave fica no código. Logs via Logger/console (visíveis em
 * "Execuções" e no Cloud Logging/Stackdriver).
 * ============================================================================
 */

// ---------------------------------------------------------------------------
// Constantes
// ---------------------------------------------------------------------------

var GEMINI_MODEL_PADRAO = 'gemini-flash-latest'; // alias sempre apontando para o flash atual;
                                                 // sobrescrevível pela Script Property GEMINI_MODEL
var EMBEDDING_MODEL_PADRAO = 'gemini-embedding-001'; // modelo de embeddings (o modelo anterior foi
                                                      // aposentado pelo Google em jan/2026);
                                                      // sobrescrevível pela Script Property
                                                      // EMBEDDING_MODEL — precisa ser o MESMO usado na
                                                      // Edge Function busca-semantica
var EMBEDDING_DIMENSOES = 768;                   // outputDimensionality pedido ao modelo — precisa
                                                 // bater com a coluna vector(768) da migration 004
var MAX_EMBED_TEXT_CHARS = 8000;                 // trunca o texto composto antes do embedContent
                                                 // (margem segura para o limite de tokens do modelo)
var GEMINI_BASE = 'https://generativelanguage.googleapis.com';
var MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MB (limite também do UrlFetchApp)
var TIME_BUDGET_MS = 5 * 60 * 1000;    // para o script antes do limite de execução;
                                       // o que sobrar fica para a próxima rodada
var ESPERA_TRANSITORIA_MS = 20 * 1000; // espera após um erro TRANSITÓRIO do Gemini
                                       // (429 de cota ou 5xx/UNAVAILABLE de
                                       // instabilidade) antes da única retentativa
                                       // (a API pede ~15 s no caso de cota)
var MAX_TRANSITORIOS_CONSECUTIVOS = 2; // arquivos SEGUIDOS falhando de forma
                                       // transitória na mesma rodada para concluir
                                       // que a indisponibilidade é GERAL (cota do
                                       // dia ou instabilidade do serviço) e
                                       // encerrar a rodada; abaixo disso, o
                                       // arquivo é só PULADO e a fila segue
var MAX_RODADAS_TRANSITORIAS_POR_ARQUIVO = 4; // rodadas em que UM MESMO arquivo pode
                                              // falhar de forma transitória antes de o
                                              // erro ser promovido a permanente
                                              // (gemini_error + Falhas) — sem isso, um
                                              // arquivo que o Gemini rejeita sempre
                                              // (ex.: 500 determinístico) reciclaria
                                              // no Inbox para sempre, travando a fila
var PROP_TRANSITORIO_PREFIXO = 'transient:'; // prefixo da Script Property que guarda,
                                             // por arquivo ("transient:<fileId>"), o
                                             // nº de rodadas com erro transitório
var MAX_THUMB_BASE64_CHARS = 500 * 1000; // miniatura em base64 acima disso → tenta a
                                         // versão menor (=s220) da Drive API; se ela
                                         // também estourar, grava null (evita inflar
                                         // a linha e a resposta da API)
var THUMB_TAMANHO_PADRAO = 400;          // lado maior (px) pedido à Drive API (=s400)
var THUMB_TAMANHO_REDUZIDO = 220;        // fallback quando a miniatura padrão estoura
                                         // MAX_THUMB_BASE64_CHARS

// Backfills oportunistas dentro da rodada do trigger: lotes pequenos, para
// uma única rodada nunca estourar o orçamento de tempo — a convergência vem
// das rodadas sucessivas (a cada 30 min).
var BACKFILL_AUTO_LOTE_THUMBS = 10;      // miniaturas por rodada (sem Gemini)
var BACKFILL_AUTO_LOTE_ESTRUTURAS = 5;   // estruturas por rodada (1 chamada Gemini cada)
var BACKFILL_AUTO_LOTE_EMBEDDINGS = 10;  // embeddings por rodada (1 chamada à API de
                                         // embeddings cada — cota separada e generosa)
var BACKFILL_AUTO_MIN_RESTANTE_MS = 60 * 1000; // margem de segurança: só inicia uma
                                               // fase de backfill com pelo menos
                                               // isso sobrando do orçamento

// Valores válidos dos enums do banco (validação antes do INSERT).
var ENUMS = {
  nivel_consciencia: ['unaware', 'problem_aware', 'solution_aware', 'product_aware', 'most_aware'],
  tipo_hook: ['pergunta', 'afirmacao_polemica', 'historia', 'dado', 'pattern_interrupt', 'outro'],
  estrutura: ['pas', 'aida', 'depoimento', 'demonstracao', 'lista', 'outro'],
  formato: ['talking_head', 'ugc', 'motion', 'estatico', 'screencast', 'outro'],
  plataforma_origem: ['instagram', 'facebook', 'tiktok', 'youtube', 'outro'],
  funil: ['ipa', 'cpa', 'mvc', 'mfo', 'referencia_geral']
};

// ---------------------------------------------------------------------------
// Prompt de transcrição + classificação (embutido, em pt-BR)
// ---------------------------------------------------------------------------

var PROMPT_CLASSIFICACAO = [
  'Você é um analista de anúncios de resposta direta. Analise o arquivo anexado',
  '(vídeo ou imagem de um anúncio) e devolva EXCLUSIVAMENTE um JSON válido,',
  'sem markdown, sem cercas de código, sem texto antes ou depois.',
  '',
  'REGRAS GERAIS:',
  '- Transcreva o áudio INTEGRALMENTE no idioma original (pt-BR esperado).',
  '  NÃO traduza, NÃO resuma, NÃO corrija a fala.',
  '- Se o arquivo for uma IMAGEM: "transcricao" recebe todo o texto visível',
  '  (OCR completo) e "hook_3s" recebe a headline principal da peça.',
  '- "hook_3s": transcrição exata do que é dito nos 3 primeiros segundos do',
  '  vídeo. Se não houver fala nesses 3 segundos, descreva o que aparece na',
  '  tela entre colchetes, ex.: "[close no rosto, texto na tela: PARE DE...]".',
  '- Classificação DESCRITIVA apenas: NÃO infira métricas de performance,',
  '  NÃO julgue se o anúncio é bom ou ruim.',
  '- Para os campos de enumeração, use ESTRITAMENTE um dos valores listados.',
  '  Se não encaixar, use "outro". NUNCA invente um valor novo.',
  '',
  'NÍVEL DE CONSCIÊNCIA (Eugene Schwartz) — escolha um:',
  '- "unaware": o público nem sabe que tem o problema; o anúncio precisa',
  '  despertar a dor ou usar identificação/história antes de falar de solução.',
  '- "problem_aware": sente o problema mas não conhece soluções; o anúncio',
  '  agita a dor e apresenta que existe saída.',
  '- "solution_aware": conhece os tipos de solução, mas não o produto',
  '  específico; o anúncio diferencia o mecanismo/abordagem.',
  '- "product_aware": já conhece o produto mas não está convencido; o anúncio',
  '  traz prova, comparação, oferta, quebra de objeção.',
  '- "most_aware": já conhece e confia; o anúncio é oferta direta, preço,',
  '  bônus, urgência.',
  '',
  'SOFISTICAÇÃO DE MERCADO (Eugene Schwartz) — inteiro de 1 a 5:',
  '- 1: mercado novo; promessa direta e simples já funciona.',
  '- 2: concorrência copiou; promessa ampliada/mais forte que a dos outros.',
  '- 3: promessas gastas; entra o MECANISMO (o "como" único da solução).',
  '- 4: mecanismos concorrentes; mecanismo ampliado/melhorado ("2ª geração").',
  '- 5: mercado exausto; identificação, experiência e conexão com o público',
  '  no lugar de promessa.',
  '',
  'TIPO DE HOOK — escolha um: "pergunta", "afirmacao_polemica", "historia",',
  '"dado", "pattern_interrupt", "outro".',
  '',
  'ESTRUTURA — escolha um: "pas" (problema-agitação-solução), "aida",',
  '"depoimento", "demonstracao", "lista", "outro".',
  '',
  'FORMATO — escolha um: "talking_head", "ugc", "motion", "estatico",',
  '"screencast", "outro".',
  '',
  'PLATAFORMA DE ORIGEM — se identificável por marcas visuais (UI, marca',
  'd\'água, proporção típica): "instagram", "facebook", "tiktok", "youtube",',
  '"outro". Se não der para saber, use null.',
  '',
  'ESTRUTURA DO ROTEIRO — extraia a ARQUITETURA PERSUASIVA do anúncio, de',
  'forma neutra e "coringa": uma arquitetura persuasiva transplantável — o',
  'leitor deve conseguir aplicar a mesma estrutura para vender QUALQUER',
  'produto em QUALQUER nicho. NÃO é um resumo do que acontece no anúncio; é',
  'o esqueleto persuasivo por trás dele.',
  '',
  'PROIBIÇÕES: NUNCA cite produto, marca, nicho, persona ou elemento de',
  'cenário específicos do anúncio. Qualquer especificidade vira um',
  '{PLACEHOLDER} descritivo entre chaves, dizendo o que encaixar ali — ex.:',
  '{MÉTRICA QUE O PÚBLICO FINGE IGNORAR}, {OBJEÇÃO PRINCIPAL},',
  '{FERRAMENTA/AUTORIDADE DO NICHO}.',
  '',
  'FORMATO DE CADA BLOCO: [FUNÇÃO NARRATIVA — gatilho psicológico: instrução',
  'do que encaixar]. Mantenha a sequência temporal do anúncio, com os blocos',
  'entre colchetes separados por ponto.',
  '',
  'EXEMPLO RUIM (literal — só descreve UM anúncio; NÃO faça assim):',
  '"[HOOK: leitura de crítica da audiência sobre fingir status]. [CENA DE',
  'ROTINA: assistente virtual monitora o nível de status do personagem e',
  'exige postagens fabricadas de luxo]."',
  '',
  'EXEMPLO BOM (coringa — o mesmo trecho, generalizado; faça assim):',
  '"[HOOK — medo de julgamento social: abre com uma crítica/fofoca que o',
  'público teme receber sobre {COMPORTAMENTO QUE FINGE}]. [CENA DE ROTINA —',
  'personificação da pressão: uma autoridade/ferramenta cobra do personagem',
  '{MÉTRICA DO NICHO} e o empurra a manter as aparências]."',
  '',
  'Gere APENAS no estilo do exemplo bom. Antes de responder, verifique: esta',
  'estrutura funcionaria para um produto totalmente diferente? Se não,',
  'generalize mais. Se o arquivo for uma IMAGEM: aplique o mesmo processo à',
  'headline/copy visível na peça.',
  '',
  'FORMATO DA RESPOSTA — JSON com exatamente estas chaves:',
  '{',
  '  "transcricao": string,            // áudio integral; imagem = OCR completo',
  '  "hook_3s": string,                // 3 primeiros segundos; imagem = headline',
  '  "nivel_consciencia": string,      // um dos 5 valores acima',
  '  "sofisticacao_mercado": number,   // inteiro 1-5',
  '  "tipo_hook": string,',
  '  "estrutura": string,',
  '  "formato": string,',
  '  "mecanismo_promessa": string,     // promessa central e mecanismo, 1-2 frases',
  '  "duracao_segundos": number,       // duração do vídeo; imagem = null',
  '  "tem_legenda_queimada": boolean,  // legendas gravadas no vídeo; imagem = false',
  '  "resumo_visual": string,          // descrição objetiva do que aparece na tela',
  '  "plataforma_origem": string|null,',
  '  "estrutura_roteiro": string       // arquitetura coringa: blocos [FUNÇÃO — gatilho: ...] com {PLACEHOLDERS}',
  '}'
].join('\n');

// ---------------------------------------------------------------------------
// Configuração
// ---------------------------------------------------------------------------

function getConfig_() {
  var props = PropertiesService.getScriptProperties();
  var keys = [
    'GEMINI_API_KEY', 'SUPABASE_URL', 'SUPABASE_SERVICE_KEY',
    'FOLDER_INBOX_ID', 'FOLDER_PROCESSADOS_ID', 'FOLDER_FALHAS_ID'
  ];
  var cfg = {};
  var faltando = [];
  keys.forEach(function (k) {
    var v = props.getProperty(k);
    if (!v) faltando.push(k);
    cfg[k] = v;
  });
  if (faltando.length) {
    throw new Error('Script Properties faltando: ' + faltando.join(', ') +
      '. Configure em Configurações do projeto → Propriedades do script.');
  }
  cfg.SUPABASE_URL = cfg.SUPABASE_URL.replace(/\/+$/, '');
  // Propriedades OPCIONAIS: permitem trocar os modelos sem editar o código.
  cfg.GEMINI_MODEL = props.getProperty('GEMINI_MODEL') || GEMINI_MODEL_PADRAO;
  cfg.EMBEDDING_MODEL = props.getProperty('EMBEDDING_MODEL') || EMBEDDING_MODEL_PADRAO;
  return cfg;
}

/**
 * Rode UMA VEZ manualmente para instalar o trigger de 30 em 30 minutos.
 * (Remove triggers antigos do processInbox antes, para não duplicar.)
 */
function setupTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'processInbox') {
      ScriptApp.deleteTrigger(t);
    }
  });
  ScriptApp.newTrigger('processInbox')
    .timeBased()
    .everyMinutes(30)
    .create();
  Logger.log('Trigger instalado: processInbox a cada 30 minutos.');
}

// ---------------------------------------------------------------------------
// Fluxo principal
// ---------------------------------------------------------------------------

/**
 * Processa a pasta Inbox. É a função chamada pelo trigger — e também a que
 * você roda manualmente para testar. Depois do Inbox, se sobrar tempo na
 * rodada, executa os backfills oportunistas (miniaturas e estruturas) em
 * lotes pequenos — veja rodarBackfillsOportunistas_.
 */
function processInbox() {
  var inicio = Date.now();
  var prazo = inicio + TIME_BUDGET_MS;
  var cfg = getConfig_();
  var inbox = DriveApp.getFolderById(cfg.FOLDER_INBOX_ID);
  var files = inbox.getFiles();
  var processados = 0;
  var geminiIndisponivel = false;
  var transitoriosConsecutivos = 0;

  while (files.hasNext()) {
    if (Date.now() - inicio > TIME_BUDGET_MS) {
      Logger.log('Tempo de execução perto do limite; o restante fica para a próxima rodada.');
      break;
    }

    var file = files.next();
    var mime = file.getMimeType() || '';
    var mediaType = mime.indexOf('video/') === 0 ? 'video'
      : mime.indexOf('image/') === 0 ? 'image'
        : null;

    if (!mediaType) {
      Logger.log('Ignorando (MIME não suportado: %s): %s', mime, file.getName());
      continue;
    }

    try {
      var resultado = processarArquivo_(cfg, file, mediaType, mime, prazo);
      if (resultado && resultado.erroTransitorio) {
        // Erro transitório (cota esgotada ou instabilidade tipo 503) NESTE
        // arquivo: ele é PULADO — fica no Inbox, sem registrar falha nem
        // mover nada — e a rodada segue para o próximo, para um arquivo que
        // o Gemini rejeita sempre (ex.: 500 determinístico) não travar a
        // fila dos demais. Só MAX_TRANSITORIOS_CONSECUTIVOS arquivos
        // SEGUIDOS falhando de forma transitória indicam indisponibilidade
        // GERAL do Gemini (cota do dia ou instabilidade) — aí sim a rodada
        // encerra, e os arquivos restantes ficam para as próximas.
        transitoriosConsecutivos++;
        Logger.log('Gemini instável — %s fica no Inbox para a próxima rodada; pulando para o próximo arquivo.', file.getName());
        if (transitoriosConsecutivos >= MAX_TRANSITORIOS_CONSECUTIVOS) {
          Logger.log('%s arquivos seguidos com erro transitório — provável indisponibilidade geral do Gemini; encerrando a rodada (os arquivos restantes ficam no Inbox para as próximas).',
            String(transitoriosConsecutivos));
          geminiIndisponivel = true;
          break;
        }
        continue;
      }
      transitoriosConsecutivos = 0;
      processados++;
    } catch (e) {
      // Erro inesperado: loga e deixa o arquivo no Inbox para a próxima rodada.
      console.error('Erro inesperado com "' + file.getName() + '": ' + e.message);
    }
  }

  Logger.log('Rodada concluída. Arquivos processados: %s', String(processados));

  rodarBackfillsOportunistas_(cfg, inicio, geminiIndisponivel);
}

/**
 * Backfills oportunistas: usa o tempo que sobrou da rodada do trigger para
 * completar, em lotes pequenos, registros antigos sem thumb_base64 e sem
 * estrutura_roteiro. Ao longo das rodadas (a cada 30 min) todo o acervo
 * converge, sem precisar rodar os backfills manuais.
 *
 * Garantias:
 *   - Cada fase é isolada por try/catch: falha de backfill NUNCA afeta o
 *     processamento do Inbox (que já terminou) nem a outra fase.
 *   - Só inicia uma fase com pelo menos BACKFILL_AUTO_MIN_RESTANTE_MS
 *     sobrando do orçamento da rodada (margem de segurança).
 *   - Se o Gemini se mostrou indisponível EM GERAL durante o Inbox
 *     (MAX_TRANSITORIOS_CONSECUTIVOS arquivos seguidos com erro transitório —
 *     cota esgotada ou instabilidade tipo 503), a fase de estruturas (que
 *     chama o Gemini) nem tenta — seria mais um erro na certa. A fase de
 *     miniaturas roda mesmo assim: ela não usa o Gemini.
 */
function rodarBackfillsOportunistas_(cfg, inicio, geminiIndisponivel) {
  var prazo = inicio + TIME_BUDGET_MS;

  // Fase (a): miniaturas pendentes — só Drive API, sem Gemini.
  try {
    if (prazo - Date.now() < BACKFILL_AUTO_MIN_RESTANTE_MS) {
      Logger.log('Backfill de miniaturas: sem tempo restante nesta rodada; fica para a próxima.');
    } else {
      executarBackfillThumbnails_(cfg, prazo, BACKFILL_AUTO_LOTE_THUMBS);
    }
  } catch (e) {
    console.error('Backfill de miniaturas falhou (não afeta o Inbox): ' + e.message);
  }

  // Fase (b): estruturas de roteiro pendentes — chamadas só de texto ao Gemini.
  try {
    if (geminiIndisponivel) {
      Logger.log('Backfill de estruturas: pulado nesta rodada (Gemini indisponível durante o Inbox — cota ou instabilidade).');
    } else if (prazo - Date.now() < BACKFILL_AUTO_MIN_RESTANTE_MS) {
      Logger.log('Backfill de estruturas: sem tempo restante nesta rodada; fica para a próxima.');
    } else {
      executarBackfillEstruturas_(cfg, prazo, BACKFILL_AUTO_LOTE_ESTRUTURAS);
    }
  } catch (e) {
    console.error('Backfill de estruturas falhou (não afeta o Inbox): ' + e.message);
  }

  // Fase (c): embeddings pendentes — chamadas à API de embeddings do Gemini.
  // Roda mesmo com a cota de generateContent esgotada: a cota de embedContent
  // é SEPARADA (e bem mais generosa); um erro transitório aqui (429 ou
  // instabilidade) é tratado dentro da fase, que encerra graciosamente.
  try {
    if (prazo - Date.now() < BACKFILL_AUTO_MIN_RESTANTE_MS) {
      Logger.log('Backfill de embeddings: sem tempo restante nesta rodada; fica para a próxima.');
    } else {
      executarBackfillEmbeddings_(cfg, prazo, BACKFILL_AUTO_LOTE_EMBEDDINGS);
    }
  } catch (e) {
    console.error('Backfill de embeddings falhou (não afeta o Inbox): ' + e.message);
  }
}

/**
 * Processa um único arquivo do Inbox. Todo caminho termina em exatamente um
 * destes estados:
 *   - movido para Processados + registro 'ok';
 *   - movido para Falhas + registro de falha ('too_large' ou 'gemini_error' —
 *     inclusive o erro transitório promovido a permanente após
 *     MAX_RODADAS_TRANSITORIAS_POR_ARQUIVO rodadas);
 *   - deixado no Inbox SEM gravar nada no banco, retornando
 *     { erroTransitorio: true } (Gemini indisponível para este arquivo nesta
 *     rodada: cota esgotada ou instabilidade transitória tipo 503), com o
 *     contador de rodadas transitórias do arquivo incrementado em Script
 *     Properties — o chamador PULA o arquivo e segue para o próximo.
 * Em todo desfecho terminal (ok/gemini_error/too_large) o contador de rodadas
 * transitórias do arquivo é apagado.
 *
 * `prazo` (timestamp ms) é o orçamento de tempo da rodada: a espera antes da
 * retentativa de erro transitório (e o poll de upload do Gemini) só continuam
 * enquanto couberem nele.
 */
function processarArquivo_(cfg, file, mediaType, mime, prazo) {
  var fileId = file.getId();
  var fileName = file.getName();
  Logger.log('Processando: %s (%s)', fileName, mime);

  // Idempotência (1ª barreira): já existe registro para este drive_file_id?
  // Registro 'ok' → nada a refazer. Registro de falha (gemini_error/too_large)
  // → reprocessa e ATUALIZA a linha existente, para o fluxo de recuperação
  // "arraste de volta para o Inbox" funcionar de verdade.
  var existente = buscarRegistroExistente_(cfg, fileId);
  if (existente && existente.processing_status === 'ok') {
    Logger.log('Já registrado com sucesso no Supabase, só movendo para Processados: %s', fileName);
    moverParaProcessados_(cfg, file);
    limparContadorTransitorio_(fileId);
    return;
  }
  if (existente) {
    Logger.log('Registro existente com status "%s" — reprocessando e atualizando: %s',
      String(existente.processing_status), fileName);
  }

  var convencao = parseNomeArquivo_(fileName);

  // Arquivo grande demais: registra e move para Falhas.
  if (file.getSize() > MAX_FILE_BYTES) {
    Logger.log('Arquivo > 50 MB (%s bytes), movendo para Falhas: %s', String(file.getSize()), fileName);
    salvarNoSupabase_(cfg, montarRegistroBase_(file, mediaType, 'too_large', convencao), existente);
    moverPara_(file, cfg.FOLDER_FALHAS_ID);
    limparContadorTransitorio_(fileId);
    return;
  }

  // Upload para a Gemini File API + classificação (com 1 retry no parse).
  // Erro TRANSITÓRIO (cota 429 ou instabilidade 5xx/UNAVAILABLE) NÃO é falha
  // do arquivo: espera 20 s (se couber no budget de tempo da rodada) e tenta
  // 1 vez de novo; se continuar transitório, incrementa o contador de rodadas
  // do arquivo e sinaliza ao chamador, deixando o arquivo intocado no Inbox —
  // exceto quando o contador atinge MAX_RODADAS_TRANSITORIAS_POR_ARQUIVO, aí
  // o erro é promovido a permanente (gemini_error + Falhas).
  var classificacao = null;
  try {
    classificacao = analisarComGemini_(cfg, file, mime, prazo);
  } catch (e) {
    if (e && e.erroTransitorio) {
      if (prazo && Date.now() + ESPERA_TRANSITORIA_MS > prazo) {
        Logger.log('Erro transitório do Gemini e sem tempo para retentativa nesta rodada: %s', fileName);
        return registrarTransitorioOuEscalar_(cfg, file, mediaType, convencao, existente);
      }
      Logger.log('Erro transitório do Gemini (%s); aguardando %s s para uma única retentativa: %s',
        e.message.slice(0, 120), String(ESPERA_TRANSITORIA_MS / 1000), fileName);
      Utilities.sleep(ESPERA_TRANSITORIA_MS);
      try {
        classificacao = analisarComGemini_(cfg, file, mime, prazo);
      } catch (e2) {
        if (e2 && e2.erroTransitorio) {
          return registrarTransitorioOuEscalar_(cfg, file, mediaType, convencao, existente);
        }
        console.error('Falha no Gemini para "' + fileName + '": ' + e2.message);
      }
    } else {
      console.error('Falha no Gemini para "' + fileName + '": ' + e.message);
    }
  }

  if (!classificacao) {
    salvarNoSupabase_(cfg, montarRegistroBase_(file, mediaType, 'gemini_error', convencao), existente);
    moverPara_(file, cfg.FOLDER_FALHAS_ID);
    limparContadorTransitorio_(fileId);
    return;
  }

  var registro = montarRegistroBase_(file, mediaType, 'ok', convencao);
  aplicarClassificacao_(registro, classificacao, mediaType);
  // Embedding para a busca semântica. Tolerante: falha (inclusive erro
  // transitório que persista após a retentativa) grava
  // null e segue — o backfill oportunista completa nas próximas rodadas.
  // Entra tanto no INSERT quanto no PATCH de reprocesso (atualizarNoSupabase_
  // não o exclui do payload).
  registro.embedding = gerarEmbeddingSeguro_(cfg, registro);
  salvarNoSupabase_(cfg, registro, existente);
  moverParaProcessados_(cfg, file);
  limparContadorTransitorio_(fileId);
  Logger.log('OK: %s', fileName);
}

/**
 * Registra mais uma rodada de erro transitório para o arquivo e decide entre
 * pular ou escalar. O contador vive em Script Properties
 * ("transient:<fileId>"), e NÃO no banco nem no próprio arquivo: um arquivo
 * novo ainda não tem registro no banco (e o contrato do erro transitório é
 * não gravar NADA), e a descrição do arquivo no Drive é visível ao usuário —
 * Script Properties é o único lugar invisível e persistente entre rodadas.
 *
 * Enquanto o contador for menor que MAX_RODADAS_TRANSITORIAS_POR_ARQUIVO,
 * devolve { erroTransitorio: true } (o arquivo fica no Inbox e o chamador o
 * pula). Ao atingir o limite, o erro deixa de ser tratado como transitório —
 * na prática é um erro persistente DAQUELE arquivo (ex.: 500 determinístico
 * do Gemini em certos vídeos): registra processing_status='gemini_error' pelo
 * caminho normal, move para Falhas, apaga o contador e retorna undefined
 * (desfecho terminal, como qualquer erro permanente).
 */
function registrarTransitorioOuEscalar_(cfg, file, mediaType, convencao, existente) {
  var fileId = file.getId();
  var n = lerContadorTransitorio_(fileId) + 1;
  if (n < MAX_RODADAS_TRANSITORIAS_POR_ARQUIVO) {
    PropertiesService.getScriptProperties()
      .setProperty(PROP_TRANSITORIO_PREFIXO + fileId, String(n));
    Logger.log('Rodada com erro transitório %s/%s para "%s".',
      String(n), String(MAX_RODADAS_TRANSITORIAS_POR_ARQUIVO), file.getName());
    return { erroTransitorio: true };
  }
  Logger.log('Erro transitório persistente após %s rodadas — promovendo a gemini_error e movendo para Falhas: %s',
    String(MAX_RODADAS_TRANSITORIAS_POR_ARQUIVO), file.getName());
  salvarNoSupabase_(cfg, montarRegistroBase_(file, mediaType, 'gemini_error', convencao), existente);
  moverPara_(file, cfg.FOLDER_FALHAS_ID);
  limparContadorTransitorio_(fileId);
}

/** Lê o nº de rodadas em que o arquivo já falhou de forma transitória (0 se nunca). */
function lerContadorTransitorio_(fileId) {
  var v = PropertiesService.getScriptProperties()
    .getProperty(PROP_TRANSITORIO_PREFIXO + fileId);
  var n = parseInt(v, 10);
  return (isNaN(n) || n < 0) ? 0 : n;
}

/**
 * Apaga o contador de rodadas transitórias do arquivo — chamado em TODO
 * desfecho terminal (ok/gemini_error/too_large), para o contador não vazar
 * para um eventual reprocesso futuro do mesmo arquivo.
 */
function limparContadorTransitorio_(fileId) {
  PropertiesService.getScriptProperties()
    .deleteProperty(PROP_TRANSITORIO_PREFIXO + fileId);
}

/** Pipeline completo do Gemini para um arquivo: upload + classificação. */
function analisarComGemini_(cfg, file, mime, prazo) {
  var geminiFile = uploadParaGemini_(cfg, file, mime, prazo);
  return classificarComRetry_(cfg, geminiFile);
}

// ---------------------------------------------------------------------------
// Convenção opcional de nome: "funil - anotação livre.mp4"
// ---------------------------------------------------------------------------

/**
 * Se o nome seguir "funil - anotação livre.ext" (prefixo ipa/cpa/mvc/mfo/
 * referencia_geral, case-insensitive, separador " - "), preenche funil e
 * por_que_salvei. Caso contrário, retorna campos nulos.
 */
function parseNomeArquivo_(fileName) {
  var semExtensao = fileName.replace(/\.[^.]+$/, '');
  var m = semExtensao.match(/^(ipa|cpa|mvc|mfo|referencia_geral)\s+-\s+(.+)$/i);
  if (!m) return { funil: null, por_que_salvei: null };
  return {
    funil: m[1].toLowerCase(),
    por_que_salvei: m[2].trim() || null
  };
}

// ---------------------------------------------------------------------------
// Montagem e validação do registro
// ---------------------------------------------------------------------------

function montarRegistroBase_(file, mediaType, status, convencao) {
  return {
    drive_file_id: file.getId(),
    drive_folder: nomePastaPai_(file),
    file_name: file.getName(),
    media_type: mediaType,
    processing_status: status,
    // Miniatura autocontida (data URI): entra tanto no INSERT quanto no
    // PATCH de reprocesso, pois atualizarNoSupabase_ não a exclui do payload.
    thumb_base64: gerarThumbBase64_(file),
    funil: convencao.funil,
    por_que_salvei: convencao.por_que_salvei,
    origem: 'externo'
  };
}

/**
 * Gera a miniatura do arquivo como data URI (base64), para a galeria não
 * depender da URL de thumbnail do Drive (que o navegador bloqueia por ser
 * requisição third-party sem cookies).
 *
 * Cadeia de tentativas:
 *   1. file.getThumbnail() do DriveApp — funciona para imagens, mas devolve
 *      null para a maioria dos vídeos (limitação conhecida do método).
 *   2. Fallback: thumbnailLink da Drive API v3 via UrlFetchApp, usando o
 *      token OAuth que o script já tem (nenhum serviço avançado necessário).
 *      O Drive gera miniatura de vídeo no servidor; ela só não é exposta
 *      pelo getThumbnail().
 *   3. Miniatura acima de MAX_THUMB_BASE64_CHARS → tenta a versão MENOR
 *      (=s220) pela Drive API antes de desistir; só grava null se a pequena
 *      também estourar o limite (ou não existir).
 *   4. Tudo falhou → null, com log nomeando o arquivo.
 *
 * Compartilhada entre a ingestão (montarRegistroBase_) e o backfill de
 * miniaturas (executarBackfillThumbnails_) — o fallback vale para os dois.
 * NUNCA lança erro: falha de miniatura não pode derrubar o processamento do
 * arquivo.
 */
function gerarThumbBase64_(file) {
  try {
    var blob = file.getThumbnail();
    if (!blob || blob.getBytes().length === 0) {
      blob = buscarThumbnailPelaDriveApi_(file, THUMB_TAMANHO_PADRAO);
    }
    if (!blob) {
      Logger.log('Sem miniatura disponível (getThumbnail e Drive API) para: %s', file.getName());
      return null;
    }
    var base64 = Utilities.base64Encode(blob.getBytes());
    if (base64.length > MAX_THUMB_BASE64_CHARS) {
      Logger.log('Miniatura grande demais (%s chars em base64); tentando a versão menor (=s%s): %s',
        String(base64.length), String(THUMB_TAMANHO_REDUZIDO), file.getName());
      var blobMenor = buscarThumbnailPelaDriveApi_(file, THUMB_TAMANHO_REDUZIDO);
      if (!blobMenor) {
        Logger.log('Versão menor da miniatura indisponível, gravando null: %s', file.getName());
        return null;
      }
      var base64Menor = Utilities.base64Encode(blobMenor.getBytes());
      if (base64Menor.length > MAX_THUMB_BASE64_CHARS) {
        Logger.log('Miniatura menor (=s%s) ainda grande demais (%s chars em base64), gravando null: %s',
          String(THUMB_TAMANHO_REDUZIDO), String(base64Menor.length), file.getName());
        return null;
      }
      return 'data:' + blobMenor.getContentType() + ';base64,' + base64Menor;
    }
    return 'data:' + blob.getContentType() + ';base64,' + base64;
  } catch (e) {
    Logger.log('Falha ao gerar miniatura de "%s" (seguindo com null): %s',
      file.getName(), e.message);
    return null;
  }
}

/**
 * Fallback de miniatura: busca o thumbnailLink do arquivo na Drive API v3 e
 * baixa a imagem. Usa ScriptApp.getOAuthToken() — o escopo do Drive já foi
 * concedido ao script por causa do DriveApp, então não é preciso habilitar
 * o serviço avançado do Drive nem autorizar nada de novo.
 *
 * O thumbnailLink vem assinado (costuma funcionar sem header); se o download
 * simples não devolver 200, repete UMA vez com o Bearer token. `tamanho` é o
 * lado maior em px pedido ao Drive (sufixo =sNNN do link) — a ingestão usa
 * THUMB_TAMANHO_PADRAO e o fallback de miniatura grande demais usa
 * THUMB_TAMANHO_REDUZIDO. Retorna o Blob da miniatura ou null.
 */
function buscarThumbnailPelaDriveApi_(file, tamanho) {
  var token = ScriptApp.getOAuthToken();
  var meta = UrlFetchApp.fetch(
    'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(file.getId()) +
    '?fields=thumbnailLink&supportsAllDrives=true', {
      headers: { Authorization: 'Bearer ' + token },
      muteHttpExceptions: true
    });
  if (meta.getResponseCode() >= 300) {
    Logger.log('Drive API não devolveu metadados da miniatura (%s) para: %s',
      String(meta.getResponseCode()), file.getName());
    return null;
  }
  var link = JSON.parse(meta.getContentText()).thumbnailLink;
  if (!link) {
    Logger.log('Drive API sem thumbnailLink para: %s', file.getName());
    return null;
  }

  // O link vem com "=s220" no final (miniatura pequena); troca o sufixo pelo
  // tamanho pedido — s400 na ingestão (galeria sem pixelar), s220 no fallback
  // de miniatura grande demais.
  link = link.replace(/=s\d+$/, '=s' + String(tamanho));

  var res = UrlFetchApp.fetch(link, { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) {
    // Alguns links exigem autenticação: repete uma vez com o token.
    res = UrlFetchApp.fetch(link, {
      headers: { Authorization: 'Bearer ' + token },
      muteHttpExceptions: true
    });
  }
  if (res.getResponseCode() !== 200) {
    Logger.log('Download do thumbnailLink falhou (%s) para: %s',
      String(res.getResponseCode()), file.getName());
    return null;
  }
  return res.getBlob();
}

function nomePastaPai_(file) {
  var parents = file.getParents();
  return parents.hasNext() ? parents.next().getName() : null;
}

/**
 * Copia os campos classificados pelo Gemini para o registro, validando os
 * enums. Valor fora do enum → 'outro' (quando o enum tem 'outro') ou null,
 * sempre com Logger.log do descarte.
 */
function aplicarClassificacao_(registro, c, mediaType) {
  registro.transcricao = normalizarTexto_(c.transcricao);
  registro.hook_3s = normalizarTexto_(c.hook_3s);
  registro.mecanismo_promessa = normalizarTexto_(c.mecanismo_promessa);
  registro.resumo_visual = normalizarTexto_(c.resumo_visual);
  // Template do roteiro com placeholders [entre colchetes]. Entra tanto no
  // INSERT quanto no PATCH de reprocesso (atualizarNoSupabase_ não o exclui).
  registro.estrutura_roteiro = normalizarTexto_(c.estrutura_roteiro);

  registro.nivel_consciencia = validarEnum_('nivel_consciencia', c.nivel_consciencia, null);
  registro.tipo_hook = validarEnum_('tipo_hook', c.tipo_hook, 'outro');
  registro.estrutura = validarEnum_('estrutura', c.estrutura, 'outro');
  registro.formato = validarEnum_('formato', c.formato, 'outro');
  registro.plataforma_origem = c.plataforma_origem == null
    ? null
    : validarEnum_('plataforma_origem', c.plataforma_origem, 'outro');

  var sof = parseInt(c.sofisticacao_mercado, 10);
  if (isNaN(sof) || sof < 1 || sof > 5) {
    if (c.sofisticacao_mercado != null) {
      Logger.log('sofisticacao_mercado fora de 1-5 (%s), descartando.', String(c.sofisticacao_mercado));
    }
    registro.sofisticacao_mercado = null;
  } else {
    registro.sofisticacao_mercado = sof;
  }

  var dur = parseInt(c.duracao_segundos, 10);
  registro.duracao_segundos = (mediaType === 'image' || isNaN(dur) || dur < 0) ? null : dur;
  registro.tem_legenda_queimada = mediaType === 'image' ? false : c.tem_legenda_queimada === true;
}

function validarEnum_(campo, valor, fallback) {
  if (valor == null || valor === '') return null; // campo ausente fica null
  var v = String(valor).trim().toLowerCase();
  if (ENUMS[campo].indexOf(v) !== -1) return v;
  Logger.log('Valor fora do enum em %s: "%s" → usando %s', campo, String(valor), String(fallback));
  return fallback;
}

function normalizarTexto_(v) {
  if (v == null) return null;
  var s = String(v).trim();
  return s === '' ? null : s;
}

// ---------------------------------------------------------------------------
// Gemini — File API (upload resumable) + generateContent
// ---------------------------------------------------------------------------

/**
 * Monta e lança o erro de uma resposta HTTP do Gemini, marcando com
 * erroTransitorio=true os erros que se resolvem sozinhos com o tempo — para o
 * chamador distinguir "tente mais tarde" de falha real do arquivo:
 *   - cota esgotada: HTTP 429 ou corpo com RESOURCE_EXHAUSTED;
 *   - instabilidade do serviço: HTTP 500/502/503/504 ou corpo com status
 *     UNAVAILABLE/INTERNAL (ex.: 503 "This model is currently experiencing
 *     high demand").
 * Todo o resto (400 inválido, 404 de modelo etc.) é permanente: sobe sem a
 * marca e o arquivo vai a Falhas pelos caminhos normais.
 */
function lancarErroGemini_(etapa, res) {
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
 * Sobe o arquivo para a Gemini File API (protocolo resumable) e espera o
 * estado ACTIVE. O poll respeita também o `prazo` da rodada (quando
 * informado) — sem isso, um vídeo lento de processar podia consumir a rodada
 * inteira sozinho (60 iterações × 5 s = 5 min). Retorna { uri, mimeType }.
 */
function uploadParaGemini_(cfg, file, mime, prazo) {
  var bytes = file.getBlob().getBytes();

  // Passo 1: iniciar a sessão resumable.
  // A chave vai no header x-goog-api-key (nunca na URL): erros do UrlFetchApp
  // embutem a URL completa na mensagem, o que vazaria a chave nos logs.
  var start = UrlFetchApp.fetch(GEMINI_BASE + '/upload/v1beta/files', {
    method: 'post',
    contentType: 'application/json',
    headers: {
      'x-goog-api-key': cfg.GEMINI_API_KEY,
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(bytes.length),
      'X-Goog-Upload-Header-Content-Type': mime
    },
    payload: JSON.stringify({ file: { display_name: file.getName() } }),
    muteHttpExceptions: true
  });
  if (start.getResponseCode() >= 300) {
    lancarErroGemini_('Gemini upload start', start);
  }
  var headers = start.getAllHeaders();
  var uploadUrl = headers['X-Goog-Upload-URL'] || headers['x-goog-upload-url'];
  if (!uploadUrl) throw new Error('Gemini não retornou X-Goog-Upload-URL.');

  // Passo 2: enviar os bytes e finalizar.
  var up = UrlFetchApp.fetch(uploadUrl, {
    method: 'post',
    contentType: mime,
    headers: {
      'x-goog-api-key': cfg.GEMINI_API_KEY,
      'X-Goog-Upload-Command': 'upload, finalize',
      'X-Goog-Upload-Offset': '0'
    },
    payload: bytes,
    muteHttpExceptions: true
  });
  if (up.getResponseCode() >= 300) {
    lancarErroGemini_('Gemini upload', up);
  }
  var info = JSON.parse(up.getContentText()).file;

  // Passo 3: poll até ACTIVE (vídeos passam por PROCESSING).
  var tentativas = 0;
  while (info.state === 'PROCESSING' && tentativas < 60 && (!prazo || Date.now() < prazo)) {
    Utilities.sleep(5000);
    tentativas++;
    var res = UrlFetchApp.fetch(GEMINI_BASE + '/v1beta/' + info.name, {
      headers: { 'x-goog-api-key': cfg.GEMINI_API_KEY },
      muteHttpExceptions: true
    });
    if (res.getResponseCode() >= 300) {
      lancarErroGemini_('Gemini poll', res);
    }
    info = JSON.parse(res.getContentText());
  }
  if (info.state !== 'ACTIVE') {
    var errEstado = new Error('Arquivo no Gemini não ficou ACTIVE (estado: ' + info.state + ').');
    if (info.state === 'PROCESSING') {
      // Ainda processando após o timeout do poll (ou o orçamento de tempo da
      // rodada acabou): transitório — o arquivo fica no Inbox e a próxima
      // rodada tenta de novo (até o limite de rodadas por arquivo). Estado
      // FAILED segue permanente (vai a Falhas): senão um arquivo que o Gemini
      // não consegue processar reciclaria no Inbox para sempre.
      errEstado.erroTransitorio = true;
    }
    throw errEstado;
  }
  return { uri: info.uri, mimeType: info.mimeType || mime };
}

/**
 * Chama o modelo e faz parsing defensivo do JSON. Se a 1ª tentativa falhar
 * (rede, resposta vazia ou JSON inválido), tenta 1 vez de novo.
 * Retorna o objeto classificado, ou null se as duas tentativas falharem.
 * Erro TRANSITÓRIO (cota 429 ou instabilidade 5xx) NÃO consome o retry de
 * parse: o erro sobe direto para quem chamou, que aplica a espera longa
 * própria de erros transitórios.
 */
function classificarComRetry_(cfg, geminiFile) {
  for (var tentativa = 1; tentativa <= 2; tentativa++) {
    try {
      return chamarGemini_(cfg, geminiFile);
    } catch (e) {
      if (e && e.erroTransitorio) throw e;
      Logger.log('Tentativa %s de classificação falhou: %s', String(tentativa), e.message);
      if (tentativa === 1) Utilities.sleep(3000);
    }
  }
  return null;
}

function chamarGemini_(cfg, geminiFile) {
  var res = UrlFetchApp.fetch(
    GEMINI_BASE + '/v1beta/models/' + cfg.GEMINI_MODEL + ':generateContent', {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': cfg.GEMINI_API_KEY },
      payload: JSON.stringify({
        contents: [{
          parts: [
            { file_data: { file_uri: geminiFile.uri, mime_type: geminiFile.mimeType } },
            { text: PROMPT_CLASSIFICACAO }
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
    lancarErroGemini_('generateContent', res);
  }

  var body = JSON.parse(res.getContentText());
  var texto = body && body.candidates && body.candidates[0] &&
    body.candidates[0].content && body.candidates[0].content.parts &&
    body.candidates[0].content.parts[0] && body.candidates[0].content.parts[0].text;
  if (!texto) throw new Error('Resposta do Gemini sem texto utilizável.');

  return parseJsonDefensivo_(texto);
}

/**
 * Parsing defensivo: remove cercas de markdown se existirem e recorta do
 * primeiro "{" ao último "}" antes do JSON.parse.
 */
function parseJsonDefensivo_(texto) {
  var t = String(texto).trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
  var ini = t.indexOf('{');
  var fim = t.lastIndexOf('}');
  if (ini === -1 || fim === -1 || fim <= ini) {
    throw new Error('Resposta não contém um objeto JSON.');
  }
  var obj = JSON.parse(t.slice(ini, fim + 1));
  if (typeof obj !== 'object' || obj === null) {
    throw new Error('JSON parseado não é um objeto.');
  }
  return obj;
}

// ---------------------------------------------------------------------------
// Supabase REST (service_role — bypassa RLS)
// ---------------------------------------------------------------------------

function supabaseHeaders_(cfg) {
  return {
    apikey: cfg.SUPABASE_SERVICE_KEY,
    Authorization: 'Bearer ' + cfg.SUPABASE_SERVICE_KEY
  };
}

/**
 * Idempotência, 1ª barreira: GET por drive_file_id. Retorna o registro
 * existente ({ id, processing_status }) ou null se não houver.
 */
function buscarRegistroExistente_(cfg, driveFileId) {
  var res = UrlFetchApp.fetch(
    cfg.SUPABASE_URL + '/rest/v1/ads?select=id,processing_status&drive_file_id=eq.' + encodeURIComponent(driveFileId), {
      headers: supabaseHeaders_(cfg),
      muteHttpExceptions: true
    });
  if (res.getResponseCode() >= 300) {
    throw new Error('Supabase GET falhou (' + res.getResponseCode() + '): ' + res.getContentText());
  }
  var linhas = JSON.parse(res.getContentText());
  return linhas.length > 0 ? linhas[0] : null;
}

/**
 * Grava o registro: UPDATE quando já existe linha para o drive_file_id
 * (reprocesso de falha), INSERT caso contrário. A unique constraint em
 * drive_file_id é a 2ª barreira de idempotência: um 409 no INSERT significa
 * que outra rodada inseriu no meio do caminho — o fallback também atualiza
 * a linha existente, para o resultado ser o mesmo dos dois jeitos.
 */
function salvarNoSupabase_(cfg, registro, existente) {
  if (existente) {
    atualizarNoSupabase_(cfg, registro);
    return;
  }
  var headers = supabaseHeaders_(cfg);
  headers.Prefer = 'return=minimal';
  var res = UrlFetchApp.fetch(cfg.SUPABASE_URL + '/rest/v1/ads', {
    method: 'post',
    contentType: 'application/json',
    headers: headers,
    payload: JSON.stringify(registro),
    muteHttpExceptions: true
  });
  var code = res.getResponseCode();
  if (code === 409) {
    Logger.log('Registro já existia (unique em drive_file_id), atualizando: %s', registro.file_name);
    atualizarNoSupabase_(cfg, registro);
    return;
  }
  if (code >= 300) {
    throw new Error('Supabase INSERT falhou (' + code + '): ' + res.getContentText());
  }
}

/**
 * PATCH da linha existente (filtro por drive_file_id). Atualiza os campos do
 * processamento (Gemini + processing_status + drive_folder etc.), mas preserva
 * funil, por_que_salvei e origem — que podem ter sido editados no app enquanto
 * o registro estava na fila de pendências.
 */
function atualizarNoSupabase_(cfg, registro) {
  var payload = {};
  Object.keys(registro).forEach(function (k) {
    if (k === 'drive_file_id' || k === 'funil' || k === 'por_que_salvei' || k === 'origem') return;
    payload[k] = registro[k];
  });
  var headers = supabaseHeaders_(cfg);
  headers.Prefer = 'return=minimal';
  var res = UrlFetchApp.fetch(
    cfg.SUPABASE_URL + '/rest/v1/ads?drive_file_id=eq.' + encodeURIComponent(registro.drive_file_id), {
      method: 'patch',
      contentType: 'application/json',
      headers: headers,
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });
  if (res.getResponseCode() >= 300) {
    throw new Error('Supabase UPDATE falhou (' + res.getResponseCode() + '): ' + res.getContentText());
  }
}

// ---------------------------------------------------------------------------
// Backfill de miniaturas
// ---------------------------------------------------------------------------

var BACKFILL_TIME_BUDGET_MS = 4.5 * 60 * 1000; // margem antes do limite de execução
                                               // (execução manual dos backfills)

/**
 * Preenche thumb_base64 dos registros gravados ANTES da migration 002
 * (supabase/migrations/002_thumbnails.sql). Execução MANUAL, para acelerar
 * um acervo grande (lote de até 200 por rodada); o trigger de 30 min já faz
 * o mesmo trabalho sozinho, em lotes pequenos, via backfill oportunista.
 * Se não der tempo para tudo, rode de novo — ele continua de onde parou.
 */
function backfillThumbnails() {
  executarBackfillThumbnails_(getConfig_(), Date.now() + BACKFILL_TIME_BUDGET_MS, 200);
}

/**
 * Núcleo do backfill de miniaturas — compartilhado entre a execução manual
 * (backfillThumbnails) e a fase oportunista do trigger (processInbox).
 *
 * Não chama o Gemini em hipótese alguma: só lê o Supabase (linhas com
 * thumb_base64 null), busca a miniatura de cada arquivo no Drive e faz o
 * PATCH da linha. Para quando o lote acaba ou quando o relógio passa de
 * `prazo` — o que faltar entra na próxima rodada.
 */
function executarBackfillThumbnails_(cfg, prazo, limite) {
  var res = UrlFetchApp.fetch(
    cfg.SUPABASE_URL + '/rest/v1/ads' +
    '?select=id,drive_file_id&thumb_base64=is.null&drive_file_id=not.is.null&limit=' + String(limite), {
      headers: supabaseHeaders_(cfg),
      muteHttpExceptions: true
    });
  if (res.getResponseCode() >= 300) {
    throw new Error('Supabase GET (backfill miniaturas) falhou (' + res.getResponseCode() + '): ' + res.getContentText());
  }
  var linhas = JSON.parse(res.getContentText());
  if (linhas.length === 0) {
    Logger.log('Backfill de miniaturas: nenhuma pendência.');
    return;
  }

  var atualizados = 0;
  var semMiniatura = 0;
  var i = 0;
  for (; i < linhas.length; i++) {
    if (Date.now() > prazo) {
      Logger.log('Backfill de miniaturas: orçamento de tempo esgotado; o restante fica para a próxima rodada.');
      break;
    }
    var linha = linhas[i];
    var thumb = null;
    try {
      thumb = gerarThumbBase64_(DriveApp.getFileById(linha.drive_file_id));
    } catch (e) {
      // Arquivo apagado/inacessível no Drive: loga e segue para o próximo.
      Logger.log('Backfill: arquivo do Drive inacessível (%s): %s', linha.drive_file_id, e.message);
    }
    if (!thumb) {
      semMiniatura++;
      continue;
    }
    patchThumbBase64_(cfg, linha.id, thumb);
    atualizados++;
  }

  var restantes = (linhas.length - i) + semMiniatura;
  Logger.log('Backfill de miniaturas: %s atualizadas, %s sem miniatura disponível, %s restantes neste lote (lote de %s).',
    String(atualizados), String(semMiniatura), String(restantes), String(linhas.length));
}

/** PATCH de thumb_base64 de uma linha (por id). */
function patchThumbBase64_(cfg, id, thumb) {
  var headers = supabaseHeaders_(cfg);
  headers.Prefer = 'return=minimal';
  var res = UrlFetchApp.fetch(
    cfg.SUPABASE_URL + '/rest/v1/ads?id=eq.' + encodeURIComponent(id), {
      method: 'patch',
      contentType: 'application/json',
      headers: headers,
      payload: JSON.stringify({ thumb_base64: thumb }),
      muteHttpExceptions: true
    });
  if (res.getResponseCode() >= 300) {
    throw new Error('Supabase PATCH (backfill) falhou (' + res.getResponseCode() + '): ' + res.getContentText());
  }
}

// ---------------------------------------------------------------------------
// Backfill da estrutura do roteiro
// ---------------------------------------------------------------------------

/**
 * Preenche estrutura_roteiro dos registros gravados ANTES da migration 003
 * (supabase/migrations/003_estrutura_roteiro.sql). Execução MANUAL, para
 * acelerar um acervo grande (lote de até 200 por rodada); o trigger de 30 min
 * já faz o mesmo trabalho sozinho, em lotes pequenos, via backfill
 * oportunista. Se não der tempo para tudo, rode de novo — ele continua de
 * onde parou.
 */
function backfillEstruturas() {
  executarBackfillEstruturas_(getConfig_(), Date.now() + BACKFILL_TIME_BUDGET_MS, 200);
}

/**
 * Núcleo do backfill de estruturas — compartilhado entre a execução manual
 * (backfillEstruturas) e a fase oportunista do trigger (processInbox).
 *
 * Diferente do processInbox, NÃO faz upload de arquivo nenhum: usa a
 * transcrição já gravada no Supabase e faz uma chamada SÓ DE TEXTO ao Gemini
 * pedindo apenas o template do roteiro. Erro TRANSITÓRIO do Gemini (cota 429
 * ou instabilidade 5xx/UNAVAILABLE): espera 20 s (se couber no prazo) e tenta
 * 1 vez de novo; se continuar transitório, encerra graciosamente SEM marcar
 * nada como falha — os registros restantes entram na próxima rodada. Para
 * também quando o relógio passa de `prazo`.
 */
function executarBackfillEstruturas_(cfg, prazo, limite) {
  var res = UrlFetchApp.fetch(
    cfg.SUPABASE_URL + '/rest/v1/ads' +
    '?select=id,file_name,media_type,transcricao,formato,estrutura' +
    '&estrutura_roteiro=is.null&transcricao=not.is.null&processing_status=eq.ok&limit=' + String(limite), {
      headers: supabaseHeaders_(cfg),
      muteHttpExceptions: true
    });
  if (res.getResponseCode() >= 300) {
    throw new Error('Supabase GET (backfill estruturas) falhou (' + res.getResponseCode() + '): ' + res.getContentText());
  }
  var linhas = JSON.parse(res.getContentText());
  if (linhas.length === 0) {
    Logger.log('Backfill de estruturas: nenhuma pendência.');
    return;
  }

  var atualizados = 0;
  var semEstrutura = 0;
  var i = 0;
  for (; i < linhas.length; i++) {
    if (Date.now() > prazo) {
      Logger.log('Backfill de estruturas: orçamento de tempo esgotado; o restante fica para a próxima rodada.');
      break;
    }
    var linha = linhas[i];
    var estrutura = null;
    try {
      estrutura = gerarEstruturaRoteiro_(cfg, linha);
    } catch (e) {
      if (e && e.erroTransitorio) {
        if (Date.now() + ESPERA_TRANSITORIA_MS > prazo) {
          Logger.log('Erro transitório do Gemini e sem tempo para retentativa — encerrando o backfill de estruturas; o restante fica para a próxima rodada.');
          break;
        }
        Logger.log('Erro transitório do Gemini (cota ou instabilidade); aguardando %s s para uma única retentativa.',
          String(ESPERA_TRANSITORIA_MS / 1000));
        Utilities.sleep(ESPERA_TRANSITORIA_MS);
        try {
          estrutura = gerarEstruturaRoteiro_(cfg, linha);
        } catch (e2) {
          if (e2 && e2.erroTransitorio) {
            Logger.log('Gemini continua indisponível (cota ou instabilidade) — encerrando o backfill de estruturas SEM marcar falhas; o restante fica para a próxima rodada.');
            break;
          }
          Logger.log('Backfill: Gemini falhou para "%s": %s', String(linha.file_name), e2.message);
        }
      } else {
        Logger.log('Backfill: Gemini falhou para "%s": %s', String(linha.file_name), e.message);
      }
    }
    if (!estrutura) {
      semEstrutura++;
      continue;
    }
    patchEstruturaRoteiro_(cfg, linha.id, estrutura);
    atualizados++;
  }

  var restantes = (linhas.length - i) + semEstrutura;
  Logger.log('Backfill de estruturas: %s atualizadas, %s sem estrutura gerada, %s restantes neste lote (lote de %s).',
    String(atualizados), String(semEstrutura), String(restantes), String(linhas.length));
}

/**
 * Chamada SÓ DE TEXTO ao Gemini (sem upload de arquivo): recebe a transcrição
 * e a classificação já gravadas e devolve apenas a string da arquitetura
 * "coringa" do roteiro, ou null se a resposta vier vazia. Erros HTTP sobem como exceção
 * (com erroTransitorio=true no caso de cota 429 ou instabilidade 5xx), para o
 * chamador decidir.
 */
function gerarEstruturaRoteiro_(cfg, linha) {
  var contexto = [
    'Você é um analista de anúncios de resposta direta. Abaixo está a',
    'transcrição de um anúncio já classificado.',
    '',
    'TAREFA: extraia a ARQUITETURA PERSUASIVA do anúncio, de forma neutra e',
    '"coringa": uma arquitetura persuasiva transplantável — o leitor deve',
    'conseguir aplicar a mesma estrutura para vender QUALQUER produto em',
    'QUALQUER nicho. NÃO é um resumo do que acontece no anúncio; é o',
    'esqueleto persuasivo por trás dele.',
    '',
    'PROIBIÇÕES: NUNCA cite produto, marca, nicho, persona ou elemento de',
    'cenário específicos do anúncio. Qualquer especificidade vira um',
    '{PLACEHOLDER} descritivo entre chaves, dizendo o que encaixar ali —',
    'ex.: {MÉTRICA QUE O PÚBLICO FINGE IGNORAR}, {OBJEÇÃO PRINCIPAL},',
    '{FERRAMENTA/AUTORIDADE DO NICHO}.',
    '',
    'FORMATO DE CADA BLOCO: [FUNÇÃO NARRATIVA — gatilho psicológico:',
    'instrução do que encaixar]. Mantenha a sequência temporal do anúncio,',
    'com os blocos entre colchetes separados por ponto.',
    '',
    'EXEMPLO RUIM (literal — só descreve UM anúncio; NÃO faça assim):',
    '"[HOOK: leitura de crítica da audiência sobre fingir status]. [CENA DE',
    'ROTINA: assistente virtual monitora o nível de status do personagem e',
    'exige postagens fabricadas de luxo]."',
    '',
    'EXEMPLO BOM (coringa — o mesmo trecho, generalizado; faça assim):',
    '"[HOOK — medo de julgamento social: abre com uma crítica/fofoca que o',
    'público teme receber sobre {COMPORTAMENTO QUE FINGE}]. [CENA DE ROTINA',
    '— personificação da pressão: uma autoridade/ferramenta cobra do',
    'personagem {MÉTRICA DO NICHO} e o empurra a manter as aparências]."',
    '',
    'Gere APENAS no estilo do exemplo bom. Antes de responder, verifique:',
    'esta estrutura funcionaria para um produto totalmente diferente? Se',
    'não, generalize mais. Se a transcrição for de uma IMAGEM (OCR),',
    'aplique o mesmo processo à headline/copy visível na peça.',
    '',
    'Responda EXCLUSIVAMENTE com um JSON válido, sem markdown, no formato:',
    '{ "estrutura_roteiro": string }',
    '',
    'CLASSIFICAÇÃO JÁ FEITA (contexto):',
    '- media_type: ' + String(linha.media_type),
    '- formato: ' + String(linha.formato),
    '- estrutura: ' + String(linha.estrutura),
    '',
    'TRANSCRIÇÃO:',
    String(linha.transcricao)
  ].join('\n');

  var res = UrlFetchApp.fetch(
    GEMINI_BASE + '/v1beta/models/' + cfg.GEMINI_MODEL + ':generateContent', {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': cfg.GEMINI_API_KEY },
      payload: JSON.stringify({
        contents: [{ parts: [{ text: contexto }] }],
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.2
        }
      }),
      muteHttpExceptions: true
    });
  if (res.getResponseCode() >= 300) {
    lancarErroGemini_('generateContent (estrutura)', res);
  }

  var body = JSON.parse(res.getContentText());
  var texto = body && body.candidates && body.candidates[0] &&
    body.candidates[0].content && body.candidates[0].content.parts &&
    body.candidates[0].content.parts[0] && body.candidates[0].content.parts[0].text;
  if (!texto) return null;

  var obj = parseJsonDefensivo_(texto);
  return normalizarTexto_(obj.estrutura_roteiro);
}

/** PATCH de estrutura_roteiro de uma linha (por id). */
function patchEstruturaRoteiro_(cfg, id, estrutura) {
  var headers = supabaseHeaders_(cfg);
  headers.Prefer = 'return=minimal';
  var res = UrlFetchApp.fetch(
    cfg.SUPABASE_URL + '/rest/v1/ads?id=eq.' + encodeURIComponent(id), {
      method: 'patch',
      contentType: 'application/json',
      headers: headers,
      payload: JSON.stringify({ estrutura_roteiro: estrutura }),
      muteHttpExceptions: true
    });
  if (res.getResponseCode() >= 300) {
    throw new Error('Supabase PATCH (backfill estruturas) falhou (' + res.getResponseCode() + '): ' + res.getContentText());
  }
}

// ---------------------------------------------------------------------------
// Embeddings para a busca semântica (migration 004)
// ---------------------------------------------------------------------------

/**
 * Compõe o texto que representa o anúncio para o embedding: transcrição +
 * hook + mecanismo/promessa + resumo visual (os mesmos campos da busca FTS,
 * menos a anotação manual — o embedding descreve o ANÚNCIO, não a opinião
 * sobre ele). Trunca em MAX_EMBED_TEXT_CHARS. Retorna null se não houver
 * nenhum texto (aí não faz sentido gerar embedding).
 */
function montarTextoEmbedding_(linha) {
  var partes = [linha.transcricao, linha.hook_3s, linha.mecanismo_promessa, linha.resumo_visual]
    .map(normalizarTexto_)
    .filter(function (p) { return p !== null; });
  if (partes.length === 0) return null;
  return partes.join('\n\n').slice(0, MAX_EMBED_TEXT_CHARS);
}

/**
 * Chama a API de embeddings do Gemini (embedContent) para um texto e retorna
 * o vetor de 768 floats já serializado como string JSON ("[0.1,...]") —
 * o formato que o PostgREST aceita para colunas vector —, ou null se a
 * resposta vier sem valores. Erros HTTP
 * sobem como exceção (com erroTransitorio=true no caso de cota 429 ou
 * instabilidade 5xx), para o chamador decidir — mesmo contrato de
 * gerarEstruturaRoteiro_.
 */
function gerarEmbedding_(cfg, texto) {
  var res = UrlFetchApp.fetch(
    GEMINI_BASE + '/v1beta/models/' + cfg.EMBEDDING_MODEL + ':embedContent', {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': cfg.GEMINI_API_KEY }, // chave no header, nunca na URL
      payload: JSON.stringify({
        content: { parts: [{ text: texto }] },
        // Trunca o vetor nativo (3072 dims no gemini-embedding-001) para as
        // 768 dimensões da coluna vector(768) — Matryoshka Representation
        // Learning preserva a informação nas primeiras dimensões.
        outputDimensionality: EMBEDDING_DIMENSOES
      }),
      muteHttpExceptions: true
    });
  if (res.getResponseCode() >= 300) {
    lancarErroGemini_('embedContent', res);
  }
  var body = JSON.parse(res.getContentText());
  var valores = body && body.embedding && body.embedding.values;
  if (!valores || !valores.length) return null;
  // Com outputDimensionality < 3072 o gemini-embedding-001 NÃO devolve o vetor
  // normalizado (só o de 3072 dims vem com norma 1) — a documentação manda
  // re-normalizar vetores truncados. A distância de cosseno do pgvector não
  // exige norma 1, mas normalizamos mesmo assim, seguindo a recomendação da
  // doc, e a Edge Function busca-semantica faz o MESMO com a consulta.
  valores = normalizarL2_(valores);
  // O PostgREST aceita a representação textual do vetor ("[0.1,0.2,...]");
  // JSON.stringify do array de floats produz exatamente esse formato.
  return JSON.stringify(valores);
}

/**
 * Normalização L2: divide cada componente pela norma do vetor (norma 1 no
 * resultado). Vetor de norma zero volta como está — não há o que normalizar.
 */
function normalizarL2_(valores) {
  var somaQuadrados = 0;
  for (var i = 0; i < valores.length; i++) {
    somaQuadrados += valores[i] * valores[i];
  }
  var norma = Math.sqrt(somaQuadrados);
  if (norma === 0) return valores;
  return valores.map(function (v) { return v / norma; });
}

/**
 * Versão TOLERANTE para a ingestão: falha de embedding NUNCA derruba o
 * arquivo. Num erro TRANSITÓRIO (429 de cota — raro: a cota de embedContent é
 * separada da de generateContent e bem mais generosa — ou instabilidade
 * 5xx/UNAVAILABLE), espera 20 s e tenta 1 vez de novo — o mesmo padrão do
 * resto do script; persistindo o erro, retorna null e o backfill oportunista
 * completa nas próximas rodadas.
 */
function gerarEmbeddingSeguro_(cfg, linha) {
  var texto = montarTextoEmbedding_(linha);
  if (!texto) return null;
  try {
    return gerarEmbedding_(cfg, texto);
  } catch (e) {
    if (e && e.erroTransitorio) {
      Logger.log('Erro transitório na API de embeddings (cota ou instabilidade); aguardando %s s para uma única retentativa.',
        String(ESPERA_TRANSITORIA_MS / 1000));
      Utilities.sleep(ESPERA_TRANSITORIA_MS);
      try {
        return gerarEmbedding_(cfg, texto);
      } catch (e2) {
        Logger.log('Embedding falhou de novo (seguindo com null): %s', e2.message);
        return null;
      }
    }
    Logger.log('Embedding falhou (seguindo com null): %s', e.message);
    return null;
  }
}

/**
 * Preenche embedding dos registros gravados ANTES da migration 004
 * (supabase/migrations/004_busca_semantica.sql). Execução MANUAL, para
 * acelerar um acervo grande (lote de até 200 por rodada); o trigger de 30 min
 * já faz o mesmo trabalho sozinho, em lotes pequenos, via backfill
 * oportunista. Se não der tempo para tudo, rode de novo — ele continua de
 * onde parou.
 */
function backfillEmbeddings() {
  executarBackfillEmbeddings_(getConfig_(), Date.now() + BACKFILL_TIME_BUDGET_MS, 200);
}

/**
 * Núcleo do backfill de embeddings — compartilhado entre a execução manual
 * (backfillEmbeddings) e a fase oportunista do trigger (processInbox).
 *
 * Usa os textos já gravados no Supabase (sem upload de arquivo): uma chamada
 * embedContent por registro. Erro TRANSITÓRIO (cota 429 ou instabilidade
 * 5xx/UNAVAILABLE): espera 20 s (se couber no prazo) e tenta 1 vez de novo;
 * se continuar transitório, encerra graciosamente SEM marcar nada como falha
 * — os registros restantes entram na próxima rodada. Para também quando o
 * relógio passa de `prazo`.
 */
function executarBackfillEmbeddings_(cfg, prazo, limite) {
  var res = UrlFetchApp.fetch(
    cfg.SUPABASE_URL + '/rest/v1/ads' +
    '?select=id,file_name,transcricao,hook_3s,mecanismo_promessa,resumo_visual' +
    '&embedding=is.null&transcricao=not.is.null&processing_status=eq.ok&limit=' + String(limite), {
      headers: supabaseHeaders_(cfg),
      muteHttpExceptions: true
    });
  if (res.getResponseCode() >= 300) {
    throw new Error('Supabase GET (backfill embeddings) falhou (' + res.getResponseCode() + '): ' + res.getContentText());
  }
  var linhas = JSON.parse(res.getContentText());
  if (linhas.length === 0) {
    Logger.log('Backfill de embeddings: nenhuma pendência.');
    return;
  }

  var atualizados = 0;
  var semEmbedding = 0;
  var i = 0;
  for (; i < linhas.length; i++) {
    if (Date.now() > prazo) {
      Logger.log('Backfill de embeddings: orçamento de tempo esgotado; o restante fica para a próxima rodada.');
      break;
    }
    var linha = linhas[i];
    var texto = montarTextoEmbedding_(linha);
    if (!texto) {
      semEmbedding++;
      continue;
    }
    var embedding = null;
    try {
      embedding = gerarEmbedding_(cfg, texto);
    } catch (e) {
      if (e && e.erroTransitorio) {
        if (Date.now() + ESPERA_TRANSITORIA_MS > prazo) {
          Logger.log('Erro transitório na API de embeddings e sem tempo para retentativa — encerrando o backfill; o restante fica para a próxima rodada.');
          break;
        }
        Logger.log('Erro transitório na API de embeddings (cota ou instabilidade); aguardando %s s para uma única retentativa.',
          String(ESPERA_TRANSITORIA_MS / 1000));
        Utilities.sleep(ESPERA_TRANSITORIA_MS);
        try {
          embedding = gerarEmbedding_(cfg, texto);
        } catch (e2) {
          if (e2 && e2.erroTransitorio) {
            Logger.log('API de embeddings continua indisponível (cota ou instabilidade) — encerrando o backfill SEM marcar falhas; o restante fica para a próxima rodada.');
            break;
          }
          Logger.log('Backfill: embedding falhou para "%s": %s', String(linha.file_name), e2.message);
        }
      } else {
        Logger.log('Backfill: embedding falhou para "%s": %s', String(linha.file_name), e.message);
      }
    }
    if (!embedding) {
      semEmbedding++;
      continue;
    }
    patchEmbedding_(cfg, linha.id, embedding);
    atualizados++;
  }

  var restantes = (linhas.length - i) + semEmbedding;
  Logger.log('Backfill de embeddings: %s atualizados, %s sem embedding gerado, %s restantes neste lote (lote de %s).',
    String(atualizados), String(semEmbedding), String(restantes), String(linhas.length));
}

/** PATCH de embedding de uma linha (por id). */
function patchEmbedding_(cfg, id, embedding) {
  var headers = supabaseHeaders_(cfg);
  headers.Prefer = 'return=minimal';
  var res = UrlFetchApp.fetch(
    cfg.SUPABASE_URL + '/rest/v1/ads?id=eq.' + encodeURIComponent(id), {
      method: 'patch',
      contentType: 'application/json',
      headers: headers,
      payload: JSON.stringify({ embedding: embedding }),
      muteHttpExceptions: true
    });
  if (res.getResponseCode() >= 300) {
    throw new Error('Supabase PATCH (backfill embeddings) falhou (' + res.getResponseCode() + '): ' + res.getContentText());
  }
}

// ---------------------------------------------------------------------------
// Movimentação de arquivos no Drive
// ---------------------------------------------------------------------------

function moverPara_(file, folderId) {
  file.moveTo(DriveApp.getFolderById(folderId));
}

/** Move para Processados/YYYY-MM, criando a subpasta do mês se preciso. */
function moverParaProcessados_(cfg, file) {
  var processados = DriveApp.getFolderById(cfg.FOLDER_PROCESSADOS_ID);
  var nomeMes = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM');
  var subpastas = processados.getFoldersByName(nomeMes);
  var destino = subpastas.hasNext() ? subpastas.next() : processados.createFolder(nomeMes);
  file.moveTo(destino);
}
