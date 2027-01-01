'use strict';
/* Server-layer tests: pure logic + full handler against an in-memory
   fake Redis and fake Pi verification (no network, no real accounts).
   Covers: self-confirmation rejected without burning the token, token
   expiry, token reuse, leaderboard/profile counting confirmed only,
   hostile input, 503 when Redis is not configured. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const api = require(path.join(root, 'api', 'records.js'));
const I = api._internals;
let n = 0; const ok = (c, m) => { assert(c, m); n++; };

const NOW = Date.UTC(2026, 11, 31, 18, 0, 0);

/* ---------- pure: input validation (hostile) ---------- */
const good = { action: 'create', title: 'صلّحت إضاءة المحل', skill: 'كهرباء', date: '2026-12-30' };
ok(I.validateCreateInput(good, NOW).value.title === good.title, 'valid create passes');
ok(I.validateCreateInput({ ...good, status: 'confirmed' }, NOW).error, 'client-sent status rejected');
ok(I.validateCreateInput({ ...good, confirmedCount: 999 }, NOW).error, 'client-sent count rejected');
ok(I.validateCreateInput({ ...good, ownerUid: 'victim' }, NOW).error, 'client-sent ownerUid rejected');
ok(I.validateCreateInput({ ...good, title: '' }, NOW).error, 'empty title rejected');
ok(I.validateCreateInput({ ...good, title: 'x'.repeat(81) }, NOW).error, 'overlong title rejected');
ok(I.validateCreateInput({ ...good, skill: 'x'.repeat(41) }, NOW).error, 'overlong skill rejected');
ok(I.validateCreateInput({ ...good, desc: 'x'.repeat(281) }, NOW).error, 'overlong desc rejected');
ok(I.validateCreateInput({ ...good, title: 42 }, NOW).error, 'non-string title rejected');
ok(I.validateCreateInput({ ...good, title: { $gt: '' } }, NOW).error, 'object title (injection shape) rejected');
ok(I.validateCreateInput({ ...good, date: '2026-02-30' }, NOW).error, 'impossible date rejected');
ok(I.validateCreateInput({ ...good, date: '2027-06-01' }, NOW).error, 'future date rejected');
ok(I.validateCreateInput({ ...good, date: '30/12/2026' }, NOW).error, 'wrong date format rejected');
ok(I.validateCreateInput(null, NOW).error && I.validateCreateInput([], NOW).error, 'non-object body rejected');
ok(I.validateCreateInput({ ...good, title: 'a\u202E b\u0007 c' }, NOW).value.title === 'a b c', 'bidi/control stripped');
ok(I.validateCreateInput({ ...good, title: '<script>alert(1)</script>' }, NOW).value.title.includes('<script>'),
  'hostile title kept as plain text (rendered via textContent, never innerHTML)');

/* ---------- pure: token shape / hash / expiry ---------- */
ok(I.parseConfirmToken('abcdefgh12345678.' + 'A'.repeat(43)).id === 'abcdefgh12345678', 'token shape ok');
ok(I.parseConfirmToken('short') === null, 'short token rejected');
ok(I.parseConfirmToken('abcdefgh12345678.' + 'A'.repeat(42)) === null, 'short secret rejected');
ok(I.parseConfirmToken('abcdefgh12345678.' + 'A'.repeat(43) + 'x') === null, 'long secret rejected');
ok(I.parseConfirmToken('../../etc/passwd') === null, 'path-shaped token rejected');
ok(I.parseConfirmToken(12345) === null && I.parseConfirmToken(null) === null, 'non-string token rejected');
const h1 = I.hashToken('some-token');
ok(/^[0-9a-f]{64}$/.test(h1) && h1 !== 'some-token', 'token stored as sha256 hash only');
ok(I.hashesEqual(h1, I.hashToken('some-token')) && !I.hashesEqual(h1, I.hashToken('other')), 'hash compare');
ok(I.TOKEN_TTL_MS === 14 * 24 * 60 * 60 * 1000, 'token TTL is 14 days');
ok(I.isTokenExpired(NOW - 1, NOW) === true, 'past expiry = expired');
ok(I.isTokenExpired(NOW + 1000, NOW) === false, 'future expiry = alive');
ok(I.isTokenExpired('garbage', NOW) === true && I.isTokenExpired(undefined, NOW) === true, 'garbage expiry = expired');

/* ---------- pure: confirmation decision ---------- */
const pending = { id: 'r1', ownerUid: 'owner1', status: 'pending', confirmExpiresAt: NOW + 100000 };
ok(I.evaluateConfirmation(pending, 'client1', NOW).ok === true, 'real client may confirm');
const selfVerdict = I.evaluateConfirmation(pending, 'owner1', NOW);
ok(!selfVerdict.ok && selfVerdict.status === 403 && selfVerdict.error === 'self_confirmation_forbidden',
  'owner confirming own work rejected (403)');
