# Scørp — API de TESTE (descartável)

Servidor do ambiente de teste: https://scorp-teste-api.onrender.com
Site de teste e app apontam para cá. Contas/posts daqui NÃO vão para
produção (Vercel intocada). Zero dependências; senhas com scrypt.

Rodar local: `node server.mjs` (envs `PORT`, `DATA_FILE`).
Testes: `npm test` — sobe o servidor + mock da persistência, exercita
cadastro/login/me/posts/DM/upload/Range/erros/rate-limit e simula restart
(mata o processo, apaga o arquivo local, sobe de novo e loga na mesma conta).

## ⚠️ Deploy é MANUAL — push NÃO redeploya

O serviço no Render está com deploy manual: commitar/pushar aqui não muda
nada no servidor ao vivo. Quem deploya é o dono, pelo painel do Render.

### Passo a passo exato do dono (uma vez)

1. **Criar o token do GitHub** (é ele que guarda as contas fora do Render):
   - github.com → foto do perfil → **Settings** → **Developer settings** →
     **Personal access tokens** → **Fine-grained tokens** →
     **Generate new token**.
   - Nome qualquer (ex.: `scorp-teste-persistencia`), validade a gosto.
   - **Repository access**: *Only select repositories* → selecionar só o
     repo **privado** `oneseek2-pixel/scorp-teste-data`.
   - **Permissions → Repository permissions → Contents**:
     *Read and write*. Nada além disso.
   - **Generate token** e copiar o token (ele só aparece uma vez).
   - 🔒 O token vai **só** no painel do Render (passo 2). Nunca no chat,
     nunca neste repo, nunca em print.
2. **Colocar as envs no Render**:
   - dashboard.render.com → serviço **scorp-teste-api** → **Environment**.
   - Conferir/adicionar (Add Environment Variable):
     - `GITHUB_TOKEN` = o token copiado no passo 1
     - `GITHUB_DATA_REPO` = `oneseek2-pixel/scorp-teste-data`
     - `DATA_FILE` = `/tmp/scorp-test-data.json`
   - **Save Changes**.
3. **Deployar**: no serviço **scorp-teste-api**, botão **Manual Deploy**
   (canto superior direito) → **Deploy latest commit**. Esperar o status
   ficar **Live** (o plano free pode demorar; primeira abertura após
   dormir leva ~50s).
4. **Conferir**: abrir https://scorp-teste-api.onrender.com/api/health —
   tem que mostrar `"version":5`, `"persistent":true`,
   `"persistence":"github"` e `"persistError":null`.
   Se `persistent:false`, faltou env do passo 2. Se `persistError` tiver
   texto, o token/repo está errado (permissão Contents no repo certo?).
5. **Provar**: criar uma conta nova no site/app de teste, postar, esperar
   ~1 min e conferir no health que `lastPersistAt` atualizou. A partir
   daí, reinício do Render não apaga mais contas/posts.

> ⚠️ As contas/posts que estão hoje no servidor ao vivo vivem só no `/tmp`
> da versão antiga e **não migram**: no primeiro Manual Deploy eles somem
> e começa um banco novo (ou o que já estiver salvo no repo de dados).
> Contas criadas depois do deploy com persistência ficam.

Nos próximos deploys, basta repetir o passo 3 (token e envs ficam salvos).

## Persistência

O disco do Render free é efêmero (`/tmp` some no reinício). Com
`GITHUB_TOKEN` + `GITHUB_DATA_REPO`, o banco inteiro é salvo no repo
privado de dados (arquivo `db.json`) e recarregado na subida; grava com
debounce de 1,5s após cada mudança e tenta gravar no SIGTERM.
Alternativa: Supabase — rodar `supabase.sql` no SQL Editor e definir
`SUPABASE_URL` + `SUPABASE_SERVICE_KEY` no Render.
Sem env de persistência, o health mostra `persistent:false`,
`disposable:true` — honesto, nada finge estar salvo.

Limite conhecido: uploads ficam em base64 dentro do mesmo banco JSON.
Upload grande (perto dos 25 MB) incha o banco e pode fazer a gravação no
GitHub falhar — nesse caso `persistError` aparece no health. Para teste,
vídeo curto e leve.

## Segurança básica (v5)

- Sync/state/posts/upload/DM exigem login (Bearer); `DELETE /api/state`
  é proibido (antes qualquer conta apagava o estado de todos).
- Rate-limit: login 20/10min por IP+conta, cadastro 10/h por IP,
  código Premium 10/10min, upload 60/h por conta.
- Corpo da requisição com teto de 26 MB (413 honesto); upload máx. 25 MB;
  chunks de upload têm dono, teto de tamanho e expiração de 30 min.
- Cadastro valida usuário (3–30, letras/números/`._-`), e-mail e senha
  (mín. 6, igual ao site); troca de senha não aceita senha vazia/curta.
- Sync não cria usuário falso: perfil só existe se tiver conta.
- Sessões expiram em 90 dias; token de sessão é guardado como hash.
- CORS só reflete origens conhecidas (site de teste, produção, localhost);
  headers `nosniff`/`no-referrer`/`DENY`; erro 500 não vaza detalhe interno.
- Limitação assumida do ambiente de teste: o estado é global (o cliente
  sincroniza tudo de uma vez), então conversas/DMs do teste são visíveis
  para quem lê o estado. Não usar para conversa de verdade.
