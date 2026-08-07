import { useEffect, useState } from 'react';
import { supabase } from '../lib/supabase';
import AdCard from './AdCard';
import AdModal from './AdModal';
import {
  FUNIL, NIVEL_CONSCIENCIA, TIPO_HOOK, ESTRUTURA, FORMATO, ORIGEM,
  STATUS_PERFORMANCE, COMPATIVEL_TOM_MEV, TESTADO,
} from '../lib/constants';

const FILTROS = [
  { campo: 'funil', rotulo: 'Funil', opcoes: FUNIL },
  { campo: 'nivel_consciencia', rotulo: 'Consciência', opcoes: NIVEL_CONSCIENCIA },
  { campo: 'tipo_hook', rotulo: 'Hook', opcoes: TIPO_HOOK },
  { campo: 'estrutura', rotulo: 'Estrutura', opcoes: ESTRUTURA },
  { campo: 'formato', rotulo: 'Formato', opcoes: FORMATO },
  { campo: 'origem', rotulo: 'Origem', opcoes: ORIGEM },
  { campo: 'status_performance', rotulo: 'Performance', opcoes: STATUS_PERFORMANCE },
  { campo: 'compativel_tom_mev', rotulo: 'Tom MEV', opcoes: COMPATIVEL_TOM_MEV },
  { campo: 'testado', rotulo: 'Testado', opcoes: TESTADO },
];

const FILTROS_VAZIOS = Object.fromEntries(FILTROS.map((f) => [f.campo, '']));

// ---------------------------------------------------------------------------
// Corte de relevância da busca "Por ideia"
// ---------------------------------------------------------------------------
// A RPC match_ads é KNN: sempre devolve os N vizinhos mais próximos, mesmo os
// pouco relacionados — sem corte, qualquer consulta traria o acervo inteiro.
// Mantemos só resultados com:
//   similarity >= max(CORTE_SIMILARIDADE_MINIMA, melhor * CORTE_FRACAO_DO_MELHOR)
// ou seja, um piso ABSOLUTO combinado com um corte RELATIVO ao melhor resultado
// da consulta (se o melhor tem 0.62, exigimos >= 0.62 * fração dos demais).
//
// Calibração (valores iniciais para vetores normalizados do modelo de
// embeddings atual, 768d): resultados demais/pouco relacionados → SUBA o piso
// (ex.: 0.45 ou 0.5) ou a fração (ex.: 0.9); resultados de menos → desça.
// É só editar aqui e fazer deploy do front — banco e Edge Function não mudam.
const CORTE_SIMILARIDADE_MINIMA = 0.4; // piso absoluto (FLOOR)
const CORTE_FRACAO_DO_MELHOR = 0.85; // corte relativo ao melhor resultado (RATIO)

/**
 * Aplica o corte de relevância sobre a lista devolvida pela Edge Function.
 * Se os resultados ainda não trazem `similarity` (Edge Function antiga, antes
 * da migration 005), devolve a lista intacta — sem corte é o comportamento
 * antigo, melhor do que esconder tudo.
 * (Exportada para permitir teste isolado da regra de corte.)
 */
export function aplicarCorteRelevancia(lista) {
  const similaridades = lista
    .map((ad) => ad.similarity)
    .filter((s) => typeof s === 'number' && Number.isFinite(s));
  if (similaridades.length === 0) return lista;
  const melhor = Math.max(...similaridades);
  const corte = Math.max(CORTE_SIMILARIDADE_MINIMA, melhor * CORTE_FRACAO_DO_MELHOR);
  return lista.filter((ad) => typeof ad.similarity === 'number' && ad.similarity >= corte);
}

/**
 * Galeria (home): grid de cards com filtros combináveis, ordenação e busca em
 * dois modos — "Exata" (full-text/FTS, palavras literais) e "Por ideia"
 * (semântica: a Edge Function busca-semantica gera o embedding da consulta e
 * o banco devolve os anúncios mais próximos por distância de cosseno).
 */
