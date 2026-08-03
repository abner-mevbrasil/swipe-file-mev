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

/** Galeria (home): grid de cards com filtros combináveis, busca FTS e ordenação. */
export default function Galeria() {
  const [ads, setAds] = useState([]);
  const [carregando, setCarregando] = useState(true);
  const [erro, setErro] = useState(null);
  const [filtros, setFiltros] = useState(FILTROS_VAZIOS);
  const [buscaDigitada, setBuscaDigitada] = useState('');
  const [busca, setBusca] = useState('');
  const [ordenacao, setOrdenacao] = useState('recentes');
  const [selecionado, setSelecionado] = useState(null);

  useEffect(() => {
    let cancelado = false;

    async function buscar() {
      setCarregando(true);
      setErro(null);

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
      if (cancelado) return;
      if (error) {
        setErro(`Erro ao carregar: ${error.message}`);
        setAds([]);
      } else {
        setAds(data);
      }
      setCarregando(false);
    }

    buscar();
    return () => { cancelado = true; };
  }, [filtros, busca, ordenacao]);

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
        <input
          type="search"
          placeholder="Buscar na transcrição, hook, mecanismo ou anotação…"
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
          {temFiltroAtivo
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