const expiredVerdict = I.evaluateConfirmation({ ...pending, confirmExpiresAt: NOW - 1 }, 'client1', NOW);
ok(!expiredVerdict.ok && expiredVerdict.status === 410, 'expired token rejected (410)');
const doneVerdict = I.evaluateConfirmation({ ...pending, status: 'confirmed' }, 'client2', NOW);
ok(!doneVerdict.ok && doneVerdict.status === 409, 'already confirmed rejected (409)');
ok(I.evaluateConfirmation(null, 'client1', NOW).status === 404, 'missing record 404');

/* ---------- pure: leaderboard + profile count confirmed only ---------- */
const board = I.computeLeaderboard([
  { username: 'zero_user', confirmed: 0 },
  { username: 'pending_only', confirmed: '0' },
  { username: 'negative', confirmed: -5 },
  { username: 'garbage', confirmed: 'lots' },
  { username: 'sami', confirmed: 3 },
  { username: 'mona', confirmed: 7 },
  { username: 'bad name!', confirmed: 1 },
]);
ok(board.length === 3, 'board drops zero/negative/garbage: ' + JSON.stringify(board));
ok(board[0].username === 'mona' && board[0].rank === 1 && board[1].username === 'sami', 'board sorted desc');
ok(board.every(r => r.confirmed > 0), 'board confirmed-only');
ok(I.computeLeaderboard(Array.from({ length: 30 }, (_, i) => ({ username: 'u' + i, confirmed: i + 1 }))).length === 20,
  'board capped at 20');
const mixed = [
  { id: 'a', status: 'pending' }, { id: 'b', status: 'confirmed' },
  { id: 'c', status: 'pending' }, { id: 'd', status: 'confirmed' },
];
ok(I.filterConfirmed(mixed).map(r => r.id).join(',') === 'b,d', 'profile filter: confirmed only');
const pub = I.publicRecord({ id: 'x', title: 't', status: 'confirmed', ownerUid: 'SECRET_UID',
  confirmerUid: 'SECRET2', confirmTokenHash: 'SECRET3', ownerUsername: 'owner', confirmerUsername: 'client' });
ok(!('ownerUid' in pub) && !('confirmerUid' in pub) && !('confirmTokenHash' in pub),
  'public record leaks no uids / token hash');
ok(I.validUsernameParam('mando1n') === 'mando1n' && I.validUsernameParam('a b') === null &&
   I.validUsernameParam('../x') === null && I.validUsernameParam('') === null, 'username param strict');

/* ---------- pure: rate limit ---------- */
I._reset();
let limitedAt = -1;
for (let i = 0; i < 25; i++) if (I.rateLimited('k', 20, NOW + i)) { limitedAt = i; break; }
ok(limitedAt === 20, 'rate limit trips after max (at ' + limitedAt + ')');
I._reset();

/* ---------- handler integration: fake Redis + fake Pi ---------- */
function makeFakeRedis() {
  const strings = new Map(), hashes = new Map(), zsets = new Map();
  const zget = k => { if (!zsets.has(k)) zsets.set(k, new Map()); return zsets.get(k); };
  const hget = k => { if (!hashes.has(k)) hashes.set(k, new Map()); return hashes.get(k); };
  async function run(commands) {
    return commands.map(cmd => {
      const [op, key, ...rest] = cmd.map(String);
      switch (op) {
        case 'SET': {
          const nx = rest.includes('NX');
          if (nx && strings.has(key)) return null;
          strings.set(key, rest[0]); return 'OK';
        }
        case 'GET': return strings.has(key) ? strings.get(key) : null;
        case 'HMSET': { const h = hget(key); for (let i = 0; i + 1 < rest.length; i += 2) h.set(rest[i], rest[i + 1]); return 'OK'; }
        case 'HSET': { const h = hget(key); const isNew = !h.has(rest[0]); h.set(rest[0], rest[1]); return isNew ? 1 : 0; }
        case 'HINCRBY': { const h = hget(key); const v = (Number(h.get(rest[0])) || 0) + Number(rest[1]); h.set(rest[0], String(v)); return v; }
        case 'HGETALL': { const h = hashes.get(key); if (!h) return []; const out = []; h.forEach((v, k) => out.push(k, v)); return out; }
        case 'ZADD': { zget(key).set(rest[1], Number(rest[0])); return 1; }
        case 'ZINCRBY': { const z = zget(key); const v = (z.get(rest[1]) || 0) + Number(rest[0]); z.set(rest[1], v); return String(v); }
        case 'ZCARD': return zsets.has(key) ? zsets.get(key).size : 0;
        case 'ZSCORE': { const z = zsets.get(key); return z && z.has(rest[0]) ? String(z.get(rest[0])) : null; }
        case 'ZREVRANGE': {
          const z = zsets.get(key); if (!z) return [];
          const rows = [...z.entries()].sort((a, b) => b[1] - a[1]);
          const start = Number(rest[0]), stop = Number(rest[1]);
          const slice = rows.slice(start, stop + 1);
          if (rest.includes('WITHSCORES')) return slice.flatMap(([m, s]) => [m, String(s)]);
          return slice.map(([m]) => m);
        }
        default: throw new Error('fake redis: unimplemented ' + op);
      }
    });
  }
  return { run, strings, hashes, zsets };
}
const USERS = {
  'owner-token-123456': { uid: 'uid-owner', username: 'ahmed_electric' },
  'client-token-12345': { uid: 'uid-client', username: 'sami_client' },
  'client2-token-1234': { uid: 'uid-client2', username: 'mona_client' },
};
function makeHandler(fake, nowRef) {
  return api._createHandler({
    runRedis: fake.run,
    verifyPiUser: async token => USERS[token] || null,
    now: () => nowRef.value,
  });
}
function mockRes() {
  return { statusCode: 0, headers: {}, body: '',
    setHeader(k, v) { this.headers[k] = v; },
    end(s) { this.body = s; } };
}
async function call(handler, method, url, body, token) {
  const req = { method, url, headers: token ? { authorization: 'Bearer ' + token } : {}, body };
  const res = mockRes();
  await handler(req, res);
  return { status: res.statusCode, json: JSON.parse(res.body || '{}') };
}

