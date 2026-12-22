# X API — estudo (NÃO integrada na Scørp)

Data: 2026-12-22. Por ordem do dono, a API do X fica só como
estudo/documento: sem `x-api.mjs`, sem rotas `/api/x/*` no servidor de
teste e sem integração no site/app. Design original do Antigravity e
produção Vercel intocados.

> Fonte primária pretendida: documentação oficial em docs.x.com /
> developer.x.com. Nesta sessão o acesso direto a docs.x.com foi bloqueado
> pela política da ferramenta de leitura, então os números abaixo vêm de
> fontes secundárias recentes que citam e conferem contra a documentação
> oficial (preços conferidos em dez/2026 por essas fontes). **Antes de
> gastar crédito, confirmar preços e limites no Developer Console do X** —
> ele é a fonte autoritativa da conta. Verificado × suposição está marcado.

## Fase 1 — O que a API é hoje (verificado nas fontes)

- **Versão atual: X API v2**, base `https://api.x.com/2/...`
  (`api.twitter.com` é host legado). v1.1 está depreciada para quase tudo;
  upload legado `upload.twitter.com/1.1` não deve ser usado.
- **Preço: pay-per-use, sem tier grátis e sem assinatura** (desde fev/2026;
  Free/Basic US$ 200/Pro US$ 5.000 aposentados ao longo de 2026). Compra-se
  crédito antecipado no Developer Console; leitura cobra **por recurso
  retornado**, escrita **por requisição**. Mesmo recurso no mesmo dia UTC é
  cobrado uma vez. Teto self-serve: **3 milhões de leituras de post/mês**;
  acima disso, Enterprise (contrato, sem preço público).
- Preços publicados (dez/2026): ler post/lista/Space/comunidade **US$ 0,005**;
  ler usuário/seguidor/DM **US$ 0,010**; ler like/mute/block **US$ 0,001**;
  "owned reads" (própria conta) **US$ 0,001**; criar post **US$ 0,015**,
  **com URL US$ 0,200**, resposta convocada US$ 0,010; criar DM US$ 0,015;
  contagens recent/all US$ 0,005/0,010. Sem crédito: **HTTP 402**
  (`credits-depleted`). Promoções de crédito inicial existiram (US$ 20 +
  match até US$ 50, validade de 3 meses) — confirmar no console.
- **Autenticação (3 métodos):**
  1. **App-only Bearer** — leitura pública, sem usuário; único aceito em
     streaming. Não posta, não lê DM, não usa `/2/users/me`.
  2. **OAuth 2.0 Authorization Code + PKCE** — recomendado para agir como
     usuário; escopos granulares; access token ~2h; refresh com
     `offline.access`. Authorize: `https://x.com/i/oauth2/authorize`;
     token: `POST https://api.x.com/2/oauth2/token`.
  3. **OAuth 1.0a** — legado, sendo desligado (fontes divergem entre
     jan/mar 2027 para a aposentadoria total; apps novos já sem 1.0a).
     **Não implementamos 1.0a** de propósito.
- **Rate limits**: por endpoint, janelas de 15 min (alguns 24h/1s), separados
  app × usuário; headers `x-rate-limit-*`; 429 ao estourar.

## Fase 2 — Matriz de compatibilidade (relevante para a Scørp)

Tier = pay-per-use salvo nota. Complexidade: B/M/A (baixa/média/alta).

