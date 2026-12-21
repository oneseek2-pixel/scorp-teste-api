# Scørp — API de TESTE (descartável)
Reescrita mínima a partir do contrato do bundle (o server/ original só existe
truncado via conector Vercel). Contas/posts daqui NÃO vão para produção.
Rodar: `node server.mjs` (PORT, DATA_FILE). Deploy grátis: Render free
(signup do dono, sem cartão; dorme após 15 min, 5 GB/mês, disco efêmero =
dados de teste somem em redeploy, aceitável p/ teste).

## Persistência (v3) — contas/posts não somem no reinício
O disco do Render free é efêmero: sem persistência externa, cada reinício
apagava contas/posts (app e site pareciam desconectados). Agora o servidor
salva o banco inteiro fora do Render e recarrega na subida:
- Opção A (pronta): repo PRIVADO `oneseek2-pixel/scorp-teste-data` via API do
  GitHub. No Render, definir `GITHUB_TOKEN` (fine-grained PAT com Contents
  read/write SÓ nesse repo) e `GITHUB_DATA_REPO=oneseek2-pixel/scorp-teste-data`.
- Opção B: Supabase — rodar `supabase.sql` no SQL Editor e definir
  `SUPABASE_URL` + `SUPABASE_SERVICE_KEY` no Render.
Sem essas envs, continua descartável. `GET /api/health` mostra
`persistence`, `persistent`, `persistError`, `lastPersistAt`.
Provado localmente: cadastrar, matar o processo, apagar o arquivo local,
subir de novo e logar na mesma conta (banco veio do repo privado).
