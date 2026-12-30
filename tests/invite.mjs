// Harness local do Worker: v40 Convidar = Premium gratis mutuo.
// Todo usuario ganha codigo de 6 digitos; A ativa o de B (pendente,
// perfil aparece) e B ativa o de A: os dois ganham 30 dias, uma vez
// por par. Codigo nao vaza em state/directory; oficial nao tem.
// Rodar: node tests/invite.mjs
import { ScorpState } from '../worker/src/index.js';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('FALHA ' + name + (extra ? ' — ' + extra : '')); }
};
const store = new Map([['db', {
  accounts: [{ id: 'u_italo', username: 'italo', name: 'Ítalo',
    email: '', bio: '', avatar: '', banner: '' }],
  sessions: {}, uploads: {}, state: { posts: [], users: [], followEdges: {} },
  updatedAt: new Date().toISOString(),
}]]);
const ctx = { _init: null,
  blockConcurrencyWhile(fn) { this._init = fn(); },
  storage: {
    async get(key) {
      if (Array.isArray(key))
        return new Map(key.filter(k => store.has(k)).map(k => [k, store.get(k)]));
      return store.get(key);
    },
    async put(key, value) {
      if (key && typeof key === 'object')
        for (const [k, v] of Object.entries(key)) store.set(k, v);
      else store.set(key, value);
    },
    async delete(key) { for (const k of [].concat(key)) store.delete(k); },
  } };
const api = new ScorpState(ctx, {});
await ctx._init;
const j = async (method, p, body, token) => {
  const r = await api.fetch(new Request('http://local' + p, { method,
    headers: { 'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) }));
  let data = null; try { data = await r.json(); } catch {}
  return { status: r.status, data };
};
const reg = (u) => j('POST', '/api/auth/register', { name: u, username: u,
  email: u + '@exemplo.com', birthDate: '1990-01-01', password: 'segredo1' });

const health = await j('GET', '/api/health');
ok('health version=42', health.data.version === 42, JSON.stringify(health.data));
const a = await reg('ana_convite'), b = await reg('bia_convite');
ok('cadastros ok', a.status === 200 && b.status === 200,
  JSON.stringify([a.status, b.status]));
const ia = await j('GET', '/api/premium/invite', undefined, a.data.token);
const ib = await j('GET', '/api/premium/invite', undefined, b.data.token);
ok('codigo de 6 digitos p/ cada uma, diferentes',
  /^\d{6}$/.test(ia.data.code || '') && /^\d{6}$/.test(ib.data.code || '') &&
  ia.data.code !== ib.data.code, JSON.stringify([ia.data.code, ib.data.code]));
ok('beneficios novos listados', Array.isArray(ia.data.benefits) &&
  ia.data.benefits.some(x => x.includes('1000')) &&
  ia.data.benefits.some(x => x.includes('Sem anuncio')));
ok('sem login -> 401', (await j('GET', '/api/premium/invite')).status === 401);
ok('proprio codigo -> 400', (await j('POST',
  '/api/premium/invite/activate', { code: ia.data.code }, a.data.token)).status === 400);
ok('codigo inexistente -> 404', (await j('POST',
  '/api/premium/invite/activate',
  { code: ia.data.code === '000000' ? '000001' : '000000' },
  a.data.token)).status === 404);
ok('formato errado -> 400', (await j('POST',
  '/api/premium/invite/activate', { code: '123' }, a.data.token)).status === 400);

const p1 = await j('POST', '/api/premium/invite/activate',
  { code: ib.data.code }, a.data.token);
ok('A ativa B: pendente, perfil da B aparece, sem Premium ainda',
  p1.status === 200 && p1.data.status === 'pending' &&
  p1.data.profile?.username === 'bia_convite' && !p1.data.premium &&
  p1.data.pending?.length === 1 && p1.data.pending[0].iActivated === true &&
  p1.data.pending[0].theyActivated === false, JSON.stringify(p1.data));
const ib2 = await j('GET', '/api/premium/invite', undefined, b.data.token);
ok('B ve A pendente esperando ela',
  ib2.data.pending?.length === 1 &&
  ib2.data.pending[0].profile?.username === 'ana_convite' &&
  ib2.data.pending[0].theyActivated === true &&
  ib2.data.pending[0].iActivated === false, JSON.stringify(ib2.data.pending));
const p1b = await j('POST', '/api/premium/invite/activate',
  { code: ib.data.code }, a.data.token);
ok('repetir pendente nao duplica', p1b.data.status === 'already_pending');

const p2 = await j('POST', '/api/premium/invite/activate',
  { code: ia.data.code }, b.data.token);
ok('B ativa A: completo, B Premium 30 dias, perfil da A aparece',
  p2.status === 200 && p2.data.status === 'completed' && p2.data.premium &&
  p2.data.profile?.username === 'ana_convite' &&
  p2.data.user?.premiumTier === 'premium' &&
  p2.data.completed?.length === 1, JSON.stringify(p2.data));
const ia2 = await j('GET', '/api/premium/invite', undefined, a.data.token);
const dias = (Date.parse(ia2.data.premiumExpiresAt) - Date.now()) / 864e5;
ok('A tambem ganhou ~30 dias', ia2.data.premium && dias > 29 && dias <= 30.1,
  String(dias));
const expA = ia2.data.premiumExpiresAt;
const p3 = await j('POST', '/api/premium/invite/activate',
  { code: ib.data.code }, a.data.token);
const ia3 = await j('GET', '/api/premium/invite', undefined, a.data.token);
ok('par completo nao rende de novo',
  p3.data.status === 'already_completed' &&
  ia3.data.premiumExpiresAt === expA);

const st = await j('GET', '/api/state', undefined, a.data.token);
const dir = await j('GET', '/api/users/directory', undefined, a.data.token);
ok('codigo nao vaza em state/directory',
  !JSON.stringify(st.data).includes(ia.data.code) &&
  !JSON.stringify(dir.data).includes(ib.data.code));
const s = await j('GET', '/api/users/by-handle/s');
ok('@s oficial dourada segue, sem codigo de convite no perfil',
  s.data.user?.verified === 'gold' && !('inviteCode' in (s.data.user || {})));
ok('oficiais sem codigo no banco',
  api.db.accounts.filter(x => x.officialScorp).every(x => !x.inviteCode));
ok('persistiu pares/codigos',
  Object.keys(store.get('db').invitePairs || {}).length === 1 &&
  store.get('db').accounts.every(x => x.officialScorp || /^\d{6}$/.test(x.inviteCode || '')));

console.log(`\ninvite: ${pass}/${pass + fail}`);
if (fail) process.exit(1);