export default function Galeria() {
  const [ads, setAds] = useState([]);
  const [carregando, setCarregando] = useState(true);
  const [erro, setErro] = useState(null);
  const [filtros, setFiltros] = useState(FILTROS_VAZIOS);
  // Filtro por tag (setado clicando num chip de tag no card ou no modal).
  // O valor é o elemento EXATO do array `tags`, com a caixa como armazenada
  // (as tags dele são MAIÚSCULAS) — o match é por igualdade exata do elemento,
  // sem normalização, tanto no banco quanto no client-side.
  const [tagFiltro, setTagFiltro] = useState('');
  const [buscaDigitada, setBuscaDigitada] = useState('');
  const [busca, setBusca] = useState('');
  const [modoBusca, setModoBusca] = useState('exata'); // 'exata' | 'ideia'
  const [ordenacao, setOrdenacao] = useState('recentes');
  const [selecionado, setSelecionado] = useState(null);
  // Telas estreitas escondem a barra de filtros atrás do botão "Filtros"
  // (via CSS); este estado só controla o aberto/fechado — no desktop a barra
  // fica sempre visível, independente dele.
  const [filtrosAbertos, setFiltrosAbertos] = useState(false);

  const buscaSemantica = modoBusca === 'ideia' && Boolean(busca.trim());

  useEffect(() => {
    let cancelado = false;

    /**
     * Modo "Por ideia": a Edge Function devolve os ~24 anúncios mais próximos
     * da ideia descrita, já em ordem de relevância e cada um com `similarity`
     * (similaridade de cosseno). Aplicamos o corte de relevância (constantes
     * acima) para mostrar só o que é genuinamente relacionado, e depois os
     * filtros — tudo AQUI, client-side, sobre esse conjunto pequeno — é o
     * comportamento correto mais simples (filtrar no banco ANTES do ranking
     * exigiria passar cada filtro para a RPC; sem valor para um acervo de
     * usuário único). A ordenação também fica pela relevância, não pelo
     * select "Ordenar".
     */
    async function buscarPorIdeia() {
      const { data, error } = await supabase.functions.invoke('busca-semantica', {
        body: { q: busca.trim() },
      });
      if (error) throw new Error(error.message);
      let lista = aplicarCorteRelevancia(data?.ads ?? []);
      for (const { campo } of FILTROS) {
        if (filtros[campo]) lista = lista.filter((ad) => String(ad[campo]) === filtros[campo]);
      }
      // Filtro por tag no modo semântico: client-side, sobre o conjunto
      // pequeno já ranqueado — igualdade exata do elemento do array.
      if (tagFiltro) lista = lista.filter((ad) => (ad.tags || []).includes(tagFiltro));
      return lista;
    }

    /** Modo "Exata": busca FTS + filtros + ordenação direto no banco. */
    async function buscarExata() {
      let q = supabase.from('ads').select('*');

      // Busca full-text em português (transcrição + hook + mecanismo + anotação).
      if (busca.trim()) {
        q = q.textSearch('fts', busca.trim(), {
          config: 'portuguese',
          type: 'websearch',
        });
      }

      // Filtros combináveis (AND entre eles).
      for (const { campo } of FILTROS) {
        if (filtros[campo]) q = q.eq(campo, filtros[campo]);
      }

      // Filtro por tag no banco: `tags @> array[tagFiltro]` (contains) — o
      // array precisa CONTER o elemento exato (igualdade case-sensitive, com
      // a caixa como armazenada), não substring. Usa o mesmo AND dos demais.
      if (tagFiltro) q = q.contains('tags', [tagFiltro]);

      if (ordenacao === 'duracao') {
        q = q.order('duracao_segundos', { ascending: false, nullsFirst: false });
      } else {
        q = q.order('created_at', { ascending: false });
      }

      const { data, error } = await q.limit(500);
      if (error) throw new Error(error.message);
      return data;
    }

    async function buscar() {
      setCarregando(true);
      setErro(null);
      try {
        const lista = buscaSemantica ? await buscarPorIdeia() : await buscarExata();
        if (cancelado) return;
        setAds(lista);
      } catch (e) {
        if (cancelado) return;
        setErro(`Erro ao carregar: ${e.message}`);
        setAds([]);
      }
      setCarregando(false);
    }

    buscar();
    return () => { cancelado = true; };
  }, [filtros, busca, ordenacao, buscaSemantica, tagFiltro]);

  const qtdFiltrosAtivos = Object.values(filtros).filter(Boolean).length;
  const temFiltroAtivo = Boolean(busca) || Boolean(tagFiltro) || qtdFiltrosAtivos > 0;

  function limparFiltros() {
    setFiltros(FILTROS_VAZIOS);
    setTagFiltro('');
    setBusca('');
    setBuscaDigitada('');
  }

  /** Mantém o grid em sincronia após edições feitas no modal. */
  function aoSalvarNoModal(atualizado) {
    setAds((lista) => lista.map((a) => (a.id === atualizado.id ? atualizado : a)));
    setSelecionado(atualizado);
  }

  return (
    <div className="galeria">
      <form
        className="barra-busca"
        onSubmit={(e) => { e.preventDefault(); setBusca(buscaDigitada); }}
      >
        {/* Toggle do modo de busca: "Exata" = FTS por palavras literais;
            "Por ideia" = semântica via Edge Function (pgvector). */}
        <div className="modo-busca" role="group" aria-label="Modo de busca">
          <button
            type="button"
            className={modoBusca === 'exata' ? 'ativo' : ''}
            aria-pressed={modoBusca === 'exata'}
            onClick={() => setModoBusca('exata')}
          >
            Exata
          </button>
          <button
            type="button"
            className={modoBusca === 'ideia' ? 'ativo' : ''}
            aria-pressed={modoBusca === 'ideia'}
            onClick={() => setModoBusca('ideia')}
          >
            Por ideia
          </button>
        </div>
        <input
          type="search"
          placeholder={modoBusca === 'ideia'
            ? 'Descreva a ideia, ex.: hook de medo para dor no joelho…'
            : 'Buscar na transcrição, hook, mecanismo ou anotação…'}
          value={buscaDigitada}
          onChange={(e) => setBuscaDigitada(e.target.value)}
        />
        <button type="submit">Buscar</button>
      </form>

      {/* Só aparece em telas estreitas (CSS): abre/fecha a barra de filtros
          e mostra quantos filtros estão ativos mesmo com a barra fechada. */}
      <button
        type="button"
        className="btn-filtros"
        aria-expanded={filtrosAbertos}
        onClick={() => setFiltrosAbertos((v) => !v)}
      >
        {filtrosAbertos ? '▲' : '▼'} Filtros{qtdFiltrosAtivos > 0 ? ` (${qtdFiltrosAtivos})` : ''}
      </button>

      <div className={filtrosAbertos ? 'barra-filtros aberta' : 'barra-filtros'}>
        {FILTROS.map(({ campo, rotulo, opcoes }) => (
          <label key={campo} className="filtro">
            <span>{rotulo}</span>
            <select
              value={filtros[campo]}
              onChange={(e) => setFiltros({ ...filtros, [campo]: e.target.value })}
            >
              <option value="">Todos</option>
              {opcoes.map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
          </label>
        ))}
        <label className="filtro">
          <span>Ordenar</span>
          <select value={ordenacao} onChange={(e) => setOrdenacao(e.target.value)}>
            <option value="recentes">Mais recentes</option>
            <option value="duracao">Duração</option>
          </select>
        </label>
        {temFiltroAtivo && (
          <button type="button" className="btn-mini" onClick={limparFiltros}>
            Limpar filtros
          </button>
        )}
      </div>

      {/* Filtro de tag ativo: chip dispensável, fora da barra recolhível para
          continuar visível no mobile (onde a barra fica atrás do botão
          "Filtros"). A tag aparece com a caixa exata em que foi armazenada. */}
      {tagFiltro && (
        <div className="tag-filtro-ativa">
          <span className="chip chip-tag-ativa">
            tag: {tagFiltro}
            <button
              type="button"
              aria-label={`Remover filtro da tag ${tagFiltro}`}
              onClick={() => setTagFiltro('')}
            >×</button>
          </span>
        </div>
      )}

      {erro && <p className="erro">{erro}</p>}
      {carregando ? (
        <p className="estado-vazio">Carregando…</p>
      ) : ads.length === 0 ? (
        <p className="estado-vazio">
          {buscaSemantica
            ? 'Nenhum resultado — os embeddings podem ainda estar sendo gerados (o robô completa o acervo aos poucos).'
            : temFiltroAtivo
              ? 'Nada encontrado com esses filtros.'
              : 'Nenhum anúncio ainda. Solte arquivos na pasta Inbox do Drive.'}
        </p>
      ) : (
        <>
          <p className="contagem">{ads.length} anúncio{ads.length !== 1 ? 's' : ''}</p>
          <div className="grid">
            {ads.map((ad) => (
              <AdCard
                key={ad.id}
                ad={ad}
                mostrarAfinidade={buscaSemantica}
                onClick={() => setSelecionado(ad)}
                onTagClick={setTagFiltro}
              />
            ))}
          </div>
        </>
      )}

      {selecionado && (
        <AdModal
          ad={selecionado}
          onFechar={() => setSelecionado(null)}
          onSaved={aoSalvarNoModal}
          onTagClick={(tag) => { setSelecionado(null); setTagFiltro(tag); }}
        />
      )}
    </div>
  );
}
