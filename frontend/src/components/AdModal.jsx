import { useEffect, useState } from 'react';
import { previewUrl } from '../lib/drive';
import { atualizarAd, hojeISO } from '../lib/ads';
import {
  FUNIL, NIVEL_CONSCIENCIA, TIPO_HOOK, ESTRUTURA, FORMATO, ORIGEM,
  STATUS_PERFORMANCE, COMPATIVEL_TOM_MEV, PLATAFORMA_ORIGEM,
  PROCESSING_STATUS, labelDe,
} from '../lib/constants';

function formatarDuracao(s) {
  if (s == null) return null;
  const min = Math.floor(s / 60);
  const seg = s % 60;
  return min > 0 ? `${min}min ${seg}s` : `${seg}s`;
}

function SelectEditavel({ rotulo, valor, opcoes, onSalvar, desabilitado, dica, comVazio = true }) {
  return (
    <label className="campo-editavel" title={dica || undefined}>
      <span className="campo-rotulo">{rotulo}</span>
      <select
        value={valor ?? ''}
        disabled={desabilitado}
        onChange={(e) => onSalvar(e.target.value === '' ? null : e.target.value)}
      >
        {comVazio && <option value="">—</option>}
        {opcoes.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>
    </label>
  );
}

function LinhaMeta({ rotulo, children }) {
  return (
    <div className="meta-linha">
      <span className="meta-rotulo">{rotulo}</span>
      <span className="meta-valor">{children ?? '—'}</span>
    </div>
  );
}

/**
 * Renderiza o template do roteiro destacando os placeholders [entre colchetes]
 * — só elementos React (split por regex), sem HTML injetado.
 */
function EstruturaRoteiro({ texto }) {
  const partes = texto.split(/(\[[^\]]*\])/g);
  return (
    <p className="estrutura-roteiro">
      {partes.map((parte, i) =>
        parte.startsWith('[') && parte.endsWith(']')
          ? <mark key={i} className="placeholder-roteiro">{parte}</mark>
          : <span key={i}>{parte}</span>
      )}
    </p>
  );
}

/**
 * Monta o briefing do anúncio em texto puro (pt-BR), pronto para colar num
 * doc de roteiro ou num chat de IA: títulos de seção em CAIXA ALTA na própria
 * linha, conteúdo logo abaixo e uma linha em branco entre seções. Seções sem
 * conteúdo são OMITIDAS por inteiro — sem título órfão nem linha em branco
 * dupla.
 */
export function montarBriefing(ad) {
  const secoes = [
    ad.file_name
      ? `BRIEFING DE REFERÊNCIA\n${ad.file_name}`
      : 'BRIEFING DE REFERÊNCIA',
  ];

  if (ad.hook_3s) secoes.push(`HOOK (3 PRIMEIROS SEGUNDOS)\n${ad.hook_3s}`);
  if (ad.estrutura_roteiro) secoes.push(`ESTRUTURA DO ROTEIRO\n${ad.estrutura_roteiro}`);

  // Descrição visual: para quem lê o briefing sem acesso ao vídeo entender o
  // que aparece em tela. Bullets nulos são omitidos individualmente.
  const visual = [
    ad.resumo_visual,
    ad.duracao_segundos != null && `- Duração: ${ad.duracao_segundos}s`,
    ad.formato && `- Formato: ${labelDe(FORMATO, ad.formato)}`,
    ad.tem_legenda_queimada != null &&
      `- Legenda queimada: ${ad.tem_legenda_queimada ? 'Sim' : 'Não'}`,
    ad.plataforma_origem &&
      `- Plataforma de origem: ${labelDe(PLATAFORMA_ORIGEM, ad.plataforma_origem)}`,
  ].filter(Boolean);
  if (visual.length) secoes.push(`DESCRIÇÃO VISUAL\n${visual.join('\n')}`);

  if (ad.mecanismo_promessa) secoes.push(`MECANISMO / PROMESSA\n${ad.mecanismo_promessa}`);

  const classificacao = [
    ad.nivel_consciencia &&
      `- Nível de consciência: ${labelDe(NIVEL_CONSCIENCIA, ad.nivel_consciencia)}`,
    ad.sofisticacao_mercado != null &&
      `- Sofisticação de mercado: ${ad.sofisticacao_mercado}/5`,
    ad.tipo_hook && `- Tipo de hook: ${labelDe(TIPO_HOOK, ad.tipo_hook)}`,
    ad.estrutura && `- Estrutura: ${labelDe(ESTRUTURA, ad.estrutura)}`,
    ad.formato && `- Formato: ${labelDe(FORMATO, ad.formato)}`,
  ].filter(Boolean);
  if (classificacao.length) secoes.push(`CLASSIFICAÇÃO\n${classificacao.join('\n')}`);

  if (ad.por_que_salvei) secoes.push(`POR QUE FOI SALVO\n${ad.por_que_salvei}`);

  return secoes.join('\n\n').trimEnd();
}

