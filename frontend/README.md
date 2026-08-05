# Front-end — Swipe File MEVBrasil

App React + Vite, estático (sem backend próprio): fala direto com o Supabase
usando a `anon key` + login do usuário único.

## Rodar local

```bash
cd frontend
cp .env.example .env      # e preencha os dois valores
npm install
npm run dev               # http://localhost:5173
```

Variáveis (dashboard do Supabase → **Project Settings → API**):

| Variável | Valor |
|---|---|
| `VITE_SUPABASE_URL` | Project URL (ex.: `https://xxxx.supabase.co`) |
| `VITE_SUPABASE_ANON_KEY` | chave `anon` / `public` (nunca a `service_role`) |

Nunca commite o `.env` (já está no `.gitignore`).

> Thumbnails e playback vêm do Google Drive e dependem de você estar logado
> na conta Google dona dos arquivos **no mesmo navegador**. Sem essa sessão,
> os cards mostram o placeholder "sem preview" e o player não carrega —
> comportamento esperado, nada é público.

## Deploy — Cloudflare Pages (recomendado)

1. Suba este repositório para o GitHub (já feito se você está lendo isto lá).
2. No painel do Cloudflare: **Workers & Pages → Create → Pages →
   Connect to Git** e selecione o repositório.
3. Configurações de build:
   - **Framework preset:** Vite
   - **Root directory:** `frontend`
   - **Build command:** `npm run build`
   - **Build output directory:** `dist`
4. Em **Environment variables**, adicione `VITE_SUPABASE_URL` e
   `VITE_SUPABASE_ANON_KEY` (produção).
5. Deploy. Cada push na branch principal redeploya sozinho.

## Deploy — alternativa Vercel

1. No painel da Vercel: **Add New → Project** e importe o repositório.
2. Configurações:
   - **Framework preset:** Vite
   - **Root directory:** `frontend`
   - **Build command:** `npm run build`
   - **Output directory:** `dist`
3. Adicione as mesmas duas variáveis de ambiente e faça o deploy.

A anon key pode aparecer no bundle do front sem problema: com RLS ativo,
as policies só liberam leitura/escrita para o usuário dono (checagem do
e-mail do JWT) — sem login, ou logado com outro usuário, nada é lido.