(async () => {
  const fake = makeFakeRedis();
  const nowRef = { value: NOW };
  const handler = makeHandler(fake, nowRef);
  I._reset();

  // create requires Pi auth
  let r = await call(handler, 'POST', '/api/records', good, null);
  ok(r.status === 401 && r.json.error === 'missing_token', 'create without Pi token -> 401');
  r = await call(handler, 'POST', '/api/records', good, 'forged-token-99999');
  ok(r.status === 401 && r.json.error === 'invalid_token', 'create with forged token -> 401');
  // hostile create rejected even when authenticated
  r = await call(handler, 'POST', '/api/records', { ...good, status: 'confirmed' }, 'owner-token-123456');
  ok(r.status === 400, 'create with client-sent status -> 400');

  // happy create: token returned once, only its hash stored
  r = await call(handler, 'POST', '/api/records', good, 'owner-token-123456');
  ok(r.status === 201 && r.json.ok, 'create ok 201');
  const token = r.json.confirmToken;
  ok(I.parseConfirmToken(token) !== null, 'confirm token shape');
  ok(r.json.confirmPath === '/#k=' + token, 'confirm path uses #k= hash fragment');
  ok(r.json.record.status === 'pending' && r.json.record.ownerUsername === 'ahmed_electric', 'record pending, owner from Pi');
  const storedHash = fake.hashes.get('wr:rec:' + r.json.record.id).get('confirmTokenHash');
  ok(storedHash === I.hashToken(token) && storedHash !== token, 'only token hash stored server-side');
  ok(!JSON.stringify([...fake.hashes.values()].map(h => [...h.values()])).includes(token),
    'raw token nowhere in stored hashes');

  // preview: link holder sees the job, no auth, no secrets
  r = await call(handler, 'POST', '/api/records', { action: 'preview', token }, null);
  ok(r.status === 200 && r.json.record.title === good.title && r.json.expired === false, 'preview by link holder');
  ok(!JSON.stringify(r.json).includes('uid-owner'), 'preview leaks no uid');
  r = await call(handler, 'POST', '/api/records', { action: 'preview', token: 'abcdefgh12345678.' + 'B'.repeat(43) }, null);
  ok(r.status === 404, 'preview with wrong secret -> 404');

  // SELF-confirmation rejected AND does not burn the token
  r = await call(handler, 'POST', '/api/records', { action: 'confirm', token }, 'owner-token-123456');
  ok(r.status === 403 && r.json.error === 'self_confirmation_forbidden', 'self-confirm -> 403');
  // profile/board before confirmation: pending invisible, count 0
  r = await call(handler, 'GET', '/api/records?action=profile&username=ahmed_electric', null, null);
  ok(r.status === 200 && r.json.records.length === 0 && r.json.confirmedCount === 0,
    'public profile hides pending, count 0');
  r = await call(handler, 'GET', '/api/records?action=board', null, null);
  ok(r.status === 200 && r.json.top.length === 0, 'board empty before any confirmation');

  // real client confirms (token still alive after owner's self-attempt)
  r = await call(handler, 'POST', '/api/records', { action: 'confirm', token }, 'client-token-12345');
  ok(r.status === 200 && r.json.record.status === 'confirmed' &&
     r.json.record.confirmerUsername === 'sami_client', 'client confirmation succeeds');
  // token reuse: same client again, and a second client — both rejected
  r = await call(handler, 'POST', '/api/records', { action: 'confirm', token }, 'client-token-12345');
  ok(r.status === 409 && r.json.error === 'already_confirmed', 'token reuse (same client) -> 409');
  r = await call(handler, 'POST', '/api/records', { action: 'confirm', token }, 'client2-token-1234');
  ok(r.status === 409, 'token reuse (second client) -> 409');

  // profile + board now show exactly the one confirmed record
  r = await call(handler, 'GET', '/api/records?action=profile&username=AHMED_ELECTRIC', null, null);
  ok(r.status === 200 && r.json.records.length === 1 && r.json.confirmedCount === 1,
    'profile shows confirmed only, count 1 (case-insensitive username)');
  r = await call(handler, 'GET', '/api/records?action=board', null, null);
  ok(r.json.top.length === 1 && r.json.top[0].username === 'ahmed_electric' && r.json.top[0].confirmed === 1,
    'board counts confirmed only');
  r = await call(handler, 'GET', '/api/records?action=profile&username=nobody_here', null, null);
  ok(r.status === 404 && r.json.error === 'profile_not_found', 'unknown profile -> 404');
  r = await call(handler, 'GET', '/api/records?action=profile&username=' + encodeURIComponent('../etc'), null, null);
  ok(r.status === 400, 'hostile username -> 400');

  // mine: owner sees own records + server count; stranger sees none of them
  r = await call(handler, 'GET', '/api/records?action=mine', null, 'owner-token-123456');
  ok(r.status === 200 && r.json.records.length === 1 && r.json.confirmedCount === 1 &&
     r.json.profilePath === '/?u=ahmed_electric', 'mine: records + count + profile path');
  r = await call(handler, 'GET', '/api/records?action=mine', null, 'client-token-12345');
  ok(r.status === 200 && r.json.records.length === 0, 'mine: other user sees no foreign records');

  // expiry: new record, jump 15 days, confirm must fail 410
  nowRef.value = NOW;
  r = await call(handler, 'POST', '/api/records', { ...good, title: 'شغل تاني' }, 'owner-token-123456');
  const token2 = r.json.confirmToken;
  ok(r.status === 201, 'second create ok');
  nowRef.value = NOW + 15 * 24 * 60 * 60 * 1000;
  r = await call(handler, 'POST', '/api/records', { action: 'preview', token: token2 }, null);
  ok(r.status === 200 && r.json.expired === true, 'preview reports expired after 14 days');
  r = await call(handler, 'POST', '/api/records', { action: 'confirm', token: token2 }, 'client-token-12345');
  ok(r.status === 410 && r.json.error === 'token_expired', 'expired token confirm -> 410');
  nowRef.value = NOW;
  // unknown action / method
  r = await call(handler, 'POST', '/api/records', { action: 'delete_everything' }, 'owner-token-123456');
  ok(r.status === 400 && r.json.error === 'unknown_action', 'unknown action -> 400');
  r = await call(handler, 'DELETE', '/api/records', null, null);
  ok(r.status === 405, 'DELETE -> 405');

  /* ---------- 503 when Redis env missing (default handler) ---------- */
  const savedEnv = {};
  ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'KV_REST_API_URL', 'KV_REST_API_TOKEN',
   'STORAGE_KV_REST_API_URL', 'STORAGE_KV_REST_API_TOKEN',
   'STORAGE_UPSTASH_REDIS_REST_URL', 'STORAGE_UPSTASH_REDIS_REST_TOKEN']
    .forEach(k => { savedEnv[k] = process.env[k]; delete process.env[k]; });
  r = await call(api, 'GET', '/api/records?action=board', null, null);
  ok(r.status === 503 && r.json.error === 'records_not_configured', 'missing Redis env -> 503');
  Object.keys(savedEnv).forEach(k => { if (savedEnv[k] !== undefined) process.env[k] = savedEnv[k]; });

  /* ---------- static safety checks on the server file ---------- */
  const src = fs.readFileSync(path.join(root, 'api', 'records.js'), 'utf8');
  ok(!/createPayment/.test(src), 'no payment code in api');
  ok(!/console\./.test(src), 'no logging in api (tokens can never be logged)');
  ok(src.includes('https://api.minepi.com/v2'), 'Pi verification via official API');
  ok(/'NX'/.test(src), 'atomic SET NX claim present');
  ok(!/localStorage|sessionStorage/.test(src), 'server stores nothing in browser storage');

  console.log('ALL SERVER TESTS PASSED:', n, 'assertions');
})().catch(e => { console.error('SERVER TEST FAILED:', e.message); process.exit(1); });
