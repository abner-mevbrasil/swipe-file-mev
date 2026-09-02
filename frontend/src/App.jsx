import { useEffect, useState } from 'react';
import { supabase } from './lib/supabase';
import Login from './components/Login';
import Galeria from './components/Galeria';
import Pendencias from './components/Pendencias';
import Nuvem from './components/Nuvem';

export default function App() {
  const [sessao, setSessao] = useState(undefined); // undefined = ainda checando
  const [aba, setAba] = useState('galeria');

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => setSessao(data.session));
    const { data: sub } = supabase.auth.onAuthStateChange((_evento, sessaoNova) => {
      setSessao(sessaoNova);
    });
    return () => sub.subscription.unsubscribe();
  }, []);

  if (sessao === undefined) {
    return <p className="estado-vazio">Carregando…</p>;
  }
  if (!sessao) {
    return <Login />;
  }

  return (
    <div className="app">
      <header className="topo">
        <h1>Swipe File MEVBrasil</h1>
        <nav className="abas">
          <button
            type="button"
            className={aba === 'galeria' ? 'aba ativa' : 'aba'}
            onClick={() => setAba('galeria')}
          >
            Galeria
          </button>
          <button
            type="button"
            className={aba === 'pendencias' ? 'aba ativa' : 'aba'}
            onClick={() => setAba('pendencias')}
          >
            Pendências
          </button>
          <button
            type="button"
            className={aba === 'nuvem' ? 'aba ativa' : 'aba'}
            onClick={() => setAba('nuvem')}
          >
            Nuvem
          </button>
        </nav>
        <button type="button" className="btn-mini" onClick={() => supabase.auth.signOut()}>
          Sair
        </button>
      </header>
      <main>
        {aba === 'galeria' ? <Galeria /> : aba === 'pendencias' ? <Pendencias /> : <Nuvem />}
      </main>
    </div>
  );
}