/**
 * Detail view em modal: mídia à esquerda, metadados e campos manuais
 * editáveis (com estado otimista) à direita.
 * `onTagClick(tag)`: clicar num chip de tag fecha o modal e filtra a galeria
 * por aquela tag (quem fecha é a Galeria, dona do estado).
 */
export default function AdModal({ ad: adInicial, onFechar, onSaved, onTagClick }) {
  const [ad, setAd] = useState(adInicial);
  const [erro, setErro] = useState(null);
  const [copiado, setCopiado] = useState(false);
  const [estruturaCopiada, setEstruturaCopiada] = useState(false);
  const [briefingCopiado, setBriefingCopiado] = useState(false);
  const [rascunhoAnotacao, setRascunhoAnotacao] = useState(adInicial.por_que_salvei || '');
  const [rascunhoTags, setRascunhoTags] = useState((adInicial.tags || []).join(', '));

  useEffect(() => {
    setAd(adInicial);
    setRascunhoAnotacao(adInicial.por_que_salvei || '');
    setRascunhoTags((adInicial.tags || []).join(', '));
  }, [adInicial]);

  useEffect(() => {
    function aoTeclar(e) {
      if (e.key === 'Escape') onFechar();
    }
    window.addEventListener('keydown', aoTeclar);
    return () => window.removeEventListener('keydown', aoTeclar);
  }, [onFechar]);

  const proprio = ad.origem === 'proprio';

  /** Salva com estado otimista: aplica local, tenta no Supabase, reverte se falhar. */
  async function salvar(patch) {
    const anterior = ad;
    const otimista = { ...ad, ...patch };
    setAd(otimista);
    setErro(null);
    try {
      const atualizado = await atualizarAd(ad.id, patch);
      setAd(atualizado);
      onSaved?.(atualizado);
    } catch (e) {
      setAd(anterior);
      setErro(`Não foi possível salvar: ${e.message}`);
    }
  }

  function salvarOrigem(valor) {
    const patch = { origem: valor || 'externo' };
    // status_performance só se aplica a anúncio próprio.
    if (patch.origem !== 'proprio') patch.status_performance = null;
    salvar(patch);
  }

  function salvarTags() {
    const tags = rascunhoTags
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    salvar({ tags: tags.length ? tags : null });
  }

  function adicionarAvistamento() {
    const hoje = hojeISO();
    const atual = ad.visto_rodando_em || [];
    if (atual.includes(hoje)) return; // não duplica o mesmo dia
    salvar({ visto_rodando_em: [...atual, hoje] });
  }

  function removerAvistamento(data) {
    const restante = (ad.visto_rodando_em || []).filter((d) => d !== data);
    salvar({ visto_rodando_em: restante.length ? restante : null });
  }

  async function copiarTranscricao() {
    try {
      await navigator.clipboard.writeText(ad.transcricao || '');
      setCopiado(true);
      setTimeout(() => setCopiado(false), 1500);
    } catch {
      setErro('Não foi possível copiar (permissão do navegador).');
    }
  }

  async function copiarEstrutura() {
    try {
      await navigator.clipboard.writeText(ad.estrutura_roteiro || '');
      setEstruturaCopiada(true);
      setTimeout(() => setEstruturaCopiada(false), 1500);
    } catch {
      setErro('Não foi possível copiar (permissão do navegador).');
    }
  }

  /** Copia o briefing completo (hook + estrutura + mecanismo + classificação). */
  async function copiarBriefing() {
    try {
      await navigator.clipboard.writeText(montarBriefing(ad));
      setBriefingCopiado(true);
      setTimeout(() => setBriefingCopiado(false), 1500);
    } catch {
      setErro('Não foi possível copiar (permissão do navegador).');
    }
  }

  return (
    <div className="modal-backdrop" onClick={onFechar}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <button className="modal-fechar" onClick={onFechar} aria-label="Fechar">×</button>

        <div className="modal-midia">
          {/* Vídeo E imagem usam o iframe de preview do Drive: a URL de
              thumbnail como <img> é requisição third-party e o navegador
              bloqueia os cookies do Google — o iframe não sofre disso. */}
          <iframe
            src={previewUrl(ad.drive_file_id)}
            title={ad.file_name || (ad.media_type === 'video' ? 'vídeo' : 'imagem')}
            allow="autoplay; fullscreen"
            allowFullScreen
          />
          {ad.origem === 'externo' && (
            <p className="aviso-externo">Referência estrutural — não reutilizar assets.</p>
          )}
        </div>

        <div className="modal-lateral">
          {erro && <p className="erro">{erro}</p>}

          {/* Hook em destaque no topo + botão que copia o briefing inteiro
              (hook, estrutura, mecanismo, classificação, anotação) em texto
              puro, pronto para colar num doc de roteiro. */}
          <div className="hook-destaque">
            <div className="secao-cabecalho">
              <span className="campo-rotulo">Hook (3s)</span>
              <button type="button" className="btn-mini" onClick={copiarBriefing}>
                {briefingCopiado ? 'Copiado!' : 'Copiar briefing'}
              </button>
            </div>
            <p>{ad.hook_3s || '—'}</p>
          </div>

          {ad.processing_status !== 'ok' && (
            <p className="badge badge-status-erro badge-bloco">
              Processamento: {labelDe(PROCESSING_STATUS, ad.processing_status)}
            </p>
          )}

          {/* Estrutura do roteiro como template reutilizável: os trechos
              [entre colchetes] são o que trocar/adaptar ao reaproveitar. */}
          {ad.estrutura_roteiro && (
            <section className="secao">
              <div className="secao-cabecalho">
                <h3>Estrutura do roteiro</h3>
                <button type="button" className="btn-mini" onClick={copiarEstrutura}>
                  {estruturaCopiada ? 'Copiado!' : 'Copiar'}
                </button>
              </div>
              <EstruturaRoteiro texto={ad.estrutura_roteiro} />
            </section>
          )}

          {/* Campos manuais */}
          <section className="secao">
            <h3>Anotações (manuais)</h3>

            <label className="campo-editavel">
              <span className="campo-rotulo">Por que salvei</span>
              <textarea
                rows={3}
                value={rascunhoAnotacao}
                placeholder="O que este anúncio tem de aproveitável?"
                onChange={(e) => setRascunhoAnotacao(e.target.value)}
                onBlur={() => {
                  if ((rascunhoAnotacao.trim() || null) !== (ad.por_que_salvei || null)) {
                    salvar({ por_que_salvei: rascunhoAnotacao });
                  }
                }}
              />
            </label>

            <SelectEditavel
              rotulo="Funil"
              valor={ad.funil}
              opcoes={FUNIL}
              onSalvar={(v) => salvar({ funil: v })}
            />
            <SelectEditavel
              rotulo="Origem"
              valor={ad.origem}
              opcoes={ORIGEM}
              comVazio={false}
              onSalvar={salvarOrigem}
            />
            <SelectEditavel
              rotulo="Performance"
              valor={ad.status_performance}
              opcoes={STATUS_PERFORMANCE}
              desabilitado={!proprio}
              dica={proprio ? undefined : 'Só editável quando a origem é "Próprio".'}
              onSalvar={(v) => salvar({ status_performance: v })}
            />
            <SelectEditavel
              rotulo="Tom MEV"
              valor={ad.compativel_tom_mev}
              opcoes={COMPATIVEL_TOM_MEV}
              onSalvar={(v) => salvar({ compativel_tom_mev: v })}
            />

            {/* Controle manual: marca quando esta referência já virou teste
                próprio (anúncio nosso rodando). Mesmo salvamento otimista dos
                demais campos manuais. */}
            <div className="campo-editavel">
              <span className="campo-rotulo">Testado</span>
              <label className="toggle-testado">
                <input
                  type="checkbox"
                  name="testado"
                  checked={Boolean(ad.testado)}
                  onChange={(e) => salvar({ testado: e.target.checked })}
                />
                <span>{ad.testado ? 'Já virou teste próprio' : 'Ainda não virou teste próprio'}</span>
              </label>
            </div>

            <label className="campo-editavel">
              <span className="campo-rotulo">Tags (separadas por vírgula)</span>
              <input
                type="text"
                value={rascunhoTags}
                placeholder="ex.: prova social, oferta, urgência"
                onChange={(e) => setRascunhoTags(e.target.value)}
                onBlur={salvarTags}
              />
            </label>

            {/* Tags salvas como chips clicáveis (mesmos do card), exibidas
                exatamente como armazenadas; clicar fecha o modal e filtra a
                galeria pela tag (igualdade exata do elemento do array). */}
            {(ad.tags || []).length > 0 && (
              <div className="card-tags modal-tags">
                {ad.tags.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    className="tag-chip"
                    title={`Filtrar a galeria pela tag "${tag}"`}
                    onClick={() => onTagClick?.(tag)}
                  >
                    {tag}
                  </button>
                ))}
              </div>
            )}

            <div className="campo-editavel">
              <span className="campo-rotulo">Visto rodando em</span>
              <div className="avistamentos">
                {(ad.visto_rodando_em || []).map((data) => (
                  <span key={data} className="chip">
                    {data}
                    <button
                      type="button"
                      aria-label={`Remover ${data}`}
                      onClick={() => removerAvistamento(data)}
                    >×</button>
                  </span>
                ))}
                <button type="button" className="btn-mini" onClick={adicionarAvistamento}>
                  + adicionar avistamento (hoje)
                </button>
              </div>
            </div>
          </section>

          {/* Classificação automática */}
          <section className="secao">
            <h3>Classificação (automática)</h3>
            <LinhaMeta rotulo="Nível de consciência">
              {ad.nivel_consciencia && labelDe(NIVEL_CONSCIENCIA, ad.nivel_consciencia)}
            </LinhaMeta>
            <LinhaMeta rotulo="Sofisticação">
              {ad.sofisticacao_mercado != null && `${ad.sofisticacao_mercado} / 5`}
            </LinhaMeta>
            <LinhaMeta rotulo="Tipo de hook">
              {ad.tipo_hook && labelDe(TIPO_HOOK, ad.tipo_hook)}
            </LinhaMeta>
            <LinhaMeta rotulo="Estrutura">
              {ad.estrutura && labelDe(ESTRUTURA, ad.estrutura)}
            </LinhaMeta>
            <LinhaMeta rotulo="Formato">
              {ad.formato && labelDe(FORMATO, ad.formato)}
            </LinhaMeta>
            <LinhaMeta rotulo="Mecanismo / promessa">{ad.mecanismo_promessa}</LinhaMeta>
            <LinhaMeta rotulo="Duração">{formatarDuracao(ad.duracao_segundos)}</LinhaMeta>
            <LinhaMeta rotulo="Legenda queimada">
              {ad.tem_legenda_queimada == null ? null : ad.tem_legenda_queimada ? 'Sim' : 'Não'}
            </LinhaMeta>
            <LinhaMeta rotulo="Plataforma de origem">
              {ad.plataforma_origem && labelDe(PLATAFORMA_ORIGEM, ad.plataforma_origem)}
            </LinhaMeta>
            <LinhaMeta rotulo="Resumo visual">{ad.resumo_visual}</LinhaMeta>
            <LinhaMeta rotulo="Arquivo">{ad.file_name}</LinhaMeta>
            <LinhaMeta rotulo="Salvo em">
              {ad.created_at && new Date(ad.created_at).toLocaleDateString('pt-BR')}
            </LinhaMeta>
          </section>

          {/* Transcrição completa */}
          <section className="secao">
            <div className="secao-cabecalho">
              <h3>Transcrição{ad.media_type === 'image' ? ' (OCR)' : ''}</h3>
              {ad.transcricao && (
                <button type="button" className="btn-mini" onClick={copiarTranscricao}>
                  {copiado ? 'Copiado!' : 'Copiar'}
                </button>
              )}
            </div>
            <p className="transcricao">{ad.transcricao || '—'}</p>
          </section>
        </div>
      </div>
    </div>
  );
}
