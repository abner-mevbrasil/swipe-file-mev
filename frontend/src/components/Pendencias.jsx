import { useEffect, useState } from 'react';
import { supabase } from '../lib/supabase';
import { atualizarAd } from '../lib/ads';
import { ThumbDrive } from './AdCard';
import AdModal from './AdModal';
import { labelDe, semAnotacao, PROCESSING_STATUS } from '../lib/constants';

/**
 * Fila de pendências: registros com processing_status ≠ 'ok' + cards sem
 * "por que salvei". Permite preencher a anotação direto na lista.
 */
export default function Pendencias() {
  const [itens, setItens] = useState([]);
  const [carregando, setCarregando] = useState(true);
  const [erro, setErro] = useState(null);
  const [rascunhos, setRascunhos] = useState({});
  const [salvando, setSalvando] = useState({});
  const [selecionado, setSelecionado] = useState(null);

  useEffect(() => {
    carregar();
  }, []);

  async function carregar() {
    setCarregando(true);
    setErro(null);
    const { data, error } = await supabase
      .from('ads')
      .select('*')
      .or('processing_status.neq.ok,por_que_salvei.is.null')
      .order('created_at', { ascending: false })
      .limit(500);
    if (error) {
      setErro(`Erro ao carregar: ${error.message}`);
    } else {
      // A cláusula .or não pega por_que_salvei = '' (string vazia); filtramos aqui.
      setItens(data.filter((ad) => ad.processing_status !== 'ok' || semAnotacao(ad)));
    }
    setCarregando(false);
  }

  function motivos(ad) {
    const lista = [];
    if (ad.processing_status !== 'ok') {
      lista.push(labelDe(PROCESSING_STATUS, ad.processing_status));
    }
    if (semAnotacao(ad)) lista.push('sem anotação');
    return lista;
  }

  async function salvarAnotacao(ad) {
    const texto = (rascunhos[ad.id] || '').trim();
    if (!texto) return;
    setSalvando((s) => ({ ...s, [ad.id]: true }));
    setErro(null);
    try {
      const atualizado = await atualizarAd(ad.id, { por_que_salvei: texto });
      aplicarAtualizacao(atualizado);
    } catch (e) {
      setErro(`Não foi possível salvar: ${e.message}`);
    } finally {
      setSalvando((s) => ({ ...s, [ad.id]: false }));
    }
  }

  /** Atualiza a lista; item que resolveu todas as pendências sai da fila. */
  function aplicarAtualizacao(atualizado) {
    setItens((lista) =>
      lista
        .map((a) => (a.id === atualizado.id ? atualizado : a))
        .filter((a) => a.processing_status !== 'ok' || semAnotacao(a))
    );
    setSelecionado((sel) => (sel && sel.id === atualizado.id ? atualizado : sel));
  }

  if (carregando) return <p className="estado-vazio">Carregando…</p>;

  return (
    <div className="pendencias">
      {erro && <p className="erro">{erro}</p>}
      {itens.length === 0 ? (
        <p className="estado-vazio">Fila limpa — nenhuma pendência.</p>
      ) : (
        <>
          <p className="contagem">
            {itens.length} pendência{itens.length !== 1 ? 's' : ''}
          </p>
          <ul className="lista-pendencias">
            {itens.map((ad) => (
              <li key={ad.id} className="pendencia">
                <button
                  type="button"
                  className="pendencia-thumb"
                  onClick={() => setSelecionado(ad)}
                  title="Abrir detalhes"
                >
                  <ThumbDrive driveFileId={ad.drive_file_id} thumbBase64={ad.thumb_base64} alt={ad.file_name || 'anúncio'} />
                </button>
                <div className="pendencia-info">
                  <p className="pendencia-nome">{ad.file_name || ad.drive_file_id}</p>
                  <div className="card-badges">
                    {motivos(ad).map((m) => (
                      <span
                        key={m}
                        className={`badge ${m === 'sem anotação' ? 'badge-sem-anotacao' : 'badge-status-erro'}`}
                      >
                        {m}
                      </span>
                    ))}
                  </div>
                  {semAnotacao(ad) && (
                    <div className="pendencia-editar">
                      <input
                        type="text"
                        placeholder="Por que salvei este anúncio?"
                        value={rascunhos[ad.id] || ''}
                        onChange={(e) =>
                          setRascunhos((r) => ({ ...r, [ad.id]: e.target.value }))
                        }
                        onKeyDown={(e) => { if (e.key === 'Enter') salvarAnotacao(ad); }}
                      />
                      <button
                        type="button"
                        disabled={salvando[ad.id] || !(rascunhos[ad.id] || '').trim()}
                        onClick={() => salvarAnotacao(ad)}
                      >
                        {salvando[ad.id] ? 'Salvando…' : 'Salvar'}
                      </button>
                    </div>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}

      {selecionado && (
        <AdModal
          ad={selecionado}
          onFechar={() => setSelecionado(null)}
          onSaved={aplicarAtualizacao}
        />
      )}
    </div>
  );
}