| Feature Scørp | Endpoint oficial | Auth/escopo | Rate limit (15 min) | Custo | Cx | Restrição |
|---|---|---|---|---|---|---|
| Status da integração | — (interno) | login Scørp | — | 0 | B | — |
| Conectar conta X | OAuth2 PKCE + `GET /2/users/me` | client id/secret | me: 75 usuário | leitura usuário | M | callback exato cadastrado |
| Trends | `GET /2/trends/by/woeid/:id` | Bearer | 75 app | por recurso* | B | WOEID do local |
| Buscar posts (7 dias) | `GET /2/tweets/search/recent` | Bearer ou `tweet.read` | 450 app / 300 usuário | 0,005/post | B | query ≤512, máx 100/pág |
| Buscar usuários | `GET /2/users/search` | Bearer ou `users.read` | 300/900 | 0,010/usuário | B | — |
| Perfil por @ | `GET /2/users/by/username/:u` | Bearer ou `users.read` | 300/900 | 0,010 | B | — |
| Posts de um usuário | `GET /2/users/:id/tweets` | Bearer ou `tweet.read` | 10.000/900 | 0,005/post | B | — |
| Post por id | `GET /2/tweets/:id` | Bearer ou `tweet.read` | 450/900 | 0,005 | B | — |
| Buscar Spaces | `GET /2/spaces/search` | Bearer ou `space.read` | ver console | 0,005/Space | B | só leitura; criar/entrar Space **não** existe na API |
| Buscar comunidades | `GET /2/communities/search` | Bearer | ver console | 0,005 | B | postar em comunidade via `community_id` no post |
| Buscar notícias | `GET /2/news/search` | Bearer | 200/200 | por recurso* | B | disponibilidade confirmar |
| Postar/responder/citar/enquete | `POST /2/tweets` | `tweet.write` | 100 usuário; 10.000/24h app | 0,015 (0,200 c/ URL) | B | citação pode exigir Enterprise em alguns planos* |
| Apagar post | `DELETE /2/tweets/:id` | `tweet.write` | 50 usuário | escrita* | B | só post próprio |
| Curtir/descurtir | `POST/DELETE /2/users/:id/likes[/:tweet]` | `like.write` | 50; 1.000/24h | escrita* | B | — |
| Repostar | `POST/DELETE /2/users/:id/retweets[/:tweet]` | `tweet.write` | 50 | escrita* | B | — |
| Salvar (bookmark) | `POST/DELETE /2/users/:id/bookmarks[/:tweet]` | `bookmark.write` | 50; ler 180 | escrita* | B | OAuth2 apenas |
| Meus salvos/curtidos | `GET /2/users/:id/bookmarks`, `liked_tweets` | `bookmark.read`/`like.read` | 180 / 75 | 0,005/post | B | só da própria conta |
| Seguir/deixar | `POST/DELETE /2/users/:id/following[/:target]` | `follows.write` | 50 | escrita* | B | — |
| Silenciar/bloquear | `POST/DELETE /2/users/:id/muting|blocking[/:target]` | `mute.write`/`block.write` | 50* | escrita* | B | bloqueio pode ser Enterprise em alguns espelhos da doc* |
| DM: ler eventos | `GET /2/dm_events` | `dm.read` | 15 usuário | 0,010/evento | M | — |
| DM: enviar | `POST /2/dm_conversations/with/:id/messages`, `/:id/messages` | `dm.write` | 15; 1.440/24h | 0,015 | M | destinatário pode bloquear DM |
| Listas: criar/membros | `POST /2/lists`, `POST/DELETE /2/lists/:id/members[/:user]` | `list.write` | membros 300 | escrita* | B | — |
| Upload de mídia simples | `POST /2/media/upload` | `media.write` | 500 usuário; 50.000/24h app | escrita* | M | imagem/GIF; vídeo grande = fluxo em partes |
| Upload em partes (vídeo) | `POST /2/media/upload/initialize|append|finalize`, `GET .../status` | `media.write` | idem | escrita* | A | **não implementado** (ver limitações) |
| Busca arquivo completo | `GET /2/tweets/search/all` | Bearer | 1/s; 300 app | 0,005/post | M | **não implementado**; custo alto |
| Filtered stream | `GET /2/tweets/search/stream` + regras | Bearer apenas | 1 conexão; 1.000 regras | por post entregue* | A | **não implementado**; conexão longa no Render free não é viável |
| Community Notes | `POST /2/notes`, `/2/evaluate_note` | programa específico | — | — | A | exige elegibilidade; não implementado |
| Ads / métricas privadas de terceiros | Ads API / campos privados | permissões próprias | — | — | A | fora do escopo |

\* = confirmar valor/existência no Developer Console antes de usar; fontes
secundárias divergem em itens marcados.

## Fase 3 — Arquitetura implementada

- **Backend-first**: chaves só no servidor (Render), nunca no navegador,
  nunca no chat, nunca no repositório. O site só chama `/api/x/*` da Scørp.
- **Variáveis de ambiente**: `X_BEARER_TOKEN`, `X_CLIENT_ID`,
  `X_CLIENT_SECRET` (app confidencial), `X_REDIRECT_URI`,
  `X_TOKEN_KEY` (32 bytes hex/base64), `X_API_BASE` opcional.
- **OAuth PKCE**: `state` aleatório de uso único (10 min), verifier guardado
  só no servidor, troca de código com Basic auth (confidencial) ou
  `client_id` no corpo (público), escopos mínimos listados em `X_SCOPES`.
