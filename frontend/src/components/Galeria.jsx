import { useEffect, useState } from 'react';
import { supabase } from '../lib/supabase';
import AdCard from './AdCard';
import AdModal from './AdModal';
import {
  FUNIL, NIVEL_CONSCIENCIA, TIPO_HOOK, ESTRUTURA, FORMATO, ORIGEM,
  STATUS_PERFORMANCE, COMPATIVEL_TOM_MEV,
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
];

const FILTROS_VAZIOS = Object.fromEntries(FILTROS.map((f) => [f.campo, '']));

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
  const [buscaDigitada, setBuscaDigitada] = useState('');
  const [busca, setBusca] = useState('');
  const [modoBusca, setModoBusca] = useState('exata'); // 'exata' | 'ideia'
  const [ordenacao, setOrdenacao] = useState('recentes');
  const [selecionado, setSelecionado] = useState(null);

  const buscaSemantica = modoBusca === 'ideia' && Boolean(busca.trim());

  useEffect(() => {
    let cancelado = false;

    /**
     * Modo "Por ideia": a Edge Function devolve os ~24 anúncios mais próximos
     * da ideia descrita, já em ordem de relevância. Os filtros são aplicados
     * AQUI, client-side, sobre esse conjunto pequeno — é o comportamento
     * correto mais simples (filtrar no banco ANTES do ranking exigiria passar
     * cada filtro para a RPC; sem valor para um acervo de usuário único).
     * A ordenação também fica pela relevância, não pelo select "Ordenar".
     */
    async function buscarPorIdeia() {
      const { data, error } = await supabase.functions.invoke('busca-semantica', {
        body: { q: busca.trim() },
      });
      if (error) throw new Error(error.message);
      let lista = data?.ads ?? [];
      for (const { campo } of FILTROS) {
        if (filtros[campo]) lista = lista.filter((ad) => String(ad[campo]) === filtros[campo]);
      }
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
  }, [filtros, busca, ordenacao, buscaSemantica]);

  const temFiltroAtivo = busca || Object.values(filtros).some(Boolean);

  function limparFiltros() {
    setFiltros(FILTROS_VAZIOS);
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

      <div className="barra-filtros">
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
              <AdCard key={ad.id} ad={ad} onClick={() => setSelecionado(ad)} />
            ))}
          </div>
        </>
      )}

      {selecionado && (
        <AdModal
          ad={selecionado}
          onFechar={() => setSelecionado(null)}
          onSaved={aoSalvarNoModal}
        />
      )}
    </div>
  );
}
