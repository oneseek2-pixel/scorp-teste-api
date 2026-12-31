// Scørp TEST API — porte do server.mjs (Node) para Cloudflare Worker +
// Durable Object. Mesmo contrato de rotas/respostas/CORS/status.
// Ambiente de teste: contas/posts daqui NÃO vão para produção.
// Estado único serializado num Durable Object (instância "main").
// Persistência no storage do DO:
//   - chave "db": banco inteiro SEM os dados dos uploads (só metadados
//     {type,size,parts} por upload). Limite conhecido: é um valor só;
//     se o estado crescer além do limite de valor do storage, o save
//     falha e o erro aparece em health.persistError.
//   - chaves "upload:<id>:<n>": dados do upload em base64 fatiados em
//     pedaços de UPLOAD_SLICE_CHARS (100.000 caracteres ≈ 100 KB por
//     valor), abaixo do limite conservador de 128 KiB por valor do
//     storage de Durable Objects (o backend SQLite aceita valores
//     maiores, até 2 MB por chave+valor, mas a fatia menor é segura
//     nos dois backends). Um upload de 25 MB vira ~334 chaves.
// Senhas: PBKDF2-SHA256 via WebCrypto (100.000 iterações, teto do
// Workers), salt aleatório de 16 bytes. Sessões: token aleatório,
// guardado só o hash SHA-256. Sem APIs de Node.

// Epoca do banco: muda a cada ZERO total. Cliente com estado local
// de epoca anterior descarta o fantasma em vez de exibir/reenviar
// (zero de 2026-12-26 22:25; purga v209 nao pegou no aparelho do dono
// porque o estado criptografado local restaurava posts apagados).
const DB_EPOCH = '20261226zero';
const MAX_BODY = 26_000_000; // upload máx. 25 MB + folga
const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const PBKDF2_ITERATIONS = 100_000;
const UPLOAD_SLICE_CHARS = 100_000;
// Gravação de Space: chunks persistidos no storage do DO em chaves
// "rec:<spaceId>:<seq>:<parte>" + meta "recmeta:<spaceId>".
// Tetos declarados: 12 MB de base64 (~9 MB de áudio) por Space,
// retenção de 30 dias após o último chunk (limpeza preguiçosa no
// acesso/escrita e imediata se o Space for apagado).
const REC_MAX_CHARS = 12_000_000;
const REC_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// Grupos/canais da DM (v11): fora do /api/state. Chave "rooms" guarda
// as salas (membros = [{id,role,joinedAt}]); mensagens por sala na
// chave "roommsgs:<id>", retenção das últimas 2.000 e teto de ~1,5M
// de caracteres de JSON por sala (valor único do storage do DO).
const ROOM_MSG_CAP = 2000;
const ROOM_MSG_MAX_CHARS = 1_500_000;
const ROOM_REACTIONS = ['❤️', '👍', '🔥', '😂', '😮', '😢'];
// v16: mensagens ricas em sala. Tetos de anexo (bytes, decimais como
// o resto da API): arquivo 10 MB, audio 5 MB, video 15 MB.
const ROOM_ATTACH_CAPS = { file: 10_000_000, audio: 5_000_000, video: 15_000_000 };
const ROOM_MSG_KINDS = ['text', 'image', 'file', 'audio', 'video',
  'location', 'poll', 'checklist', 'sticker'];
// Figurinhas (v16, dono 25/12 23:57): URL https remota de host da
// lista (ou subdominio). Servidor nao baixa nem republica a imagem.
const STICKER_HOSTS = { flye: ['flye.win'], imgflip: ['i.imgflip.com'],
  giphy: ['media.giphy.com', 'i.giphy.com'],
  memestack: ['api.memestack.ai', 'memestack.ai'] };
function stickerCheck(url, source) {
  const bad = { ok: false,
    error: 'Figurinha inválida: use uma imagem https do Flye, Imgflip, Giphy ou MemeStack.' };
  if (typeof url !== 'string' || !url.trim() || url.length > 2000) return bad;
  let u;
  try { u = new URL(url.trim()); } catch { return bad; }
  if (u.protocol !== 'https:' || u.username || u.password) return bad;
  const host = u.hostname.toLowerCase();
  const found = Object.entries(STICKER_HOSTS).find(([, hosts]) =>
    hosts.some(h => host === h || host.endsWith('.' + h)));
  if (!found) return bad;
  if (source !== undefined && source !== null && source !== '') {
    if (!Object.hasOwn(STICKER_HOSTS, String(source)))
      return { ok: false, error: 'Fonte da figurinha inválida: use flye, imgflip, giphy ou memestack.' };
    if (String(source) !== found[0])
      return { ok: false, error: 'A fonte não combina com o endereço da figurinha.' };
  }
  return { ok: true, value: { url: u.toString(), source: found[0] } };
}
// v60 (QA 30/12 23:33): @italo sumiu deslogado porque o dono
// trocou o @ (conta Premium 3650d virou outro handle) e o @
// reservado impedia voltar. Restaura @italo uma vez na conta do
// dono (Premium 3650d/historico italo|italoy), sem perder dados/
// Premium/seguidores (mesmo id); troca de @ grava usernameHistory,
// by-handle/login resolvem handle antigo e o dono pode retomar
// @italo depois (reservado segue valendo p/ terceiros).
// v58 (dono 30/12): shortsOnly (boolean, so oficial/@italo,
// como category): video que vive SO nos Curtos, fora do feed/
// Explorar/perfil no cliente; detalhe/link direto /p/ abrem.
// Comum nao forja (sanitizeCategoryFields remove; postForViewer
// suprime legado; comentario nao carrega). Seed de categoria
// aceita 6o elemento opcional shortsOnly na tupla.
// v52: lote de 12 de politica, 10 postados (1 longo de
// 19min49 e 1 com menor ao fundo segurados), sem credito.
// v51: lote forro/motos/Trump-Cuba-Lula (novela Hanna segurada:
// parece menor). Algoritmo de entrega e do cliente (site/app).
// v50: lote de 4 memes novos (grau real, Trump/Cuba,
// novela, forro/funk), sem credito/sem crianca.
// v49: lote de 4 (politica Cuba/EUA, policia, grau, musica),
// sem credito/sem crianca.
// v48: lote de 5 (casal, novela IA Cabelo de Boneca, mulher
// no onibus, fofoca de subcelebridades x2), sem credito/sem
// crianca. Brasil 3, Noticias 2.
// v47: citar post com video: quotedPostId/quotePostId unificados
// e validados no servidor (existe, visivel, nao e o proprio);
// cliente mostra o video citado reproduzindo na publicacao.
// v46: +5 posts de categoria (novelas IA Cabelo de Boneca,
// Trump/Cuba/Lula), sem credito, sem crianca.
// v45: semeadura unica dos 4 primeiros posts de categoria
// (3 @scorpbrasil + 1 @scorpmemes, sem credito de fonte).
// v44: post de categoria (category/categoryFeed/sourceCredit so
// de conta oficial ou @italo; comum nao forja, campos removidos),
// preferencia receiveCategoryContent (padrao true; cadastro,
// POST/PATCH /api/me/preferences, pubUser/state.currentUser;
// opt-out nao recebe categoryFeed alheio no state), bannerDisabled
// no perfil (PATCH /api/auth/profile + sync, pubUser) e
// state.categoryInterests derivado de like/comentario.
// v43: GIFs (GET /api/gifs publico) via GifSnap, API publica sem
// chave (verificado ao vivo: /api/v1/gifs/trending e
// /api/v1/gifs/search?q= retornam data[{id,title,url,preview_url,
// width,height}]). Servidor so repassa metadados normalizados;
// midia so https dos hosts conhecidos (media.gifsnap.com /
// static.klipy.com), item fora disso e descartado. Cache curto em
// memoria do isolate + Cache-Control; falha do GifSnap = 502
// honesto, sem inventar item.
const GIF_MEDIA_HOSTS = ['media.gifsnap.com', 'static.klipy.com'];
const GIF_CACHE_TTL_MS = 5 * 60 * 1000;
const GIF_TIMEOUT_MS = 5000;
const gifCache = new Map(); // "q|limit" -> {at, items}
function gifMediaUrl(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2000)
    return null;
  let u;
  try { u = new URL(value.trim()); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  if (!GIF_MEDIA_HOSTS.includes(u.hostname.toLowerCase())) return null;
  return u.toString();
}
const gifDim = (v) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 && n <= 10000 ? n : null;
};
function normalizeGifs(payload, limit) {
  const rows = Array.isArray(payload?.data) ? payload.data : null;
  if (!rows) return null;
  const items = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const url = gifMediaUrl(row.url);
    if (!url) continue;
    items.push({
      id: String(row.id ?? url).slice(0, 200),
      title: String(row.title || '').slice(0, 200),
      url,
      preview: gifMediaUrl(row.preview_url) || url,
      width: gifDim(row.width), height: gifDim(row.height),
      source: 'GifSnap',
    });
    if (items.length >= limit) break;
  }
  return items;
}
async function fetchGifs(q, limit) {
  const key = q.toLowerCase() + '|' + limit;
  const hit = gifCache.get(key);
  if (hit && Date.now() - hit.at < GIF_CACHE_TTL_MS) return hit.items;
  const upstream = q
    ? 'https://gifsnap.com/api/v1/gifs/search?q=' + encodeURIComponent(q)
    : 'https://gifsnap.com/api/v1/gifs/trending';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), GIF_TIMEOUT_MS);
  let payload;
  try {
    const res = await fetch(upstream, { signal: ctrl.signal,
      headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error('GifSnap HTTP ' + res.status);
    payload = await res.json();
  } finally { clearTimeout(timer); }
  const items = normalizeGifs(payload, limit);
  if (!items) throw new Error('GifSnap: resposta sem data[]');
  if (gifCache.size >= 100)
    for (const k of [...gifCache.keys()].slice(0, gifCache.size - 99))
      gifCache.delete(k);
  gifCache.set(key, { at: Date.now(), items });
  return items;
}
const isPremiumActive = (a) => !!a && a.premiumTier === 'premium' &&
  !!a.premiumExpiresAt && Date.parse(a.premiumExpiresAt) > Date.now();
// v40 (dono 29/12 20:46): Convidar = Premium gratis mutuo. Todo
// usuario (conta comum, nao oficial travada) tem codigo proprio de
// 6 digitos. A ativa o codigo de B e B ativa o de A: os perfis
// aparecem um pro outro (pendente -> completo) e os DOIS ganham
// 30 dias de Premium. Cada par rende uma vez so; pares novos com
// outras pessoas renovam +30 dias. Codigo nunca sai em pubUser/
// state/directory: so o dono ve o seu, em /api/premium/invite.
const INVITE_REWARD_DAYS = 30;
const PREMIUM_BENEFITS = [
  'Selo roxo de verificacao no perfil e nos posts',
  'Posts de ate 1000 caracteres',
  'Sem anuncio na Pesquisa',
  'Respostas Premium primeiro nos comentarios',
  'Figurinha ao lado do nome',
  'Arco personalizado na foto de perfil',
  'Convite mutuo: +30 dias para os dois, por par novo',
];
const isInviteEligible = (a) => !!a && !a.officialScorp &&
  a.pwAlgo !== 'locked-official';
// v43: GET /api/gifs?q=&limit= publico (GifSnap sem chave,
// normalizado, cache curto, 502 honesto) + DM kind:'gif' com
// imageUrl https preservado no sync (mensagem nova entra como
// veio; conhecida so atualiza read/reaction).
// v42: video 185s (Space anonimo/reacoes/posts compartilhados/
// link de Space, digitando, grupo fixadas multiplas/settings/
// adicionar membro/desaparecer, datas reais). v41: apagar DM p/ os dois (DELETE /api/dm/messages,
// so o remetente) com tombstone anti-ressurreicao em
// state.deletedMessageIds + conv.deletedMessageIds: mergeSync
// ignora id tombstonado (cache velho do remetente nao revive) e
// stateFor nunca devolve mensagem tombstonada. Repetir o DELETE
// de id ja tombstonado = 200 alreadyDeleted (idempotente).
// v41: link de video da Scorp colado em post/comentario novo
// (scorpx.pages.dev, scorp-teste.pages.dev ou so #/curtos/<id> /
// #/post/<id>) anexa o video do post original visivel:
// media=[video original] se o post novo nao tiver midia, mais
// originalPostId/originalAuthorId p/ o cliente mostrar avatar e
// numeros do original. Content fica como veio.
// Ids de post citados por link da Scorp no texto, em ordem.
function scorpLinkPostIds(text) {
  const ids = [], seen = new Set();
  // v57: link limpo de compartilhar /p/<id> (sem #, p/ preview
  // de video no Telegram/WhatsApp) tambem resolve p/ o post.
  const re = /(?<![A-Za-z0-9.-])(?:https?:\/\/)?(?:scorpx\.pages\.dev|scorp-teste\.pages\.dev)(?:\/p\/([A-Za-z0-9_-]+)|(?:\/[^\s#]*)?#?\/(?:curtos|post)\/([A-Za-z0-9_-]+))|(?<![\w.\-/])#\/(?:curtos|post)\/([A-Za-z0-9_-]+)/gi;
  let m;
  while ((m = re.exec(String(text || '')))) {
    const id = m[1] || m[2] || m[3];
    if (id && !seen.has(id)) { seen.add(id); ids.push(id); }
  }
  return ids;
}
function scorpLinkSpaceIds(text) {
  const ids = [], seen = new Set();
  const re = /(?<![A-Za-z0-9.-])(?:https?:\/\/)?(?:scorpx\.pages\.dev|scorp-teste\.pages\.dev)(?:\/[^\s#]*)?#?\/space\/([A-Za-z0-9_-]+)|(?<![\w.\-/])#\/space\/([A-Za-z0-9_-]+)/gi;
  let m;
  while ((m = re.exec(String(text || '')))) {
    const id = m[1] || m[2];
    if (id && !seen.has(id)) { seen.add(id); ids.push(id); }
  }
  return ids;
}
// Primeira midia de video do post (media[] tipo/mime/extensao de
// video, ou videoUrl solto), ou [] se nao houver video.
function videoMediaOf(post) {
  for (const item of (Array.isArray(post?.media) ? post.media : [])) {
    if (!item || typeof item !== 'object') continue;
    const url = typeof item.url === 'string' ? item.url
      : (typeof item.src === 'string' ? item.src : '');
    if (!url) continue;
    const kind = String(item.type || item.kind || item.mimeType ||
      item.mime || '').toLowerCase();
    if (kind === 'video' || kind.startsWith('video/') ||
        /\.(mp4|webm|mov|m4v)(\?|#|$)/i.test(url))
      return [item];
  }
  if (typeof post?.videoUrl === 'string' && post.videoUrl)
    return [{ type: 'video', url: post.videoUrl }];
  return [];
}
// Remove referencias a mensagem tombstonada do preview da
// conversa (lastMessage objeto com id, lastMessageId). Preview
// em texto solto sem id nao da p/ atribuir: fica como o cliente
// mandar (ele recalcula ao receber o tombstone no state).
function scrubConvLast(conv, tomb) {
  if (!conv) return conv;
  if (conv.lastMessageId && tomb.has(conv.lastMessageId)) {
    delete conv.lastMessageId; delete conv.lastMessage;
    delete conv.lastMessageText; delete conv.preview;
  } else if (conv.lastMessage && typeof conv.lastMessage === 'object' &&
      conv.lastMessage.id && tomb.has(conv.lastMessage.id)) {
    delete conv.lastMessage;
  }
  return conv;
}
function newInviteCode(db) {
  const used = new Set((db.accounts || []).map(a => a.inviteCode));
  for (let i = 0; i < 200; i++) {
    const bytes = crypto.getRandomValues(new Uint8Array(4));
    const n = ((bytes[0] << 24) | (bytes[1] << 16) |
      (bytes[2] << 8) | bytes[3]) >>> 0;
    const code = String(100000 + (n % 900000));
    if (!used.has(code)) return code;
  }
  return null;
}
function ensureInviteCodes(db) {
  let changed = false;
  db.invitePairs = (db.invitePairs && typeof db.invitePairs === 'object')
    ? db.invitePairs : {};
  const seen = new Set();
  for (const a of db.accounts || []) {
    if (!isInviteEligible(a)) {
      if (a.inviteCode) { delete a.inviteCode; changed = true; }
      continue;
    }
    if (!/^\d{6}$/.test(String(a.inviteCode || '')) ||
        seen.has(a.inviteCode)) {
      a.inviteCode = newInviteCode(db); changed = true;
    }
    if (a.inviteCode) seen.add(a.inviteCode);
  }
  return changed;
}
function grantPremiumDays(a, days) {
  const now = Date.now();
  const base = Math.max(now, Date.parse(a.premiumExpiresAt || '') || 0);
  a.premiumTier = 'premium';
  if (!a.premiumActivatedAt || !isPremiumActive(a))
    a.premiumActivatedAt = new Date(now).toISOString();
  a.premiumExpiresAt = new Date(base + days * 864e5).toISOString();
  a.premiumDurationDays = days;
  return a.premiumExpiresAt;
}
// Figurinha ao lado do nome: so Premium ativo expoe; expirado some
// da saida mas fica guardado e volta ao renovar (igual ao arco).
// Figurinha do perfil (dono 28/12 04:25): logo do app, estrela
// ou filiacao a um perfil. Para todos, discreta, no perfil.
function profileStickerOut(a) {
  const st = a && a.profileSticker;
  if (!st || !['logo', 'star', 'affiliate'].includes(st.type))
    return null;
  if (st.type === 'affiliate') {
    if (st.pending) return null; // sem consentimento nao expoe
    const h = String(st.handle || '').replace(/^@/, '').toLowerCase();
    if (!/^[a-z0-9_.]{1,30}$/.test(h)) return null;
    return { type: 'affiliate', handle: h };
  }
  return { type: st.type };
}
function nameStickerOut(a) {
  if (!isPremiumActive(a) || !a.nameSticker?.url) return null;
  const st = stickerCheck(a.nameSticker.url, a.nameSticker.source);
  return st.ok ? st.value : null;
}
// v39 (dono 29/12 20:37): contas OFICIAIS da Scorp, assumidas como
// oficiais (nome/bio claros, nada de fingir pessoa). @s e a conta
// principal (logo no avatar, banner preto, selo dourado); @scorp e
// apagada e suas referencias (posts, seguidores, canal Scorp
// Atualizacoes, salas) migram para @s. +10 por pais (sem EUA) e
// +30 por tema, todas douradas, afiliadas ao @s (profileSticker
// affiliate + affiliatedTo) e seguindo @s/@italo/@empresas; @s
// segue @italo/@empresas. Contas travadas: pwAlgo locked-official
// com hash aleatorio nao registrado (checkPw sempre false), sem
// login utilizavel e sem senha conhecida/registrada. Sem posts
// novos (nao poluir o feed). Migracao idempotente no load.
const OFFICIAL_LOGO_URL = 'https://scorp-teste.pages.dev/assets/logo.svg';
const OFFICIAL_BANNER_BLACK = 'data:image/svg+xml;utf8,' +
  encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" ' +
    'width="1500" height="500"><rect width="1500" height="500" ' +
    'fill="#000000"/></svg>');
const OFFICIAL_ACCOUNTS = [
  ['s', 'Scorp', 'Conta oficial da Scorp.', ''],
  ['scorpbrasil', 'Scorp Brasil', 'Conta oficial da Scorp no Brasil.', 'Brasil'],
  ['scorpchina', 'Scorp 中国', 'Scorp 中国官方账号。', '中国'],
  ['scorprussia', 'Scorp Россия', 'Официальный аккаунт Scorp в России.', 'Россия'],
  ['scorpargentina', 'Scorp Argentina', 'Cuenta oficial de Scorp en Argentina.', 'Argentina'],
  ['scorpmexico', 'Scorp México', 'Cuenta oficial de Scorp en México.', 'México'],
  ['scorpcolombia', 'Scorp Colombia', 'Cuenta oficial de Scorp en Colombia.', 'Colombia'],
  ['scorpchile', 'Scorp Chile', 'Cuenta oficial de Scorp en Chile.', 'Chile'],
  ['scorpperu', 'Scorp Perú', 'Cuenta oficial de Scorp en Perú.', 'Perú'],
  ['scorpuruguai', 'Scorp Uruguay', 'Cuenta oficial de Scorp en Uruguay.', 'Uruguay'],
  ['scorpparaguai', 'Scorp Paraguay', 'Cuenta oficial de Scorp en Paraguay.', 'Paraguay'],
  ['scorpcreator', 'Scorp Creator', 'Conta oficial da Scorp para criadores.', ''],
  ['scorpnoticias', 'Scorp Notícias', 'Notícias e novidades oficiais da Scorp.', ''],
  ['scorpesportes', 'Scorp Esportes', 'Conta oficial da Scorp sobre esportes.', ''],
  ['scorpmusica', 'Scorp Música', 'Conta oficial da Scorp sobre música.', ''],
  ['scorpgames', 'Scorp Games', 'Conta oficial da Scorp sobre games.', ''],
  ['scorptech', 'Scorp Tech', 'Tecnologia e produto: conta oficial da Scorp.', ''],
  ['scorpcinema', 'Scorp Cinema', 'Conta oficial da Scorp sobre cinema.', ''],
  ['scorpmemes', 'Scorp Memes', 'Memes oficiais da Scorp.', ''],
  ['scorplive', 'Scorp Live', 'Ao vivo na Scorp: conta oficial.', ''],
  ['scorpclips', 'Scorp Clips', 'Clipes oficiais da Scorp.', ''],
  ['scorpartigos', 'Scorp Artigos', 'Artigos oficiais da Scorp.', ''],
  ['scorpcomunidades', 'Scorp Comunidades', 'Comunidades oficiais da Scorp.', ''],
  ['scorpspaces', 'Scorp Spaces', 'Spaces oficiais da Scorp.', ''],
  ['scorppremium', 'Scorp Premium', 'Scorp Premium: conta oficial.', ''],
  ['scorpads', 'Scorp Ads', 'Anúncios na Scorp: conta oficial para empresas.', ''],
  ['scorpsuporte', 'Scorp Suporte', 'Suporte oficial da Scorp.', ''],
  ['scorpajuda', 'Scorp Ajuda', 'Central de ajuda oficial da Scorp.', ''],
  ['scorpseguranca', 'Scorp Segurança', 'Segurança e privacidade: conta oficial da Scorp.', ''],
  ['scorpdesenvolvedores', 'Scorp Desenvolvedores', 'Conta oficial da Scorp para desenvolvedores.', ''],
  ['scorpdesign', 'Scorp Design', 'Design da Scorp: conta oficial.', ''],
  ['scorpfutebol', 'Scorp Futebol', 'Conta oficial da Scorp sobre futebol.', ''],
  ['scorpanime', 'Scorp Anime', 'Conta oficial da Scorp sobre anime.', ''],
  ['scorpseries', 'Scorp Séries', 'Conta oficial da Scorp sobre séries.', ''],
  ['scorppodcasts', 'Scorp Podcasts', 'Podcasts oficiais da Scorp.', ''],
  ['scorpmoda', 'Scorp Moda', 'Conta oficial da Scorp sobre moda.', ''],
  ['scorpculinaria', 'Scorp Culinária', 'Conta oficial da Scorp sobre culinária.', ''],
  ['scorpviagens', 'Scorp Viagens', 'Conta oficial da Scorp sobre viagens.', ''],
  ['scorpfotografia', 'Scorp Fotografia', 'Conta oficial da Scorp sobre fotografia.', ''],
  ['scorpartes', 'Scorp Artes', 'Conta oficial da Scorp sobre artes.', ''],
  ['scorpcultura', 'Scorp Cultura', 'Conta oficial da Scorp sobre cultura.', ''],
];
// Mesma lista do registro: vale p/ cadastro, troca de @ e PATCH perfil.
// @scorp segue reservado mesmo apagado; @s e oficiais tambem.
const RESERVED_USERNAMES = ['admin', 'suporte', 'oficial', 'muforce',
  'scorp', 'oscix', 'italo', 'empresas',
  ...OFFICIAL_ACCOUNTS.map(([h]) => h)];
const isReservedUsername = (u) =>
  RESERVED_USERNAMES.includes(String(u || '').toLowerCase());
// v35: contas descartaveis de prova/QA conhecidas (padroes reais
// criados pelas frentes de teste desde o zero de 26/12). So estes
// formatos somem do feed/sugestoes de usuario real; @scorp,
// @italoyy, @italoo e qualquer @ comum nunca casam. Nada e apagado:
// a propria conta de prova continua vendo tudo, e quem segue uma
// conta de prova continua vendo o perfil dela (botao Seguir nao
// quebra) — so os posts dela saem do feed de quem nao e prova.
const DISPOSABLE_HANDLE = /^(prova\d|prova_|provaapk|provaconfete|provadm|provaesq|provafig|provamodal|provanav|provaonda|provaou|qa\d|qa_|qaa2|qab2|qaf7|testeapp$|teste\d|teste_)/;
const isDisposableHandle = (u) =>
  DISPOSABLE_HANDLE.test(String(u || '').toLowerCase());
// Nascimento: valida 18+ e devolve SO o ano (nunca guardar a data
// completa). {ok,birthYear} ou {ok:false,status,error}.
function birthDateCheck(value) {
  const bm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  if (!bm) return { ok: false, status: 400, error: 'Data de nascimento inválida.' };
  const by = Number(bm[1]), bmo = Number(bm[2]), bd = Number(bm[3]);
  const birth = new Date(Date.UTC(by, bmo - 1, bd));
  if (birth.getUTCFullYear() !== by || birth.getUTCMonth() !== bmo - 1 ||
      birth.getUTCDate() !== bd)
    return { ok: false, status: 400, error: 'Data de nascimento inválida.' };
  const nowD = new Date();
  let age = nowD.getUTCFullYear() - by;
  if (nowD.getUTCMonth() < bmo - 1 ||
      (nowD.getUTCMonth() === bmo - 1 && nowD.getUTCDate() < bd)) age--;
  if (age < 18)
    return { ok: false, status: 403, error: 'A Scorp é para maiores de 18 anos.' };
  if (age > 120)
    return { ok: false, status: 400, error: 'Data de nascimento inválida.' };
  return { ok: true, birthYear: by };
}
// Space: papel do usuario (host/cohost/speaker/listener) a partir de
// hostId, participants[{userId,role}] e listas legadas speakerIds/
// listenerIds. Ao vivo: status 'live' (legado sem status e sem
// endedAt tambem conta, p/ nao quebrar Space antigo em andamento).
function spaceRoleOf(sp, userId) {
  if (!sp || !userId) return null;
  if (sp.hostId === userId) return 'host';
  const p = (sp.participants || []).find(x => x && (x.userId === userId || x.id === userId));
  if (p && ['host', 'cohost', 'speaker', 'listener'].includes(p.role)) return p.role;
  if ((sp.speakerIds || []).includes(userId)) return 'speaker';
  if ((sp.cohostIds || []).includes(userId)) return 'cohost';
  if (p || (sp.listenerIds || []).includes(userId)) return 'listener';
  return null;
}
const spaceIsLive = (sp) => !!sp &&
  (sp.status === 'live' || (sp.status === undefined && !sp.endedAt));
const spaceIsEnded = (sp) => !!sp && (sp.status === 'ended' || !!sp.endedAt);
const spaceIsPrivate = (sp) => !!sp &&
  (sp.visibility === 'private' || sp.isPrivate === true || sp.private === true);
const spaceCanSpeak = (sp, userId) =>
  ['host', 'cohost', 'speaker'].includes(spaceRoleOf(sp, userId));

// Anuncios (v36): fora do feed/state. placement 'search' e o card
// horizontal da Pesquisa, abaixo da barra Explorar/Assuntos e acima
// dos assuntos (site e APK; selo amarelo "Anuncio" e "Saiba mais"
// fora do card sao do cliente). @italo tem credito infinito e
// nunca desconta; qualquer outra conta gasta 1 credito de
// db.adCredits[userId] por anuncio. Sem anuncio ativo do placement,
// sai o house ad abaixo (nunca gravado em db.ads, nunca apagavel).
const AD_PLACEMENTS = ['search'];
const AD_CAP = 100;
const HOUSE_AD = Object.freeze({
  id: 'ad_house_clash', title: 'Clash Royale',
  text: 'Monte seu deck e entre na arena.', advertiser: 'Supercell',
  url: 'https://supercell.com/en/games/clashroyale/',
  imageUrl: 'https://scorp-teste.pages.dev/assets/ads-clash-royale.jpg',
  placement: 'search', cta: 'Saiba mais', label: 'Anúncio',
  authorUsername: null, createdAt: null,
});
const isAdInfiniteUser = (me) =>
  !!me && ['italo', 'italoy'].includes(String(me.username || '').toLowerCase());
// Bancos antigos nao tem db.ads/db.adCredits: inicializa (e saneia)
// sem tocar no resto. Idempotente; chamado no normalizeDb e nas
// rotas de anuncio.
function ensureAdsDb(db) {
  if (!Array.isArray(db.ads)) db.ads = [];
  db.ads = db.ads.filter(ad => ad && typeof ad === 'object' &&
    !Array.isArray(ad) && ad.id !== HOUSE_AD.id)
    .sort((a, b) => (Date.parse(b.createdAt || '') || 0) -
      (Date.parse(a.createdAt || '') || 0))
    .slice(0, AD_CAP);
  if (!db.adCredits || typeof db.adCredits !== 'object' ||
      Array.isArray(db.adCredits)) db.adCredits = {};
  for (const [userId, value] of Object.entries(db.adCredits)) {
    const n = Math.floor(Number(value));
    if (Number.isFinite(n) && n > 0) db.adCredits[userId] = n;
    else delete db.adCredits[userId];
  }
  return db;
}

// v37 (dono 29/12): @italoy vira @italo com Premium. Idempotente:
// so renomeia se @italo nao existir; Premium de 10 anos sem encurtar
// um prazo maior ja existente. Credito infinito de anuncios segue
// a conta (isAdInfiniteUser aceita o @ novo). Retorna se mudou algo
// (o construtor persiste na hora).
const handleHistoryOf = (a) => (Array.isArray(a?.usernameHistory)
  ? a.usernameHistory : [])
  .map(x => String(x?.username || x || '').toLowerCase()).filter(Boolean);
// Conta do dono: Premium de 3650 dias (so ele recebeu) ou quem ja
// foi @italo/@italoy. Nunca casa conta comum nem oficial.
const isOwnerItaloAccount = (a) => !!a && !a.officialScorp &&
  (Number(a.premiumDurationDays) >= 3650 ||
   handleHistoryOf(a).some(h => h === 'italo' || h === 'italoy') ||
   ['italo', 'italoy'].includes(String(a.username || '').toLowerCase()));
function recordUsernameHistory(a, oldHandle) {
  const old = String(oldHandle || '').trim();
  if (!old || old.toLowerCase() ===
      String(a.username || '').toLowerCase()) return;
  a.usernameHistory = Array.isArray(a.usernameHistory)
    ? a.usernameHistory : [];
  if (!handleHistoryOf(a).includes(old.toLowerCase()))
    a.usernameHistory.push({ username: old,
      changedAt: new Date().toISOString() });
}
function applyOwnerItalo(db) {
  const accounts = db.accounts || [];
  const owner = accounts.find(a =>
    String(a.username || '').toLowerCase() === 'italoy');
  const taken = accounts.some(a =>
    String(a.username || '').toLowerCase() === 'italo');
  let changed = false;
  let target = owner && !taken ? owner
    : accounts.find(a => String(a.username || '').toLowerCase() === 'italo');
  if (owner && !taken) { owner.username = 'italo'; changed = true; }
  // v60: restaura @italo UMA vez se o dono trocou o @ e o handle
  // ficou livre (flag evita desfazer troca futura dele; retomar
  // depois continua possivel pelo PATCH, ver isOwnerItaloAccount).
  if (!target && !taken && !db.ownerItaloRestoredV60) {
    const renamed = accounts.find(isOwnerItaloAccount);
    if (renamed) {
      const before = renamed.username;
      renamed.username = 'italo';
      recordUsernameHistory(renamed, before);
      target = renamed; changed = true;
    }
    db.ownerItaloRestoredV60 = true; changed = true;
  }
  if (target) {
    const now = Date.now();
    const until = now + 3650 * 24 * 60 * 60 * 1000;
    if (target.premiumTier !== 'premium' ||
        !(Date.parse(target.premiumExpiresAt || '') >= until)) {
      target.premiumTier = 'premium';
      if (!target.premiumActivatedAt)
        target.premiumActivatedAt = new Date(now).toISOString();
      if (!(Date.parse(target.premiumExpiresAt || '') >= until))
        target.premiumExpiresAt = new Date(until).toISOString();
      target.premiumDurationDays = 3650;
      changed = true;
    }
  }
  return changed;
}
// v38 (dono 29/12): @empresas (Scorp Empresas) com selo DOURADO
// de empresa verificada. Gravado na conta (verifiedKind='gold'),
// nunca aceito do cliente; pubUser entrega verified='gold' e os
// clientes desenham dourado + foto levemente quadrada. Idempotente:
// so a conta @empresas existente, nao cria conta nem mexe no resto.
function applyEmpresasGold(db) {
  const a = (db.accounts || []).find(x =>
    String(x.username || '').toLowerCase() === 'empresas');
  if (!a || a.verifiedKind === 'gold') return false;
  a.verifiedKind = 'gold';
  return true;
}
// Troca referencias oldId -> newId em profundidade (posts, follows,
// conversas, salas...), incluindo chaves e chaves "conv:<id>".
// Arrays de ids nao duplicam o newId. Retorna se mudou algo.
function replaceIdDeep(value, oldId, newId, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return false;
  seen.add(value);
  let changed = false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (value[i] === oldId) { value[i] = newId; changed = true; }
      else if (replaceIdDeep(value[i], oldId, newId, seen)) changed = true;
    }
    if (changed) {
      let keptNew = false;
      for (let i = value.length - 1; i >= 0; i--) {
        if (value[i] !== newId) continue;
        if (keptNew) value.splice(i, 1); else keptNew = true;
      }
    }
    return changed;
  }
  for (const k of Object.keys(value)) {
    const nk = k === oldId ? newId
      : k.endsWith(':' + oldId) ? k.slice(0, -oldId.length) + newId : k;
    if (nk !== k) {
      if (!(nk in value)) value[nk] = value[k];
      delete value[k]; changed = true;
      if (replaceIdDeep(value[nk], oldId, newId, seen)) changed = true;
    } else if (value[k] === oldId) { value[k] = newId; changed = true; }
    else if (replaceIdDeep(value[k], oldId, newId, seen)) changed = true;
  }
  return changed;
}
function dedupeMembersById(list, idOf, rankOf) {
  if (!Array.isArray(list)) return false;
  const best = new Map(); let changed = false;
  for (const m of list) {
    const id = m && idOf(m); if (!id) continue;
    if (!best.has(id)) best.set(id, m);
    else { changed = true;
      if (rankOf(m) < rankOf(best.get(id))) best.set(id, m); }
  }
  if (!changed) return false;
  const kept = new Set(best.values());
  for (let i = list.length - 1; i >= 0; i--)
    if (list[i] && idOf(list[i]) && !kept.has(list[i])) list.splice(i, 1);
  return true;
}
function applyOfficialAccounts(db) {
  let changed = false;
  db.accounts = db.accounts || [];
  if (!db.state || typeof db.state !== 'object') db.state = emptyState();
  const byHandle = new Map(db.accounts.map(a =>
    [String(a.username || '').toLowerCase(), a]));
  const officials = [];
  for (const [handle, name, bio, location] of OFFICIAL_ACCOUNTS) {
    let a = byHandle.get(handle);
    // Handle ja tomado por conta alheia (sem marca oficial): nao
    // sequestrar nem travar conta de terceiro; fica p/ ajuste manual.
    if (a && !a.officialScorp && a.id !== 'u_official_' + handle) {
      officials.push(null); continue;
    }
    if (!a) {
      a = { id: 'u_official_' + handle, username: handle, email: '',
        createdAt: new Date().toISOString(), publicKeyJwk: null,
        salt: randomHex(16), hash: randomHex(32),
        pwAlgo: 'locked-official' };
      db.accounts.push(a); byHandle.set(handle, a); changed = true;
    }
    const desired = { username: handle, name, bio, location,
      avatar: OFFICIAL_LOGO_URL, banner: OFFICIAL_BANNER_BLACK,
      bannerColor: '#000000', website: 'https://scorp-teste.pages.dev',
      verifiedKind: 'gold', officialScorp: true,
      affiliatedTo: handle === 's' ? null : 's',
      profileSticker: handle === 's' ? { type: 'logo' }
        : { type: 'affiliate', handle: 's' } };
    for (const [k, v] of Object.entries(desired))
      if (JSON.stringify(a[k]) !== JSON.stringify(v)) {
        a[k] = v; changed = true; }
    if (a.pwAlgo !== 'locked-official') {
      a.pwAlgo = 'locked-official';
      a.salt = randomHex(16); a.hash = randomHex(32); changed = true;
    }
    officials.push(a);
  }
  const s = officials[0];
  if (!s) return changed;
  // Apaga @scorp migrando referencias p/ @s (posts/seguidores/canal
  // nao somem). Tombstone guarda o id antigo p/ salas/mensagens de
  // sala (storage separado/lazy) e p/ sync velho nao ressuscitar.
  const old = db.accounts.find(a =>
    String(a.username || '').toLowerCase() === 'scorp');
  if (old && old.id !== s.id) {
    db.deletedOfficialScorpId = old.id;
    db.accounts = db.accounts.filter(a => a.id !== old.id);
    db.sessions = db.sessions || {};
    for (const k of Object.keys(db.sessions)) {
      const v = db.sessions[k];
      if ((typeof v === 'string' ? v : v?.userId) === old.id)
        delete db.sessions[k];
    }
    if (Array.isArray(db.apiKeys))
      db.apiKeys = db.apiKeys.filter(k => k.userId !== old.id);
    changed = true;
  }
  const tomb = db.deletedOfficialScorpId;
  if (tomb && tomb !== s.id) {
    if (Array.isArray(db.state.users)) {
      const before = db.state.users.length;
      db.state.users = db.state.users.filter(u =>
        u && u.id !== tomb &&
        !(String(u.username || '').toLowerCase() === 'scorp' &&
          u.id !== s.id));
      if (db.state.users.length !== before) changed = true;
    }
    if (replaceIdDeep(db.state, tomb, s.id)) changed = true;
    for (const obj of [db.edgeMeta, db.userLists, db.userPrefs,
        db.userSettings, db.adCredits, db.affiliateApprovals])
      if (obj && replaceIdDeep(obj, tomb, s.id)) changed = true;
    const roleRank = (r) => ({ owner: 0, admin: 1, moderator: 2,
      member: 3 })[r] ?? 4;
    for (const c of db.state.communities || [])
      if (dedupeMembersById(c.members, m => m.id || m.userId,
        m => roleRank(m.role))) changed = true;
    for (const sp of db.state.spaces || [])
      if (dedupeMembersById(sp.participants, m => m.userId || m.id,
        m => roleRank(m.role))) changed = true;
  }
  // Seguir: oficiais -> @s/@italo/@empresas; @s -> @italo/@empresas.
  const targets = [s,
    byHandle.get('italo'), byHandle.get('empresas')].filter(Boolean);
  db.state.followEdges = db.state.followEdges || {};
  for (const a of officials) {
    if (!a) continue;
    const want = targets.filter(t => t.id !== a.id).map(t => t.id);
    const cur = Array.isArray(db.state.followEdges[a.id])
      ? db.state.followEdges[a.id] : [];
    const next = [...new Set([...cur.filter(id => id !== a.id), ...want])];
    if (JSON.stringify(next) !== JSON.stringify(cur)) {
      db.state.followEdges[a.id] = next; changed = true; }
  }
  // Consentimento da afiliacao: o @s aprova as oficiais (figurinha
  // affiliate so expoe com aprovacao no modelo existente).
  db.affiliateApprovals = db.affiliateApprovals || {};
  const approved = new Set(db.affiliateApprovals[s.id] || []);
  const beforeApproved = approved.size;
  for (const a of officials) if (a && a.id !== s.id) approved.add(a.id);
  if (approved.size !== beforeApproved ||
      !Array.isArray(db.affiliateApprovals[s.id])) {
    db.affiliateApprovals[s.id] = [...approved]; changed = true; }
  return changed;
}
// Salas (canal Scorp Atualizacoes): dono/membros do @scorp apagado
// passam p/ @s; canal nao e apagado. Idempotente.
function applyOfficialRooms(db, roomsData) {
  const tomb = db && db.deletedOfficialScorpId;
  if (!tomb || !roomsData || !Array.isArray(roomsData.rooms)) return false;
  const s = (db.accounts || []).find(a =>
    String(a.username || '').toLowerCase() === 's');
  if (!s || tomb === s.id) return false;
  let changed = replaceIdDeep(roomsData, tomb, s.id);
  const roleRank = (r) => ({ owner: 0, admin: 1, moderator: 2,
    member: 3 })[r] ?? 4;
  for (const room of roomsData.rooms)
    if (dedupeMembersById(room.members, m => m.id,
      m => roleRank(m.role))) changed = true;
  return changed;
}

const verifiedOut = (a) => {
  if (!a) return 'none';
  const u = String(a.username || '').toLowerCase();
  if (a.verifiedKind === 'gold' || a.officialScorp || u === 's' ||
      u === 'empresas' || u === 'oscix') return 'gold';
  if (a.verifiedKind === 'white') return 'white';
  return isPremiumActive(a) ? 'blue' : 'none';
};
// Credito SO do proprio usuario; anonimo = null. Nunca expoe o
// mapa db.adCredits nem saldo de terceiro.
function adCreditFor(db, me) {
  if (!me) return null;
  ensureAdsDb(db);
  const username = me.username;
  if (isAdInfiniteUser(me))
    return { infinite: true, balance: null, canPost: true, username };
  const balance = db.adCredits[me.id] || 0;
  return { infinite: false, balance, canPost: balance >= 1, username };
}
// Saida publica do anuncio: exatamente o contrato, sem authorId
// nem qualquer campo interno/credito.
function adOut(db, ad) {
  const author = ad.authorId
    ? (db.accounts || []).find(a => a.id === ad.authorId) : null;
  return {
    id: ad.id, title: ad.title || '', text: ad.text || '',
    advertiser: ad.advertiser || '', url: ad.url || '',
    imageUrl: ad.imageUrl || '', placement: ad.placement || 'search',
    cta: 'Saiba mais', label: 'Anúncio',
    authorUsername: author ? author.username
      : (ad.authorUsername || null),
    createdAt: ad.createdAt || null,
  };
}
function activeAds(db, placement) {
  ensureAdsDb(db);
  return db.ads
    .filter(ad => (ad.placement || 'search') === placement &&
      ad.active !== false && !ad.deleted)
    .sort((a, b) => (Date.parse(b.createdAt || '') || 0) -
      (Date.parse(a.createdAt || '') || 0));
}

const emptyState = () => ({
  currentUserId: '', users: [], followingIds: [], followEdges: {},
  closeFriendIds: [], closeFriendOfIds: [], mutedUserIds: [], blockedUserIds: [],
  hiddenPostIds: [], hiddenTrendIds: [], deletedPostIds: [], deletedSpaceIds: [],
  deletedListIds: [], deletedMessageIds: [], clearedConversations: {},
  posts: [], eliminatedPosts: [], notifications: [], conversations: [],
  spaces: [], communities: [], lists: [], trends: [], bookmarkFolders: [],
  drafts: [], scheduledPosts: [], supportTickets: [], lgpdRequests: [],
  reports: [], recentSearches: [], settings: {},
  creatorSubscriptions: [], creatorTips: [], creatorPayouts: [],
  userPreferences: {}, liveStudio: {},
});
const freshDb = () => ({ accounts: [], sessions: {}, state: emptyState(),
  updatedAt: new Date().toISOString(), uploads: {}, ads: [], adCredits: {},
  invitePairs: {} });

const textEncoder = new TextEncoder();
const toHex = (bytes) => [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
const randomHex = (n) => toHex(crypto.getRandomValues(new Uint8Array(n)));
async function sha256Hex(str) {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(String(str)));
  return toHex(new Uint8Array(digest));
}
async function pbkdf2Hex(password, saltHex) {
  const salt = new Uint8Array(saltHex.match(/../g).map(h => parseInt(h, 16)));
  const key = await crypto.subtle.importKey('raw', textEncoder.encode(String(password)),
    'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITERATIONS }, key, 256);
  return toHex(new Uint8Array(bits));
}
async function hashPw(password) {
  const salt = randomHex(16);
  return { salt, hash: await pbkdf2Hex(password, salt), pwAlgo: 'pbkdf2-sha256-100k' };
}
function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
async function checkPw(password, account) {
  try {
    if (!account || account.pwAlgo !== 'pbkdf2-sha256-100k') return false;
    return timingSafeEqualStr(await pbkdf2Hex(password, account.salt), account.hash);
  } catch { return false; }
}
function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
const monthYearPt = (iso) => {
  const t = Date.parse(iso || '');
  if (!t) return '';
  return new Date(t).toLocaleDateString('pt-BR',
    { month: 'long', year: 'numeric', timeZone: 'America/Fortaleza' });
};
// v44 categoria: so conta oficial (officialScorp) ou o admin
// @italo publica category/categoryFeed/sourceCredit. Usuario
// comum nao forja: os tres campos sao removidos na escrita
// (mergeSync) e suprimidos na leitura (postForViewer) mesmo se
// um banco antigo ja tiver o campo gravado por comum.
// v58: shortsOnly segue a mesma regra (so oficial/@italo).
const isCategoryAuthor = (a) => !!a &&
  (a.officialScorp === true ||
   String(a.username || '').toLowerCase() === 'italo');
// v44 correcao Italo 30/12: conta oficial de pais/tema (afiliada
// ao @s: @scorpbrasil, @scorpchina, @scorpesportes...) publica
// SEM identidade no feed/Curtos mesmo sem mandar category: o
// servidor marca category=<sufixo do @> (brasil/china/esportes)
// e categoryFeed=true em post de topo. @s/@empresas/@italo e
// conta real seguem normais. Cliente usa category p/ peso
// (Brasil mais peso na intercalacao).
const countryThemeCategoryOf = (a) => {
  if (!a || a.officialScorp !== true) return null;
  const aff = String(a.affiliatedTo || '').replace(/^@/, '')
    .toLowerCase();
  const uname = String(a.username || '').toLowerCase();
  if (aff !== 's' || !/^scorp[a-z0-9]+$/.test(uname)) return null;
  return uname.slice('scorp'.length) || null;
};
const cleanCategory = (v) => {
  if (typeof v !== 'string') return null;
  const c = v.trim().replace(/\s+/g, ' ');
  return c && c.length <= 60 && !/[<>\u0000-\u001f]/.test(c) ? c : null;
};
const cleanSourceCredit = (v) => {
  if (typeof v !== 'string') return null;
  const c = v.trim().replace(/\s+/g, ' ');
  return c && c.length <= 200 && !/[<>\u0000-\u001f]/.test(c) ? c : null;
};
// Normaliza os campos de categoria de um post/agendado conforme
// o autor: autorizado mantem (categoryFeed so com category);
// nao autorizado perde os tres. Muta e devolve o objeto.
function sanitizeCategoryFields(post, author) {
  if (!post || typeof post !== 'object') return post;
  if (!isCategoryAuthor(author)) {
    delete post.category; delete post.categoryFeed;
    delete post.sourceCredit; delete post.shortsOnly;
    return post;
  }
  const derived = countryThemeCategoryOf(author);
  const category = cleanCategory(post.category) || derived;
  if (category) post.category = category; else delete post.category;
  post.categoryFeed = !!category && !post.replyToId &&
    (post.categoryFeed === true || !!derived);
  // v58: so nos Curtos (fora do feed); resposta nunca e shortsOnly.
  post.shortsOnly = post.shortsOnly === true && !post.replyToId;
  const credit = cleanSourceCredit(post.sourceCredit);
  if (credit) post.sourceCredit = credit; else delete post.sourceCredit;
  return post;
}
// v45 (dono 30/12): primeiros posts de categoria nas contas
// oficiais ja criadas, sem credito de fonte e sem identidade no
// feed (category/categoryFeed derivados do @ oficial). Brasil
// com mais peso: 3 dos 4 em @scorpbrasil, 1 em @scorpmemes.
// Semeadura unica (flag): apagar depois nao ressuscita.
const CATEGORY_SEED_POSTS = [
  ['p_cat_20261230_lagarto', 'scorpbrasil',
   'O lagarto correndo no carro',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f7e941a25ad405d72042',
   '2026-12-30T05:36:00.000Z'],
  ['p_cat_20261230_cachorros', 'scorpbrasil',
   'A reação deles diz tudo',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/9d105dab57afa37f1a34',
   '2026-12-30T05:35:00.000Z'],
  ['p_cat_20261230_banho', 'scorpbrasil',
   'Banho de mangueira do jeitinho que ele gosta',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/e4c31a2381730a817837',
   '2026-12-30T05:34:00.000Z'],
  ['p_cat_20261230_gatos', 'scorpmemes',
   'Os gatinhos na praia à noite',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/7176d4532542db4b2039',
   '2026-12-30T05:33:00.000Z'],
];
// v46 (dono 30/12): novelas de IA do Cabelo de Boneca +
// Trump/Cuba/Lula, sem credito e sem crianca. Brasil com mais
// peso: 3 em @scorpbrasil, 2 em @scorpnoticias.
const CATEGORY_SEED_POSTS_2 = [
  ['p_cat_20261230_cabelo', 'scorpbrasil',
   'O Cabelo de Boneca chegou',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/8b7757f54785777f28be',
   '2026-12-30T05:41:00.000Z'],
  ['p_cat_20261230_espetinho', 'scorpbrasil',
   'Novela de IA: o espetinho do Cabelo de Boneca',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/95f8811646dadda48c79',
   '2026-12-30T05:40:00.000Z'],
  ['p_cat_20261230_blitz', 'scorpbrasil',
   'Novela de IA: a blitz do Cabelo de Boneca',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/4966430443ece847e0af',
   '2026-12-30T05:39:00.000Z'],
  ['p_cat_20261230_lula_madrugada', 'scorpnoticias',
   'Good morning… e o Lula acordou assim',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/5614653582ceb29976f5',
   '2026-12-30T05:38:00.000Z'],
  ['p_cat_20261230_trump_vem', 'scorpnoticias',
   'Lula de boa em Brasília… Trump is coming',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/4db32e50217a917c283a',
   '2026-12-30T05:37:00.000Z'],
];
// v48 (dono 30/12): lote de 5 em 5 — meme de casal, novela de
// IA Cabelo de Boneca, mulher no onibus, fofoca de
// subcelebridades/famosos. Sem credito, sem crianca.
const CATEGORY_SEED_POSTS_3 = [
  ['p_cat_20261230_casal_cedo', 'scorpbrasil',
   'Chegando mais cedo em casa',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/aed981c11ca25580031b',
   '2026-12-30T05:56:00.000Z'],
  ['p_cat_20261230_cabelo_porto', 'scorpbrasil',
   'Novela de IA: Cabelo de Boneca no Réveillon de Porto Seguro',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/4c79b7a850e552e7d265',
   '2026-12-30T05:55:00.000Z'],
  ['p_cat_20261230_onibus_barriga', 'scorpbrasil',
   'Dor de barriga no ônibus: crise forte, não aguentei',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/adfadefe72c83141be18',
   '2026-12-30T05:54:00.000Z'],
  ['p_cat_20261230_vini_jordana', 'scorpnoticias',
   'Vini Jr. e ex-BBB Jordana foram vistos juntos',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/4ec786d1a2d5dc4d9683',
   '2026-12-30T05:53:00.000Z'],
  ['p_cat_20261230_entrevista_fofoca', 'scorpnoticias',
   'A entrevista que deu o que falar',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/30b00a8c228752699791',
   '2026-12-30T05:52:00.000Z'],
];
// v49 (dono 30/12): lote politica/policia/grau/musica.
const CATEGORY_SEED_POSTS_4 = [
  ['p_cat_20261230_eua_cuba', 'scorpnoticias',
   'Estados Unidos lançam ataques com mísseis contra Cuba',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/aecf24948165e7c33fae',
   '2026-12-30T06:05:00.000Z'],
  ['p_cat_20261230_policia_baep', 'scorpbrasil',
   'Abordagem da polícia: “tá fazendo o que aqui?”',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/2d4add6402fc9d4340c1',
   '2026-12-30T06:04:00.000Z'],
  ['p_cat_20261230_grau_moto', 'scorpgames',
   'Grau de moto no jogo',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/b1b0a207d2b0a6144617',
   '2026-12-30T06:03:00.000Z'],
  ['p_cat_20261230_show_matue', 'scorpmusica',
   'O dia em que o Matuê estava no show do Travis Scott',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/0c3b5a92ba03678769c4',
   '2026-12-30T06:02:00.000Z'],
];
// v50 (dono 30/12): memes novos, menos meme de velho.
const CATEGORY_SEED_POSTS_5 = [
  ['p_cat_20261230_trump_cuba_meme', 'scorpnoticias',
   'Alô Trump: drones em Cuba e o cargueiro russo',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/943b8d6ae217ddba63d0',
   '2026-12-30T06:20:00.000Z'],
  ['p_cat_20261230_grau_real', 'scorpbrasil',
   'Grau de moto no evento: chamou no 244',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/51500c6a0dba1c3767e3',
   '2026-12-30T06:19:00.000Z'],
  ['p_cat_20261230_novela_fabia', 'scorpbrasil',
   'A conversa da Fábia sobre os bens: cena da novela',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c97dc79653e384a37350',
   '2026-12-30T06:18:00.000Z'],
  ['p_cat_20261230_forro_funk', 'scorpmusica',
   'Bendito o dia que juntaram funk com forró',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/2083b882b5a4e7c7e4e8',
   '2026-12-30T06:17:00.000Z'],
];
// v51 (dono 30/12): lote novo, sem credito, sem crianca.
const CATEGORY_SEED_POSTS_6 = [
  ['p_cat_20261230_trump_cuba_lula', 'scorpnoticias',
   'Lula teme escalada entre EUA e Cuba, diz o Itamaraty',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/dc67bc474f1bc20bb688',
   '2026-12-30T06:30:00.000Z'],
  ['p_cat_20261230_dupla_motos', 'scorpbrasil',
   'A dupla: Ducati e BMW lado a lado',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/0688cd88c9d3e331c398',
   '2026-12-30T06:29:00.000Z'],
  ['p_cat_20261230_show_forro', 'scorpmusica',
   'Show de forró lotado: o paredão ligou sozinho',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/8bed0040c46047d0097c',
   '2026-12-30T06:28:00.000Z'],
];
// v52 (dono 30/12): lote de 12 de politica (Lula/Bolsonaro/
// Trump/guerra/Cuba); 10 postados, sem credito, sem crianca.
// Segurados: 1 de 19min49 (nao e curto) e 1 com menor ao
// fundo atras do Trump. Videos comprimidos p/ 720p.
const CATEGORY_SEED_POSTS_7 = [
  ['p_cat_20261230_lula_barcelona_cuba', 'scorpnoticias',
   'Lula em Barcelona pede a Trump o fim do bloqueio econômico a Cuba',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/4168684eacd23ebc660f',
   '2026-12-30T06:56:00.000Z'],
  ['p_cat_20261230_lula_defende_cuba_direita', 'scorpbrasil',
   'Enquanto Lula defende Cuba, a direita reage',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c8f5561d12e33f401e35',
   '2026-12-30T06:55:00.000Z'],
  ['p_cat_20261230_lula_trump_onu', 'scorpnoticias',
   'O governo Lula enfrenta Trump na ONU?',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f3c5a07e912c1bc33ce7',
   '2026-12-30T06:54:00.000Z'],
  ['p_cat_20261230_trump_recado_cuba', 'scorpbrasil',
   'Trump mandou o recado sobre Cuba',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/60c907b811dd91481341',
   '2026-12-30T06:53:00.000Z'],
  ['p_cat_20261230_onu_emergencia_cuba', 'scorpnoticias',
   'Reunião de emergência da ONU sobre Cuba',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f88ac786ed74b456a17b',
   '2026-12-30T06:52:00.000Z'],
  ['p_cat_20261230_lula_bate_frente_trump', 'scorpnoticias',
   'Lula bate de frente com Trump e sai em defesa de Cuba',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/d8d7cdf00ac05acc6ebd',
   '2026-12-30T06:51:00.000Z'],
  ['p_cat_20261230_lula_condena_ataques_cuba', 'scorpnoticias',
   'Governo Lula condena ataques dos EUA a Cuba e cobra fim do bloqueio',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f5bef3b559aa0dd8d366',
   '2026-12-30T06:50:00.000Z'],
  ['p_cat_20261230_maduro_diaz_tabuleiro', 'scorpbrasil',
   'Maduro, Díaz e o tabuleiro da América Latina',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/62421d4b04625dbf6f4f',
   '2026-12-30T06:49:00.000Z'],
  ['p_cat_20261230_trump_escudo_americas', 'scorpnoticias',
   'Trump com líderes do Escudo das Américas após a ofensiva em Cuba',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/dce9e0d6e8a5b76d4e7e',
   '2026-12-30T06:48:00.000Z'],
  ['p_cat_20261230_lula_corre_onu', 'scorpbrasil',
   'Pra defender Cuba, Lula corre pra ONU. E o brasileiro?',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/9c715f7fc60366df5461',
   '2026-12-30T06:47:00.000Z'],
];
// v53 (dono 30/12): lote variado de todo tipo; 7 de 8
// postados, sem credito. Segurado: 1 com bebes/criancas.
// Brasil com mais peso: 4 em @scorpbrasil.
const CATEGORY_SEED_POSTS_8 = [
  ['p_cat_20261230_tecnicos_campo', 'scorpbrasil',
   'Os técnicos também jogam: cada lance na beira do campo',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/93b31875f3e7c7f113f1',
   '2026-12-30T07:20:00.000Z'],
  ['p_cat_20261230_desenho_confuso', 'scorpmusica',
   'Hoje estou confuso: o desenho que chora com a música',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/200c77f64617bce83302',
   '2026-12-30T07:19:00.000Z'],
  ['p_cat_20261230_caminhoes_estrada', 'scorpbrasil',
   'Comboio de caminhões na estrada molhada',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/87091047963214333711',
   '2026-12-30T07:18:00.000Z'],
  ['p_cat_20261230_novela_boxe_ia', 'scorpbrasil',
   'Novela de IA: a luta de boxe mais improvável',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c729f26aa36cf148611a',
   '2026-12-30T07:17:00.000Z'],
  ['p_cat_20261230_cantando_galera', 'scorpmusica',
   'Ela cantando ao vivo no meio da galera',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f44f41afb8da072effc6',
   '2026-12-30T07:16:00.000Z'],
  ['p_cat_20261230_novela_ia_episodio', 'scorpbrasil',
   'Novela de IA: no episódio anterior…',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/8e1e6d2c525af88466c3',
   '2026-12-30T07:15:00.000Z'],
  ['p_cat_20261230_gaiola_ibama', 'scorpmemes',
   'Ele ia tranquilo com a gaiola… até o IBAMA aparecer',
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a9c7a457b0267f3a130a',
   '2026-12-30T07:14:00.000Z'],
];
// v54 (dono 30/12): lote de 30 baixado DIRETO do TikTok,
// sem Telegram e sem marca do TikTok, sem credito, sem
// crianca nos quadros conferidos. Brasil com mais peso
// (11 em @scorpbrasil). Semeadura unica.
const CATEGORY_SEED_POSTS_9 = [
  ['p_cat_20261230_l30_834720', 'scorpesportes',
   "Habilidades e lances inesquecíveis do futebol",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/1a6ad8675552bfb50326',
   '2026-12-30T08:50:00.000Z'],
  ['p_cat_20261230_l30_020385', 'scorpesportes',
   "Dribles e magia de Neymar em campo",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c0d59840a354fd091136',
   '2026-12-30T08:49:00.000Z'],
  ['p_cat_20261230_l30_945748', 'scorpbrasil',
   "Conselhos de fé: abrace quem te abraça e cuide de quem cuida de você",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/976566ee6e879b7b58b0',
   '2026-12-30T08:48:00.000Z'],
  ['p_cat_20261230_l30_788148', 'scorpmemes',
   "Animação em blocos: assista antes de 2027 chegar",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/45829aa2ec4d6b51aba0',
   '2026-12-30T08:47:00.000Z'],
  ['p_cat_20261230_l30_402133', 'scorpmusica',
   "Hungria canta “O Play Boy Rodou” ao vivo no palco",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/ab0388182821cfaea177',
   '2026-12-30T08:46:00.000Z'],
  ['p_cat_20261230_l30_121812', 'scorpbrasil',
   "Novela de IA: a mulher dourada de R$ 3 milhões e a disputa por dinheiro",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/ff00e1b0917fbd27d450',
   '2026-12-30T08:45:00.000Z'],
  ['p_cat_20261230_l30_906325', 'scorpmusica',
   "Henrique e Juliano cantam “Vem Pra Minha Vida” ao vivo",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/8cde9221f5149babf76a',
   '2026-12-30T08:44:00.000Z'],
  ['p_cat_20261230_l30_580296', 'scorpnoticias',
   "Enxurrada leva mulher durante fortes chuvas em São Paulo",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f9914f41c2539360e4b1',
   '2026-12-30T08:43:00.000Z'],
  ['p_cat_20261230_l30_458261', 'scorpbrasil',
   "Relação Brasil-EUA entra em fase inédita",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/5fb83c7df29a059462e0',
   '2026-12-30T08:42:00.000Z'],
  ['p_cat_20261230_l30_098567', 'scorpbrasil',
   "Militância e coragem: o que une o Brasil",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/3281c0440487fac46a84',
   '2026-12-30T08:41:00.000Z'],
  ['p_cat_20261230_l30_763636', 'scorpbrasil',
   "Centenas de motoqueiros fazem rolezinho de madrugada no Rio",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/d597000404454e6449c6',
   '2026-12-30T08:40:00.000Z'],
  ['p_cat_20261230_l30_228231', 'scorpnoticias',
   "Temporais em Mato Grosso do Sul: bombeiros fazem buscas",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/0086ab4c4b050a3d2b40',
   '2026-12-30T08:39:00.000Z'],
  ['p_cat_20261230_l30_901588', 'scorpmemes',
   "Coisa estranha aparece no céu do Amazonas",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f0f843232cdd4961e5e5',
   '2026-12-30T08:38:00.000Z'],
  ['p_cat_20261230_l30_331015', 'scorpbrasil',
   "Clima esquenta em entrevista na TV",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/cf0043333076ea329b53',
   '2026-12-30T08:37:00.000Z'],
  ['p_cat_20261230_l30_773512', 'scorpnoticias',
   "Calor e chuvas aumentam acidentes com animais peçonhentos",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f148a95f66e15b0feeb5',
   '2026-12-30T08:36:00.000Z'],
  ['p_cat_20261230_l30_920789', 'scorpnoticias',
   "Calor extremo atinge o Rio de Janeiro",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/cd086e378761843bac90',
   '2026-12-30T08:35:00.000Z'],
  ['p_cat_20261230_l30_092372', 'scorpbrasil',
   "Tiroteio no Leme assusta moradores e termina com suspeitos presos no Rio",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/cf1e5c64e68edc6a0b5b',
   '2026-12-30T08:34:00.000Z'],
  ['p_cat_20261230_l30_354389', 'scorpnoticias',
   "Confronto no Rio termina com presos, em vista aérea",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a085a6e39ae7125d0320',
   '2026-12-30T08:33:00.000Z'],
  ['p_cat_20261230_l30_422869', 'scorpnoticias',
   "Rajadas durante confronto noturno em morro no Rio",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/95c4d0c3f4f006299793',
   '2026-12-30T08:32:00.000Z'],
  ['p_cat_20261230_l30_973908', 'scorpbrasil',
   "Marina Sena se apresenta em festival à noite",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/96386b1d529617bc84d2',
   '2026-12-30T08:31:00.000Z'],
  ['p_cat_20261230_l30_166036', 'scorpmusica',
   "Edit de Marina Sena em apresentação no palco",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/3dcd3b30a63879d0a9f8',
   '2026-12-30T08:30:00.000Z'],
  ['p_cat_20261230_l30_141780', 'scorpbrasil',
   "Anitta, Luísa Sonza e Pabllo Vittar em “Modo Turbo” no palco",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/bc297dc65536e8ce979f',
   '2026-12-30T08:29:00.000Z'],
  ['p_cat_20261230_l30_874452', 'scorpbrasil',
   "Anitta e Pabllo Vittar cantam “Sua Cara” ao vivo",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/6a87b6d4b05c096a5d9b',
   '2026-12-30T08:28:00.000Z'],
  ['p_cat_20261230_l30_211796', 'scorpmusica',
   "Anitta e Pabllo Vittar cantam “Na Sua Cara” ao vivo",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/ccd82828a055f4cf11b6',
   '2026-12-30T08:27:00.000Z'],
  ['p_cat_20261230_l30_086086', 'scorpbrasil',
   "Multidão no show surpresa de Pabllo Vittar no Rock in Rio 2017",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f5043d3a45ca10a34cb1',
   '2026-12-30T08:26:00.000Z'],
  ['p_cat_20261230_l30_408914', 'scorpmusica',
   "Edit de trap “Vampiro” em preto e branco",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/940e0dfd828f936afe80',
   '2026-12-30T08:25:00.000Z'],
  ['p_cat_20261230_l30_094856', 'scorpnoticias',
   "Acidente com lanchas em Búzios e goleiro desaparecido",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/32feceedbdf873a595e4',
   '2026-12-30T08:24:00.000Z'],
  ['p_cat_20261230_l30_710230', 'scorpesportes',
   "Melhores momentos de Everton x Manchester City",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/e07fbaf3e5d182e9a99e',
   '2026-12-30T08:23:00.000Z'],
  ['p_cat_20261230_l30_702401', 'scorpcinema',
   "Trailer de Vingadores: Doutor Destino",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/77782631556c26327e92',
   '2026-12-30T08:22:00.000Z'],
  ['p_cat_20261230_l30_582165', 'scorpnoticias',
   "Tempestade geomagnética: o que é e o efeito perto dos polos",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/ee045b39c47e0cf158f8',
   '2026-12-30T08:21:00.000Z'],
];
// v55 (dono 30/12): mais 30 baixados DIRETO do TikTok,
// sem Telegram e sem marca do TikTok, sem credito, sem
// crianca nos quadros conferidos. Brasil com mais peso
// (13 em @scorpbrasil). Semeadura unica.
const CATEGORY_SEED_POSTS_10 = [
  ['p_cat_20261230_l30b_957894', 'scorpbrasil',
   "Soletrando: errou, levou choque",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/d3763e47277178833bfe',
   '2026-12-30T09:40:00.000Z'],
  ['p_cat_20261230_l30b_307334', 'scorpmusica',
   "DJ no comando da pista com luz verde",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/5df3a6816fa2793c64b0',
   '2026-12-30T09:39:00.000Z'],
  ['p_cat_20261230_l30b_255301', 'scorpmusica',
   "Edit de trap da 30: Matuê, Teto e Wiu",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/b212117187aececeaf58',
   '2026-12-30T09:38:00.000Z'],
  ['p_cat_20261230_l30b_065669', 'scorpmemes',
   "Eu pedindo calma, sem ter um pingo de calma",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/625fd434e700fe640d9a',
   '2026-12-30T09:37:00.000Z'],
  ['p_cat_20261230_l30b_464709', 'scorpmemes',
   "Meu gato quis testar minha fluência em gatês",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/8314e444b2333ac4cb7e',
   '2026-12-30T09:36:00.000Z'],
  ['p_cat_20261230_l30b_087302', 'scorpbrasil',
   "A banda que toca no seu paredão ao vivo",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/9dab05a579dccdd69682',
   '2026-12-30T09:35:00.000Z'],
  ['p_cat_20261230_l30b_047372', 'scorpbrasil',
   "Carro rebaixado e motos de grau lado a lado",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/90819583bbdd0d975268',
   '2026-12-30T09:34:00.000Z'],
  ['p_cat_20261230_l30b_919893', 'scorpmusica',
   "Estádio canta “Foguinho”, de Gaby Amarantos, em uníssono",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/84dc455f6e8b8a87c5c2',
   '2026-12-30T09:33:00.000Z'],
  ['p_cat_20261230_l30b_951495', 'scorpbrasil',
   "Kit dos sonhos: carro e moto de grau à noite",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/7d99910be48755793682',
   '2026-12-30T09:32:00.000Z'],
  ['p_cat_20261230_l30b_017812', 'scorpmusica',
   "Yasmin Sensação canta arrocha em alta ao vivo",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/0d574c246173e2abc276',
   '2026-12-30T09:31:00.000Z'],
  ['p_cat_20261230_l30b_944149', 'scorpbrasil',
   "BMW M5 e S1000RR verde neon saindo da garagem",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/19c66cf51ea8eb7346f9',
   '2026-12-30T09:30:00.000Z'],
  ['p_cat_20261230_l30b_283473', 'scorpbrasil',
   "Homenagem de IA: o encontro do cachorro Orelha com Jesus",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/04d1592d9b7810c56731',
   '2026-12-30T09:29:00.000Z'],
  ['p_cat_20261230_l30b_309589', 'scorpbrasil',
   "Comboio de motos de grau e carro na estrada",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/169d806c3ac05afc1d7d',
   '2026-12-30T09:28:00.000Z'],
  ['p_cat_20261230_l30b_166868', 'scorpmusica',
   "Forró e trap combina? Ele dança os dois",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/33cfb3231e305c5d7a18',
   '2026-12-30T09:27:00.000Z'],
  ['p_cat_20261230_l30b_782932', 'scorpesportes',
   "Gol do Corinthians e a festa da torcida",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/d60cccb2f066d9793276',
   '2026-12-30T09:26:00.000Z'],
  ['p_cat_20261230_l30b_790593', 'scorpmusica',
   "Talita Mel canta “Peão Todo Tatuado” ao vivo",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/792543b4eaef3d97dbba',
   '2026-12-30T09:25:00.000Z'],
  ['p_cat_20261230_l30b_056085', 'scorpesportes',
   "Golaço de Carrascal pelo Flamengo contra o Botafogo",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/932c4ec9086edb3cf6b7',
   '2026-12-30T09:24:00.000Z'],
  ['p_cat_20261230_l30b_224468', 'scorpmusica',
   "Mari Fernandez canta “Telefone sem fio” ao vivo",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/631f8bc1242217c81e84',
   '2026-12-30T09:23:00.000Z'],
  ['p_cat_20261230_l30b_993908', 'scorpesportes',
   "Gol de Calleri: São Paulo 1 x 0 Vitória",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/d0d5fe080fe3e4e60b81',
   '2026-12-30T09:22:00.000Z'],
  ['p_cat_20261230_l30b_123733', 'scorpbrasil',
   "Gol de Gabigol pelo Santos contra o Fluminense",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/b7156d8d83b7ead17a28',
   '2026-12-30T09:21:00.000Z'],
  ['p_cat_20261230_l30b_440180', 'scorpesportes',
   "Gol de Pedro pelo Flamengo contra o Grêmio",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a075060abff8ebece293',
   '2026-12-30T09:20:00.000Z'],
  ['p_cat_20261230_l30b_943841', 'scorpmusica',
   "Bateria ao vivo em “Just Give Me a Reason”",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/4f2afb06095239ab74e4',
   '2026-12-30T09:19:00.000Z'],
  ['p_cat_20261230_l30b_475528', 'scorpbrasil',
   "Carro baixo e moto de grau no pôr do sol",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/83bd3d4a33c7ffe16086',
   '2026-12-30T09:18:00.000Z'],
  ['p_cat_20261230_l30b_404756', 'scorpbrasil',
   "Novela: “Ela já sabe?” — o segredo da Bia",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/6fc34472f94af3401397',
   '2026-12-30T09:17:00.000Z'],
  ['p_cat_20261230_l30b_232661', 'scorpbrasil',
   "Novela de IA: “O preço da ambição”, capítulo 1",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/506577519e7a5731bc13',
   '2026-12-30T09:16:00.000Z'],
  ['p_cat_20261230_l30b_791509', 'scorpbrasil',
   "Novela de IA: a família humilhou o noivo por ser pobre",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/2646d612c1920e8fee7a',
   '2026-12-30T09:15:00.000Z'],
  ['p_cat_20261230_l30b_421844', 'scorpviagens',
   "Praia incrível do litoral brasileiro e a Lagoa Azul",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/178cc467c83eb1ee3838',
   '2026-12-30T09:14:00.000Z'],
  ['p_cat_20261230_l30b_149077', 'scorpbrasil',
   "Novela de IA: humilharam o novo dono",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/531ca3f7acdbb4a3318b',
   '2026-12-30T09:13:00.000Z'],
  ['p_cat_20261230_l30b_197896', 'scorpnoticias',
   "Fim do namoro de Clara Moneke e Breno Ferreira",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/e1a772714ada26d215b7',
   '2026-12-30T09:12:00.000Z'],
  ['p_cat_20261230_l30b_939412', 'scorpnoticias',
   "Grande operação de buscas pelo goleiro Diógenes, do Santos",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/ec30f6890eb48b19ad07',
   '2026-12-30T09:11:00.000Z'],
];
// v56 (dono 30/12): lote de 70 baixados DIRETO do TikTok,
// sem Telegram e sem marca do TikTok, sem credito, sem
// crianca nos quadros conferidos (3 quadros por video).
// Brasil com mais peso (23 em @scorpbrasil). Semeadura unica.
const CATEGORY_SEED_POSTS_11 = [
  ['p_cat_20261230_l70_482822', 'scorpbrasil',
   "BMW 320i rebaixada",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/068e6042c5d1ef920ad1',
   '2026-12-30T10:33:00.000Z'],
  ['p_cat_20261230_l70_826068', 'scorpnoticias',
   "Ônibus com trabalhadores capota em Marília",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/5997c90b872b291624dc',
   '2026-12-30T10:32:00.000Z'],
  ['p_cat_20261230_l70_946693', 'scorpmusica',
   "Pabllo Vittar em show em SP",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/082eadcdb434df1b6c18',
   '2026-12-30T10:31:00.000Z'],
  ['p_cat_20261230_l70_213068', 'scorpesportes',
   "Golaço de Rodrygo pela Seleção",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/411180bd20c11493e24c',
   '2026-12-30T10:30:00.000Z'],
  ['p_cat_20261230_l70_117125', 'scorpmemes',
   "Tia Fran corrige português",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/1d67311b1ba6b7fdac73',
   '2026-12-30T10:29:00.000Z'],
  ['p_cat_20261230_l70_863762', 'scorpculinaria',
   "Pudim Coco Bambu",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f8f0c3fc7f618e5d0905',
   '2026-12-30T10:28:00.000Z'],
  ['p_cat_20261230_l70_896660', 'scorpcinema',
   "O Homem Que Desafiou o Diabo",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/d330b1b470c88e90b3a1',
   '2026-12-30T10:27:00.000Z'],
  ['p_cat_20261230_l70_817237', 'scorpgames',
   "Meme de Free Fire: ele tentou",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/4d405be5e44cb78fe6f1',
   '2026-12-30T10:26:00.000Z'],
  ['p_cat_20261230_l70_355329', 'scorpbrasil',
   "Drone mostra criminosos armados no Complexo da Penha",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/50ff94880ae088690ef8',
   '2026-12-30T10:25:00.000Z'],
  ['p_cat_20261230_l70_376647', 'scorpnoticias',
   "Porteirinha: risco de rompimento de barragem",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/197e1499b6a3cea27711',
   '2026-12-30T10:24:00.000Z'],
  ['p_cat_20261230_l70_156855', 'scorpmusica',
   "DJ Blakes e MC Davi ao vivo",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/3770a094d2283ec798db',
   '2026-12-30T10:23:00.000Z'],
  ['p_cat_20261230_l70_590599', 'scorpesportes',
   "Gol do título do Corinthians, de Memphis Depay",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/2ace96e517dc62ea1713',
   '2026-12-30T10:22:00.000Z'],
  ['p_cat_20261230_l70_752274', 'scorpmemes',
   "Caramelo rebolando na garupa",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/072ce162151ec0e63f35',
   '2026-12-30T10:21:00.000Z'],
  ['p_cat_20261230_l70_824213', 'scorpculinaria',
   "Camarão na abóbora",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/36ee2c54323e41fafb8d',
   '2026-12-30T10:20:00.000Z'],
  ['p_cat_20261230_l70_630229', 'scorpbrasil',
   "Operação Contenção na Vila Kennedy, RJ",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/8307f6758c5dba02b3b4',
   '2026-12-30T10:19:00.000Z'],
  ['p_cat_20261230_l70_974343', 'scorpnoticias',
   "Lula barra entrada de assessor de Trump no Brasil",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/436a5fa0dcd268c03d90',
   '2026-12-30T10:18:00.000Z'],
  ['p_cat_20261230_l70_100920', 'scorpmusica',
   "Veigh e Kayblack: Sal e Pimenta",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/2e79b08658e14ac3ea04',
   '2026-12-30T10:17:00.000Z'],
  ['p_cat_20261230_l70_339221', 'scorpesportes',
   "Expulsão do Cruzeiro muda jogo contra Corinthians",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/8fbca1f4061ff41ae2d4',
   '2026-12-30T10:16:00.000Z'],
  ['p_cat_20261230_l70_871496', 'scorpmemes',
   "Forró dos pets",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/6ea7e164488f96cdb3ef',
   '2026-12-30T10:15:00.000Z'],
  ['p_cat_20261230_l70_783367', 'scorpbrasil',
   "Papagaio e filhotes",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/5cc7ada30e8c3c302c81',
   '2026-12-30T10:14:00.000Z'],
  ['p_cat_20261230_l70_805205', 'scorpnoticias',
   "Dino, caso Master e Trump",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/23f71171d77a5bc31f58',
   '2026-12-30T10:13:00.000Z'],
  ['p_cat_20261230_l70_173496', 'scorpmusica',
   "Wesley Safadão em Mossoró",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/0ee5ee06c22ff31a01f1',
   '2026-12-30T10:12:00.000Z'],
  ['p_cat_20261230_l70_068754', 'scorpesportes',
   "Gol da vitória do Botafogo, de Alex Barboza",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a72902483c6092649786',
   '2026-12-30T10:11:00.000Z'],
  ['p_cat_20261230_l70_724437', 'scorpmemes',
   "Cachorrinha Lurdinha com ciúmes",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/83f231f78fb45e334056',
   '2026-12-30T10:10:00.000Z'],
  ['p_cat_20261230_l70_050708', 'scorpbrasil',
   "Criminosos usam ônibus como barricadas em Madureira",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/2e0d4b9d2176bbdb29f0',
   '2026-12-30T10:09:00.000Z'],
  ['p_cat_20261230_l70_345554', 'scorpnoticias',
   "Nikolas Ferreira condenado por gordofobia",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/3125517db07775e8e62e',
   '2026-12-30T10:08:00.000Z'],
  ['p_cat_20261230_l70_717125', 'scorpmusica',
   "Wesley Safadão: Forró no Caminhão",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/de4f4ffba90af08c69b8',
   '2026-12-30T10:07:00.000Z'],
  ['p_cat_20261230_l70_121940', 'scorpbrasil',
   "Bloco da Pabllo Vittar no Carnaval SP",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/b800f059511dbd487999',
   '2026-12-30T10:06:00.000Z'],
  ['p_cat_20261230_l70_367253', 'scorpnoticias',
   "PF apreende dinheiro em sacos de lixo no caso INSS",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/0f9398cd61f7a94fc291',
   '2026-12-30T10:05:00.000Z'],
  ['p_cat_20261230_l70_482247', 'scorpmusica',
   "Pedro Sampaio no palco: JETSKI",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/3cb44c0d2f245a54b217',
   '2026-12-30T10:04:00.000Z'],
  ['p_cat_20261230_l70_560277', 'scorpbrasil',
   "PM afastado após tiro de borracha no Centro do Rio",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/35e7f3847ff34e5de514',
   '2026-12-30T10:03:00.000Z'],
  ['p_cat_20261230_l70_437441', 'scorpnoticias',
   "Trump elogia Lula em reunião com Flávio Bolsonaro",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/031e418319c2ad73022f',
   '2026-12-30T10:02:00.000Z'],
  ['p_cat_20261230_l70_103125', 'scorpmusica',
   "Marina Sena canta Numa Ilha ao vivo",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a51339254cf3c2b7a5fd',
   '2026-12-30T10:01:00.000Z'],
  ['p_cat_20261230_l70_936084', 'scorpbrasil',
   "Chevette rebaixado preto",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c1c95824a5b3b34e6a17',
   '2026-12-30T10:00:00.000Z'],
  ['p_cat_20261230_l70_682385', 'scorpnoticias',
   "Anvisa aprova remédio para enxaqueca",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/421291f39164f3908abb',
   '2026-12-30T09:59:00.000Z'],
  ['p_cat_20261230_l70_656149', 'scorpmusica',
   "Anitta, Marina Sena e Pabllo ao vivo",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a06656b4c06885173b16',
   '2026-12-30T09:58:00.000Z'],
  ['p_cat_20261230_l70_521281', 'scorpbrasil',
   "Casal e a capivara de pelúcia",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/3e3ed8b436371400a784',
   '2026-12-30T09:57:00.000Z'],
  ['p_cat_20261230_l70_231239', 'scorpnoticias',
   "Uiramutã: rota provisória após ponte arrastada",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/3f5c9e4e2efe26a943e9',
   '2026-12-30T09:56:00.000Z'],
  ['p_cat_20261230_l70_203285', 'scorpmusica',
   "Matuê: Luxúria, trap",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/20026e5ad5ed14cea6fd',
   '2026-12-30T09:55:00.000Z'],
  ['p_cat_20261230_l70_656405', 'scorpbrasil',
   "Jetta GLI esportivo",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/e22a1918fade16bad947',
   '2026-12-30T09:54:00.000Z'],
  ['p_cat_20261230_l70_791112', 'scorpnoticias',
   "Lula reage a tarifaço dos EUA",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/65302209aaf86bdef045',
   '2026-12-30T09:53:00.000Z'],
  ['p_cat_20261230_l70_318549', 'scorpmusica',
   "Nattan no show de Wesley Safadão",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c66ad0d3faad473745d6',
   '2026-12-30T09:52:00.000Z'],
  ['p_cat_20261230_l70_901511', 'scorpbrasil',
   "Confronto na Gardênia Azul com granada por drone",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f2acc6bdd3d54bf0e4d9',
   '2026-12-30T09:51:00.000Z'],
  ['p_cat_20261230_l70_808264', 'scorpnoticias',
   "Lula responde a Trump após cúpula do G7",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/b36abc78a2caf3fbd9ee',
   '2026-12-30T09:50:00.000Z'],
  ['p_cat_20261230_l70_856725', 'scorpmusica',
   "Ana Castela canta Franguinho na Panela",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/3338262c65c942a513f2',
   '2026-12-30T09:49:00.000Z'],
  ['p_cat_20261230_l70_909953', 'scorpbrasil',
   "Operação isola turistas no Morro Dois Irmãos",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/59b62cb0e5fbd9a1d262',
   '2026-12-30T09:48:00.000Z'],
  ['p_cat_20261230_l70_486612', 'scorpnoticias',
   "Haddad diz ter sido abordado por PMs em SP",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/cc6bde30cae7f6c4bc3f',
   '2026-12-30T09:47:00.000Z'],
  ['p_cat_20261230_l70_523986', 'scorpmusica',
   "Matuê: transição Luxúria x Honey Babe",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/1aede8c91621a5619c5e',
   '2026-12-30T09:46:00.000Z'],
  ['p_cat_20261230_l70_431889', 'scorpbrasil',
   "Policial civil preso por matar passageira no RJ",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c207d9c7489c2dee4b34',
   '2026-12-30T09:45:00.000Z'],
  ['p_cat_20261230_l70_278036', 'scorpnoticias',
   "Lula promete Lei de Reciprocidade contra EUA",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/b7611ab9b4ab4a8b964b',
   '2026-12-30T09:44:00.000Z'],
  ['p_cat_20261230_l70_500372', 'scorpmusica',
   "Pabllo Vittar canta Minaj ao vivo",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/2afb7c6025241e954ac2',
   '2026-12-30T09:43:00.000Z'],
  ['p_cat_20261230_l70_246541', 'scorpbrasil',
   "Carro contra moto na arrancada",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/cfb08cf82ca1a6604b99',
   '2026-12-30T09:42:00.000Z'],
  ['p_cat_20261230_l70_793493', 'scorpnoticias',
   "Caiado chama Lula de grande agiota do Brasil",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/d5feac651f72bde34db6',
   '2026-12-30T09:41:00.000Z'],
  ['p_cat_20261230_l70_375879', 'scorpmusica',
   "Matuê canta 777-666 ao vivo",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/b3da5f19f34d0eb2bc60',
   '2026-12-30T09:40:00.000Z'],
  ['p_cat_20261230_l70_229703', 'scorpbrasil',
   "Bambam fala de Virginia",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/466b71cef445a40f217f',
   '2026-12-30T09:39:00.000Z'],
  ['p_cat_20261230_l70_726868', 'scorpnoticias',
   "Virginia ironiza fofocas",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/cd64f309971bd0e47027',
   '2026-12-30T09:38:00.000Z'],
  ['p_cat_20261230_l70_639508', 'scorpmusica',
   "Anitta canta Choka Choka ao vivo",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/0eb6fc813df18c14e90f',
   '2026-12-30T09:37:00.000Z'],
  ['p_cat_20261230_l70_823061', 'scorpbrasil',
   "PM morre baleado em Rocha Miranda, RJ",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/228a7fd1c825dadac13f',
   '2026-12-30T09:36:00.000Z'],
  ['p_cat_20261230_l70_094930', 'scorpnoticias',
   "Morte da esposa de Julián Quiñones",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/fd578529b82656b4a246',
   '2026-12-30T09:35:00.000Z'],
  ['p_cat_20261230_l70_552456', 'scorpmusica',
   "Ana Castela em Maringá",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/d171c92e2b2d47551f6e',
   '2026-12-30T09:34:00.000Z'],
  ['p_cat_20261230_l70_463777', 'scorpbrasil',
   "BMW M4 e S1000RR lado a lado",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/203e40a265d7baa5246b',
   '2026-12-30T09:33:00.000Z'],
  ['p_cat_20261230_l70_392798', 'scorpnoticias',
   "Avião cai perto de aeroporto na Nigéria",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/0527325bd59362d461bd',
   '2026-12-30T09:32:00.000Z'],
  ['p_cat_20261230_l70_584530', 'scorpmusica',
   "Marina Sena na Virada Cultural SP",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/e2c23884270acb849402',
   '2026-12-30T09:31:00.000Z'],
  ['p_cat_20261230_l70_104519', 'scorpbrasil',
   "Novela: episódio novo",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/5c08ff4ee1a09c9b05f6',
   '2026-12-30T09:30:00.000Z'],
  ['p_cat_20261230_l70_102292', 'scorpnoticias',
   "Tempestade geomagnética pode afetar seu GPS",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a18511f6949b107df3f1',
   '2026-12-30T09:29:00.000Z'],
  ['p_cat_20261230_l70_149057', 'scorpbrasil',
   "Novela de IA: Cabelo de Boneca",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/2d0d628416676bc74f7d',
   '2026-12-30T09:28:00.000Z'],
  ['p_cat_20261230_l70_240018', 'scorpbrasil',
   "Novela de IA das frutas",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/500be71fff1be9881743',
   '2026-12-30T09:27:00.000Z'],
  ['p_cat_20261230_l70_373640', 'scorpbrasil',
   "Novela de IA: capítulo novo",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f6160dcf505f88cbbf5e',
   '2026-12-30T09:26:00.000Z'],
  ['p_cat_20261230_l70_257959', 'scorpbrasil',
   "História em alta",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/eb85ec2f6558d2687854',
   '2026-12-30T09:25:00.000Z'],
  ['p_cat_20261230_l70_199521', 'scorpbrasil',
   "Faça você mesmo viral",
   'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/374d3610631c001ccacb',
   '2026-12-30T09:24:00.000Z'],
];
// Tupla do seed: [id, handle, content, url, createdAt] e, desde
// a v58, 6o elemento OPCIONAL shortsOnly (true = so nos Curtos,
// fora do feed; omitido/false = feed + Curtos, como antes).
// v58 lote 100 (dono 30/12): 99 shortsOnly (so Curtos) + 1 @scorpbrasil no feed, sem credito/sem crianca, baixados direto TikTok.
const CATEGORY_SEED_POSTS_12 = [
  ['p_cat_20261230_c100_001', 'scorpbrasil', "Na roça, dessa vez ele foi esperto", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/0a346d4f72fdd9b0886c', '2026-12-31T00:30:00.000Z', true],
  ['p_cat_20261230_c100_002', 'scorpbrasil', "Humor na roça: a poiquera", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/490e202c0639adce26c6', '2026-12-31T00:29:00.000Z', true],
  ['p_cat_20261230_c100_003', 'scorpbrasil', "Pensaram que o funcionário novo tinha ido embora", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/8f32d3cb63a86f2dea7c', '2026-12-31T00:28:00.000Z', true],
  ['p_cat_20261230_c100_004', 'scorpbrasil', "O funcionário novo chegou na roça", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/5d76c6673d70fec66705', '2026-12-31T00:27:00.000Z', true],
  ['p_cat_20261230_c100_005', 'scorpbrasil', "É bom que o mosquito pega outro também", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/eb55e5f4c9667e297064', '2026-12-31T00:26:00.000Z', true],
  ['p_cat_20261230_c100_006', 'scorpbrasil', "Ele decidiu ir atrás dele na roça", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/73bbd690b0cbf0d7f938', '2026-12-31T00:25:00.000Z', true],
  ['p_cat_20261230_c100_007', 'scorpbrasil', "Ai ai ai é o amor na roça", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/e54484becddc42b0d53b', '2026-12-31T00:24:00.000Z', true],
  ['p_cat_20261230_c100_008', 'scorpbrasil', "O neto não foi embora da fazenda", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/22bf284d6f8171706312', '2026-12-31T00:23:00.000Z', true],
  ['p_cat_20261230_c100_009', 'scorpbrasil', "Animação de grau e fuga na estrada", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/d6138ea6ca1fd04283a0', '2026-12-31T00:22:00.000Z', true],
  ['p_cat_20261230_c100_010', 'scorpbrasil', "Animação de moto de grau no trânsito", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/1c64096d051d0a61614f', '2026-12-31T00:21:00.000Z', true],
  ['p_cat_20261230_c100_011', 'scorpbrasil', "Gol G4 vermelho rebaixado", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/8c306434496b36b10605', '2026-12-31T00:20:00.000Z', true],
  ['p_cat_20261230_c100_012', 'scorpbrasil', "Engenheiros projetando a XRE 300", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a4780979591da030961d', '2026-12-31T00:19:00.000Z', true],
  ['p_cat_20261230_c100_013', 'scorpbrasil', "Novela de IA: que trem estranho é esse?", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/ef4f080ecc4446743fa5', '2026-12-31T00:18:00.000Z', true],
  ['p_cat_20261230_c100_014', 'scorpbrasil', "Novela de IA: Boquenilce e o porco Pulu", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/0b25906da5a529aebe61', '2026-12-31T00:17:00.000Z', true],
  ['p_cat_20261230_c100_015', 'scorpbrasil', "Novela de IA: o áudio errado", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/79d6cc303305e6e12949', '2026-12-31T00:16:00.000Z', true],
  ['p_cat_20261230_c100_016', 'scorpbrasil', "Novela de IA: Boquenilce tá com prisão de ventre", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c481bf93d09b7a52161c', '2026-12-31T00:15:00.000Z', true],
  ['p_cat_20261230_c100_017', 'scorpbrasil', "Novela de IA: a limpeza espiritual", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/87699193e54a25511995', '2026-12-31T00:14:00.000Z', true],
  ['p_cat_20261230_c100_018', 'scorpbrasil', "Novela de IA: deu ruim pro motoboy do Cabelo de Boneca", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/40f0fcab4e2a58f0f37f', '2026-12-31T00:13:00.000Z', true],
  ['p_cat_20261230_c100_019', 'scorpbrasil', "Novela de IA: acabou a picanha do Cabelo de Boneca", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/4892bd066a7d145598d8', '2026-12-31T00:12:00.000Z', true],
  ['p_cat_20261230_c100_020', 'scorpbrasil', "Novela de IA: Cabelo de Boneca", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/9e96eda616fd151b9ba1', '2026-12-31T00:11:00.000Z', true],
  ['p_cat_20261230_c100_021', 'scorpbrasil', "Novela de IA: Boquenilce foi comer pastel escondida", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/45c3dbb7946e7634e741', '2026-12-31T00:10:00.000Z', true],
  ['p_cat_20261230_c100_022', 'scorpbrasil', "Caramelo esperando a lanchonete abrir", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/1e8b25f45962df2fb6d3', '2026-12-31T00:09:00.000Z'],
  ['p_cat_20261230_c100_023', 'scorpmemes', "Engenheiros projetando o Onix", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/413ba4162065dd8c0a72', '2026-12-31T00:08:00.000Z', true],
  ['p_cat_20261230_c100_024', 'scorpmemes', "Novela de IA: Boquenilce acordou morrendo no dia de trabalhar", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/487fa24633cb6281e78f', '2026-12-31T00:07:00.000Z', true],
  ['p_cat_20261230_c100_025', 'scorpmemes', "Caramelo dançando: isso é normal?", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/def831708a4590dd7ba9', '2026-12-31T00:06:00.000Z', true],
  ['p_cat_20261230_c100_026', 'scorpmemes', "Caramelo sem tempo pra explicar", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/919a4800ffc043d4b12b', '2026-12-31T00:05:00.000Z', true],
  ['p_cat_20261230_c100_027', 'scorpmemes', "Papagaio manda os policiais irem pro WhatsApp", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/ead386e997b779f28ca2', '2026-12-31T00:04:00.000Z', true],
  ['p_cat_20261230_c100_028', 'scorpmemes', "Papagaio desmente as promessas do candidato", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/51a709a13b1db85c8508', '2026-12-31T00:03:00.000Z', true],
  ['p_cat_20261230_c100_029', 'scorpmemes', "Que dança maluca é essa, caramelo?", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/af96aed5c3cca7aac0c7', '2026-12-31T00:02:00.000Z', true],
  ['p_cat_20261230_c100_030', 'scorpmemes', "Caramelo pulou?", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a018ea7ba459919bb9fb', '2026-12-31T00:01:00.000Z', true],
  ['p_cat_20261230_c100_031', 'scorpmemes', "Peguei o gato", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/110065c898e989c144eb', '2026-12-31T00:00:00.000Z', true],
  ['p_cat_20261230_c100_032', 'scorpmemes', "Gatinho liga para o açougueiro", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/ec28938a35bf6337a68f', '2026-12-30T23:59:00.000Z', true],
  ['p_cat_20261230_c100_033', 'scorpmemes', "Caramelo não deixa o catador trabalhar", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c7f822b4801f559854fa', '2026-12-30T23:58:00.000Z', true],
  ['p_cat_20261230_c100_034', 'scorpmemes', "Invasão de privacidade da minha mulher", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/eab90ebd089f631c8ad0', '2026-12-30T23:57:00.000Z', true],
  ['p_cat_20261230_c100_035', 'scorpmemes', "O patrão vendeu a chácara e o carroceiro se deu bem", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/493092e1153aa3e1d463', '2026-12-30T23:56:00.000Z', true],
  ['p_cat_20261230_c100_036', 'scorpmemes', "Sono no culto", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/6311c47f347793fbe7cf', '2026-12-30T23:55:00.000Z', true],
  ['p_cat_20261230_c100_037', 'scorpmemes', "Funcionário puxa-saco do patrão", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/264e504ad2a0aea6fa84', '2026-12-30T23:54:00.000Z', true],
  ['p_cat_20261230_c100_038', 'scorpmemes', "Supervisor chato", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/0001b829e57045cacee8', '2026-12-30T23:53:00.000Z', true],
  ['p_cat_20261230_c100_039', 'scorpnoticias', "Lancha pega fogo no litoral de São Paulo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/4c729c90e8772ce58244', '2026-12-30T23:52:00.000Z', true],
  ['p_cat_20261230_c100_040', 'scorpnoticias', "Promoção de contrafilé gera tumulto em Santo André", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/9f3bf4bd9947812a22c3', '2026-12-30T23:51:00.000Z', true],
  ['p_cat_20261230_c100_041', 'scorpnoticias', "Moraes nega dosimetria e mantém pena de Bolsonaro", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/6ea8e016969d0f7ebcb1', '2026-12-30T23:50:00.000Z', true],
  ['p_cat_20261230_c100_042', 'scorpnoticias', "Falso entregador assalta motorista em São Paulo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/002023027f7ccd871c5e', '2026-12-30T23:49:00.000Z', true],
  ['p_cat_20261230_c100_043', 'scorpnoticias', "Termômetro de rua marca 39 graus em São Paulo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/88ca7f3f7ac171d6abb7', '2026-12-30T23:48:00.000Z', true],
  ['p_cat_20261230_c100_044', 'scorpnoticias', "Motorista sai com espada na mão após bater o carro", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/4822a1df47847b62dde9', '2026-12-30T23:47:00.000Z', true],
  ['p_cat_20261230_c100_045', 'scorpnoticias', "Abordagem da PM em São Paulo viraliza e gera debate", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/2c2cdcabf88a6930824e', '2026-12-30T23:46:00.000Z', true],
  ['p_cat_20261230_c100_046', 'scorpnoticias', "Abordado com violão, ele cantou com o policial", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/69233d6e91f3bc3b3032', '2026-12-30T23:45:00.000Z', true],
  ['p_cat_20261230_c100_047', 'scorpnoticias', "Theo Becker entra na polêmica com Janones e Marina Ruy", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/91dc5f43c7aed64ad414', '2026-12-30T23:44:00.000Z', true],
  ['p_cat_20261230_c100_048', 'scorpnoticias', "Virginia é surpreendida com buquê gigante", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/711384ad88490333d977', '2026-12-30T23:43:00.000Z', true],
  ['p_cat_20261230_c100_049', 'scorpnoticias', "Comentário de Erika Hilton vira polêmica com Ana Castela", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/2fab782e35c859ebf2f3', '2026-12-30T23:42:00.000Z', true],
  ['p_cat_20261230_c100_050', 'scorpnoticias', "Zeca Camargo vira DJ em bar de Fortaleza", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c58a85069e4c2f92acfc', '2026-12-30T23:41:00.000Z', true],
  ['p_cat_20261230_c100_051', 'scorpnoticias', "Lula teria ignorado Trump em cúpula", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/fc1f2491abdcb839c14b', '2026-12-30T23:40:00.000Z', true],
  ['p_cat_20261230_c100_052', 'scorpnoticias', "Confusão envolvendo Vini Jr. repercute", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/d41ef0a42865bc9f5b8a', '2026-12-30T23:39:00.000Z', true],
  ['p_cat_20261230_c100_053', 'scorpesportes', "Dupla de skatistas nas montanhas", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/dd53dd527668d61996e6', '2026-12-30T23:38:00.000Z', true],
  ['p_cat_20261230_c100_054', 'scorpgames', "Animação de grau de moto e caminhões", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/091965bbb98a217a27dc', '2026-12-30T23:37:00.000Z', true],
  ['p_cat_20261230_c100_055', 'scorpgames', "Animação de fuga de moto na rua", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c788bb2042d64b67b8eb', '2026-12-30T23:36:00.000Z', true],
  ['p_cat_20261230_c100_056', 'scorpmusica', "Marina Sena no palco do Rock in Rio", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/752b56e7acf55f71b578', '2026-12-30T23:35:00.000Z', true],
  ['p_cat_20261230_c100_057', 'scorpmusica', "Marina Sena em cena de Mon Amour", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/817fb74ce750c8a0a113', '2026-12-30T23:34:00.000Z', true],
  ['p_cat_20261230_c100_058', 'scorpmusica', "Ana Castela cantando de chapéu no palco", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/0f565c0a25e058543335', '2026-12-30T23:33:00.000Z', true],
  ['p_cat_20261230_c100_059', 'scorpmusica', "Matuê no palco com luz vermelha e fumaça", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/fc00fdcd50624dc6ad04', '2026-12-30T23:32:00.000Z', true],
  ['p_cat_20261230_c100_060', 'scorpmusica', "Teto cantando no palco com luz verde", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/ab84332609998a23e8e1', '2026-12-30T23:31:00.000Z', true],
  ['p_cat_20261230_c100_061', 'scorpmusica', "Wiu e Teto no palco do festival", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c88ea4fba486f533704f', '2026-12-30T23:30:00.000Z', true],
  ['p_cat_20261230_c100_062', 'scorpmusica', "Pabllo Vittar dançando de peruca loira", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/de0e3929f9ba85c9cb1e', '2026-12-30T23:29:00.000Z', true],
  ['p_cat_20261230_c100_063', 'scorpmusica', "Anitta dançando Sal Grosso em Salvador", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/ab8fe79bb38a03e97032', '2026-12-30T23:28:00.000Z', true],
  ['p_cat_20261230_c100_064', 'scorpmusica', "Multidão dançando no show de Pedro Sampaio", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/e25cff82ae3911d0f094', '2026-12-30T23:27:00.000Z', true],
  ['p_cat_20261230_c100_065', 'scorpmusica', "Mari Fernandez cantando ao vivo no palco", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/324da72b7718f447476c', '2026-12-30T23:26:00.000Z', true],
  ['p_cat_20261230_c100_066', 'scorpmusica', "João Gomes cantando na resenha com amigos", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/78713770d1c89399b62f', '2026-12-30T23:25:00.000Z', true],
  ['p_cat_20261230_c100_067', 'scorpesportes', "Neymar comemora gol pelo Santos", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/277093bdeebb8bec4690', '2026-12-30T23:24:00.000Z', true],
  ['p_cat_20261230_c100_068', 'scorpesportes', "Neymar comemora golaço no treino do Santos", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/2cf4a02232e2cb24282e', '2026-12-30T23:23:00.000Z', true],
  ['p_cat_20261230_c100_069', 'scorpesportes', "Golaço de Barreal pelo Santos", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/89fa6e7a511cf4f94eb8', '2026-12-30T23:22:00.000Z', true],
  ['p_cat_20261230_c100_070', 'scorpesportes', "Yuri Alberto amplia para o Corinthians", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/0351834b963e6aa79d18', '2026-12-30T23:21:00.000Z', true],
  ['p_cat_20261230_c100_071', 'scorpesportes', "Corinthians vence o Grêmio com gols na Arena", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/0a7a3dc9d165c4530bac', '2026-12-30T23:20:00.000Z', true],
  ['p_cat_20261230_c100_072', 'scorpesportes', "Arrascaeta reage a recados de fãs do Flamengo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/60afd8c4cc6eadf23988', '2026-12-30T23:19:00.000Z', true],
  ['p_cat_20261230_c100_073', 'scorpesportes', "Santos vence o Vitória com atuação de Neymar", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/2eb533083a3711c24879', '2026-12-30T23:18:00.000Z', true],
  ['p_cat_20261230_c100_074', 'scorpcinema', "Thiago Ventura solto no Texas", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/77ecac9b46524652f568', '2026-12-30T23:17:00.000Z', true],
  ['p_cat_20261230_c100_075', 'scorpcinema', "Samuel L. Jackson tenta adivinhar gírias brasileiras", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/54f69175a08286c49077', '2026-12-30T23:16:00.000Z', true],
  ['p_cat_20261230_c100_076', 'scorpcinema', "Dona Hermínia e o presente de amigo oculto", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/16d3ab0875db97d54a93', '2026-12-30T23:15:00.000Z', true],
  ['p_cat_20261230_c100_077', 'scorpcinema', "Cena de Sr. e Sra. Smith no restaurante", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/9ac48a468a57f6c90d29', '2026-12-30T23:14:00.000Z', true],
  ['p_cat_20261230_c100_078', 'scorpcinema', "Rio de Janeiro visto do alto no filme Rio", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/35d48500d51d2e78cb42', '2026-12-30T23:13:00.000Z', true],
  ['p_cat_20261230_c100_079', 'scorpgames', "Free Fire: nova Evo Bisão chega ao jogo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/068a3d1fa7149f51d182', '2026-12-30T23:12:00.000Z', true],
  ['p_cat_20261230_c100_080', 'scorpgames', "Dica do gelo Fortaleza no Free Fire", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/5f6d1d309716ab885f9d', '2026-12-30T23:11:00.000Z', true],
  ['p_cat_20261230_c100_081', 'scorpgames', "Meme de Free Fire: perdi para iniciante", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/01570682fb6ef9b9d0e9', '2026-12-30T23:10:00.000Z', true],
  ['p_cat_20261230_c100_082', 'scorpgames', "Gameplay de Free Fire no celular", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/ba727e4cb5bf8fd898a2', '2026-12-30T23:09:00.000Z', true],
  ['p_cat_20261230_c100_083', 'scorpculinaria', "Prato de polvo no MasterChef", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/45e9c0bf8e2d871fa42e', '2026-12-30T23:08:00.000Z', true],
  ['p_cat_20261230_c100_084', 'scorpculinaria', "Macarrão com frutos do mar", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/37db3f9966786c23a853', '2026-12-30T23:07:00.000Z', true],
  ['p_cat_20261230_c100_085', 'scorpculinaria', "Bobó de camarão cremoso", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a57502b187dd085444df', '2026-12-30T23:06:00.000Z', true],
  ['p_cat_20261230_c100_086', 'scorpculinaria', "Bolo de fubá fofinho saindo do forno", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/dc57a37da89abffa68a4', '2026-12-30T23:05:00.000Z', true],
  ['p_cat_20261230_c100_087', 'scorpviagens', "Shakira é esperada na Praia de Copacabana", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/3f6a06b35a2f0a11340d', '2026-12-30T23:04:00.000Z', true],
  ['p_cat_20261230_c100_088', 'scorpviagens', "Pantanal visto do alto: rio, barco e natureza", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/2e63b4f8af7ae20b1f57', '2026-12-30T23:03:00.000Z', true],
  ['p_cat_20261230_c100_089', 'scorpviagens', "Alter do Chão: rio, barco e pôr do sol", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f090b1b7df169ac6e518', '2026-12-30T23:02:00.000Z', true],
  ['p_cat_20261230_c100_090', 'scorpviagens', "Maceió: praia de mar verde e coco de roda", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/3ace169f4185e70c1b34', '2026-12-30T23:01:00.000Z', true],
  ['p_cat_20261230_c100_091', 'scorpnoticias', "Calor extremo: painel marca 42°C no Rio", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/aa2e5c140c5986792de9', '2026-12-30T23:00:00.000Z', true],
  ['p_cat_20261230_c100_092', 'scorpnoticias', "Revoada de pássaros ocupa o céu no interior de SP", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/e790efd111e5e07b68ff', '2026-12-30T22:59:00.000Z', true],
  ['p_cat_20261230_c100_093', 'scorpnoticias', "Bolo decorado no calor de Mato Grosso", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/04d33b633b6b469fb050', '2026-12-30T22:58:00.000Z', true],
  ['p_cat_20261230_c100_094', 'scorpnoticias', "Fenômeno raro colore nuvem no Agreste de Pernambuco", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/b6b5c6d4f9e59156d7ef', '2026-12-30T22:57:00.000Z', true],
  ['p_cat_20261230_c100_095', 'scorpnoticias', "Cachorrinha protege o brinquedo novo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c09019aae6cfe3882be5', '2026-12-30T22:56:00.000Z', true],
  ['p_cat_20261230_c100_096', 'scorpbrasil', "BMW M de corrida sai da garagem", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/dac8c86c9f7a8db78175', '2026-12-30T22:55:00.000Z', true],
  ['p_cat_20261230_c100_097', 'scorpbrasil', "BMW preto de frente com grade gigante", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/ab6dcce3b554fae9b193', '2026-12-30T22:54:00.000Z', true],
  ['p_cat_20261230_c100_098', 'scorpbrasil', "BMW M2 verde-água de perto", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/51a969f7cdb44187befa', '2026-12-30T22:53:00.000Z', true],
  ['p_cat_20261230_c100_099', 'scorpmemes', "Cachorrinhos pequenos em casa", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/0366eb06c94e2bb1e53d', '2026-12-30T22:52:00.000Z', true],
  ['p_cat_20261230_c100_100', 'scorpmemes', "Tentando conversar com o dentista", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/01db61a9bb8b434052c3', '2026-12-30T22:51:00.000Z', true],
];
// v59 lote 200 (dono 30/12): 200 shortsOnly (so Curtos), sem credito/sem crianca, baixados direto TikTok.
const CATEGORY_SEED_POSTS_13 = [
  ['p_cat_20261230_c200_001', 'scorpbrasil', "Carreta-cegonha interdita retorno da Via Dutra", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/9fa2b0304c5c8ba6cd94', '2026-12-31T02:29:00.000Z', true],
  ['p_cat_20261230_c200_002', 'scorpmemes', "Forró dos improváveis: cachorro e gato", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f8114e8a8482b27116b5', '2026-12-31T02:28:00.000Z', true],
  ['p_cat_20261230_c200_003', 'scorpmusica', "Marina Sena e Gloria Groove — Apenas um Neném", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/b543b1a9338f91cac94e', '2026-12-31T02:27:00.000Z', true],
  ['p_cat_20261230_c200_004', 'scorpnoticias', "Lula lamenta política: cargos viraram negócio", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f9db8a1563dc8e12dd2d', '2026-12-31T02:26:00.000Z', true],
  ['p_cat_20261230_c200_005', 'scorpesportes', "Neymar abre o placar Santos x Vasco", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/d4faf779782d85d7215c', '2026-12-31T02:25:00.000Z', true],
  ['p_cat_20261230_c200_006', 'scorpcinema', "Irmãs dançando Michael no cinema", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/27f3bacee28c555b5d76', '2026-12-31T02:24:00.000Z', true],
  ['p_cat_20261230_c200_007', 'scorpgames', "Ele até tentou no Free Fire", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/3ba317401e10b2a0c534', '2026-12-31T02:23:00.000Z', true],
  ['p_cat_20261230_c200_008', 'scorpculinaria', "Pão de batata macio", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/1f7ca2ac28c272f7b2fb', '2026-12-31T02:22:00.000Z', true],
  ['p_cat_20261230_c200_009', 'scorpviagens', "Franca até Ubatuba de carro", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/1afb860dea4cbcd7ba5f', '2026-12-31T02:21:00.000Z', true],
  ['p_cat_20261230_c200_010', 'scorpbrasil', "Chuva extrema em Ubá causa inundações severas", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/e133668c04677a945c1f', '2026-12-31T02:20:00.000Z', true],
  ['p_cat_20261230_c200_011', 'scorpbrasil', "Toda estressadinha precisa de um calmo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c1d743666a2d248d9c4e', '2026-12-31T02:19:00.000Z', true],
  ['p_cat_20261230_c200_012', 'scorpmemes', "Cachorro acha que é humano", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/59abd5698ca3939fc078', '2026-12-31T02:18:00.000Z', true],
  ['p_cat_20261230_c200_013', 'scorpmusica', "Marina Sena — Numa Ilha ao vivo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/4146e1b5bf7595836e63', '2026-12-31T02:17:00.000Z', true],
  ['p_cat_20261230_c200_014', 'scorpnoticias', "Congresso derruba veto de Lula à Dosimetria", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/1ca1c5411f9c0cf30fb2', '2026-12-31T02:16:00.000Z', true],
  ['p_cat_20261230_c200_015', 'scorpesportes', "Neymar dedica gol a Vini Jr.", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/0f1cb73d3712c62a92cf', '2026-12-31T02:15:00.000Z', true],
  ['p_cat_20261230_c200_016', 'scorpcinema', "A Guerra do Amanhã e o Brasil", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/15d95da0834d60a332a1', '2026-12-31T02:14:00.000Z', true],
  ['p_cat_20261230_c200_017', 'scorpgames', "Jogada absurda do Marechal FF", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/3e941166112fbbbfd218', '2026-12-31T02:13:00.000Z', true],
  ['p_cat_20261230_c200_018', 'scorpculinaria', "Camarão na abóbora cabotiá", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/dfe76530da1e8713413d', '2026-12-31T02:12:00.000Z', true],
  ['p_cat_20261230_c200_019', 'scorpviagens', "Praia eleita entre as melhores do Brasil", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/7f71786a8e6f5aa48ab3', '2026-12-31T02:11:00.000Z', true],
  ['p_cat_20261230_c200_020', 'scorpbrasil', "Toda mulher estressada se apaixona por um homem calmo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a0655ddb745274cff6d6', '2026-12-31T02:10:00.000Z', true],
  ['p_cat_20261230_c200_021', 'scorpbrasil', "Atrizes famosas e problemas de saúde", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a0e09a86faba7579fac2', '2026-12-31T02:09:00.000Z', true],
  ['p_cat_20261230_c200_022', 'scorpmemes', "Gato siamês reclama do banho", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/191c704d5db8a30c13c6', '2026-12-31T02:08:00.000Z', true],
  ['p_cat_20261230_c200_023', 'scorpmusica', "Marina Sena — Lua Cheia em festival", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/ef7472ed79b8d04db5b4', '2026-12-31T02:07:00.000Z', true],
  ['p_cat_20261230_c200_024', 'scorpnoticias', "Senador pede afastamento de ministros do STF na CPMI", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/400d037a16948b55fa52', '2026-12-31T02:06:00.000Z', true],
  ['p_cat_20261230_c200_025', 'scorpesportes', "Golaço coletivo de Neymar na Vila", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/71d0845380fddcde41f4', '2026-12-31T02:05:00.000Z', true],
  ['p_cat_20261230_c200_026', 'scorpcinema', "Como Mágica: Ollie embaixo d'água", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/982d5f408e04c87c01fd', '2026-12-31T02:04:00.000Z', true],
  ['p_cat_20261230_c200_027', 'scorpgames', "Quem nunca no Free Fire?", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/b3859a6a3e0731047935', '2026-12-31T02:03:00.000Z', true],
  ['p_cat_20261230_c200_028', 'scorpculinaria', "Espetinho de carne com tortilla", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/31d16dcab23c3ce8ba9c', '2026-12-31T02:02:00.000Z', true],
  ['p_cat_20261230_c200_029', 'scorpviagens', "Dia mais bonito em Maceió", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/eb17a1140c05645a41da', '2026-12-31T02:01:00.000Z', true],
  ['p_cat_20261230_c200_030', 'scorpbrasil', "Mara Maravilha detona Daniela Mercury", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f552d160a84eab6cf7cf', '2026-12-31T02:00:00.000Z', true],
  ['p_cat_20261230_c200_031', 'scorpbrasil', "Editorial sobre legado de Lula no sertão", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/e201b166fee1b72e8aa7', '2026-12-31T01:59:00.000Z', true],
  ['p_cat_20261230_c200_032', 'scorpmemes', "Cleitinho Fubá mudou de vida", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/9d1d5df0cbfb9ef067df', '2026-12-31T01:58:00.000Z', true],
  ['p_cat_20261230_c200_033', 'scorpmusica', "Marina Sena no palco, momento viral", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f25b4024d22a080f4107', '2026-12-31T01:57:00.000Z', true],
  ['p_cat_20261230_c200_034', 'scorpnoticias', "Flávio Bolsonaro lidera pesquisa no Rio", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/8788e856097820729993', '2026-12-31T01:56:00.000Z', true],
  ['p_cat_20261230_c200_035', 'scorpesportes', "Gol de Neymar pela visão da torcida", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/aae8397a3c22759953d3', '2026-12-31T01:55:00.000Z', true],
  ['p_cat_20261230_c200_036', 'scorpcinema', "Três Graças: Lorena e Juquinha", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/b23f69fdbcc1e15404e3', '2026-12-31T01:54:00.000Z', true],
  ['p_cat_20261230_c200_037', 'scorpgames', "O gelo da lenda", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f8e07a99bdee09c37d04', '2026-12-31T01:53:00.000Z', true],
  ['p_cat_20261230_c200_038', 'scorpculinaria', "Bolo de chocolate molhadinho", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/bdc0a1779aa8565ae10b', '2026-12-31T01:52:00.000Z', true],
  ['p_cat_20261230_c200_039', 'scorpviagens', "5 dias em Fortaleza: roteiro", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/566c8b56ec01367e20b0', '2026-12-31T01:51:00.000Z', true],
  ['p_cat_20261230_c200_040', 'scorpbrasil', "Paulinho da Costa ganha estrela em Hollywood", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/41b553b7f2cdfdd034ee', '2026-12-31T01:50:00.000Z', true],
  ['p_cat_20261230_c200_041', 'scorpbrasil', "Enxurrada destrói academia na Zona Sul de SP", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/4c1e311d38b857b0b71f', '2026-12-31T01:49:00.000Z', true],
  ['p_cat_20261230_c200_042', 'scorpmemes', "Cachorro andando em cima do cavalo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/615e1df6172e0343b10c', '2026-12-31T01:48:00.000Z', true],
  ['p_cat_20261230_c200_043', 'scorpmusica', "Anitta dançando funk na favela carioca", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/b44edd262d720a3b61ad', '2026-12-31T01:47:00.000Z', true],
  ['p_cat_20261230_c200_044', 'scorpnoticias', "Lula fala de crime organizado e PEC da Segurança em Manaus", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/67f63dcb9bd312f8552f', '2026-12-31T01:46:00.000Z', true],
  ['p_cat_20261230_c200_045', 'scorpesportes', "Neymar marca o segundo contra o Vasco", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/8ece8372b086c4b4b322', '2026-12-31T01:45:00.000Z', true],
  ['p_cat_20261230_c200_046', 'scorpcinema', "Três Graças: Samira ataca Jorginho", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/ff49dfcd1537de94d837', '2026-12-31T01:44:00.000Z', true],
  ['p_cat_20261230_c200_047', 'scorpgames', "Duranto vs DFine gameplay", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/74f5e15779fef51f7f04', '2026-12-31T01:43:00.000Z', true],
  ['p_cat_20261230_c200_048', 'scorpculinaria', "Frango assado na airfryer", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/4d85da34d51543cb548d', '2026-12-31T01:42:00.000Z', true],
  ['p_cat_20261230_c200_049', 'scorpviagens', "Península de Maraú vazia e barata", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/b02590965e3469ddd0d0', '2026-12-31T01:41:00.000Z', true],
  ['p_cat_20261230_c200_050', 'scorpbrasil', "Bruna Biancardi conta início do namoro com Neymar", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/10adf7ec37d406f741d2', '2026-12-31T01:40:00.000Z', true],
  ['p_cat_20261230_c200_051', 'scorpbrasil', "Ponte do Guaíba levantava 400 toneladas", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/8209696744771af3d627', '2026-12-31T01:39:00.000Z', true],
  ['p_cat_20261230_c200_052', 'scorpmemes', "Vira-lata caramelo não perde o gingado", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a2fea190ecc8696130b4', '2026-12-31T01:38:00.000Z', true],
  ['p_cat_20261230_c200_053', 'scorpmusica', "Anitta com Shakira em Copacabana", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/913e00c224858fb7e0ad', '2026-12-31T01:37:00.000Z', true],
  ['p_cat_20261230_c200_054', 'scorpnoticias', "Flávio critica operação ligada ao filme Dark Horse", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/db4eebc4b2652cfd5fd7', '2026-12-31T01:36:00.000Z', true],
  ['p_cat_20261230_c200_055', 'scorpesportes', "Santos 3x1 Vitória, os gols na Vila", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/ff674c9d8c73392da825', '2026-12-31T01:35:00.000Z', true],
  ['p_cat_20261230_c200_056', 'scorpcinema', "Quem Ama Cuida: gravidez falsa", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c7fa20d29922af1cd696', '2026-12-31T01:34:00.000Z', true],
  ['p_cat_20261230_c200_057', 'scorpgames', "41 kills, 99% headshot", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/71ec656ef4952cbd7245', '2026-12-31T01:33:00.000Z', true],
  ['p_cat_20261230_c200_058', 'scorpculinaria', "Frango crocante na air fryer", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/bcaabc2a28b5e4b09fc2', '2026-12-31T01:32:00.000Z', true],
  ['p_cat_20261230_c200_059', 'scorpviagens', "Amanhecer em Balneário Camboriú", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/263a82fbf0a6e6e30a5c', '2026-12-31T01:31:00.000Z', true],
  ['p_cat_20261230_c200_060', 'scorpbrasil', "Cidade de Rondônia na fronteira", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a69744878fa23fe55d19', '2026-12-31T01:30:00.000Z', true],
  ['p_cat_20261230_c200_061', 'scorpbrasil', "Prédio em SP: um apê por andar", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/96446ababf798f7ed39c', '2026-12-31T01:29:00.000Z', true],
  ['p_cat_20261230_c200_062', 'scorpmemes', "Papagaio entrega o gato", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/466c0c71725a47522999', '2026-12-31T01:28:00.000Z', true],
  ['p_cat_20261230_c200_063', 'scorpmusica', "Anitta — Não Me Cutuca ao vivo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/bc9823ead447feff8b72', '2026-12-31T01:27:00.000Z', true],
  ['p_cat_20261230_c200_064', 'scorpnoticias', "Moraes agradece Lula após saída da lista Magnitsky", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/1d9f0ea618c689fdaba1', '2026-12-31T01:26:00.000Z', true],
  ['p_cat_20261230_c200_065', 'scorpesportes', "Chutaço de Bontempo, golaço do Santos", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/81d76be849e9277d640f', '2026-12-31T01:25:00.000Z', true],
  ['p_cat_20261230_c200_066', 'scorpcinema', "Quem Ama Cuida: caos no casamento", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/1779221e5bfaede51818', '2026-12-31T01:24:00.000Z', true],
  ['p_cat_20261230_c200_067', 'scorpgames', "Lone wolf headshot edit", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/1ada8d7fc40bac4fe547', '2026-12-31T01:23:00.000Z', true],
  ['p_cat_20261230_c200_068', 'scorpculinaria', "Frango cremoso com cebola", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/604a8c0c65283c2cec7b', '2026-12-31T01:22:00.000Z', true],
  ['p_cat_20261230_c200_069', 'scorpviagens', "Jericoacoara em 1 dia", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/227bf4a8946800c8e032', '2026-12-31T01:21:00.000Z', true],
  ['p_cat_20261230_c200_070', 'scorpbrasil', "Floresta escondida no meio de Belém", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/d246e88ca7e6dded7a8c', '2026-12-31T01:20:00.000Z', true],
  ['p_cat_20261230_c200_071', 'scorpbrasil', "Prédio na orla do Recife", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/fef20763256f74ebf795', '2026-12-31T01:19:00.000Z', true],
  ['p_cat_20261230_c200_072', 'scorpmemes', "Esse cachorro é doido", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/3614872590e3f7514a7e', '2026-12-31T01:18:00.000Z', true],
  ['p_cat_20261230_c200_073', 'scorpmusica', "Anitta, Marina Sena e Pabllo — Fala Quem É", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/b0e54d75c1c61cabc1af', '2026-12-31T01:17:00.000Z', true],
  ['p_cat_20261230_c200_074', 'scorpnoticias', "Alcolumbre e tensão com STF na CPMI do INSS", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/10eb20b30064bdc886c0', '2026-12-31T01:16:00.000Z', true],
  ['p_cat_20261230_c200_075', 'scorpesportes', "Samuel Lino marca Remo 0x1 Flamengo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/5aefc296d43f6f2afa25', '2026-12-31T01:15:00.000Z', true],
  ['p_cat_20261230_c200_076', 'scorpcinema', "Três Graças: Arminda dançando", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/6aa5268713fa207a5298', '2026-12-31T01:14:00.000Z', true],
  ['p_cat_20261230_c200_077', 'scorpgames', "Oxi, uma sucuri no FF", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/fc68c1df4650072f695f', '2026-12-31T01:13:00.000Z', true],
  ['p_cat_20261230_c200_078', 'scorpculinaria', "Coxinha do congelador pra air fryer", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/acc148982f17e0732374', '2026-12-31T01:12:00.000Z', true],
  ['p_cat_20261230_c200_079', 'scorpviagens', "Quanto custa 4 dias em Fortaleza", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/21db53d6527e7e7676a9', '2026-12-31T01:11:00.000Z', true],
  ['p_cat_20261230_c200_080', 'scorpbrasil', "Maior shopping da América Latina em SP", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/50c0a165c241e415969f', '2026-12-31T01:10:00.000Z', true],
  ['p_cat_20261230_c200_081', 'scorpbrasil', "Baile do Jaguar no Carnaval de Salvador", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/8748212b329a7d30b3ff', '2026-12-31T01:09:00.000Z', true],
  ['p_cat_20261230_c200_082', 'scorpmemes', "Gatinho liga pro açougue", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/3d22d36c57e3a0a7ddd3', '2026-12-31T01:08:00.000Z', true],
  ['p_cat_20261230_c200_083', 'scorpmusica', "Pabllo Vittar e NMIXX — Mexe no bloco", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/1101ab9f4efbc645a87f', '2026-12-31T01:07:00.000Z', true],
  ['p_cat_20261230_c200_084', 'scorpnoticias', "Polícia Civil do Rio prende influencer por furto forjado", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/e8faa7acccb2d1189521', '2026-12-31T01:06:00.000Z', true],
  ['p_cat_20261230_c200_085', 'scorpesportes', "Danilo decide Palmeiras 0x1 Flamengo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/b4db3adaf3586805f774', '2026-12-31T01:05:00.000Z', true],
  ['p_cat_20261230_c200_086', 'scorpcinema', "A Nobreza do Amor: Alika x Virgínia", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/d9f222d16e73fb281b91', '2026-12-31T01:04:00.000Z', true],
  ['p_cat_20261230_c200_087', 'scorpgames', "Sem palavras, só sentimentos", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/2a6c5812c276a6d917ef', '2026-12-31T01:03:00.000Z', true],
  ['p_cat_20261230_c200_088', 'scorpculinaria', "Tulipa de frango perfeita", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/939a579ffacb2a94f27d', '2026-12-31T01:02:00.000Z', true],
  ['p_cat_20261230_c200_089', 'scorpviagens', "Pôr do sol na duna de Jeri", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/6d349885793dc386a208', '2026-12-31T01:01:00.000Z', true],
  ['p_cat_20261230_c200_090', 'scorpbrasil', "Teaser de Carolina Maria de Jesus", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f85ce138d62da08dc45c', '2026-12-31T01:00:00.000Z', true],
  ['p_cat_20261230_c200_091', 'scorpbrasil', "Milho na promoção 3 por 5", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c9f7e45972bb8e552c1b', '2026-12-31T00:59:00.000Z', true],
  ['p_cat_20261230_c200_092', 'scorpmemes', "Gato invade o campo de futebol", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/d2c7381f36ad34f51a1e', '2026-12-31T00:58:00.000Z', true],
  ['p_cat_20261230_c200_093', 'scorpmusica', "Pabllo Vittar cantando ao vivo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/63c0c8416d336c5c8f6f', '2026-12-31T00:57:00.000Z', true],
  ['p_cat_20261230_c200_094', 'scorpnoticias', "Caso Carolina Sthela: PMs afastados no Maranhão", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/03bdd2b407cb1c403b07', '2026-12-31T00:56:00.000Z', true],
  ['p_cat_20261230_c200_095', 'scorpesportes', "Gols do Flamengo 3x0 no Botafogo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/fc527158699c48db5960', '2026-12-31T00:55:00.000Z', true],
  ['p_cat_20261230_c200_096', 'scorpcinema', "Rebelde: Mia Colucci icônica", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a62517af67b62ae12d49', '2026-12-31T00:54:00.000Z', true],
  ['p_cat_20261230_c200_097', 'scorpgames', "Um duo e um sonho", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/e67f08e145b2870aa855', '2026-12-31T00:53:00.000Z', true],
  ['p_cat_20261230_c200_098', 'scorpviagens', "Jericoacoara parece Maldivas", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/86981765958496c1f13b', '2026-12-31T00:52:00.000Z', true],
  ['p_cat_20261230_c200_099', 'scorpbrasil', "Escutando a roçadeira", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/d85490906283ab5f1349', '2026-12-31T00:51:00.000Z', true],
  ['p_cat_20261230_c200_100', 'scorpbrasil', "Dobradinha com mocotó da roça", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/41ed852b876181a8eb63', '2026-12-31T00:50:00.000Z', true],
  ['p_cat_20261230_c200_101', 'scorpmemes', "Primo folgado virou morador", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/53d21e087d62880c2731', '2026-12-31T00:49:00.000Z', true],
  ['p_cat_20261230_c200_102', 'scorpmusica', "Pabllo Vittar anuncia turnê de 10 anos", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/1a772882532c7c2b8935', '2026-12-31T00:48:00.000Z', true],
  ['p_cat_20261230_c200_103', 'scorpnoticias', "Virginia Fonseca investigada pela Polícia Federal", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f7284ff5342d752d9e76', '2026-12-31T00:47:00.000Z', true],
  ['p_cat_20261230_c200_104', 'scorpesportes', "Bruno Henrique marca contra o Del Valle", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/2c25cf92950f17a0e929', '2026-12-31T00:46:00.000Z', true],
  ['p_cat_20261230_c200_105', 'scorpcinema', "Série turca A Paixão Turca", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/e30b3898b2fb0be62722', '2026-12-31T00:45:00.000Z', true],
  ['p_cat_20261230_c200_106', 'scorpgames', "Amizade fácil demais no FF", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/aa860b2ae72c6b3bf7c9', '2026-12-31T00:44:00.000Z', true],
  ['p_cat_20261230_c200_107', 'scorpbrasil', "Vida simples na roça", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/071ee7e867b324712f66', '2026-12-31T00:43:00.000Z', true],
  ['p_cat_20261230_c200_108', 'scorpbrasil', "Coração caipira", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/7fe86c225369c92570d2', '2026-12-31T00:42:00.000Z', true],
  ['p_cat_20261230_c200_109', 'scorpmemes', "Caipira responde à repórter", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/1e106180e77870346322', '2026-12-31T00:41:00.000Z', true],
  ['p_cat_20261230_c200_110', 'scorpmusica', "Matuê — 777-666 ao vivo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a397fafbde1ea0d1ba79', '2026-12-31T00:40:00.000Z', true],
  ['p_cat_20261230_c200_111', 'scorpnoticias', "Operação Narco Fluxo prende criador da Choquei", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/031748f1a126ebe051aa', '2026-12-31T00:39:00.000Z', true],
  ['p_cat_20261230_c200_112', 'scorpesportes', "Jogada bonita do Flamengo, gol de Carrascal", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/35614441b35fc54c5965', '2026-12-31T00:38:00.000Z', true],
  ['p_cat_20261230_c200_113', 'scorpbrasil', "Caramelo dançando na garupa", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/baa63477aad0a7912c0b', '2026-12-31T00:37:00.000Z', true],
  ['p_cat_20261230_c200_114', 'scorpbrasil', "Titan 160 aguenta o grau?", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/6b19d1306b4b88931fa7', '2026-12-31T00:36:00.000Z', true],
  ['p_cat_20261230_c200_115', 'scorpmemes', "Gato abelha: mel ou ferroada", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c7f61c3d8686c20db880', '2026-12-31T00:35:00.000Z', true],
  ['p_cat_20261230_c200_116', 'scorpmusica', "Matuê — A Morte do Autotune", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/b44bf60168f35bf45ce0', '2026-12-31T00:34:00.000Z', true],
  ['p_cat_20261230_c200_117', 'scorpnoticias', "Lula diz que Bolsonaro deve responder por condenação", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f8915cd6131949ae91c3', '2026-12-31T00:33:00.000Z', true],
  ['p_cat_20261230_c200_118', 'scorpesportes', "Arrascaeta de cabeça na goleada sobre o Galo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/4165db1f1628a48e3038', '2026-12-31T00:32:00.000Z', true],
  ['p_cat_20261230_c200_119', 'scorpbrasil', "Motor 160 subindo para 308", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/3a5d35861f6600fdaca0', '2026-12-31T00:31:00.000Z', true],
  ['p_cat_20261230_c200_120', 'scorpbrasil', "Empinando até cruzar a viatura", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/d94f2686e39c0d5ed333', '2026-12-31T00:30:00.000Z', true],
  ['p_cat_20261230_c200_121', 'scorpmemes', "Gatinhos da piada", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/76608eba6a14d476ab60', '2026-12-31T00:29:00.000Z', true],
  ['p_cat_20261230_c200_122', 'scorpmusica', "Matuê — Luxúria", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/d4b955c2d5700deff294', '2026-12-31T00:28:00.000Z', true],
  ['p_cat_20261230_c200_123', 'scorpnoticias', "Pesquisa mostra Lula liderando no 2º turno", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c884df4c618184893e66', '2026-12-31T00:27:00.000Z', true],
  ['p_cat_20261230_c200_124', 'scorpesportes', "Pedro chuta do meio de campo contra o Flu", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/020bb4fce1f8e21a4aa2', '2026-12-31T00:26:00.000Z', true],
  ['p_cat_20261230_c200_125', 'scorpbrasil', "Scania 113 Top Line", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/b21baf06112cba170133', '2026-12-31T00:25:00.000Z', true],
  ['p_cat_20261230_c200_126', 'scorpbrasil', "Scania Vabis 1964 rodando", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f96ff9642c83a561530f', '2026-12-31T00:24:00.000Z', true],
  ['p_cat_20261230_c200_127', 'scorpmemes', "Sobrou na curva", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a7f0ee7667ebb1cbc2f9', '2026-12-31T00:23:00.000Z', true],
  ['p_cat_20261230_c200_128', 'scorpmusica', "Oruam surge no show do Matuê", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/1d311d71362a49197be4', '2026-12-31T00:22:00.000Z', true],
  ['p_cat_20261230_c200_129', 'scorpnoticias', "Oposição comemora derrubada de veto no Congresso", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/007a846cdb716cf665b2', '2026-12-31T00:21:00.000Z', true],
  ['p_cat_20261230_c200_130', 'scorpesportes', "Memphis empurra pro gol, Timão na frente", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/e123913385de94e3135d', '2026-12-31T00:20:00.000Z', true],
  ['p_cat_20261230_c200_131', 'scorpbrasil', "Chevette rebaixado", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/067e8d08a5f9d180a771', '2026-12-31T00:19:00.000Z', true],
  ['p_cat_20261230_c200_132', 'scorpbrasil', "Ford Landau rebaixado", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/93f66a79d723bc27cd79', '2026-12-31T00:18:00.000Z', true],
  ['p_cat_20261230_c200_133', 'scorpmemes', "Cabelo de Boneca — novela IA", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a6523b017423aae266b8', '2026-12-31T00:17:00.000Z', true],
  ['p_cat_20261230_c200_134', 'scorpmusica', "Poze entra no palco e choca o público", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/56cdceb7c33d09f66779', '2026-12-31T00:16:00.000Z', true],
  ['p_cat_20261230_c200_135', 'scorpnoticias', "Flávio Bolsonaro critica gestão Lula e STF", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/3f3fbb6037c511face34', '2026-12-31T00:15:00.000Z', true],
  ['p_cat_20261230_c200_136', 'scorpesportes', "Gol do título do Corinthians na Copa do Brasil", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/d5b8df703fbefe331a2d', '2026-12-31T00:14:00.000Z', true],
  ['p_cat_20261230_c200_137', 'scorpbrasil', "Caramelo invade desfile de noivas", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/9994c5b4d13e24511f31', '2026-12-31T00:13:00.000Z', true],
  ['p_cat_20261230_c200_138', 'scorpbrasil', "Mineirão canta Cabuloso", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/0a3d170ef4fd743c3697', '2026-12-31T00:12:00.000Z', true],
  ['p_cat_20261230_c200_139', 'scorpmemes', "Cabelo de Boneca — outro capítulo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/15a2d3ca20463292a365', '2026-12-31T00:11:00.000Z', true],
  ['p_cat_20261230_c200_140', 'scorpmusica', "Ana Castela — Franguinho na Panela", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/910479230f33698e4d38', '2026-12-31T00:10:00.000Z', true],
  ['p_cat_20261230_c200_141', 'scorpnoticias', "Moraes, Vorcaro e Mendonça nas notícias do Brasil", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/4f9fde9e13af0fc697f2', '2026-12-31T00:09:00.000Z', true],
  ['p_cat_20261230_c200_142', 'scorpesportes', "Kaio César invade a área e marca pro Timão", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/60e796b1a9fed408e0cd', '2026-12-31T00:08:00.000Z', true],
  ['p_cat_20261230_c200_143', 'scorpbrasil', "Titan 160 de rabeta raspada", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/4a5fa477da5e961cc447', '2026-12-31T00:07:00.000Z', true],
  ['p_cat_20261230_c200_144', 'scorpbrasil', "Feira livre de São Benedito-CE", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/d91cade5bf797a387af9', '2026-12-31T00:06:00.000Z', true],
  ['p_cat_20261230_c200_145', 'scorpmemes', "Cabelo de Boneca — continuação", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a776300df86c9eac927c', '2026-12-31T00:05:00.000Z', true],
  ['p_cat_20261230_c200_146', 'scorpmusica', "Ana Castela — clipe Hoje Tem Rodeio", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/ed1999e7be4d3a987e72', '2026-12-31T00:04:00.000Z', true],
  ['p_cat_20261230_c200_147', 'scorpnoticias', "Eduardo e Flávio Bolsonaro no Congresso Nacional", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c57043fe2abbd42d6e2b', '2026-12-31T00:03:00.000Z', true],
  ['p_cat_20261230_c200_148', 'scorpesportes', "João Pedro empata Corinthians x Cruzeiro", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/639ef3912b255bde5c7d', '2026-12-31T00:02:00.000Z', true],
  ['p_cat_20261230_c200_149', 'scorpbrasil', "Vaquinha para o vendedor de picolé", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/2899058ae90d9184244d', '2026-12-31T00:01:00.000Z', true],
  ['p_cat_20261230_c200_150', 'scorpbrasil', "Gringo no rodízio de churrasco", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f3021f1073e07ef5d474', '2026-12-31T00:00:00.000Z', true],
  ['p_cat_20261230_c200_151', 'scorpmemes', "Cliente folgado, parte 3", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/5648726067dc9a48e437', '2026-12-30T23:59:00.000Z', true],
  ['p_cat_20261230_c200_152', 'scorpmusica', "Ana Castela e a mãe — Pássaro de Fogo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/0e47620cc086535b4a9d', '2026-12-30T23:58:00.000Z', true],
  ['p_cat_20261230_c200_153', 'scorpnoticias', "Michelle Bolsonaro manda recado a Alexandre de Moraes", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/94a58121bfbba6ce47c3', '2026-12-30T23:57:00.000Z', true],
  ['p_cat_20261230_c200_154', 'scorpesportes', "André Ramalho decide no fim contra o Juventude", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c600d5efd54eff538ab1', '2026-12-30T23:56:00.000Z', true],
  ['p_cat_20261230_c200_155', 'scorpbrasil', "Churrasco gaúcho para 850 pessoas", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/2e3a04f037bb3093206a', '2026-12-30T23:55:00.000Z', true],
  ['p_cat_20261230_c200_156', 'scorpbrasil', "Chuva pegou o boi grandão", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a20ae3d44101d6adb5a9', '2026-12-30T23:54:00.000Z', true],
  ['p_cat_20261230_c200_157', 'scorpmemes', "Cachorro rouba pacote da entrega", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/eeca7eb3d41c98d5635e', '2026-12-30T23:53:00.000Z', true],
  ['p_cat_20261230_c200_158', 'scorpmusica', "Paraná — Dona da Verdade", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/1adcc687a5976afaeadd', '2026-12-30T23:52:00.000Z', true],
  ['p_cat_20261230_c200_159', 'scorpnoticias', "Mãe e irmão de Oruam presos em operação da PF", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/7f3a4807d48a92d61ec0', '2026-12-30T23:51:00.000Z', true],
  ['p_cat_20261230_c200_160', 'scorpesportes', "Breno Bidon marca Corinthians 1x0 Rosário", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/72057ded5c6b6d2c7e97', '2026-12-30T23:50:00.000Z', true],
  ['p_cat_20261230_c200_161', 'scorpbrasil', "Fusca Ocre 1973 restaurado", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/6b12c5659d3c88e3febc', '2026-12-30T23:49:00.000Z', true],
  ['p_cat_20261230_c200_162', 'scorpbrasil', "Opala Diplomata 1992 raríssimo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/bebc98af72fc95583489', '2026-12-30T23:48:00.000Z', true],
  ['p_cat_20261230_c200_163', 'scorpmemes', "Entrevista da aposentadoria rural", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c0d73cc80b8c55e44e12', '2026-12-30T23:47:00.000Z', true],
  ['p_cat_20261230_c200_164', 'scorpmusica', "Daniel fecha show com modão de Tião Carreiro", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/6b4e0c66342e4d26e7a4', '2026-12-30T23:46:00.000Z', true],
  ['p_cat_20261230_c200_165', 'scorpnoticias', "PF prende delegado no Rio na Operação Anomalia", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c68f18f6b4b438d8bce2', '2026-12-30T23:45:00.000Z', true],
  ['p_cat_20261230_c200_166', 'scorpesportes', "O que ninguém vê antes da manobra de skate", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/1e13af6ba959b9daec05', '2026-12-30T23:44:00.000Z', true],
  ['p_cat_20261230_c200_167', 'scorpbrasil', "Fusca cabriolet com mecânica Subaru", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f2b5833bc1bc36f90d8b', '2026-12-30T23:43:00.000Z', true],
  ['p_cat_20261230_c200_168', 'scorpbrasil', "Briga de bois empurra homem e cavalo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/8a871c26ee2dddb9e690', '2026-12-30T23:42:00.000Z', true],
  ['p_cat_20261230_c200_169', 'scorpmemes', "Partiu SP: roupa lá, comida daqui", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/10e4b909d377584d1cd5', '2026-12-30T23:41:00.000Z', true],
  ['p_cat_20261230_c200_170', 'scorpmusica', "MC Livinho e Léo Santana — Se Saudade Sentir", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/386f9d75e9872951230a', '2026-12-30T23:40:00.000Z', true],
  ['p_cat_20261230_c200_171', 'scorpnoticias', "Pastor Marcio Poncio preso pela Polícia Federal", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/5cf224865efd5a8da325', '2026-12-30T23:39:00.000Z', true],
  ['p_cat_20261230_c200_172', 'scorpesportes', "Nollie flip noseblunt em câmera lenta, SLS", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/e989938b105ecfbd8cfa', '2026-12-30T23:38:00.000Z', true],
  ['p_cat_20261230_c200_173', 'scorpbrasil', "Alerta de tempestades em Mato Grosso", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/213114c1a0ba8054b58b', '2026-12-30T23:37:00.000Z', true],
  ['p_cat_20261230_c200_174', 'scorpmemes', "Quando digo que sou do Nordeste", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/18ddc762bf95b8f01556', '2026-12-30T23:36:00.000Z', true],
  ['p_cat_20261230_c200_175', 'scorpmusica', "MC Rita — Amor de Verdade ao vivo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/692c14ea7830ea54b4cc', '2026-12-30T23:35:00.000Z', true],
  ['p_cat_20261230_c200_176', 'scorpnoticias', "PF apreende veículos do influenciador Buzeira", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/b46d8886fc861acd7631', '2026-12-30T23:34:00.000Z', true],
  ['p_cat_20261230_c200_177', 'scorpesportes', "Skate salva, rolê de rua", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/1a23fe2a0d2d3fda8867', '2026-12-30T23:33:00.000Z', true],
  ['p_cat_20261230_c200_178', 'scorpmemes', "Papagaio dos sermões", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/5cab9c30c4f57f2371b3', '2026-12-30T23:32:00.000Z', true],
  ['p_cat_20261230_c200_179', 'scorpmusica', "MC Durrony na resenha Firma é Forte", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c43603b8d531b421f6f5', '2026-12-30T23:31:00.000Z', true],
  ['p_cat_20261230_c200_180', 'scorpnoticias', "Preso na Operação Sem Desconto do INSS", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/3bfe4ecda8355ac4d7ce', '2026-12-30T23:30:00.000Z', true],
  ['p_cat_20261230_c200_181', 'scorpesportes', "Skate adaptado que impressiona", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/84ab472d31a37cd4ec8b', '2026-12-30T23:29:00.000Z', true],
  ['p_cat_20261230_c200_182', 'scorpmemes', "Papagaio espantado com a vovó", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/da914a71bb973bb02a92', '2026-12-30T23:28:00.000Z', true],
  ['p_cat_20261230_c200_183', 'scorpmusica', "MC Tikão rimando ao vivo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/108593f278b9c61d4d6a', '2026-12-30T23:27:00.000Z', true],
  ['p_cat_20261230_c200_184', 'scorpnoticias', "Moraes suspende aplicação da Lei da Dosimetria", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/d8b4e84dea38a79c1116', '2026-12-30T23:26:00.000Z', true],
  ['p_cat_20261230_c200_185', 'scorpesportes', "Sétimo nocaute de Marquel Mederos no UFC", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a8f08f29bc7c7550fa9d', '2026-12-30T23:25:00.000Z', true],
  ['p_cat_20261230_c200_186', 'scorpmemes', "Papagaio fala a verdade no hospital", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/343d015b13fe959fac3e', '2026-12-30T23:24:00.000Z', true],
  ['p_cat_20261230_c200_187', 'scorpmusica', "Homenagem funk a Felipe Boladão", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/0edeaff6d3427182677e', '2026-12-30T23:23:00.000Z', true],
  ['p_cat_20261230_c200_188', 'scorpnoticias', "Moraes determina busca contra ex-secretário", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/8bcc6ee856965124c45f', '2026-12-30T23:22:00.000Z', true],
  ['p_cat_20261230_c200_189', 'scorpesportes', "Bambam acerta uppercut e nocauteia Davi Brito", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/32923a3ee5e0e7f597c0', '2026-12-30T23:21:00.000Z', true],
  ['p_cat_20261230_c200_190', 'scorpmemes', "Papagaio e o fim do mês", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/8eb1d1c2cbede39aee30', '2026-12-30T23:20:00.000Z', true],
  ['p_cat_20261230_c200_191', 'scorpmusica', "Frank Aguiar — Amanhecer no Sertão", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/7bb71026f0e2eb8c1be0', '2026-12-30T23:19:00.000Z', true],
  ['p_cat_20261230_c200_192', 'scorpmemes', "Vendedora da 25 de Março", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/71dfaeed719ddc7b6a32', '2026-12-30T23:18:00.000Z', true],
  ['p_cat_20261230_c200_193', 'scorpmusica', "Willy Vaqueiro — Já É Tarde", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/ce80f5e6935866398e35', '2026-12-30T23:17:00.000Z', true],
  ['p_cat_20261230_c200_194', 'scorpmemes', "Novelinha das frutas na academia", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/adc2509cfd6facdcf885', '2026-12-30T23:16:00.000Z', true],
  ['p_cat_20261230_c200_195', 'scorpmusica', "Edigar Mão Branca — forró de teclado", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/5e86796bbf89c42f6e89', '2026-12-30T23:15:00.000Z', true],
  ['p_cat_20261230_c200_196', 'scorpmemes', "Cereja e Abacate em IA", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/4cdcea91a4f0072ccac7', '2026-12-30T23:14:00.000Z', true],
  ['p_cat_20261230_c200_197', 'scorpmusica', "Aula de forró iniciante, xote passo a passo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/45762bf88ae7f7177f0e', '2026-12-30T23:13:00.000Z', true],
  ['p_cat_20261230_c200_198', 'scorpmemes', "Gatinho IA revida humilhação", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/b8c15558479f66e636f0', '2026-12-30T23:12:00.000Z', true],
  ['p_cat_20261230_c200_199', 'scorpmusica', "Flávio Leandro — Quem Ama Cuida", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/439d06e8077af03db8e2', '2026-12-30T23:11:00.000Z', true],
  ['p_cat_20261230_c200_200', 'scorpmemes', "Se seu gato falasse", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/96323cf3095dbab36fb6', '2026-12-30T23:10:00.000Z', true],
];
// v64+ lote 1000/5000 (31/12): 100 shortsOnly 480p.
const CATEGORY_SEED_POSTS_14 = [
  ['p_cat_20261231_k0001', 'scorpmusica', "Ana Castela no sertanejo que tá bombando", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/853d9484a6ec72ba59a2', '2026-12-31T08:43:00.000Z', true],
  ['p_cat_20261231_k0002', 'scorpmusica', "Sal Grosso", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/e4f664c61490c406d324', '2026-12-31T08:42:00.000Z', true],
  ['p_cat_20261231_k0003', 'scorpmusica', "Obrigado por sempre!", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/6edc78c6d18e15f0e0ee', '2026-12-31T08:41:00.000Z', true],
  ['p_cat_20261231_k0004', 'scorpmusica', "Dancinha viral que tá bombando", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/4715b6df1af3851e3c7e', '2026-12-31T08:40:00.000Z', true],
  ['p_cat_20261231_k0005', 'scorpmusica', "Gárgula para o Halloween da Sephora!", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/7c2fddfc1955c827ac65', '2026-12-31T08:39:00.000Z', true],
  ['p_cat_20261231_k0006', 'scorpmusica', "Como uma bala alojada…", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/5644cc9fc3b05d7f4441', '2026-12-31T08:38:00.000Z', true],
  ['p_cat_20261231_k0007', 'scorpbrasil', "Ready HARRY POTTER AND THE PHILOSOPHER’S STONE WORLD PREMIERE with", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/880cad6b9ad6c3b42ef9', '2026-12-31T08:37:00.000Z', true],
  ['p_cat_20261231_k0008', 'scorpmusica', "MINHA TERAPIA DE VERÃO", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/9e37041da6542d7c65fa', '2026-12-31T08:36:00.000Z', true],
  ['p_cat_20261231_k0009', 'scorpmusica', "Dancinha viral que tá bombando parte 2", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/27b01bd509ec7291e34a', '2026-12-31T08:35:00.000Z', true],
  ['p_cat_20261231_k0010', 'scorpmusica', "Lançamento dessa dia 5/11", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/9a1905070be2ea2d4076', '2026-12-31T08:34:00.000Z', true],
  ['p_cat_20261231_k0011', 'scorpmusica', "O encontro veio kkk Kim", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/1f85bfcf8d3125f11728', '2026-12-31T08:33:00.000Z', true],
  ['p_cat_20261231_k0012', 'scorpmusica', "Na imaginação no ritmo do piseiro", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/e6edd0833620e3fcdf30', '2026-12-31T08:32:00.000Z', true],
  ['p_cat_20261231_k0013', 'scorpmusica', "EU TO CHOCADOOOO", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/ea51bf54cdc45198eb75', '2026-12-31T08:31:00.000Z', true],
  ['p_cat_20261231_k0014', 'scorpbrasil', "Eu assim toda vez que alguém lança essa pra mim kakakakakakakak", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/ba82e8f1d99cd714aed4', '2026-12-31T08:30:00.000Z', true],
  ['p_cat_20261231_k0015', 'scorpmusica', "Fui convidado pro baile da vogue", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f2df71b46c65866982cb', '2026-12-31T08:29:00.000Z', true],
  ['p_cat_20261231_k0016', 'scorpmusica', "O verão tá animado por aqui", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/550efc268cfde868a243', '2026-12-31T08:28:00.000Z', true],
  ['p_cat_20261231_k0017', 'scorpmusica', "Sal Grosso na EQUILIBRIVM TOUR em São Paulo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/b5a9dcb1143e6ef853f4', '2026-12-31T08:27:00.000Z', true],
  ['p_cat_20261231_k0018', 'scorpmusica', "Chefin no trap que tá bombando", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/cf6ffb6b65a07ca6ffaf', '2026-12-31T08:26:00.000Z', true],
  ['p_cat_20261231_k0019', 'scorpmusica', "Só vai dar Buggy nesse Réveillon", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/15d29ea55235033ddc8a', '2026-12-31T08:25:00.000Z', true],
  ['p_cat_20261231_k0020', 'scorpmusica', "Filipe Ret no trap que tá bombando", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/5a4d08dfc741f91c2488', '2026-12-31T08:24:00.000Z', true],
  ['p_cat_20261231_k0021', 'scorpmusica', "Préndelo que estoy sueltita", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/246f7739205575182c20', '2026-12-31T08:23:00.000Z', true],
  ['p_cat_20261231_k0022', 'scorpmusica', "Cê tá nos carros de som, cê tá com a boca ocupada…", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/43697eb50ebc6d5f622e', '2026-12-31T08:22:00.000Z', true],
  ['p_cat_20261231_k0023', 'scorpmusica', "Pra minha terapia estar em dia é melhor que ela esteja sempre certa", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/1f5dda5e9105ec29ad7c', '2026-12-31T08:21:00.000Z', true],
  ['p_cat_20261231_k0024', 'scorpmusica', "Quem vai fazer esse desafio com você?", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/bb4454cedc445acec07a', '2026-12-31T08:20:00.000Z', true],
  ['p_cat_20261231_k0025', 'scorpmusica', "Alisa meu cabelo ?", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/42489ec42690a102660d', '2026-12-31T08:19:00.000Z', true],
  ['p_cat_20261231_k0026', 'scorpmusica', "RESENHA DOS AMIGOS 081 Sempre bom ta com os amigos", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/7bcd150727a48fc1e1cc', '2026-12-31T08:18:00.000Z', true],
  ['p_cat_20261231_k0027', 'scorpmusica', "POR ESSE MOTIVO, SÓ TEM 2 SEGUNDOS DE MAINHA NO CLIPE QUE EU LANCEI O", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/742de27c3d40c3cf1d36', '2026-12-31T08:17:00.000Z', true],
  ['p_cat_20261231_k0028', 'scorpmusica', "AONDE VOCÊ TÁ??", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/113a00ba46e7de84bd71', '2026-12-31T08:16:00.000Z', true],
  ['p_cat_20261231_k0029', 'scorpmusica', "Pocah no ritmo do funk", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/d6d904e3b6575aeef542', '2026-12-31T08:15:00.000Z', true],
  ['p_cat_20261231_k0030', 'scorpmusica', "Prazer, meu nome é Xand Avião", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/eef615a552c2a8f64a67', '2026-12-31T08:14:00.000Z', true],
  ['p_cat_20261231_k0031', 'scorpmusica', "Ritmo dos cria 1.0", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/746d6f42b35c75f02a14', '2026-12-31T08:13:00.000Z', true],
  ['p_cat_20261231_k0032', 'scorpmusica', "NUMA PRAIA DO NORDESTE", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/ebf4b50fd4345a1cf3af', '2026-12-31T08:12:00.000Z', true],
  ['p_cat_20261231_k0033', 'scorpmusica', "Trap pesado com Filipe Ret", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/cc7bd53d5a32eb83d8d2', '2026-12-31T08:11:00.000Z', true],
  ['p_cat_20261231_k0034', 'scorpmusica', "Gloria Groove no ritmo do funk", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/2e29e81557e0ac952635', '2026-12-31T08:10:00.000Z', true],
  ['p_cat_20261231_k0035', 'scorpmusica', "Quando o dia amanhece eu sinto…", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/6fdc755897bf9b63e052', '2026-12-31T08:09:00.000Z', true],
  ['p_cat_20261231_k0036', 'scorpbrasil', "Antes que me perguntem, sim, é o novo hair mist de siàge! m", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/9fbdeac59c1aa0d09432', '2026-12-31T08:08:00.000Z', true],
  ['p_cat_20261231_k0037', 'scorpmusica', "Tamanha ignorância", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/d847d37707306cad74c4', '2026-12-31T08:07:00.000Z', true],
  ['p_cat_20261231_k0038', 'scorpmusica', "Te amo pra sempre! Tudo com você é minha terapia", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/1be8295b77569195ed65', '2026-12-31T08:06:00.000Z', true],
  ['p_cat_20261231_k0039', 'scorpmusica', "Vão ouviiiiiiirrrre", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/0abee598849f61f57330', '2026-12-31T08:05:00.000Z', true],
  ['p_cat_20261231_k0040', 'scorpmusica', "Posso soltar essa dia 5/11?", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/2e391bcca37911e4565c', '2026-12-31T08:04:00.000Z', true],
  ['p_cat_20261231_k0041', 'scorpmusica', "Virei o próprio picolé", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/4c80b6691035ec9aa3ed', '2026-12-31T08:03:00.000Z', true],
  ['p_cat_20261231_k0042', 'scorpmusica', "MC J Mito dançando Ritmada IGF ( Mama Eu )", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/7ae9b19461b0e44514f4', '2026-12-31T08:02:00.000Z', true],
  ['p_cat_20261231_k0043', 'scorpmusica', "Pabllo Vittar no ritmo do funk", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/789dd12c2fd9b6b8117b', '2026-12-31T08:01:00.000Z', true],
  ['p_cat_20261231_k0044', 'scorpmusica', "Quero estar assim na frente do trio", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/d3a756027e7944099d6e', '2026-12-31T08:00:00.000Z', true],
  ['p_cat_20261231_k0045', 'scorpmusica', "Do nada kkkkkk", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/ca7f6ae4324dd80730fb', '2026-12-31T07:59:00.000Z', true],
  ['p_cat_20261231_k0046', 'scorpmusica', "Música boa que não sai da cabeça", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a640f59d2361069ecd97', '2026-12-31T07:58:00.000Z', true],
  ['p_cat_20261231_k0047', 'scorpmusica', "Você já sabe quem chegou", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c9ae6208e88b099a0bf7', '2026-12-31T07:57:00.000Z', true],
  ['p_cat_20261231_k0048', 'scorpmusica', "Eu vou na sua casa essa é sucesso!", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/2cd441ad554f2ff6e763', '2026-12-31T07:56:00.000Z', true],
  ['p_cat_20261231_k0049', 'scorpmusica', "Filipe Ret soltando a rima", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/9c5a144adde5b0ca1095', '2026-12-31T07:55:00.000Z', true],
  ['p_cat_20261231_k0050', 'scorpmusica', "Chazinho sabor maple", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/bb4b2488e8ca33d6fcb8', '2026-12-31T07:54:00.000Z', true],
  ['p_cat_20261231_k0051', 'scorpbrasil', "Jade Picon dançando Blame It On the Boogie (John Luongo Disco Mix)", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/bec976ef842ca45614b4', '2026-12-31T07:53:00.000Z', true],
  ['p_cat_20261231_k0052', 'scorpmusica', "AGORA SIM! Versão completa e clipe completo de ALTOS PRINT NA MENTE", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/4d5b8f8b2459a9d5cb38', '2026-12-31T07:52:00.000Z', true],
  ['p_cat_20261231_k0053', 'scorpbrasil', "Thanks for having me! 3 I love ittt", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/58bc55a9fe60797c7a8b', '2026-12-31T07:51:00.000Z', true],
  ['p_cat_20261231_k0054', 'scorpmusica', "Ganhei dela na trend da latinha! Lopes", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/58c7192c15d569f72d05', '2026-12-31T07:50:00.000Z', true],
  ['p_cat_20261231_k0055', 'scorpmusica', "Luísa Sonza dançando Picolé", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/67a81ba03a9c3434ce05', '2026-12-31T07:49:00.000Z', true],
  ['p_cat_20261231_k0056', 'scorpmusica', "RESENHA 062 DISPONÍVEL mais um pro final de ano", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/32a88bad8488b8d6c2fa', '2026-12-31T07:48:00.000Z', true],
  ['p_cat_20261231_k0057', 'scorpmusica', "Gravação interrompida", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/0eaa118870015df1f083', '2026-12-31T07:47:00.000Z', true],
  ['p_cat_20261231_k0058', 'scorpmusica', "Laaaaa calaaa", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/4fd165c3d1477ad0e59d', '2026-12-31T07:46:00.000Z', true],
  ['p_cat_20261231_k0059', 'scorpmusica', "BORA PRO TOP 5!!", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/32e38712c33f17f28bb5', '2026-12-31T07:45:00.000Z', true],
  ['p_cat_20261231_k0060', 'scorpmusica', "Meu povo, Bem-vindo à Bahia (Lá Ele) já está disponível em todas as p", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/e4e7b209b6cd25a1c27f', '2026-12-31T07:44:00.000Z', true],
  ['p_cat_20261231_k0061', 'scorpmusica', "Sal Grosso por um novo ângulo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/dd555731b98f76b8124b', '2026-12-31T07:43:00.000Z', true],
  ['p_cat_20261231_k0062', 'scorpbrasil', "Quando o look tá lookando hahahaha", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/61c2bfcc753bef67446f', '2026-12-31T07:42:00.000Z', true],
  ['p_cat_20261231_k0063', 'scorpbrasil', "Japinhaa salvando a geração dele", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/b866f8be14e88495178b', '2026-12-31T07:41:00.000Z', true],
  ['p_cat_20261231_k0064', 'scorpmemes', "Quando eu falo que comeria até as paredes", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/1b36d6c455cc3b102b70', '2026-12-31T07:40:00.000Z', true],
  ['p_cat_20261231_k0065', 'scorpmemes', "Telemarketing de quebrada", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a8c0056e8010cbf708df', '2026-12-31T07:39:00.000Z', true],
  ['p_cat_20261231_k0066', 'scorpmemes', "Qual o jeito mais confortável pra você?", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/4e8a28d3491c1764aad5', '2026-12-31T07:38:00.000Z', true],
  ['p_cat_20261231_k0067', 'scorpmemes', "Um neném, eu tô pronto", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/caa0b010b918ebccdb3e', '2026-12-31T07:37:00.000Z', true],
  ['p_cat_20261231_k0068', 'scorpmemes', "Eu sou uma rata, senhora", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/58a855419da8440592b8', '2026-12-31T07:36:00.000Z', true],
  ['p_cat_20261231_k0069', 'scorpmemes', "A legenda eu deixo com vocês", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/732ea9a7944407521da7', '2026-12-31T07:35:00.000Z', true],
  ['p_cat_20261231_k0070', 'scorpmemes', "Deli demais esse rango", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/9fb9e3c0425ef080add3', '2026-12-31T07:34:00.000Z', true],
  ['p_cat_20261231_k0071', 'scorpmemes', "50 dias sem açúcar", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/9536a8857899f234fb12', '2026-12-31T07:33:00.000Z', true],
  ['p_cat_20261231_k0072', 'scorpmemes', "Toda noite uma surpresa", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/0598c9b46b3a292755f5', '2026-12-31T07:32:00.000Z', true],
  ['p_cat_20261231_k0073', 'scorpbrasil', "Achou que era um date, mas era a assistente pessoal", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/cdd3871f272655ee44b9', '2026-12-31T07:31:00.000Z', true],
  ['p_cat_20261231_k0074', 'scorpmemes', "Acerola, goiaba, morango, abacaxi, laranja, e aí?", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/812ae15a85295aa6a102', '2026-12-31T07:30:00.000Z', true],
  ['p_cat_20261231_k0075', 'scorpmemes', "Aumente o som e lave o banheirinho comigo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/90004c2bcea2bc885af2', '2026-12-31T07:29:00.000Z', true],
  ['p_cat_20261231_k0076', 'scorpmemes', "Feliz 12 anos, Biro, nossa idosa mais amada", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/681b07b94c950ac90b4c', '2026-12-31T07:28:00.000Z', true],
  ['p_cat_20261231_k0077', 'scorpmemes', "Se não valorizar vai perder", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/3a7a14804d8a7ecf2b70', '2026-12-31T07:27:00.000Z', true],
  ['p_cat_20261231_k0078', 'scorpmemes', "Olha meu Papai Noel gigante", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/4e1eabd527dd96b7f8fa', '2026-12-31T07:26:00.000Z', true],
  ['p_cat_20261231_k0079', 'scorpmemes', "Esse seria meu sonho: Neymar", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/9f9df6f6c840a73c0c81', '2026-12-31T07:25:00.000Z', true],
  ['p_cat_20261231_k0080', 'scorpmemes', "Aproveita que eu tô brigado", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/bf01e64e80b6ad5ee6d7', '2026-12-31T07:24:00.000Z', true],
  ['p_cat_20261231_k0081', 'scorpmemes', "Achei que tinha gostado, mas me enganei", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/2c518bf37f8bbb3885a3', '2026-12-31T07:23:00.000Z', true],
  ['p_cat_20261231_k0082', 'scorpmemes', "Confusão na frente de casa", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a5fcf8102e42983ed9fe', '2026-12-31T07:22:00.000Z', true],
  ['p_cat_20261231_k0083', 'scorpbrasil', "O vídeo mais engraçado que já fiz", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/e75ca388a238a59bd8a1', '2026-12-31T07:21:00.000Z', true],
  ['p_cat_20261231_k0084', 'scorpmemes', "Volte aqui", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/7539be537db5f9f961a0', '2026-12-31T07:20:00.000Z', true],
  ['p_cat_20261231_k0085', 'scorpmemes', "Você foi preso em 2050", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/5813a619865463e09ceb', '2026-12-31T07:19:00.000Z', true],
  ['p_cat_20261231_k0086', 'scorpmemes', "Penalidade no laço", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c7c60f2cfc5c8c95065b', '2026-12-31T07:18:00.000Z', true],
  ['p_cat_20261231_k0087', 'scorpmemes', "Depois da oitava dose", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/9d1051365eee00c1281e', '2026-12-31T07:17:00.000Z', true],
  ['p_cat_20261231_k0088', 'scorpmemes', "Não me aguentei, gente", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a779096e148df4da5192', '2026-12-31T07:16:00.000Z', true],
  ['p_cat_20261231_k0089', 'scorpmemes', "Todo mundo tem um amigo assim", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/ef293a7a3272affb7abd', '2026-12-31T07:15:00.000Z', true],
  ['p_cat_20261231_k0090', 'scorpmemes', "É um quarto ou uma cadeia?", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/bab4b487072dcc03616f', '2026-12-31T07:14:00.000Z', true],
  ['p_cat_20261231_k0091', 'scorpmemes', "Meus bichinhos", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/e1fd73a6be718f99d225', '2026-12-31T07:13:00.000Z', true],
  ['p_cat_20261231_k0092', 'scorpmemes', "Triste demais", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/7f2b7fb876a4fbd84135', '2026-12-31T07:12:00.000Z', true],
  ['p_cat_20261231_k0093', 'scorpbrasil', "Dia das Mulheres: homenagem e luta", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/bb3dfa15cff6e33b5407', '2026-12-31T07:11:00.000Z', true],
  ['p_cat_20261231_k0094', 'scorpmemes', "Qual o placar do jogo?", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c81d54ba0ef627f52423', '2026-12-31T07:10:00.000Z', true],
  ['p_cat_20261231_k0095', 'scorpmemes', "Como proceder?", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/42cea158bc4c2026ffd8', '2026-12-31T07:09:00.000Z', true],
  ['p_cat_20261231_k0096', 'scorpmemes', "Acordar cedo ou dormir até tarde?", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/0df9e184449f1500f7a7', '2026-12-31T07:08:00.000Z', true],
  ['p_cat_20261231_k0097', 'scorpmemes', "Como abrir vários cadeados", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/69700cd9378584f9fc66', '2026-12-31T07:07:00.000Z', true],
  ['p_cat_20261231_k0098', 'scorpmemes', "Dingo Bell do Duo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c6806d8acd20452e673d', '2026-12-31T07:06:00.000Z', true],
  ['p_cat_20261231_k0099', 'scorpmemes', "Marshmallow crocante", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/ef2b9c7ad4406e2c34ea', '2026-12-31T07:05:00.000Z', true],
  ['p_cat_20261231_k0100', 'scorpmemes', "Os mortos-vivos no Halloween do circo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/620cf8686e0b19b62f54', '2026-12-31T07:04:00.000Z', true],
];
// v64+ lote 1000/5000 (31/12): 50 shortsOnly 480p.
const CATEGORY_SEED_POSTS_15 = [
  ['p_cat_20261231_k0101', 'scorpmemes', "Bica não dá paz nem na hora das necessidades", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/a5a2838a367457514462', '2026-12-31T09:13:00.000Z', true],
  ['p_cat_20261231_k0102', 'scorpmemes', "Uma mistura de amor e perrengue", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/c843e497e67627cb750e', '2026-12-31T09:12:00.000Z', true],
  ['p_cat_20261231_k0103', 'scorpbrasil', "Toda ligação eu fico assim", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/36569f8bab714ca06a6d', '2026-12-31T09:11:00.000Z', true],
  ['p_cat_20261231_k0104', 'scorpmemes', "E ainda querem namorar", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/e1e19412b77cc6b581bc', '2026-12-31T09:10:00.000Z', true],
  ['p_cat_20261231_k0105', 'scorpmemes', "A escuridão chegou", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/3afb4aa560d3a0f7278a', '2026-12-31T09:09:00.000Z', true],
  ['p_cat_20261231_k0106', 'scorpmemes', "Vocês usando IA não têm limites", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/bc39abeccefdfb3c0ab1', '2026-12-31T09:08:00.000Z', true],
  ['p_cat_20261231_k0107', 'scorpmemes', "Divulgando a música nova", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/ee055526d5d83f28be98', '2026-12-31T09:07:00.000Z', true],
  ['p_cat_20261231_k0108', 'scorpmemes', "Eu tentando dar conselhos motivacionais", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/e82255917eabab04cf6e', '2026-12-31T09:06:00.000Z', true],
  ['p_cat_20261231_k0109', 'scorpmemes', "Ele não aguentou e caiu na risada", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/ca6b5795f127768993fd', '2026-12-31T09:05:00.000Z', true],
  ['p_cat_20261231_k0110', 'scorpmemes', "Desse jeito", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/18bd5001e13e07ed96f2', '2026-12-31T09:04:00.000Z', true],
  ['p_cat_20261231_k0111', 'scorpmemes', "Meu marido tem 16 empregos", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/9485e2af0b9d0ce65c13', '2026-12-31T09:03:00.000Z', true],
  ['p_cat_20261231_k0112', 'scorpbrasil', "Aceitas?", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/5e7a9b542d4e020202df', '2026-12-31T09:02:00.000Z', true],
  ['p_cat_20261231_k0113', 'scorpmemes', "Já andou de motinha elétrica?", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/dedbf67166707d86e468', '2026-12-31T09:01:00.000Z', true],
  ['p_cat_20261231_k0114', 'scorpmemes', "Fazer o que, né?", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/e64432d6aadb09239b57', '2026-12-31T09:00:00.000Z', true],
  ['p_cat_20261231_k0115', 'scorpmemes', "Não é possível que só a minha mãe seja assim", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/050c9cbde56f7de18636', '2026-12-31T08:59:00.000Z', true],
  ['p_cat_20261231_k0116', 'scorpmemes', "Era só uma desculpa pra ela ir lá em casa", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/4db89c3a29143c751c17', '2026-12-31T08:58:00.000Z', true],
  ['p_cat_20261231_k0117', 'scorpmemes', "Homem-Aranha, um novo dia", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/785552b6d220f5d307aa', '2026-12-31T08:57:00.000Z', true],
  ['p_cat_20261231_k0118', 'scorpmemes', "O Duo cantando Dingo Bell de novo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/fb54d20b75486f62bda8', '2026-12-31T08:56:00.000Z', true],
  ['p_cat_20261231_k0119', 'scorpmemes', "Nós amamos", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/0e9fa9e196247b316028', '2026-12-31T08:55:00.000Z', true],
  ['p_cat_20261231_k0120', 'scorpmemes', "Dança do vaqueiro", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/399e40934df1bfcff981', '2026-12-31T08:54:00.000Z', true],
  ['p_cat_20261231_k0121', 'scorpmemes', "Eu torci, você torceu, nós torcemos", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/8ba7a8ca0d6f95251307', '2026-12-31T08:53:00.000Z', true],
  ['p_cat_20261231_k0122', 'scorpbrasil', "O vizinho sendo um querido", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/b234a0b66b9b30034db9', '2026-12-31T08:52:00.000Z', true],
  ['p_cat_20261231_k0123', 'scorpmemes', "Minha mãe é igual ao homem do meme", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/e729d6f489cb3c0fe46c', '2026-12-31T08:51:00.000Z', true],
  ['p_cat_20261231_k0124', 'scorpmemes', "Só o meu que veio assim?", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/9d02286b0ef17c6b6ff2', '2026-12-31T08:50:00.000Z', true],
  ['p_cat_20261231_k0125', 'scorpmemes', "Termina a piada, Bárbara", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/8e1982445d0eab024c4f', '2026-12-31T08:49:00.000Z', true],
  ['p_cat_20261231_k0126', 'scorpmemes', "O Avatar", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/5ccd7587b6cb94158a66', '2026-12-31T08:48:00.000Z', true],
  ['p_cat_20261231_k0127', 'scorpmemes', "Você é o advogado do seu amigo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/df3f07ef4d63c8a2f350', '2026-12-31T08:47:00.000Z', true],
  ['p_cat_20261231_k0128', 'scorpmemes', "E nem é meme", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/f7698589a2bf986edac4', '2026-12-31T08:46:00.000Z', true],
  ['p_cat_20261231_k0129', 'scorpmemes', "Elgato el erro", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/b4533355d500b5de2e41', '2026-12-31T08:45:00.000Z', true],
  ['p_cat_20261231_k0130', 'scorpmemes', "Momento viral do El Gato com a IA", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/aaa3eaabed2563e5d340', '2026-12-31T08:44:00.000Z', true],
  ['p_cat_20261231_k0131', 'scorpmemes', "Quem é marechal ? Perto da lenda", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/8b78885277649fe62296', '2026-12-31T08:43:00.000Z', true],
  ['p_cat_20261231_k0132', 'scorpmemes', "Reação hilária do El Gato ao vivo", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/946f2db6a0e71f540c4f', '2026-12-31T08:42:00.000Z', true],
  ['p_cat_20261231_k0133', 'scorpmemes', "El Gato reage e viraliza na live parte 2", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/6182976ff3508684ff47', '2026-12-31T08:41:00.000Z', true],
  ['p_cat_20261231_k0134', 'scorpmemes', "Momento viral do El Gato com a IA parte 2", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/5e4a9094c698d67b0604', '2026-12-31T08:40:00.000Z', true],
  ['p_cat_20261231_k0135', 'scorpbrasil', "Após 1 ano sem cantar 'Minha Cura', MC Cabelinho cantou no Rock In Ri", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/bf58b8c4434236058b6c', '2026-12-31T08:39:00.000Z', true],
  ['p_cat_20261231_k0136', 'scorpbrasil', "Ocupando o horário que era de Eliana no SBT, Celso Portiolli refaz ví", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/84e4877f7fc1246037b0', '2026-12-31T08:38:00.000Z', true],
  ['p_cat_20261231_k0137', 'scorpbrasil', "Nego do Borel levando um tapa na cara do filho do Otávio Mesquita", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/e61ae0ef1b3f276fe99d', '2026-12-31T08:37:00.000Z', true],
  ['p_cat_20261231_k0138', 'scorpbrasil', "Eu consegui, Brasiiiil!", 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/d277ce9ccd1d5f9fd586', '2026-12-31T08:36:00.000Z', true],
  ['p_cat_20261231_k0139', 'scorpbrasil', "Lucas Guimarães apareceu chorando nos stories e revelou que seu progr", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7709893105813720338.mp4', '2026-12-31T08:35:00.000Z', true],
  ['p_cat_20261231_k0140', 'scorpbrasil', "A jornada de “Duna” está chegando ao fim!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7717400295994690834.mp4', '2026-12-31T08:34:00.000Z', true],
  ['p_cat_20261231_k0141', 'scorpbrasil', "Tá pegando fogo, bicho!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7712526608787131655.mp4', '2026-12-31T08:33:00.000Z', true],
  ['p_cat_20261231_k0142', 'scorpbrasil', "Aquele-Que-Não-Deve-Ser-Nomeado acabou de ser citado!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7716989817917066514.mp4', '2026-12-31T08:32:00.000Z', true],
  ['p_cat_20261231_k0143', 'scorpbrasil', "A maior de todas! ‍ colocou todo mundo no clima natal", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7709323679309663509.mp4', '2026-12-31T08:31:00.000Z', true],
  ['p_cat_20261231_k0144', 'scorpesportes', "Renault kwid x fiat uno mille no arrancadão!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7717687319645506836.mp4', '2026-12-31T08:30:00.000Z', true],
  ['p_cat_20261231_k0145', 'scorpesportes', "Honda civic si x volkswagen golf gti mk4 no duelo dos 1000 metros do", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7717686477328583956.mp4', '2026-12-31T08:29:00.000Z', true],
  ['p_cat_20261231_k0146', 'scorpesportes', "Mg cyberster x porsche 718 spyder 2021: quem vence no 0 a 400 metros?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720767275992632594.mp4', '2026-12-31T08:28:00.000Z', true],
  ['p_cat_20261231_k0147', 'scorpesportes', "Carro elétrico não tem graça?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720693180772994305.mp4', '2026-12-31T08:27:00.000Z', true],
  ['p_cat_20261231_k0148', 'scorpesportes', "JÁ ANOTA AÍ! Escolha qual desses presentes seria uma boa pedid", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721753405596814599.mp4', '2026-12-31T08:26:00.000Z', true],
  ['p_cat_20261231_k0149', 'scorpesportes', "Está no ar: testamos o suv compacto mais potente do mercado!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719990821998677269.mp4', '2026-12-31T08:25:00.000Z', true],
  ['p_cat_20261231_k0150', 'scorpesportes', "0 a 100 km/h, 0 a 400 metros e 0 a 1000 metros com o novo porsche pan", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7717684828681833748.mp4', '2026-12-31T08:24:00.000Z', true],
];
// v64+ lote 1000/5000 (31/12): 50 shortsOnly 480p.
const CATEGORY_SEED_POSTS_16 = [
  ['p_cat_20261231_k0151', 'scorpbrasil', "A nova toyota hilux chegou!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7718418038390803719.mp4', '2026-12-31T09:16:00.000Z', true],
  ['p_cat_20261231_k0152', 'scorpbrasil', "Fiat argo x a partir de r$ 89.990!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7716958341037051143.mp4', '2026-12-31T09:15:00.000Z', true],
  ['p_cat_20261231_k0153', 'scorpbrasil', "Vai incomodar dolphin e ex2?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7714715424717376786.mp4', '2026-12-31T09:14:00.000Z', true],
  ['p_cat_20261231_k0154', 'scorpbrasil', "TÁ CHEGANDO A HORA! A nova geração da Toyota Hilux vai chegar às co", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7717088507021364487.mp4', '2026-12-31T09:13:00.000Z', true],
  ['p_cat_20261231_k0155', 'scorpbrasil', "O GWM Haval H9 ganha uma nova versão no Brasil", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7714041546932276500.mp4', '2026-12-31T09:12:00.000Z', true],
  ['p_cat_20261231_k0156', 'scorpbrasil', "Vídeo que bombou nas redes sociais", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7219746422680308997.mp4', '2026-12-31T09:11:00.000Z', true],
  ['p_cat_20261231_k0157', 'scorpbrasil', "Cena curiosa que viralizou no Brasil", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7219745150241606917.mp4', '2026-12-31T09:10:00.000Z', true],
  ['p_cat_20261231_k0158', 'scorpbrasil', "Registro viral que chamou atenção", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7219743264834964742.mp4', '2026-12-31T09:09:00.000Z', true],
  ['p_cat_20261231_k0159', 'scorpbrasil', "Momento inusitado bombando online", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7219738444132601094.mp4', '2026-12-31T09:08:00.000Z', true],
  ['p_cat_20261231_k0160', 'scorpbrasil', "Vídeo curioso que tomou a internet", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7219737785811488005.mp4', '2026-12-31T09:07:00.000Z', true],
  ['p_cat_20261231_k0161', 'scorpbrasil', "Vídeo viral bombando na internet parte 2", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7219490136533339397.mp4', '2026-12-31T09:06:00.000Z', true],
  ['p_cat_20261231_k0162', 'scorpbrasil', "Cena que viralizou nas redes parte 2", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7219730055730056454.mp4', '2026-12-31T09:05:00.000Z', true],
  ['p_cat_20261231_k0163', 'scorpbrasil', "Procurando um smartphone com câmeras de respeito?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724711367999065350.mp4', '2026-12-31T09:04:00.000Z', true],
  ['p_cat_20261231_k0164', 'scorpbrasil', "A Xiaomi está mesmo em declínio no mercado de celulares?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7716175337620589832.mp4', '2026-12-31T09:03:00.000Z', true],
  ['p_cat_20261231_k0165', 'scorpbrasil', "Trocou de celular e o backup do WhatsApp deu erro?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719639591459867922.mp4', '2026-12-31T09:02:00.000Z', true],
  ['p_cat_20261231_k0166', 'scorpbrasil', "Trocou de celular entre Android e iOS?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720381686332017938.mp4', '2026-12-31T09:01:00.000Z', true],
  ['p_cat_20261231_k0167', 'scorpbrasil', "Aquele 1% final do backup do WhatsApp parece durar uma eternidade, né", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7718896643000585492.mp4', '2026-12-31T09:00:00.000Z', true],
  ['p_cat_20261231_k0168', 'scorpbrasil', "Como essa BOLINHA consegue cair dentro do COPO?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7698423425013927188.mp4', '2026-12-31T08:59:00.000Z', true],
  ['p_cat_20261231_k0169', 'scorpbrasil', "Como fazer o SOM de PASSARINHO com APITO?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7696595119230766354.mp4', '2026-12-31T08:58:00.000Z', true],
  ['p_cat_20261231_k0170', 'scorpbrasil', "Squishy caseiro e baratinho!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7714043973060267285.mp4', '2026-12-31T08:57:00.000Z', true],
  ['p_cat_20261231_k0171', 'scorpbrasil', "Por que a cola ARALDITE vem em DOIS TUBOS?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7712201766841961749.mp4', '2026-12-31T08:56:00.000Z', true],
  ['p_cat_20261231_k0172', 'scorpbrasil', "Pes2018 pra Xbox bloqueado+ atualização 2024 , quem quiser adquirir s", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7341480820382764293.mp4', '2026-12-31T08:55:00.000Z', true],
  ['p_cat_20261231_k0173', 'scorpbrasil', "Aquele PvP frenético !!!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7304113750028700934.mp4', '2026-12-31T08:54:00.000Z', true],
  ['p_cat_20261231_k0174', 'scorpbrasil', "Vídeo que bombou nas redes sociais parte 3", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7301211869430238470.mp4', '2026-12-31T08:53:00.000Z', true],
  ['p_cat_20261231_k0175', 'scorpbrasil', "Astuto como uma raposa", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7579409828225879316.mp4', '2026-12-31T08:52:00.000Z', true],
  ['p_cat_20261231_k0176', 'scorpbrasil', "10 animais mais venenosos do planeta", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7579404284370914581.mp4', '2026-12-31T08:51:00.000Z', true],
  ['p_cat_20261231_k0177', 'scorpbrasil', "Como são os personagens de kung Fu panda na vida real", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7587001522475650324.mp4', '2026-12-31T08:50:00.000Z', true],
  ['p_cat_20261231_k0178', 'scorpbrasil', "Vc nunca vai me esquecer...!!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7613487327930846485.mp4', '2026-12-31T08:49:00.000Z', true],
  ['p_cat_20261231_k0179', 'scorpbrasil', "Eu passei nove meses na barriga de mainha sem falar com ninguém, vc a", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7613159432465403157.mp4', '2026-12-31T08:48:00.000Z', true],
  ['p_cat_20261231_k0180', 'scorpbrasil', "Hoje eu tô igual abelha se mim tratar bem tem mel,agora se mim estres", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7612792119782083860.mp4', '2026-12-31T08:47:00.000Z', true],
  ['p_cat_20261231_k0181', 'scorpbrasil', "Lá em casa faltou luz", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7592760577588546837.mp4', '2026-12-31T08:46:00.000Z', true],
  ['p_cat_20261231_k0182', 'scorpbrasil', "Pela manhã eu só preciso de duas coisas", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7596849585239117076.mp4', '2026-12-31T08:45:00.000Z', true],
  ['p_cat_20261231_k0183', 'scorpbrasil', "Quando min perguntam se na minha época eu recebia mesada", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7610558413415681301.mp4', '2026-12-31T08:44:00.000Z', true],
  ['p_cat_20261231_k0184', 'scorpbrasil', "Eu passei nove meses na barriga de mainha", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7609483092130008340.mp4', '2026-12-31T08:43:00.000Z', true],
  ['p_cat_20261231_k0185', 'scorpbrasil', "Felino travesso diverte todo mundo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7334691675157056774.mp4', '2026-12-31T08:42:00.000Z', true],
  ['p_cat_20261231_k0186', 'scorpbrasil', "Gatinho apronta e viraliza na internet", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7280902445583142149.mp4', '2026-12-31T08:41:00.000Z', true],
  ['p_cat_20261231_k0187', 'scorpbrasil', "Gato engraçado rouba a cena no vídeo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7283139512757128454.mp4', '2026-12-31T08:40:00.000Z', true],
  ['p_cat_20261231_k0188', 'scorpbrasil', "Gato fazendo graça para a câmera", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7291661621636779269.mp4', '2026-12-31T08:39:00.000Z', true],
  ['p_cat_20261231_k0189', 'scorpmemes', "Gatinho de IA dançando e viralizando", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7714263096847551766.mp4', '2026-12-31T08:38:00.000Z', true],
  ['p_cat_20261231_k0190', 'scorpmemes', "Gato feito por IA rouba a cena", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719985458113170691.mp4', '2026-12-31T08:37:00.000Z', true],
  ['p_cat_20261231_k0191', 'scorpmemes', "Gatinho virtual em aventura viral", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7712176066655276310.mp4', '2026-12-31T08:36:00.000Z', true],
  ['p_cat_20261231_k0192', 'scorpmemes', "El Gato: gatinho viral em ação", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7715906160963882262.mp4', '2026-12-31T08:35:00.000Z', true],
  ['p_cat_20261231_k0193', 'scorpmemes', "Gato de IA apronta na internet", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721410590127754518.mp4', '2026-12-31T08:34:00.000Z', true],
  ['p_cat_20261231_k0194', 'scorpmemes', "Gatinho animado conquista todo mundo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720341317494115606.mp4', '2026-12-31T08:33:00.000Z', true],
  ['p_cat_20261231_k0195', 'scorpmemes', "Felino de IA em momento engraçado", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721358527763090710.mp4', '2026-12-31T08:32:00.000Z', true],
  ['p_cat_20261231_k0196', 'scorpmemes', "Gatinho de IA dançando e viralizando parte 2", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7705881500448738568.mp4', '2026-12-31T08:31:00.000Z', true],
  ['p_cat_20261231_k0197', 'scorpmemes', "Gato feito por IA rouba a cena parte 2", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7707378135527853319.mp4', '2026-12-31T08:30:00.000Z', true],
  ['p_cat_20261231_k0198', 'scorpmemes', "Gatinho virtual em aventura viral parte 2", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7708975626778152199.mp4', '2026-12-31T08:29:00.000Z', true],
  ['p_cat_20261231_k0199', 'scorpmemes', "El Gato: gatinho viral em ação parte 2", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7711449806941523208.mp4', '2026-12-31T08:28:00.000Z', true],
  ['p_cat_20261231_k0200', 'scorpmemes', "Gato de IA apronta na internet parte 2", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7707759879099813138.mp4', '2026-12-31T08:27:00.000Z', true],
];
// v64+ lote 1000/5000 (31/12): 100 shortsOnly 480p.
const CATEGORY_SEED_POSTS_17 = [
  ['p_cat_20261231_k0201', 'scorpmemes', "Gatinho animado conquista todo mundo parte 2", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721382933633731848.mp4', '2026-12-31T09:16:00.000Z', true],
  ['p_cat_20261231_k0202', 'scorpesportes', "Sahara 300 sem chave no contato, ligando e desligando pelo relógio", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724384194578697480.mp4', '2026-12-31T09:15:00.000Z', true],
  ['p_cat_20261231_k0203', 'scorpesportes', "Cena que viralizou nas redes", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7676918191586544914.mp4', '2026-12-31T09:14:00.000Z', true],
  ['p_cat_20261231_k0204', 'scorpesportes', "Como estragar uma África Twin 0km", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7716608889076075794.mp4', '2026-12-31T09:13:00.000Z', true],
  ['p_cat_20261231_k0205', 'scorpesportes', "Concertando minha África Twin 0km", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7717334721063111943.mp4', '2026-12-31T09:12:00.000Z', true],
  ['p_cat_20261231_k0206', 'scorpesportes', "Momento que todo mundo está compartilhando", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7690783389191867668.mp4', '2026-12-31T09:11:00.000Z', true],
  ['p_cat_20261231_k0207', 'scorpesportes', "Já segue muito tropa Tava perdido na minha galeria esse vídeo d quan", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7681038261032062229.mp4', '2026-12-31T09:10:00.000Z', true],
  ['p_cat_20261231_k0208', 'scorpesportes', "Lembro como c fosse hj eu indo tirar minhas conquistas q são todas em", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7681040355315272981.mp4', '2026-12-31T09:09:00.000Z', true],
  ['p_cat_20261231_k0209', 'scorpesportes', "Today remapeada no modelo q o Ni neurose gosta", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7681105604777217300.mp4', '2026-12-31T09:08:00.000Z', true],
  ['p_cat_20261231_k0210', 'scorpesportes', "Acompanha aquela passado do Ni neurose", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7681379236371778837.mp4', '2026-12-31T09:07:00.000Z', true],
  ['p_cat_20261231_k0211', 'scorpesportes', "As mil são as melhores", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7716263219131714834.mp4', '2026-12-31T09:06:00.000Z', true],
  ['p_cat_20261231_k0212', 'scorpesportes', "Essa é a parte mais difícil ️", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7716321996354669842.mp4', '2026-12-31T09:05:00.000Z', true],
  ['p_cat_20261231_k0213', 'scorpesportes', "Chegamos galerinha divulguem meu perfil oficial aqui no TIK TOK", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7678023457963134228.mp4', '2026-12-31T09:04:00.000Z', true],
  ['p_cat_20261231_k0214', 'scorpbrasil', "Centopeia gigante venenosa", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/6899197245875408133.mp4', '2026-12-31T09:03:00.000Z', true],
  ['p_cat_20261231_k0215', 'scorpbrasil', "Baleias nadam ao redor de um barco", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7440193050640518456.mp4', '2026-12-31T09:02:00.000Z', true],
  ['p_cat_20261231_k0216', 'scorpbrasil', "Cutia Relaxa Após a Chuva na Floresta Amazônica – Registro Diurno em", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7611356809370307860.mp4', '2026-12-31T09:01:00.000Z', true],
  ['p_cat_20261231_k0217', 'scorpbrasil', "Dupla de Mutum-Cavalo em Momento de Harmonia na Natureza Amazônica", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7613899123690835220.mp4', '2026-12-31T09:00:00.000Z', true],
  ['p_cat_20261231_k0218', 'scorpbrasil', "Azulona (Tinamus tao) – Duas Belas Aves em uma Possível Disputa por P", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7707237063287966997.mp4', '2026-12-31T08:59:00.000Z', true],
  ['p_cat_20261231_k0219', 'scorpbrasil', "Caititu em Deslocamento na Floresta Amazônica ao Entardecer Captado p", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7602317299713969429.mp4', '2026-12-31T08:58:00.000Z', true],
  ['p_cat_20261231_k0220', 'scorpbrasil', "Queixadas se Divertem em um Barreiro Natural na Floresta Amazônica", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7707284646479875349.mp4', '2026-12-31T08:57:00.000Z', true],
  ['p_cat_20261231_k0221', 'scorpbrasil', "Amazônia Selvagem em Imagens Reais – Onça-Pintada é Flagrada à Esprei", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7716963970778664198.mp4', '2026-12-31T08:56:00.000Z', true],
  ['p_cat_20261231_k0222', 'scorpbrasil', "Veado-Roxo na Amazônia Uma Bela Fêmea Procurando Frutos na Floresta!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7707630036060228884.mp4', '2026-12-31T08:55:00.000Z', true],
  ['p_cat_20261231_k0223', 'scorpbrasil', "O Grupamento de Bombeiros Marítimo foi acionado na tarde desta quarta", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725184539697466632.mp4', '2026-12-31T08:54:00.000Z', true],
  ['p_cat_20261231_k0224', 'scorpbrasil', "Uma mulher grávida de cinco meses foi resgatada a manhã desta quarta", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725177943990734100.mp4', '2026-12-31T08:53:00.000Z', true],
  ['p_cat_20261231_k0225', 'scorpbrasil', "Um bueiro explodiu entre Copacabana e Leme, deixando moradores sem lu", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724717341312912647.mp4', '2026-12-31T08:52:00.000Z', true],
  ['p_cat_20261231_k0226', 'scorpbrasil', "O calor intenso em Salvador, com sensação térmica de 35 graus, obriga", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724879179149315349.mp4', '2026-12-31T08:51:00.000Z', true],
  ['p_cat_20261231_k0227', 'scorpbrasil', "Moradores do Tatuapé, na Zona Leste de São Paulo, foram surpreendidos", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724827251904220468.mp4', '2026-12-31T08:50:00.000Z', true],
  ['p_cat_20261231_k0228', 'scorpbrasil', "A torre da Igreja de São Gonçalo do Porto, um templo centenário tomba", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724849661898411285.mp4', '2026-12-31T08:49:00.000Z', true],
  ['p_cat_20261231_k0229', 'scorpbrasil', "Velocidade e inércia explicam incidente um vídeo que viralizou nas re", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724737948331166983.mp4', '2026-12-31T08:48:00.000Z', true],
  ['p_cat_20261231_k0230', 'scorpbrasil', "Kassab vai assumir ministério das cidades o presidente do psd, gilber", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724807301772758293.mp4', '2026-12-31T08:47:00.000Z', true],
  ['p_cat_20261231_k0231', 'scorpbrasil', "“QUALQUER PROJEÇÃO AGORA É CHUTE” O presidente do PSD, Gilberto Kassa", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724812958563372340.mp4', '2026-12-31T08:46:00.000Z', true],
  ['p_cat_20261231_k0232', 'scorpbrasil', "HÁ 18 NOMES CONFIRMADOS O presidente Lula (PT) afirmou neste sábado (", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7723637378262322439.mp4', '2026-12-31T08:45:00.000Z', true],
  ['p_cat_20261231_k0233', 'scorpbrasil', "ANÁLISE DE CAIO JUNQUEIRA O ministro Alexandre de Moraes decidiu não", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725276342115126534.mp4', '2026-12-31T08:44:00.000Z', true],
  ['p_cat_20261231_k0234', 'scorpbrasil', "LITTLE HAVANA: A notícia de um ataque dos EUA contra instalações mili", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724318101843692820.mp4', '2026-12-31T08:43:00.000Z', true],
  ['p_cat_20261231_k0235', 'scorpbrasil', "O ministro Alexandre de Moraes, do Supremo Tribunal Federal (STF), re", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725167780152102151.mp4', '2026-12-31T08:42:00.000Z', true],
  ['p_cat_20261231_k0236', 'scorpbrasil', "O palco da festa de posse do presidente Luiz Inácio Lula da Silva (PT", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725232309787495700.mp4', '2026-12-31T08:41:00.000Z', true],
  ['p_cat_20261231_k0237', 'scorpbrasil', "O presidente do Senado, Davi Alcolumbre, autorizou o aumento do auxíl", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724903523212676372.mp4', '2026-12-31T08:40:00.000Z', true],
  ['p_cat_20261231_k0238', 'scorpbrasil', "O ministro Alexandre de Moraes, do Supremo Tribunal Federal (STF), ne", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724755753222819080.mp4', '2026-12-31T08:39:00.000Z', true],
  ['p_cat_20261231_k0239', 'scorpbrasil', "Um avião militar do Equador caiu em uma área urbana de Cuenca nesta q", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725283511799696660.mp4', '2026-12-31T08:38:00.000Z', true],
  ['p_cat_20261231_k0240', 'scorpbrasil', "Imagens de câmeras de segurança de uma academia localizada nas proxim", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724696778410511636.mp4', '2026-12-31T08:37:00.000Z', true],
  ['p_cat_20261231_k0241', 'scorpbrasil', "A cheia do Rio Quaraí mobilizou uma operação de resgate em Barra do Q", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725256692073647367.mp4', '2026-12-31T08:36:00.000Z', true],
  ['p_cat_20261231_k0242', 'scorpbrasil', "Jeferson, um cão comunitário de pelagem caramelo, tem chamado a atenç", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725200200498777396.mp4', '2026-12-31T08:35:00.000Z', true],
  ['p_cat_20261231_k0243', 'scorpbrasil', "Um acidente envolvendo dois veículos foi registrado na tarde desta qu", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725209178813271303.mp4', '2026-12-31T08:34:00.000Z', true],
  ['p_cat_20261231_k0244', 'scorpbrasil', "Um acidente envolvendo uma caminhonete e um SUV Jaecoo causa congesti", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725214182345575688.mp4', '2026-12-31T08:33:00.000Z', true],
  ['p_cat_20261231_k0245', 'scorpbrasil', "Um Porsche Cayenne adaptado com pneus off-road e estrutura voltada pa", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725263460740713746.mp4', '2026-12-31T08:32:00.000Z', true],
  ['p_cat_20261231_k0246', 'scorpbrasil', "A movimentação de helicópteros chamou a atenção de moradores e turist", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725155780311256341.mp4', '2026-12-31T08:31:00.000Z', true],
  ['p_cat_20261231_k0247', 'scorpnoticias', "HERÓI DE FARDA | Um policial salvou um cachorro que estava se afogand", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721748698006293768.mp4', '2026-12-31T08:30:00.000Z', true],
  ['p_cat_20261231_k0248', 'scorpnoticias', "Um avião utilizado para fazer propaganda aérea caiu no mar, na zona s", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721728439878814996.mp4', '2026-12-31T08:29:00.000Z', true],
  ['p_cat_20261231_k0249', 'scorpnoticias', "Frequentadores de um parque de diversões viveram momentos de pânico a", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724699033540807937.mp4', '2026-12-31T08:28:00.000Z', true],
  ['p_cat_20261231_k0250', 'scorpnoticias', "Uma mulher foi agredida por seguranças de uma unidade de saúde após e", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722104318098246913.mp4', '2026-12-31T08:27:00.000Z', true],
  ['p_cat_20261231_k0251', 'scorpnoticias', "Uma idosa escapou por pouco de ser atingida pelo desabamento do muro", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721727495761890567.mp4', '2026-12-31T08:26:00.000Z', true],
  ['p_cat_20261231_k0252', 'scorpnoticias', "Cinco pessoas foram presas suspeitas de integrar uma quadrilha especi", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720622029090704646.mp4', '2026-12-31T08:25:00.000Z', true],
  ['p_cat_20261231_k0253', 'scorpnoticias', "Um homem passou por momentos de tensão ao descer de um toboágua e se", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724697021361229057.mp4', '2026-12-31T08:24:00.000Z', true],
  ['p_cat_20261231_k0254', 'scorpnoticias', "OPERAÇÃO RÉVEILLON A movimentação de fim de ano em direção à Baixada", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725182345732443410.mp4', '2026-12-31T08:23:00.000Z', true],
  ['p_cat_20261231_k0255', 'scorpnoticias', "REAÇÃO INTERNACIONAL Manifestantes foram às ruas de Madri, na Espanha", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725239465190444306.mp4', '2026-12-31T08:22:00.000Z', true],
  ['p_cat_20261231_k0256', 'scorpnoticias', "CAOS NA ZONA LESTE A região da Zona Leste de São Paulo está em estado", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724835761299803444.mp4', '2026-12-31T08:21:00.000Z', true],
  ['p_cat_20261231_k0257', 'scorpnoticias', "EM FRENTE À CASA BRANCA Manifestantes foram às ruas em frente à Casa", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724503156167691527.mp4', '2026-12-31T08:20:00.000Z', true],
  ['p_cat_20261231_k0258', 'scorpnoticias', "Tempestade provoca destruição, derruba torre de energia e destelha ca", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724878695403392274.mp4', '2026-12-31T08:19:00.000Z', true],
  ['p_cat_20261231_k0259', 'scorpnoticias', "TENSÃO INTERNACIONAL Cuba anuncia rompimento das relações diplomática", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724425917690580232.mp4', '2026-12-31T08:18:00.000Z', true],
  ['p_cat_20261231_k0260', 'scorpnoticias', "Moraes nega redução da pena de Bolsonaro pela Lei da Dosimetria Quer", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725235883363831047.mp4', '2026-12-31T08:17:00.000Z', true],
  ['p_cat_20261231_k0261', 'scorpnoticias', "Flagrante - Um motorista saiu com uma espada na mão após bater o carr", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725203851426450709.mp4', '2026-12-31T08:16:00.000Z', true],
  ['p_cat_20261231_k0262', 'scorpnoticias', "Passeio em grupo - Uma revoada de centenas de pássaros chamou a ate", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725215921194716436.mp4', '2026-12-31T08:15:00.000Z', true],
  ['p_cat_20261231_k0263', 'scorpnoticias', "Prêmio de R$ 1 bilhão - Um bolão organizado em Anápolis pelo empres", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725278533055941894.mp4', '2026-12-31T08:14:00.000Z', true],
  ['p_cat_20261231_k0264', 'scorpnoticias', "Na véspera do Ano-Novo - O palco que estava sendo montado para os sho", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725212889920949525.mp4', '2026-12-31T08:13:00.000Z', true],
  ['p_cat_20261231_k0265', 'scorpnoticias', "Calor - Familiares de pacientes internados na Santa Casa de Atibaia", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725168590546095412.mp4', '2026-12-31T08:12:00.000Z', true],
  ['p_cat_20261231_k0266', 'scorpbrasil', "Olha sor oque o datena faz após perde paciência Notícias JAJA", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7415955598828735749.mp4', '2026-12-31T08:11:00.000Z', true],
  ['p_cat_20261231_k0267', 'scorpbrasil', "Bom dia com Deus", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7415962193197354246.mp4', '2026-12-31T08:10:00.000Z', true],
  ['p_cat_20261231_k0268', 'scorpbrasil', "Bom dia Deus", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7415958167311404294.mp4', '2026-12-31T08:09:00.000Z', true],
  ['p_cat_20261231_k0269', 'scorpnoticias', "POLÊMICA | Uma perseguição pelas ruas de Carapicuíba, na Grande São P", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724441208369532166.mp4', '2026-12-31T08:08:00.000Z', true],
  ['p_cat_20261231_k0270', 'scorpnoticias', "Lembram dela? Thayane Smith, que ficou conhecida após abandonar o ami", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725182729859484946.mp4', '2026-12-31T08:07:00.000Z', true],
  ['p_cat_20261231_k0271', 'scorpnoticias', "Uma operação policial para localizar um atirador na Rodovia dos Imigr", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7723710031123811585.mp4', '2026-12-31T08:06:00.000Z', true],
  ['p_cat_20261231_k0272', 'scorpnoticias', "A polícia intensificou as buscas pelo atirador que fugiu para uma áre", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7723712449941081365.mp4', '2026-12-31T08:05:00.000Z', true],
  ['p_cat_20261231_k0273', 'scorpnoticias', "Foi muita loucura né gurizada", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7671090412907515144.mp4', '2026-12-31T08:04:00.000Z', true],
  ['p_cat_20261231_k0274', 'scorpnoticias', "Dois policiais da rocam ficam feridos em acidente com carro em canoas", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7699941652126846215.mp4', '2026-12-31T08:03:00.000Z', true],
  ['p_cat_20261231_k0275', 'scorpnoticias', "Ransportava aproximadamente 24 toneladas de vidro perdeu toda a carga", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7712861912463068434.mp4', '2026-12-31T08:02:00.000Z', true],
  ['p_cat_20261231_k0276', 'scorpnoticias', "Inacreditável a falta de atenção das pessoas no trânsito, espero que", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7694666547100699922.mp4', '2026-12-31T08:01:00.000Z', true],
  ['p_cat_20261231_k0277', 'scorpnoticias', "Dois homens ficam inconscientes após caírem em tanque de posto em são", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7697385651011931400.mp4', '2026-12-31T08:00:00.000Z', true],
  ['p_cat_20261231_k0278', 'scorpnoticias', "Meu Deus, toda semana tem chuva de granizo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7690041182474341650.mp4', '2026-12-31T07:59:00.000Z', true],
  ['p_cat_20261231_k0279', 'scorpnoticias', "Muitos raios durante o temporal deste sábado dia 26/09", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7690047496734903560.mp4', '2026-12-31T07:58:00.000Z', true],
  ['p_cat_20261231_k0280', 'scorpesportes', "O deyverson é fod ele ama demais!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7723750814958882049.mp4', '2026-12-31T07:57:00.000Z', true],
  ['p_cat_20261231_k0281', 'scorpesportes', "5 minutinhos até vai, né? O complicado é quando seu pai é o MAIOR LUT", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724833318113479956.mp4', '2026-12-31T07:56:00.000Z', true],
  ['p_cat_20261231_k0282', 'scorpesportes', "As últimas defesas do Diógenes pelo Santos", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725126848992054580.mp4', '2026-12-31T07:55:00.000Z', true],
  ['p_cat_20261231_k0283', 'scorpesportes', "AÍ SERIA LOUCURA! DEIXA O CARA DESCANSAR PÔ! : x/JPokket7928", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724736276208880917.mp4', '2026-12-31T07:54:00.000Z', true],
  ['p_cat_20261231_k0284', 'scorpesportes', "Adiciona aí na lista de sonhos: surfar com golfinhos!!! :", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724783366377180417.mp4', '2026-12-31T07:53:00.000Z', true],
  ['p_cat_20261231_k0285', 'scorpesportes', "MESSI OU CR7? Qual encontro com o foi mais marcante", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724539553758973185.mp4', '2026-12-31T07:52:00.000Z', true],
  ['p_cat_20261231_k0286', 'scorpesportes', "O BLOQUEIO TÁ EM DIA! Não é só levantar e atacar, tem que saber se", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724493125254647046.mp4', '2026-12-31T07:51:00.000Z', true],
  ['p_cat_20261231_k0287', 'scorpesportes', "O Deyverson é um figura!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724127373146213684.mp4', '2026-12-31T07:50:00.000Z', true],
  ['p_cat_20261231_k0288', 'scorpesportes', "Chegando a hora? Paddy Pimblett vê Charles do Bronx no fim da carreir", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724796678997314822.mp4', '2026-12-31T07:49:00.000Z', true],
  ['p_cat_20261231_k0289', 'scorpesportes', "Que fiquem as boas lembranças, o sorriso no rosto e a alegria de vive", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725163347276074292.mp4', '2026-12-31T07:48:00.000Z', true],
  ['p_cat_20261231_k0290', 'scorpesportes', "EM BUSCA DE PROTAGONISMO! Do Palmeiras ao Atlético-MG, passando pel", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724412742366448917.mp4', '2026-12-31T07:47:00.000Z', true],
  ['p_cat_20261231_k0291', 'scorpesportes', "O GG ENCONTROU UM GGG! Quem diria que um dia a gente veria Léo Sant", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724732690968218901.mp4', '2026-12-31T07:46:00.000Z', true],
  ['p_cat_20261231_k0292', 'scorpesportes', "Nas redes sociais, Alexandre Martins, prefeito de Búzios, explicou co", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724929540660677940.mp4', '2026-12-31T07:45:00.000Z', true],
  ['p_cat_20261231_k0293', 'scorpesportes', "ETERNO DIÓGENES! O paredão do Santos brilhou em campo no Brasileir", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725109858835451142.mp4', '2026-12-31T07:44:00.000Z', true],
  ['p_cat_20261231_k0294', 'scorpesportes', "2x Emerson Sheik no Jogo das Estrelas no Pacaembu!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724140819371887924.mp4', '2026-12-31T07:43:00.000Z', true],
  ['p_cat_20261231_k0295', 'scorpesportes', "O SONHO DE MUITOS JORNALISTAS! Grande momento de 2026!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7723730401423920405.mp4', '2026-12-31T07:42:00.000Z', true],
  ['p_cat_20261231_k0296', 'scorpesportes', "PROVA DE AMOR! Se liga no TAMANHO da tatuagem que o Raphinha fez co", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724821667834285313.mp4', '2026-12-31T07:41:00.000Z', true],
  ['p_cat_20261231_k0297', 'scorpesportes', "Aos 25 anos, Diógenes assumiu o posto de titular do Santos em 2026 e", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725092966984977672.mp4', '2026-12-31T07:40:00.000Z', true],
  ['p_cat_20261231_k0298', 'scorpesportes', "ESSA TÉCNICA AQUI É NOVA PRA MIM! Alguém sabe dizer se esse drible", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724800242922687752.mp4', '2026-12-31T07:39:00.000Z', true],
  ['p_cat_20261231_k0299', 'scorpesportes', "O barbeiro inverteu o jogo legal KKKKKKKKKKKK Não deu pro Ney nessa", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724466197596474676.mp4', '2026-12-31T07:38:00.000Z', true],
  ['p_cat_20261231_k0300', 'scorpesportes', "Diógenes sempre esteve pronto para abraçar as oportunidades. Sempre t", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725176653667650822.mp4', '2026-12-31T07:37:00.000Z', true],
];
// v64+ lote 1000/5000 (31/12): 45 shortsOnly 480p.
const CATEGORY_SEED_POSTS_18 = [
  ['p_cat_20261231_k0301', 'scorpesportes', "MELHOR DA HISTÓRIA X MELHOR DA ATUALIDADE dos times grandes do Rio", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724710047254678791.mp4', '2026-12-31T09:16:00.000Z', true],
  ['p_cat_20261231_k0302', 'scorpesportes', "O prefeito de Búzios, Alexandre Martins, questiona por que o barco nã", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725063464376470836.mp4', '2026-12-31T09:15:00.000Z', true],
  ['p_cat_20261231_k0303', 'scorpesportes', "Rodrigo Muniz, hoje atacante do Fulham, se formou na base do Flamengo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725235730292788488.mp4', '2026-12-31T09:14:00.000Z', true],
  ['p_cat_20261231_k0304', 'scorpesportes', "Pô, Ney... Parece minha avó tentando mostrar a orquídea nova do jardi", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7723333140290309394.mp4', '2026-12-31T09:13:00.000Z', true],
  ['p_cat_20261231_k0305', 'scorpesportes', "Quem é o melhor brasileiro de todos os tempos no MMA? Paddy Pimblett", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724798247641812244.mp4', '2026-12-31T09:12:00.000Z', true],
  ['p_cat_20261231_k0306', 'scorpesportes', "AQUELE AMIGO QUE TEM BATERIA SOCIAL BAIXA KKKKKKKKKKKKKKKKKKK Repro", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724792961933806869.mp4', '2026-12-31T09:11:00.000Z', true],
  ['p_cat_20261231_k0307', 'scorpesportes', "E O ESTÊVÃO? João Pedro falou sobre o momento do companheiro de equ", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725248337619782964.mp4', '2026-12-31T09:10:00.000Z', true],
  ['p_cat_20261231_k0308', 'scorpesportes', "Dia 75 de dezembro já, não me chamem pra mais nada!!!! :", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724777494401912085.mp4', '2026-12-31T09:09:00.000Z', true],
  ['p_cat_20261231_k0309', 'scorpesportes', "Foi num clássico SanSão que o Diógenes mostrou sua força. Entrou para", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725176986334727445.mp4', '2026-12-31T09:08:00.000Z', true],
  ['p_cat_20261231_k0310', 'scorpesportes', "Raphinha homenageou a esposa com uma tatuagem! :", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724840734590897428.mp4', '2026-12-31T09:07:00.000Z', true],
  ['p_cat_20261231_k0311', 'scorpesportes', "'não precisa fazer uma pose dessa!' :", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724521241276697857.mp4', '2026-12-31T09:06:00.000Z', true],
  ['p_cat_20261231_k0312', 'scorpesportes', "GÓMEZ É INCANSÁVEL! O capitão do Palmeiras tá de férias no Parag", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724801100083137844.mp4', '2026-12-31T09:05:00.000Z', true],
  ['p_cat_20261231_k0313', 'scorpcinema', "Então é Natal (até em Jumanji ) - 7 de janeiro no", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721852710554914068.mp4', '2026-12-31T09:04:00.000Z', true],
  ['p_cat_20261231_k0314', 'scorpcinema', "Já foram 4... //", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7105808335818984710.mp4', '2026-12-31T09:03:00.000Z', true],
  ['p_cat_20261231_k0315', 'scorpcinema', "A Geórgia e o Joe tem que ficar juntos na 2 temporada!! //", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7110389624479960325.mp4', '2026-12-31T09:02:00.000Z', true],
  ['p_cat_20261231_k0316', 'scorpcinema', "Tris lenda! //", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7100212699736313093.mp4', '2026-12-31T09:01:00.000Z', true],
  ['p_cat_20261231_k0317', 'scorpcinema', "Foi nessa cena que o Alec descobriu... //", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7112128972682530053.mp4', '2026-12-31T09:00:00.000Z', true],
  ['p_cat_20261231_k0318', 'scorpcinema', "Them >>>>>> // cadê o fandom de Shadowhunters?? //", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7102529982592847110.mp4', '2026-12-31T08:59:00.000Z', true],
  ['p_cat_20261231_k0319', 'scorpcinema', "A Geórgia sofreu tanto... //", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7115188242390977798.mp4', '2026-12-31T08:58:00.000Z', true],
  ['p_cat_20261231_k0320', 'scorpcinema', "Ele tem um donut e um sonho. Assista ao capítulo final dessa aventu", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721781825781222676.mp4', '2026-12-31T08:57:00.000Z', true],
  ['p_cat_20261231_k0321', 'scorpcinema', "He knows... //", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7107798134025145605.mp4', '2026-12-31T08:56:00.000Z', true],
  ['p_cat_20261231_k0322', 'scorpcinema', "Eles se conheceram de uma forma INUSITADA American Pie Girls Ru", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7632845562181602576.mp4', '2026-12-31T08:55:00.000Z', true],
  ['p_cat_20261231_k0323', 'scorpcinema', "Dicas rápidas de filmes para ver na netflix!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7712977722426789128.mp4', '2026-12-31T08:54:00.000Z', true],
  ['p_cat_20261231_k0324', 'scorpcinema', "Sou poliglota em Jumanji 7 de janeiro, exclusiv", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721772728621223189.mp4', '2026-12-31T08:53:00.000Z', true],
  ['p_cat_20261231_k0325', 'scorpcinema', "Uma das melhores séries do ano! Série de suspense excelente!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721138159509146888.mp4', '2026-12-31T08:52:00.000Z', true],
  ['p_cat_20261231_k0326', 'scorpcinema', "Sim, Jumanji entrou na trend Assista – 7 de janei", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721762197818395924.mp4', '2026-12-31T08:51:00.000Z', true],
  ['p_cat_20261231_k0327', 'scorpcinema', "Novo filme de suspense da netflix", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7695174714007817479.mp4', '2026-12-31T08:50:00.000Z', true],
  ['p_cat_20261231_k0328', 'scorpcinema', "O verdadeira poder não grita! Simplesmente, resolve. Green Book", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7623580715501833488.mp4', '2026-12-31T08:49:00.000Z', true],
  ['p_cat_20261231_k0329', 'scorpcinema', "Por trás de um grande Batman, sempre esteve um grande Alfred. Desca", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7714403957703068949.mp4', '2026-12-31T08:48:00.000Z', true],
  ['p_cat_20261231_k0330', 'scorpcinema', "Uma das séries mais assistidas da netflix!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7694424239243332882.mp4', '2026-12-31T08:47:00.000Z', true],
  ['p_cat_20261231_k0331', 'scorpcinema', "Já perceberam que onde tem confusão, o Delano tá", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7713624016631713030.mp4', '2026-12-31T08:46:00.000Z', true],
  ['p_cat_20261231_k0332', 'scorpcinema', "Eles se tornaram um sucesso por causa de um garotinho… Fome de po", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7624324390271913217.mp4', '2026-12-31T08:45:00.000Z', true],
  ['p_cat_20261231_k0333', 'scorpcinema', "Você acha que já viu tudo? Se você não viu A Inventora: À Procura de", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7714080005159996673.mp4', '2026-12-31T08:44:00.000Z', true],
  ['p_cat_20261231_k0334', 'scorpcinema', "“Não tenha medo de fugir. Tenha medo de ficar.” 911 Disney+", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7656198743779331344.mp4', '2026-12-31T08:43:00.000Z', true],
  ['p_cat_20261231_k0335', 'scorpcinema', "Série sensacional que merece ser conhecida! Quem já viu essa?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7707037615756954887.mp4', '2026-12-31T08:42:00.000Z', true],
  ['p_cat_20261231_k0336', 'scorpcinema', "Dunk e Egg estão de volta. E eles vão longe... A segunda temporada d", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7717707495799639304.mp4', '2026-12-31T08:41:00.000Z', true],
  ['p_cat_20261231_k0337', 'scorpcinema', "A depressão não poderia ter sido melhor explicada ‍ Cha Cha Real", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7667702150692146433.mp4', '2026-12-31T08:40:00.000Z', true],
  ['p_cat_20261231_k0338', 'scorpcinema', "Filmes escondidos na netflix", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7717826525629828360.mp4', '2026-12-31T08:39:00.000Z', true],
  ['p_cat_20261231_k0339', 'scorpgames', "Assim que nós acordamos eu gravei esse vídeo, mds!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7617206421356121365.mp4', '2026-12-31T08:38:00.000Z', true],
  ['p_cat_20261231_k0340', 'scorpgames', "Explore o Fim de Ano Frifas: Nova Alvorada! Conquiste o Castelo de Ge", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719522990404209940.mp4', '2026-12-31T08:37:00.000Z', true],
  ['p_cat_20261231_k0341', 'scorpgames', "MEU AMIGO COPIANDO BEN10 KKKKKK Ainda dá tempo de garantir seu conjun", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7718134180877520129.mp4', '2026-12-31T08:36:00.000Z', true],
  ['p_cat_20261231_k0342', 'scorpgames', "Eu me fazendo de desentendido", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7718123404053843220.mp4', '2026-12-31T08:35:00.000Z', true],
  ['p_cat_20261231_k0343', 'scorpgames', "FUI PRO X1 CONTRA ELA USANDO O realme 14 5G A 120FPS", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7513320668759362822.mp4', '2026-12-31T08:34:00.000Z', true],
  ['p_cat_20261231_k0344', 'scorpgames', "Minha roupa de natal tá pronta: ben10, ben10 de fogo e ben10 alienige", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7718125248960318741.mp4', '2026-12-31T08:33:00.000Z', true],
  ['p_cat_20261231_k0345', 'scorpgames', "Seja qual for a sua estratégia, o importante é que vai tá no drip com", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7718984504697802002.mp4', '2026-12-31T08:32:00.000Z', true],
];
// v64+ lote 1000/5000 (31/12): 339 shortsOnly 480p.
const CATEGORY_SEED_POSTS_19 = [
  ['p_cat_20261231_k0346', 'scorpmusica', "Faz sentido?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7679209987385691412.mp4', '2026-12-31T09:21:00.000Z', true],
  ['p_cat_20261231_k0347', 'scorpmusica', "Vcs que estavam na porta do camarim sabiam de tudo???? EU NÃO VOU PER", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725164933222010120.mp4', '2026-12-31T09:20:00.000Z', true],
  ['p_cat_20261231_k0348', 'scorpmusica', "2027 SÓ TRAPPPP", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722247483111329032.mp4', '2026-12-31T09:19:00.000Z', true],
  ['p_cat_20261231_k0349', 'scorpmusica', "Felipe Amorim dançando Buggy", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724762938631802119.mp4', '2026-12-31T09:18:00.000Z', true],
  ['p_cat_20261231_k0350', 'scorpmusica', "Filipe Ret no ritmo do trap", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719276833056820500.mp4', '2026-12-31T09:17:00.000Z', true],
  ['p_cat_20261231_k0351', 'scorpmusica', "Lá no meu barraco eu faço assim!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7691320880848276757.mp4', '2026-12-31T09:16:00.000Z', true],
  ['p_cat_20261231_k0352', 'scorpbrasil', "Ready for Max Brasil Potter Brasil", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720070820567043349.mp4', '2026-12-31T09:15:00.000Z', true],
  ['p_cat_20261231_k0353', 'scorpmusica', "Pronto, agora vocês não tem mais desculpas pra aprender a coreografia", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720300692740525318.mp4', '2026-12-31T09:14:00.000Z', true],
  ['p_cat_20261231_k0354', 'scorpmusica', "Vai tomaaando! Já fizeram a trend da latinha?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7705877940738788626.mp4', '2026-12-31T09:13:00.000Z', true],
  ['p_cat_20261231_k0355', 'scorpmusica', "Foi lá, agiu na emoção, no conto do vilão", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7712867150524108053.mp4', '2026-12-31T09:12:00.000Z', true],
  ['p_cat_20261231_k0356', 'scorpmusica', "Michele Andrade dançando Raba Gigante", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7723678000750857480.mp4', '2026-12-31T09:11:00.000Z', true],
  ['p_cat_20261231_k0357', 'scorpmusica', "TIC TIC LIVE IN KOREA ( ³)︎ love uuuuu girls ️", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7712884930954661140.mp4', '2026-12-31T09:10:00.000Z', true],
  ['p_cat_20261231_k0358', 'scorpmusica', "Viciados em bater coxa", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720348737947700487.mp4', '2026-12-31T09:09:00.000Z', true],
  ['p_cat_20261231_k0359', 'scorpmusica', "SAIU!!! SARREI tá na área ️‍ Disponível em todas as plataformas dig", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7704842360852712724.mp4', '2026-12-31T09:08:00.000Z', true],
  ['p_cat_20261231_k0360', 'scorpbrasil', "Eu me declarando e a Scor vindo raivosa depois hahaha", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722605031878446343.mp4', '2026-12-31T09:07:00.000Z', true],
  ['p_cat_20261231_k0361', 'scorpmusica', "Já criaram o grupo no wpp com os amigos de vocês? quero ver todo m", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719534911165680917.mp4', '2026-12-31T09:06:00.000Z', true],
  ['p_cat_20261231_k0362', 'scorpmusica', "Sal Grosso em Salvador", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7679630080783469842.mp4', '2026-12-31T09:05:00.000Z', true],
  ['p_cat_20261231_k0363', 'scorpmusica', "Trap pesado com Chefin", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724371175912049927.mp4', '2026-12-31T09:04:00.000Z', true],
  ['p_cat_20261231_k0364', 'scorpmusica', "O Buggy tá rodando nas praias do Nordeste ️", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724064089328209170.mp4', '2026-12-31T09:03:00.000Z', true],
  ['p_cat_20261231_k0365', 'scorpmusica', "Luan Pereira no sertanejo que tá bombando", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724147268911254804.mp4', '2026-12-31T09:02:00.000Z', true],
  ['p_cat_20261231_k0366', 'scorpmusica', "Sai da frente que eu ativei a Bi Festinha! Ouça agora em todas as", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7704848120806460690.mp4', '2026-12-31T09:01:00.000Z', true],
  ['p_cat_20261231_k0367', 'scorpmusica', "Deu certo kkkk quem tava na live ?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724832591181860114.mp4', '2026-12-31T09:00:00.000Z', true],
  ['p_cat_20261231_k0368', 'scorpmusica', "Paraaan, sou tímida", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724346055072156946.mp4', '2026-12-31T08:59:00.000Z', true],
  ['p_cat_20261231_k0369', 'scorpmusica', "Funk bombando com Pabllo Vittar", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7713223456581520661.mp4', '2026-12-31T08:58:00.000Z', true],
  ['p_cat_20261231_k0370', 'scorpmusica', "Pedro Sampaio dançando BATE COXA", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719565193260371208.mp4', '2026-12-31T08:57:00.000Z', true],
  ['p_cat_20261231_k0371', 'scorpmusica', "De relíquia eu entendo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7716620064924929300.mp4', '2026-12-31T08:56:00.000Z', true],
  ['p_cat_20261231_k0372', 'scorpbrasil', "O meu namorado entregando tudo pra me ajudar com o biscoito", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720428379178077447.mp4', '2026-12-31T08:55:00.000Z', true],
  ['p_cat_20261231_k0373', 'scorpmusica', "Bora que amanhã às 21h o Conexão de Verão vai ser liberado em todas a", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722191415010233608.mp4', '2026-12-31T08:54:00.000Z', true],
  ['p_cat_20261231_k0374', 'scorpmusica', "Já aprenderam essa?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7674441694183525640.mp4', '2026-12-31T08:53:00.000Z', true],
  ['p_cat_20261231_k0375', 'scorpmusica', "Chefin soltando a rima", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719004265896873223.mp4', '2026-12-31T08:52:00.000Z', true],
  ['p_cat_20261231_k0376', 'scorpmusica', "Cê tá precisando de pause amor", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724952041193360648.mp4', '2026-12-31T08:51:00.000Z', true],
  ['p_cat_20261231_k0377', 'scorpmusica', "Som de trap com Filipe Ret", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719226522413927700.mp4', '2026-12-31T08:50:00.000Z', true],
  ['p_cat_20261231_k0378', 'scorpbrasil', "Com Ehlke na época tinham achado eu mto alea", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7711018538143829269.mp4', '2026-12-31T08:49:00.000Z', true],
  ['p_cat_20261231_k0379', 'scorpmusica', "Pode beijar na boca? vídeo oficial de “SÍRVEME” out now", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7687019405976325397.mp4', '2026-12-31T08:48:00.000Z', true],
  ['p_cat_20261231_k0380', 'scorpmusica', "10 Abril BH Gravação Buteco 3 Festival", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7706939929225432328.mp4', '2026-12-31T08:47:00.000Z', true],
  ['p_cat_20261231_k0381', 'scorpmusica', "Que trio pancada ein? combinou? JVILA", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724756823063989525.mp4', '2026-12-31T08:46:00.000Z', true],
  ['p_cat_20261231_k0382', 'scorpmusica', "Eu só queria o copo ‍️", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7707358739648515335.mp4', '2026-12-31T08:45:00.000Z', true],
  ['p_cat_20261231_k0383', 'scorpmusica', "RESENHA DOS AMIGOS 081 NO AR", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722192532561562881.mp4', '2026-12-31T08:44:00.000Z', true],
  ['p_cat_20261231_k0384', 'scorpmusica', "Aaaah o verão", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724374369492847890.mp4', '2026-12-31T08:43:00.000Z', true],
  ['p_cat_20261231_k0385', 'scorpmusica', "Te amo jão ︎", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7710828529264364821.mp4', '2026-12-31T08:42:00.000Z', true],
  ['p_cat_20261231_k0386', 'scorpmusica', "Eu e meus honters ️", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719663296084823316.mp4', '2026-12-31T08:41:00.000Z', true],
  ['p_cat_20261231_k0387', 'scorpbrasil', "Outro ângulo agora hihihi", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720048760901946642.mp4', '2026-12-31T08:40:00.000Z', true],
  ['p_cat_20261231_k0388', 'scorpmusica', "Sertanejo sofrência com Ana Castela", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719726033309617416.mp4', '2026-12-31T08:39:00.000Z', true],
  ['p_cat_20261231_k0389', 'scorpmusica', "Treinamento do bumbum ️‍", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7677227683193081108.mp4', '2026-12-31T08:38:00.000Z', true],
  ['p_cat_20261231_k0390', 'scorpmusica', "Vamo fazer do Buggy o point do Amor? ️", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722918918750522632.mp4', '2026-12-31T08:37:00.000Z', true],
  ['p_cat_20261231_k0391', 'scorpmusica', "Prepara que essa é pancada!!! ️", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7707739300581887240.mp4', '2026-12-31T08:36:00.000Z', true],
  ['p_cat_20261231_k0392', 'scorpmusica', "L7nnon dançando Silent Warning", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7713304822841232661.mp4', '2026-12-31T08:35:00.000Z', true],
  ['p_cat_20261231_k0393', 'scorpmusica', "Natanzinho sentindo a paz desse lugar kakakaka ‍️ É o homemmmm viu", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7715575585036078388.mp4', '2026-12-31T08:34:00.000Z', true],
  ['p_cat_20261231_k0394', 'scorpmusica', "Entrei na trend", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7709239351661645062.mp4', '2026-12-31T08:33:00.000Z', true],
  ['p_cat_20261231_k0395', 'scorpmusica', "RESENHA DOS AMIGOS VERÃO ️️ agro play", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719546523691928884.mp4', '2026-12-31T08:32:00.000Z', true],
  ['p_cat_20261231_k0396', 'scorpmusica', "Michele Andrade no forró que tá bombando", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7723704070451612946.mp4', '2026-12-31T08:31:00.000Z', true],
  ['p_cat_20261231_k0397', 'scorpmusica', "Crime sempre vencendo por aqui…", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7715835357840837908.mp4', '2026-12-31T08:30:00.000Z', true],
  ['p_cat_20261231_k0398', 'scorpmusica', "Nessas férias, quero ver o Modo Prime batendo forte no som de vocês!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719939782876368129.mp4', '2026-12-31T08:29:00.000Z', true],
  ['p_cat_20261231_k0399', 'scorpmusica', "Um sem juízo e o outro sem limites", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720702233251302674.mp4', '2026-12-31T08:28:00.000Z', true],
  ['p_cat_20261231_k0400', 'scorpmusica', "Ana Castela cantando ao vivo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7723724333406899463.mp4', '2026-12-31T08:27:00.000Z', true],
  ['p_cat_20261231_k0401', 'scorpmusica', "Abre Caminho", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7692085187869461780.mp4', '2026-12-31T08:26:00.000Z', true],
  ['p_cat_20261231_k0402', 'scorpmusica', "Felipe Amorim no forró que tá bombando", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724127885056822535.mp4', '2026-12-31T08:25:00.000Z', true],
  ['p_cat_20261231_k0403', 'scorpmusica', "Filipe Ret dominando a cena", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722485826298400001.mp4', '2026-12-31T08:24:00.000Z', true],
  ['p_cat_20261231_k0404', 'scorpmusica', "Vai me chamando amor", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7672030589809151252.mp4', '2026-12-31T08:23:00.000Z', true],
  ['p_cat_20261231_k0405', 'scorpmusica', "Gusttavo Lima dançando Bala Alojada", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7711393484644568327.mp4', '2026-12-31T08:22:00.000Z', true],
  ['p_cat_20261231_k0406', 'scorpmusica', "É ISSO QUE AS BB QUER️", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720719435790617862.mp4', '2026-12-31T08:21:00.000Z', true],
  ['p_cat_20261231_k0407', 'scorpbrasil', "Demorei pra perceber q tinham 2 gatos nesse vídeo kkkkkk FELIZ NATAL", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7723019297127255348.mp4', '2026-12-31T08:20:00.000Z', true],
  ['p_cat_20261231_k0408', 'scorpmusica', "Quem será que ganhou?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7723398683009600788.mp4', '2026-12-31T08:19:00.000Z', true],
  ['p_cat_20261231_k0409', 'scorpmusica', "Qual sabor vcs vão querer? ️", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721147833818090770.mp4', '2026-12-31T08:18:00.000Z', true],
  ['p_cat_20261231_k0410', 'scorpmusica', "MC J Mito no ritmo do funk", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724956502552841473.mp4', '2026-12-31T08:17:00.000Z', true],
  ['p_cat_20261231_k0411', 'scorpmusica', "De todas você é o pior vício resenha 011 no ar", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7712494738116562197.mp4', '2026-12-31T08:16:00.000Z', true],
  ['p_cat_20261231_k0412', 'scorpmusica', "Clima tropicaaal", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724827935152147713.mp4', '2026-12-31T08:15:00.000Z', true],
  ['p_cat_20261231_k0413', 'scorpmusica', "BADDD GOOOOD", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7709495792960294164.mp4', '2026-12-31T08:14:00.000Z', true],
  ['p_cat_20261231_k0414', 'scorpmusica', "Atendendo a pedidos lancei essa pra balançar o C* ️", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7712922058711190790.mp4', '2026-12-31T08:13:00.000Z', true],
  ['p_cat_20261231_k0415', 'scorpbrasil', "Aquele olho tranformers que não decide a cor dele kkkk", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721534323370855698.mp4', '2026-12-31T08:12:00.000Z', true],
  ['p_cat_20261231_k0416', 'scorpmusica', "KROPF Guedez Gomes", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725130541569199378.mp4', '2026-12-31T08:11:00.000Z', true],
  ['p_cat_20261231_k0417', 'scorpmusica', "Filipe Ret no som do momento", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721911768527768833.mp4', '2026-12-31T08:10:00.000Z', true],
  ['p_cat_20261231_k0418', 'scorpmusica', "Não tem conversa! Essa é pancada !!! ️", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7701362568731921682.mp4', '2026-12-31T08:09:00.000Z', true],
  ['p_cat_20261231_k0419', 'scorpmusica', "Cena de cinema", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724146524032109830.mp4', '2026-12-31T08:08:00.000Z', true],
  ['p_cat_20261231_k0420', 'scorpbrasil', "To em replay eterno nesse vídeo, mt satisfatório ‍ // procurei mt a", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7711805801253326100.mp4', '2026-12-31T08:07:00.000Z', true],
  ['p_cat_20261231_k0421', 'scorpmusica', "Pq você sempre se atrasa?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7709717064201604373.mp4', '2026-12-31T08:06:00.000Z', true],
  ['p_cat_20261231_k0422', 'scorpmusica', "Olha quem apareceu do nada kkk", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724463342387055880.mp4', '2026-12-31T08:05:00.000Z', true],
  ['p_cat_20261231_k0423', 'scorpmusica', "Se é pra causar onda eu causo tsunami ‍️", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724404651327638792.mp4', '2026-12-31T08:04:00.000Z', true],
  ['p_cat_20261231_k0424', 'scorpmusica', "Somos todos marshers", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7718066150051024135.mp4', '2026-12-31T08:03:00.000Z', true],
  ['p_cat_20261231_k0425', 'scorpmusica', "Não queriam MC POCAHONTAS? Pois tomaaa", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7718169979723500820.mp4', '2026-12-31T08:02:00.000Z', true],
  ['p_cat_20261231_k0426', 'scorpbrasil', "Eu precisava tentar isso kakakak", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720012196528360712.mp4', '2026-12-31T08:01:00.000Z', true],
  ['p_cat_20261231_k0427', 'scorpmusica', "Ativou o Modo Prime, pode atualizar o placar!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719566475568221460.mp4', '2026-12-31T08:00:00.000Z', true],
  ['p_cat_20261231_k0428', 'scorpmusica', "Você já sabe quem chegou…", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7677028509377776916.mp4', '2026-12-31T07:59:00.000Z', true],
  ['p_cat_20261231_k0429', 'scorpmusica', "JANEIRO 2027", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722971442748427527.mp4', '2026-12-31T07:58:00.000Z', true],
  ['p_cat_20261231_k0430', 'scorpmusica', "Tá todo mundo no modo Buggy em uma praia do Nordeste?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724429718446951687.mp4', '2026-12-31T07:57:00.000Z', true],
  ['p_cat_20261231_k0431', 'scorpmusica', "Filipe Ret no som do momento parte 2", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720778038841003284.mp4', '2026-12-31T07:56:00.000Z', true],
  ['p_cat_20261231_k0432', 'scorpmusica', "Dale sírveme!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7687344670464167189.mp4', '2026-12-31T07:55:00.000Z', true],
  ['p_cat_20261231_k0433', 'scorpmusica', "Seu rosto é perfeito sem nenhum retoque… ️", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7702461124293266696.mp4', '2026-12-31T07:54:00.000Z', true],
  ['p_cat_20261231_k0434', 'scorpbrasil', "Jade Picon na dancinha que tá bombando", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7706712678659575048.mp4', '2026-12-31T07:53:00.000Z', true],
  ['p_cat_20261231_k0435', 'scorpmusica', "Ana Castela no ritmo do agronejo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724934652624063745.mp4', '2026-12-31T07:52:00.000Z', true],
  ['p_cat_20261231_k0436', 'scorpmusica', "Chefin no ritmo do trap", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7711885246635035911.mp4', '2026-12-31T07:51:00.000Z', true],
  ['p_cat_20261231_k0437', 'scorpmusica', "Filipe Ret no som do momento parte 3", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722099040837487878.mp4', '2026-12-31T07:50:00.000Z', true],
  ['p_cat_20261231_k0438', 'scorpmusica', "Ele vem todo sistemático!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7711855183621295380.mp4', '2026-12-31T07:49:00.000Z', true],
  ['p_cat_20261231_k0439', 'scorpmusica', "Gusttavo Lima no sertanejo que tá bombando", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7698432155168591112.mp4', '2026-12-31T07:48:00.000Z', true],
  ['p_cat_20261231_k0440', 'scorpmusica', "ANSIOSO NÃO, ALÉEEEEMMMMMMMM kakakakkaa", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722584444892220678.mp4', '2026-12-31T07:47:00.000Z', true],
  ['p_cat_20261231_k0441', 'scorpmusica', "Petição pra lançar essa completa tbm - POSSESSIVO _", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724114665109802261.mp4', '2026-12-31T07:46:00.000Z', true],
  ['p_cat_20261231_k0442', 'scorpmusica', "Eu jurei que não ia beber", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7707502254357695764.mp4', '2026-12-31T07:45:00.000Z', true],
  ['p_cat_20261231_k0443', 'scorpmusica', "Paradin, de cantin, posturadão", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7716717041285139732.mp4', '2026-12-31T07:44:00.000Z', true],
  ['p_cat_20261231_k0444', 'scorpmusica', "Passada creeee", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7723698486121712914.mp4', '2026-12-31T07:43:00.000Z', true],
  ['p_cat_20261231_k0445', 'scorpmusica', "Funk bombando com Pocah", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7718245719013920007.mp4', '2026-12-31T07:42:00.000Z', true],
  ['p_cat_20261231_k0446', 'scorpbrasil', "Vanessa Lopes dançando Gênio", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720332369185590546.mp4', '2026-12-31T07:41:00.000Z', true],
  ['p_cat_20261231_k0447', 'scorpmusica', "Que energia, meu Recife! Foi lindo ver essa multidão cantando Devagar", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724424765036956949.mp4', '2026-12-31T07:40:00.000Z', true],
  ['p_cat_20261231_k0448', 'scorpmusica', "A Bahia me chamou, eu tô é DENTRO! LÁ ELE, MIL VEZES. Boraaa meus ami", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720744752341077269.mp4', '2026-12-31T07:39:00.000Z', true],
  ['p_cat_20261231_k0449', 'scorpmusica', "Este ano a Grande Rio escolheu falar sobre fé, ancestralidade, retorn", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7682513837341297938.mp4', '2026-12-31T07:38:00.000Z', true],
  ['p_cat_20261231_k0450', 'scorpmusica', "Salgadinha de Mar, molhadinha de Ah… ‍", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7723623895542041864.mp4', '2026-12-31T07:37:00.000Z', true],
  ['p_cat_20261231_k0451', 'scorpmusica', "Filipe Ret no som do momento parte 4", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719658420390858004.mp4', '2026-12-31T07:36:00.000Z', true],
  ['p_cat_20261231_k0452', 'scorpmusica', "Funk bombando com Gloria Groove", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7689510530469399828.mp4', '2026-12-31T07:35:00.000Z', true],
  ['p_cat_20261231_k0453', 'scorpmusica', "Sexxxtou, BB!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7699862539533896978.mp4', '2026-12-31T07:34:00.000Z', true],
  ['p_cat_20261231_k0454', 'scorpmusica', "6 anos atrás", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7701190341323410709.mp4', '2026-12-31T07:33:00.000Z', true],
  ['p_cat_20261231_k0455', 'scorpmusica', "Quem tá viciado nisso aqui? ‍", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724146005909818644.mp4', '2026-12-31T07:32:00.000Z', true],
  ['p_cat_20261231_k0456', 'scorpbrasil', "Summer is calling!! ️", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7710000949519043860.mp4', '2026-12-31T07:31:00.000Z', true],
  ['p_cat_20261231_k0457', 'scorpmusica', "Nem avisou, só chegou… TÁ CERTO ISSO?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725165027031813384.mp4', '2026-12-31T07:30:00.000Z', true],
  ['p_cat_20261231_k0458', 'scorpmusica', "Pabllo Vittar soltando o grave", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722901809957801223.mp4', '2026-12-31T07:29:00.000Z', true],
  ['p_cat_20261231_k0459', 'scorpmusica', "Preparem o repertório, aumentem o volume e bora virar o ano no MODO P", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724081355570547969.mp4', '2026-12-31T07:28:00.000Z', true],
  ['p_cat_20261231_k0460', 'scorpmusica', "Rapaz, dividir o palco com meu irmão Safadão é sempre bom demais! Tem", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7718941489325231381.mp4', '2026-12-31T07:27:00.000Z', true],
  ['p_cat_20261231_k0461', 'scorpmusica', "Modão com Ana Castela", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7718122753659817224.mp4', '2026-12-31T07:26:00.000Z', true],
  ['p_cat_20261231_k0462', 'scorpmusica', "Sal grosso no Rock The Mountain", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7703019722937437492.mp4', '2026-12-31T07:25:00.000Z', true],
  ['p_cat_20261231_k0463', 'scorpmusica', "Som de trap com Chefin", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724125623999909126.mp4', '2026-12-31T07:24:00.000Z', true],
  ['p_cat_20261231_k0464', 'scorpmusica', "Forró arretado com Felipe Amorim", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725201121865813266.mp4', '2026-12-31T07:23:00.000Z', true],
  ['p_cat_20261231_k0465', 'scorpmusica', "Filipe Ret dançando som original - Filipe Ret parte 2", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722593270450179348.mp4', '2026-12-31T07:22:00.000Z', true],
  ['p_cat_20261231_k0466', 'scorpmusica', "La cruzzzzzz pode me morder, pode me pegar", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7687665980570340628.mp4', '2026-12-31T07:21:00.000Z', true],
  ['p_cat_20261231_k0467', 'scorpmusica', "THE BOX remix, out now", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7603848840076119317.mp4', '2026-12-31T07:20:00.000Z', true],
  ['p_cat_20261231_k0468', 'scorpmusica', "Rapaz kakakakakakaka se me ver no GALEROSO, na moral: ME DEIXA LÁ!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7717695215926021428.mp4', '2026-12-31T07:19:00.000Z', true],
  ['p_cat_20261231_k0469', 'scorpmusica', "Isso tá o puro suco ‍", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724357324239867157.mp4', '2026-12-31T07:18:00.000Z', true],
  ['p_cat_20261231_k0470', 'scorpmusica', "Que Dc boaaaa ️", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7723743765755628818.mp4', '2026-12-31T07:17:00.000Z', true],
  ['p_cat_20261231_k0471', 'scorpmusica', "Vá mais pra lá", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724328261647387912.mp4', '2026-12-31T07:16:00.000Z', true],
  ['p_cat_20261231_k0472', 'scorpmusica', "Pabllo Vittar no baile", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724804309107461396.mp4', '2026-12-31T07:15:00.000Z', true],
  ['p_cat_20261231_k0473', 'scorpmusica', "Eu e meus honters até o fim do mundo! 2026 está sendo incrível e 2027", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720336157875195156.mp4', '2026-12-31T07:14:00.000Z', true],
  ['p_cat_20261231_k0474', 'scorpbrasil', "Lógico que ia ter transição com música minha tambémmm Silva e", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720740718725156116.mp4', '2026-12-31T07:13:00.000Z', true],
  ['p_cat_20261231_k0475', 'scorpmusica', "A resenha tá barril aqui em Salvador! Pense numa gravação massa! LÁ E", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7718160287441947905.mp4', '2026-12-31T07:12:00.000Z', true],
  ['p_cat_20261231_k0476', 'scorpmusica', "Não posso explicar com palavras minha emoção e felicidade ontem. Chor", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7687988755352849685.mp4', '2026-12-31T07:11:00.000Z', true],
  ['p_cat_20261231_k0477', 'scorpmusica', "Filipe Ret no som do momento parte 5", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720011700799409429.mp4', '2026-12-31T07:10:00.000Z', true],
  ['p_cat_20261231_k0478', 'scorpmusica', "Bloody Mary - Halloween Sephora", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7697361517007686932.mp4', '2026-12-31T07:09:00.000Z', true],
  ['p_cat_20261231_k0479', 'scorpmusica', "Gusttavo Lima dançando Rosas, Versos e Vinhos (Ao Vivo)", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7715095646734273810.mp4', '2026-12-31T07:08:00.000Z', true],
  ['p_cat_20261231_k0480', 'scorpbrasil', "Gente esses robozinhos que fazem entregas", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7715952816082226450.mp4', '2026-12-31T07:07:00.000Z', true],
  ['p_cat_20261231_k0481', 'scorpmusica', "Vale a reflexão…", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7686547165958786324.mp4', '2026-12-31T07:06:00.000Z', true],
  ['p_cat_20261231_k0482', 'scorpmusica', "AGR CES OUVE EMMMMMM", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724164081581559060.mp4', '2026-12-31T07:05:00.000Z', true],
  ['p_cat_20261231_k0483', 'scorpmemes', "É ruim, mas é bom esse molho", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7628418837859274002.mp4', '2026-12-31T07:04:00.000Z', true],
  ['p_cat_20261231_k0484', 'scorpmemes', "Cogumelo maravilhoso com molho", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7665150726397611282.mp4', '2026-12-31T07:03:00.000Z', true],
  ['p_cat_20261231_k0485', 'scorpmemes', "Todo dia matando um leão diferente", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7408970068064734470.mp4', '2026-12-31T07:02:00.000Z', true],
  ['p_cat_20261231_k0486', 'scorpmemes', "Minha vibe fora dos stories", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7570412535141207303.mp4', '2026-12-31T07:01:00.000Z', true],
  ['p_cat_20261231_k0487', 'scorpbrasil', "Morango cravejado gigante", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7684035276607425812.mp4', '2026-12-31T07:00:00.000Z', true],
  ['p_cat_20261231_k0488', 'scorpmemes', "O primeiro a perceber", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7506671881848638728.mp4', '2026-12-31T06:59:00.000Z', true],
  ['p_cat_20261231_k0489', 'scorpmemes', "Homem é um caso sério", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7709224910874316040.mp4', '2026-12-31T06:58:00.000Z', true],
  ['p_cat_20261231_k0490', 'scorpmemes', "Efeito Borboleta ao vivo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7454357786642664710.mp4', '2026-12-31T06:57:00.000Z', true],
  ['p_cat_20261231_k0491', 'scorpmemes', "Aluguel barato com água e luz inclusas", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7200128146081942789.mp4', '2026-12-31T06:56:00.000Z', true],
  ['p_cat_20261231_k0492', 'scorpmemes', "Só quem viveu sabe", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7619041880063397128.mp4', '2026-12-31T06:55:00.000Z', true],
  ['p_cat_20261231_k0493', 'scorpmemes', "Era dentro", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7681315115727064327.mp4', '2026-12-31T06:54:00.000Z', true],
  ['p_cat_20261231_k0494', 'scorpmemes', "Volte pra casa, minha querida", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7675873935979744533.mp4', '2026-12-31T06:53:00.000Z', true],
  ['p_cat_20261231_k0495', 'scorpmemes', "Ela só sabe falar do Pedro", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7700371101603335430.mp4', '2026-12-31T06:52:00.000Z', true],
  ['p_cat_20261231_k0496', 'scorpmemes', "Vamos ver se funciona", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7527517318675467525.mp4', '2026-12-31T06:51:00.000Z', true],
  ['p_cat_20261231_k0497', 'scorpbrasil', "Abrindo o convite", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7680305982894837013.mp4', '2026-12-31T06:50:00.000Z', true],
  ['p_cat_20261231_k0498', 'scorpmemes', "Apaixonada nesses doces", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7723657320584006933.mp4', '2026-12-31T06:49:00.000Z', true],
  ['p_cat_20261231_k0499', 'scorpmemes', "Pronto, a Bica já deu o ar da graça", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7671671772604878100.mp4', '2026-12-31T06:48:00.000Z', true],
  ['p_cat_20261231_k0500', 'scorpmemes', "Parece que eles gostam mais dele do que de mim", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7687239056970829077.mp4', '2026-12-31T06:47:00.000Z', true],
  ['p_cat_20261231_k0501', 'scorpmemes', "O preço das trufas tá superfaturado", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7683687169852001556.mp4', '2026-12-31T06:46:00.000Z', true],
  ['p_cat_20261231_k0502', 'scorpmemes', "Só eu e ela, te amo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7704415954821745940.mp4', '2026-12-31T06:45:00.000Z', true],
  ['p_cat_20261231_k0503', 'scorpmemes', "Coisas maiores que o milho", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7714734468115762484.mp4', '2026-12-31T06:44:00.000Z', true],
  ['p_cat_20261231_k0504', 'scorpmemes', "Por que elas fazem isso?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7694430369772342536.mp4', '2026-12-31T06:43:00.000Z', true],
  ['p_cat_20261231_k0505', 'scorpmemes', "Não sufoque a artista", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7649195268428107015.mp4', '2026-12-31T06:42:00.000Z', true],
  ['p_cat_20261231_k0506', 'scorpmemes', "Pastel especial", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7613830404835052821.mp4', '2026-12-31T06:41:00.000Z', true],
  ['p_cat_20261231_k0507', 'scorpbrasil', "IA sem limites de novo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7690319710667246900.mp4', '2026-12-31T06:40:00.000Z', true],
  ['p_cat_20261231_k0508', 'scorpmemes', "Penalidades no laço 2", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7475091666274209079.mp4', '2026-12-31T06:39:00.000Z', true],
  ['p_cat_20261231_k0509', 'scorpmemes', "Dormiu na sauna depois das doses", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7563155913779973383.mp4', '2026-12-31T06:38:00.000Z', true],
  ['p_cat_20261231_k0510', 'scorpmemes', "Bolo feio ou bolo gostoso?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7693675946313927942.mp4', '2026-12-31T06:37:00.000Z', true],
  ['p_cat_20261231_k0511', 'scorpmemes', "Feliz, mas nem tenho", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7530058084325100808.mp4', '2026-12-31T06:36:00.000Z', true],
  ['p_cat_20261231_k0512', 'scorpmemes', "Vou ser um ótimo pai", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7715580259273379090.mp4', '2026-12-31T06:35:00.000Z', true],
  ['p_cat_20261231_k0513', 'scorpmemes', "Tentando conversar com o dentista", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7680225704591609108.mp4', '2026-12-31T06:34:00.000Z', true],
  ['p_cat_20261231_k0514', 'scorpmemes', "Desse jeito mesmo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7713672394979904786.mp4', '2026-12-31T06:33:00.000Z', true],
  ['p_cat_20261231_k0515', 'scorpmemes', "Mais alguém assim?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7687017416819313928.mp4', '2026-12-31T06:32:00.000Z', true],
  ['p_cat_20261231_k0516', 'scorpmemes', "Exclói", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7667234764193074452.mp4', '2026-12-31T06:31:00.000Z', true],
  ['p_cat_20261231_k0517', 'scorpbrasil', "Tá no shape, pode tudo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7712180662870084882.mp4', '2026-12-31T06:30:00.000Z', true],
  ['p_cat_20261231_k0518', 'scorpmemes', "Os pais da geração Z", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7618708005596548372.mp4', '2026-12-31T06:29:00.000Z', true],
  ['p_cat_20261231_k0519', 'scorpmemes', "Muita burocracia ir treinar com ela", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7632080018562239764.mp4', '2026-12-31T06:28:00.000Z', true],
  ['p_cat_20261231_k0520', 'scorpmemes', "O que tem no ovo do leão?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7708841251629518087.mp4', '2026-12-31T06:27:00.000Z', true],
  ['p_cat_20261231_k0521', 'scorpmemes', "Nunca se sabe o que se passa na casa do outro", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7681819249370778901.mp4', '2026-12-31T06:26:00.000Z', true],
  ['p_cat_20261231_k0522', 'scorpmemes', "Se combinar certinho, amanhã tamo lá", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7723367244821990676.mp4', '2026-12-31T06:25:00.000Z', true],
  ['p_cat_20261231_k0523', 'scorpmemes', "Passagem de som concluída", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7700025149516467474.mp4', '2026-12-31T06:24:00.000Z', true],
  ['p_cat_20261231_k0524', 'scorpmemes', "Primeiro cachorro da história sem pescoço", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7660983004847934741.mp4', '2026-12-31T06:23:00.000Z', true],
  ['p_cat_20261231_k0525', 'scorpmemes', "As influencers fazendo provador de loja", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7714114372162931989.mp4', '2026-12-31T06:22:00.000Z', true],
  ['p_cat_20261231_k0526', 'scorpmemes', "Todo mundo que tem gato é assim", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7696284513923648789.mp4', '2026-12-31T06:21:00.000Z', true],
  ['p_cat_20261231_k0527', 'scorpbrasil', "Que medo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7713986802494737671.mp4', '2026-12-31T06:20:00.000Z', true],
  ['p_cat_20261231_k0528', 'scorpmemes', "Eu sou essa pessoa", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7693688358890982657.mp4', '2026-12-31T06:19:00.000Z', true],
  ['p_cat_20261231_k0529', 'scorpmemes', "Papel de arroz no coco?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7606156035195161874.mp4', '2026-12-31T06:18:00.000Z', true],
  ['p_cat_20261231_k0530', 'scorpmemes', "A freira fantasma", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7563096394911714580.mp4', '2026-12-31T06:17:00.000Z', true],
  ['p_cat_20261231_k0531', 'scorpmemes', "Mantenha os pets longe dos carecas", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7380746703151942917.mp4', '2026-12-31T06:16:00.000Z', true],
  ['p_cat_20261231_k0532', 'scorpmemes', "Tiozão aprendendo a dancinha", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7564843897692900616.mp4', '2026-12-31T06:15:00.000Z', true],
  ['p_cat_20261231_k0533', 'scorpmemes', "Comprei um salto", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7709244706437270805.mp4', '2026-12-31T06:14:00.000Z', true],
  ['p_cat_20261231_k0534', 'scorpmemes', "Você trocaria um amigo por esse batom gigante?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7662518958041468181.mp4', '2026-12-31T06:13:00.000Z', true],
  ['p_cat_20261231_k0535', 'scorpmemes', "O hómi do podcast", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7516640123753221384.mp4', '2026-12-31T06:12:00.000Z', true],
  ['p_cat_20261231_k0536', 'scorpmemes', "Amo essa música", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7708842163345362183.mp4', '2026-12-31T06:11:00.000Z', true],
  ['p_cat_20261231_k0537', 'scorpbrasil', "Duvido você tomar um banho junto", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7357023285898382597.mp4', '2026-12-31T06:10:00.000Z', true],
  ['p_cat_20261231_k0538', 'scorpmemes', "Como vai ser no dia de jogo?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7656585439805000978.mp4', '2026-12-31T06:09:00.000Z', true],
  ['p_cat_20261231_k0539', 'scorpmemes', "Todo casal tem quem come de tudo e quem não come nada", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7674368260338404629.mp4', '2026-12-31T06:08:00.000Z', true],
  ['p_cat_20261231_k0540', 'scorpmemes', "Não deu certo a relação", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7665448900865674516.mp4', '2026-12-31T06:07:00.000Z', true],
  ['p_cat_20261231_k0541', 'scorpmemes', "Amo bater palma pra maluco estudar", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7699168817959783688.mp4', '2026-12-31T06:06:00.000Z', true],
  ['p_cat_20261231_k0542', 'scorpmemes', "Lavando o banheiro ao som da música", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7659552798962437396.mp4', '2026-12-31T06:05:00.000Z', true],
  ['p_cat_20261231_k0543', 'scorpmemes', "Para a gravação", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722902980894264577.mp4', '2026-12-31T06:04:00.000Z', true],
  ['p_cat_20261231_k0544', 'scorpmemes', "Saudade de almoçar na casa do irmão", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721306899148180788.mp4', '2026-12-31T06:03:00.000Z', true],
  ['p_cat_20261231_k0545', 'scorpmemes', "Valeu a pena me atrasar?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7676090051930918164.mp4', '2026-12-31T06:02:00.000Z', true],
  ['p_cat_20261231_k0546', 'scorpmemes', "Às vezes é bom lembrar", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7657289512825015573.mp4', '2026-12-31T06:01:00.000Z', true],
  ['p_cat_20261231_k0547', 'scorpbrasil', "Que horas começa o apagão hoje?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7709234464580324628.mp4', '2026-12-31T06:00:00.000Z', true],
  ['p_cat_20261231_k0548', 'scorpmemes', "Mais que amigos, best friends", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7678820335797406997.mp4', '2026-12-31T05:59:00.000Z', true],
  ['p_cat_20261231_k0549', 'scorpmemes', "Comeriam essa farofa?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7717352842821930247.mp4', '2026-12-31T05:58:00.000Z', true],
  ['p_cat_20261231_k0550', 'scorpmemes', "A gente indo de base nos primeiros 5 minutos", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7696649468384693511.mp4', '2026-12-31T05:57:00.000Z', true],
  ['p_cat_20261231_k0551', 'scorpmemes', "Podem questionar meus métodos", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7592048321955482888.mp4', '2026-12-31T05:56:00.000Z', true],
  ['p_cat_20261231_k0552', 'scorpmemes', "O unicórnio da casa", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7560516173155077388.mp4', '2026-12-31T05:55:00.000Z', true],
  ['p_cat_20261231_k0553', 'scorpmemes', "Perdeu no argumento", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7540795459200208184.mp4', '2026-12-31T05:54:00.000Z', true],
  ['p_cat_20261231_k0554', 'scorpmemes', "Me mimei", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7568672241890757906.mp4', '2026-12-31T05:53:00.000Z', true],
  ['p_cat_20261231_k0555', 'scorpmemes', "Para sempre nós", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7666502918178098449.mp4', '2026-12-31T05:52:00.000Z', true],
  ['p_cat_20261231_k0556', 'scorpmemes', "E a gente vai sair", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7542664668758789394.mp4', '2026-12-31T05:51:00.000Z', true],
  ['p_cat_20261231_k0557', 'scorpbrasil', "Sempre bom lembrar", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7712473660136639764.mp4', '2026-12-31T05:50:00.000Z', true],
  ['p_cat_20261231_k0558', 'scorpmemes', "Eu acordando a casa inteira de felicidade", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7716722910848666898.mp4', '2026-12-31T05:49:00.000Z', true],
  ['p_cat_20261231_k0559', 'scorpmemes', "Rolê na rua com fantasia", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720232486093016340.mp4', '2026-12-31T05:48:00.000Z', true],
  ['p_cat_20261231_k0560', 'scorpmemes', "Raul Seixas e as senhoras", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7326572347480198405.mp4', '2026-12-31T05:47:00.000Z', true],
  ['p_cat_20261231_k0561', 'scorpmemes', "Deixa ela", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7681378265684135188.mp4', '2026-12-31T05:46:00.000Z', true],
  ['p_cat_20261231_k0562', 'scorpmemes', "Já passou por isso?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7689240861367979271.mp4', '2026-12-31T05:45:00.000Z', true],
  ['p_cat_20261231_k0563', 'scorpmemes', "A jovem Shelda", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7685510986530409749.mp4', '2026-12-31T05:44:00.000Z', true],
  ['p_cat_20261231_k0564', 'scorpmemes', "E sempre acontece do nada", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7620562050703576340.mp4', '2026-12-31T05:43:00.000Z', true],
  ['p_cat_20261231_k0565', 'scorpmemes', "Ela ficou igual um camarão", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7679900714382019860.mp4', '2026-12-31T05:42:00.000Z', true],
  ['p_cat_20261231_k0566', 'scorpmemes', "Da onde saiu isso?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7509652367042776325.mp4', '2026-12-31T05:41:00.000Z', true],
  ['p_cat_20261231_k0567', 'scorpbrasil', "Calma, minha vida, tô jogando GTA 6", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7709871350214577415.mp4', '2026-12-31T05:40:00.000Z', true],
  ['p_cat_20261231_k0568', 'scorpmemes', "A princesa e a plebeia", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7683307891872386325.mp4', '2026-12-31T05:39:00.000Z', true],
  ['p_cat_20261231_k0569', 'scorpmemes', "A briga agora é no forró", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7694698607521451272.mp4', '2026-12-31T05:38:00.000Z', true],
  ['p_cat_20261231_k0570', 'scorpmemes', "Valeu a pena?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7669069853667495188.mp4', '2026-12-31T05:37:00.000Z', true],
  ['p_cat_20261231_k0571', 'scorpmemes', "Fui comprar roupa pro Réveillon e só tinha roupa de banho", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7715532009371684102.mp4', '2026-12-31T05:36:00.000Z', true],
  ['p_cat_20261231_k0572', 'scorpmemes', "O cara não se comporta", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7685496688043134229.mp4', '2026-12-31T05:35:00.000Z', true],
  ['p_cat_20261231_k0573', 'scorpmemes', "A gente vai estar assim aos 90", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7704821572514893074.mp4', '2026-12-31T05:34:00.000Z', true],
  ['p_cat_20261231_k0574', 'scorpmemes', "Chocolate quente pra espantar o frio", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7652907806969892114.mp4', '2026-12-31T05:33:00.000Z', true],
  ['p_cat_20261231_k0575', 'scorpmemes', "A visita assustadora", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7542303100388887864.mp4', '2026-12-31T05:32:00.000Z', true],
  ['p_cat_20261231_k0576', 'scorpmemes', "A personalidade do cara quando a mãe tá perto", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7612788441817861392.mp4', '2026-12-31T05:31:00.000Z', true],
  ['p_cat_20261231_k0577', 'scorpbrasil', "Dancinhas da época de ouro do YouTube", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7336688911395196165.mp4', '2026-12-31T05:30:00.000Z', true],
  ['p_cat_20261231_k0578', 'scorpmemes', "Risada contagiante", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7586048595976047880.mp4', '2026-12-31T05:29:00.000Z', true],
  ['p_cat_20261231_k0579', 'scorpmemes', "Eu sendo pai", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7680223468192943361.mp4', '2026-12-31T05:28:00.000Z', true],
  ['p_cat_20261231_k0580', 'scorpmemes', "Chama o encanador ou o eletricista?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7711758010539887878.mp4', '2026-12-31T05:27:00.000Z', true],
  ['p_cat_20261231_k0581', 'scorpmemes', "Saudade dessa época", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7709763468714380562.mp4', '2026-12-31T05:26:00.000Z', true],
  ['p_cat_20261231_k0582', 'scorpmemes', "Jogando matinalmente", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7326171436664638726.mp4', '2026-12-31T05:25:00.000Z', true],
  ['p_cat_20261231_k0583', 'scorpmemes', "Quem lembra de gravar música do rádio?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7649904047012547860.mp4', '2026-12-31T05:24:00.000Z', true],
  ['p_cat_20261231_k0584', 'scorpmemes', "Eu amo cantar assim", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7647649983180688660.mp4', '2026-12-31T05:23:00.000Z', true],
  ['p_cat_20261231_k0585', 'scorpmemes', "Sempre vai existir alguém maior", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7717345599917444353.mp4', '2026-12-31T05:22:00.000Z', true],
  ['p_cat_20261231_k0586', 'scorpmemes', "Intimidade até demais, né amor?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7693682598324817159.mp4', '2026-12-31T05:21:00.000Z', true],
  ['p_cat_20261231_k0587', 'scorpbrasil', "Acho que ela não gostou da festa", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7631606991382760725.mp4', '2026-12-31T05:20:00.000Z', true],
  ['p_cat_20261231_k0588', 'scorpmemes', "Dia de mercado", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7696913053824077076.mp4', '2026-12-31T05:19:00.000Z', true],
  ['p_cat_20261231_k0589', 'scorpmemes', "O que faz agora?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724860775306775829.mp4', '2026-12-31T05:18:00.000Z', true],
  ['p_cat_20261231_k0590', 'scorpmemes', "O cachorro que só quer dormir", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7669976127401905429.mp4', '2026-12-31T05:17:00.000Z', true],
  ['p_cat_20261231_k0591', 'scorpmemes', "Tem diferença aí", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7670645954814512405.mp4', '2026-12-31T05:16:00.000Z', true],
  ['p_cat_20261231_k0592', 'scorpmemes', "Eu trabalhando fazendo exame de vista", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7701738149898194196.mp4', '2026-12-31T05:15:00.000Z', true],
  ['p_cat_20261231_k0593', 'scorpmemes', "Dá nem pra dormir", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721482714343378197.mp4', '2026-12-31T05:14:00.000Z', true],
  ['p_cat_20261231_k0594', 'scorpmemes', "Tadinha dela", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7711938903887973640.mp4', '2026-12-31T05:13:00.000Z', true],
  ['p_cat_20261231_k0595', 'scorpmemes', "Calma, você é assim mesmo?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7715211550348381448.mp4', '2026-12-31T05:12:00.000Z', true],
  ['p_cat_20261231_k0596', 'scorpmemes', "Espere esfriar, mas nem tanto", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7659218719180164370.mp4', '2026-12-31T05:11:00.000Z', true],
  ['p_cat_20261231_k0597', 'scorpbrasil', "Quem tá aí na escuridão?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7600172335374683413.mp4', '2026-12-31T05:10:00.000Z', true],
  ['p_cat_20261231_k0598', 'scorpmemes', "Eu toda noite", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7673265914531384577.mp4', '2026-12-31T05:09:00.000Z', true],
  ['p_cat_20261231_k0599', 'scorpmemes', "Tem brinquedo que só dá pra comprar depois de grande", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7710075206550785287.mp4', '2026-12-31T05:08:00.000Z', true],
  ['p_cat_20261231_k0600', 'scorpmemes', "Chegando no país de Game of Thrones", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7676528263124012308.mp4', '2026-12-31T05:07:00.000Z', true],
  ['p_cat_20261231_k0601', 'scorpmemes', "Ninguém mandou perguntar", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7663144796164230420.mp4', '2026-12-31T05:06:00.000Z', true],
  ['p_cat_20261231_k0602', 'scorpmemes', "Seria tudo tão mais fácil", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7680300781991447828.mp4', '2026-12-31T05:05:00.000Z', true],
  ['p_cat_20261231_k0603', 'scorpmemes', "Quem nunca?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7696695630495747348.mp4', '2026-12-31T05:04:00.000Z', true],
  ['p_cat_20261231_k0604', 'scorpmemes', "Por que é tão difícil usar o micro-ondas dos outros?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7683292076393598229.mp4', '2026-12-31T05:03:00.000Z', true],
  ['p_cat_20261231_k0605', 'scorpmemes', "Pesou o clima", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7711538019357969671.mp4', '2026-12-31T05:02:00.000Z', true],
  ['p_cat_20261231_k0606', 'scorpmemes', "Não basta fazer, tem que performar", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7641775299390131474.mp4', '2026-12-31T05:01:00.000Z', true],
  ['p_cat_20261231_k0607', 'scorpbrasil', "Sorvete especial", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7535574902095498501.mp4', '2026-12-31T05:00:00.000Z', true],
  ['p_cat_20261231_k0608', 'scorpmemes', "O que que aconteceu?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7704379555338898709.mp4', '2026-12-31T04:59:00.000Z', true],
  ['p_cat_20261231_k0609', 'scorpmemes', "Transformação Monster High", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7700388306470800660.mp4', '2026-12-31T04:58:00.000Z', true],
  ['p_cat_20261231_k0610', 'scorpmemes', "Dança no palco", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7422838713622793477.mp4', '2026-12-31T04:57:00.000Z', true],
  ['p_cat_20261231_k0611', 'scorpmemes', "A mãe de vocês também é assim?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7111815928098098437.mp4', '2026-12-31T04:56:00.000Z', true],
  ['p_cat_20261231_k0612', 'scorpmemes', "Deixa baixo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7621214717209578770.mp4', '2026-12-31T04:55:00.000Z', true],
  ['p_cat_20261231_k0613', 'scorpmemes', "Ela se acha a endorfinada", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7634255817486699797.mp4', '2026-12-31T04:54:00.000Z', true],
  ['p_cat_20261231_k0614', 'scorpmemes', "Não saia desarrumada, nunca", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7708025505412369665.mp4', '2026-12-31T04:53:00.000Z', true],
  ['p_cat_20261231_k0615', 'scorpmemes', "Se a vida te der limões, não tempere", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7622844143752023314.mp4', '2026-12-31T04:52:00.000Z', true],
  ['p_cat_20261231_k0616', 'scorpmemes', "O escuro da madrugada", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7630208086635973908.mp4', '2026-12-31T04:51:00.000Z', true],
  ['p_cat_20261231_k0617', 'scorpbrasil', "Quem usar o áudio eu olho o perfil", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7556068603108363531.mp4', '2026-12-31T04:50:00.000Z', true],
  ['p_cat_20261231_k0618', 'scorppodcasts', "Só faltou um cachorro caramelo pro Gabriel virar mendigo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724545265411149077.mp4', '2026-12-31T04:49:00.000Z', true],
  ['p_cat_20261231_k0619', 'scorppodcasts', "Evitando conflito", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720026438702812437.mp4', '2026-12-31T04:48:00.000Z', true],
  ['p_cat_20261231_k0620', 'scorppodcasts', "É mais especial", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719254865444228359.mp4', '2026-12-31T04:47:00.000Z', true],
  ['p_cat_20261231_k0621', 'scorpbrasil', "Djonga no Duelo Nacional", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7711082989068799253.mp4', '2026-12-31T04:46:00.000Z', true],
  ['p_cat_20261231_k0622', 'scorppodcasts', "Argento Castro manda a real", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7628672941588303111.mp4', '2026-12-31T04:45:00.000Z', true],
  ['p_cat_20261231_k0623', 'scorppodcasts', "Dois dias para o ano novo e a dieta da balança", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724870897667968308.mp4', '2026-12-31T04:44:00.000Z', true],
  ['p_cat_20261231_k0624', 'scorppodcasts', "Eu depois da ceia de Natal", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719249055448141063.mp4', '2026-12-31T04:43:00.000Z', true],
  ['p_cat_20261231_k0625', 'scorpbrasil', "Jogos de verão da BDA", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7712646743137029383.mp4', '2026-12-31T04:42:00.000Z', true],
  ['p_cat_20261231_k0626', 'scorppodcasts', "Arrogante não, debochado", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719246268567915794.mp4', '2026-12-31T04:41:00.000Z', true],
  ['p_cat_20261231_k0627', 'scorppodcasts', "Só quem é míope vai entender", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719237676360109364.mp4', '2026-12-31T04:40:00.000Z', true],
  ['p_cat_20261231_k0628', 'scorppodcasts', "Sgt. Castro e Igor 3K debatem sobre Flávio Dino", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7628965295301905671.mp4', '2026-12-31T04:39:00.000Z', true],
  ['p_cat_20261231_k0629', 'scorppodcasts', "Debate sobre direitos humanos no Brasil", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7629319932961983762.mp4', '2026-12-31T04:38:00.000Z', true],
  ['p_cat_20261231_k0630', 'scorppodcasts', "Fiuk da puta", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720050221488590101.mp4', '2026-12-31T04:37:00.000Z', true],
  ['p_cat_20261231_k0631', 'scorpbrasil', "A final de nacional perfeita?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7613490697928281365.mp4', '2026-12-31T04:36:00.000Z', true],
  ['p_cat_20261231_k0632', 'scorppodcasts', "Param ele na rua só pra gritar isso", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724511580515306804.mp4', '2026-12-31T04:35:00.000Z', true],
  ['p_cat_20261231_k0633', 'scorppodcasts', "Investe no engraçadinho", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719244468808944914.mp4', '2026-12-31T04:34:00.000Z', true],
  ['p_cat_20261231_k0634', 'scorpbrasil', "Como o SP Rocha consegue fazer um flow assim?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7573040202529148181.mp4', '2026-12-31T04:33:00.000Z', true],
  ['p_cat_20261231_k0635', 'scorpbrasil', "O poder de sair fora é o maior poder do ser humano", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720647004434615604.mp4', '2026-12-31T04:32:00.000Z', true],
  ['p_cat_20261231_k0636', 'scorppodcasts', "A mesa mais fraca hoje", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720014491035094293.mp4', '2026-12-31T04:31:00.000Z', true],
  ['p_cat_20261231_k0637', 'scorppodcasts', "Quem tem, tem", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719243530564128018.mp4', '2026-12-31T04:30:00.000Z', true],
  ['p_cat_20261231_k0638', 'scorppodcasts', "Famoso palma muda", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720032015877295381.mp4', '2026-12-31T04:29:00.000Z', true],
  ['p_cat_20261231_k0639', 'scorppodcasts', "Psicopata consegue se disfarçar?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7709927274291711250.mp4', '2026-12-31T04:28:00.000Z', true],
  ['p_cat_20261231_k0640', 'scorppodcasts', "Posso processar meu advogado?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7707268513194315026.mp4', '2026-12-31T04:27:00.000Z', true],
  ['p_cat_20261231_k0641', 'scorppodcasts', "Luquet4 achou que tinha feito a escolha errada", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722555069249424660.mp4', '2026-12-31T04:26:00.000Z', true],
  ['p_cat_20261231_k0642', 'scorppodcasts', "Você se sente seguro na favela?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7712138461305818386.mp4', '2026-12-31T04:25:00.000Z', true],
  ['p_cat_20261231_k0643', 'scorppodcasts', "Botou eles no lugar deles", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719255771590036754.mp4', '2026-12-31T04:24:00.000Z', true],
  ['p_cat_20261231_k0644', 'scorppodcasts', "A academia me esperando depois da ceia de Natal", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7723381866354658580.mp4', '2026-12-31T04:23:00.000Z', true],
  ['p_cat_20261231_k0645', 'scorppodcasts', "Como funciona o plantão da Globo?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7712500694695185672.mp4', '2026-12-31T04:22:00.000Z', true],
  ['p_cat_20261231_k0646', 'scorppodcasts', "Eu e a tropa no réveillon antes da meia-noite", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724529922865122580.mp4', '2026-12-31T04:21:00.000Z', true],
  ['p_cat_20261231_k0647', 'scorppodcasts', "Por isso saí do Pânico na TV", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7708151145050443015.mp4', '2026-12-31T04:20:00.000Z', true],
  ['p_cat_20261231_k0648', 'scorppodcasts', "O maior erro do churrasqueiro", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7713282454295039239.mp4', '2026-12-31T04:19:00.000Z', true],
  ['p_cat_20261231_k0649', 'scorppodcasts', "Cariani pinta a unha?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7723816505170840852.mp4', '2026-12-31T04:18:00.000Z', true],
  ['p_cat_20261231_k0650', 'scorpbrasil', "Essa rima do Barreto", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7592351722509454613.mp4', '2026-12-31T04:17:00.000Z', true],
  ['p_cat_20261231_k0651', 'scorppodcasts', "Os caras tiram o Marcelinho pra louco", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724854105818139956.mp4', '2026-12-31T04:16:00.000Z', true],
  ['p_cat_20261231_k0652', 'scorppodcasts', "Ronaldinho apaixonado", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7690355310376144136.mp4', '2026-12-31T04:15:00.000Z', true],
  ['p_cat_20261231_k0653', 'scorppodcasts', "Subir ou descer? Eis a questão", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7712894581683080456.mp4', '2026-12-31T04:14:00.000Z', true],
  ['p_cat_20261231_k0654', 'scorppodcasts', "Que hora acaba isso aqui?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7712894578243783943.mp4', '2026-12-31T04:13:00.000Z', true],
  ['p_cat_20261231_k0655', 'scorppodcasts', "Rafinha Bastos no Geraldo Luís", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7708866222208617746.mp4', '2026-12-31T04:12:00.000Z', true],
  ['p_cat_20261231_k0656', 'scorppodcasts', "Animais de circo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7707803238678007046.mp4', '2026-12-31T04:11:00.000Z', true],
  ['p_cat_20261231_k0657', 'scorpbrasil', "Jogos de verão da BDA", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721459976081870098.mp4', '2026-12-31T04:10:00.000Z', true],
  ['p_cat_20261231_k0658', 'scorppodcasts', "Persona non grata na Ferrari", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7708152213691960584.mp4', '2026-12-31T04:09:00.000Z', true],
  ['p_cat_20261231_k0659', 'scorppodcasts', "Chegou o Tatá pidão", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719242305252674834.mp4', '2026-12-31T04:08:00.000Z', true],
  ['p_cat_20261231_k0660', 'scorpbrasil', "Parece que a BDA não fez nada esse ano", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720300988082572552.mp4', '2026-12-31T04:07:00.000Z', true],
  ['p_cat_20261231_k0661', 'scorppodcasts', "Aquele amigo que fala que vai parar de beber", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724509773273632001.mp4', '2026-12-31T04:06:00.000Z', true],
  ['p_cat_20261231_k0662', 'scorpbrasil', "Jogos de verão da BDA: podem duas consoantes?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722179061568572679.mp4', '2026-12-31T04:05:00.000Z', true],
  ['p_cat_20261231_k0663', 'scorppodcasts', "Apanhei por conta dele", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7708866226310679826.mp4', '2026-12-31T04:04:00.000Z', true],
  ['p_cat_20261231_k0664', 'scorppodcasts', "Pra guiar F1 tem que ser triatleta", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7711420484352625927.mp4', '2026-12-31T04:03:00.000Z', true],
  ['p_cat_20261231_k0665', 'scorppodcasts', "Eu confesso que não vi", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7709237555098602759.mp4', '2026-12-31T04:02:00.000Z', true],
  ['p_cat_20261231_k0666', 'scorppodcasts', "Césio 137: o desastre de Goiânia", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7707705851833863432.mp4', '2026-12-31T04:01:00.000Z', true],
  ['p_cat_20261231_k0667', 'scorpbrasil', "Chupa, Snape", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725275434811690258.mp4', '2026-12-31T04:00:00.000Z', true],
  ['p_cat_20261231_k0668', 'scorppodcasts', "Trancaram o TCAR dentro do estábulo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7723364068941237524.mp4', '2026-12-31T03:59:00.000Z', true],
  ['p_cat_20261231_k0669', 'scorppodcasts', "Por que o Veloster frustrou tanta gente?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720736336281472274.mp4', '2026-12-31T03:58:00.000Z', true],
  ['p_cat_20261231_k0670', 'scorppodcasts', "A dupla TD e AH", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720033285979557141.mp4', '2026-12-31T03:57:00.000Z', true],
  ['p_cat_20261231_k0671', 'scorppodcasts', "Balestrin comeu ovo cru na fazenda", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721841051706838293.mp4', '2026-12-31T03:56:00.000Z', true],
  ['p_cat_20261231_k0672', 'scorppodcasts', "Ela fez a pergunta que todo mundo tem vergonha de fazer", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724117523213389077.mp4', '2026-12-31T03:55:00.000Z', true],
  ['p_cat_20261231_k0673', 'scorppodcasts', "Pode gravar o policial? Cuidado com o limite", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7629733383345655048.mp4', '2026-12-31T03:54:00.000Z', true],
  ['p_cat_20261231_k0674', 'scorppodcasts', "O dinheiro está nas coisas simples da vida", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724526377612954900.mp4', '2026-12-31T03:53:00.000Z', true],
  ['p_cat_20261231_k0675', 'scorppodcasts', "Chuveiro elétrico é muito louco", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7709237492897139986.mp4', '2026-12-31T03:52:00.000Z', true],
  ['p_cat_20261231_k0676', 'scorppodcasts', "O Craque Neto contou como recebeu o Léo Dias na Band", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724052418933083413.mp4', '2026-12-31T03:51:00.000Z', true],
  ['p_cat_20261231_k0677', 'scorppodcasts', "Igão vai ser pai apenas com 70 anos", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722281261703630101.mp4', '2026-12-31T03:50:00.000Z', true],
  ['p_cat_20261231_k0678', 'scorppodcasts', "Leandro Karnal no Flow 1", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7644256918948613394.mp4', '2026-12-31T03:49:00.000Z', true],
  ['p_cat_20261231_k0679', 'scorppodcasts', "Luquet4 falou como conseguiu entrar dentro do campo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722657192804896020.mp4', '2026-12-31T03:48:00.000Z', true],
  ['p_cat_20261231_k0680', 'scorppodcasts', "Dicas infalíveis", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720056772609821958.mp4', '2026-12-31T03:47:00.000Z', true],
  ['p_cat_20261231_k0681', 'scorppodcasts', "Os carros chineses estão humilhando a Audi?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7717846003168136468.mp4', '2026-12-31T03:46:00.000Z', true],
  ['p_cat_20261231_k0682', 'scorppodcasts', "Resumo do final de ano", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724500187799964949.mp4', '2026-12-31T03:45:00.000Z', true],
  ['p_cat_20261231_k0683', 'scorpbrasil', "Relembrando um clássico do Pentágono", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7711873756808908038.mp4', '2026-12-31T03:44:00.000Z', true],
  ['p_cat_20261231_k0684', 'scorppodcasts', "Ah, mas se eu tivesse dinheiro", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720034650122489109.mp4', '2026-12-31T03:43:00.000Z', true],
];
// v64+ lote 1000/5000 (31/12): 49 shortsOnly 480p.
const CATEGORY_SEED_POSTS_20 = [
  ['p_cat_20261231_k0685', 'scorpbrasil', "Vídeo antigo de Silvio Santos sobre Eliana viraliza", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7383895030731115782.mp4', '2026-12-31T09:59:00.000Z', true],
  ['p_cat_20261231_k0686', 'scorpbrasil', "Leonardo comenta sobre a notícia de Bruna Marquezine ser sua nora", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7382609563003915526.mp4', '2026-12-31T09:58:00.000Z', true],
  ['p_cat_20261231_k0687', 'scorpbrasil', "Vida selvagem na Floresta Amazônica em imagens reais", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7604957539410677012.mp4', '2026-12-31T09:57:00.000Z', true],
  ['p_cat_20261231_k0688', 'scorpmemes', "Felino de IA em momento engraçado parte 2", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7709953959011667218.mp4', '2026-12-31T09:56:00.000Z', true],
  ['p_cat_20261231_k0689', 'scorpmemes', "Gato digital fazendo graça parte 2", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721473669922426130.mp4', '2026-12-31T09:55:00.000Z', true],
  ['p_cat_20261231_k0690', 'scorpmemes', "Gatinho de IA em cena viral parte 2", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7717589784922770695.mp4', '2026-12-31T09:54:00.000Z', true],
  ['p_cat_20261231_k0691', 'scorpmemes', "El Gato apronta mais uma vez parte 2", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7708849737822211346.mp4', '2026-12-31T09:53:00.000Z', true],
  ['p_cat_20261231_k0692', 'scorpmemes', "Gato animado diverte a internet parte 2", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7713347719099583752.mp4', '2026-12-31T09:52:00.000Z', true],
  ['p_cat_20261231_k0693', 'scorpmemes', "Gatinho de IA fazendo bagunça parte 2", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7705150517869137160.mp4', '2026-12-31T09:51:00.000Z', true],
  ['p_cat_20261231_k0694', 'scorpmemes', "El Gato perde a paciência com o Claude", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7531143146470690054.mp4', '2026-12-31T09:50:00.000Z', true],
  ['p_cat_20261231_k0695', 'scorpbrasil', "Animais da Amazônia em imagens reais da vida selvagem", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7620880501796080917.mp4', '2026-12-31T09:49:00.000Z', true],
  ['p_cat_20261231_k0696', 'scorpbrasil', "Animais da Amazônia brasileira em vídeo natural", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7628682815541972245.mp4', '2026-12-31T09:48:00.000Z', true],
  ['p_cat_20261231_k0697', 'scorpmemes', "El Gato em momento que bombou na live", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7533004992916065592.mp4', '2026-12-31T09:47:00.000Z', true],
  ['p_cat_20261231_k0698', 'scorpbrasil', "Animais ativos à luz do dia na Floresta Amazônica", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7602694566906465557.mp4', '2026-12-31T09:46:00.000Z', true],
  ['p_cat_20261231_k0699', 'scorpbrasil', "Eliana manda recado para Sílvio Santos em seu último programa no SBT", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7383844028413922565.mp4', '2026-12-31T09:45:00.000Z', true],
  ['p_cat_20261231_k0700', 'scorpmemes', "El Gato discute com a inteligência artificial", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7667300818608999698.mp4', '2026-12-31T09:44:00.000Z', true],
  ['p_cat_20261231_k0701', 'scorpbrasil', "Gato surpreso vira meme na hora", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7289610490802867462.mp4', '2026-12-31T09:43:00.000Z', true],
  ['p_cat_20261231_k0702', 'scorpbrasil', "Lucas aconselha: você precisa ser mais humilde", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7382414002904632582.mp4', '2026-12-31T09:42:00.000Z', true],
  ['p_cat_20261231_k0703', 'scorpbrasil', "Ratinho faz sátira à chegada de Eliana à Globo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7385259648250580230.mp4', '2026-12-31T09:41:00.000Z', true],
  ['p_cat_20261231_k0704', 'scorpmemes', "Live do El Gato rende cena viral", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7692233730978778376.mp4', '2026-12-31T09:40:00.000Z', true],
  ['p_cat_20261231_k0705', 'scorpmemes', "El Gato conversa com o Claude na live parte 2", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7570475272433093896.mp4', '2026-12-31T09:39:00.000Z', true],
  ['p_cat_20261231_k0706', 'scorpmemes', "El Gato reage e viraliza na live", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7616412186251922696.mp4', '2026-12-31T09:38:00.000Z', true],
  ['p_cat_20261231_k0707', 'scorpmemes', "El Gato reage ao vivo e a cena viraliza", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7684333913287822600.mp4', '2026-12-31T09:37:00.000Z', true],
  ['p_cat_20261231_k0708', 'scorpmemes', "Corte bombando do El Gato na live", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7533455236632022278.mp4', '2026-12-31T09:36:00.000Z', true],
  ['p_cat_20261231_k0709', 'scorpbrasil', "Mariah Carey faz hit atrás de hit em São Paulo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7709336427124886804.mp4', '2026-12-31T09:35:00.000Z', true],
  ['p_cat_20261231_k0710', 'scorpesportes', "Piggyback e shiftpower fazem a diferença em carro 1.0 turbo?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7709921430703459605.mp4', '2026-12-31T09:34:00.000Z', true],
  ['p_cat_20261231_k0711', 'scorpbrasil', "Novo suv híbrido flex da volkswagen vai se chamar t-roc!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7714871116040260872.mp4', '2026-12-31T09:33:00.000Z', true],
  ['p_cat_20261231_k0712', 'scorpbrasil', "Eu tô achando que sou bonito demais pra ser verdade", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7627226529013026068.mp4', '2026-12-31T09:32:00.000Z', true],
  ['p_cat_20261231_k0713', 'scorpbrasil', "Gatinho acha que nasceu dia primeiro de abril", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7607980418515684629.mp4', '2026-12-31T09:31:00.000Z', true],
  ['p_cat_20261231_k0714', 'scorpbrasil', "Gato viral fazendo a maior bagunça", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7611984135556467988.mp4', '2026-12-31T09:30:00.000Z', true],
  ['p_cat_20261231_k0715', 'scorpbrasil', "Gatinho apronta e viraliza na internet no Brasil", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7606897393740549397.mp4', '2026-12-31T09:29:00.000Z', true],
  ['p_cat_20261231_k0716', 'scorpbrasil', "Pescadora enfrenta jaú gigante de 76 quilos em SC", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725208837279550721.mp4', '2026-12-31T09:28:00.000Z', true],
  ['p_cat_20261231_k0717', 'scorpbrasil', "Vittar faz participação surpresa em show", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7712853071855996181.mp4', '2026-12-31T09:27:00.000Z', true],
  ['p_cat_20261231_k0718', 'scorpbrasil', "Byd mako finalmente revelada por completo!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7714695631620607233.mp4', '2026-12-31T09:26:00.000Z', true],
  ['p_cat_20261231_k0719', 'scorpbrasil', "Fiat Argo X já passou pelo crash test", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7716579467417685256.mp4', '2026-12-31T09:25:00.000Z', true],
  ['p_cat_20261231_k0720', 'scorpbrasil', "Pedro Sampaio confirma álbum de funk para 2027", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7717503078286642453.mp4', '2026-12-31T09:24:00.000Z', true],
  ['p_cat_20261231_k0721', 'scorpesportes', "Dodge Viper híbrido queima óleo e gasolina", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7709910670552206612.mp4', '2026-12-31T09:23:00.000Z', true],
  ['p_cat_20261231_k0722', 'scorpesportes', "0 a 100 km/h, 0 a 400 metros com o honda civic si!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7717685329460989205.mp4', '2026-12-31T09:22:00.000Z', true],
  ['p_cat_20261231_k0723', 'scorpnoticias', "Dupla é presa em flagrante com moto roubada em São Paulo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7713955345906863380.mp4', '2026-12-31T09:21:00.000Z', true],
  ['p_cat_20261231_k0724', 'scorpesportes', "Carro esportivo vermelho chamando atenção na pista", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7714408144700525825.mp4', '2026-12-31T09:20:00.000Z', true],
  ['p_cat_20261231_k0725', 'scorpbrasil', "Fiat Fastback tira nota zero em segurança", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7715107781380164872.mp4', '2026-12-31T09:19:00.000Z', true],
  ['p_cat_20261231_k0726', 'scorpnoticias', "Operação da Guarda Municipal recolhe produtos irregulares", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7652823208827079944.mp4', '2026-12-31T09:18:00.000Z', true],
  ['p_cat_20261231_k0727', 'scorpesportes', "Mercedes-AMG GT63 x Porsche Panamera nos 1000 metros", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7717679424971361557.mp4', '2026-12-31T09:17:00.000Z', true],
  ['p_cat_20261231_k0728', 'scorpesportes', "Momento viral bombando nas redes sociais", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7454218640729066757.mp4', '2026-12-31T09:16:00.000Z', true],
  ['p_cat_20261231_k0729', 'scorpesportes', "Carro, moto e cavalo em cena que viralizou", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7453181589485292805.mp4', '2026-12-31T09:15:00.000Z', true],
  ['p_cat_20261231_k0730', 'scorpbrasil', "Natureza impressionante em registro viral", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7440207685691247928.mp4', '2026-12-31T09:14:00.000Z', true],
  ['p_cat_20261231_k0731', 'scorpnoticias', "Carreta arrasta carro por metros em rodovia", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7675423077366353159.mp4', '2026-12-31T09:13:00.000Z', true],
  ['p_cat_20261231_k0732', 'scorpesportes', "Resgate do Opala Comodoro 76 parte 2", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7673553902112918802.mp4', '2026-12-31T09:12:00.000Z', true],
  ['p_cat_20261231_k0733', 'scorpnoticias', "Motorista de 69 anos é detido após perder o controle do carro", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7645074450660085000.mp4', '2026-12-31T09:11:00.000Z', true],
];
// v64+ lote 1000/5000 (31/12): 134 shortsOnly 480p.
const CATEGORY_SEED_POSTS_21 = [
  ['p_cat_20261231_k0734', 'scorpculinaria', "Um bom café da manhã e um tempinho pra cuidar de mim: é", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7715455422777330964.mp4', '2026-12-31T10:54:00.000Z', true],
  ['p_cat_20261231_k0735', 'scorpculinaria', "Hoje eu e meu marido preparamos um almoço", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7693559218145742101.mp4', '2026-12-31T10:53:00.000Z', true],
  ['p_cat_20261231_k0736', 'scorpculinaria', "Já imaginou transformar uma fragrância em sobremesa?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7686258640566684948.mp4', '2026-12-31T10:52:00.000Z', true],
  ['p_cat_20261231_k0737', 'scorpculinaria', "Eu penso na ceia, na decoração e nos presentes", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7715529858809384212.mp4', '2026-12-31T10:51:00.000Z', true],
  ['p_cat_20261231_k0738', 'scorpculinaria', "Você cria conteúdo de comida? Então essa é pra você!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7704329623902932231.mp4', '2026-12-31T10:50:00.000Z', true],
  ['p_cat_20261231_k0739', 'scorpculinaria', "Mas nem um arroz?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7688099629627395348.mp4', '2026-12-31T10:49:00.000Z', true],
  ['p_cat_20261231_k0740', 'scorpculinaria', "Os de verdade eu sei quem são hahahaha", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7675847797542800658.mp4', '2026-12-31T10:48:00.000Z', true],
  ['p_cat_20261231_k0741', 'scorpculinaria', "Como fazer mochi 餅 em casa sem precisar de máquina de mochi", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7681038223287602440.mp4', '2026-12-31T10:47:00.000Z', true],
  ['p_cat_20261231_k0742', 'scorpculinaria', "É o meu jeitinho hahahah", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7670288310107163924.mp4', '2026-12-31T10:46:00.000Z', true],
  ['p_cat_20261231_k0743', 'scorpculinaria', "Biscoitinhos de Limão! vamos aos ingredientess: (xícara de 240ml)", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7687255424831327508.mp4', '2026-12-31T10:45:00.000Z', true],
  ['p_cat_20261231_k0744', 'scorpculinaria', "NOITE DE JOGOS, mas do meu jeito: se tem competição, tem", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7683256978289757461.mp4', '2026-12-31T10:44:00.000Z', true],
  ['p_cat_20261231_k0745', 'scorpculinaria', "BOLO DE CHOCOLATE Mais um episódio", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7665832393839824149.mp4', '2026-12-31T10:43:00.000Z', true],
  ['p_cat_20261231_k0746', 'scorpculinaria', "Vai fazer um tambémmm!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7702571955957910791.mp4', '2026-12-31T10:42:00.000Z', true],
  ['p_cat_20261231_k0747', 'scorpculinaria', "Berinjela ao molho de laranja e shoyu", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7706186676300746005.mp4', '2026-12-31T10:41:00.000Z', true],
  ['p_cat_20261231_k0748', 'scorpculinaria', "Empadinha de Doce de Leite Essa empadinha só leva 3", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7682809977106418952.mp4', '2026-12-31T10:40:00.000Z', true],
  ['p_cat_20261231_k0749', 'scorpculinaria', "Pão fácil de frigideira com *só 4 ingredientes* feito", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7678444732997029128.mp4', '2026-12-31T10:39:00.000Z', true],
  ['p_cat_20261231_k0750', 'scorpculinaria', "Esse é com certeza um dos meus sabores de bolo PREFERIDOS, Prestígio!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7704796281826217234.mp4', '2026-12-31T10:38:00.000Z', true],
  ['p_cat_20261231_k0751', 'scorpculinaria', "Hoje o marido tá de home office e eu preparei um café", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7696248730214747413.mp4', '2026-12-31T10:37:00.000Z', true],
  ['p_cat_20261231_k0752', 'scorpculinaria', "Camarão no abacaxi: receita cremosa e fácil", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7694304861206170900.mp4', '2026-12-31T10:36:00.000Z', true],
  ['p_cat_20261231_k0753', 'scorpculinaria', "Noodle com barriga de porco Sabe aquela vontade de comer", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7700993981366193428.mp4', '2026-12-31T10:35:00.000Z', true],
  ['p_cat_20261231_k0754', 'scorpculinaria', "A receita completa está um vídeo antes desse", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7705566723138718996.mp4', '2026-12-31T10:34:00.000Z', true],
  ['p_cat_20261231_k0755', 'scorpculinaria', "Patê de linguiça", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7711147602913348884.mp4', '2026-12-31T10:33:00.000Z', true],
  ['p_cat_20261231_k0756', 'scorpculinaria', "Brownies de mochi sem glúten e veganos", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7673250502271929618.mp4', '2026-12-31T10:32:00.000Z', true],
  ['p_cat_20261231_k0757', 'scorpculinaria', "Se pavê é bom e chocotone é bom, os dois juntos são", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721400671726996757.mp4', '2026-12-31T10:31:00.000Z', true],
  ['p_cat_20261231_k0758', 'scorpculinaria', "Coxinha de mandioca com carne seca e requeijão", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7688743437512297749.mp4', '2026-12-31T10:30:00.000Z', true],
  ['p_cat_20261231_k0759', 'scorpculinaria', "COSTELINHA DE MILHO um jeito fácil e delicioso de preparar", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7690602967493299464.mp4', '2026-12-31T10:29:00.000Z', true],
  ['p_cat_20261231_k0760', 'scorpculinaria', "Smash burger com brie e damasco", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7692086394507857153.mp4', '2026-12-31T10:28:00.000Z', true],
  ['p_cat_20261231_k0761', 'scorpculinaria', "Bolinho rápido de airfryer Sobremesa fácil, pronta em 15 minutos", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7702844287700045077.mp4', '2026-12-31T10:27:00.000Z', true],
  ['p_cat_20261231_k0762', 'scorpculinaria', "Torta merengue de maracujá O maracujá combina muito bem", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7701742281912519957.mp4', '2026-12-31T10:26:00.000Z', true],
  ['p_cat_20261231_k0763', 'scorpviagens', "Você sabia? SHAKIRA tem uma estátua de 6,5 metros e mais de 5", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7634975458571996434.mp4', '2026-12-31T10:25:00.000Z', true],
  ['p_cat_20261231_k0764', 'scorpviagens', "Além de transparente, a água é QUENTE Você já ouviu falar", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7642378274793901332.mp4', '2026-12-31T10:24:00.000Z', true],
  ['p_cat_20261231_k0765', 'scorpviagens', "E se eu te disser que você pode pegar um carro em São Paulo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7534848186784025861.mp4', '2026-12-31T10:23:00.000Z', true],
  ['p_cat_20261231_k0766', 'scorpviagens', "VOCÊ TERIA CORAGEM? Já marca seus amigos que iriam com você", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7718028303893810452.mp4', '2026-12-31T10:22:00.000Z', true],
  ['p_cat_20261231_k0767', 'scorpviagens', "Já imaginou acordar com uma cachoeira gigante bem na janela", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7708155282467196180.mp4', '2026-12-31T10:21:00.000Z', true],
  ['p_cat_20261231_k0768', 'scorpviagens', "Pra onde viajar barato no Brasil em cada mês do ano", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7599749533576203538.mp4', '2026-12-31T10:20:00.000Z', true],
  ['p_cat_20261231_k0769', 'scorpviagens', "Os restaurantes nesse lugar têm uma magia diferente", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7708546283811704085.mp4', '2026-12-31T10:19:00.000Z', true],
  ['p_cat_20261231_k0770', 'scorpviagens', "Esse é o shopping mais absurdo que a gente já viu Parece", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7702432128708955413.mp4', '2026-12-31T10:18:00.000Z', true],
  ['p_cat_20261231_k0771', 'scorpviagens', "SPA a -25 graus no Canadá você teria coragem? Pode parecer", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7702162758426840341.mp4', '2026-12-31T10:17:00.000Z', true],
  ['p_cat_20261231_k0772', 'scorpviagens', "Não é Disney e custa só R$39 para viver isso", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7654023230159604999.mp4', '2026-12-31T10:16:00.000Z', true],
  ['p_cat_20261231_k0773', 'scorpviagens', "Poderia ser IA mas é real a ilha mais alienígena do mundo!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7711453199248461076.mp4', '2026-12-31T10:15:00.000Z', true],
  ['p_cat_20261231_k0774', 'scorpviagens', "Nada como a PAISAGEM da Islândia… Agora eu entendi porquê", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7619296075890904341.mp4', '2026-12-31T10:14:00.000Z', true],
  ['p_cat_20261231_k0775', 'scorpviagens', "Teria coragem? Marca seu amigo corajoso! Essa pra mim é", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7718818848459214101.mp4', '2026-12-31T10:13:00.000Z', true],
  ['p_cat_20261231_k0776', 'scorpviagens', "CARIBE BARATO QUE QUASE NENHUM BRASILEIRO CONHECE! Você sabia", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7710792515712011528.mp4', '2026-12-31T10:12:00.000Z', true],
  ['p_cat_20261231_k0777', 'scorpviagens', "Você já ouviu falar de SIWA? Juro, esse é um dos meus lugares", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7631586406325931285.mp4', '2026-12-31T10:11:00.000Z', true],
  ['p_cat_20261231_k0778', 'scorpviagens', "3 dias dormindo dentro de um veleiro em San Blas quem toparia?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722661802592570645.mp4', '2026-12-31T10:10:00.000Z', true],
  ['p_cat_20261231_k0779', 'scorpviagens', "CHEGUEI NA ISLÂNDIA Já gruda aqui porque nos próximos dias", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7614462772138544405.mp4', '2026-12-31T10:09:00.000Z', true],
  ['p_cat_20261231_k0780', 'scorpviagens', "Você sabia que a praia mais PERIGOSA do mundo fica na Islândia?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7620059559071370516.mp4', '2026-12-31T10:08:00.000Z', true],
  ['p_cat_20261231_k0781', 'scorpnoticias', "Adrenalina pura e momentos de muita tensão", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725192350422797588.mp4', '2026-12-31T10:07:00.000Z', true],
  ['p_cat_20261231_k0782', 'scorpnoticias', "CADA UM COM A PRÓPRIA TATUAGEM Durante um momento", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725274095062945045.mp4', '2026-12-31T10:06:00.000Z', true],
  ['p_cat_20261231_k0783', 'scorpnoticias', "NASCER DO SOL O alto do Morro Dois Irmãos, no ficou", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725197676949687604.mp4', '2026-12-31T10:05:00.000Z', true],
  ['p_cat_20261231_k0784', 'scorpnoticias', "Goiás - Uma jiboia foi resgatada pelo Corpo de Bombeiros após", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725102327493233927.mp4', '2026-12-31T10:04:00.000Z', true],
  ['p_cat_20261231_k0785', 'scorpnoticias', "Motoristas enfrentaram congestionamentos nas rodovias Anchieta", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725199121480420614.mp4', '2026-12-31T10:03:00.000Z', true],
  ['p_cat_20261231_k0786', 'scorpnoticias', "Caiu na pegadinha! Diego Camargo tem uma favorita", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725258599441632533.mp4', '2026-12-31T10:02:00.000Z', true],
  ['p_cat_20261231_k0787', 'scorpnoticias', "Veja os destaques do desta quarta-feira, 30 de dezembro", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725246831197736212.mp4', '2026-12-31T10:01:00.000Z', true],
  ['p_cat_20261231_k0788', 'scorpnoticias', "Refrescante - A onda de calor que deixou as temperaturas", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725212148988775732.mp4', '2026-12-31T10:00:00.000Z', true],
  ['p_cat_20261231_k0789', 'scorpnoticias', "Céu impressionante - Os céus costumam proporcionar", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725093577293958452.mp4', '2026-12-31T09:59:00.000Z', true],
  ['p_cat_20261231_k0790', 'scorpnoticias', "VAI FALANDO A Bibi protagonizou uma cena ao r", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725279496533839124.mp4', '2026-12-31T09:58:00.000Z', true],
  ['p_cat_20261231_k0791', 'scorpnoticias', "QUE DUPLA - Durante o período de descanso em Japaratinga,", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724860217237851398.mp4', '2026-12-31T09:57:00.000Z', true],
  ['p_cat_20261231_k0792', 'scorpnoticias', "Calor extremo tomou conta da cidade", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725220186680380690.mp4', '2026-12-31T09:56:00.000Z', true],
  ['p_cat_20261231_k0793', 'scorpnoticias', "TENTATIVA DE Recém-adotado, o Pedro ainda está em fase", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725277469648997652.mp4', '2026-12-31T09:55:00.000Z', true],
  ['p_cat_20261231_k0794', 'scorpnoticias', "Fenômeno raro - Um vídeo feito na PE-270, no município", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725207240440909076.mp4', '2026-12-31T09:54:00.000Z', true],
  ['p_cat_20261231_k0795', 'scorpnoticias', "ESSE BRINQUEDO É MEU! Cherry levou a de seu novo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725202876380810497.mp4', '2026-12-31T09:53:00.000Z', true],
  ['p_cat_20261231_k0796', 'scorpnoticias', "Piauí - A formação de um halo solar no céu do Piauí chamou", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725118979433368840.mp4', '2026-12-31T09:52:00.000Z', true],
  ['p_cat_20261231_k0797', 'scorpviagens', "Dormir sim... perder a comida NUNCA", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7611664048400223496.mp4', '2026-12-31T09:51:00.000Z', true],
  ['p_cat_20261231_k0798', 'scorpviagens', "O lado do Egito que é MUITO além das pirâmides", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7716307477398097173.mp4', '2026-12-31T09:50:00.000Z', true],
  ['p_cat_20261231_k0799', 'scorpviagens', "Quais os melhores resorts all inclusive do Brasil em 2026?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7656919743470783765.mp4', '2026-12-31T09:49:00.000Z', true],
  ['p_cat_20261231_k0800', 'scorpviagens', "Inaugurou o mais NOVO NAVIO do mundo! Dicas e preços aqui", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7718907959685713158.mp4', '2026-12-31T09:48:00.000Z', true],
  ['p_cat_20261231_k0801', 'scorpviagens', "Você já conhece a Praia da Reserva, no Rio de Janeiro? Entre", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724504050279927047.mp4', '2026-12-31T09:47:00.000Z', true],
  ['p_cat_20261231_k0802', 'scorpviagens', "Conta aí como será o seu dia no resort all inclusive? Resort", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7671044438772206869.mp4', '2026-12-31T09:46:00.000Z', true],
  ['p_cat_20261231_k0803', 'scorpviagens', "O segredo tá aí E como é nas suas viagens?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7612676076732550420.mp4', '2026-12-31T09:45:00.000Z', true],
  ['p_cat_20261231_k0804', 'scorpviagens', "ROTEIRO COMPLETO DE ALAGOAS", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7603431373893831957.mp4', '2026-12-31T09:44:00.000Z', true],
  ['p_cat_20261231_k0805', 'scorpviagens', "O desfile da Viradouro ficou pequeno pra todo o talento", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7609694002992008468.mp4', '2026-12-31T09:43:00.000Z', true],
  ['p_cat_20261231_k0806', 'scorpviagens', "Hotel com uma das vistas mais surreais do mundo! Dormi", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722271305784970517.mp4', '2026-12-31T09:42:00.000Z', true],
  ['p_cat_20261231_k0807', 'scorpviagens', "Essa dupla superou todas as expectativas!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7713705285289839924.mp4', '2026-12-31T09:41:00.000Z', true],
  ['p_cat_20261231_k0808', 'scorpviagens', "Lista para vocês organizarem festas, aniversário de amigos", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7587920053409041685.mp4', '2026-12-31T09:40:00.000Z', true],
  ['p_cat_20261231_k0809', 'scorpgames', "Live de Fim de Ano da Kelly: quinta, 24/12, das 9h às 10h30", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720008153332550933.mp4', '2026-12-31T09:39:00.000Z', true],
  ['p_cat_20261231_k0810', 'scorpgames', "Esse jogo é muito viciante! ‍", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7704817308060962049.mp4', '2026-12-31T09:38:00.000Z', true],
  ['p_cat_20261231_k0811', 'scorpgames', "O bingolão tá caindo! correeeee", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719601263440071957.mp4', '2026-12-31T09:37:00.000Z', true],
  ['p_cat_20261231_k0812', 'scorpgames', "Nunca duvide de um Cadeirante ‍", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7301435000099048709.mp4', '2026-12-31T09:36:00.000Z', true],
  ['p_cat_20261231_k0813', 'scorpgames', "Virei o Homem Aranha errado", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7294377506235256069.mp4', '2026-12-31T09:35:00.000Z', true],
  ['p_cat_20261231_k0814', 'scorpgames', "Depois de passar tanta raiva, encontrei minha nova terapia", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7702601244887518482.mp4', '2026-12-31T09:34:00.000Z', true],
  ['p_cat_20261231_k0815', 'scorpgames', "Bota com pressão", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7707334111353916673.mp4', '2026-12-31T09:33:00.000Z', true],
  ['p_cat_20261231_k0816', 'scorpgames', "Acertei tudo kkkkkk", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7525499334826200326.mp4', '2026-12-31T09:32:00.000Z', true],
  ['p_cat_20261231_k0817', 'scorpgames', "Roubei o Brainrot dele por vingança no PUBG Mobile", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7678127977615379719.mp4', '2026-12-31T09:31:00.000Z', true],
  ['p_cat_20261231_k0818', 'scorpgames', "Tá errado isso aí", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7585679753990950164.mp4', '2026-12-31T09:30:00.000Z', true],
  ['p_cat_20261231_k0819', 'scorpgames', "Que que tá acontecendo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7648282512283700511.mp4', '2026-12-31T09:29:00.000Z', true],
  ['p_cat_20261231_k0820', 'scorpgames', "Free Fire x Ben 10: dois conjuntos femininos da parceria", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719293634436271412.mp4', '2026-12-31T09:28:00.000Z', true],
  ['p_cat_20261231_k0821', 'scorpgames', "Esse cara é sensacional", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7659867996944403743.mp4', '2026-12-31T09:27:00.000Z', true],
  ['p_cat_20261231_k0822', 'scorpgames', "Fala turma! Se liga só nas novidades que estão chegando", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7659242796016012564.mp4', '2026-12-31T09:26:00.000Z', true],
  ['p_cat_20261231_k0823', 'scorpgames', "Paulinho adotando dois cachorros ‍", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7700332543463214356.mp4', '2026-12-31T09:25:00.000Z', true],
  ['p_cat_20261231_k0824', 'scorpgames', "Difícil com ela roubando", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7590197072159067413.mp4', '2026-12-31T09:24:00.000Z', true],
  ['p_cat_20261231_k0825', 'scorpgames', "Ninguém mexe com o nosso gabe", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7654329795534146846.mp4', '2026-12-31T09:23:00.000Z', true],
  ['p_cat_20261231_k0826', 'scorpgames', "Tô certo! Consegui me tornar um Kage! Quem vai me desafiar agora", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7667033159342574869.mp4', '2026-12-31T09:22:00.000Z', true],
  ['p_cat_20261231_k0827', 'scorpgames', "Depois de nós, vai ser nós de novo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7713633901318638868.mp4', '2026-12-31T09:21:00.000Z', true],
  ['p_cat_20261231_k0828', 'scorpgames', "Tô virando profissional nessa parada aqui!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7589020861496053012.mp4', '2026-12-31T09:20:00.000Z', true],
  ['p_cat_20261231_k0829', 'scorpgames', "Vish ia dar não", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7607531043444231445.mp4', '2026-12-31T09:19:00.000Z', true],
  ['p_cat_20261231_k0830', 'scorpgames', "Treino de perna ta pago", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7608691000659234066.mp4', '2026-12-31T09:18:00.000Z', true],
  ['p_cat_20261231_k0831', 'scorpgames', "Venha desafiar a Raposa de 9 caudas do NARUTO no PUBG Mobile", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7666634629838949653.mp4', '2026-12-31T09:17:00.000Z', true],
  ['p_cat_20261231_k0832', 'scorpgames', "Hit novo kkkkkkkk", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7591230846275833108.mp4', '2026-12-31T09:16:00.000Z', true],
  ['p_cat_20261231_k0833', 'scorpgames', "Sempre deixo pra última hora kkkkkk", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7588277311431052564.mp4', '2026-12-31T09:15:00.000Z', true],
  ['p_cat_20261231_k0834', 'scorpgames', "Nois fica rico", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7549950391136357688.mp4', '2026-12-31T09:14:00.000Z', true],
  ['p_cat_20261231_k0835', 'scorpgames', "Trouxe a taça pra casa", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7661025252515925255.mp4', '2026-12-31T09:13:00.000Z', true],
  ['p_cat_20261231_k0836', 'scorpcinema', "A Geórgia é tão forte", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7118015578845039877.mp4', '2026-12-31T09:12:00.000Z', true],
  ['p_cat_20261231_k0837', 'scorpcinema', "Eles mereciam um final digno!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7106673264440757510.mp4', '2026-12-31T09:11:00.000Z', true],
  ['p_cat_20261231_k0838', 'scorpcinema', "“Há mais felicidade em dar do que receber.” Atos 20:35.", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7641726018197245200.mp4', '2026-12-31T09:10:00.000Z', true],
  ['p_cat_20261231_k0839', 'scorpcinema', "Ela foi fazer uma boa ação e vai receber um processo por isso", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7632077774274006273.mp4', '2026-12-31T09:09:00.000Z', true],
  ['p_cat_20261231_k0840', 'scorpesportes', "FINALZINHO DO ANO E O RAPHINHA LANÇOU O ROMÂNTICO! O craque", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724793810630364468.mp4', '2026-12-31T09:08:00.000Z', true],
  ['p_cat_20261231_k0841', 'scorpnoticias', "A cada seis segundos, um aparelho de ar-condicionado sai", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7717755363889597704.mp4', '2026-12-31T09:07:00.000Z', true],
  ['p_cat_20261231_k0842', 'scorpnoticias', "Um espetáculo da natureza surpreendeu banhistas na Praia", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725207445470989620.mp4', '2026-12-31T09:06:00.000Z', true],
  ['p_cat_20261231_k0843', 'scorpnoticias', "O drama da suçuarana: a puma Luzia ficou cega", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725071661338266902.mp4', '2026-12-31T09:05:00.000Z', true],
  ['p_cat_20261231_k0844', 'scorpnoticias', "Na última sexta-feira, 11, inspirada na animação 'Up: Altas", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7718788134972017940.mp4', '2026-12-31T09:04:00.000Z', true],
  ['p_cat_20261231_k0845', 'scorpnoticias', "Bolo resistente O sol de Mato Grosso não deu trégua, mas", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725164688929000756.mp4', '2026-12-31T09:03:00.000Z', true],
  ['p_cat_20261231_k0846', 'scorpnoticias', "CAMINHADA ESPACIAL Dois astronautas estão realizando", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722974226281532724.mp4', '2026-12-31T09:02:00.000Z', true],
  ['p_cat_20261231_k0847', 'scorpnoticias', "Um termômetro de rua marcou 39°C na região da estação Santa", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725243489902021909.mp4', '2026-12-31T09:01:00.000Z', true],
  ['p_cat_20261231_k0848', 'scorpnoticias', "O Brasil já conhece seus adversários na fase de grupos", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7718108478702701831.mp4', '2026-12-31T09:00:00.000Z', true],
  ['p_cat_20261231_k0849', 'scorpnoticias', "Qual é o gato mais barulhento do mundo? É o Donut,", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721849983695146262.mp4', '2026-12-31T08:59:00.000Z', true],
  ['p_cat_20261231_k0850', 'scorpnoticias', "Capacete protege na pista. Mas, se você trabalha por conta,", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725188627172445441.mp4', '2026-12-31T08:58:00.000Z', true],
  ['p_cat_20261231_k0851', 'scorpnoticias', "Três robôs, cerca de quatro quilômetros por dia cada um. Essa", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719958813696199956.mp4', '2026-12-31T08:57:00.000Z', true],
  ['p_cat_20261231_k0852', 'scorpculinaria', "Nhoque de abóbora com guanciale Uma das minhas massas favoritas!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7698404791231417620.mp4', '2026-12-31T08:56:00.000Z', true],
  ['p_cat_20261231_k0853', 'scorpculinaria', "Torta Snickers sem leite e vegana", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7686514720274140423.mp4', '2026-12-31T08:55:00.000Z', true],
  ['p_cat_20261231_k0854', 'scorpculinaria', "Como eu fiz twix em casa e essa versão é um twix sem leite", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7677711737386323218.mp4', '2026-12-31T08:54:00.000Z', true],
  ['p_cat_20261231_k0855', 'scorpcinema', "Esse último ep dói tanto", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7121462952435272966.mp4', '2026-12-31T08:53:00.000Z', true],
  ['p_cat_20261231_k0856', 'scorpcinema', "A carinha da Geórgia :(", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7119894370559511813.mp4', '2026-12-31T08:52:00.000Z', true],
  ['p_cat_20261231_k0857', 'scorpcinema', "A teoria do Javier-- a Sofia no final indo embora com o Raul", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7118127600932883717.mp4', '2026-12-31T08:51:00.000Z', true],
  ['p_cat_20261231_k0858', 'scorpcinema', "Esse último episódio", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7101042922602204421.mp4', '2026-12-31T08:50:00.000Z', true],
  ['p_cat_20261231_k0859', 'scorpcinema', "Ela deixou ele usar a porta dos fundos Kingsman Serviço", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7622298509701647632.mp4', '2026-12-31T08:49:00.000Z', true],
  ['p_cat_20261231_k0860', 'scorpcinema', "Os pais do Danny Ocean! Margot Robbie e Bradley Cooper", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724092252900920577.mp4', '2026-12-31T08:48:00.000Z', true],
  ['p_cat_20261231_k0861', 'scorpesportes', "Que golaço do Alex no Jogo das Estrelas!", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724140715151871284.mp4', '2026-12-31T08:47:00.000Z', true],
  ['p_cat_20261231_k0862', 'scorpesportes', "Deyverson revela 'muitos contatos' de clubes para a temporada", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724121065063976244.mp4', '2026-12-31T08:46:00.000Z', true],
  ['p_cat_20261231_k0863', 'scorpesportes', "Kkkkkkkkkkkkkkkkk os caras são fod*", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724785971014667540.mp4', '2026-12-31T08:45:00.000Z', true],
  ['p_cat_20261231_k0864', 'scorpesportes', "Vini jr. tá até dando aula de dança pro serge ibaka, jogador", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724772385160727829.mp4', '2026-12-31T08:44:00.000Z', true],
  ['p_cat_20261231_k0865', 'scorpesportes', "MAIS EMOÇÃO DO QUE RAZÃO! André Rizek analisou a postura", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724765008676097300.mp4', '2026-12-31T08:43:00.000Z', true],
  ['p_cat_20261231_k0866', 'scorpesportes', "O melhor vídeo da dupla! Simplesmente e Speed tenta", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719607449208081665.mp4', '2026-12-31T08:42:00.000Z', true],
  ['p_cat_20261231_k0867', 'scorpesportes', "ANTHONY DAVIS MAL SABIA O QUE ESTAVA POR VIR! Em 2024,", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724817628094549269.mp4', '2026-12-31T08:41:00.000Z', true],
];
// v64+ lote 1000/5000 (31/12): 119 shortsOnly 480p.
const CATEGORY_SEED_POSTS_22 = [
  ['p_cat_20261231_k0868', 'scorppodcasts', "Realidade do Alemão", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7691007844308618514.mp4', '2026-12-31T10:57:00.000Z', true],
  ['p_cat_20261231_k0869', 'scorppodcasts', "Makhachev saiu da luta e o Prates tem um palpite", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725111160030235924.mp4', '2026-12-31T10:56:00.000Z', true],
  ['p_cat_20261231_k0870', 'scorppodcasts', "Luquet4 já viu mais assalto em SP que no Rio", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724544458200583444.mp4', '2026-12-31T10:55:00.000Z', true],
  ['p_cat_20261231_k0871', 'scorppodcasts', "Balestrin e tiozão avaliaram o shape do Toguro", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7723646067530730773.mp4', '2026-12-31T10:54:00.000Z', true],
  ['p_cat_20261231_k0872', 'scorppodcasts', "Luquet4 perdeu 200 mil na final do Flamengo x São Paulo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724532024840703253.mp4', '2026-12-31T10:53:00.000Z', true],
  ['p_cat_20261231_k0873', 'scorppodcasts', "O famoso canguru perneta", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7709927273025113352.mp4', '2026-12-31T10:52:00.000Z', true],
  ['p_cat_20261231_k0874', 'scorppodcasts', "Leandro Karnal no Flow 2", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7644257223249612050.mp4', '2026-12-31T10:51:00.000Z', true],
  ['p_cat_20261231_k0875', 'scorpbrasil', "Tio Nog é aulas", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7707786341085482260.mp4', '2026-12-31T10:50:00.000Z', true],
  ['p_cat_20261231_k0876', 'scorppodcasts', "Críticas ao governo e insegurança crescente", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7677745449524251922.mp4', '2026-12-31T10:49:00.000Z', true],
  ['p_cat_20261231_k0877', 'scorppodcasts', "Cocielo contou por que comprou a casa dos sonhos da mãe", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7723349607387876628.mp4', '2026-12-31T10:48:00.000Z', true],
  ['p_cat_20261231_k0878', 'scorppodcasts', "Carnívoro, MC Jacaré", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7694773043868060946.mp4', '2026-12-31T10:47:00.000Z', true],
  ['p_cat_20261231_k0879', 'scorppodcasts', "O Raul Gil chamou o G15 no palco de G5", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724373546453028116.mp4', '2026-12-31T10:46:00.000Z', true],
  ['p_cat_20261231_k0880', 'scorppodcasts', "Criação do Ministério da Segurança", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7677708374057815314.mp4', '2026-12-31T10:45:00.000Z', true],
  ['p_cat_20261231_k0881', 'scorppodcasts', "Leandro Karnal no Flow", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7644258767693024519.mp4', '2026-12-31T10:44:00.000Z', true],
  ['p_cat_20261231_k0882', 'scorppodcasts', "Luquet4 comprou um terreno que valorizou 4x", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724907379732581652.mp4', '2026-12-31T10:43:00.000Z', true],
  ['p_cat_20261231_k0883', 'scorppodcasts', "A rotina de uma mulher CEO bilionária", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720653312290360584.mp4', '2026-12-31T10:42:00.000Z', true],
  ['p_cat_20261231_k0884', 'scorppodcasts', "Michael Jackson era meu fã", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7711739183424982278.mp4', '2026-12-31T10:41:00.000Z', true],
  ['p_cat_20261231_k0885', 'scorppodcasts', "Luquet4 morou um mês e meio na casa do Toguro", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722317836089134357.mp4', '2026-12-31T10:40:00.000Z', true],
  ['p_cat_20261231_k0886', 'scorpbrasil', "Toda quebrada tem um Buiu", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7713776160890539285.mp4', '2026-12-31T10:39:00.000Z', true],
  ['p_cat_20261231_k0887', 'scorppodcasts', "Tempo perdido", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7688397668384607508.mp4', '2026-12-31T10:38:00.000Z', true],
  ['p_cat_20261231_k0888', 'scorppodcasts', "Tcar chegou no Rancho do Balestrin", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722933386880519445.mp4', '2026-12-31T10:37:00.000Z', true],
  ['p_cat_20261231_k0889', 'scorppodcasts', "Mateus Solano fala sobre seu personagem Félix", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7410894118332878086.mp4', '2026-12-31T10:36:00.000Z', true],
  ['p_cat_20261231_k0890', 'scorppodcasts', "Luquet4 é o amigo número 1 da matemática", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722277092112600341.mp4', '2026-12-31T10:35:00.000Z', true],
  ['p_cat_20261231_k0891', 'scorppodcasts', "Acho que o cara tá muito rico", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725168156389526805.mp4', '2026-12-31T10:34:00.000Z', true],
  ['p_cat_20261231_k0892', 'scorpbrasil', "Brasil x Portugal vai pegar fogo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7715593561219042561.mp4', '2026-12-31T10:33:00.000Z', true],
  ['p_cat_20261231_k0893', 'scorppodcasts', "O dia em que Cabelinho postou a música de TZ", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7723632678192418069.mp4', '2026-12-31T10:32:00.000Z', true],
  ['p_cat_20261231_k0894', 'scorppodcasts', "Genro do Craque Neto", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7696393759445060885.mp4', '2026-12-31T10:31:00.000Z', true],
  ['p_cat_20261231_k0895', 'scorpbrasil', "A seleção brasileira de freestyle mandou o recado", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7715253232196422920.mp4', '2026-12-31T10:30:00.000Z', true],
  ['p_cat_20261231_k0896', 'scorppodcasts', "Kevin saiu escondido da Ucrânia pra assinar com o Fulham", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7723947344533654805.mp4', '2026-12-31T10:29:00.000Z', true],
  ['p_cat_20261231_k0897', 'scorpbrasil', "Deus abençoe nossa quebrada", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719267420568849684.mp4', '2026-12-31T10:28:00.000Z', true],
  ['p_cat_20261231_k0898', 'scorppodcasts', "Sgt. Castro opina sobre comercial do BK contra Neymar", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7632292750255312146.mp4', '2026-12-31T10:27:00.000Z', true],
  ['p_cat_20261231_k0899', 'scorppodcasts', "Toguro tá com o shape melhor que o do Cariri", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725168115016895765.mp4', '2026-12-31T10:26:00.000Z', true],
  ['p_cat_20261231_k0900', 'scorppodcasts', "Sgt. Castro conta ocorrência inusitada", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7629469108764986642.mp4', '2026-12-31T10:25:00.000Z', true],
  ['p_cat_20261231_k0901', 'scorppodcasts', "Toguro mandou 240 litros e ele tem até hoje", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7724438497066487060.mp4', '2026-12-31T10:24:00.000Z', true],
  ['p_cat_20261231_k0902', 'scorppodcasts', "Julião vai ter que aprender a comandar a fazenda", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722933043744263444.mp4', '2026-12-31T10:23:00.000Z', true],
  ['p_cat_20261231_k0903', 'scorppodcasts', "Músicos executam o hino e abrem o confronto", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7677751024714599687.mp4', '2026-12-31T10:22:00.000Z', true],
  ['p_cat_20261231_k0904', 'scorppodcasts', "Richard quase morreu com Mounjaro", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721840669395881237.mp4', '2026-12-31T10:21:00.000Z', true],
  ['p_cat_20261231_k0905', 'scorppodcasts', "Richard arrumou um rancho pro Balestrin", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720801403089734933.mp4', '2026-12-31T10:20:00.000Z', true],
  ['p_cat_20261231_k0906', 'scorppodcasts', "Julião anda amarrado?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7716020925115796756.mp4', '2026-12-31T10:19:00.000Z', true],
  ['p_cat_20261231_k0907', 'scorppodcasts', "Cariani elogia o interior", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7715088786576755969.mp4', '2026-12-31T10:18:00.000Z', true],
  ['p_cat_20261231_k0908', 'scorppodcasts', "Leandro Karnal no Flow 3", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7644258645479263495.mp4', '2026-12-31T10:17:00.000Z', true],
  ['p_cat_20261231_k0909', 'scorppodcasts', "Julião quase ficou cego", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7723342917774937396.mp4', '2026-12-31T10:16:00.000Z', true],
  ['p_cat_20261231_k0910', 'scorppodcasts', "O Felipe Neto do antigo testamento", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7423517319793511686.mp4', '2026-12-31T10:15:00.000Z', true],
  ['p_cat_20261231_k0911', 'scorppodcasts', "Transmissível", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7689621689994382610.mp4', '2026-12-31T10:14:00.000Z', true],
  ['p_cat_20261231_k0912', 'scorppodcasts', "Bistecone fez uma máscara do Cariani", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7717459768134356245.mp4', '2026-12-31T10:13:00.000Z', true],
  ['p_cat_20261231_k0913', 'scorppodcasts', "Balestrin finalmente vai fazer o exame do toque", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7713980479996792116.mp4', '2026-12-31T10:12:00.000Z', true],
  ['p_cat_20261231_k0914', 'scorppodcasts', "É o jacaré", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7694759765381057800.mp4', '2026-12-31T10:11:00.000Z', true],
  ['p_cat_20261231_k0915', 'scorppodcasts', "Sergio Sacani fala sobre o fim do Ciência Sem Fim", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7566903196216462603.mp4', '2026-12-31T10:10:00.000Z', true],
  ['p_cat_20261231_k0916', 'scorppodcasts', "Brasileiro trabalha pouco ou o chinês trabalha muito?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7451715035040206086.mp4', '2026-12-31T10:09:00.000Z', true],
  ['p_cat_20261231_k0917', 'scorppodcasts', "A primeira vez que o Kibe Loco conheceu o Peçanha", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7423131576378346757.mp4', '2026-12-31T10:08:00.000Z', true],
  ['p_cat_20261231_k0918', 'scorppodcasts', "Tatá Barok fala sobre a Bíblia", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7409823890106518789.mp4', '2026-12-31T10:07:00.000Z', true],
  ['p_cat_20261231_k0919', 'scorpbrasil', "Aquele MC que sempre perde e diz que foi roubado", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719640140070522132.mp4', '2026-12-31T10:06:00.000Z', true],
  ['p_cat_20261231_k0920', 'scorpbrasil', "Troca Rima com Nog, Xamã e Major RD", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720404202345729301.mp4', '2026-12-31T10:05:00.000Z', true],
  ['p_cat_20261231_k0921', 'scorppodcasts', "A Blogueirinha se arrependeu de ter convidado a Erika Hilton", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7416421259703192837.mp4', '2026-12-31T10:04:00.000Z', true],
  ['p_cat_20261231_k0922', 'scorppodcasts', "Propostas para combater a criminalidade", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7677750328267230472.mp4', '2026-12-31T10:03:00.000Z', true],
  ['p_cat_20261231_k0923', 'scorppodcasts', "Romeu Zema no Inteligência Ltda 6", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7635101918569778450.mp4', '2026-12-31T10:02:00.000Z', true],
  ['p_cat_20261231_k0924', 'scorpbrasil', "Quem estava lá?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7706295502052134165.mp4', '2026-12-31T10:01:00.000Z', true],
  ['p_cat_20261231_k0925', 'scorppodcasts', "Sgt. Nantes explica como educa seus filhos", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7631321794787544328.mp4', '2026-12-31T10:00:00.000Z', true],
  ['p_cat_20261231_k0926', 'scorpbrasil', "Mas eu não tenho onde guardar", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7686666357521370389.mp4', '2026-12-31T09:59:00.000Z', true],
  ['p_cat_20261231_k0927', 'scorpbrasil', "Txeeeee, não entendi nada", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7715489379346566421.mp4', '2026-12-31T09:58:00.000Z', true],
  ['p_cat_20261231_k0928', 'scorppodcasts', "O assentamento na Quimbanda", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7493152515446344966.mp4', '2026-12-31T09:57:00.000Z', true],
  ['p_cat_20261231_k0929', 'scorpbrasil', "Ike rimou muito no Duelo Nacional", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7711370221554027796.mp4', '2026-12-31T09:56:00.000Z', true],
  ['p_cat_20261231_k0930', 'scorppodcasts', "Alexandre de Moraes mandou a Polícia Federal investigar", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7416674452890488070.mp4', '2026-12-31T09:55:00.000Z', true],
  ['p_cat_20261231_k0931', 'scorppodcasts', "Análise e revisão de contratos no caso Banco Master", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7681337218618641680.mp4', '2026-12-31T09:54:00.000Z', true],
  ['p_cat_20261231_k0932', 'scorppodcasts', "Oração sincera: o poder da simplicidade", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7635795802333498631.mp4', '2026-12-31T09:53:00.000Z', true],
  ['p_cat_20261231_k0933', 'scorpbrasil', "Trouxe barras quentes", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7707021031394807060.mp4', '2026-12-31T09:52:00.000Z', true],
  ['p_cat_20261231_k0934', 'scorppodcasts', "Investigação sobre uso de aeronaves de luxo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7681334949693148432.mp4', '2026-12-31T09:51:00.000Z', true],
  ['p_cat_20261231_k0935', 'scorppodcasts', "Tatá Barok fala sobre o inferno", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7416723222357396741.mp4', '2026-12-31T09:50:00.000Z', true],
  ['p_cat_20261231_k0936', 'scorpbrasil', "Reflexões do tio", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7715583852881775892.mp4', '2026-12-31T09:49:00.000Z', true],
  ['p_cat_20261231_k0937', 'scorppodcasts', "Discussão de pagamento no caso Banco Master", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7681002570860530964.mp4', '2026-12-31T09:48:00.000Z', true],
  ['p_cat_20261231_k0938', 'scorppodcasts', "Só pros íntimos", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720017156380888326.mp4', '2026-12-31T09:47:00.000Z', true],
  ['p_cat_20261231_k0939', 'scorppodcasts', "Primeiro debate presidencial 2026", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7677746651636698375.mp4', '2026-12-31T09:46:00.000Z', true],
  ['p_cat_20261231_k0940', 'scorppodcasts', "Romeu Zema no Inteligência Ltda 5", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7635101783353838866.mp4', '2026-12-31T09:45:00.000Z', true],
  ['p_cat_20261231_k0941', 'scorppodcasts', "Wesley Alemão x Luva de Pedreiro", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720004418355072277.mp4', '2026-12-31T09:44:00.000Z', true],
  ['p_cat_20261231_k0942', 'scorppodcasts', "Brasil dividido: entenda o eleitor brasileiro", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7636067018814344455.mp4', '2026-12-31T09:43:00.000Z', true],
  ['p_cat_20261231_k0943', 'scorppodcasts', "Ciência, fé e propósito: encontrando Deus na vida", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7635795154707762450.mp4', '2026-12-31T09:42:00.000Z', true],
  ['p_cat_20261231_k0944', 'scorppodcasts', "Romeu Zema no Inteligência Ltda 9", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7635107149231754514.mp4', '2026-12-31T09:41:00.000Z', true],
  ['p_cat_20261231_k0945', 'scorppodcasts', "Romeu Zema no Inteligência Ltda 7", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7635102829836897543.mp4', '2026-12-31T09:40:00.000Z', true],
  ['p_cat_20261231_k0946', 'scorppodcasts', "Tatá Barok fala sobre a Universal", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7408977172507004166.mp4', '2026-12-31T09:39:00.000Z', true],
  ['p_cat_20261231_k0947', 'scorppodcasts', "Eleições 2026: prioridades do eleitor", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7677707795281612039.mp4', '2026-12-31T09:38:00.000Z', true],
  ['p_cat_20261231_k0948', 'scorppodcasts', "Caso Banco Master: o que diz a defesa sobre a análise do contrato?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7681339524009430288.mp4', '2026-12-31T09:37:00.000Z', true],
  ['p_cat_20261231_k0949', 'scorppodcasts', "Disputa eleitoral 2026", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7636067231964695816.mp4', '2026-12-31T09:36:00.000Z', true],
  ['p_cat_20261231_k0950', 'scorppodcasts', "Uma das cenas mais memoráveis da TV brasileira", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7410933001464466693.mp4', '2026-12-31T09:35:00.000Z', true],
  ['p_cat_20261231_k0951', 'scorppodcasts', "O Brasil está agindo de forma inconsequente no tarifaço", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7535127927193652486.mp4', '2026-12-31T09:34:00.000Z', true],
  ['p_cat_20261231_k0952', 'scorpbrasil', "Presente de Natal no Flow", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722280117594098965.mp4', '2026-12-31T09:33:00.000Z', true],
  ['p_cat_20261231_k0953', 'scorppodcasts', "Superchat não perdoa", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719253243724942599.mp4', '2026-12-31T09:32:00.000Z', true],
  ['p_cat_20261231_k0954', 'scorppodcasts', "G15 bagunceiro", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7687507690838445333.mp4', '2026-12-31T09:31:00.000Z', true],
  ['p_cat_20261231_k0955', 'scorppodcasts', "Romeu Zema no Inteligência Ltda 10", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7635109166956301586.mp4', '2026-12-31T09:30:00.000Z', true],
  ['p_cat_20261231_k0956', 'scorppodcasts', "O GTA 6 vai mudar tudo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7385686698623044869.mp4', '2026-12-31T09:29:00.000Z', true],
  ['p_cat_20261231_k0957', 'scorppodcasts', "Romeu Zema no Inteligência Ltda", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7635107027022515463.mp4', '2026-12-31T09:28:00.000Z', true],
  ['p_cat_20261231_k0958', 'scorppodcasts', "A verdadeira história sobre a história do Pedrinho Matador", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7411288937999731974.mp4', '2026-12-31T09:27:00.000Z', true],
  ['p_cat_20261231_k0959', 'scorppodcasts', "Ele cantou o hit da virada quase sem voz", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7725307476375129364.mp4', '2026-12-31T09:26:00.000Z', true],
  ['p_cat_20261231_k0960', 'scorppodcasts', "Cobrança e prazos no caso Banco Master", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7681338560145935632.mp4', '2026-12-31T09:25:00.000Z', true],
  ['p_cat_20261231_k0961', 'scorppodcasts', "A luta do ano: Tiringa vs Paulinho Gogó", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7445078199916137784.mp4', '2026-12-31T09:24:00.000Z', true],
  ['p_cat_20261231_k0962', 'scorpbrasil', "Essa o Nog chutou", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7717772696053910790.mp4', '2026-12-31T09:23:00.000Z', true],
  ['p_cat_20261231_k0963', 'scorpbrasil', "FBC veio sem massagem na mensagem", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7713737458919427349.mp4', '2026-12-31T09:22:00.000Z', true],
  ['p_cat_20261231_k0964', 'scorppodcasts', "Mestra Avinash conta sobre os avisos das entidades", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7493312170076228919.mp4', '2026-12-31T09:21:00.000Z', true],
  ['p_cat_20261231_k0965', 'scorppodcasts', "Vicky Vanilla e as ameaças", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7424968700618362118.mp4', '2026-12-31T09:20:00.000Z', true],
  ['p_cat_20261231_k0966', 'scorppodcasts', "Lula e Haddad: o sinal de alerta para o mercado", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7636071555415428360.mp4', '2026-12-31T09:19:00.000Z', true],
  ['p_cat_20261231_k0967', 'scorpbrasil', "Calma aí, não precisa imaginar", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721478299251182868.mp4', '2026-12-31T09:18:00.000Z', true],
  ['p_cat_20261231_k0968', 'scorpbrasil', "É hit que fala?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7715196491052387605.mp4', '2026-12-31T09:17:00.000Z', true],
  ['p_cat_20261231_k0969', 'scorpbrasil', "Cantando essa no beat do Snoop é cinema", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7708816519962266900.mp4', '2026-12-31T09:16:00.000Z', true],
  ['p_cat_20261231_k0970', 'scorppodcasts', "A galera toda é cheiradora", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7408737649504341253.mp4', '2026-12-31T09:15:00.000Z', true],
  ['p_cat_20261231_k0971', 'scorppodcasts', "Caso Banco Master: apurações sobre jatos e helicópteros", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7681339035545079041.mp4', '2026-12-31T09:14:00.000Z', true],
  ['p_cat_20261231_k0972', 'scorpbrasil', "Festa naquela sinergia com o DJ", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7722623157760232725.mp4', '2026-12-31T09:13:00.000Z', true],
  ['p_cat_20261231_k0973', 'scorppodcasts', "Decisão judicial no caso Banco Master", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7681001815541828884.mp4', '2026-12-31T09:12:00.000Z', true],
  ['p_cat_20261231_k0974', 'scorppodcasts', "Como vencer em todas as áreas da vida", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720656223221124360.mp4', '2026-12-31T09:11:00.000Z', true],
  ['p_cat_20261231_k0975', 'scorppodcasts', "Por que é tão difícil seguir o caminho de Deus?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720654620527168769.mp4', '2026-12-31T09:10:00.000Z', true],
  ['p_cat_20261231_k0976', 'scorpbrasil', "FBC homenageando o Matéria Prima", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7717772219463568660.mp4', '2026-12-31T09:09:00.000Z', true],
  ['p_cat_20261231_k0977', 'scorppodcasts', "Vick Vanilla é uma farsa?", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7419319182308674821.mp4', '2026-12-31T09:08:00.000Z', true],
  ['p_cat_20261231_k0978', 'scorppodcasts', "É praticamente impossível sair dessa situação", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7405341268831669509.mp4', '2026-12-31T09:07:00.000Z', true],
  ['p_cat_20261231_k0979', 'scorppodcasts', "Livre-arbítrio", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7410070578255744262.mp4', '2026-12-31T09:06:00.000Z', true],
  ['p_cat_20261231_k0980', 'scorppodcasts', "A origem de Deus", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7540359923629116678.mp4', '2026-12-31T09:05:00.000Z', true],
  ['p_cat_20261231_k0981', 'scorppodcasts', "Ten. Danúbio conta a história do seu próprio sequestro", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7631542171899907335.mp4', '2026-12-31T09:04:00.000Z', true],
  ['p_cat_20261231_k0982', 'scorpbrasil', "Rima muito", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7717852663110552852.mp4', '2026-12-31T09:03:00.000Z', true],
  ['p_cat_20261231_k0983', 'scorpbrasil', "Isso é um assalto, vim roubar sua atenção", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721121303813475590.mp4', '2026-12-31T09:02:00.000Z', true],
  ['p_cat_20261231_k0984', 'scorppodcasts', "Limpeza de energias", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7536296794330778936.mp4', '2026-12-31T09:01:00.000Z', true],
  ['p_cat_20261231_k0985', 'scorpbrasil', "Hoje eu tô na praia e tô feliz", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720054929943055637.mp4', '2026-12-31T09:00:00.000Z', true],
  ['p_cat_20261231_k0986', 'scorppodcasts', "Tatá Barok fala sobre luciferianismo", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7409685031305694470.mp4', '2026-12-31T08:59:00.000Z', true],
];
// v64+ lote 1000/5000 (31/12): 14 shortsOnly 480p.
const CATEGORY_SEED_POSTS_23 = [
  ['p_cat_20261231_k0987', 'scorpbrasil', "Festa no beat do Tyler", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721516035739864321.mp4', '2026-12-31T11:03:00.000Z', true],
  ['p_cat_20261231_k0988', 'scorppodcasts', "Análise judicial sobre contratos e consultorias", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7681336578563771664.mp4', '2026-12-31T11:02:00.000Z', true],
  ['p_cat_20261231_k0989', 'scorppodcasts', "Opinião polêmica de Tatá Barok", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7410782749331639557.mp4', '2026-12-31T11:01:00.000Z', true],
  ['p_cat_20261231_k0990', 'scorppodcasts', "Ela é mãe solteira", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7688059408898673941.mp4', '2026-12-31T11:00:00.000Z', true],
  ['p_cat_20261231_k0991', 'scorppodcasts', "Lilith deu a maçã para Eva", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7410469117448244485.mp4', '2026-12-31T10:59:00.000Z', true],
  ['p_cat_20261231_k0992', 'scorppodcasts', "Regras do confronto e dinâmica de perguntas", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7677748659076861192.mp4', '2026-12-31T10:58:00.000Z', true],
  ['p_cat_20261231_k0993', 'scorpbrasil', "A palavra que sempre faz o Magrão vencer", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7710049329817341204.mp4', '2026-12-31T10:57:00.000Z', true],
  ['p_cat_20261231_k0994', 'scorpbrasil', "No fim da gravação teve que rolar umas rimas", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7720750080323570965.mp4', '2026-12-31T10:56:00.000Z', true],
  ['p_cat_20261231_k0995', 'scorpbrasil', "Estão falando que eu estou cheio do dinheiro", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7718159274370796821.mp4', '2026-12-31T10:55:00.000Z', true],
  ['p_cat_20261231_k0996', 'scorppodcasts', "Dá trabalho ter uma Ferrari", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7455816485240409350.mp4', '2026-12-31T10:54:00.000Z', true],
  ['p_cat_20261231_k0997', 'scorpbrasil', "Quando junta os três", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7721523022703791366.mp4', '2026-12-31T10:53:00.000Z', true],
  ['p_cat_20261231_k0998', 'scorppodcasts', "Pablo Marçal pode se tornar candidato a presidente", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7412766095402093829.mp4', '2026-12-31T10:52:00.000Z', true],
  ['p_cat_20261231_k0999', 'scorpbrasil', "Usou o bordão, é fatality na hora", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7710049319096798516.mp4', '2026-12-31T10:51:00.000Z', true],
  ['p_cat_20261231_k1000', 'scorpbrasil', "Invadi a sede e desafiei a equipe", 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/7719571463887392020.mp4', '2026-12-31T10:50:00.000Z', true],
];
// v82+ meta 5000 (31/12): 111 shortsOnly.
const CATEGORY_SEED_POSTS_24 = [
  ['p_cat_20261231_k1001', 'scorpmusica', "E meme kk", 'gh:videos-5000-b/7039156298595814661', '2026-12-31T12:03:00.000Z', true, true],
  ['p_cat_20261231_k1002', 'scorpmemes', "Segundo minha mãe o medo dela é esse no dia 30", 'gh:videos-5000-b/7053915848750255365', '2026-12-31T12:02:00.000Z', true, true],
  ['p_cat_20261231_k1003', 'scorpbrasil', "use com moderação", 'gh:videos-5000-b/7138121069403081989', '2026-12-31T12:01:00.000Z', true, true],
  ['p_cat_20261231_k1004', 'scorpmemes', "Quem tem amor a vida entende os sinais", 'gh:videos-5000-b/7143996837513399557', '2026-12-31T12:00:00.000Z', true, true],
  ['p_cat_20261231_k1005', 'scorpmusica', "Compartilhem ai kk", 'gh:videos-5000-b/7196416687401405701', '2026-12-31T11:59:00.000Z', true, true],
  ['p_cat_20261231_k1006', 'scorpmemes', "o papai tá bonitão", 'gh:videos-5000-b/7205633811219057925', '2026-12-31T11:58:00.000Z', true, true],
  ['p_cat_20261231_k1007', 'scorpbrasil', "deu torcicolo", 'gh:videos-5000-b/7221968219148537093', '2026-12-31T11:57:00.000Z', true, true],
  ['p_cat_20261231_k1008', 'scorpesportes', "Comprei uma máquina de soco pra treinar para próxima luta, cruel", 'gh:videos-5000-b/7234669559947545862', '2026-12-31T11:56:00.000Z', true, true],
  ['p_cat_20261231_k1009', 'scorpgames', "Partiu spider slack para sempre!!!", 'gh:videos-5000-b/7383831740017675526', '2026-12-31T11:55:00.000Z', true, true],
  ['p_cat_20261231_k1010', 'scorpmemes', "•• TERAPIA AO VIVO Vida Loka e", 'gh:videos-5000-b/7390784735703813377', '2026-12-31T11:54:00.000Z', true, true],
  ['p_cat_20261231_k1011', 'scorpmemes', "•• parte 06 - OBRIGADO meu NOVO ESPECIAL DE STAND U", 'gh:videos-5000-b/7413085375809195285', '2026-12-31T11:53:00.000Z', true, true],
  ['p_cat_20261231_k1012', 'scorpbrasil', "Meu pai desistiu", 'gh:videos-5000-b/7418372992117280006', '2026-12-31T11:52:00.000Z', true, true],
  ['p_cat_20261231_k1013', 'scorpmemes', "e nem é meme kkkkk", 'gh:videos-5000-b/7426529025310346501', '2026-12-31T11:51:00.000Z', true, true],
  ['p_cat_20261231_k1014', 'scorpbrasil', "O sensível", 'gh:videos-5000-b/7460606698890349829', '2026-12-31T11:50:00.000Z', true, true],
  ['p_cat_20261231_k1015', 'scorpgames', "1 lei de Newton", 'gh:videos-5000-b/7460674578147200262', '2026-12-31T11:49:00.000Z', true, true],
  ['p_cat_20261231_k1016', 'scorpculinaria', "Viram os Milagres da limpeza na prova do Anjo? Tinha que ser Cif Limp", 'gh:videos-5000-b/7473562635842112823', '2026-12-31T11:48:00.000Z', true, true],
  ['p_cat_20261231_k1017', 'scorpculinaria', "Agora você também já sabe né?? Pra fugir do paredão de gordura, s", 'gh:videos-5000-b/7475450943153179959', '2026-12-31T11:47:00.000Z', true, true],
  ['p_cat_20261231_k1018', 'scorpgames', "Homem aranha para sempre!!!", 'gh:videos-5000-b/7480583825609854263', '2026-12-31T11:46:00.000Z', true, true],
  ['p_cat_20261231_k1019', 'scorpbrasil', "Dessa vez ia, o Lucas chegou e atrapalhou tudo", 'gh:videos-5000-b/7511937168647032120', '2026-12-31T11:45:00.000Z', true, true],
  ['p_cat_20261231_k1020', 'scorpmemes', "Aff viu kkkk", 'gh:videos-5000-b/7522595816943406341', '2026-12-31T11:44:00.000Z', true, true],
  ['p_cat_20261231_k1021', 'scorpmemes', "Chamo tiktok ?", 'gh:videos-5000-b/7527460995539799302', '2026-12-31T11:43:00.000Z', true, true],
  ['p_cat_20261231_k1022', 'scorpviagens', "aquela pessoa do traumatiza de volta", 'gh:videos-5000-b/7530048072097844486', '2026-12-31T11:42:00.000Z', true, true],
  ['p_cat_20261231_k1023', 'scorpmemes', "Esse hino", 'gh:videos-5000-b/7532584348718058757', '2026-12-31T11:41:00.000Z', true, true],
  ['p_cat_20261231_k1024', 'scorpbrasil', "Gratiluz", 'gh:videos-5000-b/7534014209072336133', '2026-12-31T11:40:00.000Z', true, true],
  ['p_cat_20261231_k1025', 'scorpmemes', "Kkkkkkkkkkkkkkkkkkkkkk", 'gh:videos-5000-b/7545500352569756984', '2026-12-31T11:39:00.000Z', true, true],
  ['p_cat_20261231_k1026', 'scorpbrasil', "Sempre tem uma pessoa assim no grupo né kk", 'gh:videos-5000-b/7563060096658443540', '2026-12-31T11:38:00.000Z', true, true],
  ['p_cat_20261231_k1027', 'scorpculinaria', "Ela amou ele", 'gh:videos-5000-b/7573879841468976404', '2026-12-31T11:37:00.000Z', true, true],
  ['p_cat_20261231_k1028', 'scorpbrasil', "primeira vez em Caldas novas", 'gh:videos-5000-b/7575361682277403920', '2026-12-31T11:36:00.000Z', true, true],
  ['p_cat_20261231_k1029', 'scorpbrasil', "e finalizamos 2025 assim", 'gh:videos-5000-b/7590150927340850453', '2026-12-31T11:35:00.000Z', true, true],
  ['p_cat_20261231_k1030', 'scorpbrasil', "só não ficou igual da jade pq não tô em noronha", 'gh:videos-5000-b/7593118069816298773', '2026-12-31T11:34:00.000Z', true, true],
  ['p_cat_20261231_k1031', 'scorpculinaria', "Acho que a Bica amou", 'gh:videos-5000-b/7595297473753550100', '2026-12-31T11:33:00.000Z', true, true],
  ['p_cat_20261231_k1032', 'scorpculinaria', "Me ajuda com uma legenda para esse vídeo", 'gh:videos-5000-b/7598687768511843592', '2026-12-31T11:32:00.000Z', true, true],
  ['p_cat_20261231_k1033', 'scorpmemes', "foi desse jeito", 'gh:videos-5000-b/7599061102453984528', '2026-12-31T11:31:00.000Z', true, true],
  ['p_cat_20261231_k1034', 'scorpculinaria', "Chegou o dia! A 6ª expansão do MorumbiShopping está oficialmente ab", 'gh:videos-5000-b/7618981868993613076', '2026-12-31T11:30:00.000Z', true, true],
  ['p_cat_20261231_k1035', 'scorpmemes', "Já aconteceu com vocês?", 'gh:videos-5000-b/7620589758586064135', '2026-12-31T11:29:00.000Z', true, true],
  ['p_cat_20261231_k1036', 'scorpmemes', "ela não aceitou meu ovo só porque era de carne", 'gh:videos-5000-b/7625300411381042452', '2026-12-31T11:28:00.000Z', true, true],
  ['p_cat_20261231_k1037', 'scorpmemes', "A Rapunzel ThaDiferente", 'gh:videos-5000-b/7626179555115470101', '2026-12-31T11:27:00.000Z', true, true],
  ['p_cat_20261231_k1038', 'scorpmemes', "é cada uma kk", 'gh:videos-5000-b/7628267873223462164', '2026-12-31T11:26:00.000Z', true, true],
  ['p_cat_20261231_k1039', 'scorpmemes', "conhecem essa espécie? kk", 'gh:videos-5000-b/7631351256321232148', '2026-12-31T11:25:00.000Z', true, true],
  ['p_cat_20261231_k1040', 'scorpmemes', "hoje não", 'gh:videos-5000-b/7636028380231601428', '2026-12-31T11:24:00.000Z', true, true],
  ['p_cat_20261231_k1041', 'scorpbrasil', "Por que vcs são assim? NAMORAL KKKKKK qual sua cor favorita? (no o", 'gh:videos-5000-b/7637275257681759506', '2026-12-31T11:23:00.000Z', true, true],
  ['p_cat_20261231_k1042', 'scorpmemes', "Os assuntos dos cara", 'gh:videos-5000-b/7638225967990770951', '2026-12-31T11:22:00.000Z', true, true],
  ['p_cat_20261231_k1043', 'scorpbrasil', "Por que os homens tão assim?", 'gh:videos-5000-b/7638390620620475656', '2026-12-31T11:21:00.000Z', true, true],
  ['p_cat_20261231_k1044', 'scorpbrasil', "Façam matemática no meu app", 'gh:videos-5000-b/7644682722044022037', '2026-12-31T11:20:00.000Z', true, true],
  ['p_cat_20261231_k1045', 'scorpbrasil', "professor faz o duolingo pfv", 'gh:videos-5000-b/7649503148930764053', '2026-12-31T11:19:00.000Z', true, true],
  ['p_cat_20261231_k1046', 'scorpmemes', "eu só vou pra comer", 'gh:videos-5000-b/7651355751922830612', '2026-12-31T11:18:00.000Z', true, true],
  ['p_cat_20261231_k1047', 'scorpmemes', "Tentando entrar no aplicativo do Gov BR kkkkkk", 'gh:videos-5000-b/7651739621759520021', '2026-12-31T11:17:00.000Z', true, true],
  ['p_cat_20261231_k1048', 'scorpmemes', "Não gosto de frescura kkkkk", 'gh:videos-5000-b/7652448411614072084', '2026-12-31T11:16:00.000Z', true, true],
  ['p_cat_20261231_k1049', 'scorpbrasil', "oi sumida rsrsrs td bem? rs", 'gh:videos-5000-b/7665079218623089941', '2026-12-31T11:15:00.000Z', true, true],
  ['p_cat_20261231_k1050', 'scorpbrasil', "a gnt no auge do tiktok na época mds", 'gh:videos-5000-b/7668813595861339410', '2026-12-31T11:14:00.000Z', true, true],
  ['p_cat_20261231_k1051', 'scorpmemes', "Agora somos laranja", 'gh:videos-5000-b/7676583948524293397', '2026-12-31T11:13:00.000Z', true, true],
  ['p_cat_20261231_k1052', 'scorpbrasil', "nossos pais acham q é assim vey", 'gh:videos-5000-b/7677740982238039303', '2026-12-31T11:12:00.000Z', true, true],
  ['p_cat_20261231_k1053', 'scorpbrasil', "Era pra ser com o da valsa mas esse aí vai tbm", 'gh:videos-5000-b/7679971345131769109', '2026-12-31T11:11:00.000Z', true, true],
  ['p_cat_20261231_k1054', 'scorpmemes', "to pronto, preparado e querendo, mas se não fosse o Gemini metade dos meus problemas não", 'gh:videos-5000-b/7681374736173075732', '2026-12-31T11:10:00.000Z', true, true],
  ['p_cat_20261231_k1055', 'scorpmusica', "Não consigo parar de ouvir essa música", 'gh:videos-5000-b/7685888651418406165', '2026-12-31T11:09:00.000Z', true, true],
  ['p_cat_20261231_k1056', 'scorpmemes', "new tattoo", 'gh:videos-5000-b/7685966446769491221', '2026-12-31T11:08:00.000Z', true, true],
  ['p_cat_20261231_k1057', 'scorpmemes', "Que sustooooo", 'gh:videos-5000-b/7688758823158287637', '2026-12-31T11:07:00.000Z', true, true],
  ['p_cat_20261231_k1058', 'scorpbrasil', "eu amooo KKKKKKKKK", 'gh:videos-5000-b/7697422831604305159', '2026-12-31T11:06:00.000Z', true, true],
  ['p_cat_20261231_k1059', 'scorpmemes', "sem palavras…. Tan", 'gh:videos-5000-b/7697425027259501842', '2026-12-31T11:05:00.000Z', true, true],
  ['p_cat_20261231_k1060', 'scorpculinaria', "Alguém avisa? Kkkkk", 'gh:videos-5000-b/7698497672436632853', '2026-12-31T11:04:00.000Z', true, true],
  ['p_cat_20261231_k1061', 'scorpbrasil', "Acontece", 'gh:videos-5000-b/7701057411863563540', '2026-12-31T11:03:00.000Z', true, true],
  ['p_cat_20261231_k1062', 'scorpmemes', "meu deus kkkkkkkkk", 'gh:videos-5000-b/7705184603841056018', '2026-12-31T11:02:00.000Z', true, true],
  ['p_cat_20261231_k1063', 'scorpmemes', "qual matéria nunca falta? ib:", 'gh:videos-5000-b/7705186965234208008', '2026-12-31T11:01:00.000Z', true, true],
  ['p_cat_20261231_k1064', 'scorpbrasil', "com você é assim também?", 'gh:videos-5000-b/7705556392941341970', '2026-12-31T11:00:00.000Z', true, true],
  ['p_cat_20261231_k1065', 'scorpesportes', "Tem umas mina lá ?", 'gh:videos-5000-b/7705937194204089652', '2026-12-31T10:59:00.000Z', true, true],
  ['p_cat_20261231_k1066', 'scorpmemes', "*publi o terceiro jeito pra mim é melhor, já to acostumado", 'gh:videos-5000-b/7712591933800992021', '2026-12-31T10:58:00.000Z', true, true],
  ['p_cat_20261231_k1067', 'scorpesportes', "50 dias sem açúcar", 'gh:videos-5000-b/7718302064324939026', '2026-12-31T10:57:00.000Z', true, true],
  ['p_cat_20261231_k1068', 'scorpbrasil', "Valeu natalina", 'gh:videos-5000-b/7723069048233217300', '2026-12-31T10:56:00.000Z', true, true],
  ['p_cat_20261231_k1069', 'scorpgames', "acho que ela já pode separar 100 fios de cabelo!", 'gh:videos-5000-b/7595720301346934037', '2026-12-31T10:55:00.000Z', true, true],
  ['p_cat_20261231_k1070', 'scorpesportes', "Esses dois têm sérios problemas! KKK", 'gh:videos-5000-b/7724474950161042706', '2026-12-31T10:54:00.000Z', true, true],
  ['p_cat_20261231_k1071', 'scorpgames', "a revanche de lindomar", 'gh:videos-5000-b/7627997685785578770', '2026-12-31T10:53:00.000Z', true, true],
  ['p_cat_20261231_k1072', 'scorpnoticias', "diz que mentiu para atacar e que Putin mentiu p", 'gh:videos-5000-b/7725236610178272519', '2026-12-31T10:52:00.000Z', true, true],
  ['p_cat_20261231_k1073', 'scorpesportes', "É MUITO FOD QUE ELE SEMPRE ACHA A CÂMERA KKKKKKKKKKKKKKKKKKK", 'gh:videos-5000-b/7724771293660253460', '2026-12-31T10:51:00.000Z', true, true],
  ['p_cat_20261231_k1074', 'scorpgames', "humilhado", 'gh:videos-5000-b/7582646025303772436', '2026-12-31T10:50:00.000Z', true, true],
  ['p_cat_20261231_k1075', 'scorpviagens', "Salva pra usar na sua próxima corrida Trecho da minha conversa no", 'gh:videos-5000-b/7719642862417153302', '2026-12-31T10:49:00.000Z', true, true],
  ['p_cat_20261231_k1076', 'scorpbrasil', "Equipe de Billie Eilish NÃO autorizou o lançamento oficial da versão", 'gh:videos-5000-b/7382958526777265414', '2026-12-31T10:48:00.000Z', true, true],
  ['p_cat_20261231_k1077', 'scorpbrasil', "TV Globo acaba de anunciar oficialmente a contratação de Eliana", 'gh:videos-5000-b/7385202472085753094', '2026-12-31T10:47:00.000Z', true, true],
  ['p_cat_20261231_k1078', 'scorpmemes', "Legenda ? Kkk", 'gh:videos-5000-b/7528547536534129926', '2026-12-31T10:46:00.000Z', true, true],
  ['p_cat_20261231_k1079', 'scorppodcasts', "PARTE 1 -O “SABOR ENERGÉTICO”", 'gh:videos-5000-b/7593588531432328455', '2026-12-31T10:45:00.000Z', true, true],
  ['p_cat_20261231_k1080', 'scorpmemes', "Quando me perguntam se na minha época eu recebia chinelada", 'gh:videos-5000-b/7597572677452451092', '2026-12-31T10:44:00.000Z', true, true],
  ['p_cat_20261231_k1081', 'scorpmemes', "Sou um herói", 'gh:videos-5000-b/7599821296637152530', '2026-12-31T10:43:00.000Z', true, true],
  ['p_cat_20261231_k1082', 'scorpbrasil', "Jaguatirica Surge Silenciosa na Noite Amazônica Diante da Câmera de T", 'gh:videos-5000-b/7603769223306956052', '2026-12-31T10:42:00.000Z', true, true],
  ['p_cat_20261231_k1083', 'scorpgames', "EU SOU PAI", 'gh:videos-5000-b/7649122454408891656', '2026-12-31T10:41:00.000Z', true, true],
  ['p_cat_20261231_k1084', 'scorpgames', "LINDA YEKINDAR", 'gh:videos-5000-b/7650158163353718024', '2026-12-31T10:40:00.000Z', true, true],
  ['p_cat_20261231_k1085', 'scorpgames', "E foi aqui que a rivalidade entre VAL e CS começou... Jogadores de", 'gh:videos-5000-b/7670257300707364110', '2026-12-31T10:39:00.000Z', true, true],
  ['p_cat_20261231_k1086', 'scorpgames', "O dia que eu reprovei", 'gh:videos-5000-b/7670658292145720584', '2026-12-31T10:38:00.000Z', true, true],
  ['p_cat_20261231_k1087', 'scorpgames', "É o GOAT não tem jeito", 'gh:videos-5000-b/7677977341619916045', '2026-12-31T10:37:00.000Z', true, true],
  ['p_cat_20261231_k1088', 'scorpbrasil', "O Scorpionissima de perto é ainda mais insano! A Webmotors passou", 'gh:videos-5000-b/7679535271037144341', '2026-12-31T10:36:00.000Z', true, true],
  ['p_cat_20261231_k1089', 'scorpgames', "feliz halloween", 'gh:videos-5000-b/7701892283905494279', '2026-12-31T10:35:00.000Z', true, true],
  ['p_cat_20261231_k1090', 'scorpgames', "O bicho-papão chegou", 'gh:videos-5000-b/7705476936591478036', '2026-12-31T10:34:00.000Z', true, true],
  ['p_cat_20261231_k1091', 'scorpbrasil', "YANGWANG ALTIOR É REVELADO MUNDIALMENTE Sedã da Yangwang, marca de su", 'gh:videos-5000-b/7705498688415747334', '2026-12-31T10:33:00.000Z', true, true],
  ['p_cat_20261231_k1092', 'scorpmemes', "Gatitowata", 'gh:videos-5000-b/7708773183578492168', '2026-12-31T10:32:00.000Z', true, true],
  ['p_cat_20261231_k1093', 'scorpbrasil', "CHEGA EM 2027! A Toyota Corolla Deck, picape híbrida inédita da fa", 'gh:videos-5000-b/7709537301218528532', '2026-12-31T10:31:00.000Z', true, true],
  ['p_cat_20261231_k1094', 'scorpesportes', "DODGE DAKOTA R/T V8 X RAM DAKOTA DIESEL: QUAL VENCE NOS 0 A 400 M DO", 'gh:videos-5000-b/7709967307069492501', '2026-12-31T10:30:00.000Z', true, true],
  ['p_cat_20261231_k1095', 'scorpgames', "os caras trollaram o bahia na piscina kkkkkkkk", 'gh:videos-5000-b/7710105855978507527', '2026-12-31T10:29:00.000Z', true, true],
  ['p_cat_20261231_k1096', 'scorpmemes', "Gatitoregreti‍", 'gh:videos-5000-b/7713365092707896583', '2026-12-31T10:28:00.000Z', true, true],
  ['p_cat_20261231_k1097', 'scorpmemes', "When your humans finally get you a proper litter tray", 'gh:videos-5000-b/7713968215541517590', '2026-12-31T10:27:00.000Z', true, true],
  ['p_cat_20261231_k1098', 'scorppodcasts', "hoje a resenha promete! o pesadelo e o natural estarão presentes na m", 'gh:videos-5000-b/7715490169075404052', '2026-12-31T10:26:00.000Z', true, true],
  ['p_cat_20261231_k1099', 'scorpgames', "Que capote do Liminha", 'gh:videos-5000-b/7715900662370012434', '2026-12-31T10:25:00.000Z', true, true],
  ['p_cat_20261231_k1100', 'scorppodcasts', "pra que?!! ‍", 'gh:videos-5000-b/7715911879977094408', '2026-12-31T10:24:00.000Z', true, true],
  ['p_cat_20261231_k1101', 'scorpesportes', "Na mão certa", 'gh:videos-5000-b/7716309921645595911', '2026-12-31T10:23:00.000Z', true, true],
  ['p_cat_20261231_k1102', 'scorpbrasil', "Onde assistir ao The Game Awards ao vivo? O Rimi conta tudo sobre a n", 'gh:videos-5000-b/7717072107682729268', '2026-12-31T10:22:00.000Z', true, true],
  ['p_cat_20261231_k1103', 'scorpgames', "W Brabox, forrou tudo no japao! kkkkkkkkkkk", 'gh:videos-5000-b/7717765190686674194', '2026-12-31T10:21:00.000Z', true, true],
  ['p_cat_20261231_k1104', 'scorpgames', "Pa pa-pa papa FalleN too strong ‍ GG WP", 'gh:videos-5000-b/7718124933565467925', '2026-12-31T10:20:00.000Z', true, true],
  ['p_cat_20261231_k1105', 'scorpbrasil', "O que o PANETONE tem a ver com o MORCEGO? Você sabia que, assim que s", 'gh:videos-5000-b/7720719489267961106', '2026-12-31T10:19:00.000Z', true, true],
  ['p_cat_20261231_k1106', 'scorpgames', "está em casa", 'gh:videos-5000-b/7720760165858872594', '2026-12-31T10:18:00.000Z', true, true],
  ['p_cat_20261231_k1107', 'scorpmemes', "Seu gato também ataca a lateral do sofá? Esse painel de carpete pro", 'gh:videos-5000-b/7722251415783181575', '2026-12-31T10:17:00.000Z', true, true],
  ['p_cat_20261231_k1108', 'scorpesportes', "LECLERC NÃO PERDOA! Hamilton que se cuide, porque o Leclerc tá com", 'gh:videos-5000-b/7723975927658614023', '2026-12-31T10:16:00.000Z', true, true],
  ['p_cat_20261231_k1109', 'scorpesportes', "VACILÃO' Hugo Souza deixou clara a opinião dele sobre o comentário d", 'gh:videos-5000-b/7724094879344659732', '2026-12-31T10:15:00.000Z', true, true],
  ['p_cat_20261231_k1110', 'scorpesportes', "O CONTROLE DE BOLA QUE O ADM SONHA! 7⃣ ISSO É CRISTIANO RONALDO", 'gh:videos-5000-b/7724103446588165428', '2026-12-31T10:14:00.000Z', true, true],
  ['p_cat_20261231_k1111', 'scorpesportes', "É A NOITE DA TARTARUGA! Depois de levar o prêmio de melhor atacan", 'gh:videos-5000-b/7724411506930011410', '2026-12-31T10:13:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 69 shortsOnly.
const CATEGORY_SEED_POSTS_25 = [
  ['p_cat_20261231_k1112', 'scorpmusica', "Kkk marca seus amigos @ aí nós cometarios kkk", 'gh:videos-5000-b/7087670041214209286', '2026-12-31T12:16:00.000Z', true, true],
  ['p_cat_20261231_k1113', 'scorpmemes', "Eu tenho escolhido o triângulo a um tempo com Brasil e agora tenho um desafio pra vocês", 'gh:videos-5000-b/7312237617360260357', '2026-12-31T12:15:00.000Z', true, true],
  ['p_cat_20261231_k1114', 'scorpbrasil', "O cabelo", 'gh:videos-5000-b/7454226840006413573', '2026-12-31T12:14:00.000Z', true, true],
  ['p_cat_20261231_k1115', 'scorpviagens', "o amigo que cria “frases de impacto”", 'gh:videos-5000-b/7462880175982660870', '2026-12-31T12:13:00.000Z', true, true],
  ['p_cat_20261231_k1116', 'scorpgames', "Da onde veio isso?", 'gh:videos-5000-b/7469448385049660677', '2026-12-31T12:12:00.000Z', true, true],
  ['p_cat_20261231_k1117', 'scorpculinaria', "Bailandooo ゚", 'gh:videos-5000-b/7482562127245479223', '2026-12-31T12:11:00.000Z', true, true],
  ['p_cat_20261231_k1118', 'scorpmemes', "Gente quantas trends ainda tem com meu nome ?", 'gh:videos-5000-b/7527088340949044485', '2026-12-31T12:10:00.000Z', true, true],
  ['p_cat_20261231_k1119', 'scorpbrasil', "•• visão", 'gh:videos-5000-b/7531882081383648530', '2026-12-31T12:09:00.000Z', true, true],
  ['p_cat_20261231_k1120', 'scorpmemes', "“Quando a pessoa pega no saco errado”", 'gh:videos-5000-b/7567139206649187591', '2026-12-31T12:08:00.000Z', true, true],
  ['p_cat_20261231_k1121', 'scorpculinaria', "Conhecendo a Bica, é o 4 DESGRAAAAAAAÇA Ib", 'gh:videos-5000-b/7600940050393632020', '2026-12-31T12:07:00.000Z', true, true],
  ['p_cat_20261231_k1122', 'scorpculinaria', "Vocês preferem as esculturas de bolo ou de chocolate?", 'gh:videos-5000-b/7610549786671942933', '2026-12-31T12:06:00.000Z', true, true],
  ['p_cat_20261231_k1123', 'scorpbrasil', "é cada pérola aqui em casa kkk", 'gh:videos-5000-b/7618353451843554580', '2026-12-31T12:05:00.000Z', true, true],
  ['p_cat_20261231_k1124', 'scorpbrasil', "não é possível que só eu seja assim…", 'gh:videos-5000-b/7619080775996017940', '2026-12-31T12:04:00.000Z', true, true],
  ['p_cat_20261231_k1125', 'scorpmemes', "Mudar faz bem, né? O que acharam?", 'gh:videos-5000-b/7632749076223724808', '2026-12-31T12:03:00.000Z', true, true],
  ['p_cat_20261231_k1126', 'scorpculinaria', "Tô de cabelo novooo, gostaram? Ib:", 'gh:videos-5000-b/7635453883095026962', '2026-12-31T12:02:00.000Z', true, true],
  ['p_cat_20261231_k1127', 'scorpbrasil', "Como saber se a pessoa está mentindo a idade kkkk", 'gh:videos-5000-b/7658344334751780116', '2026-12-31T12:01:00.000Z', true, true],
  ['p_cat_20261231_k1128', 'scorpmemes', "não to acreditando pprt", 'gh:videos-5000-b/7659236712568163605', '2026-12-31T12:00:00.000Z', true, true],
  ['p_cat_20261231_k1129', 'scorpmemes', "amo tokyo ghoul", 'gh:videos-5000-b/7677274529822952724', '2026-12-31T11:59:00.000Z', true, true],
  ['p_cat_20261231_k1130', 'scorpbrasil', "marca as amigas que vem falando inglês", 'gh:videos-5000-b/7678088848219360533', '2026-12-31T11:58:00.000Z', true, true],
  ['p_cat_20261231_k1131', 'scorpbrasil', "medo de ter marido", 'gh:videos-5000-b/7691717697591086343', '2026-12-31T11:57:00.000Z', true, true],
  ['p_cat_20261231_k1132', 'scorpbrasil', "eu não duvido nada ser desse jeito mesmo", 'gh:videos-5000-b/7699614287991475463', '2026-12-31T11:56:00.000Z', true, true],
  ['p_cat_20261231_k1133', 'scorpmemes', "Dois mundos diferentes", 'gh:videos-5000-b/7703592731108576532', '2026-12-31T11:55:00.000Z', true, true],
  ['p_cat_20261231_k1134', 'scorpmemes', "É aquele amigo que some no meio da conversa e volta como se nada tivesse acontecido?", 'gh:videos-5000-b/7714099586649869575', '2026-12-31T11:54:00.000Z', true, true],
  ['p_cat_20261231_k1135', 'scorpbrasil', "Familia Loures", 'gh:videos-5000-b/7720382745645681940', '2026-12-31T11:53:00.000Z', true, true],
  ['p_cat_20261231_k1136', 'scorpbrasil', "CASO QUEIRA ADQUIRIR DIGIT", 'gh:videos-5000-b/7304095054832880902', '2026-12-31T11:52:00.000Z', true, true],
  ['p_cat_20261231_k1137', 'scorpbrasil', "A reação de Neymar com o Dorival tirando o Vini Jr. de campo no jogo", 'gh:videos-5000-b/7384289401234410757', '2026-12-31T11:51:00.000Z', true, true],
  ['p_cat_20261231_k1138', 'scorpgames', "Quem nunca", 'gh:videos-5000-b/7562300731659734292', '2026-12-31T11:50:00.000Z', true, true],
  ['p_cat_20261231_k1139', 'scorpgames', "Complicado… mas tamo aí kkkkkk", 'gh:videos-5000-b/7563412109002886420', '2026-12-31T11:49:00.000Z', true, true],
  ['p_cat_20261231_k1140', 'scorpmemes', "Nova temporada", 'gh:videos-5000-b/7574574047481072903', '2026-12-31T11:48:00.000Z', true, true],
  ['p_cat_20261231_k1141', 'scorpmemes', "Quem tiver atrás de emprego, fale comigo", 'gh:videos-5000-b/7592954983365086485', '2026-12-31T11:47:00.000Z', true, true],
  ['p_cat_20261231_k1142', 'scorpmemes', "Não tenho nada haver com isso", 'gh:videos-5000-b/7594244600278060306', '2026-12-31T11:46:00.000Z', true, true],
  ['p_cat_20261231_k1143', 'scorpmemes', "Gente meu vizinho é louco", 'gh:videos-5000-b/7595654722065878292', '2026-12-31T11:45:00.000Z', true, true],
  ['p_cat_20261231_k1144', 'scorpmemes', "Pense bem antes de sair da casa de seus pais", 'gh:videos-5000-b/7612425180165491988', '2026-12-31T11:44:00.000Z', true, true],
  ['p_cat_20261231_k1145', 'scorpgames', "Acesse o Sócio Sofredor e mande seu meme", 'gh:videos-5000-b/7617173104799796487', '2026-12-31T11:43:00.000Z', true, true],
  ['p_cat_20261231_k1146', 'scorpgames', "Amanhã tem VCT Américas valendo vaga nos playoffs", 'gh:videos-5000-b/7676144251347995917', '2026-12-31T11:42:00.000Z', true, true],
  ['p_cat_20261231_k1147', 'scorpgames', "Eu sou um pai gamer", 'gh:videos-5000-b/7684002989492669714', '2026-12-31T11:41:00.000Z', true, true],
  ['p_cat_20261231_k1148', 'scorpgames', "Eu odeio as últimas 3 linhas do chatgpt", 'gh:videos-5000-b/7694769438079323400', '2026-12-31T11:40:00.000Z', true, true],
  ['p_cat_20261231_k1149', 'scorpbrasil', "O OBJETO que engana seus OLHOS! Como um único objeto pode parecer um", 'gh:videos-5000-b/7699951478420639028', '2026-12-31T11:39:00.000Z', true, true],
  ['p_cat_20261231_k1150', 'scorpbrasil', "Uma SEMENTE com HÉLICE? Você sabia que é possível fazer um pedacinho", 'gh:videos-5000-b/7704387708373699860', '2026-12-31T11:38:00.000Z', true, true],
  ['p_cat_20261231_k1151', 'scorpgames', "Vamos fazer acontecer", 'gh:videos-5000-b/7704827341121309972', '2026-12-31T11:37:00.000Z', true, true],
  ['p_cat_20261231_k1152', 'scorpbrasil', "Jacamim Curioso se Aproxima da Câmera e Revela Sua Vocalização! Em me", 'gh:videos-5000-b/7707285192658046228', '2026-12-31T11:36:00.000Z', true, true],
  ['p_cat_20261231_k1153', 'scorpmemes', "Gatitosnowito", 'gh:videos-5000-b/7707963812804185362', '2026-12-31T11:35:00.000Z', true, true],
  ['p_cat_20261231_k1154', 'scorpesportes', "TÁ NO AR: GERSON VENCE DUAS EM INTERLAGOS NA PORSCHE CUP! Num f", 'gh:videos-5000-b/7708886735354121473', '2026-12-31T11:34:00.000Z', true, true],
  ['p_cat_20261231_k1155', 'scorpbrasil', "Ô Márcia, me ajuda aqui! A cachorrinha Joy só queria aproveitar sua m", 'gh:videos-5000-b/7709558590192897288', '2026-12-31T11:33:00.000Z', true, true],
  ['p_cat_20261231_k1156', 'scorpbrasil', "POV: você cresceu, mas a paixão por carros continua a mesma", 'gh:videos-5000-b/7711476005810097460', '2026-12-31T11:32:00.000Z', true, true],
  ['p_cat_20261231_k1157', 'scorppodcasts', "o que o Makhachev quer se encontra mole…", 'gh:videos-5000-b/7715585620806028596', '2026-12-31T11:31:00.000Z', true, true],
  ['p_cat_20261231_k1158', 'scorpbrasil', "Mutum-Cavalo na Amazônia_ Um Encontro Surpreendente com a Vida Selvag", 'gh:videos-5000-b/7716965155514387732', '2026-12-31T11:30:00.000Z', true, true],
  ['p_cat_20261231_k1159', 'scorpesportes', "510 CV DO ELÉTRICO MG CYBERSTER OU 420 DO PORSCHE 718 SPYDER? CONFIRA", 'gh:videos-5000-b/7717018971630800149', '2026-12-31T11:29:00.000Z', true, true],
  ['p_cat_20261231_k1160', 'scorpmemes', "Welcome the new gatito", 'gh:videos-5000-b/7717582671072791826', '2026-12-31T11:28:00.000Z', true, true],
  ['p_cat_20261231_k1161', 'scorpesportes', "Cold Start e acelerada com o INCRÍVEL Porsche Carrera GT. Em breve ví", 'gh:videos-5000-b/7717680292470836501', '2026-12-31T11:27:00.000Z', true, true],
  ['p_cat_20261231_k1162', 'scorpgames', "Que aura em Coringa... esse R34 é brincadeira", 'gh:videos-5000-b/7717728915795627272', '2026-12-31T11:26:00.000Z', true, true],
  ['p_cat_20261231_k1163', 'scorpgames', "FalleN simplesmente HUMILHOU aqui", 'gh:videos-5000-b/7718459822718405906', '2026-12-31T11:25:00.000Z', true, true],
  ['p_cat_20261231_k1164', 'scorpgames', "KSCERATO + FalleN", 'gh:videos-5000-b/7718487557100686612', '2026-12-31T11:24:00.000Z', true, true],
  ['p_cat_20261231_k1165', 'scorpgames', "Fala, meu tricampeão de Major", 'gh:videos-5000-b/7718851605998652692', '2026-12-31T11:23:00.000Z', true, true],
  ['p_cat_20261231_k1166', 'scorpbrasil', "Caititu Sobrevive a Possível Ataque de Onça e Carrega a Marca da Bata", 'gh:videos-5000-b/7719524651889593621', '2026-12-31T11:22:00.000Z', true, true],
  ['p_cat_20261231_k1167', 'scorpmemes', "I think we’ve all had a friend like this at some point", 'gh:videos-5000-b/7719584329898233110', '2026-12-31T11:21:00.000Z', true, true],
  ['p_cat_20261231_k1168', 'scorpbrasil', "Eu entrevistei os atores de 'Vingadores: Doutor Destino', durante a p", 'gh:videos-5000-b/7720002104559144200', '2026-12-31T11:20:00.000Z', true, true],
  ['p_cat_20261231_k1169', 'scorppodcasts', "não sou acostumada com essas coisas ‍", 'gh:videos-5000-b/7720301230483967253', '2026-12-31T11:19:00.000Z', true, true],
  ['p_cat_20261231_k1170', 'scorpmemes', "Cansou de ver seu sofá todo arranhado? Esse painel adesivo protege", 'gh:videos-5000-b/7722158647681223943', '2026-12-31T11:18:00.000Z', true, true],
  ['p_cat_20261231_k1171', 'scorpmemes', "Olha o que ele fazia no braço do sofá Agora ele arranha no adesivo", 'gh:videos-5000-b/7722205303063727378', '2026-12-31T11:17:00.000Z', true, true],
  ['p_cat_20261231_k1172', 'scorpbrasil', "O que eu quero de Natal? Pensei em você… mas a Porsche falou mais a", 'gh:videos-5000-b/7722918671076805909', '2026-12-31T11:16:00.000Z', true, true],
  ['p_cat_20261231_k1173', 'scorpesportes', "YURI ALBERTO NO FLAMENGO? Marcelinho Carioca opinou sobre o que far", 'gh:videos-5000-b/7724088039827361076', '2026-12-31T11:15:00.000Z', true, true],
  ['p_cat_20261231_k1174', 'scorpesportes', "KKKKKKKKKKKKKK JUNTARAM OS REIS DA RESENHA! Deyverson foi pra cim", 'gh:videos-5000-b/7724134079381114113', '2026-12-31T11:14:00.000Z', true, true],
  ['p_cat_20261231_k1175', 'scorpesportes', "O ALÍVIO QUANDO VOCÊ OUVE SEU IDIOMA FORA DO BRASIL! A ESPN está p", 'gh:videos-5000-b/7724351478105787655', '2026-12-31T11:13:00.000Z', true, true],
  ['p_cat_20261231_k1176', 'scorpesportes', "TÁ ROLANDO! VEM ACOMPANHAR A PREMIAÇÃO DO GLOBE SOCCER COM A GENTE", 'gh:videos-5000-b/7724413294013910292', '2026-12-31T11:12:00.000Z', true, true],
  ['p_cat_20261231_k1177', 'scorpesportes', "CRISTIANO, MEU CHEFE' O Luva de Pedreiro tá com muita moral com", 'gh:videos-5000-b/7724453523743804724', '2026-12-31T11:11:00.000Z', true, true],
  ['p_cat_20261231_k1178', 'scorpesportes', "SÓ O OURO, PAI QUE ISSO, A MORAL DO LUVA É COISA DE MALUCO! O GOA", 'gh:videos-5000-b/7724456113059400966', '2026-12-31T11:10:00.000Z', true, true],
  ['p_cat_20261231_k1179', 'scorpbrasil', "OS FANTOCHES DO CHATGPT! Você já começou a assistir a um vídeo e teve", 'gh:videos-5000-b/7724742394620546324', '2026-12-31T11:09:00.000Z', true, true],
  ['p_cat_20261231_k1180', 'scorpbrasil', "A crise estética criada pela IA! O Tech a Tech, o podcast em vídeo do", 'gh:videos-5000-b/7725113542856461576', '2026-12-31T11:08:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 53 shortsOnly.
const CATEGORY_SEED_POSTS_26 = [
  ['p_cat_20261231_k1181', 'scorpbrasil', "PROPAGANDA DE LOCO DO KRAI", 'gh:videos-5000-b/7108471941543103749', '2026-12-31T12:31:00.000Z', true, true],
  ['p_cat_20261231_k1182', 'scorpbrasil', "O maior reverse de todos os tempos foi em Recife", 'gh:videos-5000-b/7119602301387476230', '2026-12-31T12:30:00.000Z', true, true],
  ['p_cat_20261231_k1183', 'scorpmusica', "Negócio de resto eu quero é todo", 'gh:videos-5000-b/7196422605266488582', '2026-12-31T12:29:00.000Z', true, true],
  ['p_cat_20261231_k1184', 'scorpgames', "2019 vs 2024", 'gh:videos-5000-b/7369737381857053958', '2026-12-31T12:28:00.000Z', true, true],
  ['p_cat_20261231_k1185', 'scorpmemes', "•• parte 10 - BROCHAR assista 'MODO EFETIVO' meu novo especial de c", 'gh:videos-5000-b/7413466495189011732', '2026-12-31T12:27:00.000Z', true, true],
  ['p_cat_20261231_k1186', 'scorpviagens', "moradores de rua em 2050", 'gh:videos-5000-b/7471404427279158533', '2026-12-31T12:26:00.000Z', true, true],
  ['p_cat_20261231_k1187', 'scorpbrasil', "Quaseesseeee veiooooooooo", 'gh:videos-5000-b/7512196333407669510', '2026-12-31T12:25:00.000Z', true, true],
  ['p_cat_20261231_k1188', 'scorpbrasil', "Boca grande", 'gh:videos-5000-b/7515919770110266629', '2026-12-31T12:24:00.000Z', true, true],
  ['p_cat_20261231_k1189', 'scorpculinaria', "mas cê tá no Brasil e é atum IB:", 'gh:videos-5000-b/7516350106774375736', '2026-12-31T12:23:00.000Z', true, true],
  ['p_cat_20261231_k1190', 'scorpmemes', "Eu gostei", 'gh:videos-5000-b/7553399108711632184', '2026-12-31T12:22:00.000Z', true, true],
  ['p_cat_20261231_k1191', 'scorpculinaria', "Eu no meu dia mais fraco carregando 30 kg de chocolate", 'gh:videos-5000-b/7586033034936208660', '2026-12-31T12:21:00.000Z', true, true],
  ['p_cat_20261231_k1192', 'scorpbrasil', "Todo Natal é a mesma coisa", 'gh:videos-5000-b/7587161600373804296', '2026-12-31T12:20:00.000Z', true, true],
  ['p_cat_20261231_k1193', 'scorpmemes', "ficou inguau", 'gh:videos-5000-b/7597473610348907797', '2026-12-31T12:19:00.000Z', true, true],
  ['p_cat_20261231_k1194', 'scorpbrasil', "como que eu vou lembrar disso", 'gh:videos-5000-b/7632042573506284820', '2026-12-31T12:18:00.000Z', true, true],
  ['p_cat_20261231_k1195', 'scorpbrasil', "Um dia a gente volta", 'gh:videos-5000-b/7639471383872818439', '2026-12-31T12:17:00.000Z', true, true],
  ['p_cat_20261231_k1196', 'scorpmemes', "O final KKKKKKK e nem é meme", 'gh:videos-5000-b/7640984051695881492', '2026-12-31T12:16:00.000Z', true, true],
  ['p_cat_20261231_k1197', 'scorpbrasil', "cada um com seus sonhos o meu era ser mcir", 'gh:videos-5000-b/7649135599869299988', '2026-12-31T12:15:00.000Z', true, true],
  ['p_cat_20261231_k1198', 'scorpesportes', "Herdeiros", 'gh:videos-5000-b/7653957188913761544', '2026-12-31T12:14:00.000Z', true, true],
  ['p_cat_20261231_k1199', 'scorpmemes', "né a virgínia não mane", 'gh:videos-5000-b/7658385720783981844', '2026-12-31T12:13:00.000Z', true, true],
  ['p_cat_20261231_k1200', 'scorpbrasil', "Já atendeu alguém assim?", 'gh:videos-5000-b/7677347004485307656', '2026-12-31T12:12:00.000Z', true, true],
  ['p_cat_20261231_k1201', 'scorpbrasil', "coitada kkkkkk", 'gh:videos-5000-b/7703350528813567233', '2026-12-31T12:11:00.000Z', true, true],
  ['p_cat_20261231_k1202', 'scorpmemes', "hoje eu estava fraca", 'gh:videos-5000-b/7704133143355313428', '2026-12-31T12:10:00.000Z', true, true],
  ['p_cat_20261231_k1203', 'scorpmemes', "Eu JURO! ib: Santana Eles sempre são os MAIS espertos", 'gh:videos-5000-b/7706666426269994248', '2026-12-31T12:09:00.000Z', true, true],
  ['p_cat_20261231_k1204', 'scorpmemes', "Ah Deus… te amo tanto!", 'gh:videos-5000-b/7711177592786881812', '2026-12-31T12:08:00.000Z', true, true],
  ['p_cat_20261231_k1205', 'scorpbrasil', "Eles, só isso", 'gh:videos-5000-b/6983006881988054278', '2026-12-31T12:07:00.000Z', true, true],
  ['p_cat_20261231_k1206', 'scorpbrasil', "Jade Picon na dancinha que tá bombando", 'gh:videos-5000-b/7713687834229509396', '2026-12-31T12:06:00.000Z', true, true],
  ['p_cat_20261231_k1207', 'scorpbrasil', "O primeiro passo para tudoooo", 'gh:videos-5000-b/7690365263098727681', '2026-12-31T12:05:00.000Z', true, true],
  ['p_cat_20261231_k1208', 'scorpmusica', "Som novo com MC J Mito", 'gh:videos-5000-b/7722379106591018248', '2026-12-31T12:04:00.000Z', true, true],
  ['p_cat_20261231_k1209', 'scorpmusica', "I like all my 's with two lines thru them shit", 'gh:videos-5000-b/51372135', '2026-12-31T12:03:00.000Z', true, true],
  ['p_cat_20261231_k1210', 'scorpbrasil', "É fazer uma vez para não ter mais volta é tipo “ué, você não vai", 'gh:videos-5000-b/7703336824151739655', '2026-12-31T12:02:00.000Z', true, true],
  ['p_cat_20261231_k1211', 'scorpbrasil', "Será que ainda dá tempo de entrar nessa trend?", 'gh:videos-5000-b/7690990074875448628', '2026-12-31T12:01:00.000Z', true, true],
  ['p_cat_20261231_k1212', 'scorpbrasil', "Amoooohhh", 'gh:videos-5000-b/7719289555114921234', '2026-12-31T12:00:00.000Z', true, true],
  ['p_cat_20261231_k1213', 'scorpmusica', "MC Livinho no som que tá bombando", 'gh:videos-5000-b/7724072976278097159', '2026-12-31T11:59:00.000Z', true, true],
  ['p_cat_20261231_k1214', 'scorpmusica', "Luísa Sonza no show que parou tudo", 'gh:videos-5000-b/7718931983530790145', '2026-12-31T11:58:00.000Z', true, true],
  ['p_cat_20261231_k1215', 'scorpmusica', "Que bom que gostaram ️", 'gh:videos-5000-b/7721949280411471111', '2026-12-31T11:57:00.000Z', true, true],
  ['p_cat_20261231_k1216', 'scorppodcasts', "O dia em que a Livia seguiu o Kevin", 'gh:videos-5000-b/7722936980308430101', '2026-12-31T11:56:00.000Z', true, true],
  ['p_cat_20261231_k1217', 'scorppodcasts', "Jotapê diz que os rappers de fora veem o Oruam como uma lenda no Bras", 'gh:videos-5000-b/7722673598825123124', '2026-12-31T11:55:00.000Z', true, true],
  ['p_cat_20261231_k1218', 'scorpmusica', "Esse sou eu kkk", 'gh:videos-5000-b/7720432304228748562', '2026-12-31T11:54:00.000Z', true, true],
  ['p_cat_20261231_k1219', 'scorppodcasts', "Chamar alguém de “pobre de direita” é certo?", 'gh:videos-5000-b/7722651511087516929', '2026-12-31T11:53:00.000Z', true, true],
  ['p_cat_20261231_k1220', 'scorpbrasil', "Mal posso esperar pra conhecer ela", 'gh:videos-5000-b/7690740225856834837', '2026-12-31T11:52:00.000Z', true, true],
  ['p_cat_20261231_k1221', 'scorppodcasts', "Antes de rauls, o negão original só precisava de 400 reais pra sair d", 'gh:videos-5000-b/7720349506134510868', '2026-12-31T11:51:00.000Z', true, true],
  ['p_cat_20261231_k1222', 'scorpmusica', "Um pouco atrasada mas amo essa haaa", 'gh:videos-5000-b/7710393157090888981', '2026-12-31T11:50:00.000Z', true, true],
  ['p_cat_20261231_k1223', 'scorpmusica', "Som novo com Luísa Sonza", 'gh:videos-5000-b/7721790798689209601', '2026-12-31T11:49:00.000Z', true, true],
  ['p_cat_20261231_k1224', 'scorpmusica', "Era minha melhor música", 'gh:videos-5000-b/7724124099211021586', '2026-12-31T11:48:00.000Z', true, true],
  ['p_cat_20261231_k1225', 'scorppodcasts', "Ele gostava de gravar dançando, até a Livia reclamar. Ela tava certa?", 'gh:videos-5000-b/7723007622160338196', '2026-12-31T11:47:00.000Z', true, true],
  ['p_cat_20261231_k1226', 'scorpmusica', "MC J Mito no som que tá bombando", 'gh:videos-5000-b/7725232890694618386', '2026-12-31T11:46:00.000Z', true, true],
  ['p_cat_20261231_k1227', 'scorppodcasts', "Pau mandado da periferia", 'gh:videos-5000-b/7719235730890820872', '2026-12-31T11:45:00.000Z', true, true],
  ['p_cat_20261231_k1228', 'scorppodcasts', "A frase que virou a música do ano", 'gh:videos-5000-b/7719307241894989074', '2026-12-31T11:44:00.000Z', true, true],
  ['p_cat_20261231_k1229', 'scorpmusica', "Fizemos uma Dc essas hora kkk", 'gh:videos-5000-b/7723143069025029383', '2026-12-31T11:43:00.000Z', true, true],
  ['p_cat_20261231_k1230', 'scorpbrasil', "Dherik, o príncipe do flow!", 'gh:videos-5000-b/7554866093181930808', '2026-12-31T11:42:00.000Z', true, true],
  ['p_cat_20261231_k1231', 'scorpmusica', "MC Livinho no ritmo do hit", 'gh:videos-5000-b/7705833603925691656', '2026-12-31T11:41:00.000Z', true, true],
  ['p_cat_20261231_k1232', 'scorppodcasts', "Vini Jr não quis o que Yamal assumiu", 'gh:videos-5000-b/7724482758516460806', '2026-12-31T11:40:00.000Z', true, true],
  ['p_cat_20261231_k1233', 'scorppodcasts', "Tem que querer de corpo e alma, tlg?", 'gh:videos-5000-b/7721061561514593542', '2026-12-31T11:39:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 120 shortsOnly.
const CATEGORY_SEED_POSTS_27 = [
  ['p_cat_20261231_k1234', 'scorpmemes', "Se manca", 'gh:videos-5000-b/7524118700513873158', '2026-12-31T12:40:00.000Z', true, true],
  ['p_cat_20261231_k1235', 'scorpviagens', "POV: domingo de manhã", 'gh:videos-5000-b/7531877031861177605', '2026-12-31T12:39:00.000Z', true, true],
  ['p_cat_20261231_k1236', 'scorpculinaria', "Fiz um tolete do amor", 'gh:videos-5000-b/7533794892636491064', '2026-12-31T12:38:00.000Z', true, true],
  ['p_cat_20261231_k1237', 'scorpmemes', "Expectativa X Realidade", 'gh:videos-5000-b/7560190293958511884', '2026-12-31T12:37:00.000Z', true, true],
  ['p_cat_20261231_k1238', 'scorpbrasil', "calma é o meu sobrenome", 'gh:videos-5000-b/7602004941057576199', '2026-12-31T12:36:00.000Z', true, true],
  ['p_cat_20261231_k1239', 'scorpmemes', "não é óbvio?", 'gh:videos-5000-b/7633047032457858325', '2026-12-31T12:35:00.000Z', true, true],
  ['p_cat_20261231_k1240', 'scorpmemes', "eu meio que zerei a vida Globo", 'gh:videos-5000-b/7639950822515756308', '2026-12-31T12:34:00.000Z', true, true],
  ['p_cat_20261231_k1241', 'scorpbrasil', "Farmando minha aura pra trabalhar six seven kkkk", 'gh:videos-5000-b/7666085869207522580', '2026-12-31T12:33:00.000Z', true, true],
  ['p_cat_20261231_k1242', 'scorpbrasil', "vamo batalha", 'gh:videos-5000-b/7669937365980318996', '2026-12-31T12:32:00.000Z', true, true],
  ['p_cat_20261231_k1243', 'scorpmemes', "o porco que late", 'gh:videos-5000-b/7703608508742143238', '2026-12-31T12:31:00.000Z', true, true],
  ['p_cat_20261231_k1244', 'scorpbrasil', "Estamos indo pra Natal, está se aproximando do dia de conhecer nosso", 'gh:videos-5000-b/7705136252391099669', '2026-12-31T12:30:00.000Z', true, true],
  ['p_cat_20261231_k1245', 'scorpesportes', "Eu mudei", 'gh:videos-5000-b/7716429727505845511', '2026-12-31T12:29:00.000Z', true, true],
  ['p_cat_20261231_k1246', 'scorpcinema', "Lumos! A magia de Hogwarts tomou conta do Brasil! A nova série orig", 'gh:videos-5000-b/7716399678396337426', '2026-12-31T12:28:00.000Z', true, true],
  ['p_cat_20261231_k1247', 'scorpculinaria', "publi PÃO DE D’ÁGUA FÁCIL E ECONÔMICO a receita de pão mais fácil", 'gh:videos-5000-b/7712125925835525394', '2026-12-31T12:27:00.000Z', true, true],
  ['p_cat_20261231_k1248', 'scorpesportes', "Um vídeo filmado pela mãe de Diógenes, Vilma Maria Silva, mostra o go", 'gh:videos-5000-b/7725229580419681537', '2026-12-31T12:26:00.000Z', true, true],
  ['p_cat_20261231_k1249', 'scorpviagens', "Publi | Muita gente me pergunta como eu organizo meus gastos para", 'gh:videos-5000-b/7716943015759105332', '2026-12-31T12:25:00.000Z', true, true],
  ['p_cat_20261231_k1250', 'scorpculinaria', "Publi | Sanduíche de schnitzel A Oktoberfest em Blumenau está acontec", 'gh:videos-5000-b/7699603678587653428', '2026-12-31T12:24:00.000Z', true, true],
  ['p_cat_20261231_k1251', 'scorpviagens', "Planejar uma viagem sempre vira uma bagunça boa por aqui. A gente co", 'gh:videos-5000-b/7574552110260309266', '2026-12-31T12:23:00.000Z', true, true],
  ['p_cat_20261231_k1252', 'scorpculinaria', "publi MOUSSE DE CHOCOLATE NATALINA uma mousse bem chocolatuda, aera", 'gh:videos-5000-b/7722239431045860626', '2026-12-31T12:22:00.000Z', true, true],
  ['p_cat_20261231_k1253', 'scorpcinema', "essa cena", 'gh:videos-5000-b/7100615029610827014', '2026-12-31T12:21:00.000Z', true, true],
  ['p_cat_20261231_k1254', 'scorpculinaria', "Vencemos ⭐", 'gh:videos-5000-b/7700762750850567445', '2026-12-31T12:20:00.000Z', true, true],
  ['p_cat_20261231_k1255', 'scorpesportes', "Goleiro Diógenes, do Santos, está desaparecido após acidente de lanch", 'gh:videos-5000-b/7724865756038532359', '2026-12-31T12:19:00.000Z', true, true],
  ['p_cat_20261231_k1256', 'scorpgames', "é inacreditável o resultado disso aqui kkkkkkk", 'gh:videos-5000-b/7616873827020115218', '2026-12-31T12:18:00.000Z', true, true],
  ['p_cat_20261231_k1257', 'scorpnoticias', "Um banhista passou por um susto ao descer no Insano, toboágua de 41 m", 'gh:videos-5000-b/7724475320983735570', '2026-12-31T12:17:00.000Z', true, true],
  ['p_cat_20261231_k1258', 'scorpviagens', "É OFICIAL: o é um dos lugares mais deliciosos do Br", 'gh:videos-5000-b/7642803888189574421', '2026-12-31T12:16:00.000Z', true, true],
  ['p_cat_20261231_k1259', 'scorpgames', "Clipadas da Tropa está de volta no Free Fire: a 2ª edição recebe insc", 'gh:videos-5000-b/7722824269700386100', '2026-12-31T12:15:00.000Z', true, true],
  ['p_cat_20261231_k1260', 'scorpnoticias', "Imagens registradas por câmeras de uma escuna mostram a lancha em que", 'gh:videos-5000-b/7725066035455429906', '2026-12-31T12:14:00.000Z', true, true],
  ['p_cat_20261231_k1261', 'scorpviagens', "'por trás de um vídeo tem muuuuuuita coisa: pesquisa, organização, gr", 'gh:videos-5000-b/7720002107230768405', '2026-12-31T12:13:00.000Z', true, true],
  ['p_cat_20261231_k1262', 'scorpcinema', "o Déjà-vu", 'gh:videos-5000-b/7116218123694509318', '2026-12-31T12:12:00.000Z', true, true],
  ['p_cat_20261231_k1263', 'scorpculinaria', "como a Ba descobriu que eu sou gay?!", 'gh:videos-5000-b/7675842427378289938', '2026-12-31T12:11:00.000Z', true, true],
  ['p_cat_20261231_k1264', 'scorpesportes', "O Luva e o vocabulário aprendido do CJ Crédito: Ish", 'gh:videos-5000-b/7724476699508788481', '2026-12-31T12:10:00.000Z', true, true],
  ['p_cat_20261231_k1265', 'scorpgames', "vem ai novo hit de 2026", 'gh:videos-5000-b/7606851897353456904', '2026-12-31T12:09:00.000Z', true, true],
  ['p_cat_20261231_k1266', 'scorpnoticias', "Lotação pra ver o sol - Um vídeo gravado nas primeiras horas desta", 'gh:videos-5000-b/7725176400713354548', '2026-12-31T12:08:00.000Z', true, true],
  ['p_cat_20261231_k1267', 'scorpviagens', "Em menos de um minuto vou te mostrar como é fácil pesquisar e comprar", 'gh:videos-5000-b/7639772354759036180', '2026-12-31T12:07:00.000Z', true, true],
  ['p_cat_20261231_k1268', 'scorpcinema', "Eles aaaaa", 'gh:videos-5000-b/7109588812543659269', '2026-12-31T12:06:00.000Z', true, true],
  ['p_cat_20261231_k1269', 'scorpculinaria', "Salpicão de tilápia | publi Nas comemorações de fim de ano, você pode", 'gh:videos-5000-b/7721776593173073173', '2026-12-31T12:05:00.000Z', true, true],
  ['p_cat_20261231_k1270', 'scorpesportes', "O verdadeiro BRUXO. vepefilms / Vídeo feito por IA", 'gh:videos-5000-b/7724715198833020181', '2026-12-31T12:04:00.000Z', true, true],
  ['p_cat_20261231_k1271', 'scorpgames', "Qual é o melhor mapa do Free Fire? A foi até a CCXP 20", 'gh:videos-5000-b/7719644400090909959', '2026-12-31T12:03:00.000Z', true, true],
  ['p_cat_20261231_k1272', 'scorpnoticias', "Uma lancha pegou fogo nas proximidades da Praia Brava do Guaecá, em S", 'gh:videos-5000-b/7725205403771899157', '2026-12-31T12:02:00.000Z', true, true],
  ['p_cat_20261231_k1273', 'scorpviagens', "Ilha Paradisíaca BARATA 8 praias leia a legenda Água cristalina", 'gh:videos-5000-b/7616038897579085064', '2026-12-31T12:01:00.000Z', true, true],
  ['p_cat_20261231_k1274', 'scorpculinaria', "que Deus te proteja, meu amor!", 'gh:videos-5000-b/7709546726989860116', '2026-12-31T12:00:00.000Z', true, true],
  ['p_cat_20261231_k1275', 'scorpesportes', "Calma, Nenê Aqui o seu gol do meio-campo no Jogo das Estrelas!", 'gh:videos-5000-b/7724119369814494516', '2026-12-31T11:59:00.000Z', true, true],
  ['p_cat_20261231_k1276', 'scorpnoticias', "Eles pagaram para serem levados à Malásia, mas acabaram em uma ilha", 'gh:videos-5000-b/7722516870498307361', '2026-12-31T11:58:00.000Z', true, true],
  ['p_cat_20261231_k1277', 'scorpviagens', "O MARIO KART MAIS MALUCO DO MUNDO EXISTE! Speed Chasers, no", 'gh:videos-5000-b/7705473253556505876', '2026-12-31T11:57:00.000Z', true, true],
  ['p_cat_20261231_k1278', 'scorpcinema', "Essa cena", 'gh:videos-5000-b/7112993721641159941', '2026-12-31T11:56:00.000Z', true, true],
  ['p_cat_20261231_k1279', 'scorpculinaria', "Santo Anjo do Senhor, meu zeloso guardador, se a ti me confiou a pied", 'gh:videos-5000-b/7696545748053200148', '2026-12-31T11:55:00.000Z', true, true],
  ['p_cat_20261231_k1280', 'scorpesportes', "Diógenes está desaparecido após um acidente envolvendo duas lanchas e", 'gh:videos-5000-b/7724872411161595142', '2026-12-31T11:54:00.000Z', true, true],
  ['p_cat_20261231_k1281', 'scorpgames', "Sabendo hahahaha", 'gh:videos-5000-b/7543032524478500101', '2026-12-31T11:53:00.000Z', true, true],
  ['p_cat_20261231_k1282', 'scorpnoticias', "Os líderes mundiais reunidos em Miami, nos Estados Unidos, posaram", 'gh:videos-5000-b/7719205407398432001', '2026-12-31T11:52:00.000Z', true, true],
  ['p_cat_20261231_k1283', 'scorpviagens', "O passeio que eu aceitei ir jurando que ia ser tranquilo Alpen Park", 'gh:videos-5000-b/7721732555066084628', '2026-12-31T11:51:00.000Z', true, true],
  ['p_cat_20261231_k1284', 'scorpcinema', "essa cena", 'gh:videos-5000-b/7116997082354896134', '2026-12-31T11:50:00.000Z', true, true],
  ['p_cat_20261231_k1285', 'scorpculinaria', "BOLO RED VELVET? NÃO, O BOLO DA VIRADA ⭐ (!) ⠀ para a massa: ⠀ 3", 'gh:videos-5000-b/7699914967474130183', '2026-12-31T11:49:00.000Z', true, true],
  ['p_cat_20261231_k1286', 'scorpgames', "é assim que você fica quando toma sabooor energético", 'gh:videos-5000-b/7595336333485231380', '2026-12-31T11:48:00.000Z', true, true],
  ['p_cat_20261231_k1287', 'scorpnoticias', "Cuba anunciou nesta segunda-feira, 28, o rompimento das relações", 'gh:videos-5000-b/7724367129797020949', '2026-12-31T11:47:00.000Z', true, true],
  ['p_cat_20261231_k1288', 'scorpviagens', "Você já conhecia o Circuito de Carnaval da Linhas Aéreas ? Juro", 'gh:videos-5000-b/7608021592232185095', '2026-12-31T11:46:00.000Z', true, true],
  ['p_cat_20261231_k1289', 'scorpcinema', "teacher pet", 'gh:videos-5000-b/7098886213251239173', '2026-12-31T11:45:00.000Z', true, true],
  ['p_cat_20261231_k1290', 'scorpculinaria', "A responder a atualizando a podaaaa da fícus!", 'gh:videos-5000-b/7689491832639622420', '2026-12-31T11:44:00.000Z', true, true],
  ['p_cat_20261231_k1291', 'scorpesportes', "SIMPLESMENTE LENDAS! ⭐ Paul Pogba e Patrice Evra, ídolos do Manchest", 'gh:videos-5000-b/7724728644651732242', '2026-12-31T11:43:00.000Z', true, true],
  ['p_cat_20261231_k1292', 'scorpgames', "Que isso Paulo?", 'gh:videos-5000-b/7487799783847906565', '2026-12-31T11:42:00.000Z', true, true],
  ['p_cat_20261231_k1293', 'scorpnoticias', "TENSÃO ENTRE EUA E CUBA O navio de guerra da Marinha dos Estados Uni", 'gh:videos-5000-b/7723432062602005767', '2026-12-31T11:41:00.000Z', true, true],
  ['p_cat_20261231_k1294', 'scorpviagens', "Esse fim de semana curtimos o Town Festival em São Paulo, a conv", 'gh:videos-5000-b/7551004071193365816', '2026-12-31T11:40:00.000Z', true, true],
  ['p_cat_20261231_k1295', 'scorpcinema', "essa cena", 'gh:videos-5000-b/7112493812022299909', '2026-12-31T11:39:00.000Z', true, true],
  ['p_cat_20261231_k1296', 'scorpculinaria', "Meu pudim favorito", 'gh:videos-5000-b/7706242993648340244', '2026-12-31T11:38:00.000Z', true, true],
  ['p_cat_20261231_k1297', 'scorpesportes', "SERÁ QUE O NEYMAR VAI VOLTAR PRA SELEÇÃO? Simplesmente Craque Net", 'gh:videos-5000-b/7724850565435395348', '2026-12-31T11:37:00.000Z', true, true],
  ['p_cat_20261231_k1298', 'scorpgames', "comprei um", 'gh:videos-5000-b/7568940405493042453', '2026-12-31T11:36:00.000Z', true, true],
  ['p_cat_20261231_k1299', 'scorpnoticias', "TRANSTORNO NA VÉSPERA DE NATAL A véspera de Natal começou com uma sér", 'gh:videos-5000-b/7722952595475647745', '2026-12-31T11:35:00.000Z', true, true],
  ['p_cat_20261231_k1300', 'scorpviagens', "Lugares para Viajar Barato no Brasil em cada mês do ano e ta", 'gh:videos-5000-b/7621645113353162005', '2026-12-31T11:34:00.000Z', true, true],
  ['p_cat_20261231_k1301', 'scorpcinema', "a volta da Alison", 'gh:videos-5000-b/7121067375562067206', '2026-12-31T11:33:00.000Z', true, true],
  ['p_cat_20261231_k1302', 'scorpculinaria', "Batata recheada quem não ama uma batata? e recheada assim, com pouco", 'gh:videos-5000-b/7705087408626339092', '2026-12-31T11:32:00.000Z', true, true],
  ['p_cat_20261231_k1303', 'scorpesportes', "A transmissão não mostrou o gol de meio-campo de Nenê logo depois do", 'gh:videos-5000-b/7724117266475781382', '2026-12-31T11:31:00.000Z', true, true],
  ['p_cat_20261231_k1304', 'scorpgames', "eu confio na minha namorada", 'gh:videos-5000-b/7586790395028213013', '2026-12-31T11:30:00.000Z', true, true],
  ['p_cat_20261231_k1305', 'scorpnoticias', "O presidente Luiz Inácio Lula da Silva (PT) criticou, nesta quarta-fe", 'gh:videos-5000-b/7725264831800020244', '2026-12-31T11:29:00.000Z', true, true],
  ['p_cat_20261231_k1306', 'scorpviagens', "É AGORAAA AS CEREJEIRAS estão no AUGE da beleza Correeee pra conhe", 'gh:videos-5000-b/7673894089338785032', '2026-12-31T11:28:00.000Z', true, true],
  ['p_cat_20261231_k1307', 'scorpcinema', "A Dollhouse", 'gh:videos-5000-b/7118857431588916486', '2026-12-31T11:27:00.000Z', true, true],
  ['p_cat_20261231_k1308', 'scorpculinaria', "Hoje trouxe meu marido pra cozinha pra gente preparar", 'gh:videos-5000-b/7718052842010987797', '2026-12-31T11:26:00.000Z', true, true],
  ['p_cat_20261231_k1309', 'scorpgames', "nem demorou muito", 'gh:videos-5000-b/7703921960425671957', '2026-12-31T11:25:00.000Z', true, true],
  ['p_cat_20261231_k1310', 'scorpnoticias', "Equador - Um avião militar explodiu após ultrapassar os limites da pi", 'gh:videos-5000-b/7725232804467936520', '2026-12-31T11:24:00.000Z', true, true],
  ['p_cat_20261231_k1311', 'scorpviagens', "Por que o em é tão incrível?", 'gh:videos-5000-b/7637938650679954706', '2026-12-31T11:23:00.000Z', true, true],
  ['p_cat_20261231_k1312', 'scorpcinema', "she's getting on my nerves", 'gh:videos-5000-b/7098479488840781062', '2026-12-31T11:22:00.000Z', true, true],
  ['p_cat_20261231_k1313', 'scorpculinaria', "PASTÉIS DE NATA fake pastéis de nata feitos com massa crocante e u", 'gh:videos-5000-b/7713661646714981640', '2026-12-31T11:21:00.000Z', true, true],
  ['p_cat_20261231_k1314', 'scorpesportes', "Olha como o papai ney e a mamãe bruna estavam momentos antes da ma", 'gh:videos-5000-b/7724812526105480449', '2026-12-31T11:20:00.000Z', true, true],
  ['p_cat_20261231_k1315', 'scorpgames', "Quando você menos esperar, eu vou estar lá", 'gh:videos-5000-b/7587904722242243861', '2026-12-31T11:19:00.000Z', true, true],
  ['p_cat_20261231_k1316', 'scorpnoticias', "CHUVAS NO RS Um forte atingiu o município de n", 'gh:videos-5000-b/7725282899594988852', '2026-12-31T11:18:00.000Z', true, true],
  ['p_cat_20261231_k1317', 'scorpviagens', "viagem MAIS BARATA de 2025 praia cristalina, RESORT BBB san an", 'gh:videos-5000-b/7598925322360294674', '2026-12-31T11:17:00.000Z', true, true],
  ['p_cat_20261231_k1318', 'scorpculinaria', "Quem maiss HAHAHAHAH", 'gh:videos-5000-b/7705170853444603143', '2026-12-31T11:16:00.000Z', true, true],
  ['p_cat_20261231_k1319', 'scorpesportes', "DE PERTINHO COM DETALHES! ⭐ Lembrando que é só um treino, tá?! Toda", 'gh:videos-5000-b/7724788721073114420', '2026-12-31T11:15:00.000Z', true, true],
  ['p_cat_20261231_k1320', 'scorpgames', "Motivação", 'gh:videos-5000-b/7541440901965565240', '2026-12-31T11:14:00.000Z', true, true],
  ['p_cat_20261231_k1321', 'scorpnoticias', "Goleiro do Piloto de está preso e foram encontradas", 'gh:videos-5000-b/7725264280714611988', '2026-12-31T11:13:00.000Z', true, true],
  ['p_cat_20261231_k1322', 'scorpviagens', "5 praias lindas no Nordeste, para você conhecer ou visitar novament", 'gh:videos-5000-b/7712845447575899413', '2026-12-31T11:12:00.000Z', true, true],
  ['p_cat_20261231_k1323', 'scorpcinema', "I was so sad that they didn't become parabatai :(", 'gh:videos-5000-b/7108099431202884870', '2026-12-31T11:11:00.000Z', true, true],
  ['p_cat_20261231_k1324', 'scorpculinaria', "É o meu jeitinho hahaha", 'gh:videos-5000-b/7690694025388510484', '2026-12-31T11:10:00.000Z', true, true],
  ['p_cat_20261231_k1325', 'scorpesportes', "Alexandre Martins, prefeito de Búzios, publica vídeo explicando situa", 'gh:videos-5000-b/7724931426595999028', '2026-12-31T11:09:00.000Z', true, true],
  ['p_cat_20261231_k1326', 'scorpgames', "quem desenhou o melhor lula molusco? kkkkkkkk", 'gh:videos-5000-b/7620203144215104788', '2026-12-31T11:08:00.000Z', true, true],
  ['p_cat_20261231_k1327', 'scorpnoticias', "Argentina - Uma tempestade de granizo transformou as ruas de Córdoba", 'gh:videos-5000-b/7725094399398546695', '2026-12-31T11:07:00.000Z', true, true],
  ['p_cat_20261231_k1328', 'scorpviagens', "Não interessa, ela é a maioral mesmo", 'gh:videos-5000-b/7685091759709244692', '2026-12-31T11:06:00.000Z', true, true],
  ['p_cat_20261231_k1329', 'scorpcinema', "esse ep foi o mais Icônico! // ansiosos para a 3 temporada?", 'gh:videos-5000-b/7105561480241646854', '2026-12-31T11:05:00.000Z', true, true],
  ['p_cat_20261231_k1330', 'scorpculinaria', "Torta de chocolate branco com cereja O Natal está chegando, e as rec", 'gh:videos-5000-b/7716215046572952852', '2026-12-31T11:04:00.000Z', true, true],
  ['p_cat_20261231_k1331', 'scorpesportes', "Hello gás", 'gh:videos-5000-b/7724528459644407061', '2026-12-31T11:03:00.000Z', true, true],
  ['p_cat_20261231_k1332', 'scorpnoticias', "Imagens mostram o momento em que o corpo de Diógenes, goleiro do", 'gh:videos-5000-b/7725093839295237428', '2026-12-31T11:02:00.000Z', true, true],
  ['p_cat_20261231_k1333', 'scorpviagens', "Timão veio dar um oi pra vocês", 'gh:videos-5000-b/7599989829526359303', '2026-12-31T11:01:00.000Z', true, true],
  ['p_cat_20261231_k1334', 'scorpcinema', "essa cena", 'gh:videos-5000-b/7117398044559117573', '2026-12-31T11:00:00.000Z', true, true],
  ['p_cat_20261231_k1335', 'scorpculinaria', "A responder a Carne com creme de batata Um creme fácil e m", 'gh:videos-5000-b/7710630860596268340', '2026-12-31T10:59:00.000Z', true, true],
  ['p_cat_20261231_k1336', 'scorpesportes', "Destaque em São Paulo 1 x 2 Santos, o goleiro Diógenes ofereceu a gra", 'gh:videos-5000-b/7725086535120522497', '2026-12-31T10:58:00.000Z', true, true],
  ['p_cat_20261231_k1337', 'scorpgames', "amo sua paz", 'gh:videos-5000-b/7584936128206195988', '2026-12-31T10:57:00.000Z', true, true],
  ['p_cat_20261231_k1338', 'scorpnoticias', "CHUVAS NO RS Dias de intensa provocaram alagamentos em dife", 'gh:videos-5000-b/7725183991540206869', '2026-12-31T10:56:00.000Z', true, true],
  ['p_cat_20261231_k1339', 'scorpviagens', "Pimenta? No Inglês? No Aqui é mímica, tradutor, e muita sorte!", 'gh:videos-5000-b/7709620800818531605', '2026-12-31T10:55:00.000Z', true, true],
  ['p_cat_20261231_k1340', 'scorpcinema', "Pov: Aria was the A", 'gh:videos-5000-b/7102184831362092294', '2026-12-31T10:54:00.000Z', true, true],
  ['p_cat_20261231_k1341', 'scorpculinaria', "A responder a massa de limão e bacon", 'gh:videos-5000-b/7714362665509866772', '2026-12-31T10:53:00.000Z', true, true],
  ['p_cat_20261231_k1342', 'scorpgames', "Desafio da garrafa com", 'gh:videos-5000-b/7583088086272265493', '2026-12-31T10:52:00.000Z', true, true],
  ['p_cat_20261231_k1343', 'scorpnoticias', "The VEJA Campo Leather White California", 'gh:videos-5000-b/7690987913873509665', '2026-12-31T10:51:00.000Z', true, true],
  ['p_cat_20261231_k1344', 'scorpmusica', "Derretendo mas n da pra n tomar um cafezinho de manhã né", 'gh:videos-5000-b/7724330577289121042', '2026-12-31T10:50:00.000Z', true, true],
  ['p_cat_20261231_k1345', 'scorpmusica', "Essa é hit de fim de ano", 'gh:videos-5000-b/7713347017929526580', '2026-12-31T10:49:00.000Z', true, true],
  ['p_cat_20261231_k1346', 'scorpmusica', "Não entendi ️‍", 'gh:videos-5000-b/7724864350313319687', '2026-12-31T10:48:00.000Z', true, true],
  ['p_cat_20261231_k1347', 'scorpmusica', "Sempre foi você!", 'gh:videos-5000-b/7719667619862727954', '2026-12-31T10:47:00.000Z', true, true],
  ['p_cat_20261231_k1348', 'scorpmusica', "A transformação no finallllll", 'gh:videos-5000-b/7711536809481751828', '2026-12-31T10:46:00.000Z', true, true],
  ['p_cat_20261231_k1349', 'scorppodcasts', "Parte 2 - toguro e seu “sabor energético", 'gh:videos-5000-b/7593610337199410440', '2026-12-31T10:45:00.000Z', true, true],
  ['p_cat_20261231_k1350', 'scorpmusica', "Luísa Sonza cantando ao vivo", 'gh:videos-5000-b/7722261191271271687', '2026-12-31T10:44:00.000Z', true, true],
  ['p_cat_20261231_k1351', 'scorpbrasil', "OS CARAS APELARAM, o time de batalha da LOUD nasceu!", 'gh:videos-5000-b/7537486584527080760', '2026-12-31T10:43:00.000Z', true, true],
  ['p_cat_20261231_k1352', 'scorppodcasts', "Romeu Zema no Inteligência Ltda 4", 'gh:videos-5000-b/7635100223991319826', '2026-12-31T10:42:00.000Z', true, true],
  ['p_cat_20261231_k1353', 'scorpmusica', "DESCONTANDO KK", 'gh:videos-5000-b/7713401044193168648', '2026-12-31T10:41:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 87 shortsOnly.
const CATEGORY_SEED_POSTS_28 = [
  ['p_cat_20261231_k1354', 'scorpbrasil', "Só digo uma coisa: eu num digo é nada", 'gh:videos-5000-b/7104401628588936453', '2026-12-31T12:53:00.000Z', true, true],
  ['p_cat_20261231_k1355', 'scorpmusica', "Mana sai kkkk", 'gh:videos-5000-b/7115525564986920197', '2026-12-31T12:52:00.000Z', true, true],
  ['p_cat_20261231_k1356', 'scorpmemes', "Meu pai realizou o sonho dele", 'gh:videos-5000-b/7486548753688710455', '2026-12-31T12:51:00.000Z', true, true],
  ['p_cat_20261231_k1357', 'scorpmemes', "melhor ficar só na narração mesmo hahahahah", 'gh:videos-5000-b/7511492356395339064', '2026-12-31T12:50:00.000Z', true, true],
  ['p_cat_20261231_k1358', 'scorpviagens', "quando vi minhas duas avós juntas pela primeira vez", 'gh:videos-5000-b/7536700550360894725', '2026-12-31T12:49:00.000Z', true, true],
  ['p_cat_20261231_k1359', 'scorpculinaria', "O áudio perfeito para mim", 'gh:videos-5000-b/7645449038845758740', '2026-12-31T12:48:00.000Z', true, true],
  ['p_cat_20261231_k1360', 'scorpbrasil', "Its over pra vcs betinhas", 'gh:videos-5000-b/7648016845819235604', '2026-12-31T12:47:00.000Z', true, true],
  ['p_cat_20261231_k1361', 'scorpbrasil', "Algum casal assim?", 'gh:videos-5000-b/7663278355898223879', '2026-12-31T12:46:00.000Z', true, true],
  ['p_cat_20261231_k1362', 'scorpgames', "Homem aranha um novo dia", 'gh:videos-5000-b/7665994505904016658', '2026-12-31T12:45:00.000Z', true, true],
  ['p_cat_20261231_k1363', 'scorpbrasil', "As 19h estarei no Estaniecki", 'gh:videos-5000-b/7681422376474709269', '2026-12-31T12:44:00.000Z', true, true],
  ['p_cat_20261231_k1364', 'scorpbrasil', "pedra, papel, tesoura! Oliveira", 'gh:videos-5000-b/7693207703597960500', '2026-12-31T12:43:00.000Z', true, true],
  ['p_cat_20261231_k1365', 'scorpmemes', "Eu amo eles", 'gh:videos-5000-b/7701008051830033685', '2026-12-31T12:42:00.000Z', true, true],
  ['p_cat_20261231_k1366', 'scorpmemes', "Eu indo dormir com os pés sujo", 'gh:videos-5000-b/7706245895808945428', '2026-12-31T12:41:00.000Z', true, true],
  ['p_cat_20261231_k1367', 'scorpmusica', "Bi festinha” é impossível ficar parado com essa música", 'gh:videos-5000-b/7705458676085116181', '2026-12-31T12:40:00.000Z', true, true],
  ['p_cat_20261231_k1368', 'scorppodcasts', "Biel da série Rauls é irmão do magrão e também é mc!!", 'gh:videos-5000-b/7720458656805965077', '2026-12-31T12:39:00.000Z', true, true],
  ['p_cat_20261231_k1369', 'scorpbrasil', "SEMPRE ASSIM", 'gh:videos-5000-b/7684971041050873109', '2026-12-31T12:38:00.000Z', true, true],
  ['p_cat_20261231_k1370', 'scorppodcasts', "Um livro sobre as lendas da família Trump puxa um detalhe curioso: a", 'gh:videos-5000-b/7717444031734664469', '2026-12-31T12:37:00.000Z', true, true],
  ['p_cat_20261231_k1371', 'scorppodcasts', "Hoje a história é outra kkkk", 'gh:videos-5000-b/7724001259841211669', '2026-12-31T12:36:00.000Z', true, true],
  ['p_cat_20261231_k1372', 'scorpmusica', "Alguém conhece esse povo ? ️", 'gh:videos-5000-b/7719216152144006418', '2026-12-31T12:35:00.000Z', true, true],
  ['p_cat_20261231_k1373', 'scorpmusica', "Luan Pereira arrasando no palco", 'gh:videos-5000-b/7724773062066982165', '2026-12-31T12:34:00.000Z', true, true],
  ['p_cat_20261231_k1374', 'scorpbrasil', "Gang, gang, gang!", 'gh:videos-5000-b/7469546188367318277', '2026-12-31T12:33:00.000Z', true, true],
  ['p_cat_20261231_k1375', 'scorpmusica', "MC J Mito dominando o palco", 'gh:videos-5000-b/7721513232535473416', '2026-12-31T12:32:00.000Z', true, true],
  ['p_cat_20261231_k1376', 'scorpmusica', "MC Livinho arrasando no palco", 'gh:videos-5000-b/7714778058611363090', '2026-12-31T12:31:00.000Z', true, true],
  ['p_cat_20261231_k1377', 'scorppodcasts', "2h da manhã quebrando TV é foda", 'gh:videos-5000-b/7720024608593825044', '2026-12-31T12:30:00.000Z', true, true],
  ['p_cat_20261231_k1378', 'scorpbrasil', "Foi aqui que pediram pra voltar com as dancinhas?", 'gh:videos-5000-b/7725285026203438344', '2026-12-31T12:29:00.000Z', true, true],
  ['p_cat_20261231_k1379', 'scorppodcasts', "Pablo Marçal Vs 20 Ateus 8", 'gh:videos-5000-b/7632920722494557458', '2026-12-31T12:28:00.000Z', true, true],
  ['p_cat_20261231_k1380', 'scorpbrasil', "Vídeo que tá bombando 2", 'gh:videos-5000-b/7682471405098716436', '2026-12-31T12:27:00.000Z', true, true],
  ['p_cat_20261231_k1381', 'scorpmusica', "Esse vídeo exala terapia, não??? kakakakak Amo isso demaisss", 'gh:videos-5000-b/7719993153545047297', '2026-12-31T12:26:00.000Z', true, true],
  ['p_cat_20261231_k1382', 'scorpmusica', "Family Outfit cheeeck", 'gh:videos-5000-b/7722186434928708882', '2026-12-31T12:25:00.000Z', true, true],
  ['p_cat_20261231_k1383', 'scorpbrasil', "Todo pet tem um pouco de Stitch. Mostre o seu com", 'gh:videos-5000-b/7545968562192633093', '2026-12-31T12:24:00.000Z', true, true],
  ['p_cat_20261231_k1384', 'scorppodcasts', "Romeu Zema no Inteligência Ltda 2", 'gh:videos-5000-b/7635098248629193991', '2026-12-31T12:23:00.000Z', true],
  ['p_cat_20261231_k1385', 'scorpmusica', "Eu tô lado que tá quente ave Maria", 'gh:videos-5000-b/7724036942282640661', '2026-12-31T12:22:00.000Z', true, true],
  ['p_cat_20261231_k1386', 'scorpmusica', "Esqueceram que o carro tinha que ser no tamanho GG kakakakakak", 'gh:videos-5000-b/7716666706067819782', '2026-12-31T12:21:00.000Z', true, true],
  ['p_cat_20261231_k1387', 'scorpgames', "Comunicação do round absurdo do Zekken vs G2 VOICE COMMS NO YT ÀS 19H", 'gh:videos-5000-b/7629838991990230285', '2026-12-31T12:20:00.000Z', true, true],
  ['p_cat_20261231_k1388', 'scorpgames', "Você é jão", 'gh:videos-5000-b/7636135567876459783', '2026-12-31T12:19:00.000Z', true, true],
  ['p_cat_20261231_k1389', 'scorpgames', "pai é gigante no x1", 'gh:videos-5000-b/7696991836627373330', '2026-12-31T12:18:00.000Z', true, true],
  ['p_cat_20261231_k1390', 'scorpmemes', "Gatito love the smiths", 'gh:videos-5000-b/7705341986139655442', '2026-12-31T12:17:00.000Z', true, true],
  ['p_cat_20261231_k1391', 'scorpbrasil', "POR QUE o RIO é DOCE e o MAR é SALGADO? Neste vídeo, Iberê explica co", 'gh:videos-5000-b/7707296436743998741', '2026-12-31T12:16:00.000Z', true, true],
  ['p_cat_20261231_k1392', 'scorpbrasil', "A Fiat apresentou oficialmente o Argo X. Feito em Betim (MG), o model", 'gh:videos-5000-b/7716991241010892033', '2026-12-31T12:15:00.000Z', true, true],
  ['p_cat_20261231_k1393', 'scorpgames', "Absolute cinema", 'gh:videos-5000-b/7718414566312398101', '2026-12-31T12:14:00.000Z', true, true],
  ['p_cat_20261231_k1394', 'scorppodcasts', "eai Juninho Manella vai deixar?! ‍", 'gh:videos-5000-b/7718482623206575380', '2026-12-31T12:13:00.000Z', true, true],
  ['p_cat_20261231_k1395', 'scorpbrasil', "Na estreia do nosso novo programa, recebemos Paulo Aguiar, especialis", 'gh:videos-5000-b/7721370842243861781', '2026-12-31T12:12:00.000Z', true, true],
  ['p_cat_20261231_k1396', 'scorpmemes', "Seu gato também escolheu o sofá como arranhador? Esse adesivo prote", 'gh:videos-5000-b/7722138732488379668', '2026-12-31T12:11:00.000Z', true, true],
  ['p_cat_20261231_k1397', 'scorpesportes', "É CAMPEÃO, CRISTIANO! O Al-Nassr venceu o Al-Ahli e conquistou a S", 'gh:videos-5000-b/7722579869065940276', '2026-12-31T12:10:00.000Z', true, true],
  ['p_cat_20261231_k1398', 'scorpesportes', "O CARLOS MIGUEL QUER RESENHA! O Hugo comentou sobre o convite de C", 'gh:videos-5000-b/7724096379638811910', '2026-12-31T12:09:00.000Z', true, true],
  ['p_cat_20261231_k1399', 'scorpesportes', "O ANGELIM QUASE DEIXOU O DEYVERSON NO CHÃO! O ex-zagueiro do Flam", 'gh:videos-5000-b/7724114795477191957', '2026-12-31T12:08:00.000Z', true, true],
  ['p_cat_20261231_k1400', 'scorpmemes', "Essa história é maravilhosa!!!", 'gh:videos-5000-b/7591143049342749970', '2026-12-31T12:07:00.000Z', true, true],
  ['p_cat_20261231_k1401', 'scorpmusica', "Baila Jr", 'gh:videos-5000-b/7643545624255761672', '2026-12-31T12:06:00.000Z', true, true],
  ['p_cat_20261231_k1402', 'scorpbrasil', "You’re listening to one of the sounds the Artemis II crew heard on th", 'gh:videos-5000-b/7665725247332601118', '2026-12-31T12:05:00.000Z', true, true],
  ['p_cat_20261231_k1403', 'scorppodcasts', "Quando o trabalho em grupo vale nota ‍", 'gh:videos-5000-b/7514086078177987845', '2026-12-31T12:04:00.000Z', true, true],
  ['p_cat_20261231_k1404', 'scorpesportes', "Jude even scoring after full time", 'gh:videos-5000-b/7706974005353336097', '2026-12-31T12:03:00.000Z', true, true],
  ['p_cat_20261231_k1405', 'scorpgames', "Boa noite", 'gh:videos-5000-b/7466978826019556613', '2026-12-31T12:02:00.000Z', true, true],
  ['p_cat_20261231_k1406', 'scorpnoticias', "Turkish President Tayyip Erdogan took his country's name plaque at th", 'gh:videos-5000-b/7719938922104589598', '2026-12-31T12:01:00.000Z', true, true],
  ['p_cat_20261231_k1407', 'scorpcinema', "Depois de assistir RAULS, a música 300 no 7 não sai mais da cabeça. O", 'gh:videos-5000-b/7718194697348467976', '2026-12-31T12:00:00.000Z', true, true],
  ['p_cat_20261231_k1408', 'scorpmemes', "TURNÊ PESTE BRANCA 07/05 Bebedouro/Viradouro 12/05 Campo Grande MS", 'gh:videos-5000-b/7230464500577635589', '2026-12-31T11:59:00.000Z', true, true],
  ['p_cat_20261231_k1409', 'scorpmusica', "Faz aí pra ver se é fácil", 'gh:videos-5000-b/7665888260006104338', '2026-12-31T11:58:00.000Z', true, true],
  ['p_cat_20261231_k1410', 'scorpbrasil', "BASTIDORES Alô Sampaio, tava por aqui batendo coxa!", 'gh:videos-5000-b/7718089715022335252', '2026-12-31T11:57:00.000Z', true, true],
  ['p_cat_20261231_k1411', 'scorppodcasts', "O que rolou aqui??? kkkkkkkk", 'gh:videos-5000-b/7707664330040282376', '2026-12-31T11:56:00.000Z', true, true],
  ['p_cat_20261231_k1412', 'scorpesportes', "Todo mundo tem uma história de Carnaval que vira pauta pro ano inteir", 'gh:videos-5000-b/7706929934589086998', '2026-12-31T11:55:00.000Z', true, true],
  ['p_cat_20261231_k1413', 'scorpnoticias', "For more than 70 years, Santa believers have called a hotline at a mi", 'gh:videos-5000-b/7722870045709192462', '2026-12-31T11:54:00.000Z', true, true],
  ['p_cat_20261231_k1414', 'scorpcinema', "Me dá um nome e 10 minutinhos", 'gh:videos-5000-b/7718757174352153877', '2026-12-31T11:53:00.000Z', true, true],
  ['p_cat_20261231_k1415', 'scorpmemes', "SIM OU SIM?!", 'gh:videos-5000-b/7681125317464870165', '2026-12-31T11:52:00.000Z', true, true],
  ['p_cat_20261231_k1416', 'scorpmusica', "Hootie frutti RMX", 'gh:videos-5000-b/7707331813743529234', '2026-12-31T11:51:00.000Z', true, true],
  ['p_cat_20261231_k1417', 'scorpbrasil', "Genteeee, vocês não têm ideia dos desejos que eu tô tendo n", 'gh:videos-5000-b/7708822196843547922', '2026-12-31T11:50:00.000Z', true, true],
  ['p_cat_20261231_k1418', 'scorppodcasts', "Is it safe to microwave plastic containers? Shanna Swan, Ph.D., profe", 'gh:videos-5000-b/7449779335231229214', '2026-12-31T11:49:00.000Z', true, true],
  ['p_cat_20261231_k1419', 'scorpesportes', "A golden moment, with all the emotion to match. Antoinette Rijpma", 'gh:videos-5000-b/7714707170872380694', '2026-12-31T11:48:00.000Z', true, true],
  ['p_cat_20261231_k1420', 'scorpcinema', "Mais uma sessão de com omeleters por aqui e,", 'gh:videos-5000-b/7719731021129829650', '2026-12-31T11:47:00.000Z', true, true],
  ['p_cat_20261231_k1421', 'scorpmemes', "Tânia… te amo", 'gh:videos-5000-b/7470885613982518583', '2026-12-31T11:46:00.000Z', true, true],
  ['p_cat_20261231_k1422', 'scorpmusica', "Explodiu, tropa Dançando o meu novo hit “SE SAUDADE SENTIR (SE PREP", 'gh:videos-5000-b/7629743123870305556', '2026-12-31T11:45:00.000Z', true, true],
  ['p_cat_20261231_k1423', 'scorpbrasil', "Eles mandaram MUITO BEM!", 'gh:videos-5000-b/7717667246495091989', '2026-12-31T11:44:00.000Z', true, true],
  ['p_cat_20261231_k1424', 'scorppodcasts', "No dia 16 de janeiro de 2025, a SpaceX realizou o sétimo voo de teste", 'gh:videos-5000-b/7460901420263361797', '2026-12-31T11:43:00.000Z', true, true],
  ['p_cat_20261231_k1425', 'scorpgames', "Tirei meu amigo secreto do e já pensei em algumas ideias", 'gh:videos-5000-b/7722153830187732232', '2026-12-31T11:42:00.000Z', true, true],
  ['p_cat_20261231_k1426', 'scorpnoticias', "O presidente dos EUA, Donald Trump, dirigiu-se aos líderes mundiais d", 'gh:videos-5000-b/7719491202990476566', '2026-12-31T11:41:00.000Z', true, true],
  ['p_cat_20261231_k1427', 'scorpcinema', "Um objeto que preserva as marcas de um dos momentos mais difíceis", 'gh:videos-5000-b/7704698248975469837', '2026-12-31T11:40:00.000Z', true, true],
  ['p_cat_20261231_k1428', 'scorpmemes', "Sasacanagem da adm", 'gh:videos-5000-b/7618759783251709202', '2026-12-31T11:39:00.000Z', true, true],
  ['p_cat_20261231_k1429', 'scorpmusica', "Pronto e cheirando", 'gh:videos-5000-b/7690047043536030994', '2026-12-31T11:38:00.000Z', true, true],
  ['p_cat_20261231_k1430', 'scorpbrasil', "MC Paiva e Soso Careca conversaram com o repórter Cadu Safner, do por", 'gh:videos-5000-b/7721435017817132296', '2026-12-31T11:37:00.000Z', true, true],
  ['p_cat_20261231_k1431', 'scorppodcasts', "Ficção científica boa tem endereço. Se você gosta de histórias que", 'gh:videos-5000-b/7667969639950912789', '2026-12-31T11:36:00.000Z', true, true],
  ['p_cat_20261231_k1432', 'scorpesportes', "The star who grew up dreaming of becoming Cristiano Ronaldo", 'gh:videos-5000-b/7724390948796517654', '2026-12-31T11:35:00.000Z', true, true],
  ['p_cat_20261231_k1433', 'scorpnoticias', "Yes we do", 'gh:videos-5000-b/7641621687611559190', '2026-12-31T11:34:00.000Z', true, true],
  ['p_cat_20261231_k1434', 'scorpcinema', "E quando o Fiuk ficou com medo do Arthur e a Juliette teve que ir com", 'gh:videos-5000-b/7721820720019377409', '2026-12-31T11:33:00.000Z', true, true],
  ['p_cat_20261231_k1435', 'scorpmemes', "Treino de costa bem de leve, vamos colocar o shape. bora", 'gh:videos-5000-b/7651022967777807637', '2026-12-31T11:32:00.000Z', true, true],
  ['p_cat_20261231_k1436', 'scorpmusica', "Familia, acabamos de liberar clipe de O que eu faço amanhã no Youtube", 'gh:videos-5000-b/7715464124351663368', '2026-12-31T11:31:00.000Z', true, true],
  ['p_cat_20261231_k1437', 'scorpbrasil', "A POLUIÇÃO entra no CARRO com a JANELA FECHADA? Quando estamos no trâ", 'gh:videos-5000-b/7692162207945084180', '2026-12-31T11:30:00.000Z', true, true],
  ['p_cat_20261231_k1438', 'scorpesportes', "The skills are on show from all around the world ahead of the FIFA U", 'gh:videos-5000-b/7699833651806080278', '2026-12-31T11:29:00.000Z', true, true],
  ['p_cat_20261231_k1439', 'scorpgames', "Amor postei sem querer", 'gh:videos-5000-b/7282165590280686853', '2026-12-31T11:28:00.000Z', true, true],
  ['p_cat_20261231_k1440', 'scorpnoticias', "MEGASENA DA VIRADA Quais números não têm aparecido nos últimos sort", 'gh:videos-5000-b/7724805677574524178', '2026-12-31T11:27:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 44 shortsOnly.
const CATEGORY_SEED_POSTS_29 = [
  ['p_cat_20261231_k1441', 'scorpmemes', "•• assista 'Pedrinho Matador' completo no youtube", 'gh:videos-5000-b/7404655548790082832', '2026-12-31T13:04:00.000Z', true, true],
  ['p_cat_20261231_k1442', 'scorpbrasil', "Wi-Fi do vizinho", 'gh:videos-5000-b/7509572524435426616', '2026-12-31T13:03:00.000Z', true, true],
  ['p_cat_20261231_k1443', 'scorpviagens', "quando você perde o medo de ser demitido", 'gh:videos-5000-b/7527791916692425990', '2026-12-31T13:02:00.000Z', true, true],
  ['p_cat_20261231_k1444', 'scorpmemes', "De hoje com ela", 'gh:videos-5000-b/7582346286129499412', '2026-12-31T13:01:00.000Z', true, true],
  ['p_cat_20261231_k1445', 'scorpculinaria', "Só Cif Limpeza Milagrosa pra fazer milagres e deixar seu tênis brillhando pro ano novo!!", 'gh:videos-5000-b/7589669275372162311', '2026-12-31T13:00:00.000Z', true, true],
  ['p_cat_20261231_k1446', 'scorpmemes', "o uc tranca a cada briga haha", 'gh:videos-5000-b/7610189274394201364', '2026-12-31T12:59:00.000Z', true, true],
  ['p_cat_20261231_k1447', 'scorpmusica', "Essa música é boa dms", 'gh:videos-5000-b/7634270310321245458', '2026-12-31T12:58:00.000Z', true, true],
  ['p_cat_20261231_k1448', 'scorpbrasil', "Fui entrar na trend e percebi que o gingado tá no sangue… só não circ", 'gh:videos-5000-b/7639500302122618133', '2026-12-31T12:57:00.000Z', true, true],
  ['p_cat_20261231_k1449', 'scorpculinaria', "E essa trend!? Quem tá salvando pra fazer igual?", 'gh:videos-5000-b/7640233898852617492', '2026-12-31T12:56:00.000Z', true, true],
  ['p_cat_20261231_k1450', 'scorpbrasil', "Eu detesto quando ele manda eu descer de vagar", 'gh:videos-5000-b/7649478762542796050', '2026-12-31T12:55:00.000Z', true, true],
  ['p_cat_20261231_k1451', 'scorpbrasil', "Meu cartão que se vire depois", 'gh:videos-5000-b/7670315977397095700', '2026-12-31T12:54:00.000Z', true, true],
  ['p_cat_20261231_k1452', 'scorpmemes', "Comente o número do seu candidato a presidência", 'gh:videos-5000-c/7678710147551628564', '2026-12-31T12:53:00.000Z', true, true],
  ['p_cat_20261231_k1453', 'scorpcinema', "revelação emocionante da atriz…", 'gh:videos-5000-c/7691369409503300916', '2026-12-31T12:52:00.000Z', true, true],
  ['p_cat_20261231_k1454', 'scorpmemes', "isso é muito divertido", 'gh:videos-5000-c/7696306283275767048', '2026-12-31T12:51:00.000Z', true, true],
  ['p_cat_20261231_k1455', 'scorpmusica', "já virei profissional", 'gh:videos-5000-c/7715070689748749589', '2026-12-31T12:50:00.000Z', true, true],
  ['p_cat_20261231_k1456', 'scorpmusica', "Gostosoawn", 'gh:videos-5000-c/7721400508958641415', '2026-12-31T12:49:00.000Z', true, true],
  ['p_cat_20261231_k1457', 'scorpmusica', "Quando q eu começo a virar um Cullen?", 'gh:videos-5000-c/7724028828921629953', '2026-12-31T12:48:00.000Z', true, true],
  ['p_cat_20261231_k1458', 'scorpbrasil', "BATE VOLTA VALE", 'gh:videos-5000-c/7686935379043290389', '2026-12-31T12:47:00.000Z', true, true],
  ['p_cat_20261231_k1459', 'scorpmusica', "Som novo com MC Livinho", 'gh:videos-5000-c/7704306556598357256', '2026-12-31T12:46:00.000Z', true, true],
  ['p_cat_20261231_k1460', 'scorpmusica', "Climinha de sextou!! EU AMO ISSOO ‍️ PARARAAAA PARARAA PA PA", 'gh:videos-5000-c/7718140511739235591', '2026-12-31T12:45:00.000Z', true, true],
  ['p_cat_20261231_k1461', 'scorpbrasil', "Mas por que você demora tanto pra se arrumar?", 'gh:videos-5000-c/7418971045027253509', '2026-12-31T12:44:00.000Z', true, true],
  ['p_cat_20261231_k1462', 'scorpbrasil', "Ta bom pro ce naia?” ️", 'gh:videos-5000-c/7685124924591197461', '2026-12-31T12:43:00.000Z', true, true],
  ['p_cat_20261231_k1463', 'scorpmusica', "PFVR, ME DEIXA LÁ TÁ? kakakaka ‍️", 'gh:videos-5000-c/7716669506319305985', '2026-12-31T12:42:00.000Z', true, true],
  ['p_cat_20261231_k1464', 'scorppodcasts', "Romeu Zema no Inteligência Ltda 3", 'gh:videos-5000-c/7635099155404279048', '2026-12-31T12:41:00.000Z', true, true],
  ['p_cat_20261231_k1465', 'scorpmusica', "Marca quem vai pra Salvador com você curtir essa agoniaaaa", 'gh:videos-5000-c/7721856170113207558', '2026-12-31T12:40:00.000Z', true, true],
  ['p_cat_20261231_k1466', 'scorpbrasil', "A reação do Neymar com o futebol da seleção brasileira", 'gh:videos-5000-c/7384289205666696454', '2026-12-31T12:39:00.000Z', true, true],
  ['p_cat_20261231_k1467', 'scorpmemes', "A história dos 90/10", 'gh:videos-5000-c/7551927798290599224', '2026-12-31T12:38:00.000Z', true, true],
  ['p_cat_20261231_k1468', 'scorpgames', "Não entendo ela", 'gh:videos-5000-c/7562670452896730389', '2026-12-31T12:37:00.000Z', true, true],
  ['p_cat_20261231_k1469', 'scorpmemes', "Você nunca vai me esquecer", 'gh:videos-5000-c/7628333367301377300', '2026-12-31T12:36:00.000Z', true, true],
  ['p_cat_20261231_k1470', 'scorpgames', "Os jovens e o six seven está indo longe demais", 'gh:videos-5000-c/7634662579624774930', '2026-12-31T12:35:00.000Z', true, true],
  ['p_cat_20261231_k1471', 'scorpgames', "JOGADA ABSURDA", 'gh:videos-5000-c/7650273066773122312', '2026-12-31T12:34:00.000Z', true, true],
  ['p_cat_20261231_k1472', 'scorpgames', "O Verno fez o Pick'ems dele do Você concorda? Mud", 'gh:videos-5000-c/7688372555807296781', '2026-12-31T12:33:00.000Z', true, true],
  ['p_cat_20261231_k1473', 'scorpbrasil', "A OBRA-PRIMA é PRIMA de QUEM? Todo mundo sabe que a Monalisa é uma ob", 'gh:videos-5000-c/7691381676932353288', '2026-12-31T12:32:00.000Z', true, true],
  ['p_cat_20261231_k1474', 'scorpbrasil', "A paixão por carros começa muito antes da primeira carteira de motori", 'gh:videos-5000-c/7694658037696498951', '2026-12-31T12:31:00.000Z', true, true],
  ['p_cat_20261231_k1475', 'scorpbrasil', "ONÇA-PINTADA GIGANTE Caminha pela Floresta Amazônica e Impressiona co", 'gh:videos-5000-c/7706903332979297556', '2026-12-31T12:30:00.000Z', true, true],
  ['p_cat_20261231_k1476', 'scorpmemes', "GATITOSIMITADORA", 'gh:videos-5000-c/7715542276922985746', '2026-12-31T12:29:00.000Z', true, true],
  ['p_cat_20261231_k1477', 'scorpgames', "Bahia foi brincar e acabou sendo resenhado kkkkkkkkk Assista comple", 'gh:videos-5000-c/7715555910306909492', '2026-12-31T12:28:00.000Z', true, true],
  ['p_cat_20261231_k1478', 'scorpgames', "O ALOK É MUITO FLUXO ‍", 'gh:videos-5000-c/7715939118026378517', '2026-12-31T12:27:00.000Z', true, true],
  ['p_cat_20261231_k1479', 'scorpesportes', "ESTÁ NO AR: HOJE TEM UM DUELO DIFERENTE NO ARRANCADÃO! Saaaaalve", 'gh:videos-5000-c/7717684278406024469', '2026-12-31T12:26:00.000Z', true, true],
  ['p_cat_20261231_k1480', 'scorppodcasts', "Vascaína sofredora e apaixonada", 'gh:videos-5000-c/7719647320387636487', '2026-12-31T12:25:00.000Z', true, true],
  ['p_cat_20261231_k1481', 'scorpbrasil', "A Rockstar não tá pra brincadeira! Se liga no time do CTUP e do Jovem", 'gh:videos-5000-c/7723226558533537025', '2026-12-31T12:24:00.000Z', true, true],
  ['p_cat_20261231_k1482', 'scorpesportes', "QUE MORAL! O influenciador Luva de Pedreiro se encontrou com Cristi", 'gh:videos-5000-c/7724458135443983636', '2026-12-31T12:23:00.000Z', true, true],
  ['p_cat_20261231_k1483', 'scorpesportes', "Não tem jeito... o Mbappé assumiu o legado do CR7", 'gh:videos-5000-c/7724513140775423284', '2026-12-31T12:22:00.000Z', true, true],
  ['p_cat_20261231_k1484', 'scorpmemes', "Seu gato come todo curvado? Essa tigela elevada deixa ele comer na", 'gh:videos-5000-c/7724735584152866069', '2026-12-31T12:21:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 62 shortsOnly.
const CATEGORY_SEED_POSTS_30 = [
  ['p_cat_20261231_k1485', 'scorpmemes', "juntos desde os 14 aninhos", 'gh:videos-5000-c/7631298239983078677', '2026-12-31T13:16:00.000Z', true, true],
  ['p_cat_20261231_k1486', 'scorpbrasil', "Já assistiram o episódio final?", 'gh:videos-5000-c/7654990478584057109', '2026-12-31T13:15:00.000Z', true, true],
  ['p_cat_20261231_k1487', 'scorpbrasil', "eu tenho certeza que elas fazem isso", 'gh:videos-5000-c/7665853648525675796', '2026-12-31T13:14:00.000Z', true, true],
  ['p_cat_20261231_k1488', 'scorpbrasil', "ele elogia já esculhambando lkkk", 'gh:videos-5000-c/7689201898032778516', '2026-12-31T13:13:00.000Z', true, true],
  ['p_cat_20261231_k1489', 'scorpmemes', "•• votem no Sulfite. Ele é um Huscky Albino e Siberiano kkkk", 'gh:videos-5000-c/7691483981824478484', '2026-12-31T13:12:00.000Z', true, true],
  ['p_cat_20261231_k1490', 'scorpmemes', "que café estranho é esse p ver chapado", 'gh:videos-5000-c/7692493092930227474', '2026-12-31T13:11:00.000Z', true, true],
  ['p_cat_20261231_k1491', 'scorpgames', "Desistir nunca foi 1 opção", 'gh:videos-5000-c/7718805994762980629', '2026-12-31T13:10:00.000Z', true, true],
  ['p_cat_20261231_k1492', 'scorpmusica', "Obrigado deus eu suportei o processo ️ obrigado fãs amo todos vcs", 'gh:videos-5000-c/7716362103543778581', '2026-12-31T13:09:00.000Z', true, true],
  ['p_cat_20261231_k1493', 'scorpmusica', "Ohhhh, ces pediram, agora vão ouvir a versão completa", 'gh:videos-5000-c/7724835033663491349', '2026-12-31T13:08:00.000Z', true, true],
  ['p_cat_20261231_k1494', 'scorpbrasil', "E essa lista, tá certa ? fala pra nois", 'gh:videos-5000-c/7710736579798535431', '2026-12-31T13:07:00.000Z', true, true],
  ['p_cat_20261231_k1495', 'scorppodcasts', "Todo mundo tem um valor ‍️", 'gh:videos-5000-c/7720292273782689044', '2026-12-31T13:06:00.000Z', true, true],
  ['p_cat_20261231_k1496', 'scorpbrasil', "Vitimista x vitimista", 'gh:videos-5000-c/7684392536001219860', '2026-12-31T13:05:00.000Z', true, true],
  ['p_cat_20261231_k1497', 'scorpmusica', "Luan Pereira no som que tá bombando", 'gh:videos-5000-c/7725242042158206229', '2026-12-31T13:04:00.000Z', true, true],
  ['p_cat_20261231_k1498', 'scorpmusica', "Sem dúvidas, saber que meu trabalho é a terapia de tantas pessoas é o", 'gh:videos-5000-c/7721782721701219636', '2026-12-31T13:03:00.000Z', true, true],
  ['p_cat_20261231_k1499', 'scorppodcasts', "Neste episódio do PrimoCast, recebemos Caio Amato para uma conversa s", 'gh:videos-5000-c/7704389383662636296', '2026-12-31T13:02:00.000Z', true, true],
  ['p_cat_20261231_k1500', 'scorpmusica', "VAI DERRETER ️️️️ Araújo DC", 'gh:videos-5000-c/7723715347655757064', '2026-12-31T13:01:00.000Z', true, true],
  ['p_cat_20261231_k1501', 'scorpmusica', "Melhor presente q já recebi na minha vida ️", 'gh:videos-5000-c/7722931567131102472', '2026-12-31T13:00:00.000Z', true, true],
  ['p_cat_20261231_k1502', 'scorpmemes', "As ideia kkk", 'gh:videos-5000-c/7533816793438113080', '2026-12-31T12:59:00.000Z', true, true],
  ['p_cat_20261231_k1503', 'scorpgames', "Não têm igual…", 'gh:videos-5000-c/7572689116819721492', '2026-12-31T12:58:00.000Z', true, true],
  ['p_cat_20261231_k1504', 'scorpmemes', "Você gosta de chocolate", 'gh:videos-5000-c/7592627046573182228', '2026-12-31T12:57:00.000Z', true, true],
  ['p_cat_20261231_k1505', 'scorpgames', "GRAFITE PRO MAGIXX", 'gh:videos-5000-c/7653180799574871304', '2026-12-31T12:56:00.000Z', true, true],
  ['p_cat_20261231_k1506', 'scorpbrasil', "Selva Amazônica por Dentro — Cenas Reais de Animais na Amazônia em Me", 'gh:videos-5000-c/7664808438765063445', '2026-12-31T12:55:00.000Z', true, true],
  ['p_cat_20261231_k1507', 'scorpesportes', "QUAL PICAPE ACELERA MAIS: V8 DOS ANOS 2000 OU QUATRO CILINDROS ATUAL", 'gh:videos-5000-c/7717683078679760129', '2026-12-31T12:54:00.000Z', true, true],
  ['p_cat_20261231_k1508', 'scorpbrasil', "QUAL é a MÁGICA da ESPONJA MÁGICA? Uma esponja branca, um pouco de á", 'gh:videos-5000-c/7717767379890998549', '2026-12-31T12:53:00.000Z', true, true],
  ['p_cat_20261231_k1509', 'scorpbrasil', "Como são os novos Macs e iPads mini? Gabriel Rimi visitou o espaço da", 'gh:videos-5000-c/7720010836332350728', '2026-12-31T12:52:00.000Z', true, true],
  ['p_cat_20261231_k1510', 'scorpbrasil', "O Brasil é diferenciado! Em um papo exclusivo com Bruno Rocha, o noss", 'gh:videos-5000-c/7720264316817083655', '2026-12-31T12:51:00.000Z', true, true],
  ['p_cat_20261231_k1511', 'scorpmemes', "Se eu couber, eu sento", 'gh:videos-5000-c/7724761858397261077', '2026-12-31T12:50:00.000Z', true, true],
  ['p_cat_20261231_k1512', 'scorpcinema', "Tropa do 7 will return. RAULS renovada para a 2ª temporada", 'gh:videos-5000-c/7722127987365170450', '2026-12-31T12:49:00.000Z', true, true],
  ['p_cat_20261231_k1513', 'scorpmusica', "Nem o Embaixador escapa, bb. Parabéns pelo trabalho,PRF!", 'gh:videos-5000-c/7668392504219225364', '2026-12-31T12:48:00.000Z', true, true],
  ['p_cat_20261231_k1514', 'scorpbrasil', "A energia de Ilariê é MARAVILHOSAAA! Não tem como ficar parado, é imp", 'gh:videos-5000-c/7724086210901150996', '2026-12-31T12:47:00.000Z', true, true],
  ['p_cat_20261231_k1515', 'scorppodcasts', "Eu sou a favor de prisão perpétua no Brasil.' Quem falou isso é mili", 'gh:videos-5000-c/7724818244426747157', '2026-12-31T12:46:00.000Z', true, true],
  ['p_cat_20261231_k1516', 'scorpesportes', "Bora pro treino, Flaquito!", 'gh:videos-5000-c/7718059588431613202', '2026-12-31T12:45:00.000Z', true, true],
  ['p_cat_20261231_k1517', 'scorpgames', "Coisa linda de se ver", 'gh:videos-5000-c/7620515133105949973', '2026-12-31T12:44:00.000Z', true, true],
  ['p_cat_20261231_k1518', 'scorpcinema', "Ufa... essa doeu ‍", 'gh:videos-5000-c/7717674846024469778', '2026-12-31T12:43:00.000Z', true, true],
  ['p_cat_20261231_k1519', 'scorpmemes', "Esses jovens de hoje em dia", 'gh:videos-5000-c/7620443285827489044', '2026-12-31T12:42:00.000Z', true, true],
  ['p_cat_20261231_k1520', 'scorpmusica', "Stop the wedding", 'gh:videos-5000-c/7711165037947260168', '2026-12-31T12:41:00.000Z', true, true],
  ['p_cat_20261231_k1521', 'scorpbrasil', "As Paquitas se apresentam no show “O Último Voo da Nave”, da", 'gh:videos-5000-c/7721682760666074389', '2026-12-31T12:40:00.000Z', true, true],
  ['p_cat_20261231_k1522', 'scorppodcasts', "Qual o jeito certo de estudar? Prof. Engenheiro do e", 'gh:videos-5000-c/7721472420619570440', '2026-12-31T12:39:00.000Z', true, true],
  ['p_cat_20261231_k1523', 'scorpesportes', "Veja como foi o nocaute do no Ao vivo agora n", 'gh:videos-5000-c/7718642323000691969', '2026-12-31T12:38:00.000Z', true, true],
  ['p_cat_20261231_k1524', 'scorpnoticias', "Ousted Bangladeshi Prime Minister Sheikh Hasina turned back at the In", 'gh:videos-5000-c/7724284749015010591', '2026-12-31T12:37:00.000Z', true, true],
  ['p_cat_20261231_k1525', 'scorpcinema', "Quer saber as opiniões - SEM SPOILER - do nosso elenco sobre VINGADOR", 'gh:videos-5000-c/7719665889058016532', '2026-12-31T12:36:00.000Z', true, true],
  ['p_cat_20261231_k1526', 'scorpmemes', "Alguem aqui ja foi assistir stand-up ao vivo?!", 'gh:videos-5000-c/7207447909808229638', '2026-12-31T12:35:00.000Z', true, true],
  ['p_cat_20261231_k1527', 'scorpmusica', "Já estou sentindo os sinais", 'gh:videos-5000-c/7683994425013357844', '2026-12-31T12:34:00.000Z', true, true],
  ['p_cat_20261231_k1528', 'scorppodcasts', "No começo, não dava visualização. Depois, os mesmos vídeos passaram a", 'gh:videos-5000-c/7715805245259009300', '2026-12-31T12:33:00.000Z', true, true],
  ['p_cat_20261231_k1529', 'scorpesportes', "É o grêmio copero!!!!!", 'gh:videos-5000-c/7705580338155638022', '2026-12-31T12:32:00.000Z', true, true],
  ['p_cat_20261231_k1530', 'scorpgames', "IFood entregando tudo, até agua para os secadores nas quartas da King", 'gh:videos-5000-c/7712126971408370951', '2026-12-31T12:31:00.000Z', true, true],
  ['p_cat_20261231_k1531', 'scorpnoticias', "Finnish President Alexander Stubb spoke at the G20 summit in Florida", 'gh:videos-5000-c/7719265951694261518', '2026-12-31T12:30:00.000Z', true, true],
  ['p_cat_20261231_k1532', 'scorpcinema', "Alguém aqui já superou Porque nós, ai", 'gh:videos-5000-c/7713608182462958862', '2026-12-31T12:29:00.000Z', true, true],
  ['p_cat_20261231_k1533', 'scorpmemes', "Niver da mia <3", 'gh:videos-5000-c/7695086785692437766', '2026-12-31T12:28:00.000Z', true, true],
  ['p_cat_20261231_k1534', 'scorpmusica', "Nos vemos hoje no Palco Mundo do in Rio com Theory em 'K", 'gh:videos-5000-c/7684236459301293333', '2026-12-31T12:27:00.000Z', true, true],
  ['p_cat_20261231_k1535', 'scorpbrasil', "ELA NÃO TÁ SABENDO LIDAR! Vanessa desabafa com Sílvia sobre Bella ser", 'gh:videos-5000-c/7721154874892619028', '2026-12-31T12:26:00.000Z', true, true],
  ['p_cat_20261231_k1536', 'scorpnoticias', "O deputado federal Reginaldo Lopes (PT-MG) e vice-líder do governo Lu", 'gh:videos-5000-c/7700761984895110407', '2026-12-31T12:25:00.000Z', true, true],
  ['p_cat_20261231_k1537', 'scorpcinema', "Uma dupla icônica: e o Txutxucão Só a geração XSPB o", 'gh:videos-5000-c/7721571761631857940', '2026-12-31T12:24:00.000Z', true, true],
  ['p_cat_20261231_k1538', 'scorpmemes', "Aquele desabafo ao vivo na TV. ‍", 'gh:videos-5000-c/7500611081505656119', '2026-12-31T12:23:00.000Z', true, true],
  ['p_cat_20261231_k1539', 'scorpmusica', "Se já grudou na cabeça imagina agora disponível no Youtube, o pau vai", 'gh:videos-5000-c/7697286862255557909', '2026-12-31T12:22:00.000Z', true, true],
  ['p_cat_20261231_k1540', 'scorpbrasil', "Chegando na Band!", 'gh:videos-5000-c/7714451496636566792', '2026-12-31T12:21:00.000Z', true, true],
  ['p_cat_20261231_k1541', 'scorppodcasts', "Nuestro primer video, dejen sus dudas, las resolveremos todas", 'gh:videos-5000-c/6946787401951988997', '2026-12-31T12:20:00.000Z', true, true],
  ['p_cat_20261231_k1542', 'scorpesportes', "Eu amo o meu elenco!", 'gh:videos-5000-c/7714938765659081992', '2026-12-31T12:19:00.000Z', true, true],
  ['p_cat_20261231_k1543', 'scorpnoticias', "Nem todo mundo cabe em um país', declarou certa vez o presidente", 'gh:videos-5000-c/7714038025247886614', '2026-12-31T12:18:00.000Z', true, true],
  ['p_cat_20261231_k1544', 'scorpcinema', "Morando nesse vídeo dos bastidores de O Corpo", 'gh:videos-5000-c/7717690333580070145', '2026-12-31T12:17:00.000Z', true, true],
  ['p_cat_20261231_k1545', 'scorpmemes', "Vamos de treino, tempo ruim o tempo todo", 'gh:videos-5000-c/7653526561596951829', '2026-12-31T12:16:00.000Z', true, true],
  ['p_cat_20261231_k1546', 'scorpmusica', "BUGGY KROPF", 'gh:videos-5000-c/7720373870384942343', '2026-12-31T12:15:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 65 shortsOnly.
const CATEGORY_SEED_POSTS_31 = [
  ['p_cat_20261231_k1547', 'scorpmusica', "Triste . @", 'gh:videos-5000-c/7090204572861336837', '2026-12-31T13:33:00.000Z', true, true],
  ['p_cat_20261231_k1548', 'scorpviagens', "tipos de alunos no primeiro dia de aula", 'gh:videos-5000-c/7465103337562623238', '2026-12-31T13:32:00.000Z', true, true],
  ['p_cat_20261231_k1549', 'scorpbrasil', "Só vale resposta errada", 'gh:videos-5000-c/7530748469745634566', '2026-12-31T13:31:00.000Z', true, true],
  ['p_cat_20261231_k1550', 'scorpculinaria', "Sinais que seu humano é tóxico", 'gh:videos-5000-c/7577849407547149589', '2026-12-31T13:30:00.000Z', true, true],
  ['p_cat_20261231_k1551', 'scorpmemes', "•• KKKKKKKK MEU IRMÃO PO", 'gh:videos-5000-c/7583405742300892434', '2026-12-31T13:29:00.000Z', true, true],
  ['p_cat_20261231_k1552', 'scorpmemes', "inguau em", 'gh:videos-5000-c/7602390624586779924', '2026-12-31T13:28:00.000Z', true, true],
  ['p_cat_20261231_k1553', 'scorpbrasil', "Homens hoje em dia", 'gh:videos-5000-c/7609063534009339156', '2026-12-31T13:27:00.000Z', true, true],
  ['p_cat_20261231_k1554', 'scorpculinaria', "O meu colchão Bellona virou um BOLLOna E aproveitando esse clima de festa, eu já vou", 'gh:videos-5000-c/7657667471167507732', '2026-12-31T13:26:00.000Z', true, true],
  ['p_cat_20261231_k1555', 'scorpbrasil', "o final kkkkkkkkkkkkkkkkkk", 'gh:videos-5000-c/7668353440682167569', '2026-12-31T13:25:00.000Z', true, true],
  ['p_cat_20261231_k1556', 'scorpmemes', "O que vc faria?", 'gh:videos-5000-c/7704105249438485768', '2026-12-31T13:24:00.000Z', true, true],
  ['p_cat_20261231_k1557', 'scorpmemes', "To vendendo meu vestido do Natal Interessados chama no direct", 'gh:videos-5000-c/7723604904182402325', '2026-12-31T13:23:00.000Z', true, true],
  ['p_cat_20261231_k1558', 'scorppodcasts', "1 Funkeira Vs 25 Policiais Baile Funk: Polêmica e Soluções para Jove", 'gh:videos-5000-c/7614718369471712530', '2026-12-31T13:22:00.000Z', true, true],
  ['p_cat_20261231_k1559', 'scorpbrasil', "Não da pra gaguejar perto do jhony!", 'gh:videos-5000-c/7333363179075980550', '2026-12-31T13:21:00.000Z', true],
  ['p_cat_20261231_k1560', 'scorppodcasts', "Legado na Comunidade: Ações que Transformam e Inspiram", 'gh:videos-5000-c/7632521981027437832', '2026-12-31T13:20:00.000Z', true, true],
  ['p_cat_20261231_k1561', 'scorpmusica', "Se perguntarem o que é o amor pra mim… É você, Zuzu ️", 'gh:videos-5000-c/7710339361157451016', '2026-12-31T13:19:00.000Z', true, true],
  ['p_cat_20261231_k1562', 'scorpmusica', "O verão tem esse som aqui, tá??", 'gh:videos-5000-c/7722587895608937729', '2026-12-31T13:18:00.000Z', true, true],
  ['p_cat_20261231_k1563', 'scorpmusica', "Se não for com o ballet quente assim, nem me chama pro baile", 'gh:videos-5000-c/7720450817131695381', '2026-12-31T13:17:00.000Z', true],
  ['p_cat_20261231_k1564', 'scorppodcasts', "Entregador de App: Fatura R6.000/mês? Veja a Verdade!", 'gh:videos-5000-c/7634243278895975698', '2026-12-31T13:16:00.000Z', true],
  ['p_cat_20261231_k1565', 'scorpmusica', "Parece o meu ballet né? Mas, são meus fãs entregando tudo!", 'gh:videos-5000-c/7723803634693147905', '2026-12-31T13:15:00.000Z', true, true],
  ['p_cat_20261231_k1566', 'scorpbrasil', "Quem vem viver esse momento histórico com a gente? A venda geral d", 'gh:videos-5000-c/7721776101172858118', '2026-12-31T13:14:00.000Z', true, true],
  ['p_cat_20261231_k1567', 'scorpbrasil', "Animais da Floresta Amazônica em Atividade — Registros Reais da Vida", 'gh:videos-5000-c/7610483453888318741', '2026-12-31T13:13:00.000Z', true, true],
  ['p_cat_20261231_k1568', 'scorpgames', "Acesse o Sócio Sofredor e mande seu meme", 'gh:videos-5000-c/7617173043705548040', '2026-12-31T13:12:00.000Z', true, true],
  ['p_cat_20261231_k1569', 'scorpmemes', "ah! café faz mal!..faz mal se vc não tomar", 'gh:videos-5000-c/7626830788923002133', '2026-12-31T13:11:00.000Z', true, true],
  ['p_cat_20261231_k1570', 'scorpmemes', "Você sabia que o Elgato tem uma ai de lol ? Apelão", 'gh:videos-5000-c/7633243008313363720', '2026-12-31T13:10:00.000Z', true, true],
  ['p_cat_20261231_k1571', 'scorpgames', "Conhece o dunha", 'gh:videos-5000-c/7633541207569861906', '2026-12-31T13:09:00.000Z', true, true],
  ['p_cat_20261231_k1572', 'scorpbrasil', "Tem evolução que merece ser admirada Do clássico que marcou época", 'gh:videos-5000-c/7681678761904868628', '2026-12-31T13:08:00.000Z', true, true],
  ['p_cat_20261231_k1573', 'scorpgames', "Ele se diverte com a HUSH", 'gh:videos-5000-c/7702106422774926605', '2026-12-31T13:07:00.000Z', true, true],
  ['p_cat_20261231_k1574', 'scorpgames', "Chegou a hora de fazer história mais uma vez. Hoje, às 9h", 'gh:videos-5000-c/7704906636342627605', '2026-12-31T13:06:00.000Z', true, true],
  ['p_cat_20261231_k1575', 'scorpgames', "Coringa se diverte com pouco nesse GTA kkkkkkkkk", 'gh:videos-5000-c/7714788029621226759', '2026-12-31T13:05:00.000Z', true, true],
  ['p_cat_20261231_k1576', 'scorppodcasts', "deixa os caras resenhar", 'gh:videos-5000-c/7716958370418134280', '2026-12-31T13:04:00.000Z', true, true],
  ['p_cat_20261231_k1577', 'scorpesportes', "VÍDEO NOVO NO AR: ANDAMOS NO NOVO CARRO DE RALI DA MITSUBISHI! Co", 'gh:videos-5000-c/7717674008946445589', '2026-12-31T13:03:00.000Z', true, true],
  ['p_cat_20261231_k1578', 'scorpbrasil', "O The Game Awards entregou tudo: surpresas no palco, trailers de peso", 'gh:videos-5000-c/7718124240968469761', '2026-12-31T13:02:00.000Z', true, true],
  ['p_cat_20261231_k1579', 'scorpgames', "Yuri Boian, o herói silencioso", 'gh:videos-5000-c/7718427572735937813', '2026-12-31T13:01:00.000Z', true, true],
  ['p_cat_20261231_k1580', 'scorpbrasil', "Tá valendo! Nesta quarta-feira (16), o presidente Lula (PT) comemorou", 'gh:videos-5000-c/7719896243845090561', '2026-12-31T13:00:00.000Z', true, true],
  ['p_cat_20261231_k1581', 'scorpmemes', "Make burgir", 'gh:videos-5000-c/7722068540336999698', '2026-12-31T12:59:00.000Z', true, true],
  ['p_cat_20261231_k1582', 'scorpesportes', "FACILITOU A VIDA DO NEGRETE! O mc Daniel veio pedindo, né? Aí tomo", 'gh:videos-5000-c/7724089061530488070', '2026-12-31T12:58:00.000Z', true, true],
  ['p_cat_20261231_k1583', 'scorpesportes', "MELHOR DA HISTÓRIA X MELHOR DA ATUALIDADE dos quatro grandes de Sã", 'gh:videos-5000-c/7724338993634036998', '2026-12-31T12:57:00.000Z', true, true],
  ['p_cat_20261231_k1584', 'scorpesportes', "DE OLHO NO TRABALHO DE PAPA! A chegada de Joaquín Papa ao Flameng", 'gh:videos-5000-c/7724790370009140500', '2026-12-31T12:56:00.000Z', true, true],
  ['p_cat_20261231_k1585', 'scorpmemes', "Ele só queria comer em paz", 'gh:videos-5000-c/7724819724986551572', '2026-12-31T12:55:00.000Z', true, true],
  ['p_cat_20261231_k1586', 'scorpbrasil', "Ela arrasou demais! entregou tudo no desfile da", 'gh:videos-5000-c/7334605444985392389', '2026-12-31T12:54:00.000Z', true, true],
  ['p_cat_20261231_k1587', 'scorppodcasts', "Ninguém imagina a força de uma mãe até enfrentar uma cesárea — não é", 'gh:videos-5000-c/7478739067136462086', '2026-12-31T12:53:00.000Z', true, true],
  ['p_cat_20261231_k1588', 'scorpgames', "Jogador absurdo esse tal Doué", 'gh:videos-5000-c/7637186717434285332', '2026-12-31T12:52:00.000Z', true, true],
  ['p_cat_20261231_k1589', 'scorpmemes', "O que une uma das maiores igrejas do país ao maior escândalo bancário", 'gh:videos-5000-c/7688727172390948116', '2026-12-31T12:51:00.000Z', true, true],
  ['p_cat_20261231_k1590', 'scorpmusica', "ASSISTA AGORA! O vídeo oficial de já está no", 'gh:videos-5000-c/7634207801413340423', '2026-12-31T12:50:00.000Z', true, true],
  ['p_cat_20261231_k1591', 'scorpbrasil', "Acho que ele queria ficar no ar condicionado", 'gh:videos-5000-c/7380338272783928581', '2026-12-31T12:49:00.000Z', true, true],
  ['p_cat_20261231_k1592', 'scorppodcasts', "A importância de momentos de conexão real Assista ao episódio com", 'gh:videos-5000-c/7717648817159539976', '2026-12-31T12:48:00.000Z', true, true],
  ['p_cat_20261231_k1593', 'scorpesportes', "Bobadilla roubou a bola na área e Luciano deixou tudo igual no Maj", 'gh:videos-5000-c/7638393793464569108', '2026-12-31T12:47:00.000Z', true, true],
  ['p_cat_20261231_k1594', 'scorpgames', "Jeito diferente de estender roupa…", 'gh:videos-5000-c/7623911062072478994', '2026-12-31T12:46:00.000Z', true, true],
  ['p_cat_20261231_k1595', 'scorpnoticias', "A câmera de uma embarcação registrou o momento em que a lancha que le", 'gh:videos-5000-c/7725068079818001682', '2026-12-31T12:45:00.000Z', true, true],
  ['p_cat_20261231_k1596', 'scorpcinema', "Blanka é o BRASIL no Street Fighter! Choque de Cultura no ar no Yo", 'gh:videos-5000-c/7718188324007070997', '2026-12-31T12:44:00.000Z', true, true],
  ['p_cat_20261231_k1597', 'scorpmemes', "/04 Vitoria 27/04 Guarapari 01/05 Salto 02/05 Sao Paulo 10/05 Sao Pa", 'gh:videos-5000-c/7496900317804612869', '2026-12-31T12:43:00.000Z', true, true],
  ['p_cat_20261231_k1598', 'scorpmusica', "Ainda nem lançou e eu e minha neni estamos como? Metend", 'gh:videos-5000-c/7713239192372858119', '2026-12-31T12:42:00.000Z', true, true],
  ['p_cat_20261231_k1599', 'scorpbrasil', "Naja egipisia", 'gh:videos-5000-c/6899191714037206277', '2026-12-31T12:41:00.000Z', true, true],
  ['p_cat_20261231_k1600', 'scorppodcasts', "Double-Digit Learning Improvements With One Simple Protocol", 'gh:videos-5000-c/7453526067039554846', '2026-12-31T12:40:00.000Z', true, true],
  ['p_cat_20261231_k1601', 'scorpesportes', "Jogam, ganham e dançam!", 'gh:videos-5000-c/7713354920421854472', '2026-12-31T12:39:00.000Z', true, true],
  ['p_cat_20261231_k1602', 'scorpgames', "A live é comigo, a burocracia é com o Google Gemini Pedi uma vez, a", 'gh:videos-5000-c/7719174907896122642', '2026-12-31T12:38:00.000Z', true, true],
  ['p_cat_20261231_k1603', 'scorpnoticias', "Diamante na matriz", 'gh:videos-5000-c/7344761319972769030', '2026-12-31T12:37:00.000Z', true, true],
  ['p_cat_20261231_k1604', 'scorpcinema', "Ela pediu o divórcio e deixou todo mundo sem reação. A nova obsess", 'gh:videos-5000-c/7703951485087780110', '2026-12-31T12:36:00.000Z', true, true],
  ['p_cat_20261231_k1605', 'scorpmemes', "Arume-se cmg pro meu aniversário", 'gh:videos-5000-c/7715459756592286994', '2026-12-31T12:35:00.000Z', true, true],
  ['p_cat_20261231_k1606', 'scorpmusica', "Que eu amo você… Que eu quero você!", 'gh:videos-5000-c/7545985502801939718', '2026-12-31T12:34:00.000Z', true, true],
  ['p_cat_20261231_k1607', 'scorpbrasil', "Thanks a million!", 'gh:videos-5000-c/7675478347278863629', '2026-12-31T12:33:00.000Z', true, true],
  ['p_cat_20261231_k1608', 'scorppodcasts', "Por que a água não cai no espaço? No vídeo, o astronauta Chris Had", 'gh:videos-5000-c/7460885573616667910', '2026-12-31T12:32:00.000Z', true, true],
  ['p_cat_20261231_k1609', 'scorpnoticias', "Mexican President Claudia Sheinbaum responded to US President Donald", 'gh:videos-5000-c/7719798901833878798', '2026-12-31T12:31:00.000Z', true, true],
  ['p_cat_20261231_k1610', 'scorpcinema', "Quem aí lembra da história do limão?", 'gh:videos-5000-c/7720697133686574354', '2026-12-31T12:30:00.000Z', true, true],
  ['p_cat_20261231_k1611', 'scorpmemes', "Grandão da Galiléia aqui falou mesmo!", 'gh:videos-5000-c/7479482388142116151', '2026-12-31T12:29:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 171 shortsOnly.
const CATEGORY_SEED_POSTS_32 = [
  ['p_cat_20261231_k1612', 'scorpmusica', "Oq você quuer", 'gh:videos-5000-c/7156654941497609477', '2026-12-31T13:46:00.000Z', true, true],
  ['p_cat_20261231_k1613', 'scorpgames', "78 pul0 Theophilo", 'gh:videos-5000-c/7393463627228974341', '2026-12-31T13:45:00.000Z', true, true],
  ['p_cat_20261231_k1614', 'scorpmemes', "•• MANOOOOOO", 'gh:videos-5000-c/7493208161940147477', '2026-12-31T13:44:00.000Z', true, true],
  ['p_cat_20261231_k1615', 'scorpviagens', "aquele vendedor “google tradutor”", 'gh:videos-5000-c/7538957403979599160', '2026-12-31T13:43:00.000Z', true, true],
  ['p_cat_20261231_k1616', 'scorpmemes', "Fome resolvida casal em paz Pedimos KFC pela Brasil e che", 'gh:videos-5000-c/7599686650008014098', '2026-12-31T13:42:00.000Z', true, true],
  ['p_cat_20261231_k1617', 'scorpbrasil', "Porta especial", 'gh:videos-5000-c/7622061687943843093', '2026-12-31T13:41:00.000Z', true, true],
  ['p_cat_20261231_k1618', 'scorpmemes', "DERROTAMOS O JAPÃO SÓ FALTA OS VINKS DA NORUEGA", 'gh:videos-5000-c/7657205529642618132', '2026-12-31T13:40:00.000Z', true, true],
  ['p_cat_20261231_k1619', 'scorpculinaria', "Baseado em fatos reais", 'gh:videos-5000-c/7669777599052123413', '2026-12-31T13:39:00.000Z', true, true],
  ['p_cat_20261231_k1620', 'scorpbrasil', "DUOLINGO BRIGANDO COM O SPIKE DO BRAWL STARS? Animação: An", 'gh:videos-5000-c/7688486481459186965', '2026-12-31T13:38:00.000Z', true, true],
  ['p_cat_20261231_k1621', 'scorpmusica', "Essa música não sai da minha cabeça há dias", 'gh:videos-5000-c/7693264745071152404', '2026-12-31T13:37:00.000Z', true, true],
  ['p_cat_20261231_k1622', 'scorpmemes', "KKKKKKKKKKKKK fofo preta Caramelo", 'gh:videos-5000-c/7708483910493031688', '2026-12-31T13:36:00.000Z', true, true],
  ['p_cat_20261231_k1623', 'scorpmemes', "RESSACA DE BLACK FRIDAY", 'gh:videos-5000-c/7713314368158436628', '2026-12-31T13:35:00.000Z', true, true],
  ['p_cat_20261231_k1624', 'scorpbrasil', "não tinha gelo na geladeira e eu ainda tive que fazer", 'gh:videos-5000-c/7718516993380519186', '2026-12-31T13:34:00.000Z', true, true],
  ['p_cat_20261231_k1625', 'scorpviagens', "PRIMEIRA ESCUNA DE 2026 COM PROMOÇÃO 07 de março • Passeio de escun", 'gh:videos-5000-c/7610854685930458389', '2026-12-31T13:33:00.000Z', true, true],
  ['p_cat_20261231_k1626', 'scorpculinaria', "Tempurá de feira (super crocante) Receita de família, daquelas que aq", 'gh:videos-5000-c/7706930753841515797', '2026-12-31T13:32:00.000Z', true, true],
  ['p_cat_20261231_k1627', 'scorpesportes', "NEYMAR VAI JOGAR A COPA DE 2030?! O Craque Neto revelou que o cra", 'gh:videos-5000-c/7724847801170955527', '2026-12-31T13:31:00.000Z', true, true],
  ['p_cat_20261231_k1628', 'scorpgames', "Tá vindo", 'gh:videos-5000-c/7543362721362742584', '2026-12-31T13:30:00.000Z', true, true],
  ['p_cat_20261231_k1629', 'scorpnoticias', "Amapá - A fumaça densa provocada pelo incêndio na Lagoa dos Índios, n", 'gh:videos-5000-c/7725120778303196468', '2026-12-31T13:29:00.000Z', true, true],
  ['p_cat_20261231_k1630', 'scorpviagens', "sabia que foram os belgas que inventaram a batata frita? (e eles são", 'gh:videos-5000-c/7681073588467944725', '2026-12-31T13:28:00.000Z', true, true],
  ['p_cat_20261231_k1631', 'scorpculinaria', "Doce de leite caseiro com só 04 ingredientes, bem dourado, sem lact", 'gh:videos-5000-c/7670276851192941832', '2026-12-31T13:27:00.000Z', true, true],
  ['p_cat_20261231_k1632', 'scorpgames', "Como desbloquear o chat no roblox", 'gh:videos-5000-c/7597936283477871879', '2026-12-31T13:26:00.000Z', true, true],
  ['p_cat_20261231_k1633', 'scorpnoticias', "Passageiros da Linha 7-Rubi forçaram a abertura das portas de um trem", 'gh:videos-5000-c/7725147872206884117', '2026-12-31T13:25:00.000Z', true, true],
  ['p_cat_20261231_k1634', 'scorpviagens', "Roteiro incrível PERTO DE SÃO PAULO 2h de carro! Confira tudo aqu", 'gh:videos-5000-c/7636138606922304788', '2026-12-31T13:24:00.000Z', true, true],
  ['p_cat_20261231_k1635', 'scorpculinaria', "Bolo de cenoura com casquinha crocante *também conhecida como pega", 'gh:videos-5000-c/7718428957766487314', '2026-12-31T13:23:00.000Z', true, true],
  ['p_cat_20261231_k1636', 'scorpesportes', "Você foi gigante em vida, Diógenes. A CazéTV lamenta profundamente", 'gh:videos-5000-c/7725176329766817044', '2026-12-31T13:22:00.000Z', true, true],
  ['p_cat_20261231_k1637', 'scorpgames', "tem como desver?", 'gh:videos-5000-c/7574184116204096789', '2026-12-31T13:21:00.000Z', true, true],
  ['p_cat_20261231_k1638', 'scorpviagens', "Visto, passaporte ou RG? Já segue para planejar mel", 'gh:videos-5000-c/7710328911137115414', '2026-12-31T13:20:00.000Z', true, true],
  ['p_cat_20261231_k1639', 'scorpcinema', "I know you get déjà vu", 'gh:videos-5000-c/7101856652109942022', '2026-12-31T13:19:00.000Z', true, true],
  ['p_cat_20261231_k1640', 'scorpculinaria', "A responder a Leal curtinhas e clarinhasss", 'gh:videos-5000-c/7691714420623346965', '2026-12-31T13:18:00.000Z', true, true],
  ['p_cat_20261231_k1641', 'scorpesportes', "SOLIDARIEDADE À FAMÍLIA DE DIÓGENES É momento de lamentar a tragédia", 'gh:videos-5000-c/7725083494912642325', '2026-12-31T13:17:00.000Z', true, true],
  ['p_cat_20261231_k1642', 'scorpgames', "Set do Paulo", 'gh:videos-5000-c/7688090607989869844', '2026-12-31T13:16:00.000Z', true, true],
  ['p_cat_20261231_k1643', 'scorpnoticias', "São Paulo - Um entregador xingou a porteira de um condomínio e golpeo", 'gh:videos-5000-c/7725166228498599176', '2026-12-31T13:15:00.000Z', true, true],
  ['p_cat_20261231_k1644', 'scorpviagens', "Concorda ou discorda das nossas opiniões? Comenta aí também quais", 'gh:videos-5000-c/7672062837274971413', '2026-12-31T13:14:00.000Z', true, true],
  ['p_cat_20261231_k1645', 'scorpculinaria', "Publi | Sanduíche de filé A toalha de papel Brasil está com", 'gh:videos-5000-c/7704078214829739285', '2026-12-31T13:13:00.000Z', true, true],
  ['p_cat_20261231_k1646', 'scorpesportes', "Dr. Lauro Coelho, delegado titular da 127ª Delegacia de Polícia (127ª", 'gh:videos-5000-c/7725079304798883093', '2026-12-31T13:12:00.000Z', true, true],
  ['p_cat_20261231_k1647', 'scorpgames', "inacreditável", 'gh:videos-5000-c/7650216989830532382', '2026-12-31T13:11:00.000Z', true, true],
  ['p_cat_20261231_k1648', 'scorpnoticias', "ANÁLISE DE CAIO JUNQUEIRA A maioria dos países reagiram ao ataque de", 'gh:videos-5000-c/7724916531053776148', '2026-12-31T13:10:00.000Z', true, true],
  ['p_cat_20261231_k1649', 'scorpviagens', "Duvidaram, então eu fui mostrar que é verdade. Essa moqueca de 57.00", 'gh:videos-5000-c/7665865090570243346', '2026-12-31T13:09:00.000Z', true, true],
  ['p_cat_20261231_k1650', 'scorpcinema', "essa cena", 'gh:videos-5000-c/7118537968930934022', '2026-12-31T13:08:00.000Z', true, true],
  ['p_cat_20261231_k1651', 'scorpculinaria', "Cookies torta de limão receitas que eu faria na minha confeitaria", 'gh:videos-5000-c/7685494677906197768', '2026-12-31T13:07:00.000Z', true, true],
  ['p_cat_20261231_k1652', 'scorpesportes', "Essa é a lancha em que o goleiro Diógenes estava com familiares e ami", 'gh:videos-5000-c/7725069916499365141', '2026-12-31T13:06:00.000Z', true, true],
  ['p_cat_20261231_k1653', 'scorpgames', "Cês tavam cobrando o sumiço, né? Era isso aqui, família. Gangstar Mir", 'gh:videos-5000-c/7676246925338758418', '2026-12-31T13:05:00.000Z', true, true],
  ['p_cat_20261231_k1654', 'scorpnoticias', "CALORÃO - A onda de calor que atinge Minas Gerais levou a Polícia Mil", 'gh:videos-5000-c/7724839549754510593', '2026-12-31T13:04:00.000Z', true, true],
  ['p_cat_20261231_k1655', 'scorpviagens', "Às vezes o que falta não é organização é iluminação Segue pra m", 'gh:videos-5000-c/7658179266579926279', '2026-12-31T13:03:00.000Z', true, true],
  ['p_cat_20261231_k1656', 'scorpcinema', "she assembled the perfect group", 'gh:videos-5000-c/7099919536438168838', '2026-12-31T13:02:00.000Z', true, true],
  ['p_cat_20261231_k1657', 'scorpculinaria', "2026 e suas surpresas", 'gh:videos-5000-c/7722192675352382726', '2026-12-31T13:01:00.000Z', true, true],
  ['p_cat_20261231_k1658', 'scorpesportes', "O mais resenha, o mais cheiroso, o mais feio Davizinho respondeu s", 'gh:videos-5000-c/7724772023863545109', '2026-12-31T13:00:00.000Z', true, true],
  ['p_cat_20261231_k1659', 'scorpgames', "sabiam dessa?", 'gh:videos-5000-c/7724775117523340550', '2026-12-31T12:59:00.000Z', true, true],
  ['p_cat_20261231_k1660', 'scorpnoticias', "TEMPO FECHOU A estrutura do que estava sendo montada para a", 'gh:videos-5000-c/7725262977095503124', '2026-12-31T12:58:00.000Z', true, true],
  ['p_cat_20261231_k1661', 'scorpviagens', "Bonitos, né? Já segue pra ver tudo dessa minha viagem pra China", 'gh:videos-5000-c/7705183019212049685', '2026-12-31T12:57:00.000Z', true, true],
  ['p_cat_20261231_k1662', 'scorpculinaria', "Eu amo esse drink", 'gh:videos-5000-c/7724744797713370388', '2026-12-31T12:56:00.000Z', true, true],
  ['p_cat_20261231_k1663', 'scorpesportes', "DEITOU E ROLOU! No Brasileirão 2014, Walter marcou dois gols na gol", 'gh:videos-5000-c/7724352728830397748', '2026-12-31T12:55:00.000Z', true, true],
  ['p_cat_20261231_k1664', 'scorpgames', "DESAFIO DO MARTELO COM Japa", 'gh:videos-5000-c/7583453592124738836', '2026-12-31T12:54:00.000Z', true, true],
  ['p_cat_20261231_k1665', 'scorpnoticias', "Parece história de filme Dois detentos fugiram de uma prisão na", 'gh:videos-5000-c/7721794858083437827', '2026-12-31T12:53:00.000Z', true, true],
  ['p_cat_20261231_k1666', 'scorpviagens', "CACONDE é mais um destino surpreendente para conhecer no interior d", 'gh:videos-5000-c/7699517455202389268', '2026-12-31T12:52:00.000Z', true, true],
  ['p_cat_20261231_k1667', 'scorpculinaria', "Último vídeo de obraaa!! Eu estava esperando esse momento chegar Me", 'gh:videos-5000-c/7693569310068837652', '2026-12-31T12:51:00.000Z', true, true],
  ['p_cat_20261231_k1668', 'scorpesportes', "Quando fez sua estreia com a camisa do Santos, Diógenes fez questão d", 'gh:videos-5000-c/7725111672515448065', '2026-12-31T12:50:00.000Z', true, true],
  ['p_cat_20261231_k1669', 'scorpgames', "kkkkkkkkkk sobra nada", 'gh:videos-5000-c/7652836004960800031', '2026-12-31T12:49:00.000Z', true, true],
  ['p_cat_20261231_k1670', 'scorpnoticias', "The VEJA V-90", 'gh:videos-5000-c/7694361429251493153', '2026-12-31T12:48:00.000Z', true, true],
  ['p_cat_20261231_k1671', 'scorpviagens', "Esse lugar é perfeito para você reunir seus amigos/familiares para cu", 'gh:videos-5000-c/7680380601441979655', '2026-12-31T12:47:00.000Z', true, true],
  ['p_cat_20261231_k1672', 'scorpculinaria', "Cornbread com pêssegos do haymitch uma receita do “jogos vorazes: a", 'gh:videos-5000-c/7710355614492298514', '2026-12-31T12:46:00.000Z', true, true],
  ['p_cat_20261231_k1673', 'scorpesportes', "O CARA ENTROU NA MENTE DO BANDEIRINHA! KKKKKKKKKKKK Esse vídeo é f", 'gh:videos-5000-c/7724749004583537938', '2026-12-31T12:45:00.000Z', true, true],
  ['p_cat_20261231_k1674', 'scorpgames', "Edit de ioiô?", 'gh:videos-5000-c/7682546906953764117', '2026-12-31T12:44:00.000Z', true, true],
  ['p_cat_20261231_k1675', 'scorpnoticias', "VAQUINHA DE RÉVEILLON - O ex-BBB Davi Brito divertiu os seguidores ao", 'gh:videos-5000-c/7724793096235535623', '2026-12-31T12:43:00.000Z', true, true],
  ['p_cat_20261231_k1676', 'scorpviagens', "o medo que os EUA têm da China fez essa fruta se chamar kiwi", 'gh:videos-5000-c/7718810572552178965', '2026-12-31T12:42:00.000Z', true, true],
  ['p_cat_20261231_k1677', 'scorpculinaria', "BOLO GELADO DE COCO SEM LEITE, SEM LACTOSE E SEM OVO! feito com uma", 'gh:videos-5000-c/7709533262833700104', '2026-12-31T12:41:00.000Z', true, true],
  ['p_cat_20261231_k1678', 'scorpesportes', "Foram três anos de espera até que Diógenes tivesse a oportunidade de", 'gh:videos-5000-c/7725142082507033862', '2026-12-31T12:40:00.000Z', true, true],
  ['p_cat_20261231_k1679', 'scorpgames', "Desafio do sino", 'gh:videos-5000-c/7589403376102771988', '2026-12-31T12:39:00.000Z', true, true],
  ['p_cat_20261231_k1680', 'scorpnoticias', "Passeio cãotalino - Cães acompanhados dos tutores participaram de", 'gh:videos-5000-c/7725206138941148417', '2026-12-31T12:38:00.000Z', true, true],
  ['p_cat_20261231_k1681', 'scorpviagens', "cumprimentar encostando o seu nariz no de outra pessoa. o que acha de", 'gh:videos-5000-c/7709998569402551572', '2026-12-31T12:37:00.000Z', true, true],
  ['p_cat_20261231_k1682', 'scorpcinema', "LIAM NEESON x MERYL STREEP! Por três filmes, a voz do Aslan foi de", 'gh:videos-5000-c/7721123561481587989', '2026-12-31T12:36:00.000Z', true, true],
  ['p_cat_20261231_k1683', 'scorpculinaria', "Ganhei esse potão de 10kg de Hellmann’s e o resultado foi uma", 'gh:videos-5000-c/7720400571928235285', '2026-12-31T12:35:00.000Z', true, true],
  ['p_cat_20261231_k1684', 'scorpgames', "Hahauahauahauaua", 'gh:videos-5000-c/7601637897308998932', '2026-12-31T12:34:00.000Z', true, true],
  ['p_cat_20261231_k1685', 'scorpviagens', "Depois de viajar mais de 80x esse ano, esse é o veredito Parece ca", 'gh:videos-5000-c/7719309305199086849', '2026-12-31T12:33:00.000Z', true, true],
  ['p_cat_20261231_k1686', 'scorpcinema', "o meu Jiara", 'gh:videos-5000-c/7104343369429617926', '2026-12-31T12:32:00.000Z', true, true],
  ['p_cat_20261231_k1687', 'scorpculinaria', "橙花雞 TOFU COM LARANJA uma receita de tofu fácil e que todo mundo va", 'gh:videos-5000-c/7666108246045904136', '2026-12-31T12:31:00.000Z', true, true],
  ['p_cat_20261231_k1688', 'scorpesportes', "A TORCIDA DO GRÊMIO DESCOBRIU A CASA DE FÉRIAS DO WEVERTON!! Sim", 'gh:videos-5000-c/7724500946935352577', '2026-12-31T12:30:00.000Z', true, true],
  ['p_cat_20261231_k1689', 'scorpviagens', "'um país perfeito? muita gente diz que é! a Nova Zelândia entrou pras", 'gh:videos-5000-c/7718164507826179348', '2026-12-31T12:29:00.000Z', true, true],
  ['p_cat_20261231_k1690', 'scorpculinaria', "Montando uma cesta linda de Natal", 'gh:videos-5000-c/7720796576884509972', '2026-12-31T12:28:00.000Z', true, true],
  ['p_cat_20261231_k1691', 'scorpesportes', "MAIS UM MOMENTO DE LUTO NA HISTÓRIA DO SANTOS Quatro anos após a desp", 'gh:videos-5000-c/7725122774078967060', '2026-12-31T12:27:00.000Z', true, true],
  ['p_cat_20261231_k1692', 'scorpgames', "não acredito nisso", 'gh:videos-5000-c/7712999715255700757', '2026-12-31T12:26:00.000Z', true, true],
  ['p_cat_20261231_k1693', 'scorpnoticias', "O governo dos Estados Unidos divulgou um alerta de segurança para", 'gh:videos-5000-c/7725256784067284245', '2026-12-31T12:25:00.000Z', true, true],
  ['p_cat_20261231_k1694', 'scorpviagens', "porque não cobrir remédios com chocolate? e depois porque não tirar o", 'gh:videos-5000-c/7685036010085862677', '2026-12-31T12:24:00.000Z', true, true],
  ['p_cat_20261231_k1695', 'scorpculinaria', "Receitas que eu faria na minha confeitaria, se eu tivesse uma ep. 1", 'gh:videos-5000-c/7666486350551502087', '2026-12-31T12:23:00.000Z', true, true],
  ['p_cat_20261231_k1696', 'scorpgames', "Desafio do martelo com", 'gh:videos-5000-c/7583868216670227733', '2026-12-31T12:22:00.000Z', true, true],
  ['p_cat_20261231_k1697', 'scorpnoticias', "Sneakers are always a good choice ↕", 'gh:videos-5000-c/7711378302186818849', '2026-12-31T12:21:00.000Z', true, true],
  ['p_cat_20261231_k1698', 'scorpviagens', "1h da manhã no Cruzeiro da MSC e olha onde eu fui parar", 'gh:videos-5000-c/7721597089188269313', '2026-12-31T12:20:00.000Z', true, true],
  ['p_cat_20261231_k1699', 'scorpculinaria', "Gostaram do look?", 'gh:videos-5000-c/7720455297524845844', '2026-12-31T12:19:00.000Z', true, true],
  ['p_cat_20261231_k1700', 'scorpesportes', "Com esse time, o São Paulo briga contra o rebaixamento em 2027 no Bra", 'gh:videos-5000-c/7724817444749102354', '2026-12-31T12:18:00.000Z', true, true],
  ['p_cat_20261231_k1701', 'scorpgames', "Aqui a gente não é só pro de Free Fire", 'gh:videos-5000-c/7586425551146028308', '2026-12-31T12:17:00.000Z', true, true],
  ['p_cat_20261231_k1702', 'scorpnoticias', "Pavinatto: 'O split payment está escrito na norma, mas ela não conseg", 'gh:videos-5000-c/7725267702020885812', '2026-12-31T12:16:00.000Z', true, true],
  ['p_cat_20261231_k1703', 'scorpviagens', "A huawei lançou um notebook com sistema próprio na china! e olha", 'gh:videos-5000-c/7704130960345910549', '2026-12-31T12:15:00.000Z', true, true],
  ['p_cat_20261231_k1704', 'scorpcinema', "i know you get déjà-vu", 'gh:videos-5000-c/7108877074567367941', '2026-12-31T12:14:00.000Z', true, true],
  ['p_cat_20261231_k1705', 'scorpculinaria', "IDEIA DE ROLÊ GRATUITO: encontrar os amigos e visitar sua UBS pra se", 'gh:videos-5000-c/7672815671960554760', '2026-12-31T12:13:00.000Z', true, true],
  ['p_cat_20261231_k1706', 'scorpesportes', "Se voltasse, neymar seria titular da seleção brasileira?! o adm", 'gh:videos-5000-c/7724853380966812946', '2026-12-31T12:12:00.000Z', true, true],
  ['p_cat_20261231_k1707', 'scorpgames', "HAHAHAHAHAHA acontece", 'gh:videos-5000-c/7571979961821564181', '2026-12-31T12:11:00.000Z', true, true],
  ['p_cat_20261231_k1708', 'scorpnoticias', "Veja os destaques do desta quarta-feira, 30 de dezembro", 'gh:videos-5000-c/7725180796709047560', '2026-12-31T12:10:00.000Z', true, true],
  ['p_cat_20261231_k1709', 'scorpviagens', "JAPARATINGA fica ao lado de Maragogi, mas é uma cidade mais barata, m", 'gh:videos-5000-c/7613366723332279573', '2026-12-31T12:09:00.000Z', true, true],
  ['p_cat_20261231_k1710', 'scorpcinema', "Quando eu não queria sair, pedia pra minha mãe fazer isso kkkkk Th", 'gh:videos-5000-c/7626549871419428112', '2026-12-31T12:08:00.000Z', true, true],
  ['p_cat_20261231_k1711', 'scorpculinaria', "Tão saudável, tão magrinha", 'gh:videos-5000-c/7681377075009441045', '2026-12-31T12:07:00.000Z', true, true],
  ['p_cat_20261231_k1712', 'scorpesportes', "O GABIGOL RECEBEU UMA LIGAÇÃO A página oficial do craque publicou u", 'gh:videos-5000-c/7724837665719192833', '2026-12-31T12:06:00.000Z', true, true],
  ['p_cat_20261231_k1713', 'scorpgames', "trava ela vem kikanu", 'gh:videos-5000-c/7579990907022511381', '2026-12-31T12:05:00.000Z', true, true],
  ['p_cat_20261231_k1714', 'scorpnoticias', "Uma lancha com cinco pessoas a bordo pegou fogo na tarde desta quarta", 'gh:videos-5000-c/7725214413212486932', '2026-12-31T12:04:00.000Z', true, true],
  ['p_cat_20261231_k1715', 'scorpbrasil', "Luan Santana deixa internautas sedentos com nova performance", 'gh:videos-5000-c/7385049479415729414', '2026-12-31T12:03:00.000Z', true, true],
  ['p_cat_20261231_k1716', 'scorpgames', "Aqui o pai entende", 'gh:videos-5000-c/7572317285428317461', '2026-12-31T12:02:00.000Z', true, true],
  ['p_cat_20261231_k1717', 'scorpgames', "Quem precisa de inimigos com um amigo desses kkkkkkkkkk", 'gh:videos-5000-c/7702609658598509832', '2026-12-31T12:01:00.000Z', true, true],
  ['p_cat_20261231_k1718', 'scorpmemes', "Gatitoshakeito‍", 'gh:videos-5000-c/7706433139551538450', '2026-12-31T12:00:00.000Z', true, true],
  ['p_cat_20261231_k1719', 'scorppodcasts', "hoje, às 16h, o Poderosíssimo Ninja vai revelar os segredos que só el", 'gh:videos-5000-c/7719161619506367764', '2026-12-31T11:59:00.000Z', true, true],
  ['p_cat_20261231_k1720', 'scorpgames', "POV: VOCÊ É UM VILÃO MAS É O BAD FALLEN", 'gh:videos-5000-c/7721813839892745493', '2026-12-31T11:58:00.000Z', true, true],
  ['p_cat_20261231_k1721', 'scorpesportes', "Pedro no clima da NBA! O jogador do Flamengo marcou presença na parti", 'gh:videos-5000-c/7724137552206204178', '2026-12-31T11:57:00.000Z', true, true],
  ['p_cat_20261231_k1722', 'scorpesportes', "UMA PINTURA! Em sua primeira temporada no Rubro-Negro, o meia uru", 'gh:videos-5000-c/7724378962499063047', '2026-12-31T11:56:00.000Z', true, true],
  ['p_cat_20261231_k1723', 'scorpbrasil', "Qual é o SEGREDO das CORES dos FOGOS? Vermelho, verde, azul, estrelas", 'gh:videos-5000-c/7724421705610923282', '2026-12-31T11:55:00.000Z', true, true],
  ['p_cat_20261231_k1724', 'scorpgames', "Isso é Sampa city", 'gh:videos-5000-c/7724461733665852680', '2026-12-31T11:54:00.000Z', true, true],
  ['p_cat_20261231_k1725', 'scorppodcasts', "Imagina conhecer a sogra pela primeira vez assim", 'gh:videos-5000-c/7480249950303997239', '2026-12-31T11:53:00.000Z', true, true],
  ['p_cat_20261231_k1726', 'scorppodcasts', "O amor de mãe", 'gh:videos-5000-c/7709977061259070727', '2026-12-31T11:52:00.000Z', true, true],
  ['p_cat_20261231_k1727', 'scorppodcasts', "I’m excited to share some big news. I've been working on a book for", 'gh:videos-5000-c/7398138906660654378', '2026-12-31T11:51:00.000Z', true, true],
  ['p_cat_20261231_k1728', 'scorppodcasts', "Feliz Natal da equipe Ciência Sem Fim!", 'gh:videos-5000-c/7452373782573976837', '2026-12-31T11:50:00.000Z', true, true],
  ['p_cat_20261231_k1729', 'scorppodcasts', "Mas afinal, qual pergunta faltou na seleção?", 'gh:videos-5000-c/7561534333715107084', '2026-12-31T11:49:00.000Z', true, true],
  ['p_cat_20261231_k1730', 'scorppodcasts', "Eu ouço os podcasts dos meus amigos! É Nóia Minha da Camila Fremder", 'gh:videos-5000-c/7657643712943590677', '2026-12-31T11:48:00.000Z', true, true],
  ['p_cat_20261231_k1731', 'scorppodcasts', "Antes mesmo de conquistar a maioria no Senado, a direita já mandava", 'gh:videos-5000-c/7701540652915510580', '2026-12-31T11:47:00.000Z', true, true],
  ['p_cat_20261231_k1732', 'scorppodcasts', "Antidepressivo mal prescrito pode piorar. Dr. Leandro Trovão explica", 'gh:videos-5000-c/7686275087502298375', '2026-12-31T11:46:00.000Z', true, true],
  ['p_cat_20261231_k1733', 'scorppodcasts', "O Vilela só pensava em uma coisa: Tomara que eles não fiquem pro jant", 'gh:videos-5000-c/7606499950997933333', '2026-12-31T11:45:00.000Z', true, true],
  ['p_cat_20261231_k1734', 'scorppodcasts', "Um date com o felca?", 'gh:videos-5000-c/7522927510057766150', '2026-12-31T11:44:00.000Z', true, true],
  ['p_cat_20261231_k1735', 'scorppodcasts', "Parece até coisa de filme", 'gh:videos-5000-c/7712100618910960914', '2026-12-31T11:43:00.000Z', true, true],
  ['p_cat_20261231_k1736', 'scorppodcasts', "The Cure for Addiction My guest on the Huberman Lab podcast out now", 'gh:videos-5000-c/7589758253786025247', '2026-12-31T11:42:00.000Z', true, true],
  ['p_cat_20261231_k1737', 'scorppodcasts', "De Newton a Einstein, entender a gravidade transformou nossa visão", 'gh:videos-5000-c/7478875589424811270', '2026-12-31T11:41:00.000Z', true, true],
  ['p_cat_20261231_k1738', 'scorppodcasts', "Faltam 6 dias para a NERDCON! Estamos contando os dias para passar", 'gh:videos-5000-c/7685383812896869639', '2026-12-31T11:40:00.000Z', true, true],
  ['p_cat_20261231_k1739', 'scorppodcasts', "Bruno Porto e Cami Rocha me obrigam fazer lives e ir aos eventos", 'gh:videos-5000-c/7639804404568280340', '2026-12-31T11:39:00.000Z', true, true],
  ['p_cat_20261231_k1740', 'scorppodcasts', "O debate de 2025 nem tinha começado e o Jones Manoel já não quis aper", 'gh:videos-5000-c/7723627684881763604', '2026-12-31T11:38:00.000Z', true, true],
  ['p_cat_20261231_k1741', 'scorppodcasts', "Sem emoção não tem memória", 'gh:videos-5000-c/7699255830977318162', '2026-12-31T11:37:00.000Z', true, true],
  ['p_cat_20261231_k1742', 'scorppodcasts', "Do inglês ao árabe passando pelo jeitinho brasileiro de falar…", 'gh:videos-5000-c/7499621741275335942', '2026-12-31T11:36:00.000Z', true, true],
  ['p_cat_20261231_k1743', 'scorppodcasts', "CALMA AÍ!", 'gh:videos-5000-c/7708816683313581320', '2026-12-31T11:35:00.000Z', true, true],
  ['p_cat_20261231_k1744', 'scorppodcasts', "Track & sprinting warm-up with Stuart McMillan", 'gh:videos-5000-c/7482879534187007263', '2026-12-31T11:34:00.000Z', true, true],
  ['p_cat_20261231_k1745', 'scorppodcasts', "A verdade sobre Ônibus Espacial", 'gh:videos-5000-c/7486300951972826374', '2026-12-31T11:33:00.000Z', true, true],
  ['p_cat_20261231_k1746', 'scorppodcasts', "Nessa live da NERDCON, rolou a leitura de uma pergunta envolvendo dra", 'gh:videos-5000-c/7681390133609876754', '2026-12-31T11:32:00.000Z', true, true],
  ['p_cat_20261231_k1747', 'scorppodcasts', "Vamos bater essa meta do YouTube? Primeiro, 200 mil inscritos. Depo", 'gh:videos-5000-c/7712500493263572232', '2026-12-31T11:31:00.000Z', true, true],
  ['p_cat_20261231_k1748', 'scorppodcasts', "No Brasil, um professor com R$ 120 mil na poupança é 'rentista'", 'gh:videos-5000-c/7719604755005230356', '2026-12-31T11:30:00.000Z', true, true],
  ['p_cat_20261231_k1749', 'scorppodcasts', "A ciência virou instrumento político. Daniel Dahis", 'gh:videos-5000-c/7686642714326174984', '2026-12-31T11:29:00.000Z', true, true],
  ['p_cat_20261231_k1750', 'scorppodcasts', "O sex appeal árabe", 'gh:videos-5000-c/7533062075841580293', '2026-12-31T11:28:00.000Z', true, true],
  ['p_cat_20261231_k1751', 'scorppodcasts', "Ele não tem limites!", 'gh:videos-5000-c/7708136172169530642', '2026-12-31T11:27:00.000Z', true, true],
  ['p_cat_20261231_k1752', 'scorppodcasts', "Why Women Over 30 Should Consider Freezing Their Eggs Dr. Thaïs Aliab", 'gh:videos-5000-c/7577217577626160415', '2026-12-31T11:26:00.000Z', true, true],
  ['p_cat_20261231_k1753', 'scorppodcasts', "Esse homem comprova a veracidade da fita de Varginha?", 'gh:videos-5000-c/7449225726915513606', '2026-12-31T11:25:00.000Z', true, true],
  ['p_cat_20261231_k1754', 'scorppodcasts', "O trauma de uma geração toda", 'gh:videos-5000-c/7541524423673695494', '2026-12-31T11:24:00.000Z', true, true],
  ['p_cat_20261231_k1755', 'scorppodcasts', "O coração batendo forte na expectativa do famoso: “OI, GENTE, CHEGUEE", 'gh:videos-5000-c/7680969421179112711', '2026-12-31T11:23:00.000Z', true, true],
  ['p_cat_20261231_k1756', 'scorppodcasts', "O Rodrigo falou na mesa que não gosta mais do Natal. O Robertinho não", 'gh:videos-5000-c/7722955103510416660', '2026-12-31T11:22:00.000Z', true, true],
  ['p_cat_20261231_k1757', 'scorppodcasts', "O que está por trás do seu vazio emocional? O psicólogo Heráclito Ara", 'gh:videos-5000-c/7689496338081254674', '2026-12-31T11:21:00.000Z', true, true],
  ['p_cat_20261231_k1758', 'scorppodcasts', "GTA live action", 'gh:videos-5000-c/7512209434962038022', '2026-12-31T11:20:00.000Z', true, true],
  ['p_cat_20261231_k1759', 'scorppodcasts', "O último romântico", 'gh:videos-5000-c/7692072453044014343', '2026-12-31T11:19:00.000Z', true, true],
  ['p_cat_20261231_k1760', 'scorppodcasts', "The Power of Non-Judgmental Listening Dr. Marc Brackett, a professor", 'gh:videos-5000-c/7413839933351251230', '2026-12-31T11:18:00.000Z', true, true],
  ['p_cat_20261231_k1761', 'scorppodcasts', "Você já jogou Plague Inc?", 'gh:videos-5000-c/7510064635475692856', '2026-12-31T11:17:00.000Z', true, true],
  ['p_cat_20261231_k1762', 'scorppodcasts', "Vai ter que respeitar a lore de Mortal Kombat 2", 'gh:videos-5000-c/7533317638051695877', '2026-12-31T11:16:00.000Z', true, true],
  ['p_cat_20261231_k1763', 'scorppodcasts', "Já baixou a voz da Déia no seu Waze? Comenta aqui qual frase vocês", 'gh:videos-5000-c/7706561694234971393', '2026-12-31T11:15:00.000Z', true, true],
  ['p_cat_20261231_k1764', 'scorppodcasts', "Eu sinto falta dos meus primos não bolsonaristas.' O Cauê Moura romp", 'gh:videos-5000-c/7723349358703349012', '2026-12-31T11:14:00.000Z', true, true],
  ['p_cat_20261231_k1765', 'scorppodcasts', "Como um psicologo deve basear sua prática? explica n", 'gh:videos-5000-c/7707405239489465608', '2026-12-31T11:13:00.000Z', true, true],
  ['p_cat_20261231_k1766', 'scorppodcasts', "Dentro do trem, tudo parece parado. Mas basta olhar de fora para", 'gh:videos-5000-c/7720373283266317588', '2026-12-31T11:12:00.000Z', true, true],
  ['p_cat_20261231_k1767', 'scorppodcasts', "Pov: vc tá num date e o garçom ouvindo esses flertes", 'gh:videos-5000-c/7533061995629743365', '2026-12-31T11:11:00.000Z', true, true],
  ['p_cat_20261231_k1768', 'scorppodcasts', "Ela sabe dar uma festa como ngm!!!!", 'gh:videos-5000-c/7709151230999792914', '2026-12-31T11:10:00.000Z', true, true],
  ['p_cat_20261231_k1769', 'scorppodcasts', "How to Overcome Inner Resistance & Fear of Failure The first step", 'gh:videos-5000-c/7564548431532903711', '2026-12-31T11:09:00.000Z', true, true],
  ['p_cat_20261231_k1770', 'scorppodcasts', "Quanto custou a APOLLO 11? ‍", 'gh:videos-5000-c/7484449719159180549', '2026-12-31T11:08:00.000Z', true, true],
  ['p_cat_20261231_k1771', 'scorppodcasts', "Marque aquele amigo meio Tucano da galera", 'gh:videos-5000-c/7502526693622516997', '2026-12-31T11:07:00.000Z', true, true],
  ['p_cat_20261231_k1772', 'scorppodcasts', "Algum ouvinte da Estônia?", 'gh:videos-5000-c/7688734285527846164', '2026-12-31T11:06:00.000Z', true, true],
  ['p_cat_20261231_k1773', 'scorppodcasts', "De sem dinheiro a deputado em 4 anos? Sete anos atrás o Ninja não", 'gh:videos-5000-c/7720767814503501076', '2026-12-31T11:05:00.000Z', true, true],
  ['p_cat_20261231_k1774', 'scorppodcasts', "Rock that body VENENO Yassine", 'gh:videos-5000-c/7511810831059799352', '2026-12-31T11:04:00.000Z', true, true],
  ['p_cat_20261231_k1775', 'scorppodcasts', "Somos todos fãs do Felipe", 'gh:videos-5000-c/7711397415462472978', '2026-12-31T11:03:00.000Z', true, true],
  ['p_cat_20261231_k1776', 'scorppodcasts', "The most important thing is doing the thing.' —Alex Honnold", 'gh:videos-5000-c/7546431745852198158', '2026-12-31T11:02:00.000Z', true, true],
  ['p_cat_20261231_k1777', 'scorppodcasts', "A distância entre Júpiter e a Terra varia constantemente devido", 'gh:videos-5000-c/7465367828745555206', '2026-12-31T11:01:00.000Z', true, true],
  ['p_cat_20261231_k1778', 'scorppodcasts', "O Sr. K tem um recado para vocês! Durante a NERDCON, 20 sortudos vão", 'gh:videos-5000-c/7673933771724344596', '2026-12-31T11:00:00.000Z', true, true],
  ['p_cat_20261231_k1779', 'scorppodcasts', "FALTAM CINCO DIAS PRO NOSSO ENCONTRO NO TEATRO BRADESCO! Quem aqui", 'gh:videos-5000-c/7701752668049427733', '2026-12-31T10:59:00.000Z', true, true],
  ['p_cat_20261231_k1780', 'scorppodcasts', "Avisaram o Levy uma hora antes que ele ia pra uma missão de combate", 'gh:videos-5000-c/7725135218767711508', '2026-12-31T10:58:00.000Z', true, true],
  ['p_cat_20261231_k1781', 'scorppodcasts', "Quem toca a música do piano é você. Dr. Paulo Porto", 'gh:videos-5000-c/7692071359865801992', '2026-12-31T10:57:00.000Z', true, true],
  ['p_cat_20261231_k1782', 'scorppodcasts', "Já deu esse meme, né gente?", 'gh:videos-5000-c/7535983531986799877', '2026-12-31T10:56:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 71 shortsOnly.
const CATEGORY_SEED_POSTS_33 = [
  ['p_cat_20261231_k1783', 'scorpculinaria', "A energia: As vezes YES, as vezes NO", 'gh:videos-5000-c/7433216437679869189', '2026-12-31T13:57:00.000Z', true, true],
  ['p_cat_20261231_k1784', 'scorpmemes', "Metade do preço dobro de vontade de comprar Corre pro app ou pras", 'gh:videos-5000-c/7521384450731625734', '2026-12-31T13:56:00.000Z', true, true],
  ['p_cat_20261231_k1785', 'scorpbrasil', "Tô de olho nos comentários", 'gh:videos-5000-c/7538570237969435910', '2026-12-31T13:55:00.000Z', true, true],
  ['p_cat_20261231_k1786', 'scorpmemes', "Ô saudades da mamãe Marque os zamigos que moram sozinhos", 'gh:videos-5000-c/7580766925597216018', '2026-12-31T13:54:00.000Z', true, true],
  ['p_cat_20261231_k1787', 'scorpmemes', "Por aí foi assim?", 'gh:videos-5000-c/7588165560567926024', '2026-12-31T13:53:00.000Z', true, true],
  ['p_cat_20261231_k1788', 'scorpmemes', "Esse gingado você tem?", 'gh:videos-5000-c/7616111558581554452', '2026-12-31T13:52:00.000Z', true, true],
  ['p_cat_20261231_k1789', 'scorpmemes', "tem coisa que simplesmente não combina", 'gh:videos-5000-c/7633178619287735572', '2026-12-31T13:51:00.000Z', true, true],
  ['p_cat_20261231_k1790', 'scorpviagens', "quando a pessoa é confiável", 'gh:videos-5000-c/7636168387386690833', '2026-12-31T13:50:00.000Z', true, true],
  ['p_cat_20261231_k1791', 'scorpmemes', "é daí pra pior... conhece algm assim?", 'gh:videos-5000-c/7638387710159539474', '2026-12-31T13:49:00.000Z', true, true],
  ['p_cat_20261231_k1792', 'scorpmemes', "daqui a pouco eu apago kk", 'gh:videos-5000-c/7655704405282475284', '2026-12-31T13:48:00.000Z', true, true],
  ['p_cat_20261231_k1793', 'scorpculinaria', "Olha o que eu fiz!", 'gh:videos-5000-c/7676603581247606037', '2026-12-31T13:47:00.000Z', true, true],
  ['p_cat_20261231_k1794', 'scorpmemes', "essas são as melhores", 'gh:videos-5000-c/7713013631323065607', '2026-12-31T13:46:00.000Z', true, true],
  ['p_cat_20261231_k1795', 'scorpesportes', "50 dias sem açúcar", 'gh:videos-5000-c/7719979520308038919', '2026-12-31T13:45:00.000Z', true, true],
  ['p_cat_20261231_k1796', 'scorpmusica', "O calor tá de matar!", 'gh:videos-5000-c/7724048132945775879', '2026-12-31T13:44:00.000Z', true, true],
  ['p_cat_20261231_k1797', 'scorpmusica', "Cannavan o melhor", 'gh:videos-5000-c/7719690438025858305', '2026-12-31T13:43:00.000Z', true, true],
  ['p_cat_20261231_k1798', 'scorpmusica', "Lançooooooo super fase ️", 'gh:videos-5000-c/7707391836268088596', '2026-12-31T13:42:00.000Z', true, true],
  ['p_cat_20261231_k1799', 'scorppodcasts', "Pronunciamento oficial! O rompimento que realmente parou o Brasil", 'gh:videos-5000-c/7517469504239127813', '2026-12-31T13:41:00.000Z', true, true],
  ['p_cat_20261231_k1800', 'scorppodcasts', "Do caos ao ouro! mais um episódio de Originais disponível no YouTube,", 'gh:videos-5000-c/7721046422811888916', '2026-12-31T13:40:00.000Z', true, true],
  ['p_cat_20261231_k1801', 'scorpmusica', "Não dá pra saber qual parte vicia mais ‍", 'gh:videos-5000-c/7724462025677507861', '2026-12-31T13:39:00.000Z', true, true],
  ['p_cat_20261231_k1802', 'scorpbrasil', "Movimento solar, edição trancoso ️", 'gh:videos-5000-c/7708538889870298420', '2026-12-31T13:38:00.000Z', true],
  ['p_cat_20261231_k1803', 'scorpbrasil', "Os fãs gritando 'Giovanna gostosa' E o Pizane, affair da ex-sister", 'gh:videos-5000-c/7385049342018620677', '2026-12-31T13:37:00.000Z', true, true],
  ['p_cat_20261231_k1804', 'scorpmemes', "Vem pra cá", 'gh:videos-5000-c/7533011812518858040', '2026-12-31T13:36:00.000Z', true, true],
  ['p_cat_20261231_k1805', 'scorpmemes', "Gente meu vizinho é louco ele tava conversando com o carro dele, eu p", 'gh:videos-5000-c/7613849830837734677', '2026-12-31T13:35:00.000Z', true, true],
  ['p_cat_20261231_k1806', 'scorpbrasil', "Amazônia Selvagem em Imagens Reais — Mata Amazônica Por Dentro em Câm", 'gh:videos-5000-c/7644206274770423060', '2026-12-31T13:34:00.000Z', true, true],
  ['p_cat_20261231_k1807', 'scorpgames', "A FURIA ESTÁ NAS SEMIS DO MAJOR", 'gh:videos-5000-c/7652836476069235986', '2026-12-31T13:33:00.000Z', true, true],
  ['p_cat_20261231_k1808', 'scorpgames', "CLUTCH SALVADOR DO TESES", 'gh:videos-5000-c/7653606391600499986', '2026-12-31T13:32:00.000Z', true, true],
  ['p_cat_20261231_k1809', 'scorpgames', "Alguém foi pelo cano hj, e não foi a gente", 'gh:videos-5000-c/7674405501488123150', '2026-12-31T13:31:00.000Z', true, true],
  ['p_cat_20261231_k1810', 'scorpgames', "O NOME MADE IN BRAZIL É POR UM MOTIVO", 'gh:videos-5000-c/7697078927977647373', '2026-12-31T13:30:00.000Z', true, true],
  ['p_cat_20261231_k1811', 'scorpgames', "me deixa na mão não, parça", 'gh:videos-5000-c/7705321952021417237', '2026-12-31T13:29:00.000Z', true, true],
  ['p_cat_20261231_k1812', 'scorpmemes', "Gatitoflyitos", 'gh:videos-5000-c/7707011186960649490', '2026-12-31T13:28:00.000Z', true, true],
  ['p_cat_20261231_k1813', 'scorpesportes', "O QUÃO DIFÍCIL É SE TORNAR UM BOM PILOTO? Além de todas as difi", 'gh:videos-5000-c/7712906639862549761', '2026-12-31T13:27:00.000Z', true, true],
  ['p_cat_20261231_k1814', 'scorpbrasil', "Confira tudo sobre as cartas colecionáveis da Panini e a expectativa", 'gh:videos-5000-c/7716700980968049928', '2026-12-31T13:26:00.000Z', true, true],
  ['p_cat_20261231_k1815', 'scorpbrasil', "Ela tremeu tudo mesmo! Em papo com o portal Hugo Gloss, Gaby Amaranto", 'gh:videos-5000-c/7717667478683290888', '2026-12-31T13:25:00.000Z', true, true],
  ['p_cat_20261231_k1816', 'scorpbrasil', "Lynk & Co 08 está confirmado no Brasil! Se você acompanha Autoespo", 'gh:videos-5000-c/7718198791177882888', '2026-12-31T13:24:00.000Z', true, true],
  ['p_cat_20261231_k1817', 'scorppodcasts', "eu também já vi então", 'gh:videos-5000-c/7719568664344677653', '2026-12-31T13:23:00.000Z', true, true],
  ['p_cat_20261231_k1818', 'scorpesportes', "O PRESENTE DE NATAL DE EURICO MIRANDA! Essa história é inesquecíve", 'gh:videos-5000-c/7723222276551789845', '2026-12-31T13:22:00.000Z', true, true],
  ['p_cat_20261231_k1819', 'scorpesportes', "O NEILTON PUXOU A CAMPANHA! SERÁ QUE TEM VAGA PRO GUERRERO NO TIMÃO", 'gh:videos-5000-c/7724084237229673729', '2026-12-31T13:21:00.000Z', true, true],
  ['p_cat_20261231_k1820', 'scorpesportes', "E esse encontro entre Neilton, Guerrero e José Aldo? A lenda brasilei", 'gh:videos-5000-c/7724465045618347284', '2026-12-31T13:20:00.000Z', true, true],
  ['p_cat_20261231_k1821', 'scorpmemes', "Nesse calorão, teu pet também procura um cantinho fresco? Esse tap", 'gh:videos-5000-c/7725102749679029511', '2026-12-31T13:19:00.000Z', true, true],
  ['p_cat_20261231_k1822', 'scorpmusica', "Ainda nem lançou e vocês já tão sofrendo assim?", 'gh:videos-5000-c/7711799649815907591', '2026-12-31T13:18:00.000Z', true, true],
  ['p_cat_20261231_k1823', 'scorpbrasil', "Esse momento da e Meneghel", 'gh:videos-5000-c/7721594461263973652', '2026-12-31T13:17:00.000Z', true, true],
  ['p_cat_20261231_k1824', 'scorppodcasts', "O Azaghal mostrou suas habilidades em Wookiee com a Coca-Cola x Star", 'gh:videos-5000-c/7568928071575719188', '2026-12-31T13:16:00.000Z', true, true],
  ['p_cat_20261231_k1825', 'scorpesportes', "É EU E ELE TOGETHER Confira todos os detalhes do treino do Glorio", 'gh:videos-5000-c/7693335122308893973', '2026-12-31T13:15:00.000Z', true, true],
  ['p_cat_20261231_k1826', 'scorpgames', "Toma toma", 'gh:videos-5000-c/7524893462676770054', '2026-12-31T13:14:00.000Z', true, true],
  ['p_cat_20261231_k1827', 'scorpnoticias', "Mexico is seeing a rise in deadly attacks against social media influe", 'gh:videos-5000-c/7720685765620993294', '2026-12-31T13:13:00.000Z', true, true],
  ['p_cat_20261231_k1828', 'scorpcinema', "O Biel fez o que muita gente já teve vontade de fazer com o patrão", 'gh:videos-5000-c/7718138813389950229', '2026-12-31T13:12:00.000Z', true, true],
  ['p_cat_20261231_k1829', 'scorpmemes', "1% todos os dias", 'gh:videos-5000-c/7663930193588931860', '2026-12-31T13:11:00.000Z', true, true],
  ['p_cat_20261231_k1830', 'scorpmusica', "Cria da ivete", 'gh:videos-5000-c/7667036763658931463', '2026-12-31T13:10:00.000Z', true, true],
  ['p_cat_20261231_k1831', 'scorpbrasil', "3 dicas pra sua refeição ficar perfeita: pedir, pedir e pedi", 'gh:videos-5000-c/7709626607903804679', '2026-12-31T13:09:00.000Z', true, true],
  ['p_cat_20261231_k1832', 'scorppodcasts', "PROPOSTA PRA VOCÊS! E se a gente tivesse uma data extra do Ensaios", 'gh:videos-5000-c/7672464585110129940', '2026-12-31T13:08:00.000Z', true, true],
  ['p_cat_20261231_k1833', 'scorpgames', "Antes da Copa do Mundo, muita gente defendia que o Matheus Pereira me", 'gh:videos-5000-c/7665554417592372500', '2026-12-31T13:07:00.000Z', true, true],
  ['p_cat_20261231_k1834', 'scorpnoticias', "Um caminhão com cerca de 320 toneladas de minério na caçamba e 520 to", 'gh:videos-5000-c/7717287514582682898', '2026-12-31T13:06:00.000Z', true, true],
  ['p_cat_20261231_k1835', 'scorpcinema', "As aulas de francês deram certo pra Noah", 'gh:videos-5000-c/7724740940300061959', '2026-12-31T13:05:00.000Z', true, true],
  ['p_cat_20261231_k1836', 'scorpmemes', "Hoje tem Babu Santana, Daniel Rangel e Lucas Fink no “Que História É", 'gh:videos-5000-c/7693610177890651412', '2026-12-31T13:04:00.000Z', true, true],
  ['p_cat_20261231_k1837', 'scorpmusica', "Always a good time in Mexico Mexico", 'gh:videos-5000-c/7708447494161566984', '2026-12-31T13:03:00.000Z', true, true],
  ['p_cat_20261231_k1838', 'scorpbrasil', "SIM' kkkkkkkkkkkkkkk", 'gh:videos-5000-c/7714801081087184149', '2026-12-31T13:02:00.000Z', true, true],
  ['p_cat_20261231_k1839', 'scorppodcasts', "Ela não é cristã, mas mandou o Robertinho abrir Gênesis 1:29. Pra Mic", 'gh:videos-5000-c/7724079913245953300', '2026-12-31T13:01:00.000Z', true, true],
  ['p_cat_20261231_k1840', 'scorpesportes', "Gak ada trend trand trend", 'gh:videos-5000-c/7035588708518677787', '2026-12-31T13:00:00.000Z', true, true],
  ['p_cat_20261231_k1841', 'scorpnoticias', "Nossa equipe fez tudo o que era possível, mas o corpo dela não aguen", 'gh:videos-5000-c/7710398290294050070', '2026-12-31T12:59:00.000Z', true, true],
  ['p_cat_20261231_k1842', 'scorpcinema', "Os maiores nomes do transporte alternativo do Brasil analisam DUNA 3!", 'gh:videos-5000-c/7719174751729536277', '2026-12-31T12:58:00.000Z', true, true],
  ['p_cat_20261231_k1843', 'scorpmemes', "Hoje, voce nao vai ver nada mais aleatorio do que isso", 'gh:videos-5000-c/7264611940238904581', '2026-12-31T12:57:00.000Z', true, true],
  ['p_cat_20261231_k1844', 'scorpmusica', "Quem mais tá sofrendo ao som de Não Mereço Ser Amante levanta a mão!", 'gh:videos-5000-c/7675126139991477512', '2026-12-31T12:56:00.000Z', true, true],
  ['p_cat_20261231_k1845', 'scorpbrasil', "MC Paiva e Soso Careca estiveram presentes durante um evento na últim", 'gh:videos-5000-c/7721434389783203080', '2026-12-31T12:55:00.000Z', true, true],
  ['p_cat_20261231_k1846', 'scorppodcasts', "69% dos problemas de casais são insolúveis. explica no", 'gh:videos-5000-c/7713702329362566408', '2026-12-31T12:54:00.000Z', true, true],
  ['p_cat_20261231_k1847', 'scorpesportes', "You can’t beat the Galatasaray press", 'gh:videos-5000-c/7716950633164705063', '2026-12-31T12:53:00.000Z', true, true],
  ['p_cat_20261231_k1848', 'scorpgames', "MOLODOYYYYY", 'gh:videos-5000-c/7604338179063237906', '2026-12-31T12:52:00.000Z', true, true],
  ['p_cat_20261231_k1849', 'scorpnoticias', "Out of stock sorry ‍", 'gh:videos-5000-c/7630869675580165409', '2026-12-31T12:51:00.000Z', true, true],
  ['p_cat_20261231_k1850', 'scorpcinema', "Como se pronuncia Spoiler: pode ser do seu jeitinho, d", 'gh:videos-5000-c/7701110344567065869', '2026-12-31T12:50:00.000Z', true, true],
  ['p_cat_20261231_k1851', 'scorpmemes', "Pode ir indo na frente", 'gh:videos-5000-c/7706593772620008722', '2026-12-31T12:49:00.000Z', true, true],
  ['p_cat_20261231_k1852', 'scorpbrasil', "É DIFERENTE dirigir um CARRO HÍBRIDO? Dirigir um carro híbrido é di", 'gh:videos-5000-c/7705150858354314517', '2026-12-31T12:48:00.000Z', true, true],
  ['p_cat_20261231_k1853', 'scorppodcasts', "Implante cerebral, mente em um chip e vida no espaço: essa é a narrat", 'gh:videos-5000-c/7720968514198113557', '2026-12-31T12:47:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 74 shortsOnly.
const CATEGORY_SEED_POSTS_34 = [
  ['p_cat_20261231_k1854', 'scorpmusica', "Marca seu amigo ,que ainda não pagou o boleto", 'gh:videos-5000-c/7025600198881725702', '2026-12-31T14:09:00.000Z', true, true],
  ['p_cat_20261231_k1855', 'scorpmemes', "Manda pro teu amigo nordestino perdido no meio desse mundão de meu De", 'gh:videos-5000-c/7032785418357673222', '2026-12-31T14:08:00.000Z', true, true],
  ['p_cat_20261231_k1856', 'scorpbrasil', "cada dia deixando mais claro que eu sou ele", 'gh:videos-5000-c/7305794468320529669', '2026-12-31T14:07:00.000Z', true, true],
  ['p_cat_20261231_k1857', 'scorpbrasil', "•• 35 bigbig's de idade", 'gh:videos-5000-c/7367762514479779089', '2026-12-31T14:06:00.000Z', true, true],
  ['p_cat_20261231_k1858', 'scorpgames', "Partiu Spider man para sempre!!!", 'gh:videos-5000-c/7478667107757083959', '2026-12-31T14:05:00.000Z', true, true],
  ['p_cat_20261231_k1859', 'scorpbrasil', "A Primacial oferece os melhores perfumes contra tipos do mercado por", 'gh:videos-5000-c/7516609023408377093', '2026-12-31T14:04:00.000Z', true, true],
  ['p_cat_20261231_k1860', 'scorpbrasil', "Obrigado Deus!", 'gh:videos-5000-c/7578249930574187796', '2026-12-31T14:03:00.000Z', true, true],
  ['p_cat_20261231_k1861', 'scorpbrasil', "essa coreo tá mto viciante", 'gh:videos-5000-c/7582272713063009556', '2026-12-31T14:02:00.000Z', true, true],
  ['p_cat_20261231_k1862', 'scorpmemes', "porque ele foi falar isso", 'gh:videos-5000-c/7616871101179645205', '2026-12-31T14:01:00.000Z', true, true],
  ['p_cat_20261231_k1863', 'scorpbrasil', "eles são os mais tristes vei?(?)? ib:", 'gh:videos-5000-c/7635416566259076370', '2026-12-31T14:00:00.000Z', true, true],
  ['p_cat_20261231_k1864', 'scorpmemes', "Já passou por isso?", 'gh:videos-5000-c/7648792304488090898', '2026-12-31T13:59:00.000Z', true, true],
  ['p_cat_20261231_k1865', 'scorpbrasil', "dancinha engraçada kkkkk", 'gh:videos-5000-c/7679903985389587733', '2026-12-31T13:58:00.000Z', true, true],
  ['p_cat_20261231_k1866', 'scorpbrasil', "Cortei meu cabelo, oque acharam?", 'gh:videos-5000-c/7681352946696604949', '2026-12-31T13:57:00.000Z', true, true],
  ['p_cat_20261231_k1867', 'scorpculinaria', "Quem tá acordado pra ouvir a braba?", 'gh:videos-5000-c/7690553697696238868', '2026-12-31T13:56:00.000Z', true, true],
  ['p_cat_20261231_k1868', 'scorpmemes', "All white pra neve", 'gh:videos-5000-c/7709250404382510357', '2026-12-31T13:55:00.000Z', true, true],
  ['p_cat_20261231_k1869', 'scorpmemes', "eu fingiria desmaio kkkkkkkk", 'gh:videos-5000-c/7711059383505014024', '2026-12-31T13:54:00.000Z', true, true],
  ['p_cat_20261231_k1870', 'scorpmusica', "Por séculos, permaneceu adormecida. Hoje, às 20h30, a maldição desper", 'gh:videos-5000-c/7696894843926334741', '2026-12-31T13:53:00.000Z', true, true],
  ['p_cat_20261231_k1871', 'scorpmemes', "Cena engraçada que viralizou", 'gh:videos-5000-c/7522307058750852357', '2026-12-31T13:52:00.000Z', true, true],
  ['p_cat_20261231_k1872', 'scorpmemes', "Piada boa do momento", 'gh:videos-5000-c/7466602741775748357', '2026-12-31T13:51:00.000Z', true, true],
  ['p_cat_20261231_k1873', 'scorpmusica', "Após o caldo, acabou o clipe e cena de biquíni foi excluída DIZEM Q", 'gh:videos-5000-c/7724018484673334535', '2026-12-31T13:50:00.000Z', true, true],
  ['p_cat_20261231_k1874', 'scorpbrasil', "Kkkk olha…. eu disfarçando", 'gh:videos-5000-c/7691119116580588818', '2026-12-31T13:49:00.000Z', true, true],
  ['p_cat_20261231_k1875', 'scorpmusica', "Pabllo Vittar dominando o palco", 'gh:videos-5000-c/7710704124865662228', '2026-12-31T13:48:00.000Z', true, true],
  ['p_cat_20261231_k1876', 'scorpmusica', "Alô, meus credores! ️", 'gh:videos-5000-c/7722498908915617042', '2026-12-31T13:47:00.000Z', true, true],
  ['p_cat_20261231_k1877', 'scorpmusica', "Pabllo Vittar fazendo todo mundo cantar", 'gh:videos-5000-c/7712187067102416149', '2026-12-31T13:46:00.000Z', true, true],
  ['p_cat_20261231_k1878', 'scorpmusica', "Minha terapia de verão", 'gh:videos-5000-c/7715578952152255765', '2026-12-31T13:45:00.000Z', true, true],
  ['p_cat_20261231_k1879', 'scorpmusica', "Minhas botas eu até empresto, mas meu Café Vasconcelos jamais!", 'gh:videos-5000-c/7725078010226904328', '2026-12-31T13:44:00.000Z', true, true],
  ['p_cat_20261231_k1880', 'scorpmusica', "Que 2027 seja um ano de muita saúde, paz e momentos felizes. Que Deus", 'gh:videos-5000-c/7724749709419482389', '2026-12-31T13:43:00.000Z', true, true],
  ['p_cat_20261231_k1881', 'scorpbrasil', "E você, já asssistiu o primeiro episódio dos jogos de de Verão da BDA", 'gh:videos-5000-c/7714468662148910354', '2026-12-31T13:42:00.000Z', true, true],
  ['p_cat_20261231_k1882', 'scorpmemes', "Eu tenho três vida, a que eu vivo, a que o povo cuida e a vida que o", 'gh:videos-5000-c/7607148345508875540', '2026-12-31T13:41:00.000Z', true, true],
  ['p_cat_20261231_k1883', 'scorpbrasil', "Vida Selvagem na Floresta Amazônica à Noite – Animais Livres Registra", 'gh:videos-5000-c/7607540381504539924', '2026-12-31T13:40:00.000Z', true, true],
  ['p_cat_20261231_k1884', 'scorpmemes', "Eu passei nove na barriga de mainha sem falar com ninguém", 'gh:videos-5000-c/7639607925849312532', '2026-12-31T13:39:00.000Z', true, true],
  ['p_cat_20261231_k1885', 'scorpgames', "O kl1m amassou! Essa jogada merece um cookie! by", 'gh:videos-5000-c/7647607025983180039', '2026-12-31T13:38:00.000Z', true, true],
  ['p_cat_20261231_k1886', 'scorpgames', "até de graça", 'gh:videos-5000-c/7691759369255406849', '2026-12-31T13:37:00.000Z', true, true],
  ['p_cat_20261231_k1887', 'scorpgames', "Pixel roubadíssimo, né, Nakano? KKKKKKKKKKKKKKKKK", 'gh:videos-5000-c/7694776180553108750', '2026-12-31T13:36:00.000Z', true, true],
  ['p_cat_20261231_k1888', 'scorpgames', "Multiverso alanzoka", 'gh:videos-5000-c/7704042608087321874', '2026-12-31T13:35:00.000Z', true, true],
  ['p_cat_20261231_k1889', 'scorpbrasil', "A central de fofocas da vizinhança tem uma nova funcionária! Uma ca", 'gh:videos-5000-c/7713049089901890837', '2026-12-31T13:34:00.000Z', true, true],
  ['p_cat_20261231_k1890', 'scorpbrasil', "Fauna Silvestre de Rondônia: Um Minuto de Magia e Segredos dos Animai", 'gh:videos-5000-c/7714008432424357140', '2026-12-31T13:33:00.000Z', true, true],
  ['p_cat_20261231_k1891', 'scorpmemes', "Gatitosrecoveritos‍", 'gh:videos-5000-c/7715175149905005842', '2026-12-31T13:32:00.000Z', true, true],
  ['p_cat_20261231_k1892', 'scorpesportes', "COMO É CONSTRUÍDA UMA PISTA DE RALI? VIMOS DE PERTO! Por dentro d", 'gh:videos-5000-c/7717672763670007060', '2026-12-31T13:31:00.000Z', true, true],
  ['p_cat_20261231_k1893', 'scorpbrasil', "Alguém arruma um CPF pro kingo! Bruno Rocha, o nosso Hugo Gloss, bate", 'gh:videos-5000-c/7717734492911275272', '2026-12-31T13:30:00.000Z', true, true],
  ['p_cat_20261231_k1894', 'scorppodcasts', "lançamento do ano", 'gh:videos-5000-c/7717855791746731270', '2026-12-31T13:29:00.000Z', true, true],
  ['p_cat_20261231_k1895', 'scorpbrasil', "Linhas marcantes, presença de sobra e um nome que dispensa apresentaç", 'gh:videos-5000-c/7718145773937937685', '2026-12-31T13:28:00.000Z', true, true],
  ['p_cat_20261231_k1896', 'scorpbrasil', "Toda conquista começa com um sonho. E cada escolha faz parte dessa jo", 'gh:videos-5000-c/7719918261428636949', '2026-12-31T13:27:00.000Z', true, true],
  ['p_cat_20261231_k1897', 'scorpesportes', "MODO ATAQUE? PORSCHE TAYCAN TURBO GT TEM, MAS SERÁ QUE FAZ DIFERENÇA", 'gh:videos-5000-c/7722955777039666439', '2026-12-31T13:26:00.000Z', true, true],
  ['p_cat_20261231_k1898', 'scorpesportes', "ESSE VÍDEO NÃO DÁ!!! Não tem jeito, esse aí farmou MUITA aura", 'gh:videos-5000-c/7723227386946407681', '2026-12-31T13:25:00.000Z', true, true],
  ['p_cat_20261231_k1899', 'scorpesportes', "SE FOSSE IA, ERA MENOS PIOR PRO CARA KKKKKKKKK", 'gh:videos-5000-c/7723718426635685140', '2026-12-31T13:24:00.000Z', true, true],
  ['p_cat_20261231_k1900', 'scorpesportes', "Careca criticou o retorno de Arboleda ao time do São Paulo depois do", 'gh:videos-5000-c/7724085367372008712', '2026-12-31T13:23:00.000Z', true, true],
  ['p_cat_20261231_k1901', 'scorpesportes', "O MOLEQUE TÁ COLECIONANDO PRÊMIOS! Lamine Yamal foi eleito o melh", 'gh:videos-5000-c/7724390612451118388', '2026-12-31T13:22:00.000Z', true, true],
  ['p_cat_20261231_k1902', 'scorpesportes', "Cocielo, brino e kosky no Red Bull Ladeira Abaixo 2026", 'gh:videos-5000-c/7708769787458981152', '2026-12-31T13:21:00.000Z', true, true],
  ['p_cat_20261231_k1903', 'scorpgames', "Bro really ate that hit stick like it was nothing (via", 'gh:videos-5000-c/7673213841387359519', '2026-12-31T13:20:00.000Z', true, true],
  ['p_cat_20261231_k1904', 'scorpnoticias', "ÀS ESCURAS Bairros da Zona Sul do Rio, já lotados para o réveillon,", 'gh:videos-5000-d/7724483453768486150', '2026-12-31T13:19:00.000Z', true, true],
  ['p_cat_20261231_k1905', 'scorpcinema', "O dia que a Conceição e a Vó Diléia deixaram o Conselho Tutelar de bo", 'gh:videos-5000-d/7716974342839504134', '2026-12-31T13:18:00.000Z', true, true],
  ['p_cat_20261231_k1906', 'scorpmemes', "Mas é o casamento ou é você?", 'gh:videos-5000-d/7535592327490981126', '2026-12-31T13:17:00.000Z', true, true],
  ['p_cat_20261231_k1907', 'scorpmusica', "Depois cê me bloqueia bb", 'gh:videos-5000-d/7688488380149157127', '2026-12-31T13:16:00.000Z', true, true],
  ['p_cat_20261231_k1908', 'scorpbrasil', "Novela simplesmente arrasanteeeee ‍↕ Ansiosa pro próximo capítulo d", 'gh:videos-5000-d/7724906025287027975', '2026-12-31T13:15:00.000Z', true, true],
  ['p_cat_20261231_k1909', 'scorpesportes', "A duo we didn’t know we needed. Victoria Dauberville and Salif Cro", 'gh:videos-5000-d/7714708860073692438', '2026-12-31T13:14:00.000Z', true, true],
  ['p_cat_20261231_k1910', 'scorpgames', "Sempre esperei esse momento Smith", 'gh:videos-5000-d/7374847308036328709', '2026-12-31T13:13:00.000Z', true, true],
  ['p_cat_20261231_k1911', 'scorpnoticias', "Ukrainian President Volodymyr Zelenskiy got emotional during an inter", 'gh:videos-5000-d/7720018908408745229', '2026-12-31T13:12:00.000Z', true, true],
  ['p_cat_20261231_k1912', 'scorpcinema', "Essa é a realidade do CLT no Brasil. RAULS, nova série dos mesmos c", 'gh:videos-5000-d/7717706795698949383', '2026-12-31T13:11:00.000Z', true, true],
  ['p_cat_20261231_k1913', 'scorpmemes', "O Rio tá estranho, meu povo", 'gh:videos-5000-d/7704056509143076117', '2026-12-31T13:10:00.000Z', true, true],
  ['p_cat_20261231_k1914', 'scorpmusica', "Alô, Bangu! É hoje, hein Quem vai cantar essa comigo no pagode do S", 'gh:videos-5000-d/7700274263743417606', '2026-12-31T13:09:00.000Z', true, true],
  ['p_cat_20261231_k1915', 'scorpbrasil', "Mileide Mihaile ( vive um momento especial na contage", 'gh:videos-5000-d/7720601148704443668', '2026-12-31T13:08:00.000Z', true, true],
  ['p_cat_20261231_k1916', 'scorppodcasts', "Entrevista con el director de la agencia mexicana de investigación pa", 'gh:videos-5000-d/6951142174486547717', '2026-12-31T13:07:00.000Z', true, true],
  ['p_cat_20261231_k1917', 'scorpesportes', "Leaving defenders in a spin ‍ FC", 'gh:videos-5000-d/7722474498259291431', '2026-12-31T13:06:00.000Z', true, true],
  ['p_cat_20261231_k1918', 'scorpgames', "Assistência do homem", 'gh:videos-5000-d/7617671716679994645', '2026-12-31T13:05:00.000Z', true, true],
  ['p_cat_20261231_k1919', 'scorpnoticias', "Two shares of SpaceX stock have arrived in the Trump Accounts of mill", 'gh:videos-5000-d/7722108781122899214', '2026-12-31T13:04:00.000Z', true, true],
  ['p_cat_20261231_k1920', 'scorpcinema', "CHEGOU O MOMENTO Os 2 primeiros eps da temporada final de", 'gh:videos-5000-d/7717288294358306100', '2026-12-31T13:03:00.000Z', true, true],
  ['p_cat_20261231_k1921', 'scorpmemes', "TOUR PESTE BRANCA 20/07 Campinas 21/07 São Paulo 28/07 São Paulo 2", 'gh:videos-5000-d/7256095071123148037', '2026-12-31T13:02:00.000Z', true, true],
  ['p_cat_20261231_k1922', 'scorpmusica', "Essa parte é o hino oficial dos Aviãozeiros!", 'gh:videos-5000-d/7693409095285558536', '2026-12-31T13:01:00.000Z', true, true],
  ['p_cat_20261231_k1923', 'scorpbrasil', "O mistério continua! Depois de passar mais de 20 horas em um salão", 'gh:videos-5000-d/7717638917591141652', '2026-12-31T13:00:00.000Z', true, true],
  ['p_cat_20261231_k1924', 'scorppodcasts', "O cara era fiel… à trair TODAS ao mesmo tempo! ‍ de Marte", 'gh:videos-5000-d/7494665537461570822', '2026-12-31T12:59:00.000Z', true, true],
  ['p_cat_20261231_k1925', 'scorpesportes', "Mbappé lamine cr7", 'gh:videos-5000-d/7724386969005919510', '2026-12-31T12:58:00.000Z', true, true],
  ['p_cat_20261231_k1926', 'scorpgames', "Tô olhando pra tudo!", 'gh:videos-5000-d/7709572670257515783', '2026-12-31T12:57:00.000Z', true, true],
  ['p_cat_20261231_k1927', 'scorpcinema', "Vingadores: Doutor Destino resolve a Saga do Multiverso, mas também b", 'gh:videos-5000-d/7719870558107847944', '2026-12-31T12:56:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 98 shortsOnly.
const CATEGORY_SEED_POSTS_35 = [
  ['p_cat_20261231_k1928', 'scorpbrasil', "e nem é meme kkkkkkk", 'gh:videos-5000-d/7409043747616427270', '2026-12-31T14:20:00.000Z', true, true],
  ['p_cat_20261231_k1929', 'scorpmemes', "E vocês ?", 'gh:videos-5000-d/7509580975375011078', '2026-12-31T14:19:00.000Z', true, true],
  ['p_cat_20261231_k1930', 'scorpbrasil', "Um olhar fala muita coisa né misericórdia", 'gh:videos-5000-d/7542972621256756486', '2026-12-31T14:18:00.000Z', true, true],
  ['p_cat_20261231_k1931', 'scorpviagens', "quando seu avô é formado em “estoure o balão”", 'gh:videos-5000-d/7547866652226915640', '2026-12-31T14:17:00.000Z', true, true],
  ['p_cat_20261231_k1932', 'scorpculinaria', "Sabor bolo", 'gh:videos-5000-d/7602755283441421575', '2026-12-31T14:16:00.000Z', true, true],
  ['p_cat_20261231_k1933', 'scorpbrasil', "Sei lá, a gente só sente", 'gh:videos-5000-d/7610805951154752789', '2026-12-31T14:15:00.000Z', true, true],
  ['p_cat_20261231_k1934', 'scorpmemes', "melhor mêssssss", 'gh:videos-5000-d/7646422451655642388', '2026-12-31T14:14:00.000Z', true, true],
  ['p_cat_20261231_k1935', 'scorpmemes', "o perrengue chique que não está nada chique", 'gh:videos-5000-d/7662491179799416085', '2026-12-31T14:13:00.000Z', true, true],
  ['p_cat_20261231_k1936', 'scorpbrasil', "ela barrou de deixar o junin em casa também", 'gh:videos-5000-d/7684748225403817236', '2026-12-31T14:12:00.000Z', true, true],
  ['p_cat_20261231_k1937', 'scorpmemes', "Você tem um irmão assim também ? Marque ele nesse vídeo", 'gh:videos-5000-d/7689840269507824904', '2026-12-31T14:11:00.000Z', true, true],
  ['p_cat_20261231_k1938', 'scorpculinaria', "Tem gente que chama de pão francês... Por aqui é pãozin de sal, uai!", 'gh:videos-5000-d/7699509637141318920', '2026-12-31T14:10:00.000Z', true, true],
  ['p_cat_20261231_k1939', 'scorpmemes', "Thomaz Lambert", 'gh:videos-5000-d/7701051226745556245', '2026-12-31T14:09:00.000Z', true, true],
  ['p_cat_20261231_k1940', 'scorpmemes', "kkkkkkkkk a dentadura da vovó voou", 'gh:videos-5000-d/7704368984044408071', '2026-12-31T14:08:00.000Z', true, true],
  ['p_cat_20261231_k1941', 'scorpbrasil', "a voz manhosa eu não aguento KKKKKKKKKKKKKKK", 'gh:videos-5000-d/7719220035830517000', '2026-12-31T14:07:00.000Z', true, true],
  ['p_cat_20261231_k1942', 'scorpmusica', "Paciência", 'gh:videos-5000-d/7719481321650752788', '2026-12-31T14:06:00.000Z', true, true],
  ['p_cat_20261231_k1943', 'scorpbrasil', "Londres, como é bom estar aqui!", 'gh:videos-5000-d/7719326646028799233', '2026-12-31T14:05:00.000Z', true, true],
  ['p_cat_20261231_k1944', 'scorpmusica', "Pabllo Vittar no show que parou tudo", 'gh:videos-5000-d/7712025128883784980', '2026-12-31T14:04:00.000Z', true, true],
  ['p_cat_20261231_k1945', 'scorpmusica', "Já decorou ?", 'gh:videos-5000-d/7673308098731298056', '2026-12-31T14:03:00.000Z', true, true],
  ['p_cat_20261231_k1946', 'scorpmemes', "Resenha que viralizou", 'gh:videos-5000-d/223710350926536704', '2026-12-31T14:02:00.000Z', true, true],
  ['p_cat_20261231_k1947', 'scorpbrasil', "Mariana Rios na dancinha que tá bombando", 'gh:videos-5000-d/95464103', '2026-12-31T14:01:00.000Z', true, true],
  ['p_cat_20261231_k1948', 'scorpmemes', "Precisava tirar de mim", 'gh:videos-5000-d/7579474687328062738', '2026-12-31T14:00:00.000Z', true, true],
  ['p_cat_20261231_k1949', 'scorpmusica', "Ana Castela soltando a voz", 'gh:videos-5000-d/7717375597554453767', '2026-12-31T13:59:00.000Z', true, true],
  ['p_cat_20261231_k1950', 'scorpmusica', "Minha terapia Qual é a sua? Comente sobre!", 'gh:videos-5000-d/7717049541555440948', '2026-12-31T13:58:00.000Z', true, true],
  ['p_cat_20261231_k1951', 'scorpmusica', "Felipe Amorim no ritmo do hit", 'gh:videos-5000-d/7722652043176856884', '2026-12-31T13:57:00.000Z', true, true],
  ['p_cat_20261231_k1952', 'scorpbrasil', "Como eu ainda não tinha feito essa trend???", 'gh:videos-5000-d/7636188114427415828', '2026-12-31T13:56:00.000Z', true, true],
  ['p_cat_20261231_k1953', 'scorpmusica', "A batalha espiritual kkkk", 'gh:videos-5000-d/7717447259922681096', '2026-12-31T13:55:00.000Z', true, true],
  ['p_cat_20261231_k1954', 'scorpbrasil', "Gkay na dancinha que tá bombando", 'gh:videos-5000-d/7694747258796985620', '2026-12-31T13:54:00.000Z', true, true],
  ['p_cat_20261231_k1955', 'scorpmusica', "Ana Castela arrasando no palco", 'gh:videos-5000-d/7724073881027284232', '2026-12-31T13:53:00.000Z', true, true],
  ['p_cat_20261231_k1956', 'scorpbrasil', "Homem mostra sua evolução na academia e internautas comentam: 'Aí é c", 'gh:videos-5000-d/7383688263472516358', '2026-12-31T13:52:00.000Z', true, true],
  ['p_cat_20261231_k1957', 'scorpbrasil', "Anitta sobre camarim em Berlim, na Alemanha: 'Eu amei! Parece que não", 'gh:videos-5000-d/7384512028972551430', '2026-12-31T13:51:00.000Z', true, true],
  ['p_cat_20261231_k1958', 'scorpmemes', "Sabe quem inventou o melhor xarope?foi minha mãe", 'gh:videos-5000-d/7610182793535982868', '2026-12-31T13:50:00.000Z', true, true],
  ['p_cat_20261231_k1959', 'scorpgames', "Grande vitória da Furia contra a Mouz", 'gh:videos-5000-d/7629134169129372935', '2026-12-31T13:49:00.000Z', true, true],
  ['p_cat_20261231_k1960', 'scorpgames', "Fall o maior fofoqueiro de todos", 'gh:videos-5000-d/7665460017549675794', '2026-12-31T13:48:00.000Z', true, true],
  ['p_cat_20261231_k1961', 'scorpgames', "VALORANT É SÓ UM JOGO", 'gh:videos-5000-d/7694392357751377165', '2026-12-31T13:47:00.000Z', true, true],
  ['p_cat_20261231_k1962', 'scorpbrasil', "QUAL O SEU FAVORITO? ‍ O Grande Prêmio de São Paulo acontece neste", 'gh:videos-5000-d/7705585680780430612', '2026-12-31T13:46:00.000Z', true, true],
  ['p_cat_20261231_k1963', 'scorppodcasts', "pro Igão já deu Ancelotti, pode ir embora…", 'gh:videos-5000-d/7715898253329353992', '2026-12-31T13:45:00.000Z', true, true],
  ['p_cat_20261231_k1964', 'scorppodcasts', "confiança", 'gh:videos-5000-d/7719241378680622354', '2026-12-31T13:44:00.000Z', true, true],
  ['p_cat_20261231_k1965', 'scorpgames', "Reação arrepiante em Vingadores Doomsday", 'gh:videos-5000-d/7721447639962733844', '2026-12-31T13:43:00.000Z', true, true],
  ['p_cat_20261231_k1966', 'scorpmemes', "Gatitopower‍", 'gh:videos-5000-d/7723481010041539847', '2026-12-31T13:42:00.000Z', true, true],
  ['p_cat_20261231_k1967', 'scorpesportes', "Rodrigo Caio voltou ao Flamengo como auxiliar técnico. No Jogo das Es", 'gh:videos-5000-d/7724080740916399361', '2026-12-31T13:41:00.000Z', true, true],
  ['p_cat_20261231_k1968', 'scorpesportes', "Zico emocionou os convidados no Jogo das Estrelas! O ídolo do Flameng", 'gh:videos-5000-d/7724156481414761746', '2026-12-31T13:40:00.000Z', true, true],
  ['p_cat_20261231_k1969', 'scorpesportes', "PODE TER SIDO A ÚLTIMA VEZ! Zico revelou que a edição de 2026 do", 'gh:videos-5000-d/7724404461162024198', '2026-12-31T13:39:00.000Z', true, true],
  ['p_cat_20261231_k1970', 'scorpmusica', "Quem lembra dessa?", 'gh:videos-5000-d/7623165117433138450', '2026-12-31T13:38:00.000Z', true, true],
  ['p_cat_20261231_k1971', 'scorpmusica', "Sou ciumento mesmo", 'gh:videos-5000-d/7709211297786744084', '2026-12-31T13:37:00.000Z', true, true],
  ['p_cat_20261231_k1972', 'scorpmusica', "Comenta aí se você tá só esperando pra estourar o champanhe", 'gh:videos-5000-d/7681110834319314196', '2026-12-31T13:36:00.000Z', true, true],
  ['p_cat_20261231_k1973', 'scorpmusica', "Eu tô fechado com quem já deu play no Simples Assim hoje", 'gh:videos-5000-d/7712947397713825045', '2026-12-31T13:35:00.000Z', true, true],
  ['p_cat_20261231_k1974', 'scorpmusica', "Já pode começar o esquenta pro fim de semana com Balaio ou tá cedo??", 'gh:videos-5000-d/7699577211845741831', '2026-12-31T13:34:00.000Z', true, true],
  ['p_cat_20261231_k1975', 'scorpmusica', "Envia esse vídeo pra aquela pessoa especial, vá!", 'gh:videos-5000-d/7683699750960368916', '2026-12-31T13:33:00.000Z', true, true],
  ['p_cat_20261231_k1976', 'scorpmusica', "Humildade x", 'gh:videos-5000-d/7625137594766003474', '2026-12-31T13:32:00.000Z', true, true],
  ['p_cat_20261231_k1977', 'scorpmusica', "Lá ele mil vezes", 'gh:videos-5000-d/7718456959082450194', '2026-12-31T13:31:00.000Z', true, true],
  ['p_cat_20261231_k1978', 'scorpmusica', "Tá bom, mãe", 'gh:videos-5000-d/209894350913200128', '2026-12-31T13:30:00.000Z', true, true],
  ['p_cat_20261231_k1979', 'scorpmusica', "Brota no baile hahaha", 'gh:videos-5000-d/7488778195412536581', '2026-12-31T13:29:00.000Z', true, true],
  ['p_cat_20261231_k1980', 'scorpmusica', "É o treinamento…", 'gh:videos-5000-d/7667683555958459656', '2026-12-31T13:28:00.000Z', true, true],
  ['p_cat_20261231_k1981', 'scorpmusica', "Beat It! com Huck", 'gh:videos-5000-d/7682576087003598100', '2026-12-31T13:27:00.000Z', true, true],
  ['p_cat_20261231_k1982', 'scorpmusica', "Eu te seguro", 'gh:videos-5000-d/7644197293712788743', '2026-12-31T13:26:00.000Z', true, true],
  ['p_cat_20261231_k1983', 'scorpmusica', "Até tentaram calar a minha boca", 'gh:videos-5000-d/7719644776403946760', '2026-12-31T13:25:00.000Z', true, true],
  ['p_cat_20261231_k1984', 'scorpmusica', "Que loucura (Remix) hoje, às 21h!", 'gh:videos-5000-d/7669824929075973384', '2026-12-31T13:24:00.000Z', true, true],
  ['p_cat_20261231_k1985', 'scorpmusica', "Lost in Lust, my new album out now", 'gh:videos-5000-d/7691854019760753928', '2026-12-31T13:23:00.000Z', true, true],
  ['p_cat_20261231_k1986', 'scorpmusica', "Teresina, vocês acharam mesmo que eu ia deixar essa passar?", 'gh:videos-5000-d/7633076724506381588', '2026-12-31T13:22:00.000Z', true, true],
  ['p_cat_20261231_k1987', 'scorpmusica', "Deixa que a gente te explica mais tarde!", 'gh:videos-5000-d/7720306343244090676', '2026-12-31T13:21:00.000Z', true, true],
  ['p_cat_20261231_k1988', 'scorpmusica', "Aquela trend perfeita para a sua ‘Menina de Lua’. Bora?!", 'gh:videos-5000-d/7712959810181942536', '2026-12-31T13:20:00.000Z', true, true],
  ['p_cat_20261231_k1989', 'scorpmusica', "Ela é criminosa, como ela vem", 'gh:videos-5000-d/7715454242063994113', '2026-12-31T13:19:00.000Z', true, true],
  ['p_cat_20261231_k1990', 'scorpmusica', "A gente se encontra em outro carnaval…", 'gh:videos-5000-d/7608200287290936594', '2026-12-31T13:18:00.000Z', true, true],
  ['p_cat_20261231_k1991', 'scorpmusica', "Mais uma na rua: Forçando Indiferença já tá disponível", 'gh:videos-5000-d/7719278454633434369', '2026-12-31T13:17:00.000Z', true, true],
  ['p_cat_20261231_k1992', 'scorpmusica', "Una noche histórica! Abertura das vendas: 28/09", 'gh:videos-5000-d/7689995594802302228', '2026-12-31T13:16:00.000Z', true, true],
  ['p_cat_20261231_k1993', 'scorpmusica', "Do you mean this one?", 'gh:videos-5000-d/7688831026205953286', '2026-12-31T13:15:00.000Z', true, true],
  ['p_cat_20261231_k1994', 'scorpmusica', "E essa dupla cantando Perdas e Danos", 'gh:videos-5000-d/7653900365028429076', '2026-12-31T13:14:00.000Z', true, true],
  ['p_cat_20261231_k1995', 'scorpmusica', "Por aqui o Modo Prime tá no volume máximo! E vocês, já estão ouvindo?", 'gh:videos-5000-d/7715635140432547092', '2026-12-31T13:13:00.000Z', true, true],
  ['p_cat_20261231_k1996', 'scorpmusica', "Só pra quem tá esperando pra entrar na brecha ein bb", 'gh:videos-5000-d/7689957530696568085', '2026-12-31T13:12:00.000Z', true, true],
  ['p_cat_20261231_k1997', 'scorpmusica', "Quando o coração balança é porque sabe que tem clipe de Eu Choro", 'gh:videos-5000-d/7702205614063209749', '2026-12-31T13:11:00.000Z', true, true],
  ['p_cat_20261231_k1998', 'scorpmusica', "O Balaio 2 tá no mundo, meu povo!", 'gh:videos-5000-d/7710040078264945972', '2026-12-31T13:10:00.000Z', true, true],
  ['p_cat_20261231_k1999', 'scorpmusica', "A chave pra você vencer é agradecer", 'gh:videos-5000-d/7655837117888711956', '2026-12-31T13:09:00.000Z', true, true],
  ['p_cat_20261231_k2000', 'scorpmusica', "O freestyle mais limpo x", 'gh:videos-5000-d/7646900112832220424', '2026-12-31T13:08:00.000Z', true, true],
  ['p_cat_20261231_k2001', 'scorpmusica', "O amor da sua vida sou eu", 'gh:videos-5000-d/198341188779925504', '2026-12-31T13:07:00.000Z', true, true],
  ['p_cat_20261231_k2002', 'scorpmusica', "O não leu o grupo", 'gh:videos-5000-d/7616508524327111943', '2026-12-31T13:06:00.000Z', true, true],
  ['p_cat_20261231_k2003', 'scorpmusica', "Sal grosso na EQUILIBRIVM tour", 'gh:videos-5000-d/7669205366437104916', '2026-12-31T13:05:00.000Z', true, true],
  ['p_cat_20261231_k2004', 'scorpmusica', "Bate coxa", 'gh:videos-5000-d/7717520020087115026', '2026-12-31T13:04:00.000Z', true, true],
  ['p_cat_20261231_k2005', 'scorpmusica', "Rumo ao top 1", 'gh:videos-5000-d/7628633528711892242', '2026-12-31T13:03:00.000Z', true, true],
  ['p_cat_20261231_k2006', 'scorpmusica', "Hj é só flash", 'gh:videos-5000-d/7710370843880082706', '2026-12-31T13:02:00.000Z', true, true],
  ['p_cat_20261231_k2007', 'scorpmusica', "Não deixe o samba morrer", 'gh:videos-5000-d/7701537214546644242', '2026-12-31T13:01:00.000Z', true, true],
  ['p_cat_20261231_k2008', 'scorpmusica', "É tão difícil esquecer…", 'gh:videos-5000-d/7659771641341267220', '2026-12-31T13:00:00.000Z', true, true],
  ['p_cat_20261231_k2009', 'scorpmusica', "Tem gostinho de quero mais: clipe de Tropical Paradise", 'gh:videos-5000-d/7662769782428650759', '2026-12-31T12:59:00.000Z', true, true],
  ['p_cat_20261231_k2010', 'scorpmusica', "Tomaaaaa bate cabelo", 'gh:videos-5000-d/7663985632808668436', '2026-12-31T12:58:00.000Z', true, true],
  ['p_cat_20261231_k2011', 'scorpmusica', "A Belgian festival. All in Thailand", 'gh:videos-5000-d/7719181149767044373', '2026-12-31T12:57:00.000Z', true, true],
  ['p_cat_20261231_k2012', 'scorpmusica', "Esse e mais uns sete, 29 de outubro tá pertinho", 'gh:videos-5000-d/7700336607404051713', '2026-12-31T12:56:00.000Z', true, true],
  ['p_cat_20261231_k2013', 'scorpmusica', "Do naaaada", 'gh:videos-5000-d/7713618635100605717', '2026-12-31T12:55:00.000Z', true, true],
  ['p_cat_20261231_k2014', 'scorpmusica', "Tem músicas que a gente não apenas escuta, a gente sente", 'gh:videos-5000-d/7663271422155967751', '2026-12-31T12:54:00.000Z', true, true],
  ['p_cat_20261231_k2015', 'scorpmusica', "Quem conhece sabe muito bem que é verdade kakakakakak", 'gh:videos-5000-d/7676107095867018514', '2026-12-31T12:53:00.000Z', true, true],
  ['p_cat_20261231_k2016', 'scorpmusica', "O mal de quem ama é saudade…", 'gh:videos-5000-d/7695113815851011336', '2026-12-31T12:52:00.000Z', true, true],
  ['p_cat_20261231_k2017', 'scorpmusica', "Essa já tá na galera: Forçando Indiferença", 'gh:videos-5000-d/7709710826504064263', '2026-12-31T12:51:00.000Z', true, true],
  ['p_cat_20261231_k2018', 'scorpmusica', "Balançou, tô nessa onda de amor", 'gh:videos-5000-d/7720813395053694226', '2026-12-31T12:50:00.000Z', true, true],
  ['p_cat_20261231_k2019', 'scorpmusica', "Nova carreira?", 'gh:videos-5000-d/7718950917088824584', '2026-12-31T12:49:00.000Z', true, true],
  ['p_cat_20261231_k2020', 'scorpmusica', "Em suas mãos - part. LYM", 'gh:videos-5000-d/7672522279149931794', '2026-12-31T12:48:00.000Z', true, true],
  ['p_cat_20261231_k2021', 'scorpmusica', "O rapaz que coloca música no pen drive vai ter trabalho", 'gh:videos-5000-d/7714434368889982228', '2026-12-31T12:47:00.000Z', true, true],
  ['p_cat_20261231_k2022', 'scorpmusica', "Tá liberado sentir saudade inconveniente na terca-feira?", 'gh:videos-5000-d/7667667591330041096', '2026-12-31T12:46:00.000Z', true, true],
  ['p_cat_20261231_k2023', 'scorpmusica', "É sempre bom tá no lugar que eu cresci, com a minha família", 'gh:videos-5000-d/7709191305452080404', '2026-12-31T12:45:00.000Z', true, true],
  ['p_cat_20261231_k2024', 'scorpmusica', "Era o momento de amar com você…", 'gh:videos-5000-d/7679975753999469844', '2026-12-31T12:44:00.000Z', true, true],
  ['p_cat_20261231_k2025', 'scorpmusica', "A roda de rima sempre foi meu lugar! LH BXD x Maria ZN", 'gh:videos-5000-d/7693994578369711378', '2026-12-31T12:43:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 106 shortsOnly.
const CATEGORY_SEED_POSTS_36 = [
  ['p_cat_20261231_k2026', 'scorpbrasil', "A pérola é o pé da bailarina", 'gh:videos-5000-d/7036011157911620869', '2026-12-31T14:31:00.000Z', true, true],
  ['p_cat_20261231_k2027', 'scorpmemes', "espelui, neymeir e cristieino e quais são os idolos de voce de casa", 'gh:videos-5000-d/7201229867843718405', '2026-12-31T14:30:00.000Z', true, true],
  ['p_cat_20261231_k2028', 'scorpmusica', "Bom dia princesa ate a mae entrou na trend", 'gh:videos-5000-d/7339720464279063814', '2026-12-31T14:29:00.000Z', true, true],
  ['p_cat_20261231_k2029', 'scorpgames', "Ajudando minha mae com a louça", 'gh:videos-5000-d/7380509801022885126', '2026-12-31T14:28:00.000Z', true, true],
  ['p_cat_20261231_k2030', 'scorpbrasil', "•• o dia que fui citado no Rick and Morty", 'gh:videos-5000-d/7489836379329989893', '2026-12-31T14:27:00.000Z', true, true],
  ['p_cat_20261231_k2031', 'scorpmemes', "Dente do amor", 'gh:videos-5000-d/7532163455940381957', '2026-12-31T14:26:00.000Z', true, true],
  ['p_cat_20261231_k2032', 'scorpbrasil', "ah ah kkkk", 'gh:videos-5000-d/7542195843110079750', '2026-12-31T14:25:00.000Z', true, true],
  ['p_cat_20261231_k2033', 'scorpmemes', "você é do time come antes ou depois?", 'gh:videos-5000-d/7586481000646069525', '2026-12-31T14:24:00.000Z', true, true],
  ['p_cat_20261231_k2034', 'scorpbrasil', "Xadrez é jogo pra quem FARMA MUITA AURA", 'gh:videos-5000-d/7657667124059720981', '2026-12-31T14:23:00.000Z', true, true],
  ['p_cat_20261231_k2035', 'scorpmemes', "era meu sonho", 'gh:videos-5000-d/7669545331624840468', '2026-12-31T14:22:00.000Z', true, true],
  ['p_cat_20261231_k2036', 'scorpculinaria', "Biscoito ou bolacha?", 'gh:videos-5000-d/7670286105442307349', '2026-12-31T14:21:00.000Z', true, true],
  ['p_cat_20261231_k2037', 'scorpculinaria', "Nossa gente… desculpa! A Bica fez questão de postar", 'gh:videos-5000-d/7676483839123983636', '2026-12-31T14:20:00.000Z', true, true],
  ['p_cat_20261231_k2038', 'scorpmemes', "Você faz parte de qual casal?", 'gh:videos-5000-d/7680535184323742984', '2026-12-31T14:19:00.000Z', true, true],
  ['p_cat_20261231_k2039', 'scorpmemes', "Como perder uma amizade kkkkk", 'gh:videos-5000-d/7684004508267056404', '2026-12-31T14:18:00.000Z', true, true],
  ['p_cat_20261231_k2040', 'scorpbrasil', "toma toma", 'gh:videos-5000-d/7686344301764250900', '2026-12-31T14:17:00.000Z', true, true],
  ['p_cat_20261231_k2041', 'scorpmemes', "do mais absoluto NADA vc é assim?", 'gh:videos-5000-d/7711863628214865204', '2026-12-31T14:16:00.000Z', true, true],
  ['p_cat_20261231_k2042', 'scorpmusica', "Ana Castela no som que tá bombando", 'gh:videos-5000-d/7724103201682754834', '2026-12-31T14:15:00.000Z', true, true],
  ['p_cat_20261231_k2043', 'scorppodcasts', "Luquet4 morou com o Toguro durante um tempo!!", 'gh:videos-5000-d/7722313649762667797', '2026-12-31T14:14:00.000Z', true, true],
  ['p_cat_20261231_k2044', 'scorpmusica', "Filipe Ret no som que tá bombando", 'gh:videos-5000-d/7722627259575569684', '2026-12-31T14:13:00.000Z', true, true],
  ['p_cat_20261231_k2045', 'scorpbrasil', "SNORMAX GRANDE CAMPEÃO DA ALDEIA CUP! Quinta edição foi pesadíssima!", 'gh:videos-5000-d/7712147030969306376', '2026-12-31T14:12:00.000Z', true, true],
  ['p_cat_20261231_k2046', 'scorppodcasts', "Olha o que aconteceu", 'gh:videos-5000-d/7721765094807440692', '2026-12-31T14:11:00.000Z', true, true],
  ['p_cat_20261231_k2047', 'scorpbrasil', "Momento muito especial com a copa do mundo feminina de 2027", 'gh:videos-5000-d/7718540491112860936', '2026-12-31T14:10:00.000Z', true, true],
  ['p_cat_20261231_k2048', 'scorpmusica', "Pabllo Vittar no clima do show", 'gh:videos-5000-d/7709862586010848533', '2026-12-31T14:09:00.000Z', true, true],
  ['p_cat_20261231_k2049', 'scorppodcasts', "Barreto e Igão expondo a etiqueta de hóspede do César MC no Podpah!", 'gh:videos-5000-d/7681419199993892116', '2026-12-31T14:08:00.000Z', true, true],
  ['p_cat_20261231_k2050', 'scorppodcasts', "Vantagens de namorar uma mulher trans", 'gh:videos-5000-d/7628212686882475271', '2026-12-31T14:07:00.000Z', true, true],
  ['p_cat_20261231_k2051', 'scorpbrasil', "O antes e o depois de viver essa experiência mágica!️ Agora é a vez", 'gh:videos-5000-d/7720610802184637716', '2026-12-31T14:06:00.000Z', true, true],
  ['p_cat_20261231_k2052', 'scorpmemes', "Humor que tá bombando", 'gh:videos-5000-d/7647954836037602581', '2026-12-31T14:05:00.000Z', true, true],
  ['p_cat_20261231_k2053', 'scorpmusica', "Chefin no som que tá bombando", 'gh:videos-5000-d/7724822806227094792', '2026-12-31T14:04:00.000Z', true, true],
  ['p_cat_20261231_k2054', 'scorpmusica', "Gusttavo Lima arrasando no palco", 'gh:videos-5000-d/7706605641057553671', '2026-12-31T14:03:00.000Z', true, true],
  ['p_cat_20261231_k2055', 'scorpmusica', "Hit do momento com Ana Castela", 'gh:videos-5000-d/7723393873355050292', '2026-12-31T14:02:00.000Z', true, true],
  ['p_cat_20261231_k2056', 'scorpesportes', "An Ángel for Madrid C.F", 'gh:videos-5000-d/7724074873189911830', '2026-12-31T14:01:00.000Z', true, true],
  ['p_cat_20261231_k2057', 'scorpesportes', "Nocaute de Mauricio Ruffy contra Rafael Fiziev no", 'gh:videos-5000-d/7721169179897892116', '2026-12-31T14:00:00.000Z', true, true],
  ['p_cat_20261231_k2058', 'scorpesportes', "Estou indo pra brasília", 'gh:videos-5000-d/7705614237682519348', '2026-12-31T13:59:00.000Z', true, true],
  ['p_cat_20261231_k2059', 'scorpesportes', "Na moral! O ADM tá pedindo pra não compartilhar", 'gh:videos-5000-d/7714908282946718984', '2026-12-31T13:58:00.000Z', true, true],
  ['p_cat_20261231_k2060', 'scorpesportes', "Sai da frente que essa vaga é do peixão!", 'gh:videos-5000-d/7714908697469734164', '2026-12-31T13:57:00.000Z', true, true],
  ['p_cat_20261231_k2061', 'scorpesportes', "Glória a Deus! 2 ⃣1 ⃣", 'gh:videos-5000-d/7702641809356279061', '2026-12-31T13:56:00.000Z', true, true],
  ['p_cat_20261231_k2062', 'scorpesportes', "O segundo gol de Calleri!", 'gh:videos-5000-d/7695233619773803783', '2026-12-31T13:55:00.000Z', true, true],
  ['p_cat_20261231_k2063', 'scorpesportes', "Voar, voar", 'gh:videos-5000-d/7711131876785687826', '2026-12-31T13:54:00.000Z', true, true],
  ['p_cat_20261231_k2064', 'scorpesportes', "O primeiro dia de GB vestindo as cores VAB!", 'gh:videos-5000-d/7606478012300725521', '2026-12-31T13:53:00.000Z', true, true],
  ['p_cat_20261231_k2065', 'scorpesportes', "Se for um sonho não me acorde nunca!", 'gh:videos-5000-d/7698123979621403924', '2026-12-31T13:52:00.000Z', true, true],
  ['p_cat_20261231_k2066', 'scorpesportes', "Voltou em grande estilo, argentino", 'gh:videos-5000-d/7719616114807835912', '2026-12-31T13:51:00.000Z', true, true],
  ['p_cat_20261231_k2067', 'scorpesportes', "Gooooooood player ‍", 'gh:videos-5000-d/7717787076376251687', '2026-12-31T13:50:00.000Z', true, true],
  ['p_cat_20261231_k2068', 'scorpesportes', "Quem vê close, não vê o corre", 'gh:videos-5000-d/7704671453874031905', '2026-12-31T13:49:00.000Z', true, true],
  ['p_cat_20261231_k2069', 'scorpesportes', "That coach reaction said everything. ‍ Rebecca Ghilardi and Filipp", 'gh:videos-5000-d/7714715560717733142', '2026-12-31T13:48:00.000Z', true, true],
  ['p_cat_20261231_k2070', 'scorpesportes', "Emi Martinez improvises to prevent Morgan Rogers from scoring an own", 'gh:videos-5000-d/7724075949825772822', '2026-12-31T13:47:00.000Z', true, true],
  ['p_cat_20261231_k2071', 'scorpesportes', "Climbing up 12 places in the rankings ⬆ Norway securing their best", 'gh:videos-5000-d/7680197243579747606', '2026-12-31T13:46:00.000Z', true, true],
  ['p_cat_20261231_k2072', 'scorpesportes', "𝑪𝒂𝒕𝒄𝒉 𝒎𝒆 𝒊𝒇 𝒚𝒐𝒖 𝒄𝒂𝒏 ﻿ ﻿", 'gh:videos-5000-d/7717798282352807220', '2026-12-31T13:45:00.000Z', true, true],
  ['p_cat_20261231_k2073', 'scorpesportes', "Venceu e foi falar com o Robozão! Toda a admiração do pe", 'gh:videos-5000-d/7715929591096855809', '2026-12-31T13:44:00.000Z', true, true],
  ['p_cat_20261231_k2074', 'scorpesportes', "‍ Canal Denilson Show", 'gh:videos-5000-d/7705618486147534081', '2026-12-31T13:43:00.000Z', true, true],
  ['p_cat_20261231_k2075', 'scorpesportes', "A oração do vestiário do Flamengo antes de entrar em campo. Isso Aqui", 'gh:videos-5000-d/7715526956430773512', '2026-12-31T13:42:00.000Z', true, true],
  ['p_cat_20261231_k2076', 'scorpesportes', "Um dos gols mais bonitos de 2026 com a assinatura magistral do Prínci", 'gh:videos-5000-d/7724091949866700053', '2026-12-31T13:41:00.000Z', true, true],
  ['p_cat_20261231_k2077', 'scorpesportes', "Após o jogo-treino, Julio Cesar, gerente de futebol, entregou uma cam", 'gh:videos-5000-d/7705128486477860117', '2026-12-31T13:40:00.000Z', true, true],
  ['p_cat_20261231_k2078', 'scorpesportes', "Campeãs brasileiras de 2026", 'gh:videos-5000-d/7692577883411205383', '2026-12-31T13:39:00.000Z', true, true],
  ['p_cat_20261231_k2079', 'scorpesportes', "𝐒𝐈𝐈𝐈𝐈𝐈𝐈𝐈𝐈𝐈𝐈𝐔𝐔𝐔𝐔𝐔𝐔𝐔𝐔!!!", 'gh:videos-5000-d/7705057083166706952', '2026-12-31T13:38:00.000Z', true, true],
  ['p_cat_20261231_k2080', 'scorpesportes', "O gol da nossa vitória de hoje!", 'gh:videos-5000-d/7663691902914465032', '2026-12-31T13:37:00.000Z', true, true],
  ['p_cat_20261231_k2081', 'scorpesportes', "Um escolhido para sempre!", 'gh:videos-5000-d/7698178061975457044', '2026-12-31T13:36:00.000Z', true, true],
  ['p_cat_20261231_k2082', 'scorpesportes', "Ei, Nação! O Melk passou aqui para fazer um convite para todos os alv", 'gh:videos-5000-d/7671015485659893012', '2026-12-31T13:35:00.000Z', true, true],
  ['p_cat_20261231_k2083', 'scorpesportes', "Messi vs Manchester United, 29th April 2008", 'gh:videos-5000-d/7707713580010868001', '2026-12-31T13:34:00.000Z', true, true],
  ['p_cat_20261231_k2084', 'scorpesportes', "Bom, esse era o jeito mais fácil de descer", 'gh:videos-5000-d/7704349341548334369', '2026-12-31T13:33:00.000Z', true, true],
  ['p_cat_20261231_k2085', 'scorpesportes', "Jutta Leerdam owned the 1000m at", 'gh:videos-5000-d/7714716284864171266', '2026-12-31T13:32:00.000Z', true, true],
  ['p_cat_20261231_k2086', 'scorpesportes', "Touch the hair, face the consequences FC", 'gh:videos-5000-d/7723761416779484455', '2026-12-31T13:31:00.000Z', true, true],
  ['p_cat_20261231_k2087', 'scorpesportes', "Entramos pra trend!", 'gh:videos-5000-d/7718086647455223048', '2026-12-31T13:30:00.000Z', true, true],
  ['p_cat_20261231_k2088', 'scorpesportes', "BASTIDORES DO VÍDEO Não basta orientar o time em campo, Renato qu", 'gh:videos-5000-d/7707392788287081729', '2026-12-31T13:29:00.000Z', true, true],
  ['p_cat_20261231_k2089', 'scorpesportes', "Papa! Veja como foi a chegado do nosso novo treinador ao R", 'gh:videos-5000-d/7720388080477211924', '2026-12-31T13:28:00.000Z', true, true],
  ['p_cat_20261231_k2090', 'scorpesportes', "O nosso hermano ativou o modo silencioso em Itaquera!", 'gh:videos-5000-d/7721124078500760850', '2026-12-31T13:27:00.000Z', true, true],
  ['p_cat_20261231_k2091', 'scorpesportes', "PROFETIZOU! O nosso protagonista já sabia o que ia acontecer nesta", 'gh:videos-5000-d/7714905468946124033', '2026-12-31T13:26:00.000Z', true, true],
  ['p_cat_20261231_k2092', 'scorpesportes', "Ele fez de novo", 'gh:videos-5000-d/7682206605320015122', '2026-12-31T13:25:00.000Z', true, true],
  ['p_cat_20261231_k2093', 'scorpesportes', "Nem vamos falar da música do post dele no insta", 'gh:videos-5000-d/7705173846839627026', '2026-12-31T13:24:00.000Z', true, true],
  ['p_cat_20261231_k2094', 'scorpesportes', "Vamos lutar juntos em mais uma decisão!", 'gh:videos-5000-d/7611347546983681296', '2026-12-31T13:23:00.000Z', true, true],
  ['p_cat_20261231_k2095', 'scorpesportes', "Tiquinho Soares abriu o placar para o Glorioso! R7", 'gh:videos-5000-d/7697757004147838229', '2026-12-31T13:22:00.000Z', true, true],
  ['p_cat_20261231_k2096', 'scorpesportes', "Fala, meu jogador!!! Melk, o nome do craque", 'gh:videos-5000-d/7687069082469829906', '2026-12-31T13:21:00.000Z', true, true],
  ['p_cat_20261231_k2097', 'scorpesportes', "Mason Mount", 'gh:videos-5000-d/7704339452373749024', '2026-12-31T13:20:00.000Z', true, true],
  ['p_cat_20261231_k2098', 'scorpesportes', "Equipe de resgate chegando", 'gh:videos-5000-d/7710608817104473377', '2026-12-31T13:19:00.000Z', true, true],
  ['p_cat_20261231_k2099', 'scorpesportes', "That glance became a moment of its own. Sha'Carri Richardson powe", 'gh:videos-5000-d/7724029729199721767', '2026-12-31T13:18:00.000Z', true, true],
  ['p_cat_20261231_k2100', 'scorpesportes', "James Maddison on target", 'gh:videos-5000-d/7722492721239280918', '2026-12-31T13:17:00.000Z', true, true],
  ['p_cat_20261231_k2101', 'scorpesportes', "Vamos fazer isso juntos, família. Como sempre foi", 'gh:videos-5000-d/7696282221845548306', '2026-12-31T13:16:00.000Z', true, true],
  ['p_cat_20261231_k2102', 'scorpesportes', "Toda hora! tida hora! solta a dancinha da liberta, poh$", 'gh:videos-5000-d/7714917412272901394', '2026-12-31T13:15:00.000Z', true, true],
  ['p_cat_20261231_k2103', 'scorpesportes', "Que torcida!", 'gh:videos-5000-d/7646204303065074961', '2026-12-31T13:14:00.000Z', true, true],
  ['p_cat_20261231_k2104', 'scorpesportes', "S i n e r g i a", 'gh:videos-5000-d/7643249108488064263', '2026-12-31T13:13:00.000Z', true, true],
  ['p_cat_20261231_k2105', 'scorpesportes', "E quando o Cristiano Ronaldo pediu para Georgina Rodríguez gravá-lo d", 'gh:videos-5000-d/7724054585257577780', '2026-12-31T13:12:00.000Z', true, true],
  ['p_cat_20261231_k2106', 'scorpesportes', "VOCÊS FORAM DEMAIS! 3 experiências sensacionais passando por Curit", 'gh:videos-5000-d/7717059584719981842', '2026-12-31T13:11:00.000Z', true, true],
  ['p_cat_20261231_k2107', 'scorpesportes', "Sharing with the ultimate local", 'gh:videos-5000-d/7693332952545070366', '2026-12-31T13:10:00.000Z', true, true],
  ['p_cat_20261231_k2108', 'scorpesportes', "From chimney to sky Fred Fugen and Roman just became the first", 'gh:videos-5000-d/7706093984610815254', '2026-12-31T13:09:00.000Z', true, true],
  ['p_cat_20261231_k2109', 'scorpesportes', "Sergei is SWINGING", 'gh:videos-5000-d/7718639993807179022', '2026-12-31T13:08:00.000Z', true, true],
  ['p_cat_20261231_k2110', 'scorpesportes', "Conviver com a intensidade faz parte da minha rotina como atleta, mas", 'gh:videos-5000-d/7353687900069924126', '2026-12-31T13:07:00.000Z', true, true],
  ['p_cat_20261231_k2111', 'scorpesportes', "Você sabia que basquete vai jogar em um estádio de futebol!? MAS CAL", 'gh:videos-5000-d/7394962222771883269', '2026-12-31T13:06:00.000Z', true, true],
  ['p_cat_20261231_k2112', 'scorpesportes', "Hat-trick tem que pedir música! 𝑈𝑛𝑜, 𝑑𝑜𝑠, 𝑡𝑟𝑒𝑠… Alex Zurdo foi a tril", 'gh:videos-5000-d/7694524784721349889', '2026-12-31T13:05:00.000Z', true, true],
  ['p_cat_20261231_k2113', 'scorpesportes', "Toma o rufo libertador! o rufo da liberta!", 'gh:videos-5000-d/7713418830193773842', '2026-12-31T13:04:00.000Z', true, true],
  ['p_cat_20261231_k2114', 'scorpesportes', "Vamo, vamo, inter!", 'gh:videos-5000-d/7671114431522147602', '2026-12-31T13:03:00.000Z', true, true],
  ['p_cat_20261231_k2115', 'scorpesportes', "Dizem por aí…", 'gh:videos-5000-d/7634218901408206097', '2026-12-31T13:02:00.000Z', true, true],
  ['p_cat_20261231_k2116', 'scorpesportes', "E vamos em frente", 'gh:videos-5000-d/7671365862489623826', '2026-12-31T13:01:00.000Z', true, true],
  ['p_cat_20261231_k2117', 'scorpesportes', "O Natal do Otamendi tá como? nicolasotamendi30", 'gh:videos-5000-d/7723293908943342855', '2026-12-31T13:00:00.000Z', true, true],
  ['p_cat_20261231_k2118', 'scorpesportes', "Allen vs Williams. Bills vs Bears. Um jogaço que vale muito no topo d", 'gh:videos-5000-d/7720298712349691137', '2026-12-31T12:59:00.000Z', true, true],
  ['p_cat_20261231_k2119', 'scorpesportes', "Medina this was just insane", 'gh:videos-5000-d/7694069587154832670', '2026-12-31T12:58:00.000Z', true, true],
  ['p_cat_20261231_k2120', 'scorpesportes', "How did you measure up? : David Coulthard,", 'gh:videos-5000-d/7711340695650438422', '2026-12-31T12:57:00.000Z', true, true],
  ['p_cat_20261231_k2121', 'scorpesportes', "Carlos Ulberg is your first nominee for UFC Honors Comeback of the Ye", 'gh:videos-5000-d/7715107322753748254', '2026-12-31T12:56:00.000Z', true, true],
  ['p_cat_20261231_k2122', 'scorpesportes', "Quem é o , armador da Seleção Brasileira de basquete", 'gh:videos-5000-d/7368609694098738438', '2026-12-31T12:55:00.000Z', true, true],
  ['p_cat_20261231_k2123', 'scorpesportes', "De nada, amigos", 'gh:videos-5000-d/7711452026319785223', '2026-12-31T12:54:00.000Z', true, true],
  ['p_cat_20261231_k2124', 'scorpesportes', "¡Bienvenido, Pep!", 'gh:videos-5000-d/7710261345500843271', '2026-12-31T12:53:00.000Z', true, true],
  ['p_cat_20261231_k2125', 'scorpesportes', "𝑪𝒉𝒓𝒚𝒔𝒕𝒊𝒂𝒏 𝑩𝒂𝒓𝒍𝒆𝒕𝒕𝒂 : Thiago Lemos", 'gh:videos-5000-d/7671996595667258631', '2026-12-31T12:52:00.000Z', true, true],
  ['p_cat_20261231_k2126', 'scorpesportes', "De volta pra casa. : Társis Santana EC Vitória", 'gh:videos-5000-d/7648478434762427666', '2026-12-31T12:51:00.000Z', true, true],
  ['p_cat_20261231_k2127', 'scorpesportes', "A amizade entre Neymar e Gabigol vai muito além dos gramados! O ataca", 'gh:videos-5000-d/7724827088284421397', '2026-12-31T12:50:00.000Z', true, true],
  ['p_cat_20261231_k2128', 'scorpesportes', "KKKKKKKKKKKK O MLK NÃO PERDOOU A PRÓPRIA MÃE, PÔ! Sergio Ramos fic", 'gh:videos-5000-d/7717344845622250760', '2026-12-31T12:49:00.000Z', true, true],
  ['p_cat_20261231_k2129', 'scorpesportes', "PODE ESCOLHER TODAS? KKKKKKKKK Questionado sobre qual qualidade rou", 'gh:videos-5000-d/7724418490118999302', '2026-12-31T12:48:00.000Z', true, true],
  ['p_cat_20261231_k2130', 'scorpesportes', "Bills vs Broncos. O Natal que pode decidir a Seed da AFC. : Sexta", 'gh:videos-5000-d/7722545449961377030', '2026-12-31T12:47:00.000Z', true, true],
  ['p_cat_20261231_k2131', 'scorpesportes', "Pupo sending it over dry reef", 'gh:videos-5000-d/7691465388080631070', '2026-12-31T12:46:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 106 shortsOnly.
const CATEGORY_SEED_POSTS_37 = [
  ['p_cat_20261231_k2132', 'scorpbrasil', "•• MODO EFETIVO, MEU 4 ESPECIAL DE COMEDIA STAND UP ACABA DE ENTRAR", 'gh:videos-5000-d/7413218911698685200', '2026-12-31T14:43:00.000Z', true, true],
  ['p_cat_20261231_k2133', 'scorpculinaria', "Agora yo entendo porque o Plankton queria a receita!!! DELICIOUS", 'gh:videos-5000-d/7437261433781390648', '2026-12-31T14:42:00.000Z', true, true],
  ['p_cat_20261231_k2134', 'scorpmemes', "exatamente assim kkkkk", 'gh:videos-5000-d/7493556231064341765', '2026-12-31T14:41:00.000Z', true, true],
  ['p_cat_20261231_k2135', 'scorpmemes', "Me ajuda ai gente… será que foi mesmo o Garçom? Alguém manda o @ dele", 'gh:videos-5000-d/7554998748347223352', '2026-12-31T14:40:00.000Z', true, true],
  ['p_cat_20261231_k2136', 'scorpbrasil', "Veia sim mort4 jamais", 'gh:videos-5000-d/7563337132316593429', '2026-12-31T14:39:00.000Z', true, true],
  ['p_cat_20261231_k2137', 'scorpmemes', "só uso Spice Brasil Brisa do Mar agora", 'gh:videos-5000-d/7587116775146327317', '2026-12-31T14:38:00.000Z', true, true],
  ['p_cat_20261231_k2138', 'scorpmemes', "Tá assim aí também?", 'gh:videos-5000-d/7589377554490936594', '2026-12-31T14:37:00.000Z', true, true],
  ['p_cat_20261231_k2139', 'scorpmemes', "qual mensagem vc colocaria pra alertar o povo? kkk", 'gh:videos-5000-d/7600812645746478357', '2026-12-31T14:36:00.000Z', true, true],
  ['p_cat_20261231_k2140', 'scorpculinaria', "Horrível … pessima… sem graça… tenebrosa", 'gh:videos-5000-d/7677752336076295445', '2026-12-31T14:35:00.000Z', true, true],
  ['p_cat_20261231_k2141', 'scorpbrasil', "farmei aura", 'gh:videos-5000-d/7688765115793001746', '2026-12-31T14:34:00.000Z', true, true],
  ['p_cat_20261231_k2142', 'scorpmemes', "nossa eu ficaria muito mal KKKKKKKKKKKKK", 'gh:videos-5000-d/7718484278253866248', '2026-12-31T14:33:00.000Z', true, true],
  ['p_cat_20261231_k2143', 'scorpesportes', "50 dias sem errar", 'gh:videos-5000-d/7721226992909094152', '2026-12-31T14:32:00.000Z', true, true],
  ['p_cat_20261231_k2144', 'scorpmusica', "Saí do jogo, mas o jogo não saiu de mim O combo Subway Melt está", 'gh:videos-5000-d/7709993444789226773', '2026-12-31T14:31:00.000Z', true, true],
  ['p_cat_20261231_k2145', 'scorppodcasts', "GÊMEOS TEM TELEPATIA? Os humoristas Watson e Willou, dur", 'gh:videos-5000-d/7705575276188683527', '2026-12-31T14:30:00.000Z', true, true],
  ['p_cat_20261231_k2146', 'scorppodcasts', "Bate ou regaça, pt2", 'gh:videos-5000-d/7685177838680476946', '2026-12-31T14:29:00.000Z', true, true],
  ['p_cat_20261231_k2147', 'scorpmusica', "O boy do carrão passando pra desejar um Feliz Natal!️", 'gh:videos-5000-d/7722964869141613830', '2026-12-31T14:28:00.000Z', true, true],
  ['p_cat_20261231_k2148', 'scorpmusica', "Do nada uma humilhação kkkk", 'gh:videos-5000-d/7720437341155773714', '2026-12-31T14:27:00.000Z', true, true],
  ['p_cat_20261231_k2149', 'scorpmusica', "Pode me pegar", 'gh:videos-5000-d/7687290527842045204', '2026-12-31T14:26:00.000Z', true, true],
  ['p_cat_20261231_k2150', 'scorpmusica', "Dinheiro pras contas é uma coisa, dinheiro pro meu lazer é outro! Cad", 'gh:videos-5000-d/7710398215929056520', '2026-12-31T14:25:00.000Z', true, true],
  ['p_cat_20261231_k2151', 'scorpmusica', "Já tô sentindo o clima das férias! Agora é reunir a turma, atualizar", 'gh:videos-5000-d/7720398093111315732', '2026-12-31T14:24:00.000Z', true, true],
  ['p_cat_20261231_k2152', 'scorpbrasil', "Olha a vibe desse grito!", 'gh:videos-5000-d/7513616373981924613', '2026-12-31T14:23:00.000Z', true, true],
  ['p_cat_20261231_k2153', 'scorpbrasil', "A mamãe na reta final, com a cabeça no lugar… só falta descobrir qual", 'gh:videos-5000-d/7714375896274078984', '2026-12-31T14:22:00.000Z', true, true],
  ['p_cat_20261231_k2154', 'scorppodcasts', "Luquet4 ranqueou os melhores presidentes da kings league!!", 'gh:videos-5000-d/7724529404344372500', '2026-12-31T14:21:00.000Z', true, true],
  ['p_cat_20261231_k2155', 'scorpnoticias', "Após a vitória de Luiz Inácio Lula da Silva (PT), o senador Flávio Bo", 'gh:videos-5000-d/7700788950301936903', '2026-12-31T14:20:00.000Z', true, true],
  ['p_cat_20261231_k2156', 'scorpmemes', "As vantagens de morrer depois de você", 'gh:videos-5000-d/7696368424594951444', '2026-12-31T14:19:00.000Z', true, true],
  ['p_cat_20261231_k2157', 'scorpmusica', "Essa semana tem show da Turnê Intemporal em Natal e em Recife e “Sobr", 'gh:videos-5000-d/7565672805782588692', '2026-12-31T14:18:00.000Z', true, true],
  ['p_cat_20261231_k2158', 'scorppodcasts', "Já temos alguns spoilers de 2027", 'gh:videos-5000-d/7691320267288726792', '2026-12-31T14:17:00.000Z', true, true],
  ['p_cat_20261231_k2159', 'scorpesportes', "This is the FIFA U-15 World Cup & Festival The world playing togeth", 'gh:videos-5000-d/7702480142890798358', '2026-12-31T14:16:00.000Z', true, true],
  ['p_cat_20261231_k2160', 'scorpcinema', "Essa cena me quebrou de tantas maneiras", 'gh:videos-5000-d/7701084253320219917', '2026-12-31T14:15:00.000Z', true, true],
  ['p_cat_20261231_k2161', 'scorpmemes', "O que você deixaria de herança pro Pablo Marçal e o Agostinho Carrara", 'gh:videos-5000-d/7558945025984302347', '2026-12-31T14:14:00.000Z', true, true],
  ['p_cat_20261231_k2162', 'scorpmusica', "Muito sentimento!! LH BXD x Maria ZN (Pt. 2)", 'gh:videos-5000-d/7694049809908501780', '2026-12-31T14:13:00.000Z', true, true],
  ['p_cat_20261231_k2163', 'scorpbrasil', "Que show! Que vibe! Que noite! Já estamos com saudades,", 'gh:videos-5000-d/7718116909027282194', '2026-12-31T14:12:00.000Z', true, true],
  ['p_cat_20261231_k2164', 'scorppodcasts', "Dr. Melissa Ilardo, professor of biomedical informatics at the Univer", 'gh:videos-5000-d/7535594387439488269', '2026-12-31T14:11:00.000Z', true, true],
  ['p_cat_20261231_k2165', 'scorpcinema', "A Isabel Teixeira entregando tudo no que se propõe a fazer!", 'gh:videos-5000-d/7717514522835111175', '2026-12-31T14:10:00.000Z', true, true],
  ['p_cat_20261231_k2166', 'scorpmemes', "Essa história é muito boa!!!", 'gh:videos-5000-d/7605588602080201992', '2026-12-31T14:09:00.000Z', true, true],
  ['p_cat_20261231_k2167', 'scorpmusica', "Eu avisei: preparaaaaa! mas ela esqueceu que era o frango que tinha", 'gh:videos-5000-d/7681020672822299911', '2026-12-31T14:08:00.000Z', true, true],
  ['p_cat_20261231_k2168', 'scorpbrasil', "Em homenagem ao Dia do Orgulho LGBT, confira casais que amamos!", 'gh:videos-5000-d/7249913186508442885', '2026-12-31T14:07:00.000Z', true, true],
  ['p_cat_20261231_k2169', 'scorppodcasts', "Se até as pirâmides foram construídas com um conhecimento à frente do", 'gh:videos-5000-d/7487040436549225734', '2026-12-31T14:06:00.000Z', true, true],
  ['p_cat_20261231_k2170', 'scorpesportes', "Com a palavra, o campeão BMF! coloca o títu", 'gh:videos-5000-d/7718231307695705396', '2026-12-31T14:05:00.000Z', true, true],
  ['p_cat_20261231_k2171', 'scorpgames', "Sabe como é né", 'gh:videos-5000-d/6878392192029773058', '2026-12-31T14:04:00.000Z', true, true],
  ['p_cat_20261231_k2172', 'scorpnoticias', "Vídeos nas redes sociais mostram clarões iluminando o céu de Havana e", 'gh:videos-5000-d/7724332649011088648', '2026-12-31T14:03:00.000Z', true, true],
  ['p_cat_20261231_k2173', 'scorpcinema', "Mais um soldado que caiu no golpe do amor, slk esse tá no lucro. Biel", 'gh:videos-5000-d/7720713186994965767', '2026-12-31T14:02:00.000Z', true, true],
  ['p_cat_20261231_k2174', 'scorpmemes', "Estou autorizado pela aldeia Paiter Surui", 'gh:videos-5000-d/7392746088496712966', '2026-12-31T14:01:00.000Z', true, true],
  ['p_cat_20261231_k2175', 'scorpbrasil', "Not a sunrise. Not a sunset. An Earthset, captured from lunar flyby", 'gh:videos-5000-d/7665358680627399966', '2026-12-31T14:00:00.000Z', true, true],
  ['p_cat_20261231_k2176', 'scorppodcasts', "Vem aí a Shell Eco-marathon 2025! De 26 a 28 de agosto, no Píer Ma", 'gh:videos-5000-d/7542569251312323896', '2026-12-31T13:59:00.000Z', true, true],
  ['p_cat_20261231_k2177', 'scorpesportes', "Só isso Santos 0x2", 'gh:videos-5000-d/7711569185394003206', '2026-12-31T13:58:00.000Z', true, true],
  ['p_cat_20261231_k2178', 'scorpgames', "Pesquisei em fontes atualizadas após o jogo. O número mais consistent", 'gh:videos-5000-d/7677268136932019477', '2026-12-31T13:57:00.000Z', true, true],
  ['p_cat_20261231_k2179', 'scorpnoticias', "Harry Potter and the Philosopher’s Stone” cast members Janet McTeer", 'gh:videos-5000-d/7720046549652360462', '2026-12-31T13:56:00.000Z', true, true],
  ['p_cat_20261231_k2180', 'scorpcinema', "Acho que na vdd era mágica mesmo já tá disp", 'gh:videos-5000-d/7716229204802669831', '2026-12-31T13:55:00.000Z', true, true],
  ['p_cat_20261231_k2181', 'scorpmemes', "Vc e quem", 'gh:videos-5000-d/7704002207527603474', '2026-12-31T13:54:00.000Z', true, true],
  ['p_cat_20261231_k2182', 'scorpmusica', "Rapidinho em quanto é tempo", 'gh:videos-5000-d/7544811549567814918', '2026-12-31T13:53:00.000Z', true, true],
  ['p_cat_20261231_k2183', 'scorpbrasil', "PEÃO TODO TATUADO! A reação da e do", 'gh:videos-5000-d/7717540632616553729', '2026-12-31T13:52:00.000Z', true, true],
  ['p_cat_20261231_k2184', 'scorppodcasts', "Essa eu vou deixar vocês responderem", 'gh:videos-5000-d/7667282668693835025', '2026-12-31T13:51:00.000Z', true, true],
  ['p_cat_20261231_k2185', 'scorppodcasts', "ÍCONEEEE!", 'gh:videos-5000-d/7696172286268738823', '2026-12-31T13:50:00.000Z', true, true],
  ['p_cat_20261231_k2186', 'scorppodcasts', "Dog tail wags on the left side reflect different emotions than wags", 'gh:videos-5000-d/7498798290276879662', '2026-12-31T13:49:00.000Z', true, true],
  ['p_cat_20261231_k2187', 'scorppodcasts', "Entrando na casa de a própria carne", 'gh:videos-5000-d/7566811684505996555', '2026-12-31T13:48:00.000Z', true, true],
  ['p_cat_20261231_k2188', 'scorppodcasts', "Ô, gente! 3 anos aguentando esse namorado estragar aniversário? Por", 'gh:videos-5000-d/7686234880379850004', '2026-12-31T13:47:00.000Z', true, true],
  ['p_cat_20261231_k2189', 'scorppodcasts', "O Robertinho não se conforma com quem larga o Brasil por promessa", 'gh:videos-5000-d/7725066213163896085', '2026-12-31T13:46:00.000Z', true, true],
  ['p_cat_20261231_k2190', 'scorppodcasts', "Heráclito Aragão explica o incosciente", 'gh:videos-5000-d/7691087856806153479', '2026-12-31T13:45:00.000Z', true, true],
  ['p_cat_20261231_k2191', 'scorpcinema', "Ser RAUL é um estilo de vida. Rauls, nova série dos mesmos criador", 'gh:videos-5000-d/7717334678922956050', '2026-12-31T13:44:00.000Z', true, true],
  ['p_cat_20261231_k2192', 'scorpgames', "Kkkkkkkkkkk o Mob", 'gh:videos-5000-d/6860515651648228613', '2026-12-31T13:43:00.000Z', true, true],
  ['p_cat_20261231_k2193', 'scorppodcasts', "Qual sua opinião? Assista ao", 'gh:videos-5000-d/7706169980555087122', '2026-12-31T13:42:00.000Z', true, true],
  ['p_cat_20261231_k2194', 'scorpgames', "E esse desafio? Hahahah", 'gh:videos-5000-d/6805653310989700357', '2026-12-31T13:41:00.000Z', true, true],
  ['p_cat_20261231_k2195', 'scorpnoticias', "Young cheetahs played with wrapped Christmas presents and elephant", 'gh:videos-5000-d/7722159934011477262', '2026-12-31T13:40:00.000Z', true, true],
  ['p_cat_20261231_k2196', 'scorppodcasts', "Perdoar quem te fez mal ‍", 'gh:videos-5000-d/7704304486617042194', '2026-12-31T13:39:00.000Z', true, true],
  ['p_cat_20261231_k2197', 'scorpcinema', "Traplaudo, Gi Cremonezi e Samuel Naor respondem alguns comentários", 'gh:videos-5000-d/7719934355744869639', '2026-12-31T13:38:00.000Z', true, true],
  ['p_cat_20261231_k2198', 'scorpnoticias', "The streets of Havana were quiet in the early hours of December", 'gh:videos-5000-d/7724322979840085261', '2026-12-31T13:37:00.000Z', true, true],
  ['p_cat_20261231_k2199', 'scorppodcasts', "A gente adora uma fofoca", 'gh:videos-5000-d/7710318478070205704', '2026-12-31T13:36:00.000Z', true, true],
  ['p_cat_20261231_k2200', 'scorpcinema', "A Thamyres meteu o salto alto e ainda continuou posturada. ‍", 'gh:videos-5000-d/7719291310984744244', '2026-12-31T13:35:00.000Z', true, true],
  ['p_cat_20261231_k2201', 'scorpgames', "Ela é mto boa", 'gh:videos-5000-d/6823979571239521542', '2026-12-31T13:34:00.000Z', true, true],
  ['p_cat_20261231_k2202', 'scorppodcasts', "Beijou? Beijei", 'gh:videos-5000-d/7702486625946832135', '2026-12-31T13:33:00.000Z', true, true],
  ['p_cat_20261231_k2203', 'scorpcinema', "Se depender dela, NENHUM BANDIDO vai ter paz. Rauls, nova série dos", 'gh:videos-5000-d/7718138854192024839', '2026-12-31T13:32:00.000Z', true, true],
  ['p_cat_20261231_k2204', 'scorpgames', "Mortal triplo pra trás", 'gh:videos-5000-d/6832064454788680965', '2026-12-31T13:31:00.000Z', true, true],
  ['p_cat_20261231_k2205', 'scorpnoticias', "A severe winter storm swept across Western Washington on December", 'gh:videos-5000-d/7722449951082548494', '2026-12-31T13:30:00.000Z', true, true],
  ['p_cat_20261231_k2206', 'scorppodcasts', "A Bia nos dando uma aula", 'gh:videos-5000-d/7709631384171597063', '2026-12-31T13:29:00.000Z', true, true],
  ['p_cat_20261231_k2207', 'scorpgames', "Mucho gusto", 'gh:videos-5000-d/6896939080232258818', '2026-12-31T13:28:00.000Z', true, true],
  ['p_cat_20261231_k2208', 'scorppodcasts', "E esse encontro foi marcado Day Talks", 'gh:videos-5000-d/7536004967644122424', '2026-12-31T13:27:00.000Z', true, true],
  ['p_cat_20261231_k2209', 'scorpcinema', "E esse é o meu porquê", 'gh:videos-5000-d/7720020848291122438', '2026-12-31T13:26:00.000Z', true, true],
  ['p_cat_20261231_k2210', 'scorpgames', "Apresentando meus amigos este ser conhecido como: gado(a)", 'gh:videos-5000-d/6902114694404820225', '2026-12-31T13:25:00.000Z', true, true],
  ['p_cat_20261231_k2211', 'scorpnoticias', "Around 250 Chihuahuas took part in a traditional Mexican Christmas", 'gh:videos-5000-d/7723194480735571214', '2026-12-31T13:24:00.000Z', true, true],
  ['p_cat_20261231_k2212', 'scorppodcasts', "Aprendendo com as fofocas", 'gh:videos-5000-d/7693300747932421382', '2026-12-31T13:23:00.000Z', true, true],
  ['p_cat_20261231_k2213', 'scorpcinema', "Eu amo a amizade da lara e da pati!", 'gh:videos-5000-d/7720764781774245128', '2026-12-31T13:22:00.000Z', true, true],
  ['p_cat_20261231_k2214', 'scorpgames', "Kkkkkkkkkkk", 'gh:videos-5000-d/6857922069267614981', '2026-12-31T13:21:00.000Z', true, true],
  ['p_cat_20261231_k2215', 'scorpnoticias', "A Massachusetts judge rejected prosecutors' requests to sequester jur", 'gh:videos-5000-d/7725221024274320654', '2026-12-31T13:20:00.000Z', true, true],
  ['p_cat_20261231_k2216', 'scorppodcasts', "How to Reduce Filler Words When You Speak", 'gh:videos-5000-d/7574902116355984671', '2026-12-31T13:19:00.000Z', true, true],
  ['p_cat_20261231_k2217', 'scorpcinema', "Quem já quase caiu no golpe do book de fotos de modelo levanta a mão", 'gh:videos-5000-d/7718168140995136789', '2026-12-31T13:18:00.000Z', true, true],
  ['p_cat_20261231_k2218', 'scorpnoticias', "Tesco, Britain's biggest food retailer, plans to trial drone deliveri", 'gh:videos-5000-d/7719940073738767630', '2026-12-31T13:17:00.000Z', true, true],
  ['p_cat_20261231_k2219', 'scorppodcasts', "Queremos “Cheias de Charme 2” Globo!!", 'gh:videos-5000-d/7689469765101882631', '2026-12-31T13:16:00.000Z', true, true],
  ['p_cat_20261231_k2220', 'scorpcinema', "Deu pra ler? Pode soltar as informações aqui embaixo, por favor?", 'gh:videos-5000-d/7722845090976173313', '2026-12-31T13:15:00.000Z', true, true],
  ['p_cat_20261231_k2221', 'scorpgames', "Bom dia, mainha é braba", 'gh:videos-5000-d/6831214599757516038', '2026-12-31T13:14:00.000Z', true, true],
  ['p_cat_20261231_k2222', 'scorpnoticias', "The golden lights climbed the green branches, way, way up into the", 'gh:videos-5000-d/7723300833923812622', '2026-12-31T13:13:00.000Z', true, true],
  ['p_cat_20261231_k2223', 'scorppodcasts', "Marca aqui o seu amigo ou amiga", 'gh:videos-5000-d/7692154912813206802', '2026-12-31T13:12:00.000Z', true, true],
  ['p_cat_20261231_k2224', 'scorpcinema', "UFA! O Biel passou pra ser um RAUL", 'gh:videos-5000-d/7720305362938711314', '2026-12-31T13:11:00.000Z', true, true],
  ['p_cat_20261231_k2225', 'scorpgames', "Reverse treinado", 'gh:videos-5000-d/7117356087325510918', '2026-12-31T13:10:00.000Z', true, true],
  ['p_cat_20261231_k2226', 'scorpnoticias', "Residents of Kyiv queued to see the Ukrainian capital's main Christma", 'gh:videos-5000-d/7723326808942234893', '2026-12-31T13:09:00.000Z', true, true],
  ['p_cat_20261231_k2227', 'scorppodcasts', "How Exercise Increases Energy", 'gh:videos-5000-d/7458058031817936159', '2026-12-31T13:08:00.000Z', true, true],
  ['p_cat_20261231_k2228', 'scorpcinema', "Se tem fofoca, tem que ter né não Exp", 'gh:videos-5000-d/7720014785454165256', '2026-12-31T13:07:00.000Z', true, true],
  ['p_cat_20261231_k2229', 'scorpgames', "Passou ali o", 'gh:videos-5000-d/6827163052056612102', '2026-12-31T13:06:00.000Z', true, true],
  ['p_cat_20261231_k2230', 'scorpnoticias', "US Republican Senator John Kennedy criticized Commerce Secretary Howa", 'gh:videos-5000-d/7720336643600764191', '2026-12-31T13:05:00.000Z', true, true],
  ['p_cat_20261231_k2231', 'scorppodcasts', "Que experiência linda", 'gh:videos-5000-d/7699551551328701714', '2026-12-31T13:04:00.000Z', true, true],
  ['p_cat_20261231_k2232', 'scorpcinema', "NÃO TEM JEITO. As gírias de Rauls são minhas novas gírias favoritas", 'gh:videos-5000-d/7722900316374551809', '2026-12-31T13:03:00.000Z', true, true],
  ['p_cat_20261231_k2233', 'scorppodcasts', "Com ༻careca༺ ˎˊ- Uma conversa sincera sobre grav", 'gh:videos-5000-d/7717427222444870919', '2026-12-31T13:02:00.000Z', true, true],
  ['p_cat_20261231_k2234', 'scorpcinema', "Com todo respeito ao Biel, mas a Raula tá bigode, gata demais", 'gh:videos-5000-d/7721834114650803477', '2026-12-31T13:01:00.000Z', true, true],
  ['p_cat_20261231_k2235', 'scorpgames', "Conhece alguém assim?", 'gh:videos-5000-d/6847960644856188165', '2026-12-31T13:00:00.000Z', true, true],
  ['p_cat_20261231_k2236', 'scorppodcasts', "Construir juntos", 'gh:videos-5000-d/7704354265594219783', '2026-12-31T12:59:00.000Z', true, true],
  ['p_cat_20261231_k2237', 'scorpcinema', "Será que a vovó do CháChá melhorou?", 'gh:videos-5000-d/7724356073133624582', '2026-12-31T12:58:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 156 shortsOnly.
const CATEGORY_SEED_POSTS_38 = [
  ['p_cat_20261231_k2238', 'scorpmusica', "Odeia ser cobradokk", 'gh:videos-5000-d/7021703665706601734', '2026-12-31T14:55:00.000Z', true, true],
  ['p_cat_20261231_k2239', 'scorpmemes', "Whind Wonka e a Fantástica fábrica de macaxeira no Rio de Janeiro", 'gh:videos-5000-d/7043802665234566405', '2026-12-31T14:54:00.000Z', true, true],
  ['p_cat_20261231_k2240', 'scorpmemes', "achei que iam me respeitar de chuteira colorida", 'gh:videos-5000-d/7333980161118899461', '2026-12-31T14:53:00.000Z', true, true],
  ['p_cat_20261231_k2241', 'scorpgames', "Ta quente", 'gh:videos-5000-d/7456947674365857029', '2026-12-31T14:52:00.000Z', true, true],
  ['p_cat_20261231_k2242', 'scorpmemes', "O momento errado", 'gh:videos-5000-d/7486976827114753285', '2026-12-31T14:51:00.000Z', true, true],
  ['p_cat_20261231_k2243', 'scorpmemes', "Escuta essa melodia", 'gh:videos-5000-d/7529967634406788357', '2026-12-31T14:50:00.000Z', true, true],
  ['p_cat_20261231_k2244', 'scorpmemes', "Por que elas fazem isso, mano? Tem alguma explicação?(?)?( A sua tb", 'gh:videos-5000-d/7645445324894506247', '2026-12-31T14:49:00.000Z', true, true],
  ['p_cat_20261231_k2245', 'scorpmemes', "Pronto pro Rodeio do Jacques, uai", 'gh:videos-5000-d/7645459923861556498', '2026-12-31T14:48:00.000Z', true, true],
  ['p_cat_20261231_k2246', 'scorpbrasil', "desse jeito kkkkkkkkk", 'gh:videos-5000-d/7646931644372225296', '2026-12-31T14:47:00.000Z', true, true],
  ['p_cat_20261231_k2247', 'scorpmemes', "a geladeira sempre faz isso comigo", 'gh:videos-5000-d/7653576160445615381', '2026-12-31T14:46:00.000Z', true, true],
  ['p_cat_20261231_k2248', 'scorpmemes', "Já encontrou seu Adão ou sua Eva?", 'gh:videos-5000-d/7662163577167449365', '2026-12-31T14:45:00.000Z', true, true],
  ['p_cat_20261231_k2249', 'scorpbrasil', "quero todos!!!!!!", 'gh:videos-5000-d/7670668524829953300', '2026-12-31T14:44:00.000Z', true, true],
  ['p_cat_20261231_k2250', 'scorpbrasil', "me emocionei", 'gh:videos-5000-d/7672049976381558036', '2026-12-31T14:43:00.000Z', true, true],
  ['p_cat_20261231_k2251', 'scorpmemes', "msc gostosinha", 'gh:videos-5000-d/7686553695286299924', '2026-12-31T14:42:00.000Z', true, true],
  ['p_cat_20261231_k2252', 'scorpmemes', "acho que todo mundo é assim né KKKKKKKKKKKKK", 'gh:videos-5000-d/7707712789237828882', '2026-12-31T14:41:00.000Z', true, true],
  ['p_cat_20261231_k2253', 'scorpculinaria', "Quero saber a sua nota para minha árvore de Natal de chocolate", 'gh:videos-5000-d/7712617632410701062', '2026-12-31T14:40:00.000Z', true, true],
  ['p_cat_20261231_k2254', 'scorpviagens', "pessoas transgênero já existiam muito antes de você existir", 'gh:videos-5000-d/7724070860411161857', '2026-12-31T14:39:00.000Z', true, true],
  ['p_cat_20261231_k2255', 'scorpcinema', "Nos vídeos, tudo parece profissional mas nos bastidores a equipe", 'gh:videos-5000-d/7711493041613229364', '2026-12-31T14:38:00.000Z', true, true],
  ['p_cat_20261231_k2256', 'scorpculinaria', "Farofa de damasco com castanha-de-caju Uma opção deliciosa para servi", 'gh:videos-5000-d/7722147302210620692', '2026-12-31T14:37:00.000Z', true, true],
  ['p_cat_20261231_k2257', 'scorpesportes', "E pensar que daqui uns anos vamos lembrar de 2026 assim 6⃣7⃣", 'gh:videos-5000-d/7724514632928480518', '2026-12-31T14:36:00.000Z', true, true],
  ['p_cat_20261231_k2258', 'scorpgames', "performance", 'gh:videos-5000-d/7713591678208183572', '2026-12-31T14:35:00.000Z', true, true],
  ['p_cat_20261231_k2259', 'scorpnoticias', "Um drone israelense atingiu a rodovia logo à frente de um ônibus de p", 'gh:videos-5000-d/7725220250207259924', '2026-12-31T14:34:00.000Z', true, true],
  ['p_cat_20261231_k2260', 'scorpviagens', "Mais um RECORDE MUNDIAL que o Brasil tem e pouca gente conhece!", 'gh:videos-5000-d/7711709384010927368', '2026-12-31T14:33:00.000Z', true, true],
  ['p_cat_20261231_k2261', 'scorpcinema', "O mundo inteiro vai virar JUMANJI! Suas férias vão ficar insanament", 'gh:videos-5000-d/7721781598043032853', '2026-12-31T14:32:00.000Z', true, true],
  ['p_cat_20261231_k2262', 'scorpculinaria', "Arroz cremoso gratinado | Publi A melhor época do ano para as receita", 'gh:videos-5000-d/7715548787787320582', '2026-12-31T14:31:00.000Z', true, true],
  ['p_cat_20261231_k2263', 'scorpesportes', "Tá na hora de apertar o cinto no São Paulo? No a banc", 'gh:videos-5000-d/7724399172312485128', '2026-12-31T14:30:00.000Z', true, true],
  ['p_cat_20261231_k2264', 'scorpgames', "Minha vida nós próximos 3 anos", 'gh:videos-5000-d/7587219555387182357', '2026-12-31T14:29:00.000Z', true, true],
  ['p_cat_20261231_k2265', 'scorpnoticias', "Um incêndio atingiu uma comunidade na Rua Rio Duas Barras, na Vila Pr", 'gh:videos-5000-d/7725266676157041940', '2026-12-31T14:28:00.000Z', true, true],
  ['p_cat_20261231_k2266', 'scorpculinaria', "publi PÃO DE MEL DE TRAVESSA esse pão de mel cheio de especiarias e", 'gh:videos-5000-d/7716954042370428161', '2026-12-31T14:27:00.000Z', true, true],
  ['p_cat_20261231_k2267', 'scorpesportes', "Essas foram as palavras de Diógenes após estrear pelo Santos, em 2024", 'gh:videos-5000-d/7725187036361133319', '2026-12-31T14:26:00.000Z', true, true],
  ['p_cat_20261231_k2268', 'scorpgames', "Família, o evento do Naruto voltou pro Free Fire! Agora com a Invasão", 'gh:videos-5000-d/7689610753380306183', '2026-12-31T14:25:00.000Z', true, true],
  ['p_cat_20261231_k2269', 'scorpnoticias', "ONDA DE CALOR EM SANTA CATARINA Um Papai Noel que participa da progra", 'gh:videos-5000-d/7722988183192866049', '2026-12-31T14:24:00.000Z', true, true],
  ['p_cat_20261231_k2270', 'scorpviagens', "Quer economizar na sua próxima viagem? Então a época do ano faz t", 'gh:videos-5000-d/7656550765439339797', '2026-12-31T14:23:00.000Z', true, true],
  ['p_cat_20261231_k2271', 'scorpcinema', "essa é pra quem disse que não pode ter hot mom na Cidade de Deus serv", 'gh:videos-5000-d/7717288397106203956', '2026-12-31T14:22:00.000Z', true, true],
  ['p_cat_20261231_k2272', 'scorpculinaria', "Torta cookie gigante recheada com “nutella” sem leite, sem lactose", 'gh:videos-5000-d/7688129010089364743', '2026-12-31T14:21:00.000Z', true, true],
  ['p_cat_20261231_k2273', 'scorpesportes', "A MELHOR COMEMORAÇÃO DA LIBERTADORES? Simplesmente 'El Tanque', do", 'gh:videos-5000-d/7724435561620000006', '2026-12-31T14:20:00.000Z', true, true],
  ['p_cat_20261231_k2274', 'scorpnoticias', "Estudantes e manifestantes entraram em confronto com a polícia nas pr", 'gh:videos-5000-d/7725182852853222677', '2026-12-31T14:19:00.000Z', true, true],
  ['p_cat_20261231_k2275', 'scorpviagens', "O MSC World Asia é aquele navio de tirar o fôlego. Já imaginou conh", 'gh:videos-5000-d/7718796291744075014', '2026-12-31T14:18:00.000Z', true, true],
  ['p_cat_20261231_k2276', 'scorpculinaria', "BOLO DE CENOURA DE VÓ uma receita de bolinho caseiro bem fofinho", 'gh:videos-5000-d/7666846862137117959', '2026-12-31T14:17:00.000Z', true, true],
  ['p_cat_20261231_k2277', 'scorpesportes', "JOÃO PEDRO ABRIU O JOGO! O atacante relembrou como foi ficar de fora", 'gh:videos-5000-d/7725249002962160897', '2026-12-31T14:16:00.000Z', true, true],
  ['p_cat_20261231_k2278', 'scorpgames', "POV: você acabou de entender por que perdeu todas as partidas até hoj", 'gh:videos-5000-d/7619837422330842388', '2026-12-31T14:15:00.000Z', true, true],
  ['p_cat_20261231_k2279', 'scorpnoticias', "GT Nolyn Pepper Sari, the only red sneakers you need in your", 'gh:videos-5000-d/7692085533127757088', '2026-12-31T14:14:00.000Z', true, true],
  ['p_cat_20261231_k2280', 'scorpviagens', "O RESORT ALL INCLUSIVE MAIS IMPRESSIONANTE QUE JÁ VIMOS. E olha q", 'gh:videos-5000-d/7679964010430696724', '2026-12-31T14:13:00.000Z', true, true],
  ['p_cat_20261231_k2281', 'scorpcinema', "Lisan al-Gaib", 'gh:videos-5000-d/7719548162884816146', '2026-12-31T14:12:00.000Z', true, true],
  ['p_cat_20261231_k2282', 'scorpculinaria', "Conserva de rabanete Uma das minhas conservas favoritas! O cheiro n", 'gh:videos-5000-d/7712883811108850965', '2026-12-31T14:11:00.000Z', true, true],
  ['p_cat_20261231_k2283', 'scorpesportes', "Real Madrid 2016/17 Real Madrid 2017/18", 'gh:videos-5000-d/7724748814631931143', '2026-12-31T14:10:00.000Z', true, true],
  ['p_cat_20261231_k2284', 'scorpgames', "sai da live", 'gh:videos-5000-d/7588662839985081620', '2026-12-31T14:09:00.000Z', true, true],
  ['p_cat_20261231_k2285', 'scorpnoticias', "Uma mulher foi flagrada limpando a parte externa da janela de um edif", 'gh:videos-5000-d/7725189351096732948', '2026-12-31T14:08:00.000Z', true, true],
  ['p_cat_20261231_k2286', 'scorpviagens', "A gente achou que San Andrés era o destino do Caribe mais barato que", 'gh:videos-5000-d/7627841632842435861', '2026-12-31T14:07:00.000Z', true, true],
  ['p_cat_20261231_k2287', 'scorpcinema', "MEME ATUALIZADO COM SUCESSO! Lembra do Stan Lee de fone de ouvido n", 'gh:videos-5000-d/7724439777486834964', '2026-12-31T14:06:00.000Z', true, true],
  ['p_cat_20261231_k2288', 'scorpesportes', "Equipes de resgate retomam buscas pelo goleiro Diógenes, que está des", 'gh:videos-5000-d/7725057258291219732', '2026-12-31T14:05:00.000Z', true, true],
  ['p_cat_20261231_k2289', 'scorpnoticias', "Pavinatto: 'O no é maior do que o formal'", 'gh:videos-5000-d/7725269068495850773', '2026-12-31T14:04:00.000Z', true, true],
  ['p_cat_20261231_k2290', 'scorpviagens', "representando 99% dos brasileiros que fariam isso ao chegar no Salar", 'gh:videos-5000-d/7612256443097648404', '2026-12-31T14:03:00.000Z', true, true],
  ['p_cat_20261231_k2291', 'scorpcinema', "Nem em Jumanji dá pra escapar das broncas de mãe", 'gh:videos-5000-d/7720873700869868801', '2026-12-31T14:02:00.000Z', true, true],
  ['p_cat_20261231_k2292', 'scorpculinaria', "Já tenho meu top 3 da nova temporada do corrida das blogueiras", 'gh:videos-5000-d/7701822789803724053', '2026-12-31T14:01:00.000Z', true, true],
  ['p_cat_20261231_k2293', 'scorpesportes', "ÀS VEZES, PRA EVOLUIR, É PRECISO VOLTAR AO BÁSICO! Muito antes das", 'gh:videos-5000-d/7724753400339991829', '2026-12-31T14:00:00.000Z', true, true],
  ['p_cat_20261231_k2294', 'scorpgames', "esse dia meti o loco kkkkkk", 'gh:videos-5000-d/7595662641532636437', '2026-12-31T13:59:00.000Z', true, true],
  ['p_cat_20261231_k2295', 'scorpnoticias', "Which VEJA x Magliano are you going for?", 'gh:videos-5000-d/7691325699491122465', '2026-12-31T13:58:00.000Z', true, true],
  ['p_cat_20261231_k2296', 'scorpviagens', "Esse país fica colado em Dubai e quase nenhum brasileiro vem pra cá", 'gh:videos-5000-d/7714100920501423381', '2026-12-31T13:57:00.000Z', true, true],
  ['p_cat_20261231_k2297', 'scorpcinema', "Minha inspiração pra 2027 são ELAS! A 3ª temporada de estr", 'gh:videos-5000-d/7724787522861026561', '2026-12-31T13:56:00.000Z', true, true],
  ['p_cat_20261231_k2298', 'scorpculinaria', "O *melhor* pão de banana de todos e ele é sem leite, sem lactose e", 'gh:videos-5000-d/7678727680203738375', '2026-12-31T13:55:00.000Z', true, true],
  ['p_cat_20261231_k2299', 'scorpesportes', "O dia em que Hulk marcou dois golaços de falta contra o Palmeiras", 'gh:videos-5000-d/7724163636960251142', '2026-12-31T13:54:00.000Z', true, true],
  ['p_cat_20261231_k2300', 'scorpgames', "Chega de sentir dor nas costas durante o jogo, tropa! . O Mês do Cons", 'gh:videos-5000-d/7615766011408682258', '2026-12-31T13:53:00.000Z', true, true],
  ['p_cat_20261231_k2301', 'scorpnoticias', "Imagens mostram os estragos provocados pelo ataque dos Estados Unidos", 'gh:videos-5000-d/7724406830780255508', '2026-12-31T13:52:00.000Z', true, true],
  ['p_cat_20261231_k2302', 'scorpviagens', "CHEGA de PAGAR CARO na LENTE dos seus ÓCULOS! A Dr. Lentes prometeu e", 'gh:videos-5000-d/7621881254278892820', '2026-12-31T13:51:00.000Z', true, true],
  ['p_cat_20261231_k2303', 'scorpcinema', "O ÚLTIMO ENCONTRO! Quem está pronto? Jumanji: Mundo Real, em 7 de", 'gh:videos-5000-d/7720379619970403605', '2026-12-31T13:50:00.000Z', true, true],
  ['p_cat_20261231_k2304', 'scorpculinaria', "Minha cor quente natural", 'gh:videos-5000-d/7713027112424197396', '2026-12-31T13:49:00.000Z', true, true],
  ['p_cat_20261231_k2305', 'scorpesportes', "Jérémy Doku tentando jantar! Crédito", 'gh:videos-5000-d/7724826011019463988', '2026-12-31T13:48:00.000Z', true, true],
  ['p_cat_20261231_k2306', 'scorpgames', "Live, pressão, partida atrás de partida o pai precisava de uma cadei", 'gh:videos-5000-d/7641738666292808967', '2026-12-31T13:47:00.000Z', true, true],
  ['p_cat_20261231_k2307', 'scorpnoticias', "A China superou, pela primeira vez, a marca de 200 bilhões de", 'gh:videos-5000-d/7722124509117025557', '2026-12-31T13:46:00.000Z', true, true],
  ['p_cat_20261231_k2308', 'scorpviagens', "QUE SONHO Eu não tenho palavras para expressar o que eu vivi aqui n", 'gh:videos-5000-d/7617207077907303700', '2026-12-31T13:45:00.000Z', true, true],
  ['p_cat_20261231_k2309', 'scorpcinema', "O natal chegou mais cedo aqui em casa e por aí? Baixe o app da SH", 'gh:videos-5000-d/7704187097975917825', '2026-12-31T13:44:00.000Z', true, true],
  ['p_cat_20261231_k2310', 'scorpculinaria', "Porta panetone", 'gh:videos-5000-d/7714875267503705365', '2026-12-31T13:43:00.000Z', true, true],
  ['p_cat_20261231_k2311', 'scorpesportes', "O mlk driblou todo mundo e ainda meteu um golaço no ângulo, pqp!", 'gh:videos-5000-d/7724723624925531412', '2026-12-31T13:42:00.000Z', true, true],
  ['p_cat_20261231_k2312', 'scorpgames', "Set do Paulo", 'gh:videos-5000-d/7688094364509211925', '2026-12-31T13:41:00.000Z', true, true],
  ['p_cat_20261231_k2313', 'scorpnoticias', "VEJA x Magliano Panenka PW26", 'gh:videos-5000-d/7689904111155809569', '2026-12-31T13:40:00.000Z', true, true],
  ['p_cat_20261231_k2314', 'scorpviagens', "Já imaginou acordar com uma cachoeira gigante bem na janela do seu ho", 'gh:videos-5000-d/7708977436297317638', '2026-12-31T13:39:00.000Z', true, true],
  ['p_cat_20261231_k2315', 'scorpcinema', "Finalmente uma disputa em Cidade de Deus na qual eu aceito um empate", 'gh:videos-5000-d/7720720943647100166', '2026-12-31T13:38:00.000Z', true, true],
  ['p_cat_20261231_k2316', 'scorpculinaria', "SHEIN Home Aproveite ofertas imperdíveis da Black Friday da SHEI", 'gh:videos-5000-d/7712177177269177620', '2026-12-31T13:37:00.000Z', true, true],
  ['p_cat_20261231_k2317', 'scorpgames', "Comprou onde CaioX?", 'gh:videos-5000-d/7654326942786686238', '2026-12-31T13:36:00.000Z', true, true],
  ['p_cat_20261231_k2318', 'scorpnoticias', "'O mundo precisa de paz' Cristiano Ronaldo pediu a líderes", 'gh:videos-5000-d/7724753258115534103', '2026-12-31T13:35:00.000Z', true, true],
  ['p_cat_20261231_k2319', 'scorpviagens', "Os gritos dele fizeram várias pessoas desistirem de fazer e você", 'gh:videos-5000-d/7635648618338307348', '2026-12-31T13:34:00.000Z', true, true],
  ['p_cat_20261231_k2320', 'scorpcinema', "É só buscar SHEINCCXP no app da SHEIN e usar o cupom SHEINCCXP para g", 'gh:videos-5000-d/7716216175645953286', '2026-12-31T13:33:00.000Z', true, true],
  ['p_cat_20261231_k2321', 'scorpculinaria', "Já pensou em preparar aquele almoço de domingo e ainda conc", 'gh:videos-5000-d/7709974219622321429', '2026-12-31T13:32:00.000Z', true, true],
  ['p_cat_20261231_k2322', 'scorpgames', "ele nem viu kkkkkkk", 'gh:videos-5000-d/7648346553458904351', '2026-12-31T13:31:00.000Z', true, true],
  ['p_cat_20261231_k2323', 'scorpviagens', "Parece IA mas essa árvore só existe e só tem aqui leia a legenda!", 'gh:videos-5000-d/7711777212583693589', '2026-12-31T13:30:00.000Z', true, true],
  ['p_cat_20261231_k2324', 'scorpcinema', "Mulheres axéricas", 'gh:videos-5000-d/7718261791197007124', '2026-12-31T13:29:00.000Z', true, true],
  ['p_cat_20261231_k2325', 'scorpculinaria', "Publi | Para você ou para presentear, a Kopenhagen tem o Melhor Pedaç", 'gh:videos-5000-d/7716673459308350740', '2026-12-31T13:28:00.000Z', true, true],
  ['p_cat_20261231_k2326', 'scorpesportes', "Paddy Pimblett provocou Ilia Topuria no palco do World Sports Summit!", 'gh:videos-5000-d/7724790448245509397', '2026-12-31T13:27:00.000Z', true, true],
  ['p_cat_20261231_k2327', 'scorpgames', "melhor não falar nada kkkk", 'gh:videos-5000-d/7712589377997786369', '2026-12-31T13:26:00.000Z', true, true],
  ['p_cat_20261231_k2328', 'scorpnoticias', "Our VEJA store selection Rua da Boavista 81B, 1200-178 Lisboa", 'gh:videos-5000-d/7703978752421760289', '2026-12-31T13:25:00.000Z', true, true],
  ['p_cat_20261231_k2329', 'scorpviagens', "Depois de conhecer a maioria dos estados brasileiros, esse foi o noss", 'gh:videos-5000-d/7609332309107510548', '2026-12-31T13:24:00.000Z', true, true],
  ['p_cat_20261231_k2330', 'scorpcinema', "graviduxas sempre no topo! trabalho lindo", 'gh:videos-5000-d/7718103981750340872', '2026-12-31T13:23:00.000Z', true, true],
  ['p_cat_20261231_k2331', 'scorpculinaria', "publi TORTA DE NOZES NATALINA com creme de DOCE DE’LEITE’, base cro", 'gh:videos-5000-d/7721031586715618578', '2026-12-31T13:22:00.000Z', true, true],
  ['p_cat_20261231_k2332', 'scorpesportes', "Cristiano Ronaldo ALWAYS! 7⃣ : Real Madrid TV", 'gh:videos-5000-d/7724902786177027329', '2026-12-31T13:21:00.000Z', true, true],
  ['p_cat_20261231_k2333', 'scorpgames', "20k nessa brincadeira", 'gh:videos-5000-d/7582970045345647893', '2026-12-31T13:20:00.000Z', true, true],
  ['p_cat_20261231_k2334', 'scorpnoticias', "SEM PRESSÃO - Técnico do sub-17 do Cruzeiro, Wendel Silva destaca o p", 'gh:videos-5000-d/7724888206461734151', '2026-12-31T13:19:00.000Z', true, true],
  ['p_cat_20261231_k2335', 'scorpviagens', "99,99% das pessoas nunca irão pra essa ilha leia a legenda Estou", 'gh:videos-5000-d/7713315046176181525', '2026-12-31T13:18:00.000Z', true, true],
  ['p_cat_20261231_k2336', 'scorpcinema', "Accio trailer", 'gh:videos-5000-d/7716593466293210388', '2026-12-31T13:17:00.000Z', true, true],
  ['p_cat_20261231_k2337', 'scorpesportes', "QUAIS SÃO OS OBJETIVOS DO SÃO PAULO PARA 2027? O elenco do São Pa", 'gh:videos-5000-d/7724402906358664469', '2026-12-31T13:16:00.000Z', true, true],
  ['p_cat_20261231_k2338', 'scorpgames', "kkkkkkkkk essa live foi o hype", 'gh:videos-5000-d/7647680273819192584', '2026-12-31T13:15:00.000Z', true, true],
  ['p_cat_20261231_k2339', 'scorpnoticias', "VEJA Madrid: C. del Barquillo, 44, Centro, 28004 Madrid", 'gh:videos-5000-d/7698386985248886049', '2026-12-31T13:14:00.000Z', true, true],
  ['p_cat_20261231_k2340', 'scorpviagens', "CHEGUEI NO FIM DO MUNDO Eu nem acredito que chegou a hora de conhe", 'gh:videos-5000-d/7662154230689565973', '2026-12-31T13:13:00.000Z', true, true],
  ['p_cat_20261231_k2341', 'scorpcinema', "Eu tô devastada Bridgerton", 'gh:videos-5000-d/7613763036083506433', '2026-12-31T13:12:00.000Z', true, true],
  ['p_cat_20261231_k2342', 'scorpculinaria', "Uma belezura", 'gh:videos-5000-d/7715898897499032853', '2026-12-31T13:11:00.000Z', true, true],
  ['p_cat_20261231_k2343', 'scorpesportes', "REVERENCIADO Zico deixa o campo no Jogo das Estrelas muito aplaudid", 'gh:videos-5000-d/7724123519591730484', '2026-12-31T13:10:00.000Z', true, true],
  ['p_cat_20261231_k2344', 'scorpgames', "vai dar red", 'gh:videos-5000-d/7649182604586929438', '2026-12-31T13:09:00.000Z', true, true],
  ['p_cat_20261231_k2345', 'scorpviagens', "durante o dia: lixão da dona Lucinda durante a noite: o luxuos", 'gh:videos-5000-d/7638997348722445575', '2026-12-31T13:08:00.000Z', true, true],
  ['p_cat_20261231_k2346', 'scorpcinema', "“Eles mexerem com o cara errado” O especialista", 'gh:videos-5000-d/7618217777769368849', '2026-12-31T13:07:00.000Z', true, true],
  ['p_cat_20261231_k2347', 'scorpculinaria', "Esse macacão é perfeito, modela muito o corpo , lindo", 'gh:videos-5000-d/7713756520449625364', '2026-12-31T13:06:00.000Z', true, true],
  ['p_cat_20261231_k2348', 'scorpesportes', "Cristiano Ronaldo & Georgina", 'gh:videos-5000-d/7724788056166796545', '2026-12-31T13:05:00.000Z', true, true],
  ['p_cat_20261231_k2349', 'scorpgames', "Como que defende?", 'gh:videos-5000-d/7664398305484344607', '2026-12-31T13:04:00.000Z', true, true],
  ['p_cat_20261231_k2350', 'scorpnoticias', "Carreata e buzinaços Cubano-americanos foram às ruas de Little", 'gh:videos-5000-d/7724362745335778582', '2026-12-31T13:03:00.000Z', true, true],
  ['p_cat_20261231_k2351', 'scorpbrasil', "Quando peso for demais, pode dividir comigo em um oferecimento phl", 'gh:videos-5000-d/7709482518663171336', '2026-12-31T13:02:00.000Z', true, true],
  ['p_cat_20261231_k2352', 'scorpmusica', "L7nnon no som que tá bombando", 'gh:videos-5000-d/7707382652642331925', '2026-12-31T13:01:00.000Z', true, true],
  ['p_cat_20261231_k2353', 'scorppodcasts', "Luquet4 foi com a camisa com avatar de campeão!!", 'gh:videos-5000-d/7722563278576061702', '2026-12-31T13:00:00.000Z', true, true],
  ['p_cat_20261231_k2354', 'scorpmusica', "Que esse feitiço dure pra sempre", 'gh:videos-5000-e/7719195032154017032', '2026-12-31T12:59:00.000Z', true, true],
  ['p_cat_20261231_k2355', 'scorpbrasil', "Numa praia do nordeste️", 'gh:videos-5000-e/7725143460382035208', '2026-12-31T12:58:00.000Z', true, true],
  ['p_cat_20261231_k2356', 'scorpmusica', "Xand Avião arrasando no palco", 'gh:videos-5000-e/7720256235626319122', '2026-12-31T12:57:00.000Z', true, true],
  ['p_cat_20261231_k2357', 'scorpbrasil', "Foi mágico! belo horizonte", 'gh:videos-5000-e/7712572105975516437', '2026-12-31T12:56:00.000Z', true, true],
  ['p_cat_20261231_k2358', 'scorpmusica', "Zé Vaqueiro no som que tá bombando", 'gh:videos-5000-e/7692169151598562568', '2026-12-31T12:55:00.000Z', true, true],
  ['p_cat_20261231_k2359', 'scorpmemes', "Felca no momento", 'gh:videos-5000-e/7481115587540684087', '2026-12-31T12:54:00.000Z', true, true],
  ['p_cat_20261231_k2360', 'scorpbrasil', "Free da campeã, levinsk emocionada entregando tudo, tal qual o ifood", 'gh:videos-5000-e/7709481561451760903', '2026-12-31T12:53:00.000Z', true, true],
  ['p_cat_20261231_k2361', 'scorpmusica', "Gloria Groove no som que tá bombando", 'gh:videos-5000-e/7713301673799683349', '2026-12-31T12:52:00.000Z', true, true],
  ['p_cat_20261231_k2362', 'scorpmemes', "Humor brasileiro sem filtro", 'gh:videos-5000-e/7644385769989082375', '2026-12-31T12:51:00.000Z', true, true],
  ['p_cat_20261231_k2363', 'scorpesportes', "World's smallest diving platform", 'gh:videos-5000-e/7719266165545110806', '2026-12-31T12:50:00.000Z', true, true],
  ['p_cat_20261231_k2364', 'scorpesportes', "First, TKO a top prospect. Second, celebrate with Cristiano Ronaldo", 'gh:videos-5000-e/7715926702311951629', '2026-12-31T12:49:00.000Z', true, true],
  ['p_cat_20261231_k2365', 'scorpesportes', "Vamos pra Olimpíadaaaaaaaaa!", 'gh:videos-5000-e/7389056614789106950', '2026-12-31T12:48:00.000Z', true, true],
  ['p_cat_20261231_k2366', 'scorpesportes', "A final é questão de honra. O gol é meu. É meu. O gol do título é me", 'gh:videos-5000-e/7704391892078775559', '2026-12-31T12:47:00.000Z', true, true],
  ['p_cat_20261231_k2367', 'scorpesportes', "A Praça, Pep, Gil, Miteiro e o Poeta! Um ilustre e verdadeiro chame g", 'gh:videos-5000-e/7710421277697215764', '2026-12-31T12:46:00.000Z', true, true],
  ['p_cat_20261231_k2368', 'scorpesportes', "Até mesmo o meu xerife se entregou para a Que conta é essa, M", 'gh:videos-5000-e/7641757925207264530', '2026-12-31T12:45:00.000Z', true, true],
  ['p_cat_20261231_k2369', 'scorpesportes', "É, Romário, a gente te entende. A ilha realmente é diferenciada! D", 'gh:videos-5000-e/7655842032295922962', '2026-12-31T12:44:00.000Z', true, true],
  ['p_cat_20261231_k2370', 'scorpesportes', "Todo mundo ama o Pato", 'gh:videos-5000-e/7699956845905054984', '2026-12-31T12:43:00.000Z', true, true],
  ['p_cat_20261231_k2371', 'scorpesportes', "Passando o Natal no Brasil com a família, o piloto da Audi, Gabri", 'gh:videos-5000-e/7723309327955594516', '2026-12-31T12:42:00.000Z', true, true],
  ['p_cat_20261231_k2372', 'scorpesportes', "BRINCADEIRA DE NATAL: BOLICHE HUMANO! Sergio Ramos era especialist", 'gh:videos-5000-e/7723686388503170324', '2026-12-31T12:41:00.000Z', true, true],
  ['p_cat_20261231_k2373', 'scorpesportes', "POR FAVOR, PAREM COM A GUERRA!” ‍ Cristiano Ronaldo aproveitou o", 'gh:videos-5000-e/7724434050068352262', '2026-12-31T12:40:00.000Z', true, true],
  ['p_cat_20261231_k2374', 'scorpesportes', "Uniforme bonitão em pleno horário nobre!", 'gh:videos-5000-e/7717845127108119826', '2026-12-31T12:39:00.000Z', true, true],
  ['p_cat_20261231_k2375', 'scorpesportes', "How did Medina do that?!", 'gh:videos-5000-e/7691079461587979551', '2026-12-31T12:38:00.000Z', true, true],
  ['p_cat_20261231_k2376', 'scorpesportes', "We were not ready for the POV to look like THAT ‍", 'gh:videos-5000-e/7719529859516583190', '2026-12-31T12:37:00.000Z', true, true],
  ['p_cat_20261231_k2377', 'scorpesportes', "Vibes are high at lightweight", 'gh:videos-5000-e/7717081678165986590', '2026-12-31T12:36:00.000Z', true, true],
  ['p_cat_20261231_k2378', 'scorpesportes', "𝐀𝐂𝐑𝐄𝐃𝐈𝐓𝐀! 34 a 9 para o Brasil no quarto período contra os EUA, se", 'gh:videos-5000-e/7544544250034130182', '2026-12-31T12:35:00.000Z', true, true],
  ['p_cat_20261231_k2379', 'scorpesportes', "Dia do ídolo e aniversariante no CT Carlos Castilho!", 'gh:videos-5000-e/7691434813709962517', '2026-12-31T12:34:00.000Z', true, true],
  ['p_cat_20261231_k2380', 'scorpesportes', "Visita às obras do CFA! Pep Guardiola também marcou presença no loc", 'gh:videos-5000-e/7710385897644084481', '2026-12-31T12:33:00.000Z', true, true],
  ['p_cat_20261231_k2381', 'scorpesportes', "Ele fez de novo", 'gh:videos-5000-e/7674956460866292999', '2026-12-31T12:32:00.000Z', true, true],
  ['p_cat_20261231_k2382', 'scorpesportes', "NO AUGE... Em entrevista exclusiva à ESPN, Patrick de Paula revelou", 'gh:videos-5000-e/7724455173682154758', '2026-12-31T12:31:00.000Z', true, true],
  ['p_cat_20261231_k2383', 'scorpesportes', "YURI ALBERTO NO PALMEIRAS? Depois do atacante sair do Corinthians,", 'gh:videos-5000-e/7724093063693356309', '2026-12-31T12:30:00.000Z', true, true],
  ['p_cat_20261231_k2384', 'scorpesportes', "Best ride ever in a surfing competition?", 'gh:videos-5000-e/7692551763378965791', '2026-12-31T12:29:00.000Z', true, true],
  ['p_cat_20261231_k2385', 'scorpesportes', "Vibes shoes ‍ : Parks Bonifay", 'gh:videos-5000-e/7715031481227169046', '2026-12-31T12:28:00.000Z', true, true],
  ['p_cat_20261231_k2386', 'scorpesportes', "How many maneuevers did you count? Quantas manobras vocês contara", 'gh:videos-5000-e/7393102090534653230', '2026-12-31T12:27:00.000Z', true, true],
  ['p_cat_20261231_k2387', 'scorpesportes', "Que som é esse? Cardoso", 'gh:videos-5000-e/7616487919162772752', '2026-12-31T12:26:00.000Z', true, true],
  ['p_cat_20261231_k2388', 'scorpesportes', "Não podia ser diferente, Monstro… O Melhor Zagueiro da História do F", 'gh:videos-5000-e/7712979268162178312', '2026-12-31T12:25:00.000Z', true, true],
  ['p_cat_20261231_k2389', 'scorpesportes', "Trajado de Bahêa, Guardiola já chegou à Fonte e bateu uma resenha c", 'gh:videos-5000-e/7710717282510507284', '2026-12-31T12:24:00.000Z', true, true],
  ['p_cat_20261231_k2390', 'scorpesportes', "Goleada colorada no beira-rio!", 'gh:videos-5000-e/7700386404827680007', '2026-12-31T12:23:00.000Z', true, true],
  ['p_cat_20261231_k2391', 'scorpesportes', "Dizem por aí", 'gh:videos-5000-e/7609446111278943495', '2026-12-31T12:22:00.000Z', true, true],
  ['p_cat_20261231_k2392', 'scorpesportes', "Fizemos de novo. : / EC Vitória", 'gh:videos-5000-e/7671143480160308498', '2026-12-31T12:21:00.000Z', true, true],
  ['p_cat_20261231_k2393', 'scorpesportes', "The local hero has arrived!", 'gh:videos-5000-e/7703322009467407646', '2026-12-31T12:20:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 28 shortsOnly.
const CATEGORY_SEED_POSTS_39 = [
  ['p_cat_20261231_k2394', 'scorpmusica', "Pacaraca", 'gh:videos-5000-e/6690881753193647366', '2026-12-31T15:06:00.000Z', true, true],
  ['p_cat_20261231_k2395', 'scorpbrasil', "é o meu jeitinho amor", 'gh:videos-5000-e/7462490720851463430', '2026-12-31T15:05:00.000Z', true, true],
  ['p_cat_20261231_k2396', 'scorpculinaria', "Se a sua Air Fryer tá daquele jeito, relaxa ! A espuma milagrosa de", 'gh:videos-5000-e/7483675400372014391', '2026-12-31T15:04:00.000Z', true, true],
  ['p_cat_20261231_k2397', 'scorpviagens', "a lógica da minha mãe", 'gh:videos-5000-e/7491818816616353030', '2026-12-31T15:03:00.000Z', true, true],
  ['p_cat_20261231_k2398', 'scorpcinema', "Mãeeee, olha eu com o ! Fui convidado pra divulgar o novo filme que estreia dia 02 de", 'gh:videos-5000-e/7521897422604242183', '2026-12-31T15:02:00.000Z', true, true],
  ['p_cat_20261231_k2399', 'scorpmemes', "Toda cidade tem né kkk", 'gh:videos-5000-e/7543647005424241925', '2026-12-31T15:01:00.000Z', true, true],
  ['p_cat_20261231_k2400', 'scorpbrasil', "“Ei amigo me dá um toque aqui” O toque:", 'gh:videos-5000-e/7567436167482821896', '2026-12-31T15:00:00.000Z', true, true],
  ['p_cat_20261231_k2401', 'scorpbrasil', "As vezes eu só quero refletir", 'gh:videos-5000-e/7605976498331323669', '2026-12-31T14:59:00.000Z', true, true],
  ['p_cat_20261231_k2402', 'scorpmusica', "deixe ela com o show dela", 'gh:videos-5000-e/7629519486223256853', '2026-12-31T14:58:00.000Z', true, true],
  ['p_cat_20261231_k2403', 'scorpculinaria', "Bica tá com tempo", 'gh:videos-5000-e/7669975644381416725', '2026-12-31T14:57:00.000Z', true, true],
  ['p_cat_20261231_k2404', 'scorpmemes', "Indo no açougue comprar cupim em 2027 kkk", 'gh:videos-5000-e/7714479200933104917', '2026-12-31T14:56:00.000Z', true, true],
  ['p_cat_20261231_k2405', 'scorpmemes', "Obrigada meu Deus seja padrinho!", 'gh:videos-5000-e/7715216546410401044', '2026-12-31T14:55:00.000Z', true, true],
  ['p_cat_20261231_k2406', 'scorpesportes', "Não existe mais amor", 'gh:videos-5000-e/7720508909609422088', '2026-12-31T14:54:00.000Z', true, true],
  ['p_cat_20261231_k2407', 'scorppodcasts', "ELE NÃO MERECEU O PÓDIO. O ex piloto de Fórmula 1, Felipe", 'gh:videos-5000-e/7706215401490795783', '2026-12-31T14:53:00.000Z', true, true],
  ['p_cat_20261231_k2408', 'scorpmusica', "É de menina", 'gh:videos-5000-e/7719692913847864583', '2026-12-31T14:52:00.000Z', true, true],
  ['p_cat_20261231_k2409', 'scorpmusica', "Domingo no R", 'gh:videos-5000-e/7716408963255815445', '2026-12-31T14:51:00.000Z', true, true],
  ['p_cat_20261231_k2410', 'scorpbrasil', "Bom Diaaaaa!!!", 'gh:videos-5000-e/7714397746500865298', '2026-12-31T14:50:00.000Z', true, true],
  ['p_cat_20261231_k2411', 'scorpmusica', "Obrigado deus pela oportunidade obrigado fãs ️️", 'gh:videos-5000-e/7718928476966784262', '2026-12-31T14:49:00.000Z', true, true],
  ['p_cat_20261231_k2412', 'scorpmusica', "Pelas parte onde nós é cria", 'gh:videos-5000-e/7713387614392306951', '2026-12-31T14:48:00.000Z', true, true],
  ['p_cat_20261231_k2413', 'scorpmemes', "Humor pra rir sem parar", 'gh:videos-5000-e/7652232454610210068', '2026-12-31T14:47:00.000Z', true, true],
  ['p_cat_20261231_k2414', 'scorpmusica', "Quem concorda respira ‍", 'gh:videos-5000-e/7724041289792081160', '2026-12-31T14:46:00.000Z', true, true],
  ['p_cat_20261231_k2415', 'scorpmusica', "La cruzzzzzz pode me morder", 'gh:videos-5000-e/7687227476954598677', '2026-12-31T14:45:00.000Z', true, true],
  ['p_cat_20261231_k2416', 'scorppodcasts', "O cancelamento dura só 3 dias?", 'gh:videos-5000-e/7697441434298780929', '2026-12-31T14:44:00.000Z', true, true],
  ['p_cat_20261231_k2417', 'scorpmusica', "ALONEEEEEEEE", 'gh:videos-5000-e/7712135125806484757', '2026-12-31T14:43:00.000Z', true, true],
  ['p_cat_20261231_k2418', 'scorpbrasil', "Como responde uma rima dessa?", 'gh:videos-5000-e/7516231583141989637', '2026-12-31T14:42:00.000Z', true, true],
  ['p_cat_20261231_k2419', 'scorpmusica', "RESENHA 085", 'gh:videos-5000-e/7719829695428054290', '2026-12-31T14:41:00.000Z', true, true],
  ['p_cat_20261231_k2420', 'scorppodcasts', "Corte de podcast que tá bombando", 'gh:videos-5000-e/7686274000200256775', '2026-12-31T14:40:00.000Z', true],
  ['p_cat_20261231_k2421', 'scorpmusica', "Creusa quebrando tudo na praiaaaa", 'gh:videos-5000-e/7723688878011436296', '2026-12-31T14:39:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 19 shortsOnly.
const CATEGORY_SEED_POSTS_40 = [
  ['p_cat_20261231_k2422', 'scorpmemes', "Me confundi de tanta felicidaaaaaadeeee!! Pensei q era no popô! N", 'gh:videos-5000-e/7003808347526876422', '2026-12-31T15:17:00.000Z', true, true],
  ['p_cat_20261231_k2423', 'scorpmemes', "la aonde a coruja dorme", 'gh:videos-5000-e/7306248833036586245', '2026-12-31T15:16:00.000Z', true, true],
  ['p_cat_20261231_k2424', 'scorpgames', "38 milhões", 'gh:videos-5000-e/7485555072873614598', '2026-12-31T15:15:00.000Z', true, true],
  ['p_cat_20261231_k2425', 'scorpbrasil', "Geleinha no sol", 'gh:videos-5000-e/7552182670386597176', '2026-12-31T15:14:00.000Z', true, true],
  ['p_cat_20261231_k2426', 'scorpculinaria', "Me passa a receita amiga", 'gh:videos-5000-e/7605272186948996360', '2026-12-31T15:13:00.000Z', true, true],
  ['p_cat_20261231_k2427', 'scorpmemes', "Vou fazer um teste hoje, não é possível HAHAHAHHAHA Deus é muito P", 'gh:videos-5000-e/7617867477724318997', '2026-12-31T15:12:00.000Z', true, true],
  ['p_cat_20261231_k2428', 'scorpmemes', "o cara tem o produto lendário, faz tudo", 'gh:videos-5000-e/7629804146283138324', '2026-12-31T15:11:00.000Z', true, true],
  ['p_cat_20261231_k2429', 'scorpmemes', "então tá haha", 'gh:videos-5000-e/7632380223094328597', '2026-12-31T15:10:00.000Z', true, true],
  ['p_cat_20261231_k2430', 'scorpbrasil', "claramente eu passo despecebido porque tenho O FACE CARD", 'gh:videos-5000-e/7638743172385918228', '2026-12-31T15:09:00.000Z', true, true],
  ['p_cat_20261231_k2431', 'scorpmemes', "Vocês ignorando TODOS os sinais pq vcs são assim vey?", 'gh:videos-5000-e/7698508669981330695', '2026-12-31T15:08:00.000Z', true, true],
  ['p_cat_20261231_k2432', 'scorpmemes', "a pobi só sabe fatos históricos", 'gh:videos-5000-e/7702888831158111495', '2026-12-31T15:07:00.000Z', true, true],
  ['p_cat_20261231_k2433', 'scorpbrasil', "barcelos", 'gh:videos-5000-e/7720230720655904020', '2026-12-31T15:06:00.000Z', true, true],
  ['p_cat_20261231_k2434', 'scorpculinaria', "Dó de cortar ou cairia de boca no peru? Nota de 0 a 10 pro resultado final!", 'gh:videos-5000-e/7720394592679398676', '2026-12-31T15:05:00.000Z', true, true],
  ['p_cat_20261231_k2435', 'scorpmusica', "Ana Castela cantando ao vivo", 'gh:videos-5000-e/7722146633735081223', '2026-12-31T15:04:00.000Z', true, true],
  ['p_cat_20261231_k2436', 'scorpmusica', "Ana Castela no ritmo do hit", 'gh:videos-5000-e/7721488153688902930', '2026-12-31T15:03:00.000Z', true, true],
  ['p_cat_20261231_k2437', 'scorppodcasts', "COMO VIRAR UM DETETIVE PARTICULAR A detetive Daniele, durante", 'gh:videos-5000-e/7706567093852015880', '2026-12-31T15:02:00.000Z', true, true],
  ['p_cat_20261231_k2438', 'scorpbrasil', "Novo mês. Novo ciclo chegando. Novo ano se aproximando. Gold and l", 'gh:videos-5000-e/7715110746492816646', '2026-12-31T15:01:00.000Z', true, true],
  ['p_cat_20261231_k2439', 'scorppodcasts', "Análise da Psique do Eleitorado e Resiliência Eleitoral de Lula No De", 'gh:videos-5000-e/7677660240225062152', '2026-12-31T15:00:00.000Z', true, true],
  ['p_cat_20261231_k2440', 'scorpbrasil', "Amanhã no YouTube as 18h!", 'gh:videos-5000-e/7703759075984772373', '2026-12-31T14:59:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 50 shortsOnly.
const CATEGORY_SEED_POSTS_41 = [
  ['p_cat_20261231_k2441', 'scorpmusica', "toda desconfiada kkk", 'gh:videos-5000-e/6989054628042165509', '2026-12-31T15:27:00.000Z', true, true],
  ['p_cat_20261231_k2442', 'scorpmemes', "•• 'AÊ THIAGO VENTURA' Kkkkkk", 'gh:videos-5000-e/7347507426012171522', '2026-12-31T15:26:00.000Z', true, true],
  ['p_cat_20261231_k2443', 'scorpgames', "Theophilo", 'gh:videos-5000-e/7393387275763141893', '2026-12-31T15:25:00.000Z', true, true],
  ['p_cat_20261231_k2444', 'scorpmemes', "A curiosa", 'gh:videos-5000-e/7445804550470077702', '2026-12-31T15:24:00.000Z', true, true],
  ['p_cat_20261231_k2445', 'scorpculinaria', "Pode curtir sem medo no The Town que CIF cuida da limpeza do seu tênis no festival P u b", 'gh:videos-5000-e/7550795722631712056', '2026-12-31T15:23:00.000Z', true, true],
  ['p_cat_20261231_k2446', 'scorpmemes', "Que calor é esse gente", 'gh:videos-5000-e/7589732168184761618', '2026-12-31T15:22:00.000Z', true, true],
  ['p_cat_20261231_k2447', 'scorpviagens', "quando o doidinho do centro conta sobre a vida dele", 'gh:videos-5000-e/7637635630020775185', '2026-12-31T15:21:00.000Z', true, true],
  ['p_cat_20261231_k2448', 'scorpbrasil', "BORA BRASILLLLLL", 'gh:videos-5000-e/7655096866912111893', '2026-12-31T15:20:00.000Z', true, true],
  ['p_cat_20261231_k2449', 'scorpbrasil', "Alemanha eliminada da copa do mundo pelo Paraguai haha", 'gh:videos-5000-e/7656981263059848469', '2026-12-31T15:19:00.000Z', true, true],
  ['p_cat_20261231_k2450', 'scorpculinaria', "Uma capanha Bica CORPORATIONS", 'gh:videos-5000-e/7659066073068997909', '2026-12-31T15:18:00.000Z', true, true],
  ['p_cat_20261231_k2451', 'scorpesportes', "Tem umas mina aí ?", 'gh:videos-5000-e/7678489328464432391', '2026-12-31T15:17:00.000Z', true, true],
  ['p_cat_20261231_k2452', 'scorpmemes', "carolina", 'gh:videos-5000-e/7699879382747335944', '2026-12-31T15:16:00.000Z', true, true],
  ['p_cat_20261231_k2453', 'scorpbrasil', "um marmanjo vestido de princesa kkkk", 'gh:videos-5000-e/7704366755182873863', '2026-12-31T15:15:00.000Z', true, true],
  ['p_cat_20261231_k2454', 'scorpmemes', "Do nada o prato kkkk", 'gh:videos-5000-e/7708857926865161492', '2026-12-31T15:14:00.000Z', true, true],
  ['p_cat_20261231_k2455', 'scorpmusica', "Bota pra Subir! Ouça “BUGGY” no Spotify", 'gh:videos-5000-e/7724893637955325192', '2026-12-31T15:13:00.000Z', true, true],
  ['p_cat_20261231_k2456', 'scorpmusica', "Tá bem pertim de sextar! Bora pro esquenta", 'gh:videos-5000-e/7717784560234204422', '2026-12-31T15:12:00.000Z', true, true],
  ['p_cat_20261231_k2457', 'scorpmusica', "IMPROVAVEL", 'gh:videos-5000-e/7688766114121256212', '2026-12-31T15:11:00.000Z', true],
  ['p_cat_20261231_k2458', 'scorpbrasil', "Hoje não é quinta-feira, mas vamos de TBT! No episódio passado de J", 'gh:videos-5000-e/7723988124728184071', '2026-12-31T15:10:00.000Z', true, true],
  ['p_cat_20261231_k2459', 'scorppodcasts', "Luquet4 ganhou um rolex de 115 mil reais!!", 'gh:videos-5000-e/7721924960456887573', '2026-12-31T15:09:00.000Z', true, true],
  ['p_cat_20261231_k2460', 'scorpbrasil', "Eu carregando a loja da FRAN no colo", 'gh:videos-5000-e/7719661547802479878', '2026-12-31T15:08:00.000Z', true, true],
  ['p_cat_20261231_k2461', 'scorppodcasts', "CAIRAM DOIS MIL CONTANEIRS NO MAR O jornalista Jor", 'gh:videos-5000-e/7705140361848573192', '2026-12-31T15:07:00.000Z', true, true],
  ['p_cat_20261231_k2462', 'scorpmemes', "Chibatada medonha", 'gh:videos-5000-e/6987049789162589446', '2026-12-31T15:06:00.000Z', true, true],
  ['p_cat_20261231_k2463', 'scorpbrasil', "Ta osso viu, viciada em dançar assim KAKAKA", 'gh:videos-5000-e/7581672164001172756', '2026-12-31T15:05:00.000Z', true, true],
  ['p_cat_20261231_k2464', 'scorpmemes', "Kkkkkkkk eu tô caído", 'gh:videos-5000-e/7597936448372837639', '2026-12-31T15:04:00.000Z', true, true],
  ['p_cat_20261231_k2465', 'scorpbrasil', "Finalmente meu feat com a Sangalo saiuu! Já ouviu Lugar Perfeito hoje?", 'gh:videos-5000-e/7446828338372480262', '2026-12-31T15:03:00.000Z', true, true],
  ['p_cat_20261231_k2466', 'scorpbrasil', "Se meu coração não parou ontem, ele não para nunca mais", 'gh:videos-5000-e/7449875978811149573', '2026-12-31T15:02:00.000Z', true, true],
  ['p_cat_20261231_k2467', 'scorpmemes', "Mais uma charada pra vocês", 'gh:videos-5000-e/7013781548528979205', '2026-12-31T15:01:00.000Z', true, true],
  ['p_cat_20261231_k2468', 'scorpmemes', "Namorar uma narcisista me adoeceu MUITO, vocês não fazem ideia de tudo que eu passei!", 'gh:videos-5000-e/7478944752117779718', '2026-12-31T15:00:00.000Z', true, true],
  ['p_cat_20261231_k2469', 'scorpmemes', "Vai descer... vai descer", 'gh:videos-5000-e/7700385343425514773', '2026-12-31T14:59:00.000Z', true, true],
  ['p_cat_20261231_k2470', 'scorpmemes', "O que você faria?", 'gh:videos-5000-e/7045231929775475974', '2026-12-31T14:58:00.000Z', true, true],
  ['p_cat_20261231_k2471', 'scorpmemes', "VC E QUEM", 'gh:videos-5000-e/7627247239815122197', '2026-12-31T14:57:00.000Z', true, true],
  ['p_cat_20261231_k2472', 'scorpbrasil', "Primavera no ar e coleção nova das no meu closet", 'gh:videos-5000-e/7681670603006348552', '2026-12-31T14:56:00.000Z', true, true],
  ['p_cat_20261231_k2473', 'scorpbrasil', "Comente com um emoji sobre essa VAMPIRINHA", 'gh:videos-5000-e/7594646823202000149', '2026-12-31T14:55:00.000Z', true, true],
  ['p_cat_20261231_k2474', 'scorpbrasil', "E cantam o hit 'Terremoto' no 2019!", 'gh:videos-5000-e/7714710871422799122', '2026-12-31T14:54:00.000Z', true, true],
  ['p_cat_20261231_k2475', 'scorpmemes', "Poucos filmes são tão assustadores quanto ligar a televisão na TV Senado", 'gh:videos-5000-e/7684018306138901767', '2026-12-31T14:53:00.000Z', true, true],
  ['p_cat_20261231_k2476', 'scorpbrasil', "Icônico! Amanda Araújo relembrou o momento em que Richarlison assumiu que estava em um", 'gh:videos-5000-e/7649769648736537876', '2026-12-31T14:52:00.000Z', true, true],
  ['p_cat_20261231_k2477', 'scorpbrasil', "Rio Quente Resorts", 'gh:videos-5000-e/7659957834460695828', '2026-12-31T14:51:00.000Z', true, true],
  ['p_cat_20261231_k2478', 'scorpbrasil', "Já tinha ouvido falar desse cantinho secreto pra foto perfeita com o", 'gh:videos-5000-e/7608681048754375956', '2026-12-31T14:50:00.000Z', true, true],
  ['p_cat_20261231_k2479', 'scorpbrasil', "A tardigrade is difficult to see without magnification, yet it lives", 'gh:videos-5000-e/7637581966396656909', '2026-12-31T14:49:00.000Z', true, true],
  ['p_cat_20261231_k2480', 'scorpbrasil', "E eu que levei meus colaboradores no Centro Municipal de Adoção do CO", 'gh:videos-5000-e/7512098393162779960', '2026-12-31T14:48:00.000Z', true, true],
  ['p_cat_20261231_k2481', 'scorpbrasil', "Publicidade Sobrou ceia de Natal? É hora de sanduichar com os pães", 'gh:videos-5000-e/7723319886671334677', '2026-12-31T14:47:00.000Z', true, true],
  ['p_cat_20261231_k2482', 'scorpbrasil', "Dica para NÃO PAGAR IPVA! Quer saber como economizar no IPVA e até ze", 'gh:videos-5000-e/7602365544926301448', '2026-12-31T14:46:00.000Z', true, true],
  ['p_cat_20261231_k2483', 'scorpbrasil', "Se nessas dicas de viagem para não ser furtado!", 'gh:videos-5000-e/7258046968851631365', '2026-12-31T14:45:00.000Z', true, true],
  ['p_cat_20261231_k2484', 'scorpbrasil', "O napalm é um composto que pode, MAS NÃO DEVE, ser replicado em casa", 'gh:videos-5000-e/7460629865633516806', '2026-12-31T14:44:00.000Z', true, true],
  ['p_cat_20261231_k2485', 'scorpbrasil', "Eu estava pleno na rede nas piscinas naturais da Praia de Lages, em A", 'gh:videos-5000-e/7366786438995643654', '2026-12-31T14:43:00.000Z', true, true],
  ['p_cat_20261231_k2486', 'scorpbrasil', "Aqui te contamos os destinos mais visitados pelos brasileiros usando", 'gh:videos-5000-e/7233481613307301126', '2026-12-31T14:42:00.000Z', true, true],
  ['p_cat_20261231_k2487', 'scorpbrasil', "Onde já se viu estação espacial parada?", 'gh:videos-5000-e/7445329360996830469', '2026-12-31T14:41:00.000Z', true, true],
  ['p_cat_20261231_k2488', 'scorpbrasil', "This 'roar' can be heard up to two miles away!", 'gh:videos-5000-e/7455271336290651425', '2026-12-31T14:40:00.000Z', true, true],
  ['p_cat_20261231_k2489', 'scorpbrasil', "Com Só de olhar dá para saber que esse petit", 'gh:videos-5000-e/7068264930021051653', '2026-12-31T14:39:00.000Z', true, true],
  ['p_cat_20261231_k2490', 'scorpbrasil', "This isn’t just a dive. It’s history! accomplished th", 'gh:videos-5000-e/7668521423576517902', '2026-12-31T14:38:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 23 shortsOnly.
const CATEGORY_SEED_POSTS_42 = [
  ['p_cat_20261231_k2491', 'scorpmemes', "“Só acredito vendo!”O povo vendo: NÃO ACREDITO!", 'gh:videos-5000-e/7071437418477505797', '2026-12-31T15:39:00.000Z', true, true],
  ['p_cat_20261231_k2492', 'scorpculinaria', "Good morning, tá melhor que meu despertador", 'gh:videos-5000-e/7428017148921990406', '2026-12-31T15:38:00.000Z', true, true],
  ['p_cat_20261231_k2493', 'scorpbrasil', "A cara é feia mas o coração é lindo", 'gh:videos-5000-e/7527752322600946950', '2026-12-31T15:37:00.000Z', true, true],
  ['p_cat_20261231_k2494', 'scorpmemes', "Já já começa em@", 'gh:videos-5000-e/7579366815827037458', '2026-12-31T15:36:00.000Z', true, true],
  ['p_cat_20261231_k2495', 'scorpbrasil', "Cristo Vive! Feliz Páscoa", 'gh:videos-5000-e/7625292265128299796', '2026-12-31T15:35:00.000Z', true, true],
  ['p_cat_20261231_k2496', 'scorpbrasil', "porque eles fazem isso com a gente", 'gh:videos-5000-e/7628710431300816149', '2026-12-31T15:34:00.000Z', true, true],
  ['p_cat_20261231_k2497', 'scorpmemes', "kakakakakakakakaka", 'gh:videos-5000-e/7636964765155216641', '2026-12-31T15:33:00.000Z', true, true],
  ['p_cat_20261231_k2498', 'scorpmemes', "principalmente se for atendimento ao público kk", 'gh:videos-5000-e/7663520908992154901', '2026-12-31T15:32:00.000Z', true, true],
  ['p_cat_20261231_k2499', 'scorpbrasil', "fim das férias me encontro destruído n to pronto pra voltar pra escol", 'gh:videos-5000-e/7665430658986102037', '2026-12-31T15:31:00.000Z', true, true],
  ['p_cat_20261231_k2500', 'scorpbrasil', "Marque seu Irmao preguiçoso nesse video kkkkkkkkkkk", 'gh:videos-5000-e/7689494199577758983', '2026-12-31T15:30:00.000Z', true, true],
  ['p_cat_20261231_k2501', 'scorpmemes', "Mano eles SEMPRE contam e sempre termina desse jeito", 'gh:videos-5000-e/7692202509213027602', '2026-12-31T15:29:00.000Z', true, true],
  ['p_cat_20261231_k2502', 'scorpculinaria', "Nível hard! Duvido você acertar qual o bolo e qual o tênis?", 'gh:videos-5000-e/7695090806553709845', '2026-12-31T15:28:00.000Z', true, true],
  ['p_cat_20261231_k2503', 'scorpmemes', "juro eu fico até mal", 'gh:videos-5000-e/7696643120259190024', '2026-12-31T15:27:00.000Z', true, true],
  ['p_cat_20261231_k2504', 'scorpmemes', "novo hair", 'gh:videos-5000-e/7717884667239615765', '2026-12-31T15:26:00.000Z', true, true],
  ['p_cat_20261231_k2505', 'scorpmemes', "Quem aí já aprendeu a dança do verão?", 'gh:videos-5000-e/7718476707992227092', '2026-12-31T15:25:00.000Z', true, true],
  ['p_cat_20261231_k2506', 'scorppodcasts', "Luquet4 já chegou a ganhar 20 mil reais por dia na kick!!", 'gh:videos-5000-e/7722220349965815041', '2026-12-31T15:24:00.000Z', true, true],
  ['p_cat_20261231_k2507', 'scorppodcasts', "Luquet4 está em um grupo da kings que tem o número do Piqué?!", 'gh:videos-5000-e/7722262862722321684', '2026-12-31T15:23:00.000Z', true, true],
  ['p_cat_20261231_k2508', 'scorpmusica', "Esse viu kkkk", 'gh:videos-5000-e/7725178179836497170', '2026-12-31T15:22:00.000Z', true, true],
  ['p_cat_20261231_k2509', 'scorpbrasil', "Uma paulista em… “Em Busca do Sol”! ️ Nos dias ensolarados, nos dia", 'gh:videos-5000-e/7423884617435876613', '2026-12-31T15:21:00.000Z', true, true],
  ['p_cat_20261231_k2510', 'scorpmemes', "Dá pra processar todo mundo", 'gh:videos-5000-e/7715900398120209682', '2026-12-31T15:20:00.000Z', true, true],
  ['p_cat_20261231_k2511', 'scorpbrasil', "A reação da moça com o Coriolano Ferraz KKKKKK", 'gh:videos-5000-e/7711787178036153618', '2026-12-31T15:19:00.000Z', true, true],
  ['p_cat_20261231_k2512', 'scorpbrasil', "O que são aqueles espasmos quando estamos indo dormir?", 'gh:videos-5000-e/7636048156043545874', '2026-12-31T15:18:00.000Z', true, true],
  ['p_cat_20261231_k2513', 'scorpbrasil', "Every other toy never stood a chance Bruce is notorious for destro", 'gh:videos-5000-e/7680988341873020190', '2026-12-31T15:17:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 19 shortsOnly.
const CATEGORY_SEED_POSTS_43 = [
  ['p_cat_20261231_k2514', 'scorpmusica', "𝕲𝖚𝖆𝖗𝖉𝖎𝖆̃ ᴏ ᴄᴏɴᴛᴏ ᴅᴀ ɢᴀ́ʀɢᴜʟᴀ para o Halloween da Sephora 𝙴𝚗𝚝𝚛𝚎 𝚜𝚘𝚖", 'gh:videos-5000-e/7697283477082885397', '2026-12-31T15:49:00.000Z', true],
  ['p_cat_20261231_k2515', 'scorpmusica', "Chefin arrasando no palco", 'gh:videos-5000-e/7724399942751522066', '2026-12-31T15:48:00.000Z', true, true],
  ['p_cat_20261231_k2516', 'scorppodcasts', "Nathanzinho", 'gh:videos-5000-e/7688439704118775060', '2026-12-31T15:47:00.000Z', true, true],
  ['p_cat_20261231_k2517', 'scorpbrasil', "Eu indo assistir aos 2 episódios de HARRY POTTER E A PEDRA FILOSOFAL", 'gh:videos-5000-e/7723392032303107349', '2026-12-31T15:46:00.000Z', true, true],
  ['p_cat_20261231_k2518', 'scorpmusica', "Filipe Ret no momento 2", 'gh:videos-5000-e/7718779067775847701', '2026-12-31T15:45:00.000Z', true, true],
  ['p_cat_20261231_k2519', 'scorpbrasil', "Essa arrepia e não sai da cabeça! The Sir!", 'gh:videos-5000-e/7666909210340314388', '2026-12-31T15:44:00.000Z', true, true],
  ['p_cat_20261231_k2520', 'scorpbrasil', "Vanessa Lopes na dancinha que tá bombando", 'gh:videos-5000-e/7725163952761490695', '2026-12-31T15:43:00.000Z', true, true],
  ['p_cat_20261231_k2521', 'scorpmemes', "Mãe é mãe!!!", 'gh:videos-5000-e/7524807774644079928', '2026-12-31T15:42:00.000Z', true, true],
  ['p_cat_20261231_k2522', 'scorpbrasil', "Ela é o momento! Antes de entrar na Avenida pela mostrou como se faz a do hit 'Zona de", 'gh:videos-5000-e/7202598456370744581', '2026-12-31T15:41:00.000Z', true, true],
  ['p_cat_20261231_k2523', 'scorpbrasil', "Nem a chuva segura o samba no pé! Com vocês: Paolla Oliveira ( no minidesfile da", 'gh:videos-5000-e/7713735366783552789', '2026-12-31T15:40:00.000Z', true, true],
  ['p_cat_20261231_k2524', 'scorpbrasil', "Os golfinhos que usam estratégia de caça inusitada", 'gh:videos-5000-e/7709553038100368648', '2026-12-31T15:39:00.000Z', true, true],
  ['p_cat_20261231_k2525', 'scorpbrasil', "New space robots loading… Meet MoonFall. These four propulsive", 'gh:videos-5000-e/7666064025666538766', '2026-12-31T15:38:00.000Z', true, true],
  ['p_cat_20261231_k2526', 'scorpbrasil', "Eles amam aquele banhozinho Conheça o banho e tosa da Mundo Pet", 'gh:videos-5000-e/7201206801164012806', '2026-12-31T15:37:00.000Z', true, true],
  ['p_cat_20261231_k2527', 'scorpbrasil', "These pups had their dreams come true and made it to this year's", 'gh:videos-5000-e/7461033810084367647', '2026-12-31T15:36:00.000Z', true, true],
  ['p_cat_20261231_k2528', 'scorpbrasil', "Isso é Rio Quente Resorts!", 'gh:videos-5000-e/7639581264852323605', '2026-12-31T15:35:00.000Z', true, true],
  ['p_cat_20261231_k2529', 'scorpbrasil', "Witness the rise of a king. is now streaming on", 'gh:videos-5000-e/7676116730606882062', '2026-12-31T15:34:00.000Z', true, true],
  ['p_cat_20261231_k2530', 'scorpbrasil', "Todos esses dogs vieram me visitar!! Cada um mais fofo que o outro", 'gh:videos-5000-e/7565143409598401803', '2026-12-31T15:33:00.000Z', true, true],
  ['p_cat_20261231_k2531', 'scorpbrasil', "Banoff na frigideira é aquela sobremesa prática que surpreende no sab", 'gh:videos-5000-e/7597156895195024660', '2026-12-31T15:32:00.000Z', true, true],
  ['p_cat_20261231_k2532', 'scorpbrasil', "LINHA CHILENA corta QUALQUER COISA? As linhas cortantes, feitas com c", 'gh:videos-5000-e/7460988523970186502', '2026-12-31T15:31:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 104 shortsOnly.
const CATEGORY_SEED_POSTS_44 = [
  ['p_cat_20261231_k2533', 'scorpmusica', "Pá pá pá ,pá nessa malvada", 'gh:videos-5000-e/7064289001171127557', '2026-12-31T16:01:00.000Z', true, true],
  ['p_cat_20261231_k2534', 'scorpbrasil', "A paciência", 'gh:videos-5000-e/7417527457525419270', '2026-12-31T16:00:00.000Z', true, true],
  ['p_cat_20261231_k2535', 'scorpmemes', "o presente ta garantido kkk", 'gh:videos-5000-e/7434563976341605688', '2026-12-31T15:59:00.000Z', true, true],
  ['p_cat_20261231_k2536', 'scorpmemes', "•• 'só no dia que chover pra cima'", 'gh:videos-5000-e/7527666867947834642', '2026-12-31T15:58:00.000Z', true, true],
  ['p_cat_20261231_k2537', 'scorpviagens', "POV: perdeu no argumento EP. 2", 'gh:videos-5000-e/7545246509688704262', '2026-12-31T15:57:00.000Z', true, true],
  ['p_cat_20261231_k2538', 'scorpbrasil', "E graças a Deus nunca faltou amor", 'gh:videos-5000-e/7592355570280041746', '2026-12-31T15:56:00.000Z', true, true],
  ['p_cat_20261231_k2539', 'scorpbrasil', "acende esse fogo POR FAVOR que só esse mês eu tô revivendo a ofensiva", 'gh:videos-5000-e/7652473912663559444', '2026-12-31T15:55:00.000Z', true, true],
  ['p_cat_20261231_k2540', 'scorpmemes', "Tem alguma colega no trabalho de vocês que vocês que é falsa? Kkkkkk", 'gh:videos-5000-e/7665480508658306325', '2026-12-31T15:54:00.000Z', true, true],
  ['p_cat_20261231_k2541', 'scorpgames', "spider-man: brand new day", 'gh:videos-5000-e/7668957878069300481', '2026-12-31T15:53:00.000Z', true, true],
  ['p_cat_20261231_k2542', 'scorpculinaria', "Valeu o tempo de espera", 'gh:videos-5000-e/7681028514799258901', '2026-12-31T15:52:00.000Z', true, true],
  ['p_cat_20261231_k2543', 'scorpmemes', "barcelos", 'gh:videos-5000-e/7700369009522314502', '2026-12-31T15:51:00.000Z', true, true],
  ['p_cat_20261231_k2544', 'scorpbrasil', "coitada kkkkkkk", 'gh:videos-5000-e/7700369104477244679', '2026-12-31T15:50:00.000Z', true, true],
  ['p_cat_20261231_k2545', 'scorpbrasil', "Braga Reserva B", 'gh:videos-5000-e/7702927519296589076', '2026-12-31T15:49:00.000Z', true, true],
  ['p_cat_20261231_k2546', 'scorpesportes', "Se tem shape tem moral", 'gh:videos-5000-e/7712249456241954066', '2026-12-31T15:48:00.000Z', true, true],
  ['p_cat_20261231_k2547', 'scorpmusica', "Filipe Ret entregando tudo no palco", 'gh:videos-5000-e/7719540887079996692', '2026-12-31T15:47:00.000Z', true, true],
  ['p_cat_20261231_k2548', 'scorpbrasil', "Arrume-se comigo para o do de Patch os melho", 'gh:videos-5000-e/7650910601421557013', '2026-12-31T15:46:00.000Z', true, true],
  ['p_cat_20261231_k2549', 'scorpmusica', "Anitta arrasando no palco", 'gh:videos-5000-e/7707473476994583815', '2026-12-31T15:45:00.000Z', true, true],
  ['p_cat_20261231_k2550', 'scorpbrasil', "PEGOU A VISÃO? Levinsk deu o papo", 'gh:videos-5000-e/7710473719386344712', '2026-12-31T15:44:00.000Z', true, true],
  ['p_cat_20261231_k2551', 'scorpmemes', "Marque seu amigo(a) que esquece tudo com um óculos escuro e um piruli", 'gh:videos-5000-e/7065814260948929797', '2026-12-31T15:43:00.000Z', true, true],
  ['p_cat_20261231_k2552', 'scorpesportes', "TOUCHDOWN BUFFALO BILLS! INCRÍVEL! : Ao vivo na", 'gh:videos-5000-e/7723408101755325697', '2026-12-31T15:42:00.000Z', true, true],
  ['p_cat_20261231_k2553', 'scorpesportes', "So many gold ⭐ s for that save", 'gh:videos-5000-e/7719531473799302422', '2026-12-31T15:41:00.000Z', true, true],
  ['p_cat_20261231_k2554', 'scorpesportes', "Izzy was saved by the bell at the end of round four", 'gh:videos-5000-e/7715939663747239198', '2026-12-31T15:40:00.000Z', true, true],
  ['p_cat_20261231_k2555', 'scorpesportes', "Half way to J Bay", 'gh:videos-5000-e/7117706638705937710', '2026-12-31T15:39:00.000Z', true, true],
  ['p_cat_20261231_k2556', 'scorpesportes', "Yago handles! ‍ O Monstrinho tá on!", 'gh:videos-5000-e/7611736303847181585', '2026-12-31T15:38:00.000Z', true, true],
  ['p_cat_20261231_k2557', 'scorpesportes', "Chegue mais, painho!", 'gh:videos-5000-e/7710273296935292178', '2026-12-31T15:37:00.000Z', true, true],
  ['p_cat_20261231_k2558', 'scorpesportes', "É o inter, berna!", 'gh:videos-5000-e/7700609528655514898', '2026-12-31T15:36:00.000Z', true, true],
  ['p_cat_20261231_k2559', 'scorpesportes', "Se teve vitória, virada e 100% no Pernambucano, pode ter dancinha!", 'gh:videos-5000-e/7682072704484134152', '2026-12-31T15:35:00.000Z', true, true],
  ['p_cat_20261231_k2560', 'scorpesportes', "Uma visita mais que especial no Barradão. Um dos maiores nomes da mús", 'gh:videos-5000-e/7686968163904343314', '2026-12-31T15:34:00.000Z', true, true],
  ['p_cat_20261231_k2561', 'scorpesportes', "Jahmyr Gibbs. Esse é o post. : Ao vivo no", 'gh:videos-5000-e/7721589352995802386', '2026-12-31T15:33:00.000Z', true, true],
  ['p_cat_20261231_k2562', 'scorpesportes', "Medina doing Gabriel Medina things", 'gh:videos-5000-e/7699860671013440798', '2026-12-31T15:32:00.000Z', true, true],
  ['p_cat_20261231_k2563', 'scorpesportes', "That's a lot of air time : Luke Aikins, Aaron", 'gh:videos-5000-e/7718017948845133078', '2026-12-31T15:31:00.000Z', true, true],
  ['p_cat_20261231_k2564', 'scorpesportes', "Heavy right hand from Topuria", 'gh:videos-5000-e/7710683160257826078', '2026-12-31T15:30:00.000Z', true, true],
  ['p_cat_20261231_k2565', 'scorpesportes', "Enjoying", 'gh:videos-5000-e/7388913699936931114', '2026-12-31T15:29:00.000Z', true, true],
  ['p_cat_20261231_k2566', 'scorpesportes', "Eu queria ser o melhor.” E foi. Para todo brasileiro, Oscar Schmidt", 'gh:videos-5000-e/7629864206409518353', '2026-12-31T15:28:00.000Z', true, true],
  ['p_cat_20261231_k2567', 'scorpesportes', "A comemoração do Menino Rei!", 'gh:videos-5000-e/7720313895545507080', '2026-12-31T15:27:00.000Z', true, true],
  ['p_cat_20261231_k2568', 'scorpesportes', "E comissão das também aproveitaram a v", 'gh:videos-5000-e/7710327520662539540', '2026-12-31T15:26:00.000Z', true, true],
  ['p_cat_20261231_k2569', 'scorpesportes', "Gabriel Mercado, Alan Patrick, Vitinho e Paulinho: os gols do jogo-tr", 'gh:videos-5000-e/7708245919413652754', '2026-12-31T15:25:00.000Z', true, true],
  ['p_cat_20261231_k2570', 'scorpesportes', "Yago Felipe é muito Sport! Nosso capitão tava como na comemoração do", 'gh:videos-5000-e/7615309928546192647', '2026-12-31T15:24:00.000Z', true, true],
  ['p_cat_20261231_k2571', 'scorpesportes', "Tarsís Santana / EC Vitória", 'gh:videos-5000-e/7674830341320002837', '2026-12-31T15:23:00.000Z', true, true],
  ['p_cat_20261231_k2572', 'scorpesportes', "De Quijingue-BA para o 𝙢𝙪𝙣𝙙𝙤. Ele tem a chave a internet. RECEBA", 'gh:videos-5000-e/7724526507997154561', '2026-12-31T15:22:00.000Z', true, true],
  ['p_cat_20261231_k2573', 'scorpesportes', "O calouro sonny styles tá jogando muito!", 'gh:videos-5000-e/7721484697796201735', '2026-12-31T15:21:00.000Z', true, true],
  ['p_cat_20261231_k2574', 'scorpesportes', "This guy is unstoppable", 'gh:videos-5000-e/7703322991106542879', '2026-12-31T15:20:00.000Z', true, true],
  ['p_cat_20261231_k2575', 'scorpesportes', "You know it's gonna be a tight squeeze when the handlebars get the ch", 'gh:videos-5000-e/7714685528616111362', '2026-12-31T15:19:00.000Z', true, true],
  ['p_cat_20261231_k2576', 'scorpesportes', "Big right hand from Luis", 'gh:videos-5000-e/7708222423727967518', '2026-12-31T15:18:00.000Z', true, true],
  ['p_cat_20261231_k2577', 'scorpesportes', "This one is unforgetable", 'gh:videos-5000-e/7408244803000945963', '2026-12-31T15:17:00.000Z', true, true],
  ['p_cat_20261231_k2578', 'scorpesportes', "Voce sabe quais são as funçoes de um armador em um jogo de basquete?", 'gh:videos-5000-e/7391923101283405062', '2026-12-31T15:16:00.000Z', true, true],
  ['p_cat_20261231_k2579', 'scorpesportes', "Quem não sonhou em ser um jogador de futebol, mas também não sonhou c", 'gh:videos-5000-e/7707379209932508417', '2026-12-31T15:15:00.000Z', true, true],
  ['p_cat_20261231_k2580', 'scorpesportes', "Teve rufo!", 'gh:videos-5000-e/7714991913736129844', '2026-12-31T15:14:00.000Z', true, true],
  ['p_cat_20261231_k2581', 'scorpesportes', "Do gringo recém-chegado à cria formada na casa. Do artilheiro da noit", 'gh:videos-5000-e/7671130450500341010', '2026-12-31T15:13:00.000Z', true, true],
  ['p_cat_20261231_k2582', 'scorpesportes', "𝑫𝒊𝒛𝒆𝒎 𝒑𝒐𝒓 𝒂𝒊 𝒒𝒖𝒆 𝒂 𝒕𝒐𝒓𝒄𝒊𝒅𝒂 𝒅𝒐 𝑳𝒆𝒂𝒐… ‍", 'gh:videos-5000-e/7678510347845782791', '2026-12-31T15:12:00.000Z', true, true],
  ['p_cat_20261231_k2583', 'scorpesportes', "Vocês são demais. Sem palavras!", 'gh:videos-5000-e/7710092711226952980', '2026-12-31T15:11:00.000Z', true, true],
  ['p_cat_20261231_k2584', 'scorpesportes', "MEU TIME DE CORAÇÃO É O VASCO' Deyverson se declarou torcedor do", 'gh:videos-5000-e/7724099808402722054', '2026-12-31T15:10:00.000Z', true, true],
  ['p_cat_20261231_k2585', 'scorpesportes', "Apreciem Josh Allen. Cinema!", 'gh:videos-5000-e/7721849632057429268', '2026-12-31T15:09:00.000Z', true, true],
  ['p_cat_20261231_k2586', 'scorpesportes', "Waves of consequence fear Yoyo", 'gh:videos-5000-e/7681027700391169311', '2026-12-31T15:08:00.000Z', true, true],
  ['p_cat_20261231_k2587', 'scorpesportes', "Locked in from start to finish ‍", 'gh:videos-5000-e/7717320745218526486', '2026-12-31T15:07:00.000Z', true, true],
  ['p_cat_20261231_k2588', 'scorpesportes', "The Baddy’s dominant finish is your first UFC Honors Submissio", 'gh:videos-5000-e/7714736990125591838', '2026-12-31T15:06:00.000Z', true, true],
  ['p_cat_20261231_k2589', 'scorpesportes', "Live your best life", 'gh:videos-5000-e/7408989787425623342', '2026-12-31T15:05:00.000Z', true, true],
  ['p_cat_20261231_k2590', 'scorpesportes', "O X1 mais esperado do basquete de rua! Mazzola x acont", 'gh:videos-5000-e/7601234985797881105', '2026-12-31T15:04:00.000Z', true, true],
  ['p_cat_20261231_k2591', 'scorpesportes', "De uma área a outra, nos pés do", 'gh:videos-5000-e/7694724452965207317', '2026-12-31T15:03:00.000Z', true, true],
  ['p_cat_20261231_k2592', 'scorpesportes', "O pioneiro voltou e ele também: é o esquadrão. não tem jeito!", 'gh:videos-5000-e/7713415490286161170', '2026-12-31T15:02:00.000Z', true, true],
  ['p_cat_20261231_k2593', 'scorpesportes', "Eu sei que você também terminou a quarta-feira assim…", 'gh:videos-5000-e/7694824321981680903', '2026-12-31T15:01:00.000Z', true, true],
  ['p_cat_20261231_k2594', 'scorpesportes', "Na ilha do retiro faz tremer o caldeirão", 'gh:videos-5000-e/7700913192754498824', '2026-12-31T15:00:00.000Z', true, true],
  ['p_cat_20261231_k2595', 'scorpesportes', "Isso é Lucas Arcanjo!", 'gh:videos-5000-e/7698776786003365138', '2026-12-31T14:59:00.000Z', true, true],
  ['p_cat_20261231_k2596', 'scorpesportes', "A FÓRMULA PERFEITA PRA CAIR NO SONO! Com o Poatan, vai de lona em", 'gh:videos-5000-e/7723688276376177941', '2026-12-31T14:58:00.000Z', true, true],
  ['p_cat_20261231_k2597', 'scorpesportes', "2026 nos presenteou com o fim da história do nosso estagiário", 'gh:videos-5000-e/7724448927872847111', '2026-12-31T14:57:00.000Z', true, true],
  ['p_cat_20261231_k2598', 'scorpesportes', "Malik Willis encontrou Kevin Coleman na end zone para o touchdown", 'gh:videos-5000-e/7721465576723467527', '2026-12-31T14:56:00.000Z', true, true],
  ['p_cat_20261231_k2599', 'scorpesportes', "Just on a whole other level Kauli Vaast at Teahupo’o, Tahiti", 'gh:videos-5000-e/7687481095146736926', '2026-12-31T14:55:00.000Z', true, true],
  ['p_cat_20261231_k2600', 'scorpesportes', "The world's longest (sort of) slip 'n' slide : Zack Mutton", 'gh:videos-5000-e/7721782260944358678', '2026-12-31T14:54:00.000Z', true, true],
  ['p_cat_20261231_k2601', 'scorpesportes', "Josh hokit just picked up ciryl gane", 'gh:videos-5000-e/7708266141818440991', '2026-12-31T14:53:00.000Z', true, true],
  ['p_cat_20261231_k2602', 'scorpesportes', "Fazendo a cabeça", 'gh:videos-5000-e/7415269068879629614', '2026-12-31T14:52:00.000Z', true, true],
  ['p_cat_20261231_k2603', 'scorpesportes', "‍ Gonçalo poesia em movimento!", 'gh:videos-5000-e/7616360988090158337', '2026-12-31T14:51:00.000Z', true, true],
  ['p_cat_20261231_k2604', 'scorpbrasil', "Kkk uma merda mas tá bom", 'gh:videos-5000-e/7235496445271379205', '2026-12-31T14:50:00.000Z', true, true],
  ['p_cat_20261231_k2605', 'scorpbrasil', "Gosteiiiii", 'gh:videos-5000-e/7497420111201045765', '2026-12-31T14:49:00.000Z', true, true],
  ['p_cat_20261231_k2606', 'scorpbrasil', "Agradecendo a mim mesma por cuidar tão bem do meu cabelo com Elseve Glycolic Gloss de", 'gh:videos-5000-e/7405986587475021062', '2026-12-31T14:48:00.000Z', true, true],
  ['p_cat_20261231_k2607', 'scorpbrasil', "Segura esse challenge que NY Brasil lançou. Numanice SP + Lip Combo, tem feat melhor?", 'gh:videos-5000-e/7436169199208123704', '2026-12-31T14:47:00.000Z', true, true],
  ['p_cat_20261231_k2608', 'scorpmemes', "Charada pra vcs", 'gh:videos-5000-e/7007106809328651526', '2026-12-31T14:46:00.000Z', true, true],
  ['p_cat_20261231_k2609', 'scorpbrasil', "Chegou a hora de fazer aquela limpa no closet!", 'gh:videos-5000-e/7666094901901217032', '2026-12-31T14:45:00.000Z', true, true],
  ['p_cat_20261231_k2610', 'scorpmemes', "Me ganha mt", 'gh:videos-5000-e/7505186058452094214', '2026-12-31T14:44:00.000Z', true, true],
  ['p_cat_20261231_k2611', 'scorpmemes', "Feliz Natal do GOAT", 'gh:videos-5000-e/7722833706443918599', '2026-12-31T14:43:00.000Z', true, true],
  ['p_cat_20261231_k2612', 'scorpmemes', "Vc e quem ????", 'gh:videos-5000-e/7633535386848988437', '2026-12-31T14:42:00.000Z', true, true],
  ['p_cat_20261231_k2613', 'scorpbrasil', "As vampirinhas tão soltas em São Paulo!", 'gh:videos-5000-e/7604127321259248903', '2026-12-31T14:41:00.000Z', true, true],
  ['p_cat_20261231_k2614', 'scorpbrasil', "Ele estudou como entrar mas não estudou como sair KKKKKKK", 'gh:videos-5000-e/7711833804691737876', '2026-12-31T14:40:00.000Z', true, true],
  ['p_cat_20261231_k2615', 'scorpmemes', "Hora de morfar ‍", 'gh:videos-5000-e/6789336748255120646', '2026-12-31T14:39:00.000Z', true, true],
  ['p_cat_20261231_k2616', 'scorpbrasil', "Boa noiteee", 'gh:videos-5000-e/7526761336869637432', '2026-12-31T14:38:00.000Z', true, true],
  ['p_cat_20261231_k2617', 'scorpbrasil', "Sabia que a lua tem nome? Você sabe qual é? Vem que a gente te explic", 'gh:videos-5000-e/7372313164559486214', '2026-12-31T14:37:00.000Z', true, true],
  ['p_cat_20261231_k2618', 'scorpcinema', "Você foi avisado. Agora, descobrir a verdade é por sua conta e risco", 'gh:videos-5000-e/7686875017598078228', '2026-12-31T14:36:00.000Z', true, true],
  ['p_cat_20261231_k2619', 'scorpcinema', "Pati", 'gh:videos-5000-e/7720396470758771969', '2026-12-31T14:35:00.000Z', true, true],
  ['p_cat_20261231_k2620', 'scorpcinema', "CHEGOU O DIA! Hoje, às 20h, você tem um compromisso com os maiores no", 'gh:videos-5000-e/7716577890095222037', '2026-12-31T14:34:00.000Z', true, true],
  ['p_cat_20261231_k2621', 'scorpcinema', "Her moon, her man", 'gh:videos-5000-e/7696956520407387400', '2026-12-31T14:33:00.000Z', true, true],
  ['p_cat_20261231_k2622', 'scorpgames', "Bom dia", 'gh:videos-5000-e/7616389841651010834', '2026-12-31T14:32:00.000Z', true, true],
  ['p_cat_20261231_k2623', 'scorppodcasts', "Negariam uma carona do Santana?", 'gh:videos-5000-e/7681305647283064072', '2026-12-31T14:31:00.000Z', true, true],
  ['p_cat_20261231_k2624', 'scorpcinema', "Conceição, a diva do Tocantins, descongelou para avisar que a nova te", 'gh:videos-5000-e/7715075384806493461', '2026-12-31T14:30:00.000Z', true, true],
  ['p_cat_20261231_k2625', 'scorppodcasts', "Alguém discorda desse final?", 'gh:videos-5000-e/7709909499523403016', '2026-12-31T14:29:00.000Z', true, true],
  ['p_cat_20261231_k2626', 'scorpgames', "Molodoy está pronto para o jogo!", 'gh:videos-5000-e/7715019306458778900', '2026-12-31T14:28:00.000Z', true, true],
  ['p_cat_20261231_k2627', 'scorpcinema', "MOTHER MONSTER?! Lady Gaga estará em The Witcher 4! Algum fã da can", 'gh:videos-5000-e/7717852499876629812', '2026-12-31T14:27:00.000Z', true, true],
  ['p_cat_20261231_k2628', 'scorpcinema', "Os durões de verdade respeitam essa regra! : Yellowstone (Temporad", 'gh:videos-5000-e/7698750585448697089', '2026-12-31T14:26:00.000Z', true, true],
  ['p_cat_20261231_k2629', 'scorppodcasts', "Quando o divórcio é sem separação de bens… Yassine", 'gh:videos-5000-e/7519517874281778437', '2026-12-31T14:25:00.000Z', true, true],
  ['p_cat_20261231_k2630', 'scorpgames', "Tem cor demais pro meu gosto", 'gh:videos-5000-e/7699138460036205832', '2026-12-31T14:24:00.000Z', true, true],
  ['p_cat_20261231_k2631', 'scorpgames', "Muito parecido", 'gh:videos-5000-e/7575241385809399060', '2026-12-31T14:23:00.000Z', true, true],
  ['p_cat_20261231_k2632', 'scorppodcasts', "Deputado Caporezzo desmascara comunista ao vivo mostrando manifesto c", 'gh:videos-5000-e/7532156542833970437', '2026-12-31T14:22:00.000Z', true, true],
  ['p_cat_20261231_k2633', 'scorpgames', "De cavadinhaaaaaaaaa!!!!", 'gh:videos-5000-e/7591600969381612816', '2026-12-31T14:21:00.000Z', true, true],
  ['p_cat_20261231_k2634', 'scorpcinema', "Um CLÁSSICO", 'gh:videos-5000-e/7436911056762539319', '2026-12-31T14:20:00.000Z', true, true],
  ['p_cat_20261231_k2635', 'scorppodcasts', "Quero trazer à memória o que me pode dar esperança.” ‭‭Lamentações‬", 'gh:videos-5000-e/7593796858460327189', '2026-12-31T14:19:00.000Z', true, true],
  ['p_cat_20261231_k2636', 'scorppodcasts', "Como é as mudanças de humor do bipolar. explica no Lut", 'gh:videos-5000-e/7599029975018114312', '2026-12-31T14:18:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 95 shortsOnly.
const CATEGORY_SEED_POSTS_45 = [
  ['p_cat_20261231_k2637', 'scorpmemes', "Uma questão mto frequente e difícil de responder", 'gh:videos-5000-e/7054319326391782661', '2026-12-31T16:13:00.000Z', true, true],
  ['p_cat_20261231_k2638', 'scorpbrasil', "a conquista alheia também pode ser sua. me siga para mais dicas", 'gh:videos-5000-e/7072040647540149509', '2026-12-31T16:12:00.000Z', true, true],
  ['p_cat_20261231_k2639', 'scorpviagens', "quando você evolui como neto", 'gh:videos-5000-e/7514085382225628422', '2026-12-31T16:11:00.000Z', true, true],
  ['p_cat_20261231_k2640', 'scorpculinaria', "Vocês precisam provar essa novidade de TANG em parceria com a Disney", 'gh:videos-5000-e/7532982509022219526', '2026-12-31T16:10:00.000Z', true, true],
  ['p_cat_20261231_k2641', 'scorpmemes', "Essa temporada promete…", 'gh:videos-5000-e/7538993114086640952', '2026-12-31T16:09:00.000Z', true, true],
  ['p_cat_20261231_k2642', 'scorpmemes', "nossa cara kkkkkkk ib:", 'gh:videos-5000-e/7561849316541861121', '2026-12-31T16:08:00.000Z', true, true],
  ['p_cat_20261231_k2643', 'scorpesportes', "Logo na minha vez “Quando decido gravar meu treino”", 'gh:videos-5000-e/7565880656262155528', '2026-12-31T16:07:00.000Z', true, true],
  ['p_cat_20261231_k2644', 'scorpbrasil', "Isso é até acostumar", 'gh:videos-5000-e/7591888870468324626', '2026-12-31T16:06:00.000Z', true, true],
  ['p_cat_20261231_k2645', 'scorpmemes', "Toda semana, uma novidade! O ganha-ganha do banco digital Pa", 'gh:videos-5000-e/7602750562198637831', '2026-12-31T16:05:00.000Z', true, true],
  ['p_cat_20261231_k2646', 'scorpculinaria', "O spoiler mais saboroso que você vai ver hoje! A contagem regre", 'gh:videos-5000-e/7616105743950875924', '2026-12-31T16:04:00.000Z', true, true],
  ['p_cat_20261231_k2647', 'scorpmemes', "eu amo esse shorts", 'gh:videos-5000-e/7648793496459103508', '2026-12-31T16:03:00.000Z', true, true],
  ['p_cat_20261231_k2648', 'scorpmemes', "fica aí o questionamento", 'gh:videos-5000-e/7664984815736737044', '2026-12-31T16:02:00.000Z', true, true],
  ['p_cat_20261231_k2649', 'scorpmemes', "Juro e eu só querendo deletar em segredo vey", 'gh:videos-5000-e/7704072394381610248', '2026-12-31T16:01:00.000Z', true, true],
  ['p_cat_20261231_k2650', 'scorpmemes', "Sinceramente", 'gh:videos-5000-e/7708834077402762514', '2026-12-31T16:00:00.000Z', true, true],
  ['p_cat_20261231_k2651', 'scorpmemes', "Vai morar lá", 'gh:videos-5000-e/7710274296106601748', '2026-12-31T15:59:00.000Z', true, true],
  ['p_cat_20261231_k2652', 'scorpmemes', "Deixa ela kkkk", 'gh:videos-5000-e/7717724214735703302', '2026-12-31T15:58:00.000Z', true, true],
  ['p_cat_20261231_k2653', 'scorpesportes', "O homem é forte mesmo, hein!", 'gh:videos-5000-e/7714067450874350869', '2026-12-31T15:57:00.000Z', true, true],
  ['p_cat_20261231_k2654', 'scorpgames', "Como fazer uma fogueira", 'gh:videos-5000-e/7618680867375893768', '2026-12-31T15:56:00.000Z', true, true],
  ['p_cat_20261231_k2655', 'scorpcinema', "O VOLDEMORT (DO PRIMEIRO EPISÓDIO) DA SÉRIE DE HARRY POTTER Quem j", 'gh:videos-5000-e/7723286061496962311', '2026-12-31T15:55:00.000Z', true, true],
  ['p_cat_20261231_k2656', 'scorpmemes', "Felca tem uma mensagem MUITO importante para todos!", 'gh:videos-5000-e/7537431906615381253', '2026-12-31T15:54:00.000Z', true, true],
  ['p_cat_20261231_k2657', 'scorpmusica', "Tamo pegando o jeito hahahaha", 'gh:videos-5000-e/7666961093759094024', '2026-12-31T15:53:00.000Z', true, true],
  ['p_cat_20261231_k2658', 'scorppodcasts', "Perguntaram na mesa quanto custa uma ponte pra bicicleta e chutaram v", 'gh:videos-5000-e/7723743551166745876', '2026-12-31T15:52:00.000Z', true, true],
  ['p_cat_20261231_k2659', 'scorpesportes', "Senhoras e senhores, com vocês, o Mágico Philippe Coutinho!", 'gh:videos-5000-e/7715898054439619847', '2026-12-31T15:51:00.000Z', true, true],
  ['p_cat_20261231_k2660', 'scorpgames', "Isso é jogada de GÊNIO", 'gh:videos-5000-e/7712805670243912967', '2026-12-31T15:50:00.000Z', true, true],
  ['p_cat_20261231_k2661', 'scorpcinema', "Livros de história em 2050: Cauã Reymond e Kim Kardashian contracenan", 'gh:videos-5000-e/7704423922569153805', '2026-12-31T15:49:00.000Z', true, true],
  ['p_cat_20261231_k2662', 'scorpmemes', "Ele agindo na calma", 'gh:videos-5000-e/7592237329725689095', '2026-12-31T15:48:00.000Z', true, true],
  ['p_cat_20261231_k2663', 'scorpmusica', "É dezembro e vamos BATER COXAAA", 'gh:videos-5000-e/7716964937251310854', '2026-12-31T15:47:00.000Z', true, true],
  ['p_cat_20261231_k2664', 'scorpbrasil', "Somos amigas, entre tapas e beijos", 'gh:videos-5000-e/7720335664629419285', '2026-12-31T15:46:00.000Z', true, true],
  ['p_cat_20261231_k2665', 'scorpesportes', "Fiiiiiiim de jogo na neo química arena!!!!!!! vitória do corinthians", 'gh:videos-5000-e/7713742435406433554', '2026-12-31T15:45:00.000Z', true, true],
  ['p_cat_20261231_k2666', 'scorpnoticias', "Cebolas 'aditivadas'' Autoridades espanholas desmantelaram uma rede", 'gh:videos-5000-e/7720302346542009622', '2026-12-31T15:44:00.000Z', true, true],
  ['p_cat_20261231_k2667', 'scorpcinema', "Que momento emocionante ter tantas estrelas do sertanejo juntas! O e", 'gh:videos-5000-e/7720343704195566866', '2026-12-31T15:43:00.000Z', true, true],
  ['p_cat_20261231_k2668', 'scorpmemes', "TURNÊ PESTE BRANCA 24/06 Vitória ES 25/06 Guarapari ES 30/06 São P", 'gh:videos-5000-e/7243875284657917189', '2026-12-31T15:42:00.000Z', true, true],
  ['p_cat_20261231_k2669', 'scorpbrasil', "Em entrevista ao “Dossiê Celebridades”, Silvia Abravanel descreveu co", 'gh:videos-5000-e/7720096154670648584', '2026-12-31T15:41:00.000Z', true, true],
  ['p_cat_20261231_k2670', 'scorpnoticias', "The VEJA Panenka anyone?", 'gh:videos-5000-e/7633832861249981728', '2026-12-31T15:40:00.000Z', true, true],
  ['p_cat_20261231_k2671', 'scorpmemes', "Abrindo as lembrancinhas do aniversário da mia <3", 'gh:videos-5000-e/7695243542305983765', '2026-12-31T15:39:00.000Z', true, true],
  ['p_cat_20261231_k2672', 'scorpmusica', "Oh flash", 'gh:videos-5000-e/7685258696351337748', '2026-12-31T15:38:00.000Z', true, true],
  ['p_cat_20261231_k2673', 'scorpesportes', "Valeu conhecer você (há muito tempo), Thiago Silva!", 'gh:videos-5000-e/7688450138947259655', '2026-12-31T15:37:00.000Z', true, true],
  ['p_cat_20261231_k2674', 'scorpesportes', "Bora nessa, Pep!", 'gh:videos-5000-e/7710739473637690645', '2026-12-31T15:36:00.000Z', true, true],
  ['p_cat_20261231_k2675', 'scorpesportes', "¡vamo, inter!", 'gh:videos-5000-e/7655840402083187986', '2026-12-31T15:35:00.000Z', true, true],
  ['p_cat_20261231_k2676', 'scorpesportes', "A base vem como?", 'gh:videos-5000-e/7643157026645757200', '2026-12-31T15:34:00.000Z', true, true],
  ['p_cat_20261231_k2677', 'scorpesportes', "Um minuto com Sylvinho! Sem enrolação, ele aponta o melhor jogador co", 'gh:videos-5000-e/7723581346127285524', '2026-12-31T15:33:00.000Z', true, true],
  ['p_cat_20261231_k2678', 'scorpesportes', "Que vídeo bom, kkkkkkkkkkkkkkkkkkkkkkkk. Jogaram a camisa no Zico, as", 'gh:videos-5000-e/7724082568534019348', '2026-12-31T15:32:00.000Z', true, true],
  ['p_cat_20261231_k2679', 'scorpesportes', "O homem tem foguetes nos pés! ‍ : - ao vivo e em português", 'gh:videos-5000-e/7721488783841037586', '2026-12-31T15:31:00.000Z', true, true],
  ['p_cat_20261231_k2680', 'scorpesportes', "Who’s ready to see Medina back at the Pipe Masters?", 'gh:videos-5000-e/7711869218538425631', '2026-12-31T15:30:00.000Z', true, true],
  ['p_cat_20261231_k2681', 'scorpesportes', "Battle of the bikes : & Mike Jensen", 'gh:videos-5000-e/7707619263263018262', '2026-12-31T15:29:00.000Z', true, true],
  ['p_cat_20261231_k2682', 'scorpesportes', "Some rockies fun", 'gh:videos-5000-e/7485172758498856235', '2026-12-31T15:28:00.000Z', true, true],
  ['p_cat_20261231_k2683', 'scorpgames', "É Oq KKKKKKKKKK", 'gh:videos-5000-e/6901023423137336577', '2026-12-31T15:27:00.000Z', true, true],
  ['p_cat_20261231_k2684', 'scorpnoticias', "China opposes US action against Cuba and condemns violations of inter", 'gh:videos-5000-e/7724624853797457166', '2026-12-31T15:26:00.000Z', true, true],
  ['p_cat_20261231_k2685', 'scorppodcasts', "The power of the hypothalamus over our behavior is undeniable. Then", 'gh:videos-5000-e/7127679420214660398', '2026-12-31T15:25:00.000Z', true, true],
  ['p_cat_20261231_k2686', 'scorpcinema', "A festa tá pocando, cê vai querer perder? ib", 'gh:videos-5000-e/7724431958834515206', '2026-12-31T15:24:00.000Z', true, true],
  ['p_cat_20261231_k2687', 'scorpgames', "MT FELIZZZZ", 'gh:videos-5000-e/6908034749164440838', '2026-12-31T15:23:00.000Z', true, true],
  ['p_cat_20261231_k2688', 'scorpnoticias', "Protesters celebrated at a rally in Manila after Philippine Vice Pres", 'gh:videos-5000-e/7720242421275135245', '2026-12-31T15:22:00.000Z', true, true],
  ['p_cat_20261231_k2689', 'scorppodcasts', "Necessário!", 'gh:videos-5000-e/7692201049486068999', '2026-12-31T15:21:00.000Z', true, true],
  ['p_cat_20261231_k2690', 'scorpgames', "Só uma cagadinha", 'gh:videos-5000-e/6821234841787419910', '2026-12-31T15:20:00.000Z', true, true],
  ['p_cat_20261231_k2691', 'scorpnoticias', "The Hawaii National Guard deployed helicopters to help battle the Kon", 'gh:videos-5000-e/7725049733122657549', '2026-12-31T15:19:00.000Z', true, true],
  ['p_cat_20261231_k2692', 'scorppodcasts', "Sem tempo", 'gh:videos-5000-e/7708776174096321810', '2026-12-31T15:18:00.000Z', true, true],
  ['p_cat_20261231_k2693', 'scorpcinema', "Biel tá bigode, parceiro. 0 chance pra perreco", 'gh:videos-5000-e/7719166273363381524', '2026-12-31T15:17:00.000Z', true, true],
  ['p_cat_20261231_k2694', 'scorpgames', "NO TRAPPPPP", 'gh:videos-5000-e/6919999061097549062', '2026-12-31T15:16:00.000Z', true, true],
  ['p_cat_20261231_k2695', 'scorppodcasts', "O que foi esses dois juntos?", 'gh:videos-5000-e/7715440675541617927', '2026-12-31T15:15:00.000Z', true, true],
  ['p_cat_20261231_k2696', 'scorpcinema', "Conceição fingindo que está maluca e passa argila na cara para assust", 'gh:videos-5000-e/7718064581041524020', '2026-12-31T15:14:00.000Z', true, true],
  ['p_cat_20261231_k2697', 'scorpgames', "Pesquei e tiltei", 'gh:videos-5000-e/7626127958968765703', '2026-12-31T15:13:00.000Z', true, true],
  ['p_cat_20261231_k2698', 'scorpnoticias', "New York City is rolling out 17 free, tech-enabled public bathrooms", 'gh:videos-5000-e/7717422366841867533', '2026-12-31T15:12:00.000Z', true, true],
  ['p_cat_20261231_k2699', 'scorppodcasts', "No cry no candles meu parceiro F - Meiobrasileira", 'gh:videos-5000-e/7500965723653688581', '2026-12-31T15:11:00.000Z', true, true],
  ['p_cat_20261231_k2700', 'scorpcinema', "Bom, pelo menos ele agora tá limpo por dentro! Assista aos novos", 'gh:videos-5000-e/7717792559069760775', '2026-12-31T15:10:00.000Z', true, true],
  ['p_cat_20261231_k2701', 'scorpgames', "Salada de fruta e gato", 'gh:videos-5000-e/7619399550888971528', '2026-12-31T15:09:00.000Z', true, true],
  ['p_cat_20261231_k2702', 'scorpnoticias', "Efrem Lukatsky, an AP photographer based in Kyiv, shares the story", 'gh:videos-5000-e/7720228336097692942', '2026-12-31T15:08:00.000Z', true, true],
  ['p_cat_20261231_k2703', 'scorppodcasts', "Esse final", 'gh:videos-5000-e/7713963841427639570', '2026-12-31T15:07:00.000Z', true, true],
  ['p_cat_20261231_k2704', 'scorpgames', "Dormi muito mal", 'gh:videos-5000-e/7666192041541504264', '2026-12-31T15:06:00.000Z', true, true],
  ['p_cat_20261231_k2705', 'scorpnoticias', "New York City Mayor Zohran Mamdani hosted his first Hanukkah receptio", 'gh:videos-5000-e/7717945227956276493', '2026-12-31T15:05:00.000Z', true, true],
  ['p_cat_20261231_k2706', 'scorppodcasts', "Nunca falei pra vocês, mas a Castilho é a nova dupla da", 'gh:videos-5000-e/7696524633419336968', '2026-12-31T15:04:00.000Z', true, true],
  ['p_cat_20261231_k2707', 'scorpcinema', "Garrett sendo o cavalheiro que a gente sabe que ele é", 'gh:videos-5000-e/7718927253920288020', '2026-12-31T15:03:00.000Z', true, true],
  ['p_cat_20261231_k2708', 'scorpgames', "O cara da academia me machucou", 'gh:videos-5000-e/7626489450717089042', '2026-12-31T15:02:00.000Z', true, true],
  ['p_cat_20261231_k2709', 'scorppodcasts', "A invasão de privacidade em um momento delicado ‍", 'gh:videos-5000-e/7717657770329181447', '2026-12-31T15:01:00.000Z', true, true],
  ['p_cat_20261231_k2710', 'scorpgames', "Eu sou o rei do enigma", 'gh:videos-5000-e/7691440248580001042', '2026-12-31T15:00:00.000Z', true, true],
  ['p_cat_20261231_k2711', 'scorpnoticias', "Uma pequena cidade nos Estados Unidos viu um policial pedir demissão", 'gh:videos-5000-e/7719574075424689430', '2026-12-31T14:59:00.000Z', true, true],
  ['p_cat_20261231_k2712', 'scorppodcasts', "Should You Exercise After a Poor Night’s Sleep?", 'gh:videos-5000-e/7457259759792688414', '2026-12-31T14:58:00.000Z', true, true],
  ['p_cat_20261231_k2713', 'scorpcinema', "A prisão dos famosos tá de volta, então se PREPARE pra conhecer novas", 'gh:videos-5000-e/7716302727168527637', '2026-12-31T14:57:00.000Z', true, true],
  ['p_cat_20261231_k2714', 'scorpgames', "Como eu falo?", 'gh:videos-5000-e/7680689495364160775', '2026-12-31T14:56:00.000Z', true, true],
  ['p_cat_20261231_k2715', 'scorpnoticias', "Earth’s average temperature in November has surged to unprecedented", 'gh:videos-5000-e/7714820583971736846', '2026-12-31T14:55:00.000Z', true, true],
  ['p_cat_20261231_k2716', 'scorpbrasil', "Feliz feliz", 'gh:videos-5000-e/7435697899083697464', '2026-12-31T14:54:00.000Z', true, true],
  ['p_cat_20261231_k2717', 'scorpmemes', "Levanta gatinha, bora pra academia", 'gh:videos-5000-e/7348102749894053126', '2026-12-31T14:53:00.000Z', true, true],
  ['p_cat_20261231_k2718', 'scorpbrasil', "Genteee, eu acertei pelo menos uma coisa que você já mudou, não foi? Agora uma dica?", 'gh:videos-5000-e/7678842348859591943', '2026-12-31T14:52:00.000Z', true, true],
  ['p_cat_20261231_k2719', 'scorpmemes', "VOCÊ E QUEM", 'gh:videos-5000-e/7633474617214094612', '2026-12-31T14:51:00.000Z', true, true],
  ['p_cat_20261231_k2720', 'scorpbrasil', "Qual o seu dia da semana? segunda ( terça ( ) quarta ( ) quinta ( sexta ( sábado (", 'gh:videos-5000-e/7599378211260271890', '2026-12-31T14:50:00.000Z', true, true],
  ['p_cat_20261231_k2721', 'scorpbrasil', "Passando mal com o primeiro treino de leg press do Don Juan", 'gh:videos-5000-e/7380162273223937285', '2026-12-31T14:49:00.000Z', true, true],
  ['p_cat_20261231_k2722', 'scorpmemes', "Mamelodi Sundowns comemora e muito a vitória sobre o Palmeiras", 'gh:videos-5000-e/7718513053461007668', '2026-12-31T14:48:00.000Z', true, true],
  ['p_cat_20261231_k2723', 'scorpbrasil', "Toca pro céu motorista que eu já tô nas nuvens com esse momento aqui!", 'gh:videos-5000-e/7627546989277891860', '2026-12-31T14:47:00.000Z', true, true],
  ['p_cat_20261231_k2724', 'scorpbrasil', "Veja ao vivo: Band Tv, Youtube ou BandPlay!", 'gh:videos-5000-e/7698157793555074312', '2026-12-31T14:46:00.000Z', true, true],
  ['p_cat_20261231_k2725', 'scorpbrasil', "Uhuu!! Q Deus abençoeee smp", 'gh:videos-5000-e/7495887670216871223', '2026-12-31T14:45:00.000Z', true, true],
  ['p_cat_20261231_k2726', 'scorpbrasil', "Um passeio incrível para fazer com o mozão!", 'gh:videos-5000-e/7108374471404162309', '2026-12-31T14:44:00.000Z', true, true],
  ['p_cat_20261231_k2727', 'scorpbrasil', "O aeroporto mais alto do mundo! Só aviões especiais podem pousar nele", 'gh:videos-5000-e/7200079867164101893', '2026-12-31T14:43:00.000Z', true, true],
  ['p_cat_20261231_k2728', 'scorpbrasil', "Retiring at 100 years old? Not a chance! Here’s a sneak peek of Sir D", 'gh:videos-5000-e/7637631228031569174', '2026-12-31T14:42:00.000Z', true, true],
  ['p_cat_20261231_k2729', 'scorpbrasil', "Tá me ouvindo?", 'gh:videos-5000-e/7100320401376464134', '2026-12-31T14:41:00.000Z', true, true],
  ['p_cat_20261231_k2730', 'scorpbrasil', "O próprio nome científico do maú, Perissocephalus tricolor, já dá a p", 'gh:videos-5000-e/7722188150373698836', '2026-12-31T14:40:00.000Z', true, true],
  ['p_cat_20261231_k2731', 'scorpbrasil', "Por que os GALOS cantam ao amanhecer?", 'gh:videos-5000-e/7633825403005701383', '2026-12-31T14:39:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 38 shortsOnly.
const CATEGORY_SEED_POSTS_46 = [
  ['p_cat_20261231_k2732', 'scorppodcasts', "Luquet4 explicou porque os fãs preferem a twitch!!", 'gh:videos-5000-e/7722224357921000724', '2026-12-31T16:23:00.000Z', true, true],
  ['p_cat_20261231_k2733', 'scorpmemes', "Onde eu pego meu Green Card de carioca????? Sou cria ou não tropa", 'gh:videos-5000-e/7241227898420595974', '2026-12-31T16:22:00.000Z', true, true],
  ['p_cat_20261231_k2734', 'scorppodcasts', "O dia em que o Bistecone alcançou 1 MILHÃO!", 'gh:videos-5000-e/7647644617747238165', '2026-12-31T16:21:00.000Z', true, true],
  ['p_cat_20261231_k2735', 'scorppodcasts', "Aumento Explosivo nas Buscas por Debates: O Que o Público Procura? No", 'gh:videos-5000-e/7677706753420594440', '2026-12-31T16:20:00.000Z', true, true],
  ['p_cat_20261231_k2736', 'scorpmemes', "Danilo Gentili no momento 2", 'gh:videos-5000-e/7644955115954130184', '2026-12-31T16:19:00.000Z', true, true],
  ['p_cat_20261231_k2737', 'scorpmusica', "Feliz natal", 'gh:videos-5000-e/7722948546013449480', '2026-12-31T16:18:00.000Z', true, true],
  ['p_cat_20261231_k2738', 'scorpmemes', "Danilo Gentili no momento", 'gh:videos-5000-e/7660528006296866066', '2026-12-31T16:17:00.000Z', true, true],
  ['p_cat_20261231_k2739', 'scorpmusica', "Qual desses looks é o seu favorito?", 'gh:videos-5000-e/7676142491854277909', '2026-12-31T16:16:00.000Z', true, true],
  ['p_cat_20261231_k2740', 'scorppodcasts', "Bate ou regaça part 1", 'gh:videos-5000-e/7685054004740590856', '2026-12-31T16:15:00.000Z', true, true],
  ['p_cat_20261231_k2741', 'scorpmemes', "Meu pilci", 'gh:videos-5000-e/7349626110906305798', '2026-12-31T16:14:00.000Z', true, true],
  ['p_cat_20261231_k2742', 'scorpmemes', "Fritada com a plateia", 'gh:videos-5000-e/7020457464130800901', '2026-12-31T16:13:00.000Z', true, true],
  ['p_cat_20261231_k2743', 'scorpmemes', "Vitão não!!! Talaricos não passarão", 'gh:videos-5000-e/6872836801044729090', '2026-12-31T16:12:00.000Z', true, true],
  ['p_cat_20261231_k2744', 'scorpbrasil', "Agora é brincar de viver", 'gh:videos-5000-e/7665025327713864978', '2026-12-31T16:11:00.000Z', true, true],
  ['p_cat_20261231_k2745', 'scorpmemes', "Você e quem?!", 'gh:videos-5000-e/7635036844568169748', '2026-12-31T16:10:00.000Z', true, true],
  ['p_cat_20261231_k2746', 'scorpbrasil', "Ouça, São Luís: VOUTICHUPÁ ‍", 'gh:videos-5000-e/7599416713150532872', '2026-12-31T16:09:00.000Z', true, true],
  ['p_cat_20261231_k2747', 'scorpmemes', "Vamos todos lutar contra esse absurdo com todas as nossas forças: postando bandeirinha no", 'gh:videos-5000-e/7724730095570586887', '2026-12-31T16:08:00.000Z', true, true],
  ['p_cat_20261231_k2748', 'scorpmemes', "Chegou a hora de aprender pandeiro com o Muslera!", 'gh:videos-5000-e/7699706825641331989', '2026-12-31T16:07:00.000Z', true, true],
  ['p_cat_20261231_k2749', 'scorpbrasil', "An automatic feeder AND running water on demand? Cheddar and Junior h", 'gh:videos-5000-e/7683277849255513375', '2026-12-31T16:06:00.000Z', true, true],
  ['p_cat_20261231_k2750', 'scorpbrasil', "Só mãe e pai de pet vai entender a felicidade", 'gh:videos-5000-e/7197486677789592838', '2026-12-31T16:05:00.000Z', true, true],
  ['p_cat_20261231_k2751', 'scorpbrasil', "First then he hydrates? is on NOW on", 'gh:videos-5000-e/7469499542371585310', '2026-12-31T16:04:00.000Z', true, true],
  ['p_cat_20261231_k2752', 'scorpbrasil', "Isso é Rio Quente Resorts!", 'gh:videos-5000-e/7662191697681599765', '2026-12-31T16:03:00.000Z', true, true],
  ['p_cat_20261231_k2753', 'scorpbrasil', "Marque aqui o seu contato de emergência que sempre acaba na emergênci", 'gh:videos-5000-e/7676539055118486804', '2026-12-31T16:02:00.000Z', true, true],
  ['p_cat_20261231_k2754', 'scorpbrasil', "On safari in the Pantanal, photographer Sandesh Kadur noticed a black", 'gh:videos-5000-e/7686586386287201550', '2026-12-31T16:01:00.000Z', true, true],
  ['p_cat_20261231_k2755', 'scorpbrasil', "Com a sua ajuda, conseguimos impactar muitos pets da minha ONG parcei", 'gh:videos-5000-e/7587416040615759125', '2026-12-31T16:00:00.000Z', true, true],
  ['p_cat_20261231_k2756', 'scorpbrasil', "Sabor marcante e recheio caprichado, a torta de carne seca com abóbor", 'gh:videos-5000-e/7596035234483719445', '2026-12-31T15:59:00.000Z', true, true],
  ['p_cat_20261231_k2757', 'scorpbrasil', "CORRER na estrada NÃO ADIANTA! A gente pode provar. A ideia é bem si", 'gh:videos-5000-e/7449373044616744198', '2026-12-31T15:58:00.000Z', true, true],
  ['p_cat_20261231_k2758', 'scorpbrasil', "UTILIDADE PÚBLICA As filas enormes no embarque internacional do", 'gh:videos-5000-e/7544121695922048312', '2026-12-31T15:57:00.000Z', true, true],
  ['p_cat_20261231_k2759', 'scorppodcasts', "Parte 1 -será o fim do mundo ?", 'gh:videos-5000-e/7593736570922880263', '2026-12-31T15:56:00.000Z', true, true],
  ['p_cat_20261231_k2760', 'scorpgames', "Kebrani", 'gh:videos-5000-e/7508548696540335365', '2026-12-31T15:55:00.000Z', true, true],
  ['p_cat_20261231_k2761', 'scorpcinema', "Além do Aranhaverso chegou à", 'gh:videos-5000-e/7717768194907196693', '2026-12-31T15:54:00.000Z', true, true],
  ['p_cat_20261231_k2762', 'scorpcinema', "Eliezer desaba ao admitir que nunca quis ser pai", 'gh:videos-5000-e/7715575845309451527', '2026-12-31T15:53:00.000Z', true, true],
  ['p_cat_20261231_k2763', 'scorpcinema', "VEM AÍ SEGUNDA TEMPORADA DE TREMEMBÉ! Marina Ruy Barbosa acaba de", 'gh:videos-5000-e/7716306685400206600', '2026-12-31T15:52:00.000Z', true, true],
  ['p_cat_20261231_k2764', 'scorpgames', "Erva doce ou cebola?", 'gh:videos-5000-e/7574511529693809938', '2026-12-31T15:51:00.000Z', true, true],
  ['p_cat_20261231_k2765', 'scorpgames', "Manda pro amigo que vai se impressionar", 'gh:videos-5000-e/7579002542567263495', '2026-12-31T15:50:00.000Z', true, true],
  ['p_cat_20261231_k2766', 'scorppodcasts', "Eu fico passada!!!", 'gh:videos-5000-e/7677970249899134226', '2026-12-31T15:49:00.000Z', true, true],
  ['p_cat_20261231_k2767', 'scorpcinema', "Paulo Vieira tem um convite pra você: maratonar as novas aventuras de", 'gh:videos-5000-e/7715078319699545364', '2026-12-31T15:48:00.000Z', true, true],
  ['p_cat_20261231_k2768', 'scorpcinema', "Para marcar o lançamento da 2ª temporada de Terra da Máfia no Paramou", 'gh:videos-5000-e/7696213541644143892', '2026-12-31T15:47:00.000Z', true, true],
  ['p_cat_20261231_k2769', 'scorpcinema', "SEM SURTAR! O Beco do Batman ficou pequeno com esse ENCONTRO DE MILHÕ", 'gh:videos-5000-e/7716676530507730197', '2026-12-31T15:46:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 180 shortsOnly.
const CATEGORY_SEED_POSTS_47 = [
  ['p_cat_20261231_k2770', 'scorpmusica', "Eu e quem kkk", 'gh:videos-5000-e/7161047851169008901', '2026-12-31T16:36:00.000Z', true, true],
  ['p_cat_20261231_k2771', 'scorpesportes', "Peso da luta batido, 77 kg! O Zé do facão tá preparado É amanhã", 'gh:videos-5000-e/7255700653870288133', '2026-12-31T16:35:00.000Z', true, true],
  ['p_cat_20261231_k2772', 'scorpgames', "Tipos de smartphone", 'gh:videos-5000-e/7397118889940897030', '2026-12-31T16:34:00.000Z', true, true],
  ['p_cat_20261231_k2773', 'scorpbrasil', "e nem é meme kkkk", 'gh:videos-5000-e/7420124261127294213', '2026-12-31T16:33:00.000Z', true, true],
  ['p_cat_20261231_k2774', 'scorpbrasil', "Assombração", 'gh:videos-5000-e/7525536704820825350', '2026-12-31T16:32:00.000Z', true, true],
  ['p_cat_20261231_k2775', 'scorpbrasil', "sempre assisto com ele", 'gh:videos-5000-e/7635772150212742420', '2026-12-31T16:31:00.000Z', true, true],
  ['p_cat_20261231_k2776', 'scorpbrasil', "Eu pensando que ia sair cedo pra assistir o jogo e vendo o patrão che", 'gh:videos-5000-e/7656101355228056853', '2026-12-31T16:30:00.000Z', true, true],
  ['p_cat_20261231_k2777', 'scorpesportes', "Diga não ao job", 'gh:videos-5000-e/7660857477033889042', '2026-12-31T16:29:00.000Z', true, true],
  ['p_cat_20261231_k2778', 'scorpbrasil', "eu sei que nesse frio vc ainda n tomou banho… to sentindo daqui", 'gh:videos-5000-e/7660991399029951764', '2026-12-31T16:28:00.000Z', true, true],
  ['p_cat_20261231_k2779', 'scorpculinaria', "Bica não perde uma oportunidade", 'gh:videos-5000-e/7667240052296125716', '2026-12-31T16:27:00.000Z', true, true],
  ['p_cat_20261231_k2780', 'scorpmemes', "que isssoooo?? KKKKKKK", 'gh:videos-5000-e/7690712624664775944', '2026-12-31T16:26:00.000Z', true, true],
  ['p_cat_20261231_k2781', 'scorpmemes', "Eles mudando COMPLETAMENTE quando chega alguém novo", 'gh:videos-5000-e/7691459682111737095', '2026-12-31T16:25:00.000Z', true, true],
  ['p_cat_20261231_k2782', 'scorpmemes', "Lançouuuuuuuu Foguete", 'gh:videos-5000-e/7702309699047181588', '2026-12-31T16:24:00.000Z', true, true],
  ['p_cat_20261231_k2783', 'scorpbrasil', "•• des... de pequininho kkkkkk", 'gh:videos-5000-e/7704679601057926420', '2026-12-31T16:23:00.000Z', true, true],
  ['p_cat_20261231_k2784', 'scorpcinema', "CLIMA DE NATAL! Timothée Chalamet e Zendaya soltaram a voz cantand", 'gh:videos-5000-e/7722978912816516370', '2026-12-31T16:22:00.000Z', true, true],
  ['p_cat_20261231_k2785', 'scorpculinaria', "Perfeição", 'gh:videos-5000-e/7713758043544112405', '2026-12-31T16:21:00.000Z', true, true],
  ['p_cat_20261231_k2786', 'scorpesportes', "Real Madrid 2016/17/18 The good old days Crédito: Real Mad", 'gh:videos-5000-e/7719595109364272385', '2026-12-31T16:20:00.000Z', true, true],
  ['p_cat_20261231_k2787', 'scorpgames', "Cabeça de cavalo irritando as pessoas", 'gh:videos-5000-e/7155251192908549381', '2026-12-31T16:19:00.000Z', true, true],
  ['p_cat_20261231_k2788', 'scorpnoticias', "Um tsunami metereológico engoliu a faixa de areia das praias de", 'gh:videos-5000-e/7723412247443229953', '2026-12-31T16:18:00.000Z', true, true],
  ['p_cat_20261231_k2789', 'scorpviagens', "Até o cachorro entrou na conta Trecho da minha conversa no Sem Cens", 'gh:videos-5000-e/7719643358209068310', '2026-12-31T16:17:00.000Z', true, true],
  ['p_cat_20261231_k2790', 'scorpcinema', "QUE DUPLA! Michael B. Jordan e Austin Butler foram flagrados grava", 'gh:videos-5000-e/7725228550831328519', '2026-12-31T16:16:00.000Z', true, true],
  ['p_cat_20261231_k2791', 'scorpculinaria', "Esse produtinho salva a vida", 'gh:videos-5000-e/7723622451405393153', '2026-12-31T16:15:00.000Z', true, true],
  ['p_cat_20261231_k2792', 'scorpesportes', "SERÁ QUE A FATIADA DO VICTOR LOPES TÁ EM DIA? Após não fazer NENH", 'gh:videos-5000-e/7724430245687872769', '2026-12-31T16:14:00.000Z', true, true],
  ['p_cat_20261231_k2793', 'scorpnoticias', "Meet the Orso", 'gh:videos-5000-e/7719176843957472545', '2026-12-31T16:13:00.000Z', true, true],
  ['p_cat_20261231_k2794', 'scorpviagens', "sabia que a erva mate da seleção Argentina é brasileira?", 'gh:videos-5000-e/7703247999949901076', '2026-12-31T16:12:00.000Z', true, true],
  ['p_cat_20261231_k2795', 'scorpcinema', "'Valiriano é minha língua materna', e o resto é história", 'gh:videos-5000-e/7719638603965549842', '2026-12-31T16:11:00.000Z', true, true],
  ['p_cat_20261231_k2796', 'scorpculinaria', "Minha cor é a 03", 'gh:videos-5000-e/7713027844137323797', '2026-12-31T16:10:00.000Z', true, true],
  ['p_cat_20261231_k2797', 'scorpesportes', "Quem fez, fez, né rapaziada?! dia 99 de dezembro, po", 'gh:videos-5000-e/7724825208493837620', '2026-12-31T16:09:00.000Z', true, true],
  ['p_cat_20261231_k2798', 'scorpgames', "elas estavam brincando! f", 'gh:videos-5000-e/7640166959291714837', '2026-12-31T16:08:00.000Z', true, true],
  ['p_cat_20261231_k2799', 'scorpnoticias', "Um motociclista utilizando uma bolsa de entregas realizou um assalto", 'gh:videos-5000-e/7725212551218203924', '2026-12-31T16:07:00.000Z', true, true],
  ['p_cat_20261231_k2800', 'scorpviagens', "Você já conhece a Praia da Reserva, no Rio de Janeiro? Entre a Ba", 'gh:videos-5000-e/7724459700481166599', '2026-12-31T16:06:00.000Z', true, true],
  ['p_cat_20261231_k2801', 'scorpcinema', "92% de aprovação. É o destino do Batman ser sempre aclamado, né?", 'gh:videos-5000-e/7721818809757240584', '2026-12-31T16:05:00.000Z', true, true],
  ['p_cat_20261231_k2802', 'scorpculinaria', "Perfeito pro Natal", 'gh:videos-5000-e/7713757280000396564', '2026-12-31T16:04:00.000Z', true, true],
  ['p_cat_20261231_k2803', 'scorpesportes', "Alerta de polêmica a galera do de sola a dez ficou p com a decis", 'gh:videos-5000-e/7724430211080654081', '2026-12-31T16:03:00.000Z', true, true],
  ['p_cat_20261231_k2804', 'scorpgames', "Fui amassado no Blood Strike", 'gh:videos-5000-e/7585801483250257173', '2026-12-31T16:02:00.000Z', true, true],
  ['p_cat_20261231_k2805', 'scorpnoticias', "Um elefante-marinho chamou a atenção de quem estava na praia de Niter", 'gh:videos-5000-e/7724378774988410130', '2026-12-31T16:01:00.000Z', true, true],
  ['p_cat_20261231_k2806', 'scorpviagens', "Dormir na Islândia é não faz parte do ROTEIRO Toda vez que a", 'gh:videos-5000-f/7622668176299527444', '2026-12-31T16:00:00.000Z', true, true],
  ['p_cat_20261231_k2807', 'scorpcinema', "A coleção cresceu, mas o xodó continua sendo o Superman que deu orige", 'gh:videos-5000-f/7721865376786582791', '2026-12-31T15:59:00.000Z', true, true],
  ['p_cat_20261231_k2808', 'scorpculinaria', "Minha cor é a 03", 'gh:videos-5000-f/7724365391568440596', '2026-12-31T15:58:00.000Z', true, true],
  ['p_cat_20261231_k2809', 'scorpesportes', "A verdade é que o Luva tem MUITA moral! Simplesmente CR7 parando", 'gh:videos-5000-f/7724474427366313268', '2026-12-31T15:57:00.000Z', true, true],
  ['p_cat_20261231_k2810', 'scorpgames', "Se divirta no One State! Baixe na bio do perfil", 'gh:videos-5000-f/7623561222734187796', '2026-12-31T15:56:00.000Z', true, true],
  ['p_cat_20261231_k2811', 'scorpviagens', "MELHOR ROTEIRO e PREÇO bom 3 países, ilha paradisíaca + SAFARI", 'gh:videos-5000-f/7601206447254392071', '2026-12-31T15:55:00.000Z', true, true],
  ['p_cat_20261231_k2812', 'scorpcinema', "Infelizmente o Eric Dane nos deixou essa semana Greys Anatomy", 'gh:videos-5000-f/7609332161182731521', '2026-12-31T15:54:00.000Z', true, true],
  ['p_cat_20261231_k2813', 'scorpculinaria', "Publicidade | Natal merece uma salada de maionese de respeito! E a BA", 'gh:videos-5000-f/7722246846713826580', '2026-12-31T15:53:00.000Z', true, true],
  ['p_cat_20261231_k2814', 'scorpesportes', "Foi contra o Bahia que Dimitri Payet marcou seus últimos gols na carr", 'gh:videos-5000-f/7724160205881134388', '2026-12-31T15:52:00.000Z', true, true],
  ['p_cat_20261231_k2815', 'scorpgames', "Quem deveria vir no próximo?", 'gh:videos-5000-f/7607585386960866580', '2026-12-31T15:51:00.000Z', true, true],
  ['p_cat_20261231_k2816', 'scorpnoticias', "Meet the VEJA Atlas: Four new styles exploring different leather", 'gh:videos-5000-f/7704330875248430368', '2026-12-31T15:50:00.000Z', true, true],
  ['p_cat_20261231_k2817', 'scorpviagens', "Uma praia de DIAMANTES? Lembrando que todos os meus seguidores tem", 'gh:videos-5000-f/7619802405391142164', '2026-12-31T15:49:00.000Z', true, true],
  ['p_cat_20261231_k2818', 'scorpcinema', "QUE REFLEXO! Jack Black quase foi ao chão com um escorregão na ne", 'gh:videos-5000-f/7722522553771707654', '2026-12-31T15:48:00.000Z', true, true],
  ['p_cat_20261231_k2819', 'scorpculinaria', "Um dos melhores BB cream que já usei", 'gh:videos-5000-f/7718591183496383765', '2026-12-31T15:47:00.000Z', true, true],
  ['p_cat_20261231_k2820', 'scorpgames', "Desafio da bola e do ovo", 'gh:videos-5000-f/7585309853350907157', '2026-12-31T15:46:00.000Z', true, true],
  ['p_cat_20261231_k2821', 'scorpnoticias', "FEZ A DIFERENÇA - Cris Galo elege o retorno do volante Fred como o me", 'gh:videos-5000-f/7725147073133432065', '2026-12-31T15:45:00.000Z', true, true],
  ['p_cat_20261231_k2822', 'scorpviagens', "Quem aí curtiu o resultado?", 'gh:videos-5000-f/7602239107032435986', '2026-12-31T15:44:00.000Z', true, true],
  ['p_cat_20261231_k2823', 'scorpcinema', "DUNA 1984 x DUNA 2021! O elenco do clássico de David Lynch lado a", 'gh:videos-5000-f/7721494603785932052', '2026-12-31T15:43:00.000Z', true, true],
  ['p_cat_20261231_k2824', 'scorpculinaria', "publi PROVANDO CHOCOTONE E PANETONE VEGANO SEM LEITE, SEM LACTOSE E", 'gh:videos-5000-f/7714080306374003975', '2026-12-31T15:42:00.000Z', true, true],
  ['p_cat_20261231_k2825', 'scorpesportes', "Samuel Lino, herói dos títulos brasileiros do Flamengo em 2025 e 2026", 'gh:videos-5000-f/7724159551053827334', '2026-12-31T15:41:00.000Z', true, true],
  ['p_cat_20261231_k2826', 'scorpgames', "Corrida dos Bichos já tá disponível no e o PaulinhoPO", 'gh:videos-5000-f/7672804221577743636', '2026-12-31T15:40:00.000Z', true, true],
  ['p_cat_20261231_k2827', 'scorpnoticias', "2026 - PAULA - NOVA VERSÃO - (OFICIAL) INSTAGRAM E TIKTOK Imagens", 'gh:videos-5000-f/7724729382593416449', '2026-12-31T15:39:00.000Z', true, true],
  ['p_cat_20261231_k2828', 'scorpviagens', "Depois de visitar 20 estados brasileiros esse é o meu veredito M", 'gh:videos-5000-f/7714498805617446150', '2026-12-31T15:38:00.000Z', true, true],
  ['p_cat_20261231_k2829', 'scorpcinema', "O ROBBY VOLTOU! Saiu o trailer oficial da 3ª temporada de “The Pit", 'gh:videos-5000-f/7721826423689743624', '2026-12-31T15:37:00.000Z', true, true],
  ['p_cat_20261231_k2830', 'scorpculinaria', "É perfeita", 'gh:videos-5000-f/7714874823238896916', '2026-12-31T15:36:00.000Z', true, true],
  ['p_cat_20261231_k2831', 'scorpesportes', "'UAU' Walker Kassler, pivô do Los Angeles Lakers, não escondeu sua", 'gh:videos-5000-f/7724821713195715848', '2026-12-31T15:35:00.000Z', true, true],
  ['p_cat_20261231_k2832', 'scorpgames', "cantor desde sempre", 'gh:videos-5000-f/7655441155974450453', '2026-12-31T15:34:00.000Z', true, true],
  ['p_cat_20261231_k2833', 'scorpnoticias', "16 Rue La Vieuville, 75018 Paris", 'gh:videos-5000-f/7690608540343455009', '2026-12-31T15:33:00.000Z', true, true],
  ['p_cat_20261231_k2834', 'scorpviagens', "Dica para quem gosta de samba em Salvador", 'gh:videos-5000-f/7671079710033513749', '2026-12-31T15:32:00.000Z', true, true],
  ['p_cat_20261231_k2835', 'scorpcinema', "“Eu sou um perdedor, amor.” — ESSA MÚSICAA ENCAIXOU MUITO BEM NA TRIL", 'gh:videos-5000-f/7673300532135562512', '2026-12-31T15:31:00.000Z', true, true],
  ['p_cat_20261231_k2836', 'scorpculinaria', "Oi, tudo bem? Bora pra terapia?", 'gh:videos-5000-f/7718886626931363092', '2026-12-31T15:30:00.000Z', true, true],
  ['p_cat_20261231_k2837', 'scorpgames', "era melhor ficar sem saber", 'gh:videos-5000-f/7649896543629200670', '2026-12-31T15:29:00.000Z', true, true],
  ['p_cat_20261231_k2838', 'scorpnoticias', "Imigrantes cubanos da comunidade de Little Havana, em Miami, saíram", 'gh:videos-5000-f/7724320074080783637', '2026-12-31T15:28:00.000Z', true, true],
  ['p_cat_20261231_k2839', 'scorpviagens', "Como lavamos roupa no", 'gh:videos-5000-f/7573811594203876626', '2026-12-31T15:27:00.000Z', true, true],
  ['p_cat_20261231_k2840', 'scorpcinema', "O KEVIN VIROU DJ! Macaulay Culkin assumiu as pick-ups numa festa d", 'gh:videos-5000-f/7722623687978962184', '2026-12-31T15:26:00.000Z', true, true],
  ['p_cat_20261231_k2841', 'scorpculinaria', "Esse fixador é nota mil", 'gh:videos-5000-f/7713028539351633173', '2026-12-31T15:25:00.000Z', true, true],
  ['p_cat_20261231_k2842', 'scorpesportes', "O ESPORTE INTERATIVO RAIZ ERA FOD Impossível não rir com o VSR ch", 'gh:videos-5000-f/7719592729579310337', '2026-12-31T15:24:00.000Z', true, true],
  ['p_cat_20261231_k2843', 'scorpgames', "Kkkkkkkkkkkkkkkkkkkkkkkkk", 'gh:videos-5000-f/7655690362375163166', '2026-12-31T15:23:00.000Z', true, true],
  ['p_cat_20261231_k2844', 'scorpnoticias', "Always looking good wearing the VEJA x Magliano collab", 'gh:videos-5000-f/7694663781913283872', '2026-12-31T15:22:00.000Z', true, true],
  ['p_cat_20261231_k2845', 'scorpviagens', "Vim passar o Natal em Portugal e descobri uma vila medieval dentro de", 'gh:videos-5000-f/7721407064794352918', '2026-12-31T15:21:00.000Z', true, true],
  ['p_cat_20261231_k2846', 'scorpcinema', "Meu olho tremendo nos dois universos Último episódio da segunda tem", 'gh:videos-5000-f/7719165209088232725', '2026-12-31T15:20:00.000Z', true, true],
  ['p_cat_20261231_k2847', 'scorpculinaria', "Essas escovas são maravilhosas", 'gh:videos-5000-f/7724426283555360021', '2026-12-31T15:19:00.000Z', true, true],
  ['p_cat_20261231_k2848', 'scorpesportes', "QUEM LIGOU PARA O GABIGOL? O perfil de desenho do Lil Gabi postou", 'gh:videos-5000-f/7724830149866261812', '2026-12-31T15:18:00.000Z', true, true],
  ['p_cat_20261231_k2849', 'scorpgames', "Kkkkkkkkk", 'gh:videos-5000-f/7657296584538918175', '2026-12-31T15:17:00.000Z', true, true],
  ['p_cat_20261231_k2850', 'scorpnoticias', "Um vídeo registrado por uma testemunha nas primeiras horas da manhã", 'gh:videos-5000-f/7724332156058684678', '2026-12-31T15:16:00.000Z', true, true],
  ['p_cat_20261231_k2851', 'scorpviagens', "QUAL A PRAIA MAIS AZUL que você já visitou? Essas aqui foram algumas", 'gh:videos-5000-f/7674620667639237908', '2026-12-31T15:15:00.000Z', true, true],
  ['p_cat_20261231_k2852', 'scorpcinema', "Sua esposa também pede sua opinião só pra decidir o contrário? P", 'gh:videos-5000-f/7713911997359803649', '2026-12-31T15:14:00.000Z', true, true],
  ['p_cat_20261231_k2853', 'scorpculinaria', "Não queima , não gruda e passa qqr tipo de tecido", 'gh:videos-5000-f/7724111602810768661', '2026-12-31T15:13:00.000Z', true, true],
  ['p_cat_20261231_k2854', 'scorpesportes', "Simplesmente Vinicius Jr. e Serge Ibaka se encontraram nas férias e m", 'gh:videos-5000-f/7724793617134521621', '2026-12-31T15:12:00.000Z', true, true],
  ['p_cat_20261231_k2855', 'scorpgames', "Assim é fácil demais", 'gh:videos-5000-f/7719265656322952454', '2026-12-31T15:11:00.000Z', true, true],
  ['p_cat_20261231_k2856', 'scorpnoticias', "Pavinatto: 'O comete toda sorte de inconstitucionalidades sem fu", 'gh:videos-5000-f/7725267585595411732', '2026-12-31T15:10:00.000Z', true, true],
  ['p_cat_20261231_k2857', 'scorpviagens', "o melhor da Argentina é a parte menos conhecida dela", 'gh:videos-5000-f/7705196828383317269', '2026-12-31T15:09:00.000Z', true, true],
  ['p_cat_20261231_k2858', 'scorpcinema', "A MÃO DO VOLDEMORT! O ator Ashley Bagley mostrou nas redes os basti", 'gh:videos-5000-f/7724413146386976052', '2026-12-31T15:08:00.000Z', true, true],
  ['p_cat_20261231_k2859', 'scorpculinaria', "Agora ninguém mais erra no tom de pele", 'gh:videos-5000-f/7725207640011181332', '2026-12-31T15:07:00.000Z', true, true],
  ['p_cat_20261231_k2860', 'scorpesportes', "Golaços de Wellington Rato e Memphis em São Paulo x Corinthians. Lemb", 'gh:videos-5000-f/7724161612227071233', '2026-12-31T15:06:00.000Z', true, true],
  ['p_cat_20261231_k2861', 'scorpgames', "Joguei o Free fire na Vida Real", 'gh:videos-5000-f/7281015944732822790', '2026-12-31T15:05:00.000Z', true, true],
  ['p_cat_20261231_k2862', 'scorpnoticias', "A torre de 36 metros da Igreja de São Gonçalo do Porto, em Cuiabá (MT", 'gh:videos-5000-f/7725150689449479445', '2026-12-31T15:04:00.000Z', true, true],
  ['p_cat_20261231_k2863', 'scorpviagens', "Já salva esse vídeo antes da sua próxima viagem! Escolher o assent", 'gh:videos-5000-f/7617257277023653127', '2026-12-31T15:03:00.000Z', true, true],
  ['p_cat_20261231_k2864', 'scorpcinema', "Fica comigo, fica comigo O Espetacular Homem aranha 2", 'gh:videos-5000-f/7607998975248977169', '2026-12-31T15:02:00.000Z', true, true],
  ['p_cat_20261231_k2865', 'scorpculinaria', "Deixa a pele super hidratada e com glow", 'gh:videos-5000-f/7725206762588065045', '2026-12-31T15:01:00.000Z', true, true],
  ['p_cat_20261231_k2866', 'scorpesportes', "90 MINUTOS NO CALDERÓN DE LA BRUJA É MUITO TEMPO!", 'gh:videos-5000-f/7724798991082294548', '2026-12-31T15:00:00.000Z', true, true],
  ['p_cat_20261231_k2867', 'scorpgames', "DO BROOOONXS! Brasil Plus Esportes", 'gh:videos-5000-f/7718598815795776820', '2026-12-31T14:59:00.000Z', true, true],
  ['p_cat_20261231_k2868', 'scorpnoticias', "Passageiros da Linha 7-Rubi, operada pela TIC Trens, enfrentaram inte", 'gh:videos-5000-f/7725258965830864134', '2026-12-31T14:58:00.000Z', true, true],
  ['p_cat_20261231_k2869', 'scorpviagens', "10 restaurantes para dates em Salvador", 'gh:videos-5000-f/7660132088523361554', '2026-12-31T14:57:00.000Z', true, true],
  ['p_cat_20261231_k2870', 'scorpcinema', "Você também é assim? Garanta ofertas da Mega Promoção 11.11 da SHEIN", 'gh:videos-5000-f/7704002638173457670', '2026-12-31T14:56:00.000Z', true, true],
  ['p_cat_20261231_k2871', 'scorpculinaria', "BOLO DE LIMÃO Último episódio da nossa série de Bolos caseiros!! E ho", 'gh:videos-5000-f/7666589682750262549', '2026-12-31T14:55:00.000Z', true, true],
  ['p_cat_20261231_k2872', 'scorpesportes', "Morreu nesta quarta-feira (30), aos 68 anos, Eduardo Vassoura, ex-dir", 'gh:videos-5000-f/7725262395567787316', '2026-12-31T14:54:00.000Z', true, true],
  ['p_cat_20261231_k2873', 'scorpgames', "Imagina acampar com esses malucos", 'gh:videos-5000-f/7653528136902069535', '2026-12-31T14:53:00.000Z', true, true],
  ['p_cat_20261231_k2874', 'scorpnoticias', "VEJA x Pink and yellow tones, contasting laces and disti", 'gh:videos-5000-f/7708803877839080737', '2026-12-31T14:52:00.000Z', true, true],
  ['p_cat_20261231_k2875', 'scorpviagens', "A vida NÃO ESPERA e os anos passam rápido! Então VIVAAAA!", 'gh:videos-5000-f/7614368443831307528', '2026-12-31T14:51:00.000Z', true, true],
  ['p_cat_20261231_k2876', 'scorpcinema', "CHEIO DE FOFOQUINHAS! e comentaram sobre os dor", 'gh:videos-5000-f/7722290568524500244', '2026-12-31T14:50:00.000Z', true, true],
  ['p_cat_20261231_k2877', 'scorpculinaria', "Primeiro episódio da minha série de biscoitos e hoje eu te ensino: Ca", 'gh:videos-5000-f/7684672151047228692', '2026-12-31T14:49:00.000Z', true, true],
  ['p_cat_20261231_k2878', 'scorpesportes', "EITA! Durante o World Sports Summit, Paul Pogba falou sobre sua tra", 'gh:videos-5000-f/7724734550420606214', '2026-12-31T14:48:00.000Z', true, true],
  ['p_cat_20261231_k2879', 'scorpgames', "Achou que o mundo tava acabando? Corre pra assistir a nova temporada", 'gh:videos-5000-f/7618694912577473813', '2026-12-31T14:47:00.000Z', true, true],
  ['p_cat_20261231_k2880', 'scorpnoticias', "Our VEJA store in Lisbon", 'gh:videos-5000-f/7695792359006604576', '2026-12-31T14:46:00.000Z', true, true],
  ['p_cat_20261231_k2881', 'scorpcinema', "A única cena do filme em que o T-800 e o T-1000 falam um com o outro", 'gh:videos-5000-f/7608320620710874369', '2026-12-31T14:45:00.000Z', true, true],
  ['p_cat_20261231_k2882', 'scorpculinaria', "Mousse de chocolate fácil, aerada, sem leite/ sem lactose & vegana", 'gh:videos-5000-f/7668714570952822024', '2026-12-31T14:44:00.000Z', true, true],
  ['p_cat_20261231_k2883', 'scorpesportes', "Assim foi o recado de Diógenes em sua estreia pelo Santos Que suas", 'gh:videos-5000-f/7725146200923491590', '2026-12-31T14:43:00.000Z', true, true],
  ['p_cat_20261231_k2884', 'scorpgames', "Simplesmente giuh", 'gh:videos-5000-f/7709906456396549396', '2026-12-31T14:42:00.000Z', true, true],
  ['p_cat_20261231_k2885', 'scorpnoticias', "The Atlas. Available online and in-store", 'gh:videos-5000-f/7712873950497230119', '2026-12-31T14:41:00.000Z', true, true],
  ['p_cat_20261231_k2886', 'scorpesportes', "ISSO TÁ BOM DEMAIS KKKKKK! O filhão do Vagner Love aproveitou que o", 'gh:videos-5000-f/7723993273819319570', '2026-12-31T14:40:00.000Z', true, true],
  ['p_cat_20261231_k2887', 'scorpesportes', "COMO O ADAM TRAUTMAN FEZ ISSO?! ⁣ ⁣ : - ao vivo na ESPN 2", 'gh:videos-5000-f/7721523615048469778', '2026-12-31T14:39:00.000Z', true, true],
  ['p_cat_20261231_k2888', 'scorpesportes', "This happened mid heat", 'gh:videos-5000-f/7695672970777218334', '2026-12-31T14:38:00.000Z', true, true],
  ['p_cat_20261231_k2889', 'scorpesportes', "Just one step at a time", 'gh:videos-5000-f/7712053568831819030', '2026-12-31T14:37:00.000Z', true, true],
  ['p_cat_20261231_k2890', 'scorpesportes', "Unfortunately, you can't do that", 'gh:videos-5000-f/7708237982507093279', '2026-12-31T14:36:00.000Z', true, true],
  ['p_cat_20261231_k2891', 'scorpesportes', "Estrela mundial, a Kamilla Cardoso explica pra gente como é a posição", 'gh:videos-5000-f/7392223973154671877', '2026-12-31T14:35:00.000Z', true, true],
  ['p_cat_20261231_k2892', 'scorpesportes', "O homem chegou ao Brasil e convocou a Nação pra sábado na Fonte. Co", 'gh:videos-5000-f/7709920323319303444', '2026-12-31T14:34:00.000Z', true, true],
  ['p_cat_20261231_k2893', 'scorpesportes', "Uma recepção espetacular, 𝟵𝟬 𝗺𝗶𝗻𝘂𝘁𝗼𝘀 de apoio incessante e a certeza", 'gh:videos-5000-f/7678907018727427336', '2026-12-31T14:33:00.000Z', true, true],
  ['p_cat_20261231_k2894', 'scorpesportes', "Dizem por aí que a torcida do Leão…", 'gh:videos-5000-f/7617169497127980296', '2026-12-31T14:32:00.000Z', true, true],
  ['p_cat_20261231_k2895', 'scorpesportes', "Aqui tem goleiro", 'gh:videos-5000-f/7666093959147457810', '2026-12-31T14:31:00.000Z', true, true],
  ['p_cat_20261231_k2896', 'scorpesportes', "Esse encontro aqui foi bizarro kkkkkkkkkkk", 'gh:videos-5000-f/7724797447586843925', '2026-12-31T14:30:00.000Z', true, true],
  ['p_cat_20261231_k2897', 'scorpesportes', "CUIDADO COM O RUGIDO DO LEÃO, COUSINS : Ao vivo no", 'gh:videos-5000-f/7721598690003045638', '2026-12-31T14:29:00.000Z', true, true],
  ['p_cat_20261231_k2898', 'scorpesportes', "Even the camera man gave up on him", 'gh:videos-5000-f/7692188264366607646', '2026-12-31T14:28:00.000Z', true, true],
  ['p_cat_20261231_k2899', 'scorpesportes', "The persistence behind the perfect clip", 'gh:videos-5000-f/7718052852895321346', '2026-12-31T14:27:00.000Z', true, true],
  ['p_cat_20261231_k2900', 'scorpesportes', "Out goes the mouthguard", 'gh:videos-5000-f/7718563932427881741', '2026-12-31T14:26:00.000Z', true, true],
  ['p_cat_20261231_k2901', 'scorpesportes', "Movimentação de bola perfeito da Seleção Brasileira pro", 'gh:videos-5000-f/7542321399281487160', '2026-12-31T14:25:00.000Z', true, true],
  ['p_cat_20261231_k2902', 'scorpesportes', "É HOJE! FLA-FLU na final do Carioca! VAAAAMOOSSS,", 'gh:videos-5000-f/7696223265177619719', '2026-12-31T14:24:00.000Z', true, true],
  ['p_cat_20261231_k2903', 'scorpesportes', "Uma atuação gigante do meu goleiro cria do Bem demais", 'gh:videos-5000-f/7694452328899906822', '2026-12-31T14:23:00.000Z', true, true],
  ['p_cat_20261231_k2904', 'scorpesportes', "Dizem por aí que a torcida do Leão…", 'gh:videos-5000-f/7621174189927517460', '2026-12-31T14:22:00.000Z', true, true],
  ['p_cat_20261231_k2905', 'scorpesportes', "Um dos nossos. PARA SEMPRE. : / EC Vitória", 'gh:videos-5000-f/7713747559616875794', '2026-12-31T14:21:00.000Z', true, true],
  ['p_cat_20261231_k2906', 'scorpesportes', "YURI VAI JOGAR CONTRA O CORINTHIANS ANO QUE VEM? O Hugo falou sobr", 'gh:videos-5000-f/7724096824184818996', '2026-12-31T14:20:00.000Z', true, true],
  ['p_cat_20261231_k2907', 'scorpmusica', "NO PUEDO con este treeend!!! Que risaaaa kkkk", 'gh:videos-5000-f/7314421449954151686', '2026-12-31T14:19:00.000Z', true, true],
  ['p_cat_20261231_k2908', 'scorpmusica', "VÍCIO", 'gh:videos-5000-f/7585607785979694343', '2026-12-31T14:18:00.000Z', true, true],
  ['p_cat_20261231_k2909', 'scorpmusica', "Vai vai sentando, quicando e jogando pra trás", 'gh:videos-5000-f/7248743457798294789', '2026-12-31T14:17:00.000Z', true, true],
  ['p_cat_20261231_k2910', 'scorpmusica', "Turquia esteve vidrada essa noite", 'gh:videos-5000-f/7510369037008801029', '2026-12-31T14:16:00.000Z', true, true],
  ['p_cat_20261231_k2911', 'scorpmusica', "Loading… Tomorrowland Brasil 12/10 21:45 BRT", 'gh:videos-5000-f/7559083682271694092', '2026-12-31T14:15:00.000Z', true, true],
  ['p_cat_20261231_k2912', 'scorpmusica', "Desliza' no posto tem um gostinho diferente. E o katseye mexeu com a", 'gh:videos-5000-f/7561141267736956171', '2026-12-31T14:14:00.000Z', true, true],
  ['p_cat_20261231_k2913', 'scorpmusica', "O que eu tava falando…", 'gh:videos-5000-f/7365651603270929670', '2026-12-31T14:13:00.000Z', true, true],
  ['p_cat_20261231_k2914', 'scorpmusica', "De volta na Trend de ARREPENDIDAÇO", 'gh:videos-5000-f/7616780327196855570', '2026-12-31T14:12:00.000Z', true, true],
  ['p_cat_20261231_k2915', 'scorpmusica', "Entre palavras não ditas, tantas palavras de amor… essa paixão é anti", 'gh:videos-5000-f/7496986224092138757', '2026-12-31T14:11:00.000Z', true, true],
  ['p_cat_20261231_k2916', 'scorpmusica', "Uiiii", 'gh:videos-5000-f/7704365021463137588', '2026-12-31T14:10:00.000Z', true, true],
  ['p_cat_20261231_k2917', 'scorpmusica', "Tem pituuuuuu?", 'gh:videos-5000-f/7562361483053501717', '2026-12-31T14:09:00.000Z', true, true],
  ['p_cat_20261231_k2918', 'scorpmusica', "A vida pode ser brutal, mas a gnt sempre encontra o paraíso, quantas", 'gh:videos-5000-f/7633922569711881492', '2026-12-31T14:08:00.000Z', true, true],
  ['p_cat_20261231_k2919', 'scorpmusica', "Quando Alô é grade é melhor coisa do mundo", 'gh:videos-5000-f/7666451175494978824', '2026-12-31T14:07:00.000Z', true, true],
  ['p_cat_20261231_k2920', 'scorpmusica', "Knows it", 'gh:videos-5000-f/7522598924859886904', '2026-12-31T14:06:00.000Z', true, true],
  ['p_cat_20261231_k2921', 'scorpmusica', "Quer me proibir de entrar na casa dele, é mole? S", 'gh:videos-5000-f/7675373548516543751', '2026-12-31T14:05:00.000Z', true, true],
  ['p_cat_20261231_k2922', 'scorpmusica', "Só deixando claro quem é o verdadeiro dono do Príncipe Forte Bar", 'gh:videos-5000-f/7702103860336266502', '2026-12-31T14:04:00.000Z', true, true],
  ['p_cat_20261231_k2923', 'scorpmusica', "Transbordando gratidão pelo carinho que estou recebendo com o Tiny De", 'gh:videos-5000-f/7563799810499710226', '2026-12-31T14:03:00.000Z', true, true],
  ['p_cat_20261231_k2924', 'scorpmusica', "Ela chegou Minha Gata já tá no ar! agora é com vocês. Foguete", 'gh:videos-5000-f/7600940430846364946', '2026-12-31T14:02:00.000Z', true, true],
  ['p_cat_20261231_k2925', 'scorpmusica', "PSIRICO EUROPA TOUR 19/06 Milão, ITÁLIA 20/06 Madri, ES", 'gh:videos-5000-f/7647269460549717255', '2026-12-31T14:01:00.000Z', true, true],
  ['p_cat_20261231_k2926', 'scorpmusica', "No me lo esperaba! Pluma gracias, amigo!!", 'gh:videos-5000-f/7353289736716340485', '2026-12-31T14:00:00.000Z', true, true],
  ['p_cat_20261231_k2927', 'scorpmusica', "Parece que o Vin Diesel curtiu “Vai Sentando", 'gh:videos-5000-f/7234638488191241477', '2026-12-31T13:59:00.000Z', true, true],
  ['p_cat_20261231_k2928', 'scorpmusica', "Vidrado em você", 'gh:videos-5000-f/7490954806186478854', '2026-12-31T13:58:00.000Z', true, true],
  ['p_cat_20261231_k2929', 'scorpmusica', "Come to the new Tomorrowland’s stage with me", 'gh:videos-5000-f/7528911534177717560', '2026-12-31T13:57:00.000Z', true, true],
  ['p_cat_20261231_k2930', 'scorpmusica', "Brazil in the house! ganhou o mundo", 'gh:videos-5000-f/7572333055742987528', '2026-12-31T13:56:00.000Z', true, true],
  ['p_cat_20261231_k2931', 'scorpmusica', "Olha quem soltou seu TBT hoje, e ainda disse que está com saudades!", 'gh:videos-5000-f/7302143324473920774', '2026-12-31T13:55:00.000Z', true, true],
  ['p_cat_20261231_k2932', 'scorpmusica', "Quem aí já fez a trend de arrependidaço?", 'gh:videos-5000-f/7615767400440401172', '2026-12-31T13:54:00.000Z', true, true],
  ['p_cat_20261231_k2933', 'scorpmusica', "Do fundo do baú bb!!! Balada é o nome dela…", 'gh:videos-5000-f/7465787666135567621', '2026-12-31T13:53:00.000Z', true, true],
  ['p_cat_20261231_k2934', 'scorpmusica', "Uiii, do nadaaaa", 'gh:videos-5000-f/7704769470979443989', '2026-12-31T13:52:00.000Z', true, true],
  ['p_cat_20261231_k2935', 'scorpmusica', "Soooou das cuelhaaaaas !!", 'gh:videos-5000-f/7571417772958207253', '2026-12-31T13:51:00.000Z', true, true],
  ['p_cat_20261231_k2936', 'scorpmusica', "Bota no 150awnnnn", 'gh:videos-5000-f/7641737677661916423', '2026-12-31T13:50:00.000Z', true, true],
  ['p_cat_20261231_k2937', 'scorpmusica', "Essa aqui eu te dedico, minha nega Temoteo ‍ ‍ ‍ ‍", 'gh:videos-5000-f/7649804590245809426', '2026-12-31T13:49:00.000Z', true, true],
  ['p_cat_20261231_k2938', 'scorpmusica', "Lost ( & Vintage Culture Edit) available on SoundCloud", 'gh:videos-5000-f/7479453643960241413', '2026-12-31T13:48:00.000Z', true, true],
  ['p_cat_20261231_k2939', 'scorpmusica', "O nome dela é Displicente", 'gh:videos-5000-f/7701348731949534485', '2026-12-31T13:47:00.000Z', true, true],
  ['p_cat_20261231_k2940', 'scorpmusica', "Com muito orgulho, apresento a estreia da nova temporada do meu progr", 'gh:videos-5000-f/7567765410842709256', '2026-12-31T13:46:00.000Z', true, true],
  ['p_cat_20261231_k2941', 'scorpbrasil', "Se você já visitou um cemitério, deve ter encontrado alguns símbolos", 'gh:videos-5000-f/7386672906551545093', '2026-12-31T13:45:00.000Z', true, true],
  ['p_cat_20261231_k2942', 'scorpbrasil', "Você sabia que tem um trem turístico que parte da Estação da Luz, em", 'gh:videos-5000-f/7479811657917615365', '2026-12-31T13:44:00.000Z', true, true],
  ['p_cat_20261231_k2943', 'scorpbrasil', "Partiu? Deixei no link da bio um post com mais motivos para conhece", 'gh:videos-5000-f/7109846920633322758', '2026-12-31T13:43:00.000Z', true, true],
  ['p_cat_20261231_k2944', 'scorpbrasil', "Cariani fiscalizando a dieta do Serjão", 'gh:videos-5000-f/7374109023001496838', '2026-12-31T13:42:00.000Z', true, true],
  ['p_cat_20261231_k2945', 'scorpbrasil', "Majestic raptors", 'gh:videos-5000-f/7569258683180338454', '2026-12-31T13:41:00.000Z', true, true],
  ['p_cat_20261231_k2946', 'scorpbrasil', "Acorda, Pedrinho! Tá me ouvindo?", 'gh:videos-5000-f/7103154428202519814', '2026-12-31T13:40:00.000Z', true, true],
  ['p_cat_20261231_k2947', 'scorpbrasil', "7 ft of shark airborne Don’t miss How To Train A Great White when", 'gh:videos-5000-f/7668013253204708621', '2026-12-31T13:39:00.000Z', true, true],
  ['p_cat_20261231_k2948', 'scorpbrasil', "A técnica das forças armadas para dormir em 2 minutos", 'gh:videos-5000-f/7213705501576596742', '2026-12-31T13:38:00.000Z', true, true],
  ['p_cat_20261231_k2949', 'scorpbrasil', "Por que é Proibido Encostar no B-2 Spirit?", 'gh:videos-5000-f/7622689872830041351', '2026-12-31T13:37:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 73 shortsOnly.
const CATEGORY_SEED_POSTS_48 = [
  ['p_cat_20261231_k2950', 'scorpbrasil', "falar em girias comigo não", 'gh:videos-5000-f/7418320344030645510', '2026-12-31T16:48:00.000Z', true, true],
  ['p_cat_20261231_k2951', 'scorpviagens', "quando minha mãe atende o celular", 'gh:videos-5000-f/7489572959598693638', '2026-12-31T16:47:00.000Z', true, true],
  ['p_cat_20261231_k2952', 'scorpculinaria', "Se ocê ta desanimado com as receitas de São João com medo da sujeira", 'gh:videos-5000-f/7519263115821796613', '2026-12-31T16:46:00.000Z', true, true],
  ['p_cat_20261231_k2953', 'scorpmemes', "Gente kkkkkkk", 'gh:videos-5000-f/7594878080200592658', '2026-12-31T16:45:00.000Z', true, true],
  ['p_cat_20261231_k2954', 'scorpbrasil', "Eles querem acesso a tudo", 'gh:videos-5000-f/7597450368481545490', '2026-12-31T16:44:00.000Z', true, true],
  ['p_cat_20261231_k2955', 'scorpculinaria', "A legenda fica por sua conta", 'gh:videos-5000-f/7644684369516317972', '2026-12-31T16:43:00.000Z', true, true],
  ['p_cat_20261231_k2956', 'scorpbrasil', "(gerido pela mãe) Love u", 'gh:videos-5000-f/7649725936472034576', '2026-12-31T16:42:00.000Z', true, true],
  ['p_cat_20261231_k2957', 'scorpmemes', "Conhece alguém assim?", 'gh:videos-5000-f/7679538989048532242', '2026-12-31T16:41:00.000Z', true, true],
  ['p_cat_20261231_k2958', 'scorpbrasil', "MATUE E LALA NA PISTA", 'gh:videos-5000-f/7679746681885281556', '2026-12-31T16:40:00.000Z', true, true],
  ['p_cat_20261231_k2959', 'scorpesportes', "Comecei cardio agora", 'gh:videos-5000-f/7693242591596268808', '2026-12-31T16:39:00.000Z', true, true],
  ['p_cat_20261231_k2960', 'scorpmemes', "a gente acabando com todo mundo", 'gh:videos-5000-f/7697804951707192582', '2026-12-31T16:38:00.000Z', true, true],
  ['p_cat_20261231_k2961', 'scorpmemes', "o nível de matemática dele do ITA", 'gh:videos-5000-f/7698794558385179912', '2026-12-31T16:37:00.000Z', true, true],
  ['p_cat_20261231_k2962', 'scorpbrasil', "QUANTO CUSTA a MANUTENÇÃO do CARRO ELÉTRICO? Carro elétrico não tem e", 'gh:videos-5000-f/7610076418361281809', '2026-12-31T16:36:00.000Z', true, true],
  ['p_cat_20261231_k2963', 'scorpesportes', "Se o Jungkook gostou da camisa do Cabuloso, imagina desse golaço do K", 'gh:videos-5000-f/7705079910892719368', '2026-12-31T16:35:00.000Z', true, true],
  ['p_cat_20261231_k2964', 'scorpgames', "Garro teria vaga na Seleção?", 'gh:videos-5000-f/7638733045041859860', '2026-12-31T16:34:00.000Z', true, true],
  ['p_cat_20261231_k2965', 'scorpnoticias', "Grupos de cubano-americanos foram às ruas de Miami, no estado america", 'gh:videos-5000-f/7724376941750537492', '2026-12-31T16:33:00.000Z', true, true],
  ['p_cat_20261231_k2966', 'scorpcinema', "Uma das cenas mais lindas da trilogia", 'gh:videos-5000-f/7717303828520996114', '2026-12-31T16:32:00.000Z', true, true],
  ['p_cat_20261231_k2967', 'scorpmemes', "Importante mudança", 'gh:videos-5000-f/7690386783141612808', '2026-12-31T16:31:00.000Z', true, true],
  ['p_cat_20261231_k2968', 'scorpmusica', "Emoção que transborda no peito Vasconcellos ‍ LEGADO: FE", 'gh:videos-5000-f/7704799078240029970', '2026-12-31T16:30:00.000Z', true, true],
  ['p_cat_20261231_k2969', 'scorpbrasil', "Eu quero te fazer feliz!' Vamos combinar que o Régis tem o MOLHO,", 'gh:videos-5000-f/7725200598617935124', '2026-12-31T16:29:00.000Z', true, true],
  ['p_cat_20261231_k2970', 'scorppodcasts', "Entrevista al director de la agencia mexicana de investigación parano", 'gh:videos-5000-f/6951794413290949894', '2026-12-31T16:28:00.000Z', true, true],
  ['p_cat_20261231_k2971', 'scorpesportes', "Que golaço, meu lateral! 2 ⃣2 ⃣", 'gh:videos-5000-f/7631791154035428616', '2026-12-31T16:27:00.000Z', true, true],
  ['p_cat_20261231_k2972', 'scorpgames', "Fui intimado", 'gh:videos-5000-f/7624265899289087239', '2026-12-31T16:26:00.000Z', true, true],
  ['p_cat_20261231_k2973', 'scorpnoticias', "Archaeologists have unearthed a mosaic depicting 'an entire paradise", 'gh:videos-5000-f/7723627588626681101', '2026-12-31T16:25:00.000Z', true, true],
  ['p_cat_20261231_k2974', 'scorpcinema', "Segunda leva de primeiras impressões de vingadores: doutor destino!", 'gh:videos-5000-f/7719661633538116885', '2026-12-31T16:24:00.000Z', true, true],
  ['p_cat_20261231_k2975', 'scorpmemes', "Essa história do Whindersson é muito boa E na próxima terça, o “Que", 'gh:videos-5000-f/7668292577807879442', '2026-12-31T16:23:00.000Z', true, true],
  ['p_cat_20261231_k2976', 'scorpmusica', "Ao vivo e a cores!", 'gh:videos-5000-f/7673549639274073362', '2026-12-31T16:22:00.000Z', true, true],
  ['p_cat_20261231_k2977', 'scorpesportes', "Hoje é dia de BOTAFOGO", 'gh:videos-5000-f/7701827783101598996', '2026-12-31T16:21:00.000Z', true, true],
  ['p_cat_20261231_k2978', 'scorpgames', "POV: Presidente Campeão do mundo! A Kings virou Brasil, cada jogo, ca", 'gh:videos-5000-f/7669925115383008530', '2026-12-31T16:20:00.000Z', true, true],
  ['p_cat_20261231_k2979', 'scorpnoticias', "Several German lawmakers turned their backs and others walked out as", 'gh:videos-5000-f/7716960351908039949', '2026-12-31T16:19:00.000Z', true, true],
  ['p_cat_20261231_k2980', 'scorpmemes', "Esse meme pode ser usado toda semana que sempre vai ser atual AGENDA", 'gh:videos-5000-f/7337319102987504901', '2026-12-31T16:18:00.000Z', true, true],
  ['p_cat_20261231_k2981', 'scorpmusica', "Ai que loucura ‍ ‍ ‍", 'gh:videos-5000-f/7681772122410142994', '2026-12-31T16:17:00.000Z', true, true],
  ['p_cat_20261231_k2982', 'scorpbrasil', "Virginia Fonseca está pronta para começar 2027 ao lado de César Ramos", 'gh:videos-5000-f/7724444034835516692', '2026-12-31T16:16:00.000Z', true, true],
  ['p_cat_20261231_k2983', 'scorppodcasts', "Se encontrando no que a gente realmente ama Episódio completo já d", 'gh:videos-5000-f/7718156212734266630', '2026-12-31T16:15:00.000Z', true, true],
  ['p_cat_20261231_k2984', 'scorpesportes', "Brota mais três pontos!", 'gh:videos-5000-f/7671483767038446869', '2026-12-31T16:14:00.000Z', true, true],
  ['p_cat_20261231_k2985', 'scorpesportes', "Em 1984, o Bicampeonato! Com gol do Carrasco, mais uma vez. Depois d", 'gh:videos-5000-f/7719910973892775186', '2026-12-31T16:13:00.000Z', true, true],
  ['p_cat_20261231_k2986', 'scorpesportes', "Wagner Leonardo no Bahêa", 'gh:videos-5000-f/7724387416970235137', '2026-12-31T16:12:00.000Z', true, true],
  ['p_cat_20261231_k2987', 'scorpesportes', "Pelo título. Pelo Inter. Por nosso amor: amanhã tem", 'gh:videos-5000-f/7708094397925068050', '2026-12-31T16:11:00.000Z', true, true],
  ['p_cat_20261231_k2988', 'scorpesportes', "Esse gol é papo de Undaiá", 'gh:videos-5000-f/7623120980990283029', '2026-12-31T16:10:00.000Z', true, true],
  ['p_cat_20261231_k2989', 'scorpesportes', "Sim, ele é o melhor goleiro do Brasil. Társis Santana EC Vitóri", 'gh:videos-5000-f/7665909619729976596', '2026-12-31T16:09:00.000Z', true, true],
  ['p_cat_20261231_k2990', 'scorpesportes', "O NEGRETE QUERIA MUITO ESSA ASSISTÊNCIA... Toque de calcanhar pro", 'gh:videos-5000-f/7724091884162862342', '2026-12-31T16:08:00.000Z', true, true],
  ['p_cat_20261231_k2991', 'scorpesportes', "Kkkkkkkkkkkkkkk o cara ignorou simplesmente o lamine yamal", 'gh:videos-5000-f/7724006322617715989', '2026-12-31T16:07:00.000Z', true, true],
  ['p_cat_20261231_k2992', 'scorpesportes', "Uma bela homenagem ao pai", 'gh:videos-5000-f/7717412055606660404', '2026-12-31T16:06:00.000Z', true, true],
  ['p_cat_20261231_k2993', 'scorpesportes', "Filipe Toledo, you’re insane!!!!", 'gh:videos-5000-f/7703734846413147423', '2026-12-31T16:05:00.000Z', true, true],
  ['p_cat_20261231_k2994', 'scorppodcasts', "Só quem já caiu no conto do príncipe encantado vai entender Episódi", 'gh:videos-5000-f/7705077933605473544', '2026-12-31T16:04:00.000Z', true, true],
  ['p_cat_20261231_k2995', 'scorpcinema', "Não aguentei com o Paulo pegando as coisas do Luisão e quebrando tudo", 'gh:videos-5000-f/7718155825663053074', '2026-12-31T16:03:00.000Z', true, true],
  ['p_cat_20261231_k2996', 'scorpgames', "Cadê meu boi", 'gh:videos-5000-f/7658414119485197576', '2026-12-31T16:02:00.000Z', true, true],
  ['p_cat_20261231_k2997', 'scorppodcasts', "So much of what Democrats and Republicans assume about each other", 'gh:videos-5000-f/7411624898822458655', '2026-12-31T16:01:00.000Z', true, true],
  ['p_cat_20261231_k2998', 'scorpcinema', "Aaaaaaaaa me dêem um garrett agora mesmoooo", 'gh:videos-5000-f/7720751743067344135', '2026-12-31T16:00:00.000Z', true, true],
  ['p_cat_20261231_k2999', 'scorpgames', "Escapada profissional", 'gh:videos-5000-f/7660674317390204168', '2026-12-31T15:59:00.000Z', true, true],
  ['p_cat_20261231_k3000', 'scorpnoticias', "Do you have to tell HR who you’re dating? Nvidia CEO Jensen Huang’s", 'gh:videos-5000-f/7719936644085796110', '2026-12-31T15:58:00.000Z', true, true],
  ['p_cat_20261231_k3001', 'scorppodcasts', "Aquela amiga que não vai embora do rolê sem cumprir a meta do dia del", 'gh:videos-5000-f/7532528884537986360', '2026-12-31T15:57:00.000Z', true, true],
  ['p_cat_20261231_k3002', 'scorpcinema', "E esse carinho das migles no camarim? Eu amo Xuxa e Angélica juntin", 'gh:videos-5000-f/7721519006800170261', '2026-12-31T15:56:00.000Z', true, true],
  ['p_cat_20261231_k3003', 'scorppodcasts', "Protagonistas Boechat", 'gh:videos-5000-f/7532661600352767237', '2026-12-31T15:55:00.000Z', true, true],
  ['p_cat_20261231_k3004', 'scorpgames', "Só imitação 10/10 ‍", 'gh:videos-5000-f/7698857843436440850', '2026-12-31T15:54:00.000Z', true, true],
  ['p_cat_20261231_k3005', 'scorpnoticias', "The U.K. government said Wednesday it will shake up the way the", 'gh:videos-5000-f/7719937822748118286', '2026-12-31T15:53:00.000Z', true, true],
  ['p_cat_20261231_k3006', 'scorppodcasts', "Nosso chris brown brasileiro Benny", 'gh:videos-5000-f/7539219391632674054', '2026-12-31T15:52:00.000Z', true, true],
  ['p_cat_20261231_k3007', 'scorpcinema', "Simplesmente Palmas inteira patrocinando o casamento do Luisão", 'gh:videos-5000-f/7719524228701179157', '2026-12-31T15:51:00.000Z', true, true],
  ['p_cat_20261231_k3008', 'scorpgames', "Ganhei no bingo e o chat opinou em algo", 'gh:videos-5000-f/7627270575831944466', '2026-12-31T15:50:00.000Z', true, true],
  ['p_cat_20261231_k3009', 'scorpnoticias', "In the last two years, federal judges have ruled dozens of times that", 'gh:videos-5000-f/7720054819586723086', '2026-12-31T15:49:00.000Z', true, true],
  ['p_cat_20261231_k3010', 'scorppodcasts', "O começo dessa linda amizade… VENENO Yassine", 'gh:videos-5000-f/7512949476189883654', '2026-12-31T15:48:00.000Z', true, true],
  ['p_cat_20261231_k3011', 'scorpcinema', "Como que escolhe entre duas declarações maravilhosas igual essas", 'gh:videos-5000-f/7718834492458224897', '2026-12-31T15:47:00.000Z', true, true],
  ['p_cat_20261231_k3012', 'scorpgames', "I hambúrguer", 'gh:videos-5000-f/7693285373446868242', '2026-12-31T15:46:00.000Z', true, true],
  ['p_cat_20261231_k3013', 'scorpnoticias', "Mesmo com a disputa presidencial ainda em aberto, o editor de Macroec", 'gh:videos-5000-f/7700724919000141076', '2026-12-31T15:45:00.000Z', true, true],
  ['p_cat_20261231_k3014', 'scorppodcasts', "Protocols: An Operating Manual for the Human Body… is finally ready", 'gh:videos-5000-f/7652370582188756255', '2026-12-31T15:44:00.000Z', true, true],
  ['p_cat_20261231_k3015', 'scorpcinema', "E isso, senhoras e senhores, é discrição", 'gh:videos-5000-f/7724029664607440146', '2026-12-31T15:43:00.000Z', true, true],
  ['p_cat_20261231_k3016', 'scorpbrasil', "Being a giant definitely has its perks Bruce has learned exactly ho", 'gh:videos-5000-f/7680987568371928350', '2026-12-31T15:42:00.000Z', true, true],
  ['p_cat_20261231_k3017', 'scorpbrasil', "POV: Opening the Orion hatch for the Artemis II crew off the coast of", 'gh:videos-5000-f/7666238387900140814', '2026-12-31T15:41:00.000Z', true, true],
  ['p_cat_20261231_k3018', 'scorpbrasil', "Esses humanos se desesperam por cada coisinha Quem conhece o app d", 'gh:videos-5000-f/7193393643896491270', '2026-12-31T15:40:00.000Z', true, true],
  ['p_cat_20261231_k3019', 'scorpbrasil', "Jackson Galaxy could not believe his eyes - this cat had a huge sweet", 'gh:videos-5000-f/7422343914968861994', '2026-12-31T15:39:00.000Z', true, true],
  ['p_cat_20261231_k3020', 'scorpbrasil', "Você teria coragem de encarar essa escadaria da Praia do Sancho, em N", 'gh:videos-5000-f/7636561317465312533', '2026-12-31T15:38:00.000Z', true, true],
  ['p_cat_20261231_k3021', 'scorpbrasil', "Marque a bestie que vai estar pleníssima viajando pela Itália com voc", 'gh:videos-5000-f/7578514091250027793', '2026-12-31T15:37:00.000Z', true, true],
  ['p_cat_20261231_k3022', 'scorpbrasil', "Rarely seen by humans, a humpback whale birth is a truly special mome", 'gh:videos-5000-f/7643877466615860494', '2026-12-31T15:36:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 67 shortsOnly.
const CATEGORY_SEED_POSTS_49 = [
  ['p_cat_20261231_k3023', 'scorpmusica', "Nós é dog de raça Pedrinho", 'gh:videos-5000-f/7036027232791416069', '2026-12-31T17:02:00.000Z', true, true],
  ['p_cat_20261231_k3024', 'scorpmemes', "106kg / 74kg", 'gh:videos-5000-f/7060598519291202822', '2026-12-31T17:01:00.000Z', true, true],
  ['p_cat_20261231_k3025', 'scorpmemes', "SEMANA QUE VEM NOIS VAI TA COMO? KKKKKKKKK chegou e", 'gh:videos-5000-f/7164111375311113478', '2026-12-31T17:00:00.000Z', true, true],
  ['p_cat_20261231_k3026', 'scorpbrasil', "•• TERAPIA AO VIVO com e Vida Loka", 'gh:videos-5000-f/7395854555860192513', '2026-12-31T16:59:00.000Z', true, true],
  ['p_cat_20261231_k3027', 'scorpmemes', "AGORA FOI LONGE DEMAIS. O Siriús black disse: Jamais um girassol ganh", 'gh:videos-5000-f/7526255623114116358', '2026-12-31T16:58:00.000Z', true, true],
  ['p_cat_20261231_k3028', 'scorpmemes', "E esses são os que trai ainda", 'gh:videos-5000-f/7581989517872074005', '2026-12-31T16:57:00.000Z', true, true],
  ['p_cat_20261231_k3029', 'scorpmemes', "Mais alguém assim? Brother Brasil", 'gh:videos-5000-f/7593169710473104658', '2026-12-31T16:56:00.000Z', true, true],
  ['p_cat_20261231_k3030', 'scorpmemes', "obrigado papai do céu Ib:", 'gh:videos-5000-f/7625109566132407568', '2026-12-31T16:55:00.000Z', true, true],
  ['p_cat_20261231_k3031', 'scorpbrasil', "nossa que engraçado viu ib:", 'gh:videos-5000-f/7652860322608418056', '2026-12-31T16:54:00.000Z', true, true],
  ['p_cat_20261231_k3032', 'scorpbrasil', "Estou sem acreditar até agora! Mas a torcida que nunca abandona já s", 'gh:videos-5000-f/7662889167084342549', '2026-12-31T16:53:00.000Z', true, true],
  ['p_cat_20261231_k3033', 'scorpgames', "Homem aranha um novo dia", 'gh:videos-5000-f/7665163223003352321', '2026-12-31T16:52:00.000Z', true, true],
  ['p_cat_20261231_k3034', 'scorpculinaria', "O colchão de bolo eu fiz! E agora? O que devo fazer?", 'gh:videos-5000-f/7667687101722316052', '2026-12-31T16:51:00.000Z', true, true],
  ['p_cat_20261231_k3035', 'scorpmemes', "Quando alguém me oferece pra contar trufas kkkkk", 'gh:videos-5000-f/7702168354949287188', '2026-12-31T16:50:00.000Z', true, true],
  ['p_cat_20261231_k3036', 'scorpbrasil', "desmonte-se comigo", 'gh:videos-5000-f/7705955945750203649', '2026-12-31T16:49:00.000Z', true, true],
  ['p_cat_20261231_k3037', 'scorpmemes', "Com muita honra sou Destaque da Portela no Carnaval 2027!", 'gh:videos-5000-f/7707778661310663957', '2026-12-31T16:48:00.000Z', true, true],
  ['p_cat_20261231_k3038', 'scorpmemes', "To avistando um “V” em.... ta vindo ai", 'gh:videos-5000-f/7712250742773648661', '2026-12-31T16:47:00.000Z', true, true],
  ['p_cat_20261231_k3039', 'scorpviagens', "Top 4 lugares que dormimos de em", 'gh:videos-5000-f/7501411061350862086', '2026-12-31T16:46:00.000Z', true, true],
  ['p_cat_20261231_k3040', 'scorpcinema', "Chegamos ao último episódio e eu não tenho um pingo de estrutura. Nes", 'gh:videos-5000-f/7718177617102327047', '2026-12-31T16:45:00.000Z', true, true],
  ['p_cat_20261231_k3041', 'scorpculinaria', "Pavê de morango e laranja com especiarias |Publi Uma receita pode se", 'gh:videos-5000-f/7719538852377070869', '2026-12-31T16:44:00.000Z', true, true],
  ['p_cat_20261231_k3042', 'scorpesportes', "MEMÓRIA PRESERVADA Diógenes nos deixa aos 25 anos, mas ficam as b", 'gh:videos-5000-f/7725091866735185160', '2026-12-31T16:43:00.000Z', true, true],
  ['p_cat_20261231_k3043', 'scorpgames', "Lembra da primeira EVO que você evoluiu até o nível máximo? Dos efeit", 'gh:videos-5000-f/7721400440604134677', '2026-12-31T16:42:00.000Z', true, true],
  ['p_cat_20261231_k3044', 'scorpnoticias', "Enormes nuvens cobriram o céu sobre Posadas, no nordeste da Argentina", 'gh:videos-5000-f/7725282129835265300', '2026-12-31T16:41:00.000Z', true, true],
  ['p_cat_20261231_k3045', 'scorpviagens', "Um resort all inclusive impressionante em Punta Cana, com uma vanta", 'gh:videos-5000-f/7711011412826688789', '2026-12-31T16:40:00.000Z', true, true],
  ['p_cat_20261231_k3046', 'scorpcinema', "ELA É A ZELDA! Bo Bragason aparece como a princesa Zelda no primei", 'gh:videos-5000-f/7722139972752461062', '2026-12-31T16:39:00.000Z', true, true],
  ['p_cat_20261231_k3047', 'scorpculinaria', "Competição de bombom de morango", 'gh:videos-5000-f/7695094643268013332', '2026-12-31T16:38:00.000Z', true, true],
  ['p_cat_20261231_k3048', 'scorpesportes', "E esse golaço de bicicleta do Pedro contra o Athletico em 2022?", 'gh:videos-5000-f/7724162108702674228', '2026-12-31T16:37:00.000Z', true, true],
  ['p_cat_20261231_k3049', 'scorpgames', "Se liga nas dicas com o novo gelo fortaleza!", 'gh:videos-5000-f/7722693061519707393', '2026-12-31T16:36:00.000Z', true, true],
  ['p_cat_20261231_k3050', 'scorpnoticias', "The Harpie Trail after a 58k UTMB", 'gh:videos-5000-f/7692855131511000353', '2026-12-31T16:35:00.000Z', true, true],
  ['p_cat_20261231_k3051', 'scorpviagens', "Você subiria 999 degraus para chegar até o céu? Na Montanha Tianm", 'gh:videos-5000-f/7706213886508141844', '2026-12-31T16:34:00.000Z', true, true],
  ['p_cat_20261231_k3052', 'scorpcinema', "Agenda bloqueada para a primeira diversão do ano! E aí, já tem co", 'gh:videos-5000-f/7720874326706212148', '2026-12-31T16:33:00.000Z', true, true],
  ['p_cat_20261231_k3053', 'scorpculinaria', "O desafio de hoje foi sortear 2 coisas: um ingrediente e uma o", 'gh:videos-5000-f/7676202442421243157', '2026-12-31T16:32:00.000Z', true, true],
  ['p_cat_20261231_k3054', 'scorpesportes', "QUE TIMAÇO! Marcelinho Huertas foi desafiado a montar sua seleção", 'gh:videos-5000-f/7724847079561907476', '2026-12-31T16:31:00.000Z', true, true],
  ['p_cat_20261231_k3055', 'scorpgames', "Quem lembra?", 'gh:videos-5000-f/7721833384959364358', '2026-12-31T16:30:00.000Z', true, true],
  ['p_cat_20261231_k3056', 'scorpnoticias', "SEPARAÇÃO DIFÍCIL - O 12º Batalhão do Corpo de Bombeiros Militar resg", 'gh:videos-5000-f/7725149356373904648', '2026-12-31T16:29:00.000Z', true, true],
  ['p_cat_20261231_k3057', 'scorpviagens', "Parece que você entrou no mundo de Avatar, mas esse lugar existe de v", 'gh:videos-5000-f/7707302166477819156', '2026-12-31T16:28:00.000Z', true, true],
  ['p_cat_20261231_k3058', 'scorpcinema', "Você está ansioso para o retorno de Avenida Brasil?", 'gh:videos-5000-f/7712937967605533953', '2026-12-31T16:27:00.000Z', true, true],
  ['p_cat_20261231_k3059', 'scorpculinaria', "BROWNIE COM DOCE DE LEITE| A receita que vocês tanto", 'gh:videos-5000-f/7672404065455770900', '2026-12-31T16:26:00.000Z', true, true],
  ['p_cat_20261231_k3060', 'scorpesportes', "ANDRÉ A CAMINHO DO NAPOLI! Bruno Andrade trouxe a informação de q", 'gh:videos-5000-f/7724763728708652289', '2026-12-31T16:25:00.000Z', true, true],
  ['p_cat_20261231_k3061', 'scorpnoticias', "Pelo menos 62 pessoas morreram e mais de 100 ficaram feridas em um", 'gh:videos-5000-f/7719149149203041543', '2026-12-31T16:24:00.000Z', true, true],
  ['p_cat_20261231_k3062', 'scorpviagens', "JÁ SALVA ESSE POST pra quando você for viajar para esse lugar incríve", 'gh:videos-5000-f/7620058731866475797', '2026-12-31T16:23:00.000Z', true, true],
  ['p_cat_20261231_k3063', 'scorpcinema', "Um dos melhores casais de filme de romance Amor e redenção", 'gh:videos-5000-f/7673264625881779473', '2026-12-31T16:22:00.000Z', true, true],
  ['p_cat_20261231_k3064', 'scorpculinaria', "Um dos momentos mais especiais da gestação: descobrir quem está chega", 'gh:videos-5000-f/7709252993308265748', '2026-12-31T16:21:00.000Z', true, true],
  ['p_cat_20261231_k3065', 'scorpesportes', "ATÉ NA RESENHA TEM MERCADO DA BOLA! Neilton tava ali tentando conve", 'gh:videos-5000-f/7724448034678951188', '2026-12-31T16:20:00.000Z', true, true],
  ['p_cat_20261231_k3066', 'scorpgames', "Tropa, tem algo chegando no Free Fire diferente de tudo que vocês já", 'gh:videos-5000-f/7722647246071762182', '2026-12-31T16:19:00.000Z', true, true],
  ['p_cat_20261231_k3067', 'scorpnoticias', "O Ministério Público de Santa Catarina (MP-SC) estabeleceu um prazo", 'gh:videos-5000-f/7725279117205064981', '2026-12-31T16:18:00.000Z', true, true],
  ['p_cat_20261231_k3068', 'scorpviagens', "Trenó em Canela sem freio kkkkk com quem você iria? Alpen Park", 'gh:videos-5000-f/7586374195878087957', '2026-12-31T16:17:00.000Z', true, true],
  ['p_cat_20261231_k3069', 'scorpcinema', "Pra me amar, tem que desafiar o sistema. Há 5 anos, Matrix Resurrec", 'gh:videos-5000-f/7722251571777621269', '2026-12-31T16:16:00.000Z', true, true],
  ['p_cat_20261231_k3070', 'scorpculinaria', "Sobremesa com gelatina zero 2 pacotes de gelatina zero Dissolver co", 'gh:videos-5000-f/7709292003229535509', '2026-12-31T16:15:00.000Z', true, true],
  ['p_cat_20261231_k3071', 'scorpesportes', "GARANTO QUE ELE FAZ ATÉ MELHOR QUE A IA! Qualidade já é quase o so", 'gh:videos-5000-f/7724728143533116690', '2026-12-31T16:14:00.000Z', true, true],
  ['p_cat_20261231_k3072', 'scorpgames', "Quando você precisa ELIMINAR seu próprio amigo no jogo", 'gh:videos-5000-f/7688514638635502866', '2026-12-31T16:13:00.000Z', true, true],
  ['p_cat_20261231_k3073', 'scorpnoticias', "'A força da lei deve prevalecer' O secretário-geral da ONU, António", 'gh:videos-5000-f/7724766343437880598', '2026-12-31T16:12:00.000Z', true, true],
  ['p_cat_20261231_k3074', 'scorpesportes', "This is better than 1st class : Andy Farrington, Mike Swanson,", 'gh:videos-5000-f/7712028646990482710', '2026-12-31T16:11:00.000Z', true, true],
  ['p_cat_20261231_k3075', 'scorpesportes', "Heavyweight chamaaaaaaa", 'gh:videos-5000-f/7718641389902368013', '2026-12-31T16:10:00.000Z', true, true],
  ['p_cat_20261231_k3076', 'scorpesportes', "One wave at Bells Beach", 'gh:videos-5000-f/7088549994206317870', '2026-12-31T16:09:00.000Z', true, true],
  ['p_cat_20261231_k3077', 'scorpesportes', "VOCÊ PODE ASSISTIR ESSE TIME AO VIVO EM SÃO PAULO! Brasil x México,", 'gh:videos-5000-f/7707653460702825780', '2026-12-31T16:08:00.000Z', true, true],
  ['p_cat_20261231_k3078', 'scorpesportes', "O primeiro de muitos, ídolo! Que alegria te ver vencer com a nossa ca", 'gh:videos-5000-f/7697747617782009096', '2026-12-31T16:07:00.000Z', true, true],
  ['p_cat_20261231_k3079', 'scorpesportes', "A última foto de Miteiro perfilado de Bahia…", 'gh:videos-5000-f/7714878385754819847', '2026-12-31T16:06:00.000Z', true, true],
  ['p_cat_20261231_k3080', 'scorpesportes', "Vitinho Alerrandro: os gols da vitória de 2 a 0 do Inter sobre o Ce", 'gh:videos-5000-f/7660343229992307975', '2026-12-31T16:05:00.000Z', true, true],
  ['p_cat_20261231_k3081', 'scorpesportes', "Cazá Cazá! ‍", 'gh:videos-5000-f/7693990091311648006', '2026-12-31T16:04:00.000Z', true, true],
  ['p_cat_20261231_k3082', 'scorpesportes', "Fala, paredão!", 'gh:videos-5000-f/7674789264168619282', '2026-12-31T16:03:00.000Z', true, true],
  ['p_cat_20261231_k3083', 'scorpesportes', "A RESENHA DESSES DOIS É IMPARÁVEL!!! Mumuzinho e Thiago Silva é a", 'gh:videos-5000-f/7724018538180070657', '2026-12-31T16:02:00.000Z', true, true],
  ['p_cat_20261231_k3084', 'scorpesportes', "Quem é mais no elenco da cazétv?", 'gh:videos-5000-f/7723712219812285716', '2026-12-31T16:01:00.000Z', true, true],
  ['p_cat_20261231_k3085', 'scorpesportes', "E ainda meteu onda", 'gh:videos-5000-f/7719227047935069461', '2026-12-31T16:00:00.000Z', true, true],
  ['p_cat_20261231_k3086', 'scorpesportes', "Shallow reef with caverns", 'gh:videos-5000-f/7713689488169405709', '2026-12-31T15:59:00.000Z', true, true],
  ['p_cat_20261231_k3087', 'scorpesportes', "They packed dedication in their hand luggage", 'gh:videos-5000-f/7719890744437181718', '2026-12-31T15:58:00.000Z', true, true],
  ['p_cat_20261231_k3088', 'scorpesportes', "And still ciryl gane remains the heavyweight king!", 'gh:videos-5000-f/7708274954965486878', '2026-12-31T15:57:00.000Z', true, true],
  ['p_cat_20261231_k3089', 'scorpbrasil', "Qual moeda levar para a Argentina? Aqui te contamos sobre o Cartão", 'gh:videos-5000-f/7320620179409440005', '2026-12-31T15:56:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 36 shortsOnly.
const CATEGORY_SEED_POSTS_50 = [
  ['p_cat_20261231_k3090', 'scorpmusica', "Mesmo com o PAPO TORTO, a gente sabe quem tá falando a verdade…", 'gh:videos-5000-f/7592401789517827336', '2026-12-31T17:12:00.000Z', true, true],
  ['p_cat_20261231_k3091', 'scorpmusica', "O cheiro da chuva no sertão tem um valor que só quem é do interior en", 'gh:videos-5000-f/7647627016149224711', '2026-12-31T17:11:00.000Z', true, true],
  ['p_cat_20261231_k3092', 'scorpmusica', "Quem quer ser o próximo a dançar com ballet?", 'gh:videos-5000-f/7604255410035395858', '2026-12-31T17:10:00.000Z', true, true],
  ['p_cat_20261231_k3093', 'scorpmusica', "Obrigada TheTown, foi foda demais! Agora se preparem que já já tem mu", 'gh:videos-5000-f/7278108927034739973', '2026-12-31T17:09:00.000Z', true, true],
  ['p_cat_20261231_k3094', 'scorpmusica', "Kkkk", 'gh:videos-5000-f/7521077823579213062', '2026-12-31T17:08:00.000Z', true, true],
  ['p_cat_20261231_k3095', 'scorpmusica', "Vale vale", 'gh:videos-5000-f/7554544729635966220', '2026-12-31T17:07:00.000Z', true, true],
  ['p_cat_20261231_k3096', 'scorpmusica', "A legenda é por conta de vocês", 'gh:videos-5000-f/7294067656058080517', '2026-12-31T17:06:00.000Z', true, true],
  ['p_cat_20261231_k3097', 'scorpmusica', "Mais uma da trend do momento Tá lindo demais ver vocês criando e f", 'gh:videos-5000-f/7612293347272609044', '2026-12-31T17:05:00.000Z', true, true],
  ['p_cat_20261231_k3098', 'scorpmusica', "O “te amo” sempre vence…", 'gh:videos-5000-f/7490677918574660870', '2026-12-31T17:04:00.000Z', true, true],
  ['p_cat_20261231_k3099', 'scorpmusica', "Saiuuuu! disponível em todas as plataformas", 'gh:videos-5000-f/7707092482680524053', '2026-12-31T17:03:00.000Z', true, true],
  ['p_cat_20261231_k3100', 'scorpmusica', "Pensei em você o ano inteiro, só não me comportei em fevereiro 𝓟𝓻𝓪", 'gh:videos-5000-f/7571949348775316743', '2026-12-31T17:02:00.000Z', true, true],
  ['p_cat_20261231_k3101', 'scorpmusica', "Mas n sou a msm de ontem", 'gh:videos-5000-f/7632135938524597524', '2026-12-31T17:01:00.000Z', true, true],
  ['p_cat_20261231_k3102', 'scorpmusica', "Primeiro show do final de semana é em Balsas/MA", 'gh:videos-5000-f/7650584750410730760', '2026-12-31T17:00:00.000Z', true, true],
  ['p_cat_20261231_k3103', 'scorpbrasil', "Introducing Artemis III. Four astronauts. Three launches. Two docking", 'gh:videos-5000-f/7667192463605501215', '2026-12-31T16:59:00.000Z', true, true],
  ['p_cat_20261231_k3104', 'scorpmusica', "Sua Boca Mente Tred no ar", 'gh:videos-5000-f/7559550346767420684', '2026-12-31T16:58:00.000Z', true, true],
  ['p_cat_20261231_k3105', 'scorpmusica', "Caracaaaa! Será que a curtiu a moda?", 'gh:videos-5000-f/7706226349626756372', '2026-12-31T16:57:00.000Z', true, true],
  ['p_cat_20261231_k3106', 'scorpmusica', "GAUCHINHA, DELICINHA… ‍ Assista agora “Gauchinha” de DJ Japa Nk", 'gh:videos-5000-f/7617885017607523605', '2026-12-31T16:56:00.000Z', true, true],
  ['p_cat_20261231_k3107', 'scorpmusica', "Um fds abençoado e cheio de amor pra todos vcs, meus amores Caio", 'gh:videos-5000-f/7599025562996264200', '2026-12-31T16:55:00.000Z', true, true],
  ['p_cat_20261231_k3108', 'scorpmusica', "Que momento", 'gh:videos-5000-f/7682167958734523668', '2026-12-31T16:54:00.000Z', true, true],
  ['p_cat_20261231_k3109', 'scorpmusica', "Se depender do da Paulista o flashmob dos carpenters está", 'gh:videos-5000-f/7619392740509666580', '2026-12-31T16:53:00.000Z', true, true],
  ['p_cat_20261231_k3110', 'scorpmusica', "Se é Eduardo Costa do Velho Testamento, não poderíamos deixar de come", 'gh:videos-5000-f/7639376245360233744', '2026-12-31T16:52:00.000Z', true, true],
  ['p_cat_20261231_k3111', 'scorpmusica', "Te amo e tchau tem o mesmo tanto de letras pra falar ‍ ‍", 'gh:videos-5000-f/7675728995370994960', '2026-12-31T16:51:00.000Z', true, true],
  ['p_cat_20261231_k3112', 'scorpmusica', "Mamãe dançando MANIA e se cuidando, minha equipe médica é maravilhosa", 'gh:videos-5000-f/7447584295348178182', '2026-12-31T16:50:00.000Z', true, true],
  ['p_cat_20261231_k3113', 'scorpmusica', "Respondendo a Em 2027 tem mais e dia 15.DEZ você já pode gar", 'gh:videos-5000-f/7716644786693868818', '2026-12-31T16:49:00.000Z', true, true],
  ['p_cat_20261231_k3114', 'scorpmusica', "SAIUUU! corre pra ouvir e assistir nosso novo álbum QUINTAL (link", 'gh:videos-5000-f/7166759843200584965', '2026-12-31T16:48:00.000Z', true, true],
  ['p_cat_20261231_k3115', 'scorpmusica', "Nome proibido", 'gh:videos-5000-f/7576394285591891208', '2026-12-31T16:47:00.000Z', true, true],
  ['p_cat_20261231_k3116', 'scorpmusica', "Show Festival Navegante, Marisa e Adriana se encontram no palco em Pe", 'gh:videos-5000-f/7476190977653558533', '2026-12-31T16:46:00.000Z', true, true],
  ['p_cat_20261231_k3117', 'scorpmusica', "A noite no Villa Country foi quente! Quem estava lá?", 'gh:videos-5000-f/7711393545315274005', '2026-12-31T16:45:00.000Z', true, true],
  ['p_cat_20261231_k3118', 'scorpmusica', "Não é só Halloween que tá chegando… esse feat também!", 'gh:videos-5000-f/7567047578357992725', '2026-12-31T16:44:00.000Z', true, true],
  ['p_cat_20261231_k3119', 'scorpmusica', "Sei que você pensa em me deixar… e eu não vou impedir, siga sua estre", 'gh:videos-5000-f/7701402831961492743', '2026-12-31T16:43:00.000Z', true, true],
  ['p_cat_20261231_k3120', 'scorpmusica', "Um palco. Uma câmera. Milhares de vozes. Esse momento de 'Liga Pra", 'gh:videos-5000-f/7663255306209709320', '2026-12-31T16:42:00.000Z', true, true],
  ['p_cat_20261231_k3121', 'scorpmusica', "Saaaaaiu ‍ Ouça e assista agora “Quem vai ter coragem”, a nova mús", 'gh:videos-5000-f/7481460252391591174', '2026-12-31T16:41:00.000Z', true, true],
  ['p_cat_20261231_k3122', 'scorpmusica', "Segura que lá vem pedrada!!! Videoclipe de E ELA FALAVA TE AMO! Ch", 'gh:videos-5000-f/7594963404868144405', '2026-12-31T16:40:00.000Z', true, true],
  ['p_cat_20261231_k3123', 'scorpmusica', "A intenção não era deixar vocês ansiosos, mas… SAVE THE DATE // 19.0", 'gh:videos-5000-f/7618677186396032276', '2026-12-31T16:39:00.000Z', true, true],
  ['p_cat_20261231_k3124', 'scorpmusica', "Vamo q vamo, Tim Maia!! SEXTOU C/ NOVIDADE!!! Quem aí já curt", 'gh:videos-5000-f/7580508918263188743', '2026-12-31T16:38:00.000Z', true, true],
  ['p_cat_20261231_k3125', 'scorpmusica', "Hoje! agora! dia 25/10 do farol da barra ao rio vermelho para comemo", 'gh:videos-5000-f/7700774829309365525', '2026-12-31T16:37:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 57 shortsOnly.
const CATEGORY_SEED_POSTS_51 = [
  ['p_cat_20261231_k3126', 'scorpmusica', "No sigilo", 'gh:videos-5000-f/7027885403898137862', '2026-12-31T17:23:00.000Z', true, true],
  ['p_cat_20261231_k3127', 'scorpbrasil', "•• parte 11 - PARA assista 'MODO EFETIVO' meu novo especial de co", 'gh:videos-5000-f/7413628923247922453', '2026-12-31T17:22:00.000Z', true, true],
  ['p_cat_20261231_k3128', 'scorpgames', "Estamos quase lá", 'gh:videos-5000-f/7475560679869631799', '2026-12-31T17:21:00.000Z', true, true],
  ['p_cat_20261231_k3129', 'scorpviagens', "aquele amigo que é sincero demais", 'gh:videos-5000-f/7478829692838055223', '2026-12-31T17:20:00.000Z', true, true],
  ['p_cat_20261231_k3130', 'scorpmemes', "Já sabe quando tá pronta", 'gh:videos-5000-f/7589281952776260882', '2026-12-31T17:19:00.000Z', true, true],
  ['p_cat_20261231_k3131', 'scorpculinaria', "Só o puro suco do Brasil pra fazer uma promoção dessas!", 'gh:videos-5000-f/7593473427055447304', '2026-12-31T17:18:00.000Z', true, true],
  ['p_cat_20261231_k3132', 'scorpmemes', "porque eles são assim?", 'gh:videos-5000-f/7661008983607577877', '2026-12-31T17:17:00.000Z', true, true],
  ['p_cat_20261231_k3133', 'scorpcinema', "Duo aranha: um novo filme com a netflix em casa", 'gh:videos-5000-f/7668807886520339733', '2026-12-31T17:16:00.000Z', true, true],
  ['p_cat_20261231_k3134', 'scorpbrasil', "Me acabo de rir toda vez que vejo esse vídeo kkkk", 'gh:videos-5000-f/7697419911445875989', '2026-12-31T17:15:00.000Z', true, true],
  ['p_cat_20261231_k3135', 'scorpculinaria', "Pq esse vídeo tem 2 hrs?", 'gh:videos-5000-f/7706185855416765716', '2026-12-31T17:14:00.000Z', true, true],
  ['p_cat_20261231_k3136', 'scorpbrasil', "KKKKKKKKKKKK Érika", 'gh:videos-5000-f/7710316562166615303', '2026-12-31T17:13:00.000Z', true, true],
  ['p_cat_20261231_k3137', 'scorpbrasil', "Marca seu amigo q é assim e se não marcar é pq é você", 'gh:videos-5000-f/7724118507843046676', '2026-12-31T17:12:00.000Z', true, true],
  ['p_cat_20261231_k3138', 'scorpesportes', "Altura é o que não falta por aqui! Antes da estreia na AmeriCup", 'gh:videos-5000-f/7646117835659414785', '2026-12-31T17:11:00.000Z', true, true],
  ['p_cat_20261231_k3139', 'scorpesportes', "O gooooooooolll do título! bia colares pra cravar a vitória tricolor!", 'gh:videos-5000-f/7714324852487818497', '2026-12-31T17:10:00.000Z', true, true],
  ['p_cat_20261231_k3140', 'scorpesportes', "Tem recado de Wagner Leonardo pra Nação Tricolor!", 'gh:videos-5000-f/7724354843158039826', '2026-12-31T17:09:00.000Z', true, true],
  ['p_cat_20261231_k3141', 'scorpesportes', "Avenida Padre Cacique, 891: onde mora a nossa PAIXÃO!", 'gh:videos-5000-f/7694524067440823560', '2026-12-31T17:08:00.000Z', true, true],
  ['p_cat_20261231_k3142', 'scorpesportes', "Mais um título, mais um Clássico vencido!", 'gh:videos-5000-f/7615246146742619410', '2026-12-31T17:07:00.000Z', true, true],
  ['p_cat_20261231_k3143', 'scorpesportes', "Emerson Sheik relembrou sua passagem pelo Corinthians e comentou os a", 'gh:videos-5000-f/7724096240148925748', '2026-12-31T17:06:00.000Z', true, true],
  ['p_cat_20261231_k3144', 'scorpesportes', "O PRATES É UMA LENDA DO UFC! O cara além de ter esse lifestyle e", 'gh:videos-5000-f/7723781599162125574', '2026-12-31T17:05:00.000Z', true, true],
  ['p_cat_20261231_k3145', 'scorpesportes', "Quando desencanta, só vem pintura", 'gh:videos-5000-f/7694117936872639765', '2026-12-31T17:04:00.000Z', true, true],
  ['p_cat_20261231_k3146', 'scorpesportes', "No glove touch", 'gh:videos-5000-f/7710726563922251038', '2026-12-31T17:03:00.000Z', true, true],
  ['p_cat_20261231_k3147', 'scorpesportes', "Dulatov strikes back and drops Chokheli", 'gh:videos-5000-f/7715904855298018574', '2026-12-31T17:02:00.000Z', true, true],
  ['p_cat_20261231_k3148', 'scorpesportes', "Até o fim. O Fluminense é pra quem acredita. VAMOS VIRAR, NENSE!", 'gh:videos-5000-f/7698888600691199239', '2026-12-31T17:01:00.000Z', true, true],
  ['p_cat_20261231_k3149', 'scorpesportes', "Absolute cinema esse encontro ‍ tá rolando! vem acompanhar a pre", 'gh:videos-5000-f/7724407144442793217', '2026-12-31T17:00:00.000Z', true, true],
  ['p_cat_20261231_k3150', 'scorpesportes', "Two trucks, perfect timing", 'gh:videos-5000-f/7719531207481986326', '2026-12-31T16:59:00.000Z', true, true],
  ['p_cat_20261231_k3151', 'scorpesportes', "Chega logo 21h30", 'gh:videos-5000-f/7699131184818801938', '2026-12-31T16:58:00.000Z', true, true],
  ['p_cat_20261231_k3152', 'scorpesportes', "DO BRONXS", 'gh:videos-5000-f/7718648044912200991', '2026-12-31T16:57:00.000Z', true, true],
  ['p_cat_20261231_k3153', 'scorpesportes', "Bom dia para quem venceu no brasileirão!", 'gh:videos-5000-f/7704307671779822900', '2026-12-31T16:56:00.000Z', true, true],
  ['p_cat_20261231_k3154', 'scorpesportes', "Philippines !! coco giving us a little preview of what’s com", 'gh:videos-5000-f/7701071170862370062', '2026-12-31T16:55:00.000Z', true, true],
  ['p_cat_20261231_k3155', 'scorpesportes', "Feliz Páscoa a todos os rubro-negros!", 'gh:videos-5000-f/7625353323822058772', '2026-12-31T16:54:00.000Z', true, true],
  ['p_cat_20261231_k3156', 'scorpesportes', "OS HOLOFOTES SÃO DELES! Kylian Mbappé e Ester Expósito chamaram a", 'gh:videos-5000-f/7724387072227675444', '2026-12-31T16:53:00.000Z', true, true],
  ['p_cat_20261231_k3157', 'scorpesportes', "No máximo pai", 'gh:videos-5000-f/7694409730160184583', '2026-12-31T16:52:00.000Z', true, true],
  ['p_cat_20261231_k3158', 'scorpesportes', "Aljo said to give him a break", 'gh:videos-5000-f/7710722450199203086', '2026-12-31T16:51:00.000Z', true, true],
  ['p_cat_20261231_k3159', 'scorpesportes', "ELE FEZ... O DEYVERSON FEZ DE NOVO! Ele gosta muito dessa gracinha", 'gh:videos-5000-f/7724142774399831302', '2026-12-31T16:50:00.000Z', true, true],
  ['p_cat_20261231_k3160', 'scorpesportes', "Te amo, Monstro", 'gh:videos-5000-f/7711462098412260615', '2026-12-31T16:49:00.000Z', true, true],
  ['p_cat_20261231_k3161', 'scorpesportes', "O grito parece até um apito! kkkkkkkk", 'gh:videos-5000-f/7724100398016908552', '2026-12-31T16:48:00.000Z', true, true],
  ['p_cat_20261231_k3162', 'scorpesportes', "Another level", 'gh:videos-5000-f/7703795449748049182', '2026-12-31T16:47:00.000Z', true, true],
  ['p_cat_20261231_k3163', 'scorpesportes', "Gloves touched. Here we go!", 'gh:videos-5000-f/7715931261352578334', '2026-12-31T16:46:00.000Z', true, true],
  ['p_cat_20261231_k3164', 'scorpesportes', "Olhos na semifinal!", 'gh:videos-5000-f/7611966633090862344', '2026-12-31T16:45:00.000Z', true, true],
  ['p_cat_20261231_k3165', 'scorpesportes', "Perspectives what are your guy’s expectations for this year?", 'gh:videos-5000-f/7339806928219966751', '2026-12-31T16:44:00.000Z', true, true],
  ['p_cat_20261231_k3166', 'scorpesportes', "FELIZ ANIVERSÁRIO, JOE BRRRR! O quarterback dos Bengals completa", 'gh:videos-5000-f/7717688639483907329', '2026-12-31T16:43:00.000Z', true, true],
  ['p_cat_20261231_k3167', 'scorpesportes', "Notice e v e r y t h i n g", 'gh:videos-5000-f/7311393472483691818', '2026-12-31T16:42:00.000Z', true, true],
  ['p_cat_20261231_k3168', 'scorpesportes', "Direto do futebol europeu para a rodada de Natal da NBA. Michael Olis", 'gh:videos-5000-f/7723329701355343111', '2026-12-31T16:41:00.000Z', true, true],
  ['p_cat_20261231_k3169', 'scorpesportes', "A glimpse into November - Dec so far", 'gh:videos-5000-f/7308806233631362334', '2026-12-31T16:40:00.000Z', true, true],
  ['p_cat_20261231_k3170', 'scorpesportes', "You know me ‍", 'gh:videos-5000-f/7348573859987148063', '2026-12-31T16:39:00.000Z', true, true],
  ['p_cat_20261231_k3171', 'scorpesportes', "CALMA, MICKEY! ELES TÊM FAMÍLIA! O Mickey não perdoou e cravou essa", 'gh:videos-5000-f/7723317327806369076', '2026-12-31T16:38:00.000Z', true, true],
  ['p_cat_20261231_k3172', 'scorpesportes', "HERE WE GO", 'gh:videos-5000-f/7708252228783475981', '2026-12-31T16:37:00.000Z', true, true],
  ['p_cat_20261231_k3173', 'scorpesportes', "Depois de golear o Redenção por 4 a 1 na estreia do Campeonato Baia", 'gh:videos-5000-f/7718580076731698440', '2026-12-31T16:36:00.000Z', true, true],
  ['p_cat_20261231_k3174', 'scorpesportes', "Quando o free surf rende ‍", 'gh:videos-5000-f/7303605259845340447', '2026-12-31T16:35:00.000Z', true, true],
  ['p_cat_20261231_k3175', 'scorpesportes', "Roman Kopylov is applying tons of pressure", 'gh:videos-5000-f/7715935803205111053', '2026-12-31T16:34:00.000Z', true, true],
  ['p_cat_20261231_k3176', 'scorpesportes', "Surf > exercise > grind > family > relax > repeat make it simple. s", 'gh:videos-5000-f/7299935384539106606', '2026-12-31T16:33:00.000Z', true, true],
  ['p_cat_20261231_k3177', 'scorpmusica', "Ontem eu sonhei que ela voltava E vinha muito mais que linda À meia", 'gh:videos-5000-f/7257265178834767109', '2026-12-31T16:32:00.000Z', true, true],
  ['p_cat_20261231_k3178', 'scorpmusica', "Esse é o nosso sonho", 'gh:videos-5000-f/7691862719850368276', '2026-12-31T16:31:00.000Z', true, true],
  ['p_cat_20261231_k3179', 'scorpmusica', "Ouvir um “eu te amo” é legal, mas receber esse vídeo no direct, não t", 'gh:videos-5000-f/7602005386043870482', '2026-12-31T16:30:00.000Z', true, true],
  ['p_cat_20261231_k3180', 'scorpmusica', "Dia de Quem também ama essa versão?", 'gh:videos-5000-f/7598285656816717076', '2026-12-31T16:29:00.000Z', true, true],
  ['p_cat_20261231_k3181', 'scorpmusica', "Silvannosalles Feliz Dia do Cantor", 'gh:videos-5000-f/7077531639554804997', '2026-12-31T16:28:00.000Z', true, true],
  ['p_cat_20261231_k3182', 'scorpmusica', "Nigth ride in patratu", 'gh:videos-5000-f/6751419393655295234', '2026-12-31T16:27:00.000Z', true, true],
];
// v82+ meta 5000 (31/12): 158 shortsOnly.
const CATEGORY_SEED_POSTS_52 = [
  ['p_cat_20261231_k3183', 'scorpculinaria', "Md chefe passando pra avisar que tem vídeo novo lá no canal do yt", 'gh:videos-5000-f/7034316909571001605', '2026-12-31T17:36:00.000Z', true, true],
  ['p_cat_20261231_k3184', 'scorpmemes', "com DEU TUDO CERTO", 'gh:videos-5000-f/7192393757331967238', '2026-12-31T17:35:00.000Z', true, true],
  ['p_cat_20261231_k3185', 'scorpculinaria', "Parece milagre né? Mas é CIF, te salvando até no Dia das Mães", 'gh:videos-5000-f/7502601585692855607', '2026-12-31T17:34:00.000Z', true, true],
  ['p_cat_20261231_k3186', 'scorpmemes', "dancinha eu realmente não manjo, agora me chama pra um forró", 'gh:videos-5000-f/7546632819624119608', '2026-12-31T17:33:00.000Z', true, true],
  ['p_cat_20261231_k3187', 'scorpmemes', "Falo nada viu", 'gh:videos-5000-f/7565145069661998357', '2026-12-31T17:32:00.000Z', true, true],
  ['p_cat_20261231_k3188', 'scorpmemes', "pq choras ???", 'gh:videos-5000-f/7568959163280182544', '2026-12-31T17:31:00.000Z', true, true],
  ['p_cat_20261231_k3189', 'scorpmemes', "Quem viveu sabe bem", 'gh:videos-5000-f/7600139698098425095', '2026-12-31T17:30:00.000Z', true, true],
  ['p_cat_20261231_k3190', 'scorpviagens', "o amigo que nunca fala nada no grupo", 'gh:videos-5000-f/7600561113150917889', '2026-12-31T17:29:00.000Z', true, true],
  ['p_cat_20261231_k3191', 'scorpbrasil', "eu sempre fico assim", 'gh:videos-5000-f/7646915249341353236', '2026-12-31T17:28:00.000Z', true, true],
  ['p_cat_20261231_k3192', 'scorpculinaria', "Agora eu quero transformar todas os meus interruptores com cerâmica fria.", 'gh:videos-5000-f/7650896076664229141', '2026-12-31T17:27:00.000Z', true, true],
  ['p_cat_20261231_k3193', 'scorpmemes', "agora sim", 'gh:videos-5000-f/7677270386328800532', '2026-12-31T17:26:00.000Z', true, true],
  ['p_cat_20261231_k3194', 'scorpmemes', "Alguém também seria assim?", 'gh:videos-5000-f/7677791263076175122', '2026-12-31T17:25:00.000Z', true, true],
  ['p_cat_20261231_k3195', 'scorpbrasil', "quer me tirar do sério é só fazer isso mds", 'gh:videos-5000-f/7682535432751533320', '2026-12-31T17:24:00.000Z', true, true],
  ['p_cat_20261231_k3196', 'scorpbrasil', "E nem é meme KKKKKKK esse final", 'gh:videos-5000-f/7683648718414941460', '2026-12-31T17:23:00.000Z', true, true],
  ['p_cat_20261231_k3197', 'scorpmemes', "eu super faria isso KKKKKKKKKKKK", 'gh:videos-5000-f/7699994870257143048', '2026-12-31T17:22:00.000Z', true, true],
  ['p_cat_20261231_k3198', 'scorpviagens', "Eu jurava que era só mais um restaurante pega-turista, mas me surpree", 'gh:videos-5000-f/7709268055888547092', '2026-12-31T17:21:00.000Z', true, true],
  ['p_cat_20261231_k3199', 'scorpcinema', "Imagina a confusão que seria se isso acontecesse com a sua família", 'gh:videos-5000-f/7721853823223991573', '2026-12-31T17:20:00.000Z', true, true],
  ['p_cat_20261231_k3200', 'scorpculinaria', "Tem marcas que atravessam gerações e acabam fazendo part", 'gh:videos-5000-f/7676460611005451540', '2026-12-31T17:19:00.000Z', true, true],
  ['p_cat_20261231_k3201', 'scorpesportes', "LUAN DE CAVADINHA GARANTIU O TRI! Em 2027, serão dez anos desde q", 'gh:videos-5000-f/7724804680760544513', '2026-12-31T17:18:00.000Z', true, true],
  ['p_cat_20261231_k3202', 'scorpgames', "Eu e meu amigo se zoando", 'gh:videos-5000-f/7724379658724068609', '2026-12-31T17:17:00.000Z', true, true],
  ['p_cat_20261231_k3203', 'scorpnoticias', "The Atlas. A rugged silhouette with an urban edge. Rich brown", 'gh:videos-5000-f/7706591035341770017', '2026-12-31T17:16:00.000Z', true, true],
  ['p_cat_20261231_k3204', 'scorpviagens', "o nível desse show energia absurda do começo ao fim", 'gh:videos-5000-f/7635464106878766354', '2026-12-31T17:15:00.000Z', true, true],
  ['p_cat_20261231_k3205', 'scorpcinema', "Esse é o melhor filme do Spider-Men Homem aranha 2", 'gh:videos-5000-f/7605947349701037328', '2026-12-31T17:14:00.000Z', true, true],
  ['p_cat_20261231_k3206', 'scorpculinaria', "Contando para o Gabriel Como cozinheira, eu não poderia dar essa no", 'gh:videos-5000-f/7698862163510742293', '2026-12-31T17:13:00.000Z', true, true],
  ['p_cat_20261231_k3207', 'scorpesportes', "LINO FOI DECISIVO! Samuel Lino foi o grande NOME do Flamengo em 2", 'gh:videos-5000-f/7724753471915773192', '2026-12-31T17:12:00.000Z', true, true],
  ['p_cat_20261231_k3208', 'scorpgames', "Eu tentando descobrir por que todo mundo faz um gelo em cima do coraç", 'gh:videos-5000-f/7719249918568926484', '2026-12-31T17:11:00.000Z', true, true],
  ['p_cat_20261231_k3209', 'scorpviagens', "Medo de TURBULÊNCIA que nada o medo aqui é de ficar sem comer", 'gh:videos-5000-f/7623704828723711239', '2026-12-31T17:10:00.000Z', true, true],
  ['p_cat_20261231_k3210', 'scorpcinema', "O seu marido também é assim? Baixe o app da SHEIN para pesquisar e", 'gh:videos-5000-f/7713910432657919238', '2026-12-31T17:09:00.000Z', true, true],
  ['p_cat_20261231_k3211', 'scorpculinaria', "Linguini com creme de salmão", 'gh:videos-5000-f/7677704292798614805', '2026-12-31T17:08:00.000Z', true, true],
  ['p_cat_20261231_k3212', 'scorpesportes', "Amigo de infância de Diógenes, Leandro Teixeira relembrou os momentos", 'gh:videos-5000-f/7725215144527219989', '2026-12-31T17:07:00.000Z', true, true],
  ['p_cat_20261231_k3213', 'scorpgames', "Seja qual for a sua estratégia, o importante é que vai tá no drip com", 'gh:videos-5000-f/7720046097632103698', '2026-12-31T17:06:00.000Z', true, true],
  ['p_cat_20261231_k3214', 'scorpnoticias', "São Paulo pode ter o dia mais quente da sua história nesta", 'gh:videos-5000-f/7725087042438171905', '2026-12-31T17:05:00.000Z', true, true],
  ['p_cat_20261231_k3215', 'scorpviagens', "Pedimos um táxi aqui na China e ele veio SEM MOTORISTA! O carro", 'gh:videos-5000-f/7711480201930083605', '2026-12-31T17:04:00.000Z', true, true],
  ['p_cat_20261231_k3216', 'scorpcinema', "Não sei nem como expressar o quanto ainda estou chocada com esse mome", 'gh:videos-5000-f/7718865650663329045', '2026-12-31T17:03:00.000Z', true, true],
  ['p_cat_20261231_k3217', 'scorpculinaria', "Sombras da floresta", 'gh:videos-5000-f/7697022041324686612', '2026-12-31T17:02:00.000Z', true, true],
  ['p_cat_20261231_k3218', 'scorpesportes', "O HOMEM TÁ FOCADO! Até nas férias, Arrascaeta dá um jeito de trei", 'gh:videos-5000-f/7724449003408035124', '2026-12-31T17:01:00.000Z', true, true],
  ['p_cat_20261231_k3219', 'scorpgames', "apaixonante", 'gh:videos-5000-f/7652723415375187230', '2026-12-31T17:00:00.000Z', true, true],
  ['p_cat_20261231_k3220', 'scorpnoticias', "Dois caças F-16 da Guarda Nacional Aérea do Arizona colidiram no", 'gh:videos-5000-f/7725061963163749684', '2026-12-31T16:59:00.000Z', true, true],
  ['p_cat_20261231_k3221', 'scorpviagens', "Um café com vista do skyline mais impressionante do mundo, topa?", 'gh:videos-5000-f/7703938220869913876', '2026-12-31T16:58:00.000Z', true, true],
  ['p_cat_20261231_k3222', 'scorpcinema', "Ficou faltando alguma coisa? Hahaha porque looks babadeiros temos B", 'gh:videos-5000-f/7702843179028073734', '2026-12-31T16:57:00.000Z', true, true],
  ['p_cat_20261231_k3223', 'scorpculinaria', "Esses Biscoitinhos de Flores ficaram uma gracinha e deliciosos, eu su", 'gh:videos-5000-f/7685527781089856789', '2026-12-31T16:56:00.000Z', true, true],
  ['p_cat_20261231_k3224', 'scorpesportes', "O PESO DO FUTEBOL BRASILEIRO! A possibilidade de Benedetti disputar", 'gh:videos-5000-f/7724724154607340820', '2026-12-31T16:55:00.000Z', true, true],
  ['p_cat_20261231_k3225', 'scorpgames', "O que ele disse?", 'gh:videos-5000-f/7658806027025992990', '2026-12-31T16:54:00.000Z', true, true],
  ['p_cat_20261231_k3226', 'scorpnoticias', "Um carro ficou submerso em meio a uma enchente em Kentfield, na Calif", 'gh:videos-5000-f/7725231854827113749', '2026-12-31T16:53:00.000Z', true, true],
  ['p_cat_20261231_k3227', 'scorpviagens', "Coisas legais que temos no nosso ! E aí, toparia viajar e", 'gh:videos-5000-f/7556727551406771468', '2026-12-31T16:52:00.000Z', true, true],
  ['p_cat_20261231_k3228', 'scorpcinema', "Nada como um cafezinho pra levantar o astral! - 7", 'gh:videos-5000-f/7722510600231931142', '2026-12-31T16:51:00.000Z', true, true],
  ['p_cat_20261231_k3229', 'scorpculinaria', "Eu coleciono louças há muitos anos, e ter um espaço só para elas é mu", 'gh:videos-5000-f/7716940356272655637', '2026-12-31T16:50:00.000Z', true, true],
  ['p_cat_20261231_k3230', 'scorpesportes', "LEMBRADO PELAS GRANDES ATUAÇÕES Diógenes havia sido uma grata sur", 'gh:videos-5000-f/7725108390938021128', '2026-12-31T16:49:00.000Z', true, true],
  ['p_cat_20261231_k3231', 'scorpgames', "nao me demite PH KKKKKKKKKKK", 'gh:videos-5000-f/7649549879294971166', '2026-12-31T16:48:00.000Z', true, true],
  ['p_cat_20261231_k3232', 'scorpnoticias', "Uma quadrilha invadiu um condomínio de luxo, nesta quarta-feira (30)", 'gh:videos-5000-f/7725197301236518152', '2026-12-31T16:47:00.000Z', true, true],
  ['p_cat_20261231_k3233', 'scorpmusica', "Comment ‘ ‍ ’ if you’re ready", 'gh:videos-5000-f/7517815037386296581', '2026-12-31T16:46:00.000Z', true, true],
  ['p_cat_20261231_k3234', 'scorpmusica', "Vai devagar negão…", 'gh:videos-5000-f/7662868113393798408', '2026-12-31T16:45:00.000Z', true, true],
  ['p_cat_20261231_k3235', 'scorpmusica', "Teu cheiro de mato me seduz", 'gh:videos-5000-f/7701799648859655444', '2026-12-31T16:44:00.000Z', true, true],
  ['p_cat_20261231_k3236', 'scorpmusica', "Nunca deixei faltar nada, nunca dei mancada, você me traiu do nada", 'gh:videos-5000-f/7593381764551183623', '2026-12-31T16:43:00.000Z', true, true],
  ['p_cat_20261231_k3237', 'scorpmusica', "Chapéu de couro e bota de vaqueiro… Sou nordestino, só Deus pra me", 'gh:videos-5000-f/7646602730051554567', '2026-12-31T16:42:00.000Z', true, true],
  ['p_cat_20261231_k3238', 'scorpmusica', "Bahia activando el modo Bellakeo", 'gh:videos-5000-f/7318535108644850950', '2026-12-31T16:41:00.000Z', true, true],
  ['p_cat_20261231_k3239', 'scorpmusica', "Bastidores kkkkkkk", 'gh:videos-5000-f/7585995676744502535', '2026-12-31T16:40:00.000Z', true, true],
  ['p_cat_20261231_k3240', 'scorpmusica', "Me viciou", 'gh:videos-5000-f/7259135537989094661', '2026-12-31T16:39:00.000Z', true, true],
  ['p_cat_20261231_k3241', 'scorpmusica', "Se o relacionamento acabo nao fique mal", 'gh:videos-5000-f/7574517134525467912', '2026-12-31T16:38:00.000Z', true, true],
  ['p_cat_20261231_k3242', 'scorpmusica', "This is not AI", 'gh:videos-5000-f/7522235983899708677', '2026-12-31T16:37:00.000Z', true, true],
  ['p_cat_20261231_k3243', 'scorpmusica', "Quem sou eu pra te julgar…", 'gh:videos-5000-f/7384479807402200326', '2026-12-31T16:36:00.000Z', true, true],
  ['p_cat_20261231_k3244', 'scorppodcasts', "Sextou e tamo como?", 'gh:videos-5000-f/7718035231390829842', '2026-12-31T16:35:00.000Z', true, true],
  ['p_cat_20261231_k3245', 'scorppodcasts', "Todos nós temos um pouquinho de Galisteu, não é mesmo?", 'gh:videos-5000-f/7383051447883205894', '2026-12-31T16:34:00.000Z', true, true],
  ['p_cat_20261231_k3246', 'scorpgames', "Gotta get him some reps at QB (via", 'gh:videos-5000-f/7628647332929703199', '2026-12-31T16:33:00.000Z', true, true],
  ['p_cat_20261231_k3247', 'scorpgames', "Até que ficou maneirinho", 'gh:videos-5000-f/7501092472710286647', '2026-12-31T16:32:00.000Z', true, true],
  ['p_cat_20261231_k3248', 'scorppodcasts', "Sua opinião? Racismo estrutural existe ? Devemos fazer uma reparação", 'gh:videos-5000-f/7526939050092137734', '2026-12-31T16:31:00.000Z', true, true],
  ['p_cat_20261231_k3249', 'scorpmusica', "Essa música tá comendo minha mente", 'gh:videos-5000-f/7517407970875985157', '2026-12-31T16:30:00.000Z', true, true],
  ['p_cat_20261231_k3250', 'scorpmusica', "Quem aqui tá com saudade de cantar “Saudade Burra” ao vivo comigo?", 'gh:videos-5000-f/7690694773673348372', '2026-12-31T16:29:00.000Z', true, true],
  ['p_cat_20261231_k3251', 'scorpmusica', "Sensação de poder absurda", 'gh:videos-5000-f/7577872063210245396', '2026-12-31T16:28:00.000Z', true, true],
  ['p_cat_20261231_k3252', 'scorpmusica', "Vcs foram incríveis. MUITO OBRIGADO", 'gh:videos-5000-f/7565046495985110290', '2026-12-31T16:27:00.000Z', true, true],
  ['p_cat_20261231_k3253', 'scorpmusica', "Sem brincadeira, sem gracinha, apenas VENDA EXTRAORDINÁRIA ABERTA. Co", 'gh:videos-5000-f/7670934184935886100', '2026-12-31T16:26:00.000Z', true, true],
  ['p_cat_20261231_k3254', 'scorpmusica', "15 anos de Lolla no Brasil! Já pode imaginar tudo o que vem por aí. G", 'gh:videos-5000-f/7670171567036370197', '2026-12-31T16:25:00.000Z', true, true],
  ['p_cat_20261231_k3255', 'scorpmusica', "Vá viver a sua vida, vá seguir o seu caminho… “ Um clássico atempora", 'gh:videos-5000-f/7671675955601050901', '2026-12-31T16:24:00.000Z', true, true],
  ['p_cat_20261231_k3256', 'scorpmusica', "Essa aqui é pra você se viciar ‍ Já foram ouvir “Ir Sem Ficar”?", 'gh:videos-5000-g/7624649800641760532', '2026-12-31T16:23:00.000Z', true, true],
  ['p_cat_20261231_k3257', 'scorpmusica', "Tem um orgulho que não precisa ser explicado, turma. Basta viver!", 'gh:videos-5000-g/7663243538141908232', '2026-12-31T16:22:00.000Z', true, true],
  ['p_cat_20261231_k3258', 'scorpmusica', "Tentei", 'gh:videos-5000-g/7453238536351796485', '2026-12-31T16:21:00.000Z', true, true],
  ['p_cat_20261231_k3259', 'scorpmusica', "Eu tenho uma missão, Maggots: fazer o maior mosh pit da história da C", 'gh:videos-5000-g/7690586616103980294', '2026-12-31T16:20:00.000Z', true, true],
  ['p_cat_20261231_k3260', 'scorpmusica', "Quando arrepia, já era! vídeo: of favs !!", 'gh:videos-5000-g/7116672063598824710', '2026-12-31T16:19:00.000Z', true, true],
  ['p_cat_20261231_k3261', 'scorpmusica', "É cada uma viu… Bial", 'gh:videos-5000-g/7681908814211288341', '2026-12-31T16:18:00.000Z', true, true],
  ['p_cat_20261231_k3262', 'scorpmusica', "Vai ser coisa de louco", 'gh:videos-5000-g/7604152652577950997', '2026-12-31T16:17:00.000Z', true, true],
  ['p_cat_20261231_k3263', 'scorpmusica', "Vivemos duas noites inesquecíveis, Belô! Que honra estreiar a turnê", 'gh:videos-5000-g/7563423388807613717', '2026-12-31T16:16:00.000Z', true, true],
  ['p_cat_20261231_k3264', 'scorpesportes', "Lamine Yamal", 'gh:videos-5000-g/7696478234040405280', '2026-12-31T16:15:00.000Z', true, true],
  ['p_cat_20261231_k3265', 'scorpesportes', "Are you feeling nervous?", 'gh:videos-5000-g/7662307880703495457', '2026-12-31T16:14:00.000Z', true, true],
  ['p_cat_20261231_k3266', 'scorpesportes', "IS OURS!", 'gh:videos-5000-g/7700729812079349024', '2026-12-31T16:13:00.000Z', true, true],
  ['p_cat_20261231_k3267', 'scorpesportes', "The most unnecessary top bins", 'gh:videos-5000-g/7708360630247361814', '2026-12-31T16:12:00.000Z', true, true],
  ['p_cat_20261231_k3268', 'scorpesportes', "How respectful you want to be?' Nishida: 'YES!", 'gh:videos-5000-g/7602543431923125526', '2026-12-31T16:11:00.000Z', true, true],
  ['p_cat_20261231_k3269', 'scorpesportes', "Neymar Jr em noite de... Neymar Jr!", 'gh:videos-5000-g/7709719032689102087', '2026-12-31T16:10:00.000Z', true, true],
  ['p_cat_20261231_k3270', 'scorpesportes', "Battling Bruno", 'gh:videos-5000-g/7713894728336559382', '2026-12-31T16:09:00.000Z', true, true],
  ['p_cat_20261231_k3271', 'scorpesportes', "Can you believe that?!", 'gh:videos-5000-g/7717674251611819297', '2026-12-31T16:08:00.000Z', true, true],
  ['p_cat_20261231_k3272', 'scorpesportes', "Flipping fantastic, if you ask us", 'gh:videos-5000-g/7678394966053309718', '2026-12-31T16:07:00.000Z', true, true],
  ['p_cat_20261231_k3273', 'scorpesportes', "Bradley Barcola with the LATE winner", 'gh:videos-5000-g/7714837250147699990', '2026-12-31T16:06:00.000Z', true, true],
  ['p_cat_20261231_k3274', 'scorpesportes', "É a taça do deca ali?", 'gh:videos-5000-g/7710748973241306389', '2026-12-31T16:05:00.000Z', true, true],
  ['p_cat_20261231_k3275', 'scorpesportes', "History is made in Los Angeles", 'gh:videos-5000-g/7723406287031012639', '2026-12-31T16:04:00.000Z', true, true],
  ['p_cat_20261231_k3276', 'scorpesportes', "Absolute scenes at the final corner of the track", 'gh:videos-5000-g/7710855077526801686', '2026-12-31T16:03:00.000Z', true, true],
  ['p_cat_20261231_k3277', 'scorpesportes', "Talk about a milestone moment Moore", 'gh:videos-5000-g/7570091231783456030', '2026-12-31T16:02:00.000Z', true, true],
  ['p_cat_20261231_k3278', 'scorpesportes', "Mac Forehand wins GOLD with a switch triple 2160 mute grab in", 'gh:videos-5000-g/7598994224150859038', '2026-12-31T16:01:00.000Z', true, true],
  ['p_cat_20261231_k3279', 'scorpesportes', "𝑾𝑯𝑨𝑻 𝑨 𝒀𝑬𝑨𝑹 The Michael Olise 2026 edit", 'gh:videos-5000-g/7724789761868598561', '2026-12-31T16:00:00.000Z', true, true],
  ['p_cat_20261231_k3280', 'scorpesportes', "Fenômeno", 'gh:videos-5000-g/7684385890935901447', '2026-12-31T15:59:00.000Z', true, true],
  ['p_cat_20261231_k3281', 'scorpesportes', "Seja muito bem-vindo à sua nova casa, Hakim Ziyech!", 'gh:videos-5000-g/7684792010762390805', '2026-12-31T15:58:00.000Z', true, true],
  ['p_cat_20261231_k3282', 'scorpesportes', "Assim como o menino, o ídolo do adm é o Fabuloso!!!", 'gh:videos-5000-g/7602709355745561876', '2026-12-31T15:57:00.000Z', true, true],
  ['p_cat_20261231_k3283', 'scorpesportes', "GELADO! O adm tem amigo que não faz um gol desse nem com 20 anos!", 'gh:videos-5000-g/7723352818106535174', '2026-12-31T15:56:00.000Z', true, true],
  ['p_cat_20261231_k3284', 'scorpesportes', "O verdão vence o toluca no catar!", 'gh:videos-5000-g/7717386377750482183', '2026-12-31T15:55:00.000Z', true, true],
  ['p_cat_20261231_k3285', 'scorpesportes', "O dia que o Luva apresentou o verdadeiro 'receba' para o Speed", 'gh:videos-5000-g/7717328969250508039', '2026-12-31T15:54:00.000Z', true, true],
  ['p_cat_20261231_k3286', 'scorpesportes', "Os gols de Nonato e Hulk que garantiram a vitória Tricolor ‍ ‍", 'gh:videos-5000-g/7683567335436815624', '2026-12-31T15:53:00.000Z', true, true],
  ['p_cat_20261231_k3287', 'scorpesportes', "O Paraguai está nas oitavas de final da Nos pênalti", 'gh:videos-5000-g/7656974022130797832', '2026-12-31T15:52:00.000Z', true, true],
  ['p_cat_20261231_k3288', 'scorpesportes', "Red carpet Ronaldo ‍", 'gh:videos-5000-g/7678722079574789408', '2026-12-31T15:51:00.000Z', true, true],
  ['p_cat_20261231_k3289', 'scorpesportes', "Guess who’s back", 'gh:videos-5000-g/7655226352945155361', '2026-12-31T15:50:00.000Z', true, true],
  ['p_cat_20261231_k3290', 'scorpesportes', "That post -match W feeling 3 ⃣", 'gh:videos-5000-g/7717740259450080551', '2026-12-31T15:49:00.000Z', true, true],
  ['p_cat_20261231_k3291', 'scorpesportes', "It’s all about attitude and we need a lot this week", 'gh:videos-5000-g/7698404409218272534', '2026-12-31T15:48:00.000Z', true, true],
  ['p_cat_20261231_k3292', 'scorpesportes', "Cherki wizardry ‍", 'gh:videos-5000-g/7690629866676325654', '2026-12-31T15:47:00.000Z', true, true],
  ['p_cat_20261231_k3293', 'scorpesportes', "Why was this so on point", 'gh:videos-5000-g/7651637217026215190', '2026-12-31T15:46:00.000Z', true, true],
  ['p_cat_20261231_k3294', 'scorpesportes', "E essa bicicleta do Neymar Jr no treino de hoje?", 'gh:videos-5000-g/7704392180407766279', '2026-12-31T15:45:00.000Z', true, true],
  ['p_cat_20261231_k3295', 'scorpesportes', "Defensive excellence", 'gh:videos-5000-g/7707673545576287510', '2026-12-31T15:44:00.000Z', true, true],
  ['p_cat_20261231_k3296', 'scorpesportes', "Big moments belong to Emi Martinez", 'gh:videos-5000-g/7719226490650365206', '2026-12-31T15:43:00.000Z', true, true],
  ['p_cat_20261231_k3297', 'scorpesportes', "And now for the Dutch national anthem(s)", 'gh:videos-5000-g/7692765163698523414', '2026-12-31T15:42:00.000Z', true, true],
  ['p_cat_20261231_k3298', 'scorpesportes', "The first Nigerian gold medallist watching the second Nigeria gold me", 'gh:videos-5000-g/7705884982165671190', '2026-12-31T15:41:00.000Z', true, true],
  ['p_cat_20261231_k3299', 'scorpesportes', "Who remembers THIS Conor Bradley challenge? 27/11/24", 'gh:videos-5000-g/7712774295193193750', '2026-12-31T15:40:00.000Z', true, true],
  ['p_cat_20261231_k3300', 'scorpesportes', "If ya smelllllllllllll", 'gh:videos-5000-g/7713419374513687822', '2026-12-31T15:39:00.000Z', true, true],
  ['p_cat_20261231_k3301', 'scorpesportes', "E no avião do campeão… JOGADINHA DO PAQUETÁ!", 'gh:videos-5000-g/7711020066715815189', '2026-12-31T15:38:00.000Z', true, true],
  ['p_cat_20261231_k3302', 'scorpesportes', "Tacko Fall interrupted the LeBron James and Kevin Hart moment", 'gh:videos-5000-g/7723376671964892446', '2026-12-31T15:37:00.000Z', true, true],
  ['p_cat_20261231_k3303', 'scorpesportes', "A double team overtake for the podium as they cross the line for the", 'gh:videos-5000-g/7711384883544804630', '2026-12-31T15:36:00.000Z', true, true],
  ['p_cat_20261231_k3304', 'scorpesportes', "Kauli Vaast on a beauty", 'gh:videos-5000-g/7671017436145077534', '2026-12-31T15:35:00.000Z', true, true],
  ['p_cat_20261231_k3305', 'scorpesportes', "/ Cocomo Murase wins GOLD with a NEVER BEFORE SEEN backside 1", 'gh:videos-5000-g/7599162596486286623', '2026-12-31T15:34:00.000Z', true, true],
  ['p_cat_20261231_k3306', 'scorpesportes', "Lucho celebrating the title to his own song!", 'gh:videos-5000-g/7724075091151064359', '2026-12-31T15:33:00.000Z', true, true],
  ['p_cat_20261231_k3307', 'scorpesportes', "Fiiiiiim de jogo na neo química arena!!!!!!! o corinthians está nas", 'gh:videos-5000-g/7676305545501904146', '2026-12-31T15:32:00.000Z', true, true],
  ['p_cat_20261231_k3308', 'scorpesportes', "Valsa liberada!", 'gh:videos-5000-g/7681500552353631508', '2026-12-31T15:31:00.000Z', true, true],
  ['p_cat_20261231_k3309', 'scorpesportes', "A estreia de Hakim Ziyech pelo 2 ⃣2 ⃣", 'gh:videos-5000-g/7687712658304290065', '2026-12-31T15:30:00.000Z', true, true],
  ['p_cat_20261231_k3310', 'scorpesportes', "Após grande jogada de Calleri, Luciano abriu o placar para o Trico", 'gh:videos-5000-g/7630220797520383240', '2026-12-31T15:29:00.000Z', true, true],
  ['p_cat_20261231_k3311', 'scorpesportes', "Solta o som, Flaquito", 'gh:videos-5000-g/7716929981208710418', '2026-12-31T15:28:00.000Z', true, true],
  ['p_cat_20261231_k3312', 'scorpesportes', "E se os jogadores resolvessem se presentear", 'gh:videos-5000-g/7723284589187173638', '2026-12-31T15:27:00.000Z', true, true],
  ['p_cat_20261231_k3313', 'scorpesportes', "Ele é ABSURDO mesmo. ‍ ‍ ‍ Thiago Silva, 𝒊́𝒅𝒐𝒍𝒐 𝒅𝒐 𝑭𝒍𝒖𝒎𝒊𝒏𝒆𝒏𝒔𝒆", 'gh:videos-5000-g/7677250102314061064', '2026-12-31T15:26:00.000Z', true, true],
  ['p_cat_20261231_k3314', 'scorpesportes', "É, 'roubaram' mesmo a taça da Supercopa Saudita das mãos do Cristiano", 'gh:videos-5000-g/7722626271145970965', '2026-12-31T15:25:00.000Z', true, true],
  ['p_cat_20261231_k3315', 'scorpesportes', "Mesmo na derrota por 1x0, Pedro Morisco brilhou, fechou o gol em chan", 'gh:videos-5000-g/7600914967067675924', '2026-12-31T15:24:00.000Z', true, true],
  ['p_cat_20261231_k3316', 'scorpesportes', "Raphinha in the rain", 'gh:videos-5000-g/7688294961296526624', '2026-12-31T15:23:00.000Z', true, true],
  ['p_cat_20261231_k3317', 'scorpesportes', "Sakadung kading padung ding", 'gh:videos-5000-g/7672305814517976353', '2026-12-31T15:22:00.000Z', true, true],
  ['p_cat_20261231_k3318', 'scorpesportes', "‍ catch him if you can", 'gh:videos-5000-g/7717461159133203734', '2026-12-31T15:21:00.000Z', true, true],
  ['p_cat_20261231_k3319', 'scorpesportes', "Fermín lighting up El Clásico", 'gh:videos-5000-g/7700706441891564822', '2026-12-31T15:20:00.000Z', true, true],
  ['p_cat_20261231_k3320', 'scorpesportes', "Too fast, too strong", 'gh:videos-5000-g/7721111643605732647', '2026-12-31T15:19:00.000Z', true, true],
  ['p_cat_20261231_k3321', 'scorpesportes', "The art of serving with MiyAURA Credits: All Things Volle", 'gh:videos-5000-g/7600835510373911830', '2026-12-31T15:18:00.000Z', true, true],
  ['p_cat_20261231_k3322', 'scorpesportes', "Sabe como é que é, né? Neymar Jr sendo Neymar Jr", 'gh:videos-5000-g/7698456430050954504', '2026-12-31T15:17:00.000Z', true, true],
  ['p_cat_20261231_k3323', 'scorpesportes', "Block party", 'gh:videos-5000-g/7721865153129516327', '2026-12-31T15:16:00.000Z', true, true],
  ['p_cat_20261231_k3324', 'scorpesportes', "Ronald Araujo to the rescue! ‍", 'gh:videos-5000-g/7718527660736974102', '2026-12-31T15:15:00.000Z', true, true],
  ['p_cat_20261231_k3325', 'scorpesportes', "Iraola Ball", 'gh:videos-5000-g/7712789677140348182', '2026-12-31T15:14:00.000Z', true, true],
  ['p_cat_20261231_k3326', 'scorpesportes', "WWE remembers the legacy of Jermaine Haley, also known as Bronson Ree", 'gh:videos-5000-g/7713028063172349215', '2026-12-31T15:13:00.000Z', true, true],
  ['p_cat_20261231_k3327', 'scorpesportes', "Lino maravilhaaaaaaaaa! paquetá lançou a nova música braba que o mara", 'gh:videos-5000-g/7710758461595847956', '2026-12-31T15:12:00.000Z', true, true],
  ['p_cat_20261231_k3328', 'scorpesportes', "Ai's pick is in", 'gh:videos-5000-g/7707434913405930782', '2026-12-31T15:11:00.000Z', true, true],
  ['p_cat_20261231_k3329', 'scorpesportes', "Hilarious exchange between Jamal Murray and a reporter!", 'gh:videos-5000-g/7724228467901959454', '2026-12-31T15:10:00.000Z', true, true],
  ['p_cat_20261231_k3330', 'scorpesportes', "Max paid tribute to his uncle johan who passed away this week", 'gh:videos-5000-g/7716208370922818838', '2026-12-31T15:09:00.000Z', true, true],
  ['p_cat_20261231_k3331', 'scorpesportes', "What a moment Laura Raupp meets the ultimate local", 'gh:videos-5000-g/7616469278769827103', '2026-12-31T15:08:00.000Z', true, true],
  ['p_cat_20261231_k3332', 'scorpesportes', "Secures the gold for XC São Paulo with a NBD frontflip ca", 'gh:videos-5000-g/7656658385684663565', '2026-12-31T15:07:00.000Z', true, true],
  ['p_cat_20261231_k3333', 'scorpesportes', "Never change, Michael Olise", 'gh:videos-5000-g/7725130056078478631', '2026-12-31T15:06:00.000Z', true, true],
  ['p_cat_20261231_k3334', 'scorpesportes', "1 ⃣1 ⃣6 ⃣ anos de Sport Club Corinthians Paulista! Uma história q", 'gh:videos-5000-g/7680396879170948360', '2026-12-31T15:05:00.000Z', true, true],
  ['p_cat_20261231_k3335', 'scorpesportes', "Vai com calma!!!", 'gh:videos-5000-g/7681718255811136786', '2026-12-31T15:04:00.000Z', true, true],
  ['p_cat_20261231_k3336', 'scorpesportes', "Hora de conferir as primeiras palavras de Ziyech como atleta do Glori", 'gh:videos-5000-g/7683933013553548565', '2026-12-31T15:03:00.000Z', true, true],
  ['p_cat_20261231_k3337', 'scorpesportes', "É semifinaaaaalllllll!!!!", 'gh:videos-5000-g/7609470983480626452', '2026-12-31T15:02:00.000Z', true, true],
  ['p_cat_20261231_k3338', 'scorpesportes', "Vini jr. aproveitou o fim do ano pra atender os fãs em alagoas e", 'gh:videos-5000-g/7723667154133863700', '2026-12-31T15:01:00.000Z', true, true],
  ['p_cat_20261231_k3339', 'scorpesportes', "Bora pra 14h de voo, meu zagueiro!", 'gh:videos-5000-g/7716620978280811783', '2026-12-31T15:00:00.000Z', true, true],
  ['p_cat_20261231_k3340', 'scorpesportes', "O HAZARD DRIBLAVA MAIS QUE O NEYMAR?? O belga no auge era apelação", 'gh:videos-5000-g/7723654967411608838', '2026-12-31T14:59:00.000Z', true, true],
];
const CATEGORY_SEED_BATCHES = [
  ['categorySeed20261230', CATEGORY_SEED_POSTS],
  ['categorySeed20261230b', CATEGORY_SEED_POSTS_2],
  ['categorySeed20261230c', CATEGORY_SEED_POSTS_3],
  ['categorySeed20261230d', CATEGORY_SEED_POSTS_4],
  ['categorySeed20261230e', CATEGORY_SEED_POSTS_5],
  ['categorySeed20261230f', CATEGORY_SEED_POSTS_6],
  ['categorySeed20261230g', CATEGORY_SEED_POSTS_7],
  ['categorySeed20261230h', CATEGORY_SEED_POSTS_8],
  ['categorySeed20261230i', CATEGORY_SEED_POSTS_9],
  ['categorySeed20261230j', CATEGORY_SEED_POSTS_10],
  ['categorySeed20261230k', CATEGORY_SEED_POSTS_11],
  ['categorySeed20261230l', CATEGORY_SEED_POSTS_12],
  ['categorySeed20261230m', CATEGORY_SEED_POSTS_13],
  ['categorySeed20261231o', CATEGORY_SEED_POSTS_14],
  ['categorySeed20261231p', CATEGORY_SEED_POSTS_15],
  ['categorySeed20261231q', CATEGORY_SEED_POSTS_16],
  ['categorySeed20261231r', CATEGORY_SEED_POSTS_17],
  ['categorySeed20261231s', CATEGORY_SEED_POSTS_18],
  ['categorySeed20261231t', CATEGORY_SEED_POSTS_19],
  ['categorySeed20261231u', CATEGORY_SEED_POSTS_20],
  ['categorySeed20261231v', CATEGORY_SEED_POSTS_21],
  ['categorySeed20261231w', CATEGORY_SEED_POSTS_22],
  ['categorySeed20261231x', CATEGORY_SEED_POSTS_23],
  ['categorySeed5000_24', CATEGORY_SEED_POSTS_24],
  ['categorySeed5000_25', CATEGORY_SEED_POSTS_25],
  ['categorySeed5000_26', CATEGORY_SEED_POSTS_26],
  ['categorySeed5000_27', CATEGORY_SEED_POSTS_27],
  ['categorySeed5000_28', CATEGORY_SEED_POSTS_28],
  ['categorySeed5000_29', CATEGORY_SEED_POSTS_29],
  ['categorySeed5000_30', CATEGORY_SEED_POSTS_30],
  ['categorySeed5000_31', CATEGORY_SEED_POSTS_31],
  ['categorySeed5000_32', CATEGORY_SEED_POSTS_32],
  ['categorySeed5000_33', CATEGORY_SEED_POSTS_33],
  ['categorySeed5000_34', CATEGORY_SEED_POSTS_34],
  ['categorySeed5000_35', CATEGORY_SEED_POSTS_35],
  ['categorySeed5000_36', CATEGORY_SEED_POSTS_36],
  ['categorySeed5000_37', CATEGORY_SEED_POSTS_37],
  ['categorySeed5000_38', CATEGORY_SEED_POSTS_38],
  ['categorySeed5000_39', CATEGORY_SEED_POSTS_39],
  ['categorySeed5000_40', CATEGORY_SEED_POSTS_40],
  ['categorySeed5000_41', CATEGORY_SEED_POSTS_41],
  ['categorySeed5000_42', CATEGORY_SEED_POSTS_42],
  ['categorySeed5000_43', CATEGORY_SEED_POSTS_43],
  ['categorySeed5000_44', CATEGORY_SEED_POSTS_44],
  ['categorySeed5000_45', CATEGORY_SEED_POSTS_45],
  ['categorySeed5000_46', CATEGORY_SEED_POSTS_46],
  ['categorySeed5000_47', CATEGORY_SEED_POSTS_47],
  ['categorySeed5000_48', CATEGORY_SEED_POSTS_48],
  ['categorySeed5000_49', CATEGORY_SEED_POSTS_49],
  ['categorySeed5000_50', CATEGORY_SEED_POSTS_50],
  ['categorySeed5000_51', CATEGORY_SEED_POSTS_51],
  ['categorySeed5000_52', CATEGORY_SEED_POSTS_52],
];
/* v82 (meta 5.000 videos): post seed de categoria e VIRTUAL.
   Antes cada lote entrava em db.state.posts e o banco inteiro
   era gravado numa chave so do DO (limite de valor ~2MB): com
   5.000 posts a persistencia quebrava. Agora o seed vive nas
   tuplas do bundle, entra na leitura (allPosts/stateFor/pagina)
   e so materializa no banco quando alguem interage (like/view/
   comentario). Post seed ja interagido fica no banco (overlay).
   Flags antigas sao apagadas: rollback p/ v81 re-semeia tudo. */
const SEED_TUPLE_BY_ID = new Map();
for (const [, list] of CATEGORY_SEED_BATCHES)
  for (const t of list) if (t && t[0]) SEED_TUPLE_BY_ID.set(t[0], t);
export function seedPostFromTuple(db, tuple) {
  if (!tuple) return null;
  const [id, handle, content, rawUrl, createdAt, shortsOnly,
    hasPoster] = tuple;
  // v82+: 'gh:<tag>/<sourceId>' expande p/ release do GitHub
  // (video .mp4 + poster .jpg) sem inflar o bundle com URL longa.
  let url = rawUrl, poster = null;
  if (typeof rawUrl === 'string' && rawUrl.startsWith('gh:')) {
    const base = 'https://github.com/oneseek2-pixel/scorp-rn' +
      '/releases/download/' + rawUrl.slice(3);
    url = base + '.mp4';
    if (hasPoster) poster = base + '.jpg';
  }
  const author = (db.accounts || []).find(a =>
    String(a.username || '').toLowerCase() === handle &&
    a.officialScorp === true);
  if (!author) return null;
  const post = { id, authorId: author.id, content,
    shortsOnly: shortsOnly === true,
    media: [{ type: 'video', url, ...(poster ? { poster } : {}) }],
    replyPolicy: 'todos',
    createdAt, likesCount: 0, repostsCount: 0,
    bookmarksCount: 0, viewsCount: 0, likedByUserIds: [],
    repostedByUserIds: [], bookmarkedByUserIds: [],
    viewedByUserIds: [], comments: [] };
  sanitizeCategoryFields(post, author);
  return post;
}
const seedHasInteraction = (p) => !!p && (
  ['likedByUserIds','dislikedByUserIds','repostedByUserIds',
   'bookmarkedByUserIds','viewedByUserIds','viewSessionIds',
   'comments'].some(f => Array.isArray(p[f]) && p[f].length) ||
  p.deleted === true || !!p.poll || !!p.quotedPostId ||
  !!p.originalPostId);
export function applyCategorySeedPosts(db,
    batches = CATEGORY_SEED_BATCHES) {
  let changed = false;
  const seedIds = new Set();
  for (const [flag, list] of batches) {
    if (db[flag]) { delete db[flag]; changed = true; }
    for (const t of list) if (t && t[0]) seedIds.add(t[0]);
  }
  db.state = db.state || {}; db.state.posts = db.state.posts || [];
  const before = db.state.posts.length;
  db.state.posts = db.state.posts.filter(p =>
    !(p && seedIds.has(p.id) && !seedHasInteraction(p)));
  if (db.state.posts.length !== before) changed = true;
  if (!db.seedVirtualV82) { db.seedVirtualV82 = true; changed = true; }
  return changed;
}

// v79 post oficial @s 31/12: logo/design novos + 1000 Curtos, prints reais.
function applyOfficialPost20261231(db) {
  if (db.officialPost20261231) return false;
  const author = (db.accounts || []).find(a =>
    String(a.username || '').toLowerCase() === 's' && a.officialScorp === true);
  if (!author) return false;
  db.state.posts = db.state.posts || [];
  if (!db.state.posts.some(x => x && x.id === 'p_oficial_20261231_logo')) {
    db.state.posts.push({ id: 'p_oficial_20261231_logo', authorId: author.id,
      content: 'A Scorp mudou. E mudou de verdade.\n\nNova logo, novo design e 1.000 vídeos novos nos Curtos.\n\nHoje a Scorp ganhou uma identidade nova: a logo nova está no topo, no menu, no login, no cadastro, nos perfis oficiais e até na animação de puxar para atualizar. No login e no cadastro, a logo animada aparece no meio da tela, com o fundo no mesmo tom dela.\n\nO design também foi refeito nos detalhes:\n• Curtos com botões em pílula larga, número de curtidas rolando para cima e para baixo, vibração ao curtir e uma barra só embaixo.\n• Feed com vídeos e fotos maiores, nos formatos certos, sem borda lateral sobrando.\n• Tipografia nova, espaçamento menor, cabeçalho mais fino e linhas mais suaves.\n• Carregamento novo em skeleton: cada página carrega no formato dela, sem logo cinza pulsando.\n• Sala que desce e continua tocando em segundo plano, com página de posts compartilhados no chat.\n• Responder pelo feed abre a tela de resposta completa, igual você pediu.\n• DM com três pontinhos, excluir conversa e visualizações contando de verdade nos posts.\n• Vídeo de outra pessoa colado pelo link mostra o autor original dentro do vídeo.\n• Menu novo: Sala, Comunidades, Premium e Baixar o app dentro do Ver mais.\n• Embaixo do menu: Privacidade e LGPD, Termos, Sobre, Ajuda, Cookies e Regras.\n• Botão + no menu para adicionar outra conta ou criar uma nova, sem sair da atual.\n• Perfis oficiais com a foto da logo nova.\n\nE os Curtos encheram: são 1.000 vídeos novos publicados hoje, só nos Curtos, de dancinha, humor, podcast, El Gato, memes virais, músicas bombando, cortes de lives, batalha, ação e variados de todo tipo. Brasil com mais peso, algoritmo diferente para cada pessoa: quem assiste mais de um tema recebe mais daquele tema, quem pula rápido recebe menos, e vídeo já visto não volta logo.\n\nIsso aqui é a Scorp ficando pronta para receber público: design novo, conteúdo cheio e cada detalhe no código-fonte.\n\nAbre os Curtos e rola. Tem vídeo novo para horas.\nScorp — scorpx.pages.dev',
      media: [
        { type: 'image', url: 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/scorp-feed-logo-nova.png' },
        { type: 'image', url: 'https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-20261231/scorp-menu-novo.png' }],
      replyPolicy: 'todos', createdAt: new Date().toISOString(),
      likesCount: 0, repostsCount: 0, bookmarksCount: 0, viewsCount: 0,
      likedByUserIds: [], repostedByUserIds: [], bookmarkedByUserIds: [],
      viewedByUserIds: [], comments: [] });
  }
  db.officialPost20261231 = true;
  return true;
}
const pubUser = (a, viewerId) => ({
  id: a.id, name: a.name, username: a.username,
  email: viewerId === a.id ? a.email : '', phone: '',
  bio: a.bio || '', avatar: a.avatar || './assets/default_avatar.svg', banner: a.banner || '',
  bannerColor: a.bannerColor || null, bannerDisabled: a.bannerDisabled === true,
  receiveCategoryContent: a.receiveCategoryContent !== false,
  official: a.officialScorp === true,
  affiliatedTo: a.affiliatedTo || null,
  location: a.location || '', website: a.website || '',
  birthDate: viewerId === a.id ? (a.birthDate || '') : '',
  joinedDate: monthYearPt(a.createdAt), joinedAt: a.createdAt || null,
  verifiedSince: monthYearPt(a.premiumActivatedAt) || null,
  verified: verifiedOut(a), followersCount: a._followersCount||0, followingCount: a._followingCount||0,
  premiumTier: (a.premiumTier === 'premium' && a.premiumExpiresAt && Date.parse(a.premiumExpiresAt) > Date.now()) ? 'premium' : 'none', premiumExpiresAt: a.premiumExpiresAt || null, premiumActivatedAt: a.premiumActivatedAt || null, premiumDurationDays: a.premiumDurationDays || null,
  profileRing: (a.premiumTier === 'premium' && a.premiumExpiresAt && Date.parse(a.premiumExpiresAt) > Date.now()) ? (a.profileRing || null) : null,
  nameSticker: nameStickerOut(a),
  profileSticker: profileStickerOut(a),
  fanTeam: a.fanTeam && a.fanTeam.name ? { name: a.fanTeam.name, color: a.fanTeam.color || 'blue' } : null,
  isBot: false, authProvider: 'email', publicKeyJwk: a.publicKeyJwk || null,
  dmPasswordSet: viewerId === a.id ? !!(a.dmPwHash && a.dmPwSalt) : false,
});
const COLLECTIONS = ['posts', 'users', 'spaces', 'communities', 'lists', 'conversations', 'notifications',
  'creatorSubscriptions', 'creatorTips', 'creatorPayouts', 'drafts', 'scheduledPosts', 'bookmarkFolders', 'trends', 'supportTickets', 'lgpdRequests', 'reports'];
const ALLOWED_ORIGINS = new Set(['https://oneseek2-pixel.github.io',
  'https://scorp-social.vercel.app']);
const corsOrigin = (req) => {
  const o = req.headers.get('origin') || '';
  return (ALLOWED_ORIGINS.has(o) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o)) ? o : '*';
};
const clientIp = (req) => req.headers.get('cf-connecting-ip')
  || String(req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || '?';

export class ScorpState {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.db = null;
    this.chunks = {};      // uploads em partes, efêmero (instância)
    this.spaceAudio = {};  // áudio de Space ao vivo, efêmero (instância)
    this.typing = new Map(); // v42: digitando efemero, expira 6s
    this.callSignals = {}; // sinalizacao WebRTC da Reuniao na DM, efemero
    this.recMeta = {};     // cache da meta de gravações (persistida no storage)
    this.rlBuckets = new Map();
    this.sseWriters = new Set();
    this.roomsData = null;      // {rooms:[...]} da chave "rooms" (lazy)
    this.roomsLoading = null;
    this.roomMsgs = new Map();  // cache roomId -> mensagens (chave própria)
    this.persistError = null;
    this.lastPersistAt = null;
    // Carrega do storage antes de atender qualquer requisição.
    ctx.blockConcurrencyWhile(async () => {
      try {
        const stored = await ctx.storage.get('db');
        this.db = (stored && typeof stored === 'object') ? stored : freshDb();
      } catch (e) {
        this.persistError = String(e?.message || e);
        console.error('persistência falhou ao carregar:', this.persistError);
        this.db = freshDb();
      }
      try { this.normalizeDb(); } catch (e) {
        this.persistError = 'normalize: ' + String(e?.message || e);
        console.error('normalizeDb falhou:', this.persistError); }
      // v39: transfere canal/salas do @scorp apagado p/ @s ja na
      // subida (rooms e storage separado); falha aqui nao impede o
      // resto e ensureRooms tenta de novo na primeira rota de sala.
      try { await this.ensureRooms(); } catch (e) {
        console.error('salas nao carregaram na subida:', String(e?.message || e)); }
      // v70: nao salvar db inteiro na subida (CPU/quota 1101 com
      // seed grande); proxima escrita persiste. Seed reaplica
      // idempotente se reiniciar antes.
    });
  }

  seedPosts() {
    if (this._seedCache) return this._seedCache;
    const out = [];
    for (const tuple of SEED_TUPLE_BY_ID.values()) {
      const post = seedPostFromTuple(this.db, tuple);
      if (post) out.push(post);
    }
    this._seedCache = out;
    this._seedById = new Map(out.map(p => [p.id, p]));
    return out;
  }
  allPosts() {
    const dbPosts = this.db.state.posts || [];
    const have = new Set(dbPosts.map(p => p && p.id));
    const deleted = new Set(this.db.state.deletedPostIds || []);
    const virtual = this.seedPosts().filter(p =>
      !have.has(p.id) && !deleted.has(p.id));
    return virtual.length ? [...dbPosts, ...virtual] : dbPosts;
  }
  findPost(id, materialize = false) {
    const found = (this.db.state.posts || []).find(p => p && p.id === id);
    if (found) return found;
    if ((this.db.state.deletedPostIds || []).includes(id)) return null;
    this.seedPosts();
    const tpl = this._seedById.get(id);
    if (!tpl) return null;
    if (!materialize) return tpl;
    const post = { ...tpl, media: tpl.media.map(m => ({ ...m })),
      likedByUserIds: [], repostedByUserIds: [],
      bookmarkedByUserIds: [], viewedByUserIds: [], comments: [] };
    this.db.state.posts.push(post);
    return post;
  }
  postsCount() { return this.allPosts().length; }
  shortsCount() {
    return this.allPosts().filter(p => p && p.shortsOnly === true &&
      !p.replyToId).length;
  }
  /* Pagina de posts visiveis (v82): kind=shorts (so Curtos) ou
     feed (fora dos Curtos). Ordem: com seed, embaralha estavel
     por pessoa (hash seed+id); sem seed, mais novo primeiro. */
  postsPage(me, { kind = 'shorts', offset = 0, limit = 100,
      seed = '' } = {}) {
    const myId = me ? me.id : '';
    const viewerDisposable = !!me && isDisposableHandle(me.username);
    const handleById = new Map((this.db.accounts || []).map(a =>
      [a.id, a.username]));
    let list = this.allPosts().filter(x => x && !x.replyToId &&
      this.canSeePost(x, myId) && this.categoryFeedVisibleTo(x, me) &&
      (viewerDisposable || x.authorId === myId ||
       !isDisposableHandle(handleById.get(x.authorId))) &&
      (kind === 'shorts'
        ? x.shortsOnly === true &&
          (x.media || []).some(m => m && m.type === 'video')
        : x.shortsOnly !== true));
    if (seed) {
      const hash = (str) => { let h = 2166136261;
        for (let i = 0; i < str.length; i++) {
          h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
        return h >>> 0; };
      list = list.map(p => [hash(seed + '|' + p.id), p])
        .sort((a, b) => a[0] - b[0]).map(x => x[1]);
    } else {
      list = list.slice().sort((a, b) =>
        Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0));
    }
    const total = list.length;
    const off = Math.max(0, Math.min(offset, total));
    const lim = Math.max(1, Math.min(limit, 500));
    const page = list.slice(off, off + lim);
    return { posts: page.map(x => this.postForViewer(x, myId)),
      total, offset: off, limit: lim,
      nextOffset: off + page.length < total ? off + page.length : null };
  }

  normalizeDb() {
    const db = this.db;
    db.state = { ...emptyState(), ...(db.state || {}) };
    db.accounts = db.accounts || []; db.sessions = db.sessions || {}; db.uploads = db.uploads || {};
    db.reports = db.reports || []; db.appeals = db.appeals || [];
    db.edgeMeta = db.edgeMeta || {}; // v35: versao por like/follow
    db.tickets = db.tickets || []; db.lgpdRequests = db.lgpdRequests || [];
    db.apiKeys = db.apiKeys || []; db.userMeta = db.userMeta || {};
    ensureAdsDb(db); // v36: db.ads/db.adCredits em banco antigo
    // v37 @italo + v38 @empresas dourado + v39 oficiais/@s sem @scorp
    // (avalia todas: || curto-circuitaria as seguintes).
    const dirtyItalo = applyOwnerItalo(db);
    const dirtyEmpresas = applyEmpresasGold(db);
    const dirtyOfficials = applyOfficialAccounts(db);
    const dirtyInvites = ensureInviteCodes(db); // v40 codigos 6 digitos
    const dirtyCatSeed = applyCategorySeedPosts(db);
    const dirtyOfficialPost = applyOfficialPost20261231(db); // v45+v46+v48+v49+v50+v51+v52
    this.dbDirtyOnLoad = dirtyItalo || dirtyEmpresas ||
      dirtyOfficials || dirtyInvites || dirtyCatSeed || dirtyOfficialPost;
    if (!db.updatedAt) db.updatedAt = new Date().toISOString();
    // Rotacao unica (QA 23:23): streamKey vazou no /api/state anonimo
    // antes da v31; invalida qualquer chave existente uma vez.
    if (!db.liveKeyRotatedV31) {
      const ls = db.state.liveStudio || {};
      for (const k of Object.keys(ls)) {
        if (ls[k] && typeof ls[k] === 'object' && ls[k].streamKey)
          ls[k] = { ...ls[k], streamKey: 'sk_' + randomHex(16) };
      }
      db.liveKeyRotatedV31 = true;
    }
    // Faxina v24 (dono 26/12): posts de prova/auditoria fora do feed.
    const TEST_POST_IDS = new Set(['p_9d629257c18b7c650afb',
      'p_a86d78ee975474381558', 'p_my4jgwr9_whf1o']);
    db.state.posts = (db.state.posts || []).filter(p =>
      !TEST_POST_IDS.has(p.id) &&
      !/^Anúncio de prova da Scorp/.test(p.text || p.content || '') &&
      !/^Post de auditoria de perfil/.test(p.text || p.content || '') &&
      !/Prova de migração para o Cloudflare|Prova Cloudflare \(teste\)/.test(p.text || p.content || '') &&
      !/^Estou ao vivo agora no Space: "(teste|Prova Cloudflare)/.test(p.text || p.content || ''));
  }

  async save({ bump = true } = {}) {
    if (bump) {
      const prev = Date.parse(this.db.updatedAt || '') || 0;
      this.db.updatedAt = new Date(Math.max(Date.now(), prev + 1)).toISOString();
      const payload = textEncoder.encode(
        `event: state\ndata: ${JSON.stringify({ updatedAt: this.db.updatedAt })}\n\n`);
      for (const writer of [...this.sseWriters]) {
        writer.write(payload).catch(() => this.sseWriters.delete(writer));
      }
    }
    try {
      // db.uploads guarda só metadados; os dados ficam nas chaves próprias.
      await this.ctx.storage.put('db', this.db);
      this.lastPersistAt = new Date().toISOString();
      this.persistError = null;
    } catch (e) {
      this.persistError = String(e?.message || e);
      console.error('persistência falhou ao salvar:', this.persistError);
    }
  }

  async storeUpload(id, type, bytes) {
    const b64 = bytesToBase64(bytes);
    const parts = Math.max(1, Math.ceil(b64.length / UPLOAD_SLICE_CHARS));
    for (let start = 0; start < parts; start += 50) {
      const batch = {};
      for (let i = start; i < Math.min(parts, start + 50); i++)
        batch[`upload:${id}:${i}`] = b64.slice(i * UPLOAD_SLICE_CHARS, (i + 1) * UPLOAD_SLICE_CHARS);
      await this.ctx.storage.put(batch);
    }
    this.db.uploads[id] = { type, size: bytes.length, parts };
  }

  async loadUploadBytes(id) {
    const meta = this.db.uploads[id];
    const keys = Array.from({ length: meta.parts }, (_, i) => `upload:${id}:${i}`);
    const found = await this.ctx.storage.get(keys);
    let b64 = '';
    for (const k of keys) {
      const part = found.get(k);
      if (typeof part !== 'string') throw new Error(`upload ${id}: parte ausente no storage`);
      b64 += part;
    }
    return base64ToBytes(b64);
  }


  async loadRecMeta(spaceId) {
    if (this.recMeta[spaceId]) return this.recMeta[spaceId];
    const meta = await this.ctx.storage.get(`recmeta:${spaceId}`);
    if (meta && typeof meta === 'object') { this.recMeta[spaceId] = meta; return meta; }
    return null;
  }
  async deleteRecording(spaceId) {
    const meta = await this.loadRecMeta(spaceId);
    const keys = [`recmeta:${spaceId}`];
    for (const c of (meta?.chunks || []))
      for (let i = 0; i < (c.parts || 1); i++) keys.push(`rec:${spaceId}:${c.seq}:${i}`);
    for (let i = 0; i < keys.length; i += 128)
      await this.ctx.storage.delete(keys.slice(i, i + 128));
    delete this.recMeta[spaceId];
  }
  // Persiste um chunk da gravação. Retorna {stored, truncated}.
  async storeRecChunk(spaceId, chunk) {
    let meta = await this.loadRecMeta(spaceId);
    if (meta && Date.now() - (meta.updatedMs || 0) > REC_TTL_MS) {
      await this.deleteRecording(spaceId); meta = null;
    }
    if (!meta) meta = { spaceId, chunks: [], totalChars: 0, truncated: false,
      nextSeq: 1, createdMs: Date.now(), updatedMs: Date.now() };
    // seq próprio da gravação: o seq ao vivo zera quando a instância
    // do DO reinicia e colidiria com chunks já persistidos.
    chunk = { ...chunk, seq: meta.nextSeq || (meta.chunks.length + 1) };
    if (meta.truncated || meta.totalChars + chunk.data.length > REC_MAX_CHARS) {
      if (!meta.truncated) {
        meta.truncated = true; meta.updatedMs = Date.now();
        await this.ctx.storage.put(`recmeta:${spaceId}`, meta);
        this.recMeta[spaceId] = meta;
      }
      return { stored: false, truncated: true };
    }
    const parts = Math.max(1, Math.ceil(chunk.data.length / UPLOAD_SLICE_CHARS));
    const batch = {};
    for (let i = 0; i < parts; i++)
      batch[`rec:${spaceId}:${chunk.seq}:${i}`] =
        chunk.data.slice(i * UPLOAD_SLICE_CHARS, (i + 1) * UPLOAD_SLICE_CHARS);
    await this.ctx.storage.put(batch);
    meta.chunks.push({ seq: chunk.seq, userId: chunk.userId, mimeType: chunk.mimeType,
      durationMs: chunk.durationMs, createdMs: chunk.createdMs, parts,
      chars: chunk.data.length });
    meta.nextSeq = chunk.seq + 1;
    meta.totalChars += chunk.data.length;
    meta.updatedMs = Date.now();
    await this.ctx.storage.put(`recmeta:${spaceId}`, meta);
    this.recMeta[spaceId] = meta;
    return { stored: true, truncated: false };
  }

  /* ---- Grupos e canais (DM, estilo Telegram) ----
     Fora do state: nao vazam no /api/state filtrado nem pesam o
     polling. SSE emite evento "rooms" proprio, sem bump do
     timestamp de estado (cliente atualiza a DM sem baixar o state). */
  async ensureRooms() {
    if (this.roomsData) return this.roomsData;
    if (!this.roomsLoading) this.roomsLoading = (async () => {
      try {
        const stored = await this.ctx.storage.get('rooms');
        this.roomsData = (stored && Array.isArray(stored.rooms)) ? stored : { rooms: [] };
        if (applyOfficialRooms(this.db, this.roomsData))
          await this.saveRooms();
      } catch (e) { this.roomsLoading = null; throw e; }
    })();
    await this.roomsLoading;
    return this.roomsData;
  }
  async saveRooms() {
    try {
      await this.ctx.storage.put('rooms', this.roomsData);
      this.lastPersistAt = new Date().toISOString();
      this.persistError = null;
    } catch (e) {
      this.persistError = String(e?.message || e);
      console.error('persistência de salas falhou:', this.persistError);
    }
  }
  async loadRoomMsgs(roomId) {
    if (this.roomMsgs.has(roomId)) {
      const cached = this.roomMsgs.get(roomId);
      const alive = cached.filter(m => !m.expiresAt ||
        Date.parse(m.expiresAt) > Date.now());
      if (alive.length !== cached.length) {
        this.roomMsgs.set(roomId, alive);
        await this.saveRoomMsgs(roomId);
      }
      return this.roomMsgs.get(roomId);
    }
    const stored = await this.ctx.storage.get('roommsgs:' + roomId);
    const msgs = Array.isArray(stored) ? stored : [];
    this.roomMsgs.set(roomId, msgs);
    // v39: mensagens do @scorp apagado passam a ser do @s.
    const tomb = this.db && this.db.deletedOfficialScorpId;
    const s = tomb && (this.db.accounts || []).find(a =>
      String(a.username || '').toLowerCase() === 's');
    if (s && tomb !== s.id && replaceIdDeep(msgs, tomb, s.id))
      await this.saveRoomMsgs(roomId);
    return msgs;
  }
  async saveRoomMsgs(roomId) {
    let msgs = this.roomMsgs.get(roomId) || [];
    if (msgs.length > ROOM_MSG_CAP) msgs = msgs.slice(-ROOM_MSG_CAP);
    while (msgs.length > 1 && JSON.stringify(msgs).length > ROOM_MSG_MAX_CHARS)
      msgs = msgs.slice(Math.ceil(msgs.length / 10));
    this.roomMsgs.set(roomId, msgs);
    try {
      await this.ctx.storage.put('roommsgs:' + roomId, msgs);
      this.lastPersistAt = new Date().toISOString();
      this.persistError = null;
    } catch (e) {
      this.persistError = String(e?.message || e);
      console.error('persistência de mensagens da sala falhou:', this.persistError);
    }
    return msgs;
  }
  emitRooms(action, roomId) {
    const payload = textEncoder.encode(
      `event: rooms\ndata: ${JSON.stringify({ type: 'rooms', action, roomId, updatedAt: new Date().toISOString() })}\n\n`);
    for (const writer of [...this.sseWriters])
      writer.write(payload).catch(() => this.sseWriters.delete(writer));
  }
  roomRole(room, userId) {
    const m = (room.members || []).find(x => x.id === userId);
    return m ? m.role : null;
  }
  // v15: convite (codigo guardado na sala; so o dono ve no summary),
  // cargos owner/admin/moderator/member e mensagem fixada (snapshot).
  roomInviteValid(room, code) {
    return !!room.inviteCode && typeof code === 'string' && code.length > 0 &&
      timingSafeEqualStr(code, room.inviteCode);
  }
  roomPinnedSnapshot(msg) {
    const a = this.db.accounts.find(x => x.id === msg.authorId);
    return { id: msg.id, authorId: msg.authorId,
      authorName: a ? a.name : (msg.authorName || 'Conta removida'),
      text: msg.text || this.roomLastMessageText(msg),
      kind: msg.kind || (msg.imageUrl ? 'image' : 'text'),
      hasImage: !!msg.imageUrl, hasAttachment: !!msg.attachment };
  }
  // v16: texto legivel da ultima mensagem por kind (lastMessage,
  // pin e citacao de resposta compartilham).
  roomLastMessageText(msg) {
    const kind = msg.kind || (msg.imageUrl ? 'image' : 'text');
    switch (kind) {
      case 'image': return msg.text ? 'Foto · ' + msg.text : 'Foto';
      case 'file': return 'Arquivo · ' + (msg.attachment?.name || 'arquivo');
      case 'audio': return 'Áudio';
      case 'video': return 'Vídeo';
      case 'location': return 'Localização';
      case 'poll': return 'Enquete · ' + (msg.poll?.question || '');
      case 'checklist': return 'Lista · ' + (msg.checklist?.title || '');
      case 'sticker': return 'Figurinha';
      default: return msg.text || '';
    }
  }
  roomReserved(name, handle) {
    const norm = String(name || '').toLowerCase().replace(/ø/g, 'o')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]/g, '');
    const h = String(handle || '').toLowerCase();
    return norm === 'scorp' || norm === 'scorpatualizacoes' ||
      h === 'scorp' || h === 'scorp_atualizacoes';
  }
  roomOfficial(user) {
    return !!user && (user.officialScorp === true ||
      ['s', 'oscix', 'italo', 'italoe']
        .includes(String(user.username || '').toLowerCase()));
  }
  roomPhotoCheck(v) {
    // Foto da sala: so upload proprio ja existente, imagem, <=300KB.
    // URL com id aleatorio; sala privada nao expoe a URL p/ nao-membro
    // (summary so vai para quem pode ver a sala).
    if (v === undefined || v === null || v === '') return { ok: true, value: null };
    const m = /^\/api\/uploads\/([a-f0-9]{20})$/.exec(String(v));
    const meta = m && this.db && this.db.uploads ? this.db.uploads[m[1]] : null;
    if (!meta || !String(meta.type || '').startsWith('image/') ||
        Number(meta.size || 0) > 307200)
      return { ok: false };
    return { ok: true, value: String(v) };
  }
  roomSummary(room, me, opts = {}) {
    const role = me ? this.roomRole(room, me.id) : null;
    const ow = this.db ? this.db.accounts.find(a => a.id === room.ownerId) : null;
    return { id: room.id, kind: room.kind, name: room.name,
      description: room.description || '', visibility: room.visibility,
      handle: room.handle || null, ownerId: room.ownerId,
      photoUrl: room.photoUrl || null,
      /* Selo da sala: dourado canal oficial; azul concessao manual
         (campo verifiedBlue ou sala oficial Resenha do Detetive,
         pedido do dono 25/12 23:25). Usuario nao se auto-verifica:
         nenhum endpoint aceita verified do cliente. */
      verified: (room.kind === 'channel' &&
        this.roomReserved(room.name, room.handle) &&
        this.roomOfficial(ow)) ? 'gold'
        : (room.verifiedBlue === true ||
           String(room.handle || '').toLowerCase() === 'resenha_do_detetive')
          ? 'blue' : null,
      owner: ow ? { id: ow.id, name: ow.name, handle: ow.username,
        nameSticker: nameStickerOut(ow),
        avatarUrl: ow.avatar || './assets/default_avatar.svg' } : null,
      memberCount: (room.members || []).length,
      joined: !!role, role,
      pinnedMessage: role ? (room.pinnedMessage || null) : null,
      pinnedMessages: role ? (room.pinnedMessages ||
        (room.pinnedMessage ? [room.pinnedMessage] : [])) : [],
      disappearingSec: room.disappearingSec || 0,
      theme: room.theme || null,
      mutedByMe: !!(me && (room.members || [])
        .find(m => m.id === me.id)?.muted),
      inviteEnabled: !!room.inviteCode,
      inviteCode: (me && room.ownerId === me.id) ? (room.inviteCode || null) : null,
      preview: !role && (room.visibility === 'public' || !!opts.inviteValid),
      canJoin: !role && (room.visibility === 'public' || !!opts.inviteValid),
      lastMessage: role ? (room.lastMessage || null) : null,
      updatedAt: room.updatedAt, createdAt: room.createdAt };
  }
  /* v16: room entra p/ apelido/cargo ATUAIS do autor (vale tambem
     p/ mensagens antigas) e p/ nomes de votantes/quem marcou item.
     Sem room (compat), authorNickname/authorRole vem null. */
  roomMessageOut(msg, me, room = null) {
    const a = this.db.accounts.find(x => x.id === msg.authorId);
    const authorMember = room
      ? (room.members || []).find(m => m.id === msg.authorId) : null;
    const reactions = {};
    for (const [emoji, ids] of Object.entries(msg.reactions || {}))
      if (Array.isArray(ids) && ids.length)
        reactions[emoji] = { count: ids.length, mine: !!me && ids.includes(me.id) };
    const kind = msg.kind || (msg.imageUrl ? 'image' : 'text');
    let poll = null;
    if (msg.poll) {
      const p = msg.poll;
      const closed = !!(p.closesAt && Date.parse(p.closesAt) <= Date.now());
      const myVotes = (p.options || [])
        .filter(o => me && (o.votes || []).includes(me.id)).map(o => o.id);
      const voterIds = new Set();
      for (const o of p.options || []) for (const id of o.votes || []) voterIds.add(id);
      poll = { question: p.question, description: p.description || '',
        multiple: !!p.multiple, showVoters: !!p.showVoters,
        allowChange: p.allowChange !== false, allowAdd: !!p.allowAdd,
        shuffle: !!p.shuffle, closesAt: p.closesAt || null, closed,
        totalVotes: (p.options || [])
          .reduce((n, o) => n + (o.votes || []).length, 0),
        voterCount: voterIds.size, myVotes,
        // Quiz: gabarito so depois que EU votei ou a enquete fechou.
        correctIndexes: (myVotes.length || closed)
          ? (p.correctIndexes || null) : null,
        options: (p.options || []).map(o => {
          const out = { id: o.id, text: o.text,
            votes: (o.votes || []).length };
          if (p.showVoters) out.voters = (o.votes || []).map(id => {
            const v = this.db.accounts.find(x => x.id === id);
            const vm = room
              ? (room.members || []).find(m => m.id === id) : null;
            return { id, name: v ? v.name : 'Conta removida',
              handle: v ? v.username : '',
              nickname: vm?.nickname || null };
          });
          return out;
        }) };
    }
    let checklist = null;
    if (msg.checklist) {
      checklist = { title: msg.checklist.title,
        items: (msg.checklist.items || []).map(it => {
          const who = it.doneBy
            ? this.db.accounts.find(x => x.id === it.doneBy) : null;
          const wm = (room && it.doneBy)
            ? (room.members || []).find(m => m.id === it.doneBy) : null;
          return { id: it.id, text: it.text,
            doneBy: it.doneBy || null, doneAt: it.doneAt || null,
            doneByName: it.doneBy
              ? (who ? who.name : 'Conta removida') : null,
            doneByHandle: who ? who.username : null,
            doneByNickname: wm?.nickname || null };
        }) };
    }
    return { id: msg.id, roomId: msg.roomId, authorId: msg.authorId,
      authorName: a ? a.name : (msg.authorName || 'Conta removida'),
      authorHandle: a ? a.username : (msg.authorHandle || ''),
      authorNickname: authorMember?.nickname || null,
      authorRole: authorMember?.role || null,
      authorAvatar: a ? (a.avatar || './assets/default_avatar.svg') : (msg.authorAvatar || './assets/default_avatar.svg'),
      authorVerified: (() => { const h = String(a ? a.username : (msg.authorHandle || '')).toLowerCase();
        const v = a ? verifiedOut(a)
          : (h === 's' || h === 'empresas' || h === 'scorp' || h === 'oscix') ? 'gold' : 'none';
        return v === 'none' ? null : v; })(),
      kind,
      replyTo: msg.replyTo || null,
      imageUrl: msg.imageUrl || null,
      imageW: msg.imageW || null, imageH: msg.imageH || null,
      attachment: msg.attachment || null,
      stickerUrl: msg.stickerUrl || null,
      stickerSource: msg.stickerSource || null,
      authorNameSticker: nameStickerOut(a),
      location: msg.location || null,
      poll, checklist,
      text: msg.text, at: msg.at, seq: msg.seq, reactions,
      expiresAt: msg.expiresAt || null };
  }
  findRoom(idOrHandle) {
    const key = String(idOrHandle || '');
    return this.roomsData.rooms.find(r => r.id === key)
      || this.roomsData.rooms.find(r => r.handle && r.handle === key.replace(/^@/, '').toLowerCase())
      || null;
  }

  // Saida do convite SO pro dono: meu codigo + perfis pendentes
  // (um ativou, falta o outro) e completos (os dois ganharam).
  inviteOut(me) {
    const db = this.db;
    const pending = [], completed = [];
    for (const pair of Object.values(db.invitePairs || {})) {
      if (!pair || (pair.aId !== me.id && pair.bId !== me.id)) continue;
      const otherId = pair.aId === me.id ? pair.bId : pair.aId;
      const other = db.accounts.find(a => a.id === otherId);
      if (!other) continue;
      const item = { profile: pubUser(other),
        iActivated: !!(pair.activations || {})[me.id],
        theyActivated: !!(pair.activations || {})[otherId],
        completedAt: pair.completedAt || null,
        rewardDays: pair.rewardDays || INVITE_REWARD_DAYS };
      (pair.completedAt ? completed : pending).push(item);
    }
    return { code: me.inviteCode || null, pending, completed,
      premium: isPremiumActive(me),
      premiumExpiresAt: me.premiumExpiresAt || null };
  }

  syncUserIntoState(a) {
    const fe = (this.db.state && this.db.state.followEdges) || {};
    a._followingCount = Array.isArray(fe[a.id]) ? fe[a.id].length : 0;
    a._followersCount = Object.values(fe).filter(v => Array.isArray(v) && v.includes(a.id)).length;
    const u = pubUser(a);
    const i = this.db.state.users.findIndex(x => x.id === a.id);
    if (i < 0) { this.db.state.users.push(u); return true; }
    const before = JSON.stringify(this.db.state.users[i]);
    const next = { ...this.db.state.users[i], ...u };
    delete next.premiumRedeemedToken; delete next.inviteCode;
    this.db.state.users[i] = next;
    return JSON.stringify(next) !== before;
  }

  /* Midia data: embutida no state (post/avatar/banner) vira upload
     de verdade e o state passa a carregar so a URL. Era a causa do
     /api/state de 1,5 MB: um unico video data: de 1,4 MB num post.
     Idempotente: id derivado do conteudo, roda antes de servir. */
  async extractDataMedia() {
    const st = this.db.state;
    let changed = false;
    const extract = async (value) => {
      if (typeof value !== 'string' || value.length < 30000) return value;
      const m = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(value);
      if (!m || !m[2]) return value;
      const id = 'm_' + (await sha256Hex(value)).slice(0, 24);
      if (!this.db.uploads[id]) {
        try { await this.storeUpload(id, m[1] || 'application/octet-stream', base64ToBytes(m[3])); }
        catch (e) { return value; }
      }
      changed = true;
      return '/api/uploads/' + id;
    };
    for (const p of st.posts || []) {
      if (!p || !Array.isArray(p.media)) continue;
      for (const item of p.media)
        if (item && typeof item.url === 'string') item.url = await extract(item.url);
    }
    for (const u of st.users || []) {
      if (!u) continue;
      u.avatar = await extract(u.avatar);
      u.banner = await extract(u.banner);
    }
    for (const a of this.db.accounts || []) {
      a.avatar = await extract(a.avatar);
      a.banner = await extract(a.banner);
    }
    if (changed) await this.save();
    return changed;
  }

  /* Estado filtrado por quem pede: DM/notificacao/payout alheios e
     email/aniversario de terceiros nao saem do servidor. Colecoes
     sempre presentes (bundle troca ausente por seed). */
  /* v34: listas pessoais por usuario (close friends, silenciados,
     bloqueados, ocultos, buscas). Antes eram globais com uniao de
     todos: vazava p/ qualquer um e um usuario contaminava o outro. */
  userListsOf(id) {
    this.db.userLists = this.db.userLists || {};
    if (!id) return { closeFriendIds: [], mutedUserIds: [],
      blockedUserIds: [], hiddenPostIds: [], hiddenTrendIds: [],
      recentSearches: [] };
    const cur = this.db.userLists[id] || {};
    return this.db.userLists[id] = {
      closeFriendIds: cur.closeFriendIds || [],
      mutedUserIds: cur.mutedUserIds || [],
      blockedUserIds: cur.blockedUserIds || [],
      hiddenPostIds: cur.hiddenPostIds || [],
      hiddenTrendIds: cur.hiddenTrendIds || [],
      recentSearches: cur.recentSearches || [] };
  }
  communityIsPrivate(c) {
    return !!c && (c.isPrivate === true ||
      c.visibility === 'private' || c.privacy === 'private');
  }
  communityIsMember(c, myId) {
    if (!c || !myId) return false;
    if (c.ownerId === myId || c.creatorId === myId ||
        c.userId === myId) return true;
    const ids = [...(c.moderatorIds || []), ...(c.memberIds || []),
      ...(Array.isArray(c.members) ? c.members.map(m =>
        typeof m === 'string' ? m : (m && (m.userId || m.id))) : [])];
    return ids.includes(myId);
  }
  /* Quem pode ver o post (v34): amigos proximos, comunidade
     privada e exclusivo de assinantes eram so filtro de tela;
     o /api/state entregava tudo p/ anonimo. */
  canSeePost(post, myId) {
    if (!post) return false;
    const st = this.db.state;
    if (post.authorId === myId) return true;
    const co = Array.isArray(post.coAuthors) ? post.coAuthors : [];
    if (myId && co.some(c => c && c.userId === myId &&
        c.status === 'accepted')) return true;
    if (post.visibility === 'close_friends') {
      if (!myId) return false;
      const owner = post.closeFriendsOwnerId || post.authorId;
      if (owner === myId) return true;
      return this.userListsOf(owner).closeFriendIds.includes(myId);
    }
    if (post.communityId) {
      const comm = (st.communities || []).find(c =>
        c && c.id === post.communityId);
      if (comm && this.communityIsPrivate(comm) &&
          !this.communityIsMember(comm, myId)) return false;
    }
    if (post.subscribersOnly) {
      if (!myId) return false;
      return (st.creatorSubscriptions || []).some(x => x &&
        x.creatorId === post.authorId && x.subscriberId === myId &&
        x.status !== 'cancelled' && x.status !== 'expired');
    }
    return true;
  }
  /* Flags/contadores do post na visao de quem pede: likedByMe
     gravado era o do autor e congelava o coracao dos outros. */
  postForViewer(post, myId) {
    if (!post) return post;
    const arr = f => Array.isArray(post[f]) ? post[f] : null;
    const out = { ...post };
    // v44: categoria so sai se o autor e oficial/@italo (banco
    // antigo com campo forjado por comum nao vaza). Sempre os
    // tres campos: category/sourceCredit string ou null,
    // categoryFeed boolean (true so com category).
    const author = (this.db.accounts || []).find(a =>
      a.id === post.authorId);
    if (isCategoryAuthor(author)) {
      const derived = countryThemeCategoryOf(author);
      out.category = cleanCategory(post.category) || derived;
      out.categoryFeed = !!out.category && !post.replyToId &&
        (post.categoryFeed === true || !!derived);
      out.sourceCredit = cleanSourceCredit(post.sourceCredit);
      // v58: preservado no state/detalhe/share p/ o cliente tirar
      // do feed/Explorar/perfil e manter so nos Curtos.
      out.shortsOnly = post.shortsOnly === true && !post.replyToId;
    } else {
      out.category = null; out.categoryFeed = false;
      out.sourceCredit = null; out.shortsOnly = false;
    }
    if (Array.isArray(post.comments))
      out.comments = post.comments.map(cm => {
        if (!cm || typeof cm !== 'object' ||
            !('category' in cm || 'categoryFeed' in cm ||
              'sourceCredit' in cm || 'shortsOnly' in cm)) return cm;
        const c = { ...cm };
        delete c.category; delete c.categoryFeed; delete c.sourceCredit;
        delete c.shortsOnly;
        return c;
      });
    // v47: um nome so p/ citacao nos dois clientes (site usa
    // quotedPostId, app quotePostId): os dois saem iguais.
    const qid = typeof post.quotedPostId === 'string' && post.quotedPostId
      ? post.quotedPostId
      : typeof post.quotePostId === 'string' && post.quotePostId
        ? post.quotePostId : null;
    out.quotedPostId = qid; out.quotePostId = qid;
    const pairs = [['likedByUserIds','likesCount','likedByMe'],
      ['dislikedByUserIds','dislikesCount','dislikedByMe'],
      ['repostedByUserIds','repostsCount','repostedByMe'],
      ['bookmarkedByUserIds','bookmarksCount','bookmarkedByMe']];
    for (const [f, count, flag] of pairs) {
      const a = arr(f);
      if (a) { out[count] = a.length;
        if (flag) out[flag] = !!myId && a.includes(myId); }
    }
    // v62: visualizacoes = contas unicas + sessoes anonimas
    // unicas; sessoes nunca vazam no state.
    out.viewsCount = new Set([...(arr('viewedByUserIds') || []),
      ...(arr('viewSessionIds') || [])]).size;
    delete out.viewSessionIds;
    if (Array.isArray(post.comments))
      out.repliesCount = post.comments.length;
    return out;
  }

  /* v41: post/comentario novo com link de video da Scorp no
     content/text ganha o video do original + referencia
     (originalPostId/originalAuthorId). So o primeiro link que
     resolve p/ post existente, visivel p/ o autor (canSeePost,
     fora de deletedPostIds, prova nao vaza p/ usuario real) e
     com video; nunca o proprio post. Ja tendo originalPostId
     (igual ou nao) nao duplica nem sobrescreve. Media propria
     existente fica; a referencia entra mesmo assim. */
  /* v47: citacao valida so p/ post existente e visivel p/ o
     autor, nunca o proprio. Nome unificado quotedPostId +
     quotePostId (site/app); invalida sai sem derrubar o post. */
  normalizeQuote(post, authorId, lookup) {
    if (!post) return post;
    const raw = typeof post.quotedPostId === 'string' && post.quotedPostId
      ? post.quotedPostId
      : typeof post.quotePostId === 'string' ? post.quotePostId : '';
    delete post.quotedPostId; delete post.quotePostId;
    if (!raw || raw === post.id) return post;
    const orig = lookup(raw);
    if (!orig || orig.deleted ||
        (this.db.state.deletedPostIds || []).includes(raw)) return post;
    if (!this.canSeePost(orig, authorId)) return post;
    post.quotedPostId = raw; post.quotePostId = raw;
    return post;
  }
  attachScorpVideoLink(post, authorId, lookup) {
    if (!post || !authorId) return post;
    // v42: link de Space vira card (spaceId) se o Space existe e o
    // autor pode ve-lo (publico ou participante); privado alheio nao.
    if (!post.spaceId) {
      const t0 = [post.content, post.text]
        .filter(x => typeof x === 'string').join('\n');
      for (const sid of scorpLinkSpaceIds(t0)) {
        const sp = (this.db.state.spaces || []).find(x => x && x.id === sid);
        if (!sp || (this.db.state.deletedSpaceIds || []).includes(sid)) continue;
        if (spaceIsPrivate(sp) && !spaceRoleOf(sp, authorId)) continue;
        post.spaceId = sid;
        break;
      }
    }
    if (post.originalPostId) return post;
    const text = [post.content, post.text]
      .filter(x => typeof x === 'string').join('\n');
    if (!text) return post;
    const del = new Set(this.db.state.deletedPostIds || []);
    const handleOf = (id) => {
      const a = (this.db.accounts || []).find(x => x.id === id);
      if (a) return a.username;
      const u = (this.db.state.users || []).find(x => x && x.id === id);
      return u && u.username;
    };
    const authorDisposable = isDisposableHandle(handleOf(authorId));
    for (const id of scorpLinkPostIds(text)) {
      if (id === post.id || del.has(id)) continue;
      const orig = lookup(id);
      if (!orig || orig.id === post.id || orig.deleted) continue;
      if (!this.canSeePost(orig, authorId)) continue;
      if (!authorDisposable &&
          isDisposableHandle(handleOf(orig.authorId))) continue;
      const vid = videoMediaOf(orig);
      if (!vid.length) continue;
      if (!Array.isArray(post.media) || !post.media.length)
        post.media = vid.map(m => ({ ...m }));
      post.originalPostId = orig.id;
      post.originalAuthorId = orig.authorId || null;
      return post;
    }
    return post;
  }

  // v44: opt-out (receiveCategoryContent=false) nao recebe post
  // categoryFeed de outra pessoa no state/feed. Deslogado e
  // padrao true recebem; o autor sempre ve o proprio; post so
  // categorizado (categoryFeed=false) nao e afetado. Link direto
  // GET /api/posts/:id continua entregando (nao usa este filtro).
  categoryFeedVisibleTo(post, me) {
    if (!me || me.receiveCategoryContent !== false) return true;
    if (!post || post.authorId === me.id) return true;
    const author = (this.db.accounts || []).find(a =>
      a.id === post.authorId);
    const isFeed = !post.replyToId &&
      ((post.categoryFeed === true && cleanCategory(post.category)) ||
       !!countryThemeCategoryOf(author));
    if (!isFeed) return true;
    // Campo forjado legado de comum nao e categoryFeed de verdade.
    return !isCategoryAuthor(author);
  }
  // v44 interesses derivados (sem tabela nova): categorias dos
  // posts que o usuario curtiu/comentou, so de autor oficial/
  // @italo. score = likes + 2*comentarios, maior primeiro.
  categoryInterestsFor(myId) {
    if (!myId) return [];
    const byCat = new Map();
    for (const post of this.db.state.posts || []) {
      if (!post) continue;
      const category = cleanCategory(post.category);
      if (!category) continue;
      const author = (this.db.accounts || []).find(a =>
        a.id === post.authorId);
      if (!isCategoryAuthor(author)) continue;
      const liked = Array.isArray(post.likedByUserIds) &&
        post.likedByUserIds.includes(myId);
      const comments = (Array.isArray(post.comments)
        ? post.comments : []).filter(cm => cm &&
          cm.authorId === myId).length;
      if (!liked && !comments) continue;
      const cur = byCat.get(category) ||
        { category, likes: 0, comments: 0, score: 0 };
      if (liked) cur.likes++;
      cur.comments += comments;
      cur.score = cur.likes + 2 * cur.comments;
      byCat.set(category, cur);
    }
    return [...byCat.values()]
      .sort((a, b) => b.score - a.score ||
        a.category.localeCompare(b.category));
  }

  stateFor(me, opts = {}) {
    const st = this.db.state;
    const myId = me ? me.id : '';
    const mine = (arr, fields) => (arr || []).filter(x =>
      x && myId && fields.some(f => x[f] === myId));
    const myLists = this.userListsOf(myId);
    const closeFriendOfIds = myId ? Object.keys(this.db.userLists || {})
      .filter(owner => owner !== myId &&
        (this.db.userLists[owner].closeFriendIds || [])
          .includes(myId)) : [];
    const cleared = {};
    for (const [k, v] of Object.entries(st.clearedConversations || {})) {
      if (myId && k.endsWith(':' + myId))
        cleared[k.slice(0, -(myId.length + 1))] = v;
    }
    /* v35: prova/QA fora do feed e das sugestoes de quem nao e
       prova (incl. anonimo). Usuario de prova so continua na
       lista de quem o segue ou tem DM com ele (perfil/botao
       Seguir nao quebram); post de prova nao vai p/ feed de
       usuario real nem seguindo. Nada e apagado no banco. */
    const viewerDisposable = !!me && isDisposableHandle(me.username);
    const myFollowing = (st.followEdges && st.followEdges[myId]) || [];
    const dmPartnerIds = new Set();
    for (const c of st.conversations || [])
      if (c && Array.isArray(c.participantIds) &&
          c.participantIds.includes(myId))
        for (const id of c.participantIds) dmPartnerIds.add(id);
    const handleById = new Map((st.users || []).map(u =>
      [u && u.id, u && u.username]));
    for (const a of this.db.accounts || [])
      if (!handleById.has(a.id)) handleById.set(a.id, a.username);
    const userVisible = (u) => !!u && (viewerDisposable ||
      u.id === myId || !isDisposableHandle(u.username) ||
      myFollowing.includes(u.id) || dmPartnerIds.has(u.id));
    const visibleIds = new Set((st.users || [])
      .filter(userVisible).map(u => u.id));
    const followEdgesOut = {};
    for (const [src, targets] of Object.entries(st.followEdges || {})) {
      if (!Array.isArray(targets)) continue;
      if (src === myId) { followEdgesOut[src] = targets; continue; }
      if (!viewerDisposable && !visibleIds.has(src)) continue;
      followEdgesOut[src] = viewerDisposable ? targets
        : targets.filter(id => visibleIds.has(id));
    }
    return { ...st,
      followEdges: followEdgesOut,
      posts: (() => {
        const visible = this.allPosts().filter(x => x &&
          this.canSeePost(x, myId) &&
          this.categoryFeedVisibleTo(x, me) &&
          (viewerDisposable || x.authorId === myId ||
           !isDisposableHandle(handleById.get(x.authorId))));
        // v82 paginacao: shortsLimit corta so os Curtos (o feed
        // inteiro continua); sem o parametro, comportamento antigo.
        if (opts.shortsLimit == null) {
          this._lastPostsPage = null;
          return visible.map(x => this.postForViewer(x, myId));
        }
        const page = this.postsPage(me, { kind: 'shorts',
          offset: opts.shortsOffset || 0,
          limit: opts.shortsLimit, seed: opts.shortsSeed || '' });
        this._lastPostsPage = { shortsTotal: page.total,
          shortsOffset: page.offset, shortsLimit: page.limit,
          shortsNextOffset: page.nextOffset };
        const pageIds = new Set(page.posts.map(p => p.id));
        const feed = visible.filter(x => x.shortsOnly !== true);
        const shorts = visible.filter(x => pageIds.has(x.id));
        return [...feed, ...shorts]
          .map(x => this.postForViewer(x, myId));
      })(),
      postsPage: this._lastPostsPage || null,
      communities: (st.communities || []).filter(c => c &&
        (!this.communityIsPrivate(c) ||
         this.communityIsMember(c, myId))),
      lists: (st.lists || []).filter(l => {
        if (!l) return false;
        const owner = l.ownerId || l.creatorId || l.userId;
        if (l.isPrivate) return !!myId && owner === myId;
        return true;
      }),
      closeFriendIds: myLists.closeFriendIds,
      closeFriendOfIds,
      mutedUserIds: myLists.mutedUserIds,
      blockedUserIds: myLists.blockedUserIds,
      hiddenPostIds: myLists.hiddenPostIds,
      hiddenTrendIds: myLists.hiddenTrendIds,
      recentSearches: myLists.recentSearches,
      followingIds: (st.followEdges && st.followEdges[myId]) || [],
      clearedConversations: cleared,
      users: (st.users || []).filter(userVisible).map(u => {
        if (!u) return u;
        if (u.id === myId) return { ...u,
          dmPasswordSet: !!(me && me.dmPwHash && me.dmPwSalt) };
        const copy = { ...u, email: '', birthDate: '' };
        delete copy.premiumRedeemedToken; delete copy.inviteCode;
        return copy;
      }),
      /* v41: mensagem tombstonada nunca sai, nem se algum sync
         antigo a tiver gravado de volta no banco; o cliente
         recebe os tombstones das PROPRIAS conversas em
         deletedMessageIds p/ purgar o cache local. */
      conversations: (st.conversations || []).filter(c =>
        c && Array.isArray(c.participantIds) &&
        c.participantIds.includes(myId) &&
        c.declinedForUserId !== myId &&
        /* v61 excluir conversa: some p/ quem excluiu; mensagem
           nova depois da exclusao faz voltar (so as novas). */
        !((st.deletedConversations || {})[c.id + ':' + myId] &&
          !(c.messages || []).some(m => m &&
            Date.parse(m.createdAt || m.at || 0) >
            Date.parse((st.deletedConversations || {})[c.id + ':' + myId]))))
        .map(c => {
        const delAt = (st.deletedConversations || {})[c.id + ':' + myId];
        if (delAt) c = { ...c, messages: (c.messages || []).filter(m =>
          m && Date.parse(m.createdAt || m.at || 0) > Date.parse(delAt)) };
        const global = new Set(st.deletedMessageIds || []);
        const tomb = new Set([...global,
          ...(c.deletedMessageIds || [])]);
        if (!tomb.size) return c;
        // Tombstone global legado so entra na conversa se a
        // mensagem (ainda gravada) for dela.
        const own = new Set(c.deletedMessageIds || []);
        for (const m of c.messages || [])
          if (m && global.has(m.id)) own.add(m.id);
        return scrubConvLast({ ...c,
          messages: (c.messages || []).filter(m =>
            m && !tomb.has(m.id)),
          deletedMessageIds: [...own] }, tomb);
      }),
      deletedMessageIds: [...new Set((st.conversations || [])
        .filter(c => c && Array.isArray(c.participantIds) &&
          c.participantIds.includes(myId))
        .flatMap(c => [...(c.deletedMessageIds || []),
          ...(c.messages || []).filter(m => m &&
            (st.deletedMessageIds || []).includes(m.id))
            .map(m => m.id)]))],
      // Space privado so p/ host/participantes; publico normal.
      // Sem isso o /api/state vazava titulo/participantes/chat do
      // privado inteiro p/ qualquer logado (e p/ anonimo).
      spaces: (st.spaces || []).filter(sp => sp &&
        (!spaceIsPrivate(sp) || !!spaceRoleOf(sp, myId)))
        .map(sp => {
          // v42: ouvinte anonimo nao aparece p/ ninguem (nem host);
          // so ele mesmo se ve e todos veem a contagem anonima.
          const parts = sp.participants || [];
          const anon = parts.filter(x => x && x.anonymous &&
            (x.userId || x.id) !== myId);
          if (!anon.length) return sp;
          return { ...sp, anonymousCount: anon.length,
            participants: parts.filter(x => !(x && x.anonymous &&
              (x.userId || x.id) !== myId)) };
        }),
      notifications: mine(st.notifications, ['recipientId']),
      creatorTips: mine(st.creatorTips, ['creatorId', 'senderId']),
      creatorSubscriptions: mine(st.creatorSubscriptions,
        ['creatorId', 'subscriberId']),
      creatorPayouts: mine(st.creatorPayouts, ['creatorId']),
      // Colecoes privadas: so do dono (chave sempre presente, mesmo
      // vazia, p/ o bundle nao trocar por seed). Item legado sem dono
      // nao sai p/ ninguem ate o sync do aparelho carimbar o dono
      // (mergeSync). eliminatedPosts nunca sai.
      drafts: mine(st.drafts, ['userId', 'ownerId', 'authorId']),
      scheduledPosts: (st.scheduledPosts || []).filter(x => x && myId &&
        (x.userId === myId || x.ownerId === myId || x.authorId === myId ||
         (Array.isArray(x.coAuthorIds) && x.coAuthorIds.includes(myId)))),
      bookmarkFolders: mine(st.bookmarkFolders, ['userId', 'ownerId', 'authorId']),
      supportTickets: mine(st.supportTickets, ['userId', 'ownerId', 'requesterId']),
      lgpdRequests: mine(st.lgpdRequests, ['userId', 'ownerId', 'requesterId']),
      reports: mine(st.reports, ['reporterId', 'userId', 'ownerId']),
      eliminatedPosts: [],
      // liveStudio guarda streamKey: so o do proprio dono sai.
      liveStudio: (myId && st.liveStudio && st.liveStudio[myId])
        ? { [myId]: st.liveStudio[myId] } : {},
      /* v41: preferencias (incl. dmBackgrounds) so do dono;
         anonimo nao herda a gaveta vazia ''. */
      userPreferences: (myId && this.db.userPrefs &&
        this.db.userPrefs[myId]) || {},
      settings: (myId && this.db.userSettings &&
        this.db.userSettings[myId]) || {},
      // v44: usuario atual completo (incl. receiveCategoryContent
      // e bannerDisabled) + interesses por categoria derivados.
      currentUser: me ? pubUser(me, me.id) : null,
      categoryInterests: this.categoryInterestsFor(myId),
      currentUserId: myId };
  }

  async newSession(userId) {
    const token = randomHex(32);
    this.db.sessions[await sha256Hex(token)] = { userId, createdAt: Date.now() };
    return token;
  }

  async sessionUserId(token) {
    const key = await sha256Hex(String(token).trim());
    const v = this.db.sessions[key];
    if (!v) return null;
    if (typeof v === 'string') return v; // sessão antiga persistida
    if (Date.now() - (v.createdAt || 0) > SESSION_TTL_MS) { delete this.db.sessions[key]; return null; }
    return v.userId;
  }

  async authUser(req) {
    const m = /^Bearer\s+(.+)$/i.exec(req.headers.get('authorization') || '');
    if (!m) return null;
    const uid = await this.sessionUserId(m[1]);
    return this.db.accounts.find(a => a.id === uid) || null;
  }

  /* Sync com dono: conta logada nao cria/edita como outra pessoa.
     Interacoes legitimas em post alheio (curtir/comentar) passam
     so nos campos de interacao; autor/conteudo sao imutaveis para
     quem nao e o autor. Oscix responde via watcher do cliente:
     excecao estreita, so resposta marcada a post existente. */
  /* v35 anti-oscilacao (video do dono 23:53: like 1->2->1,
     Seguir->Deixar->Seguindo): cada aresta like/follow guarda
     {active, at} da ultima mudanca aceita. Sync cujo snapshot
     nasceu ANTES dessa mudanca (__baseUpdatedAt carimbado pelo
     shim = ultimo X-State-Updated-At que aquela aba viu) nao
     desfaz a aresta: era aba/sessao velha reenviando o estado
     inteiro sem o like/follow novo, e a aba fresca re-adicionava
     no sync seguinte. Sync sem base (APK antigo) segue o
     comportamento anterior, mas registra a versao. */
  edgeApply(key, desired, current, baseMs) {
    if (desired === current) return current;
    const meta = (this.db.edgeMeta || {})[key];
    if (meta && baseMs && baseMs < meta.at && meta.active === current)
      return current; // snapshot velho: nao reverte o confirmado
    this.db.edgeMeta = this.db.edgeMeta || {};
    this.db.edgeMeta[key] = { active: desired, at: Date.now() };
    const keys = Object.keys(this.db.edgeMeta);
    if (keys.length > 20000)
      for (const k of keys.slice(0, keys.length - 20000))
        delete this.db.edgeMeta[k];
    return desired;
  }
  mergeSync(body, me) {
    const db = this.db, s = db.state, myId = me ? me.id : '';
    let baseMs = Date.parse(body.__baseUpdatedAt || '') || 0;
    if (baseMs > Date.now()) baseMs = Date.now();
    const oscix = db.accounts.find(a => a.username.toLowerCase() === 'oscix');
    const INTERACT = ['likes','likedBy','likeCount','reposts','repostedBy',
      'repostCount','bookmarks','bookmarkedBy','bookmarkCount','views',
      'viewCount','comments','commentCount','poll','quotedBy'];
    for (const c of COLLECTIONS) {
      if (!Array.isArray(body[c])) continue;
      const map = new Map((s[c] || []).map(x => [x.id, x]));
      if (c === 'posts' && Array.isArray(body[c]))
        for (const item of body[c]) {
          if (item && item.id && !map.has(item.id) &&
              SEED_TUPLE_BY_ID.has(item.id) &&
              ((Array.isArray(item.comments) && item.comments.some(
                cm => cm && cm.authorId === myId)) ||
               ['likedByUserIds','repostedByUserIds',
                'bookmarkedByUserIds'].some(f =>
                 Array.isArray(item[f]) && item[f].includes(myId)))) {
            const mat = this.findPost(item.id, true);
            if (mat) map.set(item.id, mat);
          }
        }
      for (const item of body[c]) {
        if (!item || !item.id) continue;
        const prev = map.get(item.id);
        const clean = { ...item };
        delete clean.premiumRedeemedToken;
        if (c === 'users') {
          if (item.id !== myId) continue;
          if (!db.accounts.some(a => a.id === item.id)) continue;
          const safe = { ...clean };
          delete safe.verified; delete safe.verifiedKind; delete safe.premiumTier;
          delete safe.inviteCode; delete safe.invitePairs;
          delete safe.premiumExpiresAt; delete safe.isBot;
          delete safe.nameSticker; delete safe.profileRing;
          // Afiliacao/figurinha/time so pelos endpoints com
          // consentimento; sync nao forja afiliado de ninguem.
          delete safe.affiliatedAccountIds; delete safe.affiliatedTo;
          delete safe.official; delete safe.officialScorp;
          delete safe.bannerColor;
          delete safe.profileSticker; delete safe.fanTeam;
          delete safe.birthDate; // data completa nunca fica guardada
          // v44: perfil/preferencia tambem pelo sync (cliente que
          // nao usa PATCH /api/auth/profile): boolean vai p/ a
          // conta e o syncUserIntoState do fim devolve via pubUser.
          const acct = db.accounts.find(a => a.id === item.id);
          if (acct && typeof safe.bannerDisabled === 'boolean')
            acct.bannerDisabled = safe.bannerDisabled;
          if (acct && typeof safe.receiveCategoryContent === 'boolean')
            acct.receiveCategoryContent = safe.receiveCategoryContent;
          const mergedUser = { ...prev, ...safe };
          delete mergedUser.birthDate;
          map.set(item.id, mergedUser);
          continue;
        }
        if (c === 'posts') {
          if (!prev) {
            const isOscixReply = oscix && clean.authorId === oscix.id &&
              (clean.oscixReplyTo || clean.agentReplyTo) &&
              (s.posts || []).some(x => x.id === (clean.oscixReplyTo || clean.agentReplyTo));
            if (clean.authorId !== myId && !isOscixReply) continue;
            // v44: categoria so de oficial/@italo; comum perde
            // category/categoryFeed/sourceCredit (sem rejeitar o
            // post inteiro).
            sanitizeCategoryFields(clean,
              db.accounts.find(a => a.id === clean.authorId));
            // v41: link de video da Scorp no post novo (incl.
            // comentario com replyToId) anexa o video original.
            this.attachScorpVideoLink(clean, clean.authorId,
              id => map.get(id) ||
                this.findPost(id));
            this.normalizeQuote(clean, clean.authorId,
              id => map.get(id) ||
                this.findPost(id));
            map.set(item.id, clean);
          } else {
            /* v35: autor tambem nao sobrescreve interacao com
               snapshot velho (era { ...prev, ...clean }: sync
               velho do proprio autor apagava like dos outros e
               o dele, contador oscilava). Conteudo so do autor;
               interacao e por usuario p/ todo mundo: so a
               propria entrada entra/sai, com guarda anti-velho
               (edgeApply), contador nasce do array. */
            const isAuthor = prev.authorId === myId;
            const next = isAuthor
              ? { ...prev, ...clean, authorId: prev.authorId }
              : { ...prev };
            // v44: edicao do autor nao forja categoria (comum) e
            // nao-autor nunca mexe (next parte do prev). Sync
            // antigo sem os campos preserva os do prev.
            if (isAuthor) sanitizeCategoryFields(next, me);
            // v47: citacao nao muda depois de publicar.
            delete next.quotedPostId; delete next.quotePostId;
            if (prev.quotedPostId || prev.quotePostId) {
              next.quotedPostId = prev.quotedPostId || prev.quotePostId;
              next.quotePostId = next.quotedPostId;
            }
            if (!isAuthor)
              for (const f of INTERACT) if (f in clean) next[f] = clean[f];
            const ARR = [['likedByUserIds','likesCount','like'],
              ['dislikedByUserIds','dislikesCount','dislike'],
              ['repostedByUserIds','repostsCount','repost'],
              ['bookmarkedByUserIds','bookmarksCount','bookmark'],
              ['viewedByUserIds','viewsCount','view']];
            for (const [f, count, kind] of ARR) {
              if (!Array.isArray(clean[f]) &&
                  !Array.isArray(prev[f])) continue;
              const set = new Set(Array.isArray(prev[f])
                ? prev[f] : []);
              if (Array.isArray(clean[f]) && myId) {
                const desired = clean[f].includes(myId);
                const applied = f === 'viewedByUserIds'
                  ? (desired || set.has(myId))
                  : this.edgeApply(kind + ':' + item.id + ':' + myId,
                      desired, set.has(myId), baseMs);
                if (applied) set.add(myId); else set.delete(myId);
              }
              next[f] = [...set];
              next[count] = f === 'viewedByUserIds'
                ? new Set([...next[f],
                    ...(Array.isArray(prev.viewSessionIds)
                      ? prev.viewSessionIds : [])]).size
                : next[f].length;
            }
            /* Campos legados acompanham o contador derivado,
               nunca o snapshot velho. */
            for (const [legacy, count] of [['likes','likesCount'],
                ['likeCount','likesCount'], ['reposts','repostsCount'],
                ['repostCount','repostsCount'],
                ['bookmarks','bookmarksCount'],
                ['bookmarkCount','bookmarksCount'],
                ['views','viewsCount'], ['viewCount','viewsCount']])
              if (legacy in next && typeof next[count] === 'number')
                next[legacy] = next[count];
            delete next.likedByMe; delete next.dislikedByMe;
            delete next.repostedByMe; delete next.bookmarkedByMe;
            if (!isAuthor && prev.poll) next.poll = prev.poll;
            if (Array.isArray(clean.comments)) {
              const known = new Map((prev.comments || []).map(x => [x.id, x]));
              for (const cm of clean.comments)
                if (cm && cm.id && (known.has(cm.id) || cm.authorId === myId)) {
                  if (!known.has(cm.id)) {
                    // v44: comentario nao carrega categoria.
                    delete cm.category; delete cm.categoryFeed;
                    delete cm.sourceCredit; delete cm.shortsOnly;
                    this.attachScorpVideoLink(cm, myId,
                      id => map.get(id) ||
                        this.findPost(id));
                    this.normalizeQuote(cm, myId,
                      id => map.get(id) ||
                        this.findPost(id));
                  }
                  known.set(cm.id, known.get(cm.id) || cm);
                }
              next.comments = [...known.values()];
              next.repliesCount = next.comments.length;
            }
            map.set(item.id, next);
          }
          continue;
        }
        if (c === 'conversations') {
          const parts = prev ? prev.participantIds : clean.participantIds;
          if (!Array.isArray(parts) || !parts.includes(myId)) continue;
          /* v41 anti-ressurreicao: id tombstonado (global ou da
             conversa) nao volta nem pelo cache velho do
             remetente. Conhecidas do servidor sao preservadas
             mesmo se o sync omitir (omitir nao apaga; apagar e
             o DELETE /api/dm/messages); novas so do remetente.
             deletedMessageIds da conversa e do servidor: cliente
             nao forja tombstone pelo campo da conversa. */
          const tomb = new Set([...(s.deletedMessageIds || []),
            ...((prev && prev.deletedMessageIds) || [])]);
          const prevMsgs = ((prev && prev.messages) || [])
            .filter(m => m && m.id);
          const known = new Map(prevMsgs
            .filter(m => !tomb.has(m.id)).map(m => [m.id, m]));
          const byId = new Map(known);
          const newMsgs = [];
          for (const m of (clean.messages || [])) {
            if (!m || !m.id || tomb.has(m.id)) continue;
            if (known.has(m.id))
              byId.set(m.id, { ...known.get(m.id),
                read: m.read, reaction: m.reaction });
            else if ((m.senderId || m.authorId) === myId) {
              byId.set(m.id, m); newMsgs.push(m);
            }
          }
          const msgs = [...byId.values()];
          const conv = scrubConvLast({ ...prev, ...clean,
            participantIds: parts, messages: msgs,
            deletedMessageIds: [...new Set([
              ...((prev && prev.deletedMessageIds) || []),
              ...prevMsgs.filter(m => tomb.has(m.id))
                .map(m => m.id)])] }, tomb);
          const senders = [...new Set(conv.messages.map(m => m.senderId || m.authorId).filter(Boolean))];
          // Solicitacao DM (v32): aceitar/recusar persiste.
          // Antes o aceite do bundle (isRequest=false,
          // requestForUserId=undefined -> some do JSON) mantinha
          // o requestForUserId antigo do prev e apos reload a
          // conversa voltava p/ Solicitacoes. Recusa e so do
          // servidor (declinedForUserId): cliente nao forja nem
          // apaga; mensagem NOVA do remetente reabre a
          // solicitacao p/ quem recusou.
          delete conv.declinedForUserId; delete conv.declinedAt;
          if (prev && prev.declinedForUserId) {
            const newFromOther = newMsgs.some(m =>
              (m.senderId || m.authorId) !== prev.declinedForUserId);
            if (newFromOther) {
              conv.isRequest = true;
              conv.requestForUserId = prev.declinedForUserId;
            } else {
              conv.declinedForUserId = prev.declinedForUserId;
              conv.declinedAt = prev.declinedAt;
              conv.isRequest = true;
              conv.requestForUserId = prev.declinedForUserId;
            }
          } else if (prev && prev.isRequest === false) {
            // ja aceita: sync velho do remetente nao reverte
            conv.isRequest = false; delete conv.requestForUserId;
          } else if (clean.isRequest === false && prev) {
            if (!prev.requestForUserId || prev.requestForUserId === myId) {
              // quem recebeu aceitou
              conv.isRequest = false; delete conv.requestForUserId;
            } else {
              // remetente nao aceita a propria solicitacao
              conv.isRequest = prev.isRequest;
              conv.requestForUserId = prev.requestForUserId;
            }
          }
          if (senders.length === 1 && parts.length > 1 && conv.isRequest !== false) {
            const other = parts.find(id => id !== senders[0]);
            if (other && !(prev && prev.isRequest === false)) {
              conv.isRequest = true; conv.requestForUserId = other;
            }
          }
          map.set(item.id, conv);
          continue;
        }
        if (c === 'notifications') {
          if (!prev) {
            const actor = clean.actorId || clean.senderId || clean.fromUserId;
            // Notificacao nova so de quem agiu (ou p/ si mesmo);
            // sem ator declarado nao entra (forja de sistema).
            if (actor !== myId && clean.recipientId !== myId) continue;
            map.set(item.id, { ...clean, actorId: actor || myId });
          } else if (prev.recipientId === myId) {
            map.set(item.id, { ...prev, read: clean.read });
          }
          continue;
        }
        if (c === 'spaces') {
          const host = prev ? prev.hostId : clean.hostId;
          if (!prev && host !== myId) continue;
          if (prev && host !== myId) {
            // Nao-host (padrao conversations): nao sobrescreve
            // participants/chatMessages/captions/listeners alheios.
            // So a propria entrada (entrar/sair/mudo/mao levantada,
            // sem promover o proprio papel: quem entra vira
            // listener e papel existente fica o do servidor) e a
            // propria mensagem/legenda nova ou editada. Omitir
            // item alheio nao apaga nada.
            const next = { ...prev };
            const ownOf = (x) => x && (x.userId === myId ||
              x.authorId === myId || x.speakerId === myId);
            // Auto-entrada como listener so em Space publico nao
            // encerrado: privado/encerrado so quem ja e host/
            // participante (atualizar a propria entrada e sair
            // continua valendo). Sem isso o sync furava o privado
            // e destravava live/audio p/ o invasor.
            const canSelfJoin = !spaceIsPrivate(prev) && !spaceIsEnded(prev);
            // Identidade da propria entrada/mensagem e do logado,
            // nunca do body (id/authorName/authorHandle/speakerId
            // alheios nao entram).
            const forceIdentity = (x) => {
              const out = { ...x, userId: myId, authorId: myId,
                speakerId: myId, authorName: me.name,
                authorHandle: me.username };
              if ('id' in x) out.id = x.id;
              if ('name' in x) out.name = me.name;
              if ('username' in x) out.username = me.username;
              if ('handle' in x) out.handle = me.username;
              return out;
            };
            if (Array.isArray(clean.participants)) {
              const parts = [...(prev.participants || [])];
              const mineAt = parts.findIndex(x => x &&
                (x.userId === myId || x.id === myId));
              const myClean = clean.participants.find(x => x &&
                (x.userId === myId || x.id === myId));
              if (myClean && mineAt >= 0) {
                parts[mineAt] = { ...parts[mineAt],
                  ...forceIdentity(myClean), id: myId,
                  role: parts[mineAt].role || 'listener' };
              } else if (myClean && canSelfJoin) {
                parts.push({ ...forceIdentity(myClean), id: myId,
                  role: 'listener' });
                if (typeof next.listenerCount === 'number')
                  next.listenerCount += 1;
              } else if (!myClean && mineAt >= 0) {
                if (typeof next.listenerCount === 'number' &&
                    parts[mineAt].role === 'listener')
                  next.listenerCount = Math.max(0, next.listenerCount - 1);
                parts.splice(mineAt, 1);
              }
              next.participants = parts;
            }
            for (const f of ['chatMessages', 'captions']) {
              if (!Array.isArray(clean[f])) continue;
              // Propria mensagem/legenda so de quem pode falar
              // (host/cohost/speaker no estado do servidor): listener
              // nao fura pelo sync a regra do POST /chat.
              if (!spaceCanSpeak(prev, myId)) continue;
              const known = new Map((prev[f] || [])
                .filter(x => x && x.id).map(x => [x.id, x]));
              for (const m of clean[f]) {
                if (!m || !m.id) continue;
                const old = known.get(m.id);
                if (old) {
                  if (ownOf(old))
                    known.set(m.id, { ...old, ...forceIdentity(m) });
                } else if (ownOf(m)) {
                  known.set(m.id, forceIdentity(m));
                }
              }
              next[f] = [...known.values()];
            }
            // v42: reacao (coracao) e post compartilhado proprios.
            for (const f of ['reactions', 'sharedPosts']) {
              if (!Array.isArray(clean[f])) continue;
              const known = new Map((prev[f] || [])
                .filter(x => x && x.id).map(x => [x.id, x]));
              for (const m of clean[f]) {
                if (!m || !m.id) continue;
                if (f === 'sharedPosts') {
                  const pid = String(m.postId || '');
                  const target = this.findPost(pid);
                  if (!target || !this.canSeePost(target, myId)) continue;
                }
                const old = known.get(m.id);
                if (old) { if (ownOf(old)) known.set(m.id, { ...old, ...forceIdentity(m) }); }
                else if (ownOf(m)) known.set(m.id, forceIdentity(m));
              }
              next[f] = [...known.values()].slice(-200);
            }
            if (Array.isArray(clean.listeners)) {
              const idOf = (x) => typeof x === 'string' ? x
                : (x && (x.userId || x.id));
              const prevListeners = [...(prev.listeners || [])];
              const cleanHasMe = clean.listeners.some(x => idOf(x) === myId);
              const prevHasMe = prevListeners.some(x => idOf(x) === myId);
              if (cleanHasMe && !prevHasMe && canSelfJoin) {
                const myEntry = clean.listeners.find(x => idOf(x) === myId);
                prevListeners.push(typeof myEntry === 'string' ? myId
                  : { ...forceIdentity(myEntry), id: myId });
              } else if (!cleanHasMe && prevHasMe) {
                next.listeners = prevListeners.filter(x => idOf(x) !== myId);
              }
              if (next.listeners === undefined) next.listeners = prevListeners;
            }
            map.set(item.id, next);
          } else {
            const mergedSpace = { ...prev, ...clean, hostId: host };
            // v42: ate 10 oradores alem do host; excedente volta a ouvinte.
            let speakers = 0;
            mergedSpace.participants = (mergedSpace.participants || []).map(x => {
              if (!x || !['cohost', 'speaker'].includes(x.role)) return x;
              speakers++;
              return speakers > 10 ? { ...x, role: 'listener' } : x;
            });
            map.set(item.id, mergedSpace);
          }
          continue;
        }
        if (['creatorTips','creatorSubscriptions','creatorPayouts'].includes(c)) {
          if (!prev) {
            const actor = c === 'creatorTips' ? clean.senderId
              : c === 'creatorSubscriptions' ? clean.subscriberId : clean.creatorId;
            if (actor !== myId) continue;
            map.set(item.id, clean);
          } else if (prev.creatorId === myId || prev.senderId === myId ||
                     prev.subscriberId === myId) {
            map.set(item.id, { ...prev, ...clean,
              creatorId: prev.creatorId, senderId: prev.senderId,
              subscriberId: prev.subscriberId });
          }
          continue;
        }
        if (['drafts','scheduledPosts','bookmarkFolders','supportTickets',
             'lgpdRequests','reports'].includes(c)) {
          // Privado: dono declarado alheio nao entra nem e editado.
          // Cliente atual nao manda dono em draft/agendado/pasta:
          // carimba quem sincronizou p/ o stateFor filtrar depois.
          const fields = c === 'reports'
            ? ['reporterId', 'userId', 'ownerId']
            : ['userId', 'ownerId', 'authorId', 'requesterId'];
          const ownerOf = (x) => x && fields.map(f => x[f]).find(Boolean);
          const prevOwner = ownerOf(prev), cleanOwner = ownerOf(clean);
          if ((prevOwner && prevOwner !== myId) ||
              (cleanOwner && cleanOwner !== myId)) continue;
          const merged = { ...prev, ...clean };
          if (!ownerOf(merged))
            merged[c === 'reports' ? 'reporterId' : 'userId'] = myId;
          // v44: agendado segue a mesma regra de categoria do post.
          if (c === 'scheduledPosts')
            sanitizeCategoryFields(merged, me);
          // v41: agendado novo com link de video ja nasce com a
          // referencia (publicar depois nao reprocessa).
          if (c === 'scheduledPosts' && !prev) {
            this.attachScorpVideoLink(merged, myId,
              id => this.findPost(id));
            this.normalizeQuote(merged, myId,
              id => this.findPost(id));
          }
          map.set(item.id, merged);
          continue;
        }
        if (['lists','communities'].includes(c)) {
          const owner = prev ? (prev.ownerId || prev.creatorId || prev.userId)
            : (clean.ownerId || clean.creatorId || clean.userId);
          if (!prev && owner && owner !== myId) continue;
          if (!prev) {
            // Sem dono declarado carimba quem criou (lista/
            // comunidade orfa nao fica editavel por qualquer um).
            map.set(item.id, { ...clean,
              ownerId: owner || myId,
              ...(c === 'communities'
                ? { moderatorIds: [...new Set([
                    ...(clean.moderatorIds || []), myId])] }
                : {}) });
          } else if (owner && owner !== myId) {
            const next = { ...prev };
            const isPriv = c === 'lists' ? !!prev.isPrivate
              : this.communityIsPrivate(prev);
            if (!isPriv) {
              /* Publica: so a propria entrada/saida (seguir/
                 participar), nunca mexer nos outros membros. */
              for (const f of ['memberIds','followers','subscriberIds']) {
                if (!Array.isArray(clean[f])) continue;
                const set = new Set(Array.isArray(prev[f])
                  ? prev[f] : []);
                if (clean[f].includes(myId)) set.add(myId);
                else set.delete(myId);
                next[f] = [...set];
              }
              if (Array.isArray(next.memberIds))
                next.membersCount = next.memberIds.length;
            }
            map.set(item.id, next);
          } else map.set(item.id, { ...prev, ...clean,
            ownerId: owner || myId });
          continue;
        }
        map.set(item.id, { ...prev, ...clean });
      }
      s[c] = [...map.values()];
    }
    if (myId && body.followEdges && typeof body.followEdges === 'object' &&
        Array.isArray(body.followEdges[myId])) {
      /* v35: seguir nao e mais substituicao cega da lista —
         snapshot velho (sem o follow novo) desfazia o Seguir e
         a aba fresca re-seguia. Por alvo, com guarda anti-velho. */
      const prevSet = new Set((s.followEdges && s.followEdges[myId]) || []);
      const desiredSet = new Set(body.followEdges[myId]
        .filter(id => typeof id === 'string' && id && id !== myId));
      const out = new Set(prevSet);
      for (const target of new Set([...prevSet, ...desiredSet])) {
        const applied = this.edgeApply('follow:' + myId + ':' + target,
          desiredSet.has(target), prevSet.has(target), baseMs);
        if (applied) out.add(target); else out.delete(target);
      }
      s.followEdges = { ...s.followEdges, [myId]: [...out] };
    }
    const ownPost = id => (s.posts || []).some(x => x.id === id && x.authorId === myId);
    const ownSpace = id => (s.spaces || []).some(x => x.id === id && x.hostId === myId);
    const ownList = id => (s.lists || []).some(x =>
      x.id === id && (x.ownerId || x.creatorId || x.userId) === myId);
    const ownMsg = id => (s.conversations || []).some(cv =>
      (cv.messages || []).some(m => m.id === id &&
        (m.senderId || m.authorId) === myId));
    const delGuard = { deletedPostIds: ownPost, deletedSpaceIds: ownSpace,
      deletedListIds: ownList, deletedMessageIds: ownMsg };
    for (const k of ['deletedPostIds', 'deletedSpaceIds', 'deletedListIds', 'deletedMessageIds'])
      if (Array.isArray(body[k])) {
        const incoming = delGuard[k] ? body[k].filter(delGuard[k]) : body[k];
        s[k] = [...new Set([...(s[k] || []), ...incoming])];
      }
    /* v41: tombstone de DM (endpoint ou sync do remetente)
       remove a mensagem da conversa p/ os dois e fica gravado
       nela; sync velho depois nao ressuscita (merge acima). */
    if ((s.deletedMessageIds || []).length) {
      const tomb = new Set(s.deletedMessageIds);
      for (const cv of s.conversations || []) {
        if (!cv || !Array.isArray(cv.messages)) continue;
        const hit = cv.messages.filter(m => m && tomb.has(m.id));
        if (!hit.length) continue;
        cv.messages = cv.messages.filter(m => m && !tomb.has(m.id));
        cv.deletedMessageIds = [...new Set([
          ...(cv.deletedMessageIds || []), ...hit.map(m => m.id)])];
        scrubConvLast(cv, tomb);
      }
    }
    /* Pessoais (v34): por usuario e substituindo, p/ tirar da
       lista funcionar e ninguem ver a lista do outro. close
       FriendOfIds e derivado no stateFor, nao aceito do cliente. */
    if (myId) {
      const mineLists = this.userListsOf(myId);
      for (const k of ['closeFriendIds', 'mutedUserIds',
          'blockedUserIds', 'hiddenPostIds', 'hiddenTrendIds',
          'recentSearches'])
        if (Array.isArray(body[k]))
          mineLists[k] = [...new Set(body[k]
            .filter(x => typeof x === 'string' && x.length <= 200))]
            .slice(0, 1000);
    }
    db.userPrefs = db.userPrefs || {}; db.userSettings = db.userSettings || {};
    /* v41: dmBackgrounds e demais preferencias sao por usuario
       (gaveta do dono); sem login nao grava na gaveta ''. */
    if (myId && body.userPreferences &&
        typeof body.userPreferences === 'object')
      db.userPrefs[myId] = { ...(db.userPrefs[myId] || {}), ...body.userPreferences };
    if (myId && body.settings && typeof body.settings === 'object')
      db.userSettings[myId] = { ...(db.userSettings[myId] || {}), ...body.settings };
    if (body.liveStudio && typeof body.liveStudio === 'object')
      s.liveStudio = { ...s.liveStudio, [myId]: body.liveStudio[myId] || body.liveStudio };
    if (body.clearedConversations && typeof body.clearedConversations === 'object') {
      const mineCleared = {};
      for (const [cid, v] of Object.entries(body.clearedConversations)) {
        const cv = (s.conversations || []).find(x => x.id === cid);
        if (cv && (cv.participantIds || []).includes(myId))
          mineCleared[cid + ':' + myId] = v;
      }
      s.clearedConversations = { ...s.clearedConversations, ...mineCleared };
    }
    const del = new Set(s.deletedPostIds || []);
    s.posts = s.posts.filter(p => !del.has(p.id));
    for (const a of db.accounts) this.syncUserIntoState(a);
  }

  rlPrune(now) {
    if (this.rlBuckets.size <= 10000) return;
    for (const [k, arr] of this.rlBuckets) {
      const kept = arr.filter(t => now - t < 60 * 60 * 1000);
      if (kept.length) this.rlBuckets.set(k, kept);
      else this.rlBuckets.delete(k);
    }
  }
  rateCheck(key, max, windowMs) {
    const now = Date.now();
    const arr = (this.rlBuckets.get(key) || []).filter(t => now - t < windowMs);
    this.rlBuckets.set(key, arr);
    return arr.length >= max;
  }
  rateRecord(key, windowMs) {
    const now = Date.now();
    const arr = (this.rlBuckets.get(key) || []).filter(t => now - t < windowMs);
    arr.push(now); this.rlBuckets.set(key, arr);
    this.rlPrune(now);
  }
  rateLimited(key, max, windowMs) {
    const limited = this.rateCheck(key, max, windowMs);
    this.rateRecord(key, windowMs);
    return limited;
  }

  async fetch(req) {
    const db = this.db;
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const send = (code, obj, extra = {}) => new Response(obj === null ? null : JSON.stringify(obj), {
      status: code,
      headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': corsOrigin(req), 'Vary': 'Origin',
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
        'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Filename,If-None-Match',
        'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
        'Access-Control-Expose-Headers': 'X-State-Updated-At,ETag,X-DB-Epoch',
        'X-DB-Epoch': DB_EPOCH, 'Cache-Control': 'no-store', ...extra },
    });
    if (req.method === 'OPTIONS') return send(204, null);
    const raw = new Uint8Array(await req.arrayBuffer());
    if (raw.length > MAX_BODY)
      return send(413, { error: 'Arquivo ou dados maiores que o limite do servidor de teste (25 MB).' });
    let body = {};
    if (raw.length && String(req.headers.get('content-type') || '').includes('application/json')) {
      try { body = JSON.parse(new TextDecoder().decode(raw)); }
      catch { return send(400, { error: 'JSON inválido no corpo da requisição.' }); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};
    }
    const authReply = async (a, isNew = false) => {
      const changed = this.syncUserIntoState(a);
      const token = await this.newSession(a.id);
      await this.save({ bump: isNew || changed });
      return send(200, { authenticated: true, user: pubUser(a, a.id), token, sessionToken: token }); };

    try {
      const me = await this.authUser(req);
      if (path === '/api/health')
        return send(200, { ok: true, status: 'test-environment', disposable: false, version: 111, epoch: DB_EPOCH, persistence: 'cloudflare-durable-object', persistenceConfigured: true, persistent: true, persistError: this.persistError, lastPersistAt: this.lastPersistAt, users: db.accounts.length, posts: this.postsCount(), shorts: this.shortsCount(), dbPosts: db.state.posts.length });
      if (path === '/api/geo') return send(200, { countryCode: 'BR', language: 'pt-BR' });
      /* v62: visualizacao conta 1x por conta logada ou sessao
         anonima (cliente manda post >=50% na tela por 800ms).
         Autor nao conta o proprio; prova nao conta; so post
         visivel p/ quem pede. */
      if (path === '/api/posts/views' && req.method === 'POST') {
        if (this.rateLimited('views:' + clientIp(req), 240, 60 * 1000))
          return send(429, { ok: false, error: 'Muitos pedidos seguidos.' });
        const ids = [...new Set((Array.isArray(body.ids) ? body.ids : [])
          .filter(x => typeof x === 'string').slice(0, 50))];
        const sess = String(body.sessionId || '');
        if (!me && !/^[A-Za-z0-9_-]{8,80}$/.test(sess))
          return send(400, { ok: false, error: 'Sessão inválida.' });
        const meDisposable = !!me && isDisposableHandle(me.username);
        const sessKey = me ? null : 's:' + (await sha256Hex(sess)).slice(0, 32);
        const views = {}; let changed = false;
        for (const id of ids) {
          const post = this.findPost(id, true);
          if (!post || post.deleted ||
              (db.state.deletedPostIds || []).includes(id) ||
              !this.canSeePost(post, me ? me.id : '')) continue;
          if (!meDisposable && post.authorId !== (me && me.id)) {
            if (me) {
              post.viewedByUserIds = Array.isArray(post.viewedByUserIds)
                ? post.viewedByUserIds : [];
              if (!post.viewedByUserIds.includes(me.id)) {
                post.viewedByUserIds.push(me.id); changed = true; }
            } else {
              post.viewSessionIds = Array.isArray(post.viewSessionIds)
                ? post.viewSessionIds : [];
              if (!post.viewSessionIds.includes(sessKey)) {
                post.viewSessionIds.push(sessKey); changed = true; }
            }
          }
          post.viewsCount = new Set([...(post.viewedByUserIds || []),
            ...(post.viewSessionIds || [])]).size;
          views[id] = post.viewsCount;
        }
        if (changed) await this.save({ bump: false });
        return send(200, { ok: true, views });
      }
      /* v57 (dono 30/12): link limpo scorpx.pages.dev/p/<id>
         colado em qualquer lugar (Telegram/WhatsApp/...) vira
         preview de video com icone da Scorp, igual link de
         Instagram no Telegram. A pagina /p/<id> (Pages
         Function no site) busca SO este post aqui e monta
         og:video/og:image; clicar no icone volta p/ a Scorp.
         Publico deslogado, mas so post que anonimo ja pode
         ver no state (canSeePost sem login): close friends,
         comunidade privada, so-assinantes, apagado e post de
         conta de prova nao vazam. Categoria oficial sai sem
         nome/@/foto, como no feed. */
      const sharePost = /^\/api\/share\/post\/([A-Za-z0-9_-]+)$/.exec(path);
      if (sharePost && req.method === 'GET') {
        if (this.rateLimited('share:' + clientIp(req), 240, 60 * 1000))
          return send(429, { ok: false, error: 'Muitos pedidos seguidos.' });
        const post = this.findPost(sharePost[1]);
        const author = post && (db.accounts || []).find(a =>
          a.id === post.authorId);
        if (!post || post.deleted ||
            (db.state.deletedPostIds || []).includes(post.id) ||
            !this.canSeePost(post, '') ||
            isDisposableHandle(author?.username))
          return send(404, { ok: false, error: 'Post não encontrado.' });
        const view = this.postForViewer(post, '');
        const abs = (u) => typeof u === 'string' && u
          ? (u.startsWith('/api/') ? url.origin + u
            : /^https:\/\//i.test(u) ? u : '') : '';
        const media = (Array.isArray(view.media) ? view.media : [])
          .map(item => {
            if (!item || typeof item !== 'object') return null;
            const itemUrl = abs(typeof item.url === 'string'
              ? item.url : item.src);
            if (!itemUrl) return null;
            const kind = String(item.type || item.kind ||
              item.mimeType || item.mime || '').toLowerCase();
            const isVideo = kind === 'video' ||
              kind.startsWith('video/') ||
              /\.(mp4|webm|mov|m4v)(\?|#|$)/i.test(itemUrl);
            const dim = (v) => {
              const n = Math.floor(Number(v));
              return Number.isFinite(n) && n > 0 && n <= 10000
                ? n : null; };
            return { type: isVideo ? 'video' : 'image',
              url: itemUrl,
              poster: abs(item.poster || item.thumbnail ||
                item.thumb || '') || null,
              width: dim(item.width), height: dim(item.height) };
          }).filter(Boolean);
        if (!media.length && typeof view.videoUrl === 'string' &&
            abs(view.videoUrl))
          media.push({ type: 'video', url: abs(view.videoUrl),
            poster: null, width: null, height: null });
        const category = view.categoryFeed === true;
        return send(200, { ok: true, post: {
          id: post.id,
          content: String(view.content || view.text || '')
            .slice(0, 1000),
          createdAt: post.createdAt || null,
          categoryFeed: category,
          shortsOnly: view.shortsOnly === true,
          author: category || !author ? null : {
            name: String(author.name || author.username || '')
              .slice(0, 80),
            username: String(author.username || '').slice(0, 40),
          },
          media,
        } }, { 'Cache-Control':
          'public, max-age=60, stale-while-revalidate=300' });
      }
      /* GIFs v43: publico (sem login), q vazio = trending.
         limit 1-48 (padrao 30). Falha do GifSnap nao vira lista
         falsa: 502 com items vazio. */
      if (path === '/api/gifs' && req.method === 'GET') {
        if (this.rateLimited('gifs:' + clientIp(req), 120, 60 * 1000))
          return send(429, { ok: false, items: [],
            error: 'Muitos pedidos de GIF seguidos. Espere um pouco e tente de novo.' });
        const q = String(url.searchParams.get('q') || '').trim().slice(0, 100);
        const rawLimit = Math.floor(Number(url.searchParams.get('limit')));
        const limit = Number.isFinite(rawLimit) && rawLimit > 0
          ? Math.min(48, rawLimit) : 30;
        try {
          const items = await fetchGifs(q, limit);
          return send(200, { ok: true, items, source: 'GifSnap', query: q },
            { 'Cache-Control': 'public, max-age=300, stale-while-revalidate=60' });
        } catch (e) {
          console.error('gifs indisponiveis:', String(e?.message || e));
          return send(502, { ok: false, items: [],
            error: 'GIFs indisponíveis agora. Tente de novo em instantes.' });
        }
      }
      if (path === '/api/auth/providers' || path === '/api/security/status')
        return send(200, { providers: [], oauthProviders: [] });
      if (path === '/api/auth/check-username') {
        const u = (url.searchParams.get('username') || '').replace(/^@/, '').toLowerCase();
        return send(200, { available: !!u && !isReservedUsername(u) &&
          !db.accounts.some(a => a.username.toLowerCase() === u), normalized: u });
      }
      if (path === '/api/auth/username-available' && req.method === 'GET') {
        const u = String(url.searchParams.get('u') || '').replace(/^@/, '').trim();
        if (!/^[A-Za-z0-9_.-]{3,30}$/.test(u))
          return send(200, { available: false, reason: 'formato' });
        const taken = isReservedUsername(u) || db.accounts.some(a => a.username.toLowerCase() === u.toLowerCase());
        return send(200, { available: !taken, reason: taken ? 'em-uso' : null });
      }
      if (path === '/api/auth/register' && req.method === 'POST') {
        if (this.rateLimited('register:' + clientIp(req), 10, 60 * 60 * 1000))
          return send(429, { error: 'Muitos cadastros seguidos. Espere um pouco e tente de novo.' });
        const username = String(body.username || '').replace(/^@/, '').trim();
        const email = String(body.email || '').trim().toLowerCase();
        if (!username || !email || !body.password) return send(400, { error: 'Preencha nome de usuário, e-mail e senha.' });
        if (!/^[A-Za-z0-9_.-]{3,30}$/.test(username))
          return send(400, { error: 'Usuário: 3 a 30 caracteres, só letras, números, ponto, hífen ou underline.' });
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254)
          return send(400, { error: 'E-mail inválido.' });
        if (String(body.password).length < 6 || String(body.password).length > 200)
          return send(400, { error: 'A senha deve ter pelo menos 6 caracteres.' });
        if (db.accounts.some(a => a.username.toLowerCase() === username.toLowerCase()))
          return send(409, { error: 'Esse @usuário já existe no ambiente de teste.' });
        if (db.accounts.some(a => a.email === email))
          return send(409, { error: 'Esse e-mail já tem conta no ambiente de teste.' });
        /* Nascimento (dono 26/12 00:16): fluxo novo manda birthDate;
           servidor valida 18+ e guarda SO o ano + verificacao, nao
           a data completa. Cliente antigo sem birthDate segue. */
        if (isReservedUsername(username))
          return send(409, { error: 'Esse @usuário é reservado.' });
        if (!body.birthDate)
          return send(400, { error: 'Informe sua data de nascimento. A Scorp é para maiores de 18 anos.' });
        const birthCheck = birthDateCheck(body.birthDate);
        if (!birthCheck.ok)
          return send(birthCheck.status, { error: birthCheck.error });
        const birthYear = birthCheck.birthYear;
        const a = { id: 'u_' + randomHex(8),
          name: String(body.name || username).slice(0, 80), username, email,
          bio: String(body.bio || '').slice(0, 500),
          avatar: typeof body.avatar === 'string' && body.avatar.length <= 3_000_000 ? body.avatar : './assets/default_avatar.svg',
          birthYear, ageVerified: birthYear !== null,
          // v44: preferencia de categoria no cadastro (padrao
          // true; so boolean e honrado) + bannerDisabled.
          receiveCategoryContent:
            typeof body.receiveCategoryContent === 'boolean'
              ? body.receiveCategoryContent : true,
          bannerDisabled: body.bannerDisabled === true,
          createdAt: new Date().toISOString(),
          publicKeyJwk: body.publicKeyJwk || null, ...(await hashPw(String(body.password))) };
        a.inviteCode = newInviteCode(db); // v40: codigo de convite
        db.accounts.push(a);
        /* Conta nova segue @italo automaticamente (regra do dono). */
        const donos = db.accounts.filter(x =>
          ['italo','italoo'].includes(x.username.toLowerCase()) && x.id !== a.id);
        if (donos.length) {
          db.state.followEdges = db.state.followEdges || {};
          db.state.followEdges[a.id] = donos.map(x => x.id);
        }
        this.syncUserIntoState(a);
        return authReply(a, true);
      }
      if ((path === '/api/auth/login' || path === '/api/auth/social') && req.method === 'POST') {
        const idf = String(body.identifier || body.email || body.username || '').replace(/^@/, '').trim().toLowerCase();
        if (this.rateLimited('login:' + clientIp(req) + ':' + idf, 20, 10 * 60 * 1000))
          return send(429, { error: 'Muitas tentativas de login. Espere alguns minutos e tente de novo.' });
        const a = db.accounts.find(x => x.email === idf ||
          x.username.toLowerCase() === idf ||
          handleHistoryOf(x).includes(idf));
        if (!a) await pbkdf2Hex(String(body.password || ''), randomHex(16)); // tempo parecido c/ senha errada
        if (!a || !(await checkPw(String(body.password || ''), a)))
          return send(401, { error: 'Conta de teste não encontrada ou senha errada. Contas antigas não existem aqui.' });
        return authReply(a);
      }
      if (path === '/api/auth/me') {
        if (!me) return send(200, { authenticated: false, user: null });
        return send(200, { authenticated: true, user: pubUser(me, me.id) });
      }
      if (path === '/api/auth/logout' || path === '/api/auth/logout-all') {
        const m = /^Bearer\s+(.+)$/i.exec(req.headers.get('authorization') || '');
        if (m) delete db.sessions[await sha256Hex(m[1].trim())];
        if (path.endsWith('logout-all') && me)
          for (const k of Object.keys(db.sessions)) { const v = db.sessions[k]; if ((typeof v === 'string' ? v : v?.userId) === me.id) delete db.sessions[k]; }
        await this.save({ bump: false }); return send(200, { ok: true });
      }
      if (path === '/api/auth/profile' && req.method === 'PATCH') {
        if (!me) return send(401, { error: 'Não autenticado.' });
        // Valida username/birthDate ANTES de mutar qualquer campo:
        // @ nao vira reservado (mesma lista do registro; manter o
        // proprio @ atual, mesmo reservado de conta oficial antiga,
        // segue permitido) e birthDate so entra se 18+, guardando
        // so ano + verificacao, nunca a data completa.
        let nextUsername = null, nextBirthYear = null;
        if (body.username !== undefined && body.username !== null &&
            String(body.username).trim() !== '') {
          nextUsername = String(body.username).replace(/^@/, '').trim();
          if (!/^[A-Za-z0-9_.-]{3,30}$/.test(nextUsername))
            return send(400, { error: 'Usuário: 3 a 30 caracteres, só letras, números, ponto, hífen ou underline.' });
          if (nextUsername.toLowerCase() !== me.username.toLowerCase() &&
              isReservedUsername(nextUsername) &&
              !(nextUsername.toLowerCase() === 'italo' &&
                isOwnerItaloAccount(me)))
            return send(409, { error: 'Esse @usuário é reservado.' });
          if (db.accounts.some(a => a.id !== me.id &&
              a.username.toLowerCase() === nextUsername.toLowerCase()))
            return send(409, { error: 'Usuário indisponível.' });
        }
        if (body.birthDate !== undefined && body.birthDate !== null &&
            body.birthDate !== '') {
          const bc = birthDateCheck(body.birthDate);
          if (!bc.ok) return send(bc.status, { error: bc.error });
          nextBirthYear = bc.birthYear;
        }
        const CAPS = { name: 80, bio: 500, avatar: 3_000_000, banner: 3_000_000, location: 120, website: 300 };
        for (const k of Object.keys(CAPS)) if (typeof body[k] === 'string' && body[k].length <= CAPS[k]) me[k] = body[k];
        // v44: banner desligado no perfil + preferencia de
        // categoria tambem por aqui (boolean; resto ignorado).
        if (typeof body.bannerDisabled === 'boolean')
          me.bannerDisabled = body.bannerDisabled;
        if (typeof body.receiveCategoryContent === 'boolean')
          me.receiveCategoryContent = body.receiveCategoryContent;
        if (nextUsername &&
            nextUsername.toLowerCase() !== me.username.toLowerCase()) {
          const beforeHandle = me.username;
          me.username = nextUsername;
          recordUsernameHistory(me, beforeHandle);
        }
        if (nextBirthYear !== null) {
          me.birthYear = nextBirthYear; me.ageVerified = true;
        }
        delete me.birthDate;
        this.syncUserIntoState(me); await this.save(); return send(200, { ok: true, user: pubUser(me, me.id) });
      }
      if (path === '/api/auth/username' && req.method === 'PATCH') {
        if (!me) return send(401, { error: 'Não autenticado.' });
        const u = String(body.username || '').replace(/^@/, '').trim();
        if (!/^[A-Za-z0-9_.-]{3,30}$/.test(u)) return send(400, { error: 'Usuário: 3 a 30 caracteres, só letras, números, ponto, hífen ou underline.' });
        if (u.toLowerCase() !== me.username.toLowerCase() &&
            isReservedUsername(u) &&
            !(u.toLowerCase() === 'italo' && isOwnerItaloAccount(me)))
          return send(409, { error: 'Esse @usuário é reservado.' });
        if (db.accounts.some(a => a.id !== me.id && a.username.toLowerCase() === u.toLowerCase()))
          return send(409, { error: 'Usuário indisponível.' });
        if (u.toLowerCase() !== me.username.toLowerCase()) {
          const beforeHandle = me.username;
          me.username = u;
          recordUsernameHistory(me, beforeHandle);
        }
        this.syncUserIntoState(me); await this.save(); return send(200, { ok: true });
      }
      if (path === '/api/auth/change-password' && req.method === 'POST') {
        if (!me || !(await checkPw(String(body.currentPassword || ''), me))) return send(401, { error: 'Senha atual errada.' });
        if (String(body.newPassword || '').length < 6 || String(body.newPassword).length > 200)
          return send(400, { error: 'A nova senha deve ter pelo menos 6 caracteres.' });
        Object.assign(me, await hashPw(String(body.newPassword))); await this.save({ bump: false }); return send(200, { ok: true });
      }
      /* v63 senha da DM (dono 31/12): criar ao entrar no Bate-papo,
         desbloquear por sessao e redefinir com a senha da conta.
         Guarda SO salt+hash PBKDF2 na conta; texto nunca persiste
         nem sai em state/pubUser (so dmPasswordSet p/ o dono). */
      if (path === '/api/dm/password' && req.method === 'POST') {
        if (!me) return send(401, { error: 'Não autenticado.' });
        if (this.rateLimited('dm-pw:' + me.id, 20, 10 * 60 * 1000))
          return send(429, { error: 'Muitas tentativas. Espere alguns minutos.' });
        const pw = String(body.password || '');
        if (pw.length < 6 || pw.length > 200)
          return send(400, { error: 'A senha da DM deve ter pelo menos 6 caracteres.' });
        if (me.dmPwHash && me.dmPwSalt) {
          const byCurrent = body.currentPassword &&
            timingSafeEqualStr(await pbkdf2Hex(String(body.currentPassword), me.dmPwSalt), me.dmPwHash);
          const byAccount = body.accountPassword &&
            await checkPw(String(body.accountPassword), me);
          if (!byCurrent && !byAccount)
            return send(401, { error: 'Para trocar, informe a senha atual da DM ou a senha da conta.' });
        }
        const h = await hashPw(pw);
        me.dmPwSalt = h.salt; me.dmPwHash = h.hash; me.dmPwAlgo = h.pwAlgo;
        this.syncUserIntoState(me); await this.save({ bump: false });
        return send(200, { ok: true, dmPasswordSet: true, user: pubUser(me, me.id) });
      }
      if (path === '/api/dm/password/verify' && req.method === 'POST') {
        if (!me) return send(401, { error: 'Não autenticado.' });
        if (this.rateLimited('dm-pw-verify:' + me.id, 20, 10 * 60 * 1000))
          return send(429, { error: 'Muitas tentativas. Espere alguns minutos.' });
        if (!me.dmPwHash || !me.dmPwSalt)
          return send(409, { error: 'Você ainda não criou a senha da DM.' });
        const okPw = timingSafeEqualStr(
          await pbkdf2Hex(String(body.password || ''), me.dmPwSalt), me.dmPwHash);
        if (!okPw) return send(401, { error: 'Senha da DM errada.' });
        return send(200, { ok: true, dmPasswordSet: true, user: pubUser(me, me.id) });
      }
      if (path === '/api/me/preferences' &&
          (req.method === 'POST' || req.method === 'PATCH')) {
        // v44: preferencia de receber conteudo de categoria.
        if (!me) return send(401, { error: 'Não autenticado.' });
        if (typeof body.receiveCategoryContent !== 'boolean' &&
            typeof body.bannerDisabled !== 'boolean')
          return send(400, { error: 'Informe receiveCategoryContent (true/false).' });
        if (typeof body.receiveCategoryContent === 'boolean')
          me.receiveCategoryContent = body.receiveCategoryContent;
        if (typeof body.bannerDisabled === 'boolean')
          me.bannerDisabled = body.bannerDisabled;
        this.syncUserIntoState(me); await this.save();
        return send(200, { ok: true,
          receiveCategoryContent: me.receiveCategoryContent !== false,
          bannerDisabled: me.bannerDisabled === true,
          user: pubUser(me, me.id) });
      }
      if (path === '/api/users/directory') {
        /* v35: sugestoes sem conta de prova p/ usuario real. */
        const viewerDisposable = !!me && isDisposableHandle(me.username);
        const myFollowing = (me && db.state.followEdges &&
          db.state.followEdges[me.id]) || [];
        const visible = db.accounts
          .filter(a => viewerDisposable || (me && a.id === me.id) ||
            !isDisposableHandle(a.username) ||
            myFollowing.includes(a.id));
        for (const a of visible) this.syncUserIntoState(a);
        return send(200, { users: visible.map(a => pubUser(a)) });
      }
      const byHandle = /^\/api\/users\/by-handle\/(.+)$/.exec(path);
      if (byHandle) {
        const want = decodeURIComponent(byHandle[1]).replace(/^@/, '').toLowerCase();
        const a = db.accounts.find(x => x.username.toLowerCase() === want) ||
          db.accounts.find(x => handleHistoryOf(x).includes(want));
        if (a) this.syncUserIntoState(a); // contadores frescos
        return a ? send(200, { user: pubUser(a),
          ...(a.username.toLowerCase() !== want
            ? { aliasOf: a.username } : {}) })
          : send(404, { error: 'Não encontrado.' });
      }
      if (path === '/api/state' && req.method === 'GET') {
        const since = url.searchParams.get('since');
        const inm = String(req.headers.get('if-none-match') || '')
          .replace(/^W\//, '').replace(/^"|"$/g, '');
        const stateHeaders = { 'X-State-Updated-At': db.updatedAt,
          'ETag': '"' + db.updatedAt + '"' };
        await this.extractDataMedia();
        if ((since && since === db.updatedAt) || inm === db.updatedAt)
          return send(304, null, stateHeaders);
        for (const a of db.accounts) this.syncUserIntoState(a);
        const sl = url.searchParams.get('shortsLimit');
        return send(200, this.stateFor(me, sl == null ? {} : {
          shortsLimit: Math.max(1, Math.min(500,
            Math.floor(Number(sl)) || 300)),
          shortsOffset: Math.max(0,
            Math.floor(Number(url.searchParams.get('shortsOffset'))) || 0),
          shortsSeed: String(url.searchParams.get('shortsSeed') || '')
            .slice(0, 120) }), stateHeaders);
      }
      if (path === '/api/state' && req.method === 'PUT') {
        if (!me) return send(401, { error: 'Faça login para sincronizar.' });
        this.mergeSync(body, me); await this.extractDataMedia(); await this.save();
        return send(200, { ok: true, state: this.stateFor(me) },
          { 'X-State-Updated-At': db.updatedAt, 'ETag': '"' + db.updatedAt + '"' });
      }
      if (path === '/api/state' && req.method === 'DELETE') {
        // Antes qualquer conta logada apagava o estado de TODO mundo.
        return send(403, { error: 'Apagar o estado compartilhado não é permitido no servidor de teste.' });
      }
      if (path === '/api/sync' && req.method === 'POST') {
        if (!me) return send(401, { error: 'Faça login para sincronizar.' });
        this.mergeSync(body, me); await this.extractDataMedia(); await this.save();
        return send(200, { ok: true, state: this.stateFor(me) },
          { 'X-State-Updated-At': db.updatedAt, 'ETag': '"' + db.updatedAt + '"' });
      }
      if (path === '/api/dm/request-action' && req.method === 'POST') {
        // Aceitar/recusar solicitacao de DM (v32): so quem
        // recebeu decide; grava no servidor p/ sobreviver reload.
        if (!me) return send(401, { error: 'Faça login para responder à solicitação.' });
        const conv = (db.state.conversations || []).find(c =>
          c && c.id === body.conversationId);
        if (!conv || !(conv.participantIds || []).includes(me.id))
          return send(404, { error: 'Conversa não encontrada.' });
        if (conv.requestForUserId && conv.requestForUserId !== me.id)
          return send(403, { error: 'Só quem recebeu a solicitação pode responder.' });
        if (!conv.isRequest && !conv.declinedForUserId)
          return send(200, { ok: true, alreadyAccepted: true });
        if (body.action === 'accept') {
          conv.isRequest = false;
          delete conv.requestForUserId;
          delete conv.declinedForUserId; delete conv.declinedAt;
        } else if (body.action === 'decline') {
          conv.isRequest = true;
          conv.requestForUserId = me.id;
          conv.declinedForUserId = me.id;
          conv.declinedAt = new Date().toISOString();
        } else return send(400, { error: 'Ação inválida.' });
        await this.save();
        return send(200, { ok: true, action: body.action,
          conversationId: conv.id });
      }
      if (path === '/api/dm/conversations' && req.method === 'DELETE') {
        /* v61: excluir conversa inteira p/ si (tres pontinhos da
           DM/lista). So participante; a outra pessoa mantem a
           dela. Grava deletedConversations[conv:user]=agora:
           stateFor esconde ate mensagem nova, que faz voltar so
           com as novas. Idempotente. */
        if (!me) return send(401, { error: 'Faça login para excluir a conversa.' });
        const conversationId = typeof body.conversationId === 'string'
          ? body.conversationId : '';
        if (!conversationId)
          return send(400, { error: 'Informe conversationId.' });
        const conv = (db.state.conversations || []).find(c =>
          c && c.id === conversationId);
        if (!conv || !(conv.participantIds || []).includes(me.id))
          return send(404, { error: 'Conversa não encontrada.' });
        db.state.deletedConversations = {
          ...(db.state.deletedConversations || {}),
          [conversationId + ':' + me.id]: new Date().toISOString() };
        await this.save();
        return send(200, { ok: true, deleted: true, conversationId },
          { 'X-State-Updated-At': db.updatedAt });
      }
      if (path === '/api/dm/messages' && req.method === 'DELETE') {
        /* v41: apagar mensagem de DM p/ os dois. So o remetente
           apaga a propria (403 alheia); conversa inexistente ou
           sem o usuario = 404 (nao vaza). Remove da conversa e
           grava tombstone global + na conversa: stateFor nunca
           devolve e mergeSync ignora cache velho. Idempotente:
           repetir com id ja tombstonado = 200 alreadyDeleted;
           id nunca visto = 404. */
        if (!me) return send(401, { error: 'Faça login para apagar a mensagem.' });
        const conversationId = typeof body.conversationId === 'string'
          ? body.conversationId : '';
        const messageId = typeof body.messageId === 'string'
          ? body.messageId : '';
        if (!conversationId || !messageId)
          return send(400, { error: 'Informe conversationId e messageId.' });
        const conv = (db.state.conversations || []).find(c =>
          c && c.id === conversationId);
        if (!conv || !(conv.participantIds || []).includes(me.id))
          return send(404, { error: 'Conversa não encontrada.' });
        const msg = (conv.messages || []).find(m =>
          m && m.id === messageId);
        if (!msg) {
          if ((db.state.deletedMessageIds || []).includes(messageId) ||
              (conv.deletedMessageIds || []).includes(messageId))
            return send(200, { ok: true, deleted: true,
              alreadyDeleted: true, conversationId, messageId });
          return send(404, { error: 'Mensagem não encontrada.' });
        }
        if ((msg.senderId || msg.authorId) !== me.id)
          return send(403, { error: 'Só quem enviou pode apagar a mensagem.' });
        conv.messages = conv.messages.filter(m => m && m.id !== messageId);
        conv.deletedMessageIds = [...new Set([
          ...(conv.deletedMessageIds || []), messageId])];
        db.state.deletedMessageIds = [...new Set([
          ...(db.state.deletedMessageIds || []), messageId])];
        scrubConvLast(conv, new Set([messageId]));
        await this.save();
        return send(200, { ok: true, deleted: true,
          conversationId, messageId },
          { 'X-State-Updated-At': db.updatedAt });
      }
      if (path === '/api/posts' && req.method === 'POST') {
        if (!me) return send(401, { error: 'Faça login para postar no teste.' });
        this.mergeSync({ posts: Array.isArray(body.posts) ? body.posts : [] }, me); await this.extractDataMedia(); await this.save();
        const sentIds = new Set((Array.isArray(body.posts)
          ? body.posts : []).map(x => x && x.id));
        return send(200, { ok: true, posts: (db.state.posts || [])
          .filter(x => sentIds.has(x.id))
          .map(x => this.postForViewer(x, me.id)) },
          { 'X-State-Updated-At': db.updatedAt });
      }

      if (path === '/api/follow' && req.method === 'POST') {
        if (!me) return send(401, { error: 'Faça login para seguir.' });
        const target = db.accounts.find(a => a.id === body.userId ||
          a.username === body.username) ||
          (db.state.users || []).find(u => u.id === body.userId ||
            u.username === body.username);
        if (!target || target.id === me.id)
          return send(400, { error: 'Perfil inválido.' });
        db.state.followEdges = db.state.followEdges || {};
        const cur = new Set(db.state.followEdges[me.id] || []);
        /* v35 idempotente: {following:true|false} fixa o estado
           (repetir nao desfaz); sem o campo, toggle legado.
           Resposta autoritativa com updatedAt. */
        const desired = typeof body.following === 'boolean'
          ? body.following : !cur.has(target.id);
        const changed = desired !== cur.has(target.id);
        if (desired) cur.add(target.id); else cur.delete(target.id);
        db.state.followEdges[me.id] = [...cur];
        if (changed) {
          db.edgeMeta = db.edgeMeta || {};
          db.edgeMeta['follow:' + me.id + ':' + target.id] =
            { active: desired, at: Date.now() };
          await this.save();
        }
        return send(200, { ok: true, following: cur.has(target.id),
          userId: target.id, updatedAt: db.updatedAt },
          { 'X-State-Updated-At': db.updatedAt });
      }
      /* Anuncios v36: GET publico por placement (auth opcional),
         POST com credito (@italo infinito, outros 1 por anuncio)
         e DELETE do dono/@italo. Nao cria post: nada entra no
         feed/state. placement 'search' = Pesquisa, abaixo da
         barra Explorar/Assuntos e acima dos assuntos. */
      if (path === '/api/ads' && req.method === 'GET') {
        ensureAdsDb(db);
        const placement = String(
          url.searchParams.get('placement') || 'search').trim().toLowerCase();
        if (!AD_PLACEMENTS.includes(placement))
          return send(400, { error: "Posicionamento inválido: por ora só 'search'.",
            ads: [], credit: adCreditFor(db, me), mine: [] });
        const active = activeAds(db, placement);
        return send(200, { ok: true,
          ads: active.length ? active.map(ad => adOut(db, ad))
            : [{ ...HOUSE_AD }],
          credit: adCreditFor(db, me),
          mine: me ? active.filter(ad => ad.authorId === me.id ||
              (!ad.authorId &&
                String(ad.authorUsername || '').toLowerCase() ===
                  String(me.username || '').toLowerCase()))
            .map(ad => adOut(db, ad)) : [] });
      }
      if (path === '/api/ads' && req.method === 'POST') {
        if (!me) return send(401, { error: 'Faça login para anunciar.' });
        ensureAdsDb(db);
        const creditNow = () => adCreditFor(db, me);
        const bad = (error) => send(400, { error, credit: creditNow() });
        const placementRaw = body.placement === undefined ||
          body.placement === null || body.placement === ''
          ? 'search' : body.placement;
        if (typeof placementRaw !== 'string' ||
            !AD_PLACEMENTS.includes(placementRaw.trim().toLowerCase()))
          return bad("Posicionamento inválido: por ora só 'search'.");
        const placement = placementRaw.trim().toLowerCase();
        if (typeof body.title !== 'string' || !body.title.trim())
          return bad('Escreva o título do anúncio.');
        const title = body.title.trim();
        if (title.length > 80)
          return bad('Título do anúncio: no máximo 80 caracteres.');
        if (typeof body.text !== 'string' || !body.text.trim())
          return bad('Escreva o texto do anúncio.');
        const text = body.text.trim();
        if (text.length > 280)
          return bad('Texto do anúncio: no máximo 280 caracteres.');
        let advertiser = '';
        if (body.advertiser !== undefined && body.advertiser !== null &&
            body.advertiser !== '') {
          if (typeof body.advertiser !== 'string')
            return bad('Anunciante inválido.');
          advertiser = body.advertiser.trim();
          if (advertiser.length > 60)
            return bad('Anunciante: no máximo 60 caracteres.');
        }
        if (!advertiser)
          advertiser = String(me.name || me.username || '').trim().slice(0, 60);
        const httpsCheck = (value) => {
          if (typeof value !== 'string') return null;
          const v = value.trim();
          if (!v || v.length > 2000 || /\s/.test(v)) return null;
          try {
            const u = new URL(v);
            return (u.protocol === 'https:' && u.hostname &&
              !u.username && !u.password) ? v : null;
          } catch { return null; }
        };
        const destUrl = httpsCheck(body.url);
        if (!destUrl)
          return bad('Informe o link de destino do anúncio (https).');
        const imageRaw = (typeof body.imageUrl === 'string' &&
            body.imageUrl.trim()) ? body.imageUrl : body.mediaUrl;
        if (typeof imageRaw !== 'string' || !imageRaw.trim())
          return bad('Envie a imagem do anúncio: imageUrl https ou um upload da Scorp (/api/uploads/...).');
        const imageTrimmed = imageRaw.trim();
        if (/^data:/i.test(imageTrimmed))
          return bad('Imagem em data: não é aceita no anúncio (fica gigante no banco). Suba a imagem pela Scorp e envie imageUrl como /api/uploads/... ou um link https.');
        const imageUrl = /^\/api\/uploads\/[A-Za-z0-9_-]{1,128}(\?[^\s]*)?$/
            .test(imageTrimmed) ? imageTrimmed : httpsCheck(imageTrimmed);
        if (!imageUrl)
          return bad('Imagem do anúncio inválida: use um link https ou um upload da Scorp (/api/uploads/...).');
        // Credito depois de validar tudo: anuncio invalido nunca
        // desconta, e sem credito nada e gravado.
        const credit = creditNow();
        if (!credit.canPost)
          return send(402, {
            error: 'Você está sem crédito de anúncio (saldo 0) e não pode publicar anúncio agora.',
            credit });
        if (!credit.infinite) {
          const next = (db.adCredits[me.id] || 0) - 1;
          if (next > 0) db.adCredits[me.id] = next;
          else delete db.adCredits[me.id];
        }
        const ad = { id: 'ad_' + randomHex(10), title, text, advertiser,
          url: destUrl, imageUrl, placement,
          authorId: me.id, authorUsername: me.username,
          createdAt: new Date().toISOString() };
        db.ads = [ad, ...db.ads].slice(0, AD_CAP);
        await this.save();
        return send(201, { ok: true, ad: adOut(db, ad),
          credit: creditNow() });
      }
      const adDelete = /^\/api\/ads\/(.+)$/.exec(path);
      if (adDelete && req.method === 'DELETE') {
        if (!me) return send(401, { error: 'Faça login para apagar o anúncio.' });
        ensureAdsDb(db);
        let adId = adDelete[1];
        try { adId = decodeURIComponent(adId); } catch {}
        if (adId === HOUSE_AD.id)
          return send(400, { error: 'O anúncio da casa não pode ser apagado.',
            credit: adCreditFor(db, me) });
        const idx = db.ads.findIndex(ad => ad.id === adId);
        if (idx < 0)
          return send(404, { error: 'Anúncio não encontrado.',
            credit: adCreditFor(db, me) });
        const ad = db.ads[idx];
        const isOwner = ad.authorId === me.id ||
          (!ad.authorId &&
            String(ad.authorUsername || '').toLowerCase() ===
              String(me.username || '').toLowerCase());
        if (!isOwner && !isAdInfiniteUser(me))
          return send(403, { error: 'Só quem publicou o anúncio pode apagá-lo.',
            credit: adCreditFor(db, me) });
        db.ads.splice(idx, 1);
        await this.save();
        return send(200, { ok: true, id: adId,
          credit: adCreditFor(db, me) });
      }
      /* v35: like/dislike/repost/bookmark idempotente e
         autoritativo. {kind, active:boolean} fixa a propria
         entrada; repetir a mesma chamada nao desfaz (toggle
         cego + retry era caminho p/ o coracao oscilar). */
      if (path === '/api/posts/page' && req.method === 'GET') {
        const kind = url.searchParams.get('kind') === 'feed'
          ? 'feed' : 'shorts';
        return send(200, { ok: true, kind, ...this.postsPage(me, {
          kind,
          offset: Math.max(0, Math.floor(Number(
            url.searchParams.get('offset'))) || 0),
          limit: Math.max(1, Math.min(500, Math.floor(Number(
            url.searchParams.get('limit'))) || 100)),
          seed: String(url.searchParams.get('seed') || '').slice(0, 120),
        }) });
      }
      const interact = /^\/api\/posts\/(.+)\/interact$/.exec(path);
      if (interact && req.method === 'POST') {
        if (!me) return send(401, { error: 'Faça login para interagir.' });
        const KINDS = { like: ['likedByUserIds', 'likesCount'],
          dislike: ['dislikedByUserIds', 'dislikesCount'],
          repost: ['repostedByUserIds', 'repostsCount'],
          bookmark: ['bookmarkedByUserIds', 'bookmarksCount'] };
        const spec = KINDS[String(body.kind || '')];
        if (!spec || typeof body.active !== 'boolean')
          return send(400, { error: 'Informe kind (like/dislike/repost/bookmark) e active (true/false).' });
        const post = this.findPost(decodeURIComponent(interact[1]), true);
        if (!post || !this.canSeePost(post, me.id))
          return send(404, { error: 'Post não encontrado.' });
        const [field, count] = spec;
        const set = new Set(Array.isArray(post[field]) ? post[field] : []);
        const changed = body.active !== set.has(me.id);
        if (body.active) set.add(me.id); else set.delete(me.id);
        post[field] = [...set];
        post[count] = post[field].length;
        if (changed) {
          db.edgeMeta = db.edgeMeta || {};
          db.edgeMeta[body.kind + ':' + post.id + ':' + me.id] =
            { active: body.active, at: Date.now() };
          await this.save();
        }
        return send(200, { ok: true, postId: post.id, kind: body.kind,
          active: set.has(me.id), count: post[count],
          updatedAt: db.updatedAt },
          { 'X-State-Updated-At': db.updatedAt });
      }
      const postId = /^\/api\/posts\/(.+)$/.exec(path);
      if (postId && req.method === 'GET') {
        const p = this.findPost(decodeURIComponent(postId[1]));
        return (p && this.canSeePost(p, me ? me.id : ''))
          ? send(200, { post: this.postForViewer(p, me ? me.id : '') })
          : send(404, { error: 'Post não encontrado.' });
      }
      if (path === '/api/close-friends') {
        if (!me) return send(401, { error: 'Não autenticado.' });
        const mineLists = this.userListsOf(me.id);
        if (req.method === 'PUT') {
          const ids = Array.isArray(body.friendIds) ? body.friendIds : [];
          mineLists.closeFriendIds = [...new Set(ids.filter(id =>
            id !== me.id && db.accounts.some(a => a.id === id)))]
            .slice(0, 500);
          await this.save();
        }
        return send(200, { friendIds: mineLists.closeFriendIds });
      }
      if (path === '/api/notifications/read-all' &&
          req.method === 'POST') {
        if (!me) return send(401, { error: 'Não autenticado.' });
        const only = Array.isArray(body.ids) && body.ids.length
          ? new Set(body.ids) : null;
        let marked = 0;
        for (const n of db.state.notifications || [])
          if (n && n.recipientId === me.id && !n.read &&
              (!only || only.has(n.id))) { n.read = true; marked++; }
        if (marked) await this.save();
        return send(200, { ok: true, marked });
      }
      if (path === '/api/tips' && req.method === 'POST') {
        // S9 — gorjeta para criador (ambiente de teste, sem dinheiro real).
        if (!me) return send(401, { error: 'Faça login para enviar gorjeta.' });
        const creator = db.accounts.find(a => a.id === body.creatorId);
        if (!creator) return send(404, { error: 'Criador não encontrado.' });
        if (creator.id === me.id) return send(400, { error: 'Você não pode enviar gorjeta para si mesmo.' });
        const amount = Math.round(Number(body.amountBrl) * 100) / 100;
        if (!Number.isFinite(amount) || amount < 1 || amount > 5000)
          return send(400, { error: 'Informe um valor entre R$ 1,00 e R$ 5.000,00.' });
        const tip = {
          id: 'tip_' + randomHex(8),
          creatorId: creator.id, senderId: me.id, amountBrl: amount,
          note: String(body.note || '').trim().slice(0, 140) || undefined,
          receiptCode: 'S9-' + Date.now().toString(36).toUpperCase().slice(-4) +
            randomHex(2).toUpperCase(),
          status: 'recorded', createdAt: new Date().toISOString(),
        };
        db.state.creatorTips = [tip, ...(db.state.creatorTips || [])];
        await this.save();
        return send(200, { ok: true, tip });
      }
      if (path === '/api/tips' && req.method === 'GET') {
        if (!me) return send(401, { error: 'Não autenticado.' });
        const tips = (db.state.creatorTips || [])
          .filter(t => t.creatorId === me.id || t.senderId === me.id);
        const sum = arr => arr.reduce((a, t) => a + Number(t.amountBrl || 0), 0);
        return send(200, { tips,
          receivedBrl: sum(tips.filter(t => t.creatorId === me.id)),
          sentBrl: sum(tips.filter(t => t.senderId === me.id)) });
      }
      if (path === '/api/profile/ring' && req.method === 'POST') {
        if (!me) return send(401, { error: 'Não autenticado.' });
        const RINGS = ['none','blue','red','purple','orange','green','gold','gradient'];
        const ring = String(body.ring || '');
        if (!RINGS.includes(ring))
          return send(400, { error: 'Arco inválido.' });
        const prem = me.premiumTier === 'premium' && me.premiumExpiresAt &&
          Date.parse(me.premiumExpiresAt) > Date.now();
        if (!prem)
          return send(403, { error: 'O arco do perfil é só para Premium.' });
        me.profileRing = ring === 'none' ? null : ring;
        this.syncUserIntoState(me); await this.save();
        return send(200, { ok: true, profileRing: me.profileRing });
      }
      if (path === '/api/me/name-sticker' &&
          (req.method === 'PATCH' || req.method === 'DELETE')) {
        // v16: figurinha ao lado do nome, so Premium (igual ao arco).
        // PATCH {url, source} salva; DELETE ou {url:null} remove.
        if (!me) return send(401, { error: 'Não autenticado.' });
        if (req.method === 'DELETE' || body.url === null || body.url === '') {
          me.nameSticker = null;
          this.syncUserIntoState(me); await this.save();
          return send(200, { ok: true, nameSticker: null });
        }
        const st = stickerCheck(body.url, body.source);
        if (!st.ok) return send(400, { error: st.error });
        if (!isPremiumActive(me))
          return send(403, { error: 'A figurinha ao lado do nome é só para Premium.' });
        me.nameSticker = st.value;
        this.syncUserIntoState(me); await this.save();
        return send(200, { ok: true, nameSticker: nameStickerOut(me) });
      }
      if (path === '/api/profile/fan-team' &&
          (req.method === 'POST' || req.method === 'DELETE')) {
        // v21: torcedor/time no perfil (texto do usuario, sem logo
        // oficial). So aparece no perfil, nao nas publicacoes.
        if (!me) return send(401, { error: 'Não autenticado.' });
        if (req.method === 'DELETE' || !String(body.name || '').trim()) {
          me.fanTeam = null;
          this.syncUserIntoState(me); await this.save();
          return send(200, { ok: true, fanTeam: null });
        }
        const name = String(body.name).trim().replace(/\s+/g, ' ');
        if (name.length < 2 || name.length > 40 || /[<>]/.test(name))
          return send(400, { error: 'Time: de 2 a 40 caracteres, sem símbolos.' });
        const COLORS = ['blue','red','green','purple','orange','gold','pink','teal'];
        const color = COLORS.includes(String(body.color || '')) ? String(body.color) : 'blue';
        me.fanTeam = { name, color };
        this.syncUserIntoState(me); await this.save();
        return send(200, { ok: true, fanTeam: me.fanTeam });
      }
      if (path === '/api/profile/sticker' &&
          (req.method === 'POST' || req.method === 'DELETE')) {
        if (!me) return send(401, { error: 'Não autenticado.' });
        if (req.method === 'DELETE' || !body.type) {
          me.profileSticker = null;
          this.syncUserIntoState(me); await this.save();
          return send(200, { ok: true, profileSticker: null });
        }
        const type = String(body.type);
        if (!['logo', 'star', 'affiliate'].includes(type))
          return send(400, { error: 'Figurinha inválida.' });
        if (type === 'affiliate') {
          const h = String(body.handle || '').replace(/^@/, '')
            .trim().toLowerCase();
          if (!/^[a-z0-9_.]{1,30}$/.test(h))
            return send(400, { error: 'Informe o @ do perfil afiliado.' });
          if (h === String(me.username || '').toLowerCase())
            return send(400, { error: 'A filiação é a outro perfil.' });
          const target = db.accounts.find(a =>
            a.username.toLowerCase() === h);
          if (!target)
            return send(404, { error: 'Esse perfil não existe.' });
          /* Consentimento (v34): filiação só aparece se o perfil
             aprovou, se é oficial dourado (@s/oficiais/@oscix) ou se
             seguem um ao outro. Sem isso fica pendente e fora
             do perfil publico ate aprovarem. */
          const fe = db.state.followEdges || {};
          const mutual = (fe[me.id] || []).includes(target.id) &&
            (fe[target.id] || []).includes(me.id);
          const approved = ((db.affiliateApprovals || {})[target.id]
            || []).includes(me.id);
          const official = target.officialScorp === true ||
            ['s', 'oscix'].includes(h);
          me.profileSticker = { type, handle: h,
            ...((mutual || approved || official)
              ? {} : { pending: true }) };
        } else me.profileSticker = { type };
        this.syncUserIntoState(me); await this.save();
        return send(200, { ok: true,
          profileSticker: profileStickerOut(me),
          pending: !!(me.profileSticker &&
            me.profileSticker.pending) });
      }
      if (path === '/api/profile/affiliate-approve' &&
          req.method === 'POST') {
        // Quem foi citado aprova (ou revoga) a filiacao alheia.
        if (!me) return send(401, { error: 'Não autenticado.' });
        const other = db.accounts.find(a => a.id === body.userId ||
          a.username.toLowerCase() ===
            String(body.username || '').replace(/^@/, '')
              .toLowerCase());
        if (!other || other.id === me.id)
          return send(400, { error: 'Perfil inválido.' });
        db.affiliateApprovals = db.affiliateApprovals || {};
        const cur = new Set(db.affiliateApprovals[me.id] || []);
        if (body.approve === false) cur.delete(other.id);
        else cur.add(other.id);
        db.affiliateApprovals[me.id] = [...cur];
        const st = other.profileSticker;
        if (st && st.type === 'affiliate' &&
            String(st.handle || '').toLowerCase() ===
              me.username.toLowerCase()) {
          if (body.approve === false) st.pending = true;
          else delete st.pending;
          this.syncUserIntoState(other);
        }
        await this.save();
        return send(200, { ok: true,
          approved: body.approve !== false });
      }
      if (path === '/api/premium/invite' && req.method === 'GET') {
        if (!me) return send(401, { error: 'Faça login para convidar.' });
        if (ensureInviteCodes(db)) await this.save({ bump: false });
        return send(200, { ok: true, ...this.inviteOut(me),
          benefits: PREMIUM_BENEFITS, rewardDays: INVITE_REWARD_DAYS,
          user: pubUser(me, me.id) });
      }
      if (path === '/api/premium/invite/activate' && req.method === 'POST') {
        if (!me) return send(401, { error: 'Faça login para ativar um convite.' });
        const code = String(body.code || '').replace(/\D/g, '');
        if (!/^\d{6}$/.test(code))
          return send(400, { error: 'Digite o código de 6 dígitos da outra pessoa.' });
        const acctKey = 'invite:acct:' + me.id;
        const ipKey = 'invite:ip:' + clientIp(req);
        if (this.rateCheck(acctKey, 10, 10 * 60 * 1000) ||
            this.rateCheck(ipKey, 30, 10 * 60 * 1000))
          return send(429, { error: 'Muitas tentativas. Espere alguns minutos.' });
        ensureInviteCodes(db);
        const other = db.accounts.find(a => isInviteEligible(a) &&
          a.inviteCode === code);
        if (!other) {
          this.rateRecord(acctKey, 10 * 60 * 1000);
          this.rateRecord(ipKey, 10 * 60 * 1000);
          return send(404, { error: 'Código não encontrado. Confira os 6 dígitos.' });
        }
        if (other.id === me.id)
          return send(400, { error: 'Esse é o seu código. Ative o código de outra pessoa — e ela ativa o seu.' });
        const pairKey = [me.id, other.id].sort().join(':');
        db.invitePairs = db.invitePairs || {};
        const pair = db.invitePairs[pairKey] || (db.invitePairs[pairKey] = {
          aId: [me.id, other.id].sort()[0],
          bId: [me.id, other.id].sort()[1], activations: {} });
        pair.activations = pair.activations || {};
        if (pair.completedAt) {
          await this.save({ bump: false });
          return send(200, { ok: true, status: 'already_completed',
            message: 'Vocês já ganharam Premium com esse convite.',
            profile: pubUser(other), ...this.inviteOut(me),
            user: pubUser(me, me.id) });
        }
        const already = !!pair.activations[me.id];
        if (!already) pair.activations[me.id] = new Date().toISOString();
        const mutual = !!pair.activations[other.id];
        if (mutual) {
          pair.completedAt = new Date().toISOString();
          pair.rewardDays = INVITE_REWARD_DAYS;
          grantPremiumDays(me, INVITE_REWARD_DAYS);
          grantPremiumDays(other, INVITE_REWARD_DAYS);
          this.syncUserIntoState(me); this.syncUserIntoState(other);
          // Notificacao pros dois (shape do state: recipientId).
          db.state.notifications = db.state.notifications || [];
          for (const [to, from] of [[me, other], [other, me]])
            db.state.notifications.push({ id: 'n_inv_' + randomHex(6),
              recipientId: to.id, userId: from.id, actorId: from.id,
              type: 'premium_invite', read: false,
              text: 'Vocês ganharam ' + INVITE_REWARD_DAYS +
                ' dias de Premium pelo convite mútuo.',
              createdAt: pair.completedAt });
        }
        await this.save();
        return send(200, { ok: true,
          status: mutual ? 'completed' : already ? 'already_pending' : 'pending',
          message: mutual
            ? 'Vocês ganharam ' + INVITE_REWARD_DAYS + ' dias de Premium!'
            : 'Código ativado. Falta @' + other.username +
              ' ativar o seu código para os dois ganharem Premium.',
          profile: pubUser(other), rewardDays: INVITE_REWARD_DAYS,
          ...this.inviteOut(me), user: pubUser(me, me.id) });
      }
      if (path === '/api/premium/waitlist') return send(200, { position: body.join ? 1 : null });
      if (path === '/api/premium/redeem' && req.method === 'POST') {
        if (!me) return send(401, { error: 'Faça login para resgatar o código.', codeStatus: 'invalid' });
        const code = String(body.code || '').trim().toUpperCase().replace(/\s+/g, '');
        if (!code) return send(400, { error: 'Informe o código.', codeStatus: 'invalid' });
        const acctKey = 'premium:acct:' + me.id;
        const ipKey = 'premium:ip:' + clientIp(req);
        if (this.rateCheck(acctKey, 5, 10 * 60 * 1000) ||
            this.rateCheck(ipKey, 20, 10 * 60 * 1000))
          return send(429, { error: 'Muitas tentativas de código. Espere alguns minutos.' });
        const fail = (status, obj) => {
          this.rateRecord(acctKey, 10 * 60 * 1000);
          this.rateRecord(ipKey, 10 * 60 * 1000);
          return send(status, obj);
        };
        /* Todos os codigos validados por hash no servidor; nenhum
           codigo em texto puro no repo/cliente. Distribuidos seguem
           valendo. */
        const CODE_HASHES = ['e38fa35bcb4c7895dc232976ba2f3b9ddf1b144f53ac2b8533a3f63e701ff7f0', '2f5186e6288dc201c1364a776d13e1e3145ccb0e1694ebcf12c9d6d42ae59ec5', '91d36affd2d4f0a5f37bae1960511027279a7c576308e4c521706aa68a708397', 'aed11cd169ec06e3fa67cb60927c813519508c348cd5140b87b673bd8b7c3be4', 'c9f46fef4c546f4b1107843c4cc46aea05931aff11d1681fcf001a76b73c7606', 'aef3286449fec31fdbe55eac2e25b4feedfbd11a77604f037f979a8fc251733c', '92295e1fdf78675fc72a792f926fbb7703b7fd6e920aa212a1be87dc88dbbceb', '78b46c73ffd76143b90044e285b6e4d7ba3d6a40178823b7368c31b15172ed19', '0ef07b8589a2353b84d493129368a10ccb99ad1ee37ef48bcd538e6cabb040dd', '83ee812f363a2da5be75cbf7e49bdc5395b1e6bee8f751f9a8670af317578cd8', 'd4717d6867bf4054d82eee1295b1e303b8ffc9333548efa025d30d8c3e651959', 'ca1d71c8a9f1b2f37ceb9c6a9351956209ada04a168c7c00bca80c3fe9c910a5', '69f2e13aceb7d4234f91161e8a46c5d08b669acbb4aed86e34a599369bfdac3e', '85aea397cd4181e522f08933728ce3ffdac7dbec1f55b3302a377e9ae4c97fd0', '8f1e06172dc4f871a583ee4ba8b465e7fad5f3244038f9bbcdea0b26aa442633', '92c95e2c52bc4b56b6f1ca5736539edf3f942f17137ad2f9d9161e82ca1b6c8f', 'bf77e1a72d3ac016c42271c94165cce8289e44ea5b59be829f80e25c6ea55334', '7167ef55befc4e287f1f1914ec6d08aebefd5421cc0cc64d2cbffbcdf7bd09ca'];
        const h = await sha256Hex(code);
        if (!CODE_HASHES.includes(h))
          return fail(400, { error: 'Código inválido. Verifique e tente novamente.', codeStatus: 'invalid' });
        db.premiumUsedCodes = db.premiumUsedCodes || {};
        /* Migra chaves legadas em claro para hash: */
        for (const k of Object.keys(db.premiumUsedCodes)) {
          if (k.startsWith('hash:')) continue;
          const legacy = 'hash:' + await sha256Hex(
            k.trim().toUpperCase().replace(/\s+/g, ''));
          if (!db.premiumUsedCodes[legacy])
            db.premiumUsedCodes[legacy] = db.premiumUsedCodes[k];
          delete db.premiumUsedCodes[k];
        }
        const codeKey = 'hash:' + h;
        const usedBy = db.premiumUsedCodes[codeKey];
        if (usedBy && usedBy !== me.id)
          return fail(409, { error: 'Este código já foi utilizado e não está mais disponível.', codeStatus: 'already_used' });
        if (!usedBy) {
          const now = Date.now();
          const current = Date.parse(me.premiumExpiresAt || '') || 0;
          const base = Math.max(now, current);
          me.premiumTier = 'premium';
          me.premiumActivatedAt = new Date(now).toISOString();
          me.premiumExpiresAt = new Date(base + 30 * 24 * 60 * 60 * 1000).toISOString();
          me.premiumDurationDays = 30;
          db.premiumUsedCodes[codeKey] = me.id;
        }
        this.syncUserIntoState(me); await this.save();
        return send(200, { ok: true, codeStatus: usedBy ? 'already_redeemed' : 'redeemed', durationDays: 30, expiresAt: me.premiumExpiresAt, user: pubUser(me, me.id) });
      }
      if (path === '/api/upload' && req.method === 'POST') {
        if (!me) return send(401, { error: 'Não autenticado.' });
        if (this.rateLimited('upload:' + me.id, 60, 60 * 60 * 1000))
          return send(429, { error: 'Muitos uploads seguidos. Espere um pouco.' });
        if (raw.length > 25_000_000) return send(413, { error: 'Arquivo maior que 25 MB (limite do servidor de teste).' });
        const id = randomHex(10);
        await this.storeUpload(id, req.headers.get('content-type') || 'application/octet-stream', raw);
        await this.save({ bump: false }); return send(200, { url: `/api/uploads/${id}` });
      }
      if (path === '/api/upload/chunk/init' && req.method === 'POST') {
        if (!me) return send(401, { error: 'Não autenticado.' });
        if (Number(body.totalSize || 0) > 25_000_000) return send(413, { error: 'Arquivo maior que 25 MB (limite do servidor de teste).' });
        const cid = randomHex(10);
        this.chunks[cid] = { parts: [], bytes: 0, ownerId: me.id, createdAt: Date.now(), mime: String(body.mimeType || ''), name: String(body.filename || '') };
        return send(200, { uploadId: cid, chunkSize: 2 * 1024 * 1024 });
      }
      const chM = /^\/api\/upload\/chunk\/([^/]+)\/(\d+)$/.exec(path);
      if (chM && req.method === 'POST' && this.chunks[chM[1]]) {
        const up = this.chunks[chM[1]];
        if (!me || up.ownerId !== me.id) return send(401, { error: 'Não autenticado.' });
        if (Date.now() - up.createdAt > 30 * 60 * 1000) { delete this.chunks[chM[1]]; return send(410, { error: 'Upload expirado. Tente de novo.' }); }
        const idx = Number(chM[2]);
        if (idx > 100) return send(400, { error: 'Parte de upload inválida.' });
        up.bytes += raw.length - (up.parts[idx]?.length || 0);
        if (up.bytes > 25_000_000) { delete this.chunks[chM[1]]; return send(413, { error: 'Arquivo maior que 25 MB (limite do servidor de teste).' }); }
        up.parts[idx] = raw;
        return send(200, { ok: true });
      }
      const ccM = /^\/api\/upload\/chunk\/([^/]+)\/complete$/.exec(path);
      if (ccM && req.method === 'POST' && this.chunks[ccM[1]]) {
        if (!me || this.chunks[ccM[1]].ownerId !== me.id) return send(401, { error: 'Não autenticado.' });
        const upc = this.chunks[ccM[1]]; delete this.chunks[ccM[1]];
        const present = upc.parts.filter(Boolean);
        const buf = new Uint8Array(present.reduce((n, p) => n + p.length, 0));
        let offset = 0;
        for (const p of present) { buf.set(p, offset); offset += p.length; }
        if (buf.length > 25_000_000) return send(413, { error: 'Arquivo maior que 25 MB (limite do servidor de teste).' });
        const id = randomHex(10);
        await this.storeUpload(id, upc.mime || 'application/octet-stream', buf);
        await this.save({ bump: false });
        const kind = upc.mime.startsWith('video/') ? 'video' : upc.mime.startsWith('image/') ? 'image' : 'file';
        return send(200, { url: `/api/uploads/${id}`, kind, mimeType: upc.mime, size: buf.length });
      }
      const up = /^\/api\/uploads\/(.+)$/.exec(path);
      if (up && db.uploads[up[1]] && db.uploads[up[1]].roomId) {
        // Imagem de grupo/canal (v15): membro le; previa de sala
        // publica (logado) le; privada so com ?invite=CODIGO valido
        // ou sendo membro. Sem acesso: 404 (nem confirma que existe).
        await this.ensureRooms();
        const room = this.findRoom(db.uploads[up[1]].roomId);
        const inviteOk = room &&
          this.roomInviteValid(room, url.searchParams.get('invite') || '');
        if (!me || !room || !(this.roomRole(room, me.id) ||
            room.visibility === 'public' || inviteOk))
          return send(404, { error: 'Arquivo não encontrado.' },
            { 'Cache-Control': 'private, no-store' });
      }
      if (up && db.uploads[up[1]]) {
        // Range de verdade: player do app pede pedaços do vídeo; sem 206
        // ele baixa o arquivo inteiro antes de tocar.
        // Cache: upload publico tem id aleatorio e conteudo imutavel
        // -> immutable + ETag (304 no If-None-Match). Upload de sala
        // (roomId) continua private/no-store, sem ETag publico.
        const f = db.uploads[up[1]];
        const isRoomUpload = !!f.roomId;
        const etag = '"' + up[1] + '-' + (f.size || 0) + '"';
        const base = { 'Content-Type': f.type, 'Accept-Ranges': 'bytes',
          'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': 'sandbox',
          'Access-Control-Allow-Origin': corsOrigin(req),
          'Cache-Control': isRoomUpload
            ? 'private, no-store'
            : 'public, max-age=31536000, immutable',
          ...(isRoomUpload ? {} : { 'ETag': etag }),
          'Access-Control-Expose-Headers': 'Content-Range,Accept-Ranges,Content-Length,ETag,Cache-Control' };
        if (!isRoomUpload && (req.method === 'GET' || req.method === 'HEAD')) {
          const inm = String(req.headers.get('if-none-match') || '')
            .split(',').map(s => s.trim().replace(/^W\//, ''));
          if (inm.includes(etag) || inm.includes('*'))
            return new Response(null, { status: 304, headers: base });
        }
        const buf = await this.loadUploadBytes(up[1]);
        const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('range') || '');
        if (m) {
          const start = m[1] === '' ? Math.max(0, buf.length - Number(m[2] || 0)) : Number(m[1]);
          const end = m[1] === '' || m[2] === '' ? buf.length - 1 : Math.min(Number(m[2]), buf.length - 1);
          if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= buf.length)
            return new Response(null, { status: 416, headers: { ...base, 'Content-Range': `bytes */${buf.length}` } });
          return new Response(req.method === 'HEAD' ? null : buf.subarray(start, end + 1),
            { status: 206, headers: { ...base, 'Content-Range': `bytes ${start}-${end}/${buf.length}`,
              'Content-Length': String(end - start + 1) } });
        }
        return new Response(req.method === 'HEAD' ? null : buf,
          { status: 200, headers: { ...base, 'Content-Length': String(buf.length) } });
      }
      if (path === '/api/events') { // SSE: so timestamp de estado
        if (this.sseWriters.size >= 200)
          return send(503, { error: 'Muitas conexões ao vivo agora.' });
        const { readable, writable } = new TransformStream();
        const writer = writable.getWriter();
        this.sseWriters.add(writer);
        const write = (s) => writer.write(textEncoder.encode(s)).catch(() => {
          this.sseWriters.delete(writer);
        });
        write(`data: ${JSON.stringify({ type: 'hello', test: true })}\n\n`);
        const t = setInterval(() => write(': ping\n\n'), 25000);
        req.signal.addEventListener('abort', () => {
          clearInterval(t);
          this.sseWriters.delete(writer);
          writer.close().catch(() => {});
        }, { once: true });
        return new Response(readable, { status: 200, headers: {
          'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*' } });
      }
      // ---- Frente 1: endpoints internos que o bundle original chama.
      db.reports = db.reports || []; db.appeals = db.appeals || [];
      db.tickets = db.tickets || []; db.lgpdRequests = db.lgpdRequests || [];
      db.apiKeys = db.apiKeys || []; db.userMeta = db.userMeta || {};
      const proto = (p) => p + '-' + Date.now().toString(36).toUpperCase() + '-' +
        randomHex(2).toUpperCase();
      const meta = () => (db.userMeta[me.id] = db.userMeta[me.id] || {});
      if (path === '/api/auth/switch-session' && req.method === 'POST') {
        const tok = String(body.sessionToken || '');
        const uid = await this.sessionUserId(tok);
        const a = db.accounts.find(x => x.id === uid);
        return a ? send(200, { ok: true, authenticated: true, user: pubUser(a) })
                 : send(401, { error: 'Sessão expirada.' });
      }
      if (path === '/api/trust/status')
        return send(200, { ok: true, test: true, operational: true,
          reports: db.reports.length, tickets: db.tickets.length });
      if (path === '/api/trust/transparency') {
        const by = (arr, st) => arr.filter(x => x.status === st).length;
        return send(200, { periodLabel: 'Ambiente de teste — números reais deste servidor',
          reports: { total: db.reports.length, resolved: by(db.reports, 'resolved'),
            dismissed: by(db.reports, 'dismissed'), coordinatedAlertsProtected: 0 },
          strikes: { total: 0 },
          appeals: { total: db.appeals.length, granted: by(db.appeals, 'granted'),
            independentReviews: db.appeals.length },
          lgpd: { total: db.lgpdRequests.length, completed: by(db.lgpdRequests, 'completed') },
          incidents: { anpdReported: 0 } });
      }
      if (path === '/api/trust/me') {
        if (!me) return send(200, { ok: true, standing: null, staff: null,
          myTickets: [], myReports: [], myAppeals: [], safetyControls: null, supportTier: null });
        return send(200, { ok: true,
          standing: { accountStatus: 'good', reason: '', justification: '',
            expiresAt: null, featureLocks: {}, strikes: [] },
          staff: null, supportTier: { id: 'test', label: 'Teste', estimatedResponse: 'Até 72h úteis' },
          myTickets: db.tickets.filter(t => t.userId === me.id),
          myReports: db.reports.filter(r => r.reporterId === me.id),
          myAppeals: db.appeals.filter(a => a.userId === me.id),
          safetyControls: meta().safetyControls || null });
      }
      if (path === '/api/trust/reports' && req.method === 'POST') {
        if (!me) return send(401, { error: 'Entre na sua conta para denunciar.' });
        if (!String(body.targetLabel || body.targetId || '').trim())
          return send(400, { error: 'Informe o @, link ou identificador do conteúdo denunciado.' });
        const report = { id: 'rep_' + randomHex(8),
          protocol: proto('TS'), reporterId: me.id,
          targetType: String(body.targetType || 'post'), targetId: String(body.targetId || ''),
          targetLabel: String(body.targetLabel || ''), reportedUserId: body.reportedUserId || '',
          reportedHandle: body.reportedHandle || '', reason: String(body.reason || ''),
          details: String(body.details || '').slice(0, 2000),
          evidence: String(body.evidence || '').slice(0, 500),
          status: 'open', createdAt: new Date().toISOString(),
          autoTriageNotes: ['Triagem anti-abuso registrada no ambiente de teste.',
            'Revisão contextual pendente — nenhuma conta é derrubada automaticamente.'] };
        db.reports.unshift(report); await this.save({ bump: false });
        return send(200, { ok: true, report });
      }
      if (path === '/api/trust/appeals' && req.method === 'POST') {
        if (!me) return send(401, { error: 'Entre na sua conta para enviar um recurso.' });
        if (String(body.justification || '').trim().length < 15)
          return send(400, { error: 'Explique sua contestação com pelo menos 15 caracteres.' });
        const appeal = { id: 'apl_' + randomHex(8),
          protocol: proto('RC'), userId: me.id,
          contestType: String(body.contestType || 'strike'),
          targetRecordId: String(body.targetRecordId || ''),
          justification: String(body.justification).slice(0, 2000),
          independentReview: true, status: 'open', createdAt: new Date().toISOString() };
        db.appeals.unshift(appeal); await this.save({ bump: false });
        return send(200, { ok: true, appeal });
      }
      if (path === '/api/trust/safety-controls' && req.method === 'PUT') {
        if (!me) return send(401, { error: 'Não autenticado.' });
        meta().safetyControls = { ...(meta().safetyControls || {}), ...body };
        await this.save({ bump: false }); return send(200, { ok: true, safetyControls: meta().safetyControls });
      }
      if (path === '/api/support/tickets' && req.method === 'POST') {
        if (!me) return send(401, { error: 'Entre na sua conta para abrir um chamado.' });
        if (!String(body.subject || '').trim() || !String(body.message || '').trim())
          return send(400, { error: 'Preencha assunto e descrição detalhada.' });
        const now = new Date().toISOString();
        const ticket = { id: 'tkt_' + randomHex(8),
          protocol: proto('SUP'), userId: me.id,
          channel: String(body.channel || 'help'), category: String(body.category || ''),
          subject: String(body.subject).slice(0, 160), status: 'open',
          tier: { estimatedResponse: 'Até 72h úteis' },
          messages: [{ id: 'msg_' + randomHex(6),
            senderName: me.name, isOfficialStaff: false,
            text: String(body.message).slice(0, 4000), createdAt: now }],
          createdAt: now, updatedAt: now };
        db.tickets.unshift(ticket); await this.save({ bump: false });
        return send(200, { ok: true, ticket });
      }
      const tktMsg = /^\/api\/support\/tickets\/([^/]+)\/messages$/.exec(path);
      if (tktMsg && req.method === 'POST') {
        if (!me) return send(401, { error: 'Não autenticado.' });
        const t = db.tickets.find(x => x.id === decodeURIComponent(tktMsg[1]) && x.userId === me.id);
        if (!t) return send(404, { error: 'Chamado não encontrado.' });
        if (!String(body.text || '').trim()) return send(400, { error: 'Escreva uma mensagem.' });
        t.messages.push({ id: 'msg_' + randomHex(6),
          senderName: me.name, isOfficialStaff: false,
          text: String(body.text).slice(0, 4000), createdAt: new Date().toISOString() });
        t.updatedAt = new Date().toISOString(); await this.save({ bump: false });
        return send(200, { ok: true, ticket: t });
      }
      if (path === '/api/lgpd/summary') {
        if (!me) return send(401, { error: 'Não autenticado.' });
        return send(200, { ok: true,
          consents: { analyticsCookies: false, personalizedRecommendations: true,
            regionalLocationFeed: false, ...(meta().consents || {}) },
          requests: db.lgpdRequests.filter(r => r.userId === me.id) });
      }
      if (path === '/api/lgpd/consents' && req.method === 'PUT') {
        if (!me) return send(401, { error: 'Não autenticado.' });
        meta().consents = { ...(meta().consents || {}), ...body }; await this.save({ bump: false });
        return send(200, { ok: true, consents: meta().consents });
      }
      if (path === '/api/lgpd/requests' && req.method === 'POST') {
        if (!me) return send(401, { error: 'Não autenticado.' });
        if (!body.identityConfirmed)
          return send(400, { error: 'Marque a confirmação de titularidade da conta.' });
        const now = Date.now();
        const request = { id: 'lgpd_' + randomHex(8),
          protocol: proto('LGPD'), userId: me.id,
          rightType: String(body.rightType || 'access'),
          details: String(body.details || '').slice(0, 2000), status: 'open',
          responseNote: '', createdAt: new Date(now).toISOString(),
          legalDeadlineAt: new Date(now + 15 * 24 * 60 * 60 * 1000).toISOString() };
        db.lgpdRequests.unshift(request); await this.save({ bump: false });
        return send(200, { ok: true, request });
      }
      if (path === '/api/lgpd/export' && req.method === 'GET') {
        if (!me) return send(401, { error: 'Não autenticado.' });
        const data = { exportedAt: new Date().toISOString(), test: true,
          account: pubUser(me, me.id),
          posts: db.state.posts.filter(p => p.authorId === me.id || p.userId === me.id),
          reports: db.reports.filter(r => r.reporterId === me.id),
          tickets: db.tickets.filter(t => t.userId === me.id),
          lgpdRequests: db.lgpdRequests.filter(r => r.userId === me.id),
          consents: meta().consents || {} };
        return new Response(JSON.stringify(data, null, 2), { status: 200, headers: {
          'Content-Type': 'application/json',
          'Content-Disposition': 'attachment; filename="scorp-dados.json"',
          'Access-Control-Allow-Origin': req.headers.get('origin') || '*',
          'Access-Control-Allow-Credentials': 'true' } });
      }
      if (path === '/api/v1/keys' && req.method === 'GET') {
        if (!me) return send(401, { error: 'Não autenticado.' });
        return send(200, { keys: db.apiKeys.filter(k => k.userId === me.id)
          .map(({ hash, ...k }) => k) });
      }
      if (path === '/api/v1/keys' && req.method === 'POST') {
        if (!me) return send(401, { error: 'Não autenticado.' });
        const token = 'scorp_' + randomHex(24);
        const key = { id: 'key_' + randomHex(8), userId: me.id,
          name: String(body.name || 'Cliente Terceiro SCORP').slice(0, 80),
          scopes: Array.isArray(body.scopes) ? body.scopes : ['read'],
          prefix: token.slice(0, 12), createdAt: new Date().toISOString(),
          hash: await sha256Hex(token) };
        db.apiKeys.push(key); await this.save({ bump: false });
        const { hash, ...pub } = key;
        return send(200, { ok: true, token, key: pub });
      }
      const keyDel = /^\/api\/v1\/keys\/([^/]+)$/.exec(path);
      if (keyDel && req.method === 'DELETE') {
        if (!me) return send(401, { error: 'Não autenticado.' });
        db.apiKeys = db.apiKeys.filter(k => !(k.id === decodeURIComponent(keyDel[1]) && k.userId === me.id));
        await this.save({ bump: false }); return send(200, { ok: true });
      }
      if (path === '/api/v1/timeline' && req.method === 'GET') {
        const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.get('authorization') || '');
        const bearerHash = bearer ? await sha256Hex(bearer[1].trim()) : null;
        const keyOk = bearerHash && db.apiKeys.some(k => k.hash === bearerHash);
        if (!me && !keyOk) return send(401, { error: 'Chave de API inválida ou ausente.' });
        const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit') || 5)));
        return send(200, { ok: true, mode: url.searchParams.get('mode') || 'chronological',
          // v44: sai pelo postForViewer (categoria normalizada).
          posts: this.postsPage(me, { kind: 'feed', limit }).posts });
      }
      if (path === '/api/call/signal') {
        // Reuniao = videochamada dentro da conversa (WebRTC).
        // Sinalizacao efemera em memoria: presenca/oferta/resposta/ICE.
        // Acesso: room:<id> so membro da sala; dm:<id> so participante
        // da conversa. Tipos na whitelist do cliente atual e
        // rate-limit simples por usuario (POST 120/min p/ rajada de
        // ICE; GET 180/min, poll do cliente e ~50/min).
        if (!me) return send(401, { error: 'Não autenticado.' });
        if (req.method !== 'POST' && req.method !== 'GET')
          return send(405, { error: 'Método não suportado.' });
        const CALL_TYPES = ['join', 'leave', 'offer', 'answer', 'ice', 'share-post'];
        const callRoomId = String(req.method === 'POST'
          ? (body.room || '') : (url.searchParams.get('room') || '')).slice(0, 160);
        const callMatch = /^(room|dm):(.+)$/.exec(callRoomId);
        if (!callMatch)
          return send(400, { error: 'Sala da chamada inválida.' });
        let allowedIds = null;
        if (callMatch[1] === 'room') {
          await this.ensureRooms();
          const room = this.findRoom(callMatch[2]);
          if (!room || (room.visibility === 'private' &&
              !this.roomRole(room, me.id)))
            return send(404, { error: 'Grupo ou canal não encontrado.' });
          if (!this.roomRole(room, me.id))
            return send(403, { error: 'Só membros da sala entram na reunião.' });
          allowedIds = new Set((room.members || []).map(m => m.id));
        } else {
          const conv = (db.state.conversations || [])
            .find(c => c && c.id === callMatch[2]);
          if (!conv || !Array.isArray(conv.participantIds) ||
              !conv.participantIds.includes(me.id))
            return send(403, { error: 'Só participantes da conversa entram na reunião.' });
          allowedIds = new Set(conv.participantIds);
        }
        if (req.method === 'POST') {
          if (this.rateLimited('call-signal-post:' + me.id, 120, 60 * 1000))
            return send(429, { error: 'Muitos sinais de chamada seguidos. Espere um pouco.' });
          const type = String(body.type || '');
          if (!CALL_TYPES.includes(type))
            return send(400, { error: 'Tipo de sinal inválido.' });
          const to = String(body.to || '');
          if (to && !allowedIds.has(to))
            return send(403, { error: 'Destinatário fora da conversa.' });
          if (JSON.stringify(body.payload || {}).length > 60000)
            return send(413, { error: 'Sinal grande demais.' });
          const room = this.callSignals[callRoomId] =
            this.callSignals[callRoomId] || { seq: 0, items: [] };
          const item = { seq: ++room.seq, from: me.id,
            fromName: me.name || me.username || '',
            to, type, payload: body.payload || {}, at: Date.now() };
          room.items.push(item);
          room.items = room.items.filter(x => Date.now() - x.at < 120000).slice(-200);
          return send(200, { ok: true, seq: item.seq, me: me.id });
        }
        if (this.rateLimited('call-signal-get:' + me.id, 180, 60 * 1000))
          return send(429, { error: 'Muitas consultas de chamada seguidas. Espere um pouco.' });
        const after = Number(url.searchParams.get('after') || 0);
        const room = this.callSignals[callRoomId] || { seq: 0, items: [] };
        return send(200, { ok: true, me: me.id, latestSeq: room.seq,
          items: room.items.filter(x => x.seq > after && x.from !== me.id &&
            (!x.to || x.to === me.id)) });
      }
      const spChat = /^\/api\/spaces\/([^/]+)\/chat$/.exec(path);
      if (spChat && req.method === 'POST') {
        // So host/cohost/speaker de Space existente e ao vivo;
        // autor forcado = usuario logado (body nao escolhe autor).
        if (!me) return send(401, { error: 'Não autenticado.' });
        const sp = db.state.spaces.find(x => x.id === decodeURIComponent(spChat[1]));
        if (!sp || (db.state.deletedSpaceIds || []).includes(sp.id))
          return send(404, { error: 'Space não encontrado.' });
        if (!spaceIsLive(sp))
          return send(409, { error: 'Space não está ao vivo.' });
        if (!spaceCanSpeak(sp, me.id))
          return send(403, { error: 'Só o anfitrião e quem está falando postam no chat do Space.' });
        // Mesmo teto da mensagem de sala (2000): chat do Space nao
        // vira deposito de texto gigante via POST.
        if (String(body.text || '').length > 2000 ||
            String(body.content || '').length > 2000)
          return send(400, { error: 'Mensagem: até 2000 caracteres.' });
        sp.chatMessages = sp.chatMessages || [];
        const msgId = typeof body.id === 'string' && body.id
          ? body.id.slice(0, 120) : 'sc_' + randomHex(8);
        const existing = sp.chatMessages.find(m => m && m.id === msgId);
        if (existing) {
          if ((existing.userId || existing.authorId) !== me.id)
            return send(409, { error: 'Mensagem já existe com outro autor.' });
          return send(200, { ok: true });
        }
        sp.chatMessages.push({ ...body, id: msgId, userId: me.id,
          authorId: me.id, speakerId: me.id,
          authorName: me.name, authorHandle: me.username,
          createdAt: typeof body.createdAt === 'string' && body.createdAt
            ? body.createdAt : new Date().toISOString() });
        await this.save(); return send(200, { ok: true });
      }
      const spLive = /^\/api\/spaces\/([^/]+)\/live$/.exec(path);
      if (spLive && req.method === 'GET') {
        // Cliente atual chama sem Authorization: Space PUBLICO ao
        // vivo le sem login (participantes/chat publico). Privado
        // exige login + participante; publico fora do ao vivo
        // continua exigindo login (gravacao tem rota propria).
        const sp = db.state.spaces.find(x => x.id === decodeURIComponent(spLive[1]));
        if (!sp || (db.state.deletedSpaceIds || []).includes(sp.id))
          return send(404, { error: 'Space não encontrado.' });
        if (spaceIsPrivate(sp)) {
          if (!me) return send(401, { error: 'Não autenticado.' });
          if (!spaceRoleOf(sp, me.id))
            return send(403, { error: 'Space privado: só participantes.' });
        } else if (!me && !spaceIsLive(sp)) {
          return send(401, { error: 'Não autenticado.' });
        }
        const since = url.searchParams.get('since');
        const inm = String(req.headers.get('if-none-match') || '')
          .replace(/^W\//, '').replace(/^"|"$/g, '');
        const liveHeaders = { 'X-State-Updated-At': db.updatedAt,
          'ETag': '"' + db.updatedAt + '"' };
        await this.extractDataMedia();
        if ((since && since === db.updatedAt) || inm === db.updatedAt)
          return send(304, null, liveHeaders);
        const ids = new Set([sp.hostId, ...(sp.speakerIds || []),
          ...(sp.cohostIds || []), ...(sp.listenerIds || []),
          ...(sp.participants || []).map(p => p && (p.userId || p.id))]);
        // Quem nao participa (incl. anonimo no publico ao vivo) so
        // recebe o Space publico: sem campo de convite/segredo que
        // o host tenha sincronizado junto. participantUsers sem
        // email/aniversario de terceiro (igual ao stateFor).
        let spaceOut = sp;
        if (!me || !spaceRoleOf(sp, me.id)) {
          spaceOut = { ...sp };
          for (const k of Object.keys(spaceOut))
            if (/invite|password|token|secret/i.test(k)) delete spaceOut[k];
          if (Array.isArray(spaceOut.participants))
            spaceOut.participants = spaceOut.participants.map(p => {
              if (!p || typeof p !== 'object') return p;
              const copy = { ...p }; delete copy.email; delete copy.birthDate;
              return copy;
            });
        }
        const myId = me ? me.id : '';
        return send(200, { space: spaceOut, updatedAt: db.updatedAt,
          referencedPosts: [],
          participantUsers: db.state.users.filter(u => ids.has(u.id))
            .map(u => {
              if (!u || u.id === myId) return u;
              const copy = { ...u, email: '', birthDate: '' };
              delete copy.premiumRedeemedToken;
              return copy;
            }) },
          liveHeaders);
      }
      const spAudio = /^\/api\/spaces\/([^/]+)\/audio$/.exec(path);
      if (spAudio) {
        // Áudio do Space: chunks efêmeros em memória (não persistem no banco).
        // POST so host/cohost/speaker de Space existente e ao vivo,
        // autor forcado = logado. GET exige login e Space existente
        // (privado: so participante); o proprio audio nao volta.
        if (!me) return send(401, { error: 'Não autenticado.' });
        if (req.method !== 'POST' && req.method !== 'GET')
          return send(405, { error: 'Método não suportado.' });
        const spaceId = decodeURIComponent(spAudio[1]);
        const sp = db.state.spaces.find(x => x.id === spaceId);
        if (!sp || (db.state.deletedSpaceIds || []).includes(sp.id))
          return send(404, { error: 'Space não encontrado.' });
        const room = this.spaceAudio[spaceId] =
          this.spaceAudio[spaceId] || { seq: 0, chunks: [] };
        if (req.method === 'POST') {
          if (!spaceIsLive(sp))
            return send(409, { error: 'Space não está ao vivo.' });
          if (!spaceCanSpeak(sp, me.id))
            return send(403, { error: 'Só o anfitrião e quem está falando enviam áudio no Space.' });
          if (String(body.data || '').length > 400000)
            return send(413, { error: 'Chunk de áudio grande demais.' });
          const chunk = { seq: ++room.seq, userId: me.id,
            mimeType: String(body.mimeType || 'audio/webm'), data: String(body.data || ''),
            durationMs: Number(body.durationMs || 0), createdMs: Date.now() };
          room.chunks.push(chunk);
          room.chunks = room.chunks.filter(c => Date.now() - c.createdMs < 30000).slice(-60);
          // Gravação de verdade: Space gravado (isRecorded !== false,
          // mesmo padrão do bundle) persiste o chunk.
          let recording = { stored: false, truncated: false };
          if (sp.isRecorded !== false && chunk.data) {
            try { recording = await this.storeRecChunk(sp.id, chunk); }
            catch (e) { console.error('gravação falhou:', e?.message || e); }
          }
          return send(200, { ok: true, seq: room.seq, recording });
        }
        if (spaceIsPrivate(sp) && !spaceRoleOf(sp, me.id))
          return send(403, { error: 'Space privado: só participantes.' });
        const after = Number(url.searchParams.get('after') || 0);
        return send(200, { latestSeq: room.seq,
          chunks: room.chunks.filter(c => c.seq > after && c.userId !== me.id) });
      }

      const spRec = /^\/api\/spaces\/([^/]+)\/recording$/.exec(path);
      if (spRec) {
        if (!me) return send(401, { error: 'Não autenticado.' });
        const spaceId = decodeURIComponent(spRec[1]);
        const sp = db.state.spaces.find(x => x.id === spaceId);
        if ((db.state.deletedSpaceIds || []).includes(spaceId)) {
          await this.deleteRecording(spaceId);
          return send(404, { error: 'Space não encontrado.' });
        }
        if (req.method === 'DELETE') {
          if (!sp || sp.hostId !== me.id)
            return send(403, { error: 'Só o anfitrião apaga a gravação.' });
          await this.deleteRecording(spaceId);
          return send(200, { ok: true });
        }
        if (req.method !== 'GET') return send(405, { error: 'Método não suportado.' });
        // Gravacao (escolha restritiva sem quebrar o player atual,
        // que ja manda login e toca Space encerrado): host/
        // participante ouve sempre; qualquer logado ouve so Space
        // publico ja encerrado. Ao vivo ou privado: so participante.
        // Space sumido do estado: 404 (sem provar que era publico
        // encerrado, a gravacao orfa fica inacessivel ate o TTL).
        if (!sp) return send(404, { error: 'Space não encontrado.' });
        if (!spaceRoleOf(sp, me.id) &&
            !(spaceIsEnded(sp) && !spaceIsPrivate(sp)))
          return send(403, { error: 'Gravação disponível só para participantes ou após o Space público encerrar.' });
        let meta = await this.loadRecMeta(spaceId);
        if (meta && Date.now() - (meta.updatedMs || 0) > REC_TTL_MS) {
          await this.deleteRecording(spaceId); meta = null;
        }
        if (!meta || !meta.chunks.length)
          return send(200, { ok: true, spaceId, chunks: [], totalDurationMs: 0,
            truncated: false, limits: { maxChars: REC_MAX_CHARS, retentionDays: 30 } });
        const after = Number(url.searchParams.get('after') || 0);
        const wanted = meta.chunks.filter(c => c.seq > after);
        const keys = [];
        for (const c of wanted)
          for (let i = 0; i < (c.parts || 1); i++) keys.push(`rec:${spaceId}:${c.seq}:${i}`);
        const found = new Map();
        for (let i = 0; i < keys.length; i += 128) {
          const part = await this.ctx.storage.get(keys.slice(i, i + 128));
          for (const [k, v] of part) found.set(k, v);
        }
        const chunks = wanted.map(c => {
          let data = '';
          for (let i = 0; i < (c.parts || 1); i++) data += found.get(`rec:${spaceId}:${c.seq}:${i}`) || '';
          return { seq: c.seq, userId: c.userId, mimeType: c.mimeType,
            durationMs: c.durationMs, createdMs: c.createdMs, data };
        }).filter(c => c.data);
        return send(200, { ok: true, spaceId, chunks,
          totalDurationMs: meta.chunks.reduce((a, c) => a + (c.durationMs || 0), 0),
          truncated: !!meta.truncated,
          limits: { maxChars: REC_MAX_CHARS, retentionDays: 30 } });
      }
      /* ---- Digitando (v42, efemero na instancia) ---- */
      if (path === '/api/typing') {
        if (!me) return send(401, { error: 'Faça login.' });
        await this.ensureRooms();
        const canTypeIn = (id) => {
          if (typeof id !== 'string' || !id || id.length > 200) return false;
          const conv = (db.state.conversations || []).find(c =>
            c && c.id === id);
          if (conv) return (conv.participantIds || []).includes(me.id);
          const room = this.roomsData.rooms.find(r => r.id === id);
          return !!room && !!this.roomRole(room, me.id);
        };
        const nowMs = Date.now();
        for (const [k, v] of this.typing)
          if (nowMs - v.at > 6000) this.typing.delete(k);
        if (req.method === 'POST') {
          const id = String(body.id || '');
          if (!canTypeIn(id))
            return send(403, { error: 'Conversa não encontrada.' });
          if (body.typing === false) this.typing.delete(id + ':' + me.id);
          else this.typing.set(id + ':' + me.id,
            { id, userId: me.id, name: me.name, at: nowMs });
          return send(200, { ok: true });
        }
        if (req.method === 'GET') {
          const ids = String(url.searchParams.get('ids') || '')
            .split(',').filter(Boolean).slice(0, 100);
          const out = {};
          for (const id of ids) {
            if (!canTypeIn(id)) continue;
            const who = [...this.typing.values()]
              .filter(v => v.id === id && v.userId !== me.id)
              .map(v => ({ userId: v.userId, name: v.name }));
            if (who.length) out[id] = who;
          }
          return send(200, { typing: out });
        }
      }
      /* ---- Grupos e canais na DM (v11) ----
         v15: privado sem convite = 404 puro p/ nao-membro; com convite
         valido = previa (chat + Entrar). Publico nao-membro = previa.
         Postar/reagir/ler paginado exige entrar (canal: dono/admin
         publicam, moderador so modera). Dono nao sai: apaga. */
      if (path === '/api/rooms' || path.startsWith('/api/rooms/')) {
        if (!me) return send(401, { error: 'Faça login para usar grupos e canais.' });
        await this.ensureRooms();
        const rooms = this.roomsData.rooms;
        const notFound = () => send(404, { error: 'Grupo ou canal não encontrado.' });
        if (path === '/api/rooms' && req.method === 'POST') {
          if (this.rateLimited('room-create:' + me.id, 20, 60 * 60 * 1000))
            return send(429, { error: 'Muitos grupos/canais criados seguidos. Espere um pouco.' });
          const kind = String(body.kind || '');
          if (kind !== 'group' && kind !== 'channel')
            return send(400, { error: 'Tipo inválido: use group ou channel.' });
          const name = String(body.name || '').trim();
          if (!name || name.length > 80)
            return send(400, { error: 'Nome: de 1 a 80 caracteres.' });
          const description = String(body.description || '').trim();
          if (description.length > 280)
            return send(400, { error: 'Descrição: até 280 caracteres.' });
          const visibility = body.visibility === undefined ? 'public' : String(body.visibility);
          if (visibility !== 'public' && visibility !== 'private')
            return send(400, { error: 'Visibilidade inválida: use public ou private.' });
          let handle = null;
          if (body.handle !== undefined && body.handle !== null && String(body.handle).trim() !== '') {
            handle = String(body.handle).trim().replace(/^@/, '').toLowerCase();
            if (!/^[a-z0-9_]{3,32}$/.test(handle))
              return send(400, { error: 'Handle: 3 a 32 caracteres, só letras minúsculas, números ou underline.' });
            if (rooms.some(r => r.handle === handle))
              return send(409, { error: 'Esse handle já está em uso por outro grupo ou canal.' });
          }
          if (this.roomReserved(name, handle) && !this.roomOfficial(me))
            return send(403, { error: 'Nome reservado: Scorp é o canal oficial e só as contas oficiais podem usar esse nome.' });
          const photo = this.roomPhotoCheck(body.photoUrl);
          if (!photo.ok)
            return send(400, { error: 'Foto inválida: envie uma imagem de até 300 KB pelo upload.' });
          const now = new Date().toISOString();
          const room = { id: 'room_' + randomHex(8), kind, name, description,
            visibility, handle, ownerId: me.id, photoUrl: photo.value,
            members: [{ id: me.id, role: 'owner', joinedAt: now }],
            pinnedMessage: null, inviteCode: null,
            lastMessage: null, nextSeq: 1, lastAtMs: 0,
            createdAt: now, updatedAt: now };
          rooms.push(room);
          await this.saveRooms();
          this.emitRooms('created', room.id);
          return send(201, { room: this.roomSummary(room, me) });
        }
        if (path === '/api/rooms' && req.method === 'GET') {
          const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
          const kind = String(url.searchParams.get('kind') || '');
          if (kind && kind !== 'group' && kind !== 'channel')
            return send(400, { error: 'Tipo inválido: use group ou channel.' });
          const visible = rooms.filter(r =>
            ((q && r.visibility === 'public') || this.roomRole(r, me.id)) &&
            (!kind || r.kind === kind) &&
            (!q || r.name.toLowerCase().includes(q) ||
              (r.handle || '').includes(q.replace(/^@/, '')) ||
              (r.description || '').toLowerCase().includes(q)));
          visible.sort((a, b) => {
            const ma = this.roomRole(a, me.id) ? 0 : 1;
            const mb = this.roomRole(b, me.id) ? 0 : 1;
            if (ma !== mb) return ma - mb;
            return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
          });
          return send(200, { rooms: visible.slice(0, 200).map(r => this.roomSummary(r, me)) });
        }
        // v16: + members/:id/nickname e messages/:id/(vote|options|check)
        const roomM = /^\/api\/rooms\/([^/]+)(?:\/(join|leave|messages|pin|invite|members|settings)(?:\/([^/]+)(?:\/(react|role|nickname|vote|options|check))?)?)?$/.exec(path);
        if (!roomM) return notFound();
        const room = this.findRoom(decodeURIComponent(roomM[1]));
        if (!room) return notFound();
        const role = this.roomRole(room, me.id);
        const isMember = !!role;
        const sub = roomM[2], mid = roomM[3] ? decodeURIComponent(roomM[3]) : null;
        // Convite v15: ?invite= na previa, {invite} no join.
        const suppliedInvite = url.searchParams.get('invite') ||
          (typeof body.invite === 'string' ? body.invite : '');
        const inviteValid = this.roomInviteValid(room, suppliedInvite);
        // Privado de terceiro nao existe para quem pede (404 puro),
        // exceto previa com convite valido e join: sem codigo 404,
        // codigo errado/revogado 403, valido entra.
        if (room.visibility === 'private' && !isMember) {
          const isPreviewGet = !sub && req.method === 'GET' && inviteValid;
          const isJoin = sub === 'join' && req.method === 'POST';
          if (!isPreviewGet && !isJoin) return notFound();
          if (isJoin && !suppliedInvite) return notFound();
          if (isJoin && !inviteValid)
            return send(403, { error: 'Convite inválido ou revogado.' });
        }
        if (!sub && req.method === 'GET') {
          if (!isMember) {
            // Previa (publico ou privado com convite): chat visivel,
            // botao Entrar no cliente (preview/canJoin), sem virar
            // membro e sem lista de membros.
            const msgs = await this.loadRoomMsgs(room.id);
            return send(200, { room: this.roomSummary(room, me, { inviteValid }),
              members: [], membersOffset: 0, hasMoreMembers: false,
              messages: msgs.slice(-50).map(m => this.roomMessageOut(m, me, room)) });
          }
          const mLimit = Math.min(50, Math.max(1,
            Number(url.searchParams.get('membersLimit')) || 50));
          const mOffset = Math.max(0, Number(url.searchParams.get('membersOffset')) || 0);
          const rank = { owner: 0, admin: 1, moderator: 2, member: 3 };
          const byId = new Map(db.accounts.map(a => [a.id, a]));
          const mq = String(url.searchParams.get('membersQ') || '').trim().toLowerCase();
          const pool = mq ? room.members.filter(m => {
            const a = byId.get(m.id);
            return (a && (a.name.toLowerCase().includes(mq) ||
              a.username.toLowerCase().includes(mq.replace(/^@/, '')))) ||
              String(m.nickname || '').toLowerCase().includes(mq);
          }) : room.members;
          const sorted = [...pool].sort((a, b) =>
            ((rank[a.role] ?? 3) - (rank[b.role] ?? 3)) ||
            String(a.joinedAt).localeCompare(String(b.joinedAt)));
          const members = sorted.slice(mOffset, mOffset + mLimit).map(m => {
            const a = byId.get(m.id);
            return { id: m.id, name: a ? a.name : 'Conta removida',
              handle: a ? a.username : '',
              nickname: m.nickname || null,
              nameSticker: nameStickerOut(a),
              profileSticker: profileStickerOut(a),
              fanTeam: a && a.fanTeam && a.fanTeam.name ? { name: a.fanTeam.name, color: a.fanTeam.color || 'blue' } : null,
              avatarUrl: a ? (a.avatar || './assets/default_avatar.svg') : './assets/default_avatar.svg',
              role: m.role };
          });
          const msgs = await this.loadRoomMsgs(room.id);
          return send(200, { room: this.roomSummary(room, me), members,
            membersOffset: mOffset, hasMoreMembers: mOffset + mLimit < sorted.length,
            messages: msgs.slice(-50).map(m => this.roomMessageOut(m, me, room)) });
        }
        if (!sub && req.method === 'PATCH') {
          // v16: moderador edita nome/descricao/foto; visibilidade e
          // handle seguem so dono/admin (checagem antes de mutar,
          // p/ nao aplicar metade da edicao).
          if (!['owner', 'admin', 'moderator'].includes(role))
            return send(403, { error: 'Só o dono, admins e moderadores editam o grupo ou canal.' });
          if (role === 'moderator' &&
              (body.visibility !== undefined || body.handle !== undefined))
            return send(403, { error: 'Moderador não muda a visibilidade nem o @handle: só o dono e admins.' });
          // Valida TUDO antes de mutar: erro em qualquer campo nao
          // pode deixar nome/descricao/etc. ja mudados na sala.
          const next = { name: room.name, description: room.description,
            visibility: room.visibility, handle: room.handle,
            photoUrl: room.photoUrl || null };
          if (body.name !== undefined) {
            next.name = String(body.name || '').trim();
            if (!next.name || next.name.length > 80)
              return send(400, { error: 'Nome: de 1 a 80 caracteres.' });
          }
          if (body.description !== undefined) {
            next.description = String(body.description || '').trim();
            if (next.description.length > 280)
              return send(400, { error: 'Descrição: até 280 caracteres.' });
          }
          if (body.visibility !== undefined) {
            if (body.visibility !== 'public' && body.visibility !== 'private')
              return send(400, { error: 'Visibilidade inválida: use public ou private.' });
            next.visibility = body.visibility;
          }
          if (body.handle !== undefined) {
            if (body.handle === null || String(body.handle).trim() === '')
              next.handle = null;
            else {
              next.handle = String(body.handle).trim().replace(/^@/, '').toLowerCase();
              if (!/^[a-z0-9_]{3,32}$/.test(next.handle))
                return send(400, { error: 'Handle: 3 a 32 caracteres, só letras minúsculas, números ou underline.' });
              if (rooms.some(r => r.id !== room.id && r.handle === next.handle))
                return send(409, { error: 'Esse handle já está em uso por outro grupo ou canal.' });
            }
          }
          if (body.photoUrl !== undefined) {
            const photo = this.roomPhotoCheck(body.photoUrl);
            if (!photo.ok)
              return send(400, { error: 'Foto inválida: envie uma imagem de até 300 KB pelo upload.' });
            next.photoUrl = photo.value;
          }
          if (this.roomReserved(next.name, next.handle) && !this.roomOfficial(me) &&
              !this.roomReserved(room.name, room.handle))
            return send(403, { error: 'Nome reservado: Scorp é o canal oficial e só as contas oficiais podem usar esse nome.' });
          Object.assign(room, next);
          room.updatedAt = new Date().toISOString();
          await this.saveRooms();
          this.emitRooms('updated', room.id);
          return send(200, { room: this.roomSummary(room, me) });
        }
        if (!sub && req.method === 'DELETE') {
          if (room.ownerId !== me.id)
            return send(403, { error: 'Só o dono apaga o grupo ou canal.' });
          this.roomsData.rooms = rooms.filter(r => r.id !== room.id);
          this.roomMsgs.delete(room.id);
          await this.ctx.storage.delete('roommsgs:' + room.id);
          await this.saveRooms();
          this.emitRooms('deleted', room.id);
          return send(200, { ok: true });
        }
        if (sub === 'join' && req.method === 'POST') {
          if (!isMember) {
            if (this.rateLimited('room-join:' + me.id, 60, 60 * 60 * 1000))
              return send(429, { error: 'Muitas entradas seguidas. Espere um pouco.' });
            room.members.push({ id: me.id, role: 'member', joinedAt: new Date().toISOString() });
            room.updatedAt = new Date().toISOString();
            await this.saveRooms();
            this.emitRooms('joined', room.id);
          }
          return send(200, { room: this.roomSummary(room, me) });
        }
        if (sub === 'leave' && req.method === 'POST') {
          if (room.ownerId === me.id)
            return send(400, { error: 'O dono não sai do grupo ou canal: apague para encerrar.' });
          if (isMember) {
            room.members = room.members.filter(m => m.id !== me.id);
            room.updatedAt = new Date().toISOString();
            await this.saveRooms();
            this.emitRooms('left', room.id);
          }
          return send(200, { room: this.roomSummary(room, me, { inviteValid }) });
        }
        if (sub === 'settings' && !mid && req.method === 'PATCH') {
          if (!isMember)
            return send(403, { error: 'Entre no grupo ou canal.' });
          if (body.muted !== undefined) {
            const mine = room.members.find(m => m.id === me.id);
            if (mine) mine.muted = body.muted === true;
          }
          const adminFields = ['disappearingSec', 'theme']
            .some(k => body[k] !== undefined);
          if (adminFields) {
            if (!['owner', 'admin'].includes(role))
              return send(403, { error: 'Só o dono e admins mudam tema e mensagens que desaparecem.' });
            if (body.disappearingSec !== undefined) {
              if (![0, 3600, 86400, 604800].includes(Number(body.disappearingSec)))
                return send(400, { error: 'Prazo inválido: 0, 1 hora, 1 dia ou 7 dias.' });
              room.disappearingSec = Number(body.disappearingSec);
            }
            if (body.theme !== undefined) {
              const t = body.theme === null ? null : String(body.theme);
              if (t !== null && !/^[a-z0-9-]{1,40}$/.test(t))
                return send(400, { error: 'Tema inválido.' });
              room.theme = t;
            }
          }
          room.updatedAt = new Date().toISOString();
          await this.saveRooms();
          this.emitRooms('settings', room.id);
          return send(200, { room: this.roomSummary(room, me) });
        }
        if (sub === 'members' && !mid && req.method === 'POST') {
          const canAdd = room.kind === 'group' ? isMember
            : ['owner', 'admin'].includes(role);
          if (!canAdd)
            return send(403, { error: 'Você não pode adicionar membros aqui.' });
          const target = db.accounts.find(a => a.id === String(body.userId || ''));
          if (!target) return send(404, { error: 'Pessoa não encontrada.' });
          if ((room.members || []).some(m => m.id === target.id))
            return send(409, { error: 'Essa pessoa já é membro.' });
          if ((room.members || []).length >= 1024)
            return send(409, { error: 'Grupo cheio (1024 membros).' });
          room.members.push({ id: target.id, role: 'member',
            joinedAt: new Date().toISOString() });
          room.updatedAt = new Date().toISOString();
          await this.saveRooms();
          this.emitRooms('member-added', room.id);
          return send(201, { room: this.roomSummary(room, me) });
        }
        if (sub === 'pin' && !mid && req.method === 'POST') {
          if (!['owner', 'admin', 'moderator'].includes(role))
            return send(403, { error: 'Só o dono, admins e moderadores fixam mensagens.' });
          const messageId = String(body.messageId || '');
          if (!messageId)
            return send(400, { error: 'Informe messageId para fixar.' });
          const msgs = await this.loadRoomMsgs(room.id);
          const msg = msgs.find(m => m.id === messageId);
          if (!msg) return send(404, { error: 'Mensagem não encontrada nesta sala.' });
          const snap = this.roomPinnedSnapshot(msg);
          room.pinnedMessages = [...(room.pinnedMessages ||
            (room.pinnedMessage ? [room.pinnedMessage] : []))
            .filter(x => x.id !== snap.id), snap].slice(-20);
          room.pinnedMessage = snap;
          room.updatedAt = new Date().toISOString();
          await this.saveRooms();
          this.emitRooms('pinned', room.id);
          return send(200, { room: this.roomSummary(room, me),
            pinnedMessage: room.pinnedMessage });
        }
        if (sub === 'pin' && !mid && req.method === 'DELETE') {
          if (!['owner', 'admin', 'moderator'].includes(role))
            return send(403, { error: 'Só o dono, admins e moderadores desafixam mensagens.' });
          const unpinId = String(body.messageId || '');
          room.pinnedMessages = unpinId
            ? (room.pinnedMessages || []).filter(x => x.id !== unpinId)
            : [];
          room.pinnedMessage =
            room.pinnedMessages[room.pinnedMessages.length - 1] || null;
          room.updatedAt = new Date().toISOString();
          await this.saveRooms();
          this.emitRooms('unpinned', room.id);
          return send(200, { ok: true, room: this.roomSummary(room, me),
            pinnedMessage: room.pinnedMessage });
        }
        if (sub === 'invite' && !mid && req.method === 'POST') {
          if (room.ownerId !== me.id)
            return send(403, { error: 'Só o dono gera o link de convite.' });
          room.inviteCode = randomHex(16);
          room.updatedAt = new Date().toISOString();
          await this.saveRooms();
          this.emitRooms('invite', room.id);
          return send(200, { room: this.roomSummary(room, me),
            inviteCode: room.inviteCode });
        }
        if (sub === 'invite' && !mid && req.method === 'DELETE') {
          if (room.ownerId !== me.id)
            return send(403, { error: 'Só o dono revoga o link de convite.' });
          room.inviteCode = null;
          room.updatedAt = new Date().toISOString();
          await this.saveRooms();
          this.emitRooms('invite-revoked', room.id);
          return send(200, { ok: true, room: this.roomSummary(room, me),
            inviteCode: null });
        }
        if (sub === 'members' && mid && roomM[4] === 'role' && req.method === 'PATCH') {
          if (role !== 'owner' && role !== 'admin')
            return send(403, { error: 'Só o dono e admins mudam cargos.' });
          const newRole = String(body.role || '');
          if (!['admin', 'moderator', 'member'].includes(newRole))
            return send(400, { error: 'Cargo inválido: use admin, moderator ou member.' });
          const target = (room.members || []).find(m => m.id === mid);
          if (!target) return send(404, { error: 'Membro não encontrado nesta sala.' });
          if (target.id === room.ownerId || target.role === 'owner')
            return send(403, { error: 'O cargo do dono não muda.' });
          if (role === 'admin' && target.role === 'admin')
            return send(403, { error: 'Admin não mexe no cargo de outro admin.' });
          target.role = newRole;
          room.updatedAt = new Date().toISOString();
          await this.saveRooms();
          this.emitRooms('role', room.id);
          return send(200, { room: this.roomSummary(room, me),
            member: { id: target.id, role: target.role,
              nickname: target.nickname || null } });
        }
        if (sub === 'members' && mid && roomM[4] === 'nickname' &&
            req.method === 'PATCH') {
          // v16: apelido de membro. Dono/admin/moderador poe ou tira;
          // o dono nao recebe apelido; vazio/null remove.
          if (!['owner', 'admin', 'moderator'].includes(role))
            return send(403, { error: 'Só o dono, admins e moderadores mudam apelidos.' });
          const target = (room.members || []).find(m => m.id === mid);
          if (!target) return send(404, { error: 'Membro não encontrado nesta sala.' });
          if (target.id === room.ownerId || target.role === 'owner')
            return send(403, { error: 'O dono não recebe apelido.' });
          if (!('nickname' in body))
            return send(400, { error: 'Informe nickname (vazio ou null para remover).' });
          if (body.nickname === null ||
              (typeof body.nickname === 'string' && !body.nickname.trim())) {
            delete target.nickname;
          } else {
            if (typeof body.nickname !== 'string')
              return send(400, { error: 'Apelido: de 1 a 32 caracteres.' });
            const nick = body.nickname.trim();
            if (!nick || nick.length > 32 || /[\u0000-\u001f\u007f]/.test(nick))
              return send(400, { error: 'Apelido: de 1 a 32 caracteres, sem quebra de linha.' });
            target.nickname = nick;
          }
          room.updatedAt = new Date().toISOString();
          await this.saveRooms();
          this.emitRooms('nickname', room.id);
          const ta = db.accounts.find(x => x.id === target.id);
          return send(200, { ok: true, member: { id: target.id,
            name: ta ? ta.name : 'Conta removida',
            handle: ta ? ta.username : '',
            nickname: target.nickname || null,
            avatarUrl: ta ? (ta.avatar || './assets/default_avatar.svg')
              : './assets/default_avatar.svg',
            role: target.role } });
        }
        if (sub === 'messages' && !mid && req.method === 'POST') {
          if (!isMember)
            return send(403, { error: 'Entre no grupo ou canal para participar.' });
          if (room.kind === 'channel' && role !== 'owner' && role !== 'admin')
            return send(403, { error: 'Num canal, só o dono e admins publicam.' });
          const text = String(body.text || '').trim();
          if (text.length > 2000)
            return send(400, { error: 'Mensagem: de 1 a 2000 caracteres.' });
          // v16: kind da mensagem. Sem kind: imagem se veio imageUrl,
          // senao texto (contrato v15 intacto).
          const kind = body.kind === undefined
            ? (body.imageUrl ? 'image' : 'text') : String(body.kind);
          if (!ROOM_MSG_KINDS.includes(kind))
            return send(400, { error: 'Tipo de mensagem inválido.' });
          if (kind === 'text' && body.imageUrl && body.attachmentUrl)
            return send(400, { error: 'Envie imagem ou anexo, não os dois.' });
          if (!['text', 'image'].includes(kind) && body.imageUrl)
            return send(400, { error: 'Envie imagem ou o outro conteúdo, não os dois.' });
          if (!['file', 'audio', 'video'].includes(kind) && body.attachmentUrl)
            return send(400, { error: 'Anexo só em mensagem de arquivo, áudio ou vídeo.' });
          if (kind !== 'sticker' && body.stickerUrl)
            return send(400, { error: 'Figurinha só em mensagem do tipo sticker.' });
          // Imagem no chat (dono 25/12 22:38): upload proprio ja
          // existente, imagem, teto 1,5 MB (cliente comprime p/
          // ~900 KB). A imagem fica marcada com a sala e so membro
          // le pelo GET /api/uploads.
          let imageUrl = null, imageW = null, imageH = null;
          if (body.imageUrl) {
            const im = /^\/api\/uploads\/([a-f0-9]{20})$/
              .exec(String(body.imageUrl));
            const meta = im && db.uploads ? db.uploads[im[1]] : null;
            if (!meta || !String(meta.type || '').startsWith('image/'))
              return send(400, { error: 'Imagem inválida. Envie de novo.' });
            if (Number(meta.size || 0) > 1500000)
              return send(413, { error: 'Imagem maior que 1,5 MB. Envie uma menor.' });
            if (meta.roomId && meta.roomId !== room.id)
              return send(403, { error: 'Essa imagem pertence a outra conversa.' });
            imageUrl = String(body.imageUrl);
            imageW = Math.min(4000, Math.max(1, Number(body.imageW) || 0)) || null;
            imageH = Math.min(4000, Math.max(1, Number(body.imageH) || 0)) || null;
            meta.roomId = room.id; meta.ownerId = me.id;
          }
          // v16: anexo file/audio/video = upload proprio existente,
          // marcado com a sala (leitura so membro/previa, igual imagem).
          let attachment = null;
          if (['file', 'audio', 'video'].includes(kind)) {
            const am = /^\/api\/uploads\/([a-f0-9]{20})$/
              .exec(String(body.attachmentUrl || ''));
            const meta = am && db.uploads ? db.uploads[am[1]] : null;
            if (!meta)
              return send(400, { error: 'Anexo inválido. Envie o arquivo de novo.' });
            const mime = String(meta.type || 'application/octet-stream');
            if (kind === 'audio' && !mime.startsWith('audio/'))
              return send(400, { error: 'Áudio inválido: o arquivo enviado não é áudio.' });
            if (kind === 'video' && !mime.startsWith('video/'))
              return send(400, { error: 'Vídeo inválido: o arquivo enviado não é vídeo.' });
            const name = String(body.attachmentName || '').trim().slice(0, 120) ||
              (kind === 'file' ? 'arquivo' : kind);
            if (kind === 'file' &&
                (['application/x-msdownload', 'application/x-executable',
                  'application/x-msdos-program', 'application/x-sh',
                  'application/x-bat', 'application/x-msi']
                  .includes(mime.toLowerCase()) ||
                 /\.(exe|bat|cmd|com|scr|msi|dll|ps1|vbs|sh)$/i.test(name)))
              return send(400, { error: 'Arquivo executável não é permitido na conversa.' });
            if (Number(meta.size || 0) > ROOM_ATTACH_CAPS[kind])
              return send(413, { error: kind === 'file'
                ? 'Arquivo maior que 10 MB. Envie um menor.'
                : kind === 'audio'
                  ? 'Áudio maior que 5 MB. Envie um menor.'
                  : 'Vídeo maior que 15 MB. Envie um menor.' });
            if (meta.roomId && meta.roomId !== room.id)
              return send(403, { error: 'Esse anexo pertence a outra conversa.' });
            let durationSec = null;
            if (body.durationSec !== undefined && body.durationSec !== null) {
              const d = Number(body.durationSec);
              if (!Number.isFinite(d) || d < 0 || d > 3600)
                return send(400, { error: 'Duração inválida: de 0 a 3600 segundos.' });
              durationSec = Math.round(d * 10) / 10;
            }
            meta.roomId = room.id; meta.ownerId = me.id;
            attachment = { url: String(body.attachmentUrl), name,
              size: Number(meta.size || 0), mime, durationSec };
          }
          // v16: figurinha remota (https, host da lista). O servidor
          // NAO baixa nem republica: guarda so a URL e a fonte.
          let stickerUrl = null, stickerSource = null;
          if (kind === 'sticker') {
            const st = stickerCheck(body.stickerUrl, body.stickerSource);
            if (!st.ok) return send(400, { error: st.error });
            stickerUrl = st.value.url; stickerSource = st.value.source;
          }
          let location = null;
          if (kind === 'location') {
            const loc = (body.location && typeof body.location === 'object')
              ? body.location : null;
            const lat = loc && typeof loc.lat === 'number' ? loc.lat : NaN;
            const lng = loc && typeof loc.lng === 'number' ? loc.lng : NaN;
            if (!Number.isFinite(lat) || lat < -90 || lat > 90 ||
                !Number.isFinite(lng) || lng < -180 || lng > 180)
              return send(400, { error: 'Localização inválida: latitude de -90 a 90 e longitude de -180 a 180.' });
            let accuracy = null;
            if (loc.accuracy !== undefined && loc.accuracy !== null) {
              if (typeof loc.accuracy !== 'number' ||
                  !Number.isFinite(loc.accuracy) || loc.accuracy < 0)
                return send(400, { error: 'Precisão da localização inválida.' });
              accuracy = loc.accuracy;
            }
            location = { lat, lng, accuracy,
              label: typeof loc.label === 'string'
                ? loc.label.trim().slice(0, 200) || null : null };
          }
          let poll = null;
          if (kind === 'poll') {
            const p = (body.poll && typeof body.poll === 'object')
              ? body.poll : null;
            if (!p) return send(400, { error: 'Enquete inválida: informe a pergunta e as opções.' });
            const question = String(p.question || '').trim();
            if (!question || question.length > 200)
              return send(400, { error: 'Pergunta da enquete: de 1 a 200 caracteres.' });
            const description = String(p.description || '').trim();
            if (description.length > 280)
              return send(400, { error: 'Descrição da enquete: até 280 caracteres.' });
            if (!Array.isArray(p.options) ||
                p.options.length < 2 || p.options.length > 12)
              return send(400, { error: 'Enquete: de 2 a 12 opções.' });
            const optTexts = p.options.map(o =>
              String(typeof o === 'string' ? o : (o?.text || '')).trim());
            if (optTexts.some(t => !t || t.length > 100))
              return send(400, { error: 'Cada opção da enquete: de 1 a 100 caracteres.' });
            if (new Set(optTexts.map(t => t.toLowerCase())).size !== optTexts.length)
              return send(400, { error: 'Opções da enquete não podem se repetir.' });
            let correctIndexes = null;
            if (p.correctIndexes !== undefined && p.correctIndexes !== null &&
                !(Array.isArray(p.correctIndexes) && !p.correctIndexes.length)) {
              if (!Array.isArray(p.correctIndexes) ||
                  p.correctIndexes.some(i => !Number.isInteger(i) ||
                    i < 0 || i >= optTexts.length))
                return send(400, { error: 'Resposta certa da enquete inválida.' });
              correctIndexes = [...new Set(p.correctIndexes)].sort((a, b) => a - b);
            }
            let durationMin = null;
            if (p.durationMin !== undefined && p.durationMin !== null) {
              durationMin = Number(p.durationMin);
              if (!Number.isFinite(durationMin) || durationMin <= 0 ||
                  durationMin > 60 * 24 * 30)
                return send(400, { error: 'Duração da enquete inválida: informe minutos acima de zero (até 30 dias).' });
            }
            poll = { question, description,
              options: optTexts.map(t => ({ id: 'opt_' + randomHex(4),
                text: t, votes: [] })),
              multiple: !!p.multiple, showVoters: !!p.showVoters,
              // Padrao: pode trocar o voto; allowChange:false trava.
              allowChange: p.allowChange === undefined ? true : !!p.allowChange,
              allowAdd: !!p.allowAdd, shuffle: !!p.shuffle,
              correctIndexes,
              closesAt: durationMin
                ? new Date(Date.now() + durationMin * 60000).toISOString()
                : null };
          }
          let checklist = null;
          if (kind === 'checklist') {
            const c = (body.checklist && typeof body.checklist === 'object')
              ? body.checklist : null;
            if (!c) return send(400, { error: 'Lista inválida: informe o título e os itens.' });
            const title = String(c.title || '').trim();
            if (!title || title.length > 120)
              return send(400, { error: 'Título da lista: de 1 a 120 caracteres.' });
            if (!Array.isArray(c.items) ||
                c.items.length < 1 || c.items.length > 30)
              return send(400, { error: 'Lista: de 1 a 30 itens.' });
            const itemTexts = c.items.map(i =>
              String(typeof i === 'string' ? i : (i?.text || '')).trim());
            if (itemTexts.some(t => !t || t.length > 120))
              return send(400, { error: 'Cada item da lista: de 1 a 120 caracteres.' });
            checklist = { title,
              items: itemTexts.map(t => ({ id: 'item_' + randomHex(4),
                text: t, doneBy: null, doneAt: null })) };
          }
          if (kind === 'text' && !text && !imageUrl)
            return send(400, { error: 'Mensagem: de 1 a 2000 caracteres.' });
          if (kind === 'image' && !imageUrl)
            return send(400, { error: 'Imagem inválida. Envie de novo.' });
          const rlKey = 'room-msg:' + me.id + ':' + room.id;
          if (this.rateCheck(rlKey, 90, 60 * 1000))
            return send(429, { error: 'Muitas mensagens seguidas. Espere um pouco.' });
          this.rateRecord(rlKey, 60 * 1000);
          const msgs = await this.loadRoomMsgs(room.id);
          const atMs = Math.max(Date.now(), (room.lastAtMs || 0) + 1);
          room.lastAtMs = atMs;
          const msg = { id: 'rm_' + randomHex(8), roomId: room.id,
            authorId: me.id, authorName: me.name, authorHandle: me.username,
            authorAvatar: me.avatar || './assets/default_avatar.svg',
            kind, text, at: new Date(atMs).toISOString(), atMs,
            expiresAt: room.disappearingSec
              ? new Date(atMs + room.disappearingSec * 1000).toISOString()
              : null,
            seq: room.nextSeq = (room.nextSeq || 1), reactions: {},
            imageUrl, imageW, imageH, attachment, location, poll, checklist,
            stickerUrl, stickerSource,
          replyTo: (() => { const rid = String(body.replyToId || '');
            if (!rid) return null;
            const orig = msgs.find(m => m.id === rid);
            if (!orig) return undefined;
            const oa = db.accounts.find(x => x.id === orig.authorId);
            return { id: orig.id, authorId: orig.authorId,
              authorName: oa ? oa.name : (orig.authorName || 'Conta removida'),
              authorHandle: oa ? oa.username : (orig.authorHandle || ''),
              kind: orig.kind || (orig.imageUrl ? 'image' : 'text'),
              imageUrl: orig.imageUrl || null,
              text: String(orig.text ||
                this.roomLastMessageText(orig)).slice(0, 200) }; })() };
          if (msg.replyTo === undefined)
            return send(400, { error: 'A mensagem respondida não existe mais nesta conversa.' });
          room.nextSeq++;
          msgs.push(msg);
          room.lastMessage = {
            text: this.roomLastMessageText(msg).slice(0, 200),
            at: msg.at, authorName: me.name };
          room.updatedAt = msg.at;
          await this.saveRoomMsgs(room.id);
          await this.saveRooms();
          // meta.roomId do upload mora na chave db: persiste ja.
          if (imageUrl || attachment) await this.save({ bump: false });
          this.emitRooms('message', room.id);
          return send(201, { message: this.roomMessageOut(msg, me, room) });
        }
        if (sub === 'messages' && !mid && req.method === 'GET') {
          if (!isMember)
            return send(403, { error: 'Entre no grupo ou canal para ler as mensagens.' });
          const limit = Math.min(100, Math.max(1,
            Number(url.searchParams.get('limit')) || 50));
          const msgs = await this.loadRoomMsgs(room.id);
          const before = url.searchParams.get('before');
          const after = url.searchParams.get('after');
          const cursorIdx = (cursor) => {
            const i = msgs.findIndex(m => m.id === cursor);
            if (i >= 0) return i;
            const ts = /^\d+$/.test(cursor) ? Number(cursor) : Date.parse(cursor);
            if (!Number.isFinite(ts)) return -2;
            return msgs.findIndex(m => (m.atMs || Date.parse(m.at)) >= ts);
          };
          let slice;
          if (before) {
            const i = cursorIdx(before);
            if (i === -2) return send(400, { error: 'Cursor before inválido: use o id ou o horário da mensagem.' });
            slice = msgs.slice(0, i < 0 ? msgs.length : i).slice(-limit);
          } else if (after) {
            const i = cursorIdx(after);
            if (i === -2) return send(400, { error: 'Cursor after inválido: use o id ou o horário da mensagem.' });
            const start = msgs.some(m => m.id === after) ? i + 1 : (i < 0 ? msgs.length : i);
            slice = msgs.slice(start, start + limit);
          } else slice = msgs.slice(-limit);
          return send(200, { messages: slice.map(m => this.roomMessageOut(m, me, room)) });
        }
        if (sub === 'messages' && mid && !roomM[4] && req.method === 'DELETE') {
          if (!isMember)
            return send(403, { error: 'Entre no grupo ou canal para participar.' });
          const msgs = await this.loadRoomMsgs(room.id);
          const msg = msgs.find(m => m.id === mid);
          if (!msg) return send(404, { error: 'Mensagem não encontrada.' });
          if (msg.authorId !== me.id &&
              !['owner', 'admin', 'moderator'].includes(role))
            return send(403, { error: 'Só o autor, o dono, admins e moderadores apagam a mensagem.' });
          room.pinnedMessages = (room.pinnedMessages || [])
            .filter(x => x.id !== mid);
          if (room.pinnedMessage && room.pinnedMessage.id === mid)
            room.pinnedMessage =
              room.pinnedMessages[room.pinnedMessages.length - 1] || null;
          const remaining = msgs.filter(m => m.id !== mid);
          this.roomMsgs.set(room.id, remaining);
          // v16: apaga imagem/anexo junto, salvo se outra mensagem
          // da sala ainda usa o mesmo upload.
          for (const url of [msg.imageUrl, msg.attachment?.url]) {
            if (!url) continue;
            if (remaining.some(m => m.imageUrl === url ||
                m.attachment?.url === url)) continue;
            const im = /^\/api\/uploads\/([a-f0-9]{20})$/
              .exec(String(url));
            const meta = im && db.uploads ? db.uploads[im[1]] : null;
            if (meta) {
              const keys = Array.from({ length: meta.parts || 0 },
                (_, i) => `upload:${im[1]}:${i}`);
              for (let i = 0; i < keys.length; i += 128)
                await this.ctx.storage.delete(keys.slice(i, i + 128));
              delete db.uploads[im[1]];
              await this.save({ bump: false });
            }
          }
          const kept = await this.saveRoomMsgs(room.id);
          const last = kept[kept.length - 1];
          room.lastMessage = last
            ? { text: this.roomLastMessageText(last).slice(0, 200),
                at: last.at, authorName: last.authorName || '' } : null;
          room.updatedAt = new Date().toISOString();
          await this.saveRooms();
          this.emitRooms('message-deleted', room.id);
          return send(200, { ok: true });
        }
        if (sub === 'messages' && mid && roomM[4] === 'react' && req.method === 'POST') {
          if (!isMember)
            return send(403, { error: 'Entre no grupo ou canal para reagir.' });
          let emoji = String(body.emoji || '');
          if (emoji === '❤') emoji = '❤️';
          if (!ROOM_REACTIONS.includes(emoji))
            return send(400, { error: 'Reação não permitida. Use ❤️ 👍 🔥 😂 😮 ou 😢.' });
          const rlKey = 'room-react:' + me.id;
          if (this.rateCheck(rlKey, 120, 60 * 1000))
            return send(429, { error: 'Muitas reações seguidas. Espere um pouco.' });
          this.rateRecord(rlKey, 60 * 1000);
          const msgs = await this.loadRoomMsgs(room.id);
          const msg = msgs.find(m => m.id === mid);
          if (!msg) return send(404, { error: 'Mensagem não encontrada.' });
          msg.reactions = msg.reactions || {};
          const had = (msg.reactions[emoji] || []).includes(me.id);
          for (const e of Object.keys(msg.reactions))
            msg.reactions[e] = msg.reactions[e].filter(id => id !== me.id);
          if (!had) (msg.reactions[emoji] = msg.reactions[emoji] || []).push(me.id);
          await this.saveRoomMsgs(room.id);
          this.emitRooms('reaction', room.id);
          return send(200, { message: this.roomMessageOut(msg, me, room) });
        }
        // v16: votar / adicionar opcao / marcar item. Membro qualquer
        // interage (inclusive assinante de canal, que nao publica).
        if (sub === 'messages' && mid &&
            ['vote', 'options', 'check'].includes(roomM[4]) &&
            req.method === 'POST') {
          if (!isMember)
            return send(403, { error: 'Entre no grupo ou canal para participar.' });
          const rlKey = 'room-interact:' + me.id;
          if (this.rateCheck(rlKey, 120, 60 * 1000))
            return send(429, { error: 'Muitas interações seguidas. Espere um pouco.' });
          this.rateRecord(rlKey, 60 * 1000);
          const msgs = await this.loadRoomMsgs(room.id);
          const msg = msgs.find(m => m.id === mid);
          if (!msg) return send(404, { error: 'Mensagem não encontrada.' });
          if (roomM[4] === 'check') {
            if (!msg.checklist)
              return send(400, { error: 'Essa mensagem não é uma lista.' });
            const item = (msg.checklist.items || [])
              .find(i => i.id === String(body.itemId || ''));
            if (!item)
              return send(404, { error: 'Item não encontrado nesta lista.' });
            if (!item.doneBy) {
              item.doneBy = me.id;
              item.doneAt = new Date().toISOString();
            } else if (item.doneBy === me.id ||
                ['owner', 'admin', 'moderator'].includes(role)) {
              item.doneBy = null; item.doneAt = null;
            } else {
              return send(403, { error: 'Só quem marcou o item, o dono, admins e moderadores desmarcam.' });
            }
            await this.saveRoomMsgs(room.id);
            this.emitRooms('checklist', room.id);
            return send(200, { message: this.roomMessageOut(msg, me, room) });
          }
          if (!msg.poll)
            return send(400, { error: 'Essa mensagem não é uma enquete.' });
          const poll = msg.poll;
          if (poll.closesAt && Date.parse(poll.closesAt) <= Date.now())
            return send(403, { error: 'Essa enquete já encerrou.' });
          if (roomM[4] === 'options') {
            if (!poll.allowAdd)
              return send(403, { error: 'Essa enquete não aceita novas opções.' });
            const textOpt = String(body.text || '').trim();
            if (!textOpt || textOpt.length > 100)
              return send(400, { error: 'Opção da enquete: de 1 a 100 caracteres.' });
            if ((poll.options || []).length >= 12)
              return send(400, { error: 'Enquete já tem o máximo de 12 opções.' });
            if (poll.options.some(o =>
                o.text.toLowerCase() === textOpt.toLowerCase()))
              return send(400, { error: 'Essa opção já existe na enquete.' });
            poll.options.push({ id: 'opt_' + randomHex(4), text: textOpt,
              votes: [], addedBy: me.id });
            await this.saveRoomMsgs(room.id);
            this.emitRooms('poll-option', room.id);
            return send(200, { message: this.roomMessageOut(msg, me, room) });
          }
          // vote
          if (!Array.isArray(body.optionIds) || !body.optionIds.length)
            return send(400, { error: 'Escolha pelo menos uma opção da enquete.' });
          const optionIds = [...new Set(body.optionIds.map(String))];
          if (!poll.multiple && optionIds.length !== 1)
            return send(400, { error: 'Essa enquete aceita só uma opção por pessoa.' });
          if (optionIds.some(id => !poll.options.some(o => o.id === id)))
            return send(400, { error: 'Opção da enquete não encontrada.' });
          const already = poll.options.some(o =>
            (o.votes || []).includes(me.id));
          if (already && poll.allowChange === false)
            return send(403, { error: 'Você já votou e essa enquete não permite trocar o voto.' });
          for (const o of poll.options)
            o.votes = (o.votes || []).filter(id => id !== me.id);
          for (const o of poll.options)
            if (optionIds.includes(o.id)) o.votes.push(me.id);
          await this.saveRoomMsgs(room.id);
          this.emitRooms('poll-vote', room.id);
          return send(200, { message: this.roomMessageOut(msg, me, room) });
        }
        return send(405, { error: 'Método não suportado nesta rota.' });
      }
      if (path.startsWith('/api/admin/'))
        return send(403, { error: 'Acesso restrito à equipe autorizada do Scørp.' });
      return send(404, { error: 'Rota não existe na API de teste.', path });
    } catch (e) {
      console.error('erro interno:', e);
      return send(500, { error: 'Erro interno do servidor de teste. Tente de novo.' });
    }
  }
}

export default {
  async fetch(req, env) {
    // Estado único: todas as requisições vão para a mesma instância.
    const stub = env.SCORP_STATE.get(env.SCORP_STATE.idFromName('main'));
    return stub.fetch(req);
  },
};