- **Tokens guardados cifrados** AES-256-GCM (`X_TOKEN_KEY`); sem a chave, a
  conexão é recusada em vez de guardar em claro. Refresh automático com
  `offline.access` quando faltam <60s para expirar.
- **Erros honestos**: sem chave → 503 `x_not_configured`; sem conectar →
  409 `x_not_connected`; 402 créditos, 429 com `retryAfterSeconds`,
  401/403 traduzidos. Nada finge funcionar.
- **Rate limit/custo**: cache de 60s só em leitura pública app-only
  (reduz cobrança por recurso repetido), `max_results` limitado,
  validação de id/query, sem retry automático em 429 (não queima crédito).
- **Logs**: método, rota sem query, status e duração. Nunca token/segredo.
- **Allowlist**: só as rotas da matriz existem; não há proxy aberto para
  "qualquer endpoint do X" (isso vazaria crédito e permissão).

## Fase 4 — Implementado (rotas internas da Scørp)

`GET /api/x/status` · `GET /api/x/oauth/start` · `GET /api/x/oauth/callback`
· `POST /api/x/oauth/disconnect` · `GET /api/x/trends` ·
`GET /api/x/search/posts|users|spaces|communities|news` ·
`GET /api/x/users/by-username/:u` · `GET /api/x/users/:id/tweets` ·
`GET /api/x/posts/:id` · `GET /api/x/me` · `GET /api/x/me/bookmarks|liked` ·
`POST /api/x/posts` (texto, resposta, citação, mídia, enquete, comunidade) ·
`DELETE /api/x/posts/:id` · `POST|DELETE /api/x/posts/:id/like|repost|bookmark` ·
`POST|DELETE /api/x/users/:id/follow|mute|block` ·
`GET /api/x/dm/events` · `POST /api/x/dm` · `POST /api/x/dm/:id/messages` ·
`POST /api/x/lists` · `POST|DELETE /api/x/lists/:id/members` ·
`POST /api/x/media` (upload simples ≤15 MB).

Sem credenciais em mãos, a integração nasce **desligada e honesta**: status
diz o que falta e o resto responde 503. Ligar = criar app no Developer
Console do X, comprar crédito, cadastrar o callback e preencher as
variáveis no Render (Manual Deploy, como o resto do servidor de teste).

## Fase 5 — Testes

`node --test test/x-api.test.mjs` no repo do servidor: **8/8 passando**
(2026-12-22), com respostas **simuladas locais**: cifra de token, PKCE,
sem-chave 503, bearer + cache, 429/402, fluxo OAuth completo com refresh,
state inválido, validação de entrada. Servidor inteiro subiu local sem
chaves e respondeu status/trends/health como esperado.
**Não testado com a API real** (sem chave): nenhum endpoint ao vivo,
preços, limites reais da conta, upload de mídia, DM e citação.

## Fase 6 — Relatório final

- **Implementado**: tudo da Fase 4, pronto para receber chaves por ambiente.
- **Exige acesso pago**: praticamente tudo — não há tier grátis; cada
  leitura/escrita consome crédito. Postar com link é o item caro (US$ 0,20).
- **A API não oferece** (para a Scørp): criar/entrar/falar em Space, feed
  "Para você" algorítmico, notificações como no app, Grok, Premium/selo,
  gorjetas, login social "entrar com X" para criar conta Scørp sem custo
  por usuário lido, nem dados privados de terceiros.
- **Limitações nossas**: upload de vídeo em partes, busca de arquivo
  completo, stream e Community Notes não implementados (custo/complexidade/
  elegibilidade); tokens de usuário ficam no banco de teste (descartável
  até a persistência entrar); callback OAuth precisa de URL pública estável.
- **Segurança**: segredos só em ambiente; token cifrado em repouso; state
  de uso único; allowlist de rotas; logs sem segredo; sem OAuth 1.0a.
  Risco restante: quem tiver acesso ao Render/banco de teste + `X_TOKEN_KEY`
  lê os tokens — produção exige cofre e banco de verdade.
- **Próximo passo do dono**: criar o app no Developer Console do X
  (console.x.com), ativar OAuth 2.0, cadastrar
  `https://scorp-teste-api.onrender.com/api/x/oauth/callback`, comprar
  crédito com teto de gasto, e preencher as variáveis no Render. Nunca
  colar chave no chat.
