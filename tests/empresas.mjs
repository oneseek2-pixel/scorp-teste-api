// Harness local do Worker: v38 @empresas com selo dourado.
// Banco "antigo" igual ao real: conta Scorp Empresas sem verifiedKind
// e state.users com verified 'none'. Na subida grava gold, persiste,
// e state/by-handle/directory entregam verified 'gold' (um selo so,
// dourado vence Premium). Cliente nao forja verifiedKind via sync.
// Rodar: node tests/empresas.mjs
import { ScorpState } from '../worker/src/index.js';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('FALHA ' + name + (extra ? ' — ' + extra : '')); }
};

const empresas = { id: 'u_emp', name: 'Scorp Empresas', username: 'empresas',
  email: '', bio: '', avatar: '/api/uploads/abc', banner: '',
  premiumTier: 'premium',
  premiumExpiresAt: new Date(Date.now() + 86400000).toISOString() };
const comum = { id: 'u_com', name: 'Comum', username: 'comum_emp',
  email: '', bio: '', avatar: '', banner: '', premiumTier: 'none' };
const store = new Map([['db', {
  accounts: [structuredClone(empresas), structuredClone(comum)],
  sessions: {}, uploads: {},
  state: { posts: [], followEdges: {}, users: [
    { id: 'u_emp', name: 'Scorp Empresas', username: 'empresas', verified: 'none' },
    { id: 'u_com', name: 'Comum', username: 'comum_emp', verified: 'none' },
  ] },
  updatedAt: new Date().toISOString(),
}]]);
const ctx = {
  _init: null,
  blockConcurrencyWhile(fn) { this._init = fn(); },
  storage: {
    async get(key) {
      if (Array.isArray(key)) return new Map(key.filter(k => store.has(k)).map(k => [k, store.get(k)]));
      return store.get(key);
    },
    async put(key, value) {
      if (key && typeof key === 'object') for (const [k, v] of Object.entries(key)) store.set(k, v);
      else store.set(key, value);
    },
    async delete(key) { for (const k of [].concat(key)) store.delete(k); },
  },
};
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

ok('migracao gravou verifiedKind=gold na conta',
  api.db.accounts.find(a => a.username === 'empresas').verifiedKind === 'gold');
ok('persistiu no storage (dbDirtyOnLoad)',
  store.get('db').accounts.find(a => a.username === 'empresas').verifiedKind === 'gold');
const health = await j('GET', '/api/health');
ok('health version=47', health.data.version === 47, JSON.stringify(health.data));

const byHandle = await j('GET', '/api/users/by-handle/empresas');
ok('by-handle @empresas verified=gold (dourado vence Premium)',
  byHandle.status === 200 && byHandle.data.user.verified === 'gold',
  JSON.stringify(byHandle.data));
const state = await j('GET', '/api/state');
const empState = (state.data.users || []).find(u => u.username === 'empresas');
ok('/api/state @empresas verified=gold (state velho corrigido)',
  empState && empState.verified === 'gold', JSON.stringify(empState));
const comState = (state.data.users || []).find(u => u.username === 'comum_emp');
ok('comum segue sem selo', comState && comState.verified === 'none');
const dir = await j('GET', '/api/users/directory');
ok('directory @empresas verified=gold',
  (dir.data.users || []).find(u => u.username === 'empresas')?.verified === 'gold');

// Cliente nao forja: comum registra e tenta sync com verifiedKind gold.
const reg = await j('POST', '/api/auth/register',
  { name: 'Forja', username: 'forja_emp', email: 'forja@emp.dev',
    password: 'segredo1', birthDate: '1990-05-01' });
ok('cadastro comum', reg.status === 200, JSON.stringify(reg.data));
await j('PUT', '/api/state', { users: [{ id: reg.data.user.id,
  username: 'forja_emp', verified: 'gold', verifiedKind: 'gold' }] },
  reg.data.token);
const forja = await j('GET', '/api/users/by-handle/forja_emp');
ok('sync nao forja selo dourado', forja.data.user.verified === 'none',
  JSON.stringify(forja.data));
// @empresas reservado: ninguem renomeia pra ele.
const rename = await j('PATCH', '/api/auth/username',
  { username: 'empresas' }, reg.data.token);
ok('renomear p/ @empresas -> 409 reservado', rename.status === 409,
  JSON.stringify(rename.data));

console.log(`\n${pass}/${pass + fail} checks`);
process.exit(fail ? 1 : 0);
