'use strict';
/* Work Record — thin server layer (Vercel function, no dependencies).
   A record created here is confirmed by a REAL client: the client opens a
   one-time link (#k=<token>, hash fragment — never sent to servers/logs),
   signs in with Pi, and the server verifies that Pi identity itself via
   GET https://api.minepi.com/v2/me (Bearer). The owner can never confirm
   their own record (ownerUid === confirmerUid is rejected BEFORE the
   token is claimed, so a self-attempt does not burn the client's link).
   Only a SHA-256 hash of the confirmation token is stored, with a
   14-day expiry; claiming is atomic (SET NX) so a token works once.
   Public profile + leaderboard expose CONFIRMED records/counts only,
   computed on the server — client-sent counts/status are never trusted
   (extra body keys are rejected outright).
   Storage: Upstash Redis REST, same env vars as Merchant Call:
   UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN
   (aliases KV_REST_API_URL / KV_REST_API_TOKEN, STORAGE_* variants).
   Missing env -> 503 records_not_configured.
   Access tokens are used only for the /me check: never stored, never
   logged (this file contains no logging at all). No payments, ever.

   API (all JSON {ok, ...} / {ok:false, error}):
     POST {action:'create', title, skill, date, desc?, client?}  Bearer
          -> {record, confirmToken, confirmPath:'/#k=...', expiresAt}
     POST {action:'preview', token}        (link holder, no auth)
          -> {record summary, ownerUsername, status, expiresAt}
     POST {action:'confirm', token}        Bearer (client, != owner)
          -> {record} | 403 self_confirmation_forbidden
                      | 409 already_confirmed | 410 token_expired
     GET  ?action=mine                     Bearer -> {username, records[]}
     GET  ?action=profile&username=<name>  public, confirmed only
     GET  ?action=board                    public, top 20 by confirmed
*/
const crypto = require('crypto');

const PI_API = 'https://api.minepi.com/v2';
const TOKEN_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
const TOKEN_TTL_SEC = 14 * 24 * 60 * 60;
const LIMITS = { title: 80, desc: 280, skill: 40, client: 60 };
const MAX_RECORDS_PER_USER = 200;
const PROFILE_RECORDS_MAX = 50;
const BOARD_MAX = 20;
const RATE_WINDOW_MS = 60 * 1000;
const rateHits = new Map();

/* ---------------- pure helpers (unit-tested) ---------------- */
function cleanText(v, max, required) {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, ' ')
             .replace(/\s+/g, ' ').trim();
  if (required && !s) return null;
  if (s.length > max) return null;
  return s;
}
function validDate(v, nowMs) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const p = v.split('-').map(Number);
  if (p[0] < 1970 || p[0] > 2100) return null;
  const d = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
  if (d.getUTCFullYear() !== p[0] || d.getUTCMonth() !== p[1] - 1 || d.getUTCDate() !== p[2]) return null;
  // Work cannot be dated in the future (1 day of timezone tolerance).
  if (typeof nowMs === 'number' && d.getTime() > nowMs + 24 * 60 * 60 * 1000) return null;
  return v;
}
function isPlainObject(x) {
  return !!x && typeof x === 'object' && !Array.isArray(x) &&
    (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null);
}
function exactKeys(obj, allowed) {
  return Object.keys(obj).every(k => allowed.indexOf(k) !== -1);
}
/* Strict create-input validation. Any extra key (status, confirmed,
   ownerUid, count, ...) rejects the whole request — the server alone
   decides status and counts. Returns {value} or {error, field}. */
function validateCreateInput(body, nowMs) {
  if (!isPlainObject(body)) return { error: 'invalid_input', field: 'body' };
  if (!exactKeys(body, ['action', 'title', 'skill', 'date', 'desc', 'client'])) {
    return { error: 'invalid_input', field: 'unexpected_key' };
  }
  const title = cleanText(body.title, LIMITS.title, true);
  if (title === null) return { error: 'invalid_input', field: 'title' };
  const skill = cleanText(body.skill, LIMITS.skill, true);
  if (skill === null) return { error: 'invalid_input', field: 'skill' };
  const date = validDate(body.date, nowMs);
  if (!date) return { error: 'invalid_input', field: 'date' };
  const desc = cleanText(body.desc == null ? '' : body.desc, LIMITS.desc, false);
  if (desc === null) return { error: 'invalid_input', field: 'desc' };
  const client = cleanText(body.client == null ? '' : body.client, LIMITS.client, false);
  if (client === null) return { error: 'invalid_input', field: 'client' };
  return { value: { title, skill, date, desc, client } };
}
function sanitizeUsername(raw) {
  const u = String(raw || '').replace(/[^A-Za-z0-9_.\-]/g, '').slice(0, 40);
  return u || 'pioneer';
}
function validUsernameParam(raw) {
  return (typeof raw === 'string' && /^[A-Za-z0-9_.\-]{1,40}$/.test(raw)) ? raw : null;
}
/* Token shape: <recordId>.<secret> — id 16 base64url chars (12 random
   bytes), secret 43 base64url chars (32 random bytes = 256 bits). */
const TOKEN_RE = /^([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{43})$/;
function parseConfirmToken(raw) {
  if (typeof raw !== 'string') return null;
  const m = raw.match(TOKEN_RE);
  return m ? { id: m[1], secret: m[2] } : null;
}
function hashToken(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}
function hashesEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
function isTokenExpired(expiresAtMs, nowMs) {
  return !(Number(expiresAtMs) > nowMs); // missing/garbage expiry = expired
}
/* The confirmation decision, pure: given the stored record and the
   verified confirmer, may this confirmation proceed? Order matters:
   self-confirmation is rejected before any claim, so the real client's
   link stays usable. Returns {ok:true} or {ok:false,status,error}. */
function evaluateConfirmation(record, confirmerUid, nowMs) {
  if (!record || !record.id) return { ok: false, status: 404, error: 'token_not_found' };
  if (record.status === 'confirmed') return { ok: false, status: 409, error: 'already_confirmed' };
  if (isTokenExpired(record.confirmExpiresAt, nowMs)) {
    return { ok: false, status: 410, error: 'token_expired' };
  }
  if (!confirmerUid || record.ownerUid === confirmerUid) {
    return { ok: false, status: 403, error: 'self_confirmation_forbidden' };
  }
  return { ok: true };
}
/* Leaderboard from raw entries [{username, confirmed}]: confirmed only,
   zero/negative/garbage counts dropped, sorted desc, capped. */
function computeLeaderboard(entries, max) {
  const cap = max || BOARD_MAX;
  return (Array.isArray(entries) ? entries : [])
    .map(e => ({ username: sanitizeUsername(e && e.username),
                 confirmed: Math.floor(Number(e && e.confirmed)) || 0 }))
    .filter(e => e.confirmed > 0)
    .sort((a, b) => b.confirmed - a.confirmed || a.username.localeCompare(b.username))
    .slice(0, cap)
    .map((e, i) => ({ rank: i + 1, username: e.username, confirmed: e.confirmed }));
}
function filterConfirmed(records) {
  return (Array.isArray(records) ? records : []).filter(r => r && r.status === 'confirmed');
}
/* What the world may see of a record: never uids, never the token hash. */
function publicRecord(r) {
  const out = {
    id: String(r.id || ''), title: String(r.title || ''), desc: String(r.desc || ''),
    date: String(r.date || ''), skill: String(r.skill || ''), client: String(r.client || ''),
    ownerUsername: sanitizeUsername(r.ownerUsername),
    status: r.status === 'confirmed' ? 'confirmed' : 'pending',
    createdAt: Number(r.createdAt) || 0,
  };
  if (out.status === 'confirmed') {
    out.confirmerUsername = sanitizeUsername(r.confirmerUsername);
    out.confirmedAt = Number(r.confirmedAt) || 0;
  }
  return out;
}
/* Simple per-key rate limit (per serverless instance; documented). */
function rateLimited(key, max, now) {
  const hits = (rateHits.get(key) || []).filter(t => now - t < RATE_WINDOW_MS);
  hits.push(now);
  rateHits.set(key, hits);
  if (rateHits.size > 5000) rateHits.clear();
  return hits.length > max;
}

/* ---------------- transport helpers (Merchant Call pattern) ---------------- */
function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}
function redisConfig() {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || process.env.STORAGE_KV_REST_API_URL || process.env.STORAGE_UPSTASH_REDIS_REST_URL || '';
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || process.env.STORAGE_KV_REST_API_TOKEN || process.env.STORAGE_UPSTASH_REDIS_REST_TOKEN || '';
  if (!/^https:\/\//.test(url) || !token) return null;
  return { url: url.replace(/\/+$/, ''), token };
}
async function fetchJson(url, opts) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const r = await fetch(url, Object.assign({}, opts, { signal: ctrl.signal }));
    let data = null;
    try { data = await r.json(); } catch (e) { /* non-JSON */ }
    return { status: r.status, data };
  } finally { clearTimeout(timer); }
}
async function redisPipeline(cfg, commands) {
  const r = await fetchJson(cfg.url + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + cfg.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands),
  });
  if (r.status !== 200 || !Array.isArray(r.data)) throw new Error('redis_http_' + r.status);
  return r.data.map(item => {
    if (!item || item.error) throw new Error('redis_error');
    return item.result;
  });
}
function bearerToken(req) {
  const auth = String((req.headers && req.headers.authorization) || '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  return (token.length >= 10 && token.length <= 4096) ? token : '';
}
async function verifyPiUserLive(token) {
  const me = await fetchJson(PI_API + '/me', { headers: { Authorization: 'Bearer ' + token } });
  const uid = me.data && typeof me.data.uid === 'string' ? me.data.uid : '';
  if (me.status !== 200 || !uid || uid.length > 128) return null;
  return { uid, username: sanitizeUsername(me.data.username) };
}
function parseBody(req) {
  if (isPlainObject(req.body)) return req.body;
  if (typeof req.body === 'string' && req.body.length <= 8192) {
    try { const o = JSON.parse(req.body); return isPlainObject(o) ? o : null; }
    catch (e) { return null; }
  }
  return null;
}
function parseHash(flat) {
  const out = {};
  if (Array.isArray(flat)) for (let i = 0; i + 1 < flat.length; i += 2) out[flat[i]] = flat[i + 1];
  return out;
}
function clientIp(req) {
  return String((req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim() || 'unknown';
}

/* ---------------- handler (deps injectable for tests) ----------------
   deps.runRedis(commands) -> Promise<results[]>   (Upstash pipeline)
   deps.verifyPiUser(token) -> Promise<{uid,username}|null>
   deps.now() -> ms epoch;  deps.randomBytes(n) -> Buffer          */
function createHandler(deps) {
  const runRedis = deps.runRedis;
  const verifyPiUser = deps.verifyPiUser;
  const nowFn = deps.now || (() => Date.now());
  const randomBytes = deps.randomBytes || (n => crypto.randomBytes(n));

  async function requireUser(req, res) {
    const token = bearerToken(req);
    if (!token) { send(res, 401, { ok: false, error: 'missing_token' }); return null; }
    let user;
    try { user = await verifyPiUser(token); }
    catch (e) { send(res, 502, { ok: false, error: 'pi_unreachable' }); return null; }
    if (!user || !user.uid) { send(res, 401, { ok: false, error: 'invalid_token' }); return null; }
    return { uid: String(user.uid), username: sanitizeUsername(user.username) };
  }
  async function loadRecord(id) {
    const [flat] = await runRedis([['HGETALL', 'wr:rec:' + id]]);
    const h = parseHash(flat);
    return h.id ? h : null;
  }
  /* Resolve a presented token to its record, checking the stored hash.
     Returns {record} or {status,error}. The token index maps
     sha256(token) -> recordId and expires with the token. */
  async function recordForToken(rawToken) {
    const parsed = parseConfirmToken(rawToken);
    if (!parsed) return { status: 400, error: 'invalid_token_format' };
    const hash = hashToken(rawToken);
    const [indexedId] = await runRedis([['GET', 'wr:tok:' + hash]]);
    if (!indexedId || String(indexedId) !== parsed.id) {
      return { status: 404, error: 'token_not_found' };
    }
    const record = await loadRecord(parsed.id);
    if (!record || !hashesEqual(String(record.confirmTokenHash || ''), hash)) {
      return { status: 404, error: 'token_not_found' };
    }
    return { record };
  }

  async function handleCreate(req, res, body) {
    const now = nowFn();
    if (rateLimited('ip:' + clientIp(req), 20, now)) {
      return send(res, 429, { ok: false, error: 'rate_limited' });
    }
    const v = validateCreateInput(body, now);
    if (!v.value) return send(res, 400, { ok: false, error: v.error, field: v.field });
    const user = await requireUser(req, res);
    if (!user) return;
    if (rateLimited('create:' + user.uid, 10, now)) {
      return send(res, 429, { ok: false, error: 'rate_limited' });
    }
    try {
      const [count] = await runRedis([['ZCARD', 'wr:mine:' + user.uid]]);
      if (Number(count) >= MAX_RECORDS_PER_USER) {
        return send(res, 409, { ok: false, error: 'record_limit_reached' });
      }
      const id = randomBytes(12).toString('base64url');
      const secret = randomBytes(32).toString('base64url');
      const token = id + '.' + secret;
      const expiresAt = now + TOKEN_TTL_MS;
      const record = {
        id, ownerUid: user.uid, ownerUsername: user.username,
        title: v.value.title, desc: v.value.desc, date: v.value.date,
        skill: v.value.skill, client: v.value.client,
        status: 'pending', createdAt: String(now),
        confirmTokenHash: hashToken(token), confirmExpiresAt: String(expiresAt),
      };
      const fields = [];
      Object.keys(record).forEach(k => { fields.push(k, record[k]); });
      await runRedis([
        ['HMSET', 'wr:rec:' + id].concat(fields),
        ['SET', 'wr:tok:' + record.confirmTokenHash, id, 'EX', String(TOKEN_TTL_SEC)],
        ['ZADD', 'wr:mine:' + user.uid, String(now), id],
        ['HSET', 'wr:profile:' + user.uid, 'username', user.username],
        ['SET', 'wr:username:' + user.username.toLowerCase(), user.uid],
      ]);
      return send(res, 201, {
        ok: true, record: publicRecord(record),
        confirmToken: token, confirmPath: '/#k=' + token, expiresAt,
      });
    } catch (e) { return send(res, 502, { ok: false, error: 'records_unavailable' }); }
  }

  async function handlePreview(req, res, body) {
    const now = nowFn();
    if (rateLimited('ip:' + clientIp(req), 30, now)) {
      return send(res, 429, { ok: false, error: 'rate_limited' });
    }
    if (!exactKeys(body, ['action', 'token'])) {
      return send(res, 400, { ok: false, error: 'invalid_input', field: 'unexpected_key' });
    }
    try {
      const found = await recordForToken(body.token);
      if (!found.record) return send(res, found.status, { ok: false, error: found.error });
      const r = found.record;
      return send(res, 200, {
        ok: true, record: publicRecord(r),
        expiresAt: Number(r.confirmExpiresAt) || 0,
        expired: isTokenExpired(r.confirmExpiresAt, now),
      });
    } catch (e) { return send(res, 502, { ok: false, error: 'records_unavailable' }); }
  }

  async function handleConfirm(req, res, body) {
    const now = nowFn();
    if (rateLimited('ip:' + clientIp(req), 20, now)) {
      return send(res, 429, { ok: false, error: 'rate_limited' });
    }
    if (!exactKeys(body, ['action', 'token'])) {
      return send(res, 400, { ok: false, error: 'invalid_input', field: 'unexpected_key' });
    }
    const user = await requireUser(req, res);
    if (!user) return;
    if (rateLimited('confirm:' + user.uid, 10, now)) {
      return send(res, 429, { ok: false, error: 'rate_limited' });
    }
    try {
      const found = await recordForToken(body.token);
      if (!found.record) return send(res, found.status, { ok: false, error: found.error });
      const record = found.record;
      // Self / expired / already-confirmed are decided BEFORE claiming,
      // so a rejected attempt never burns the real client's link.
      const verdict = evaluateConfirmation(record, user.uid, now);
      if (!verdict.ok) return send(res, verdict.status, { ok: false, error: verdict.error });

      // Atomic one-time claim: exactly one confirmer can win, ever.
      const [claimed] = await runRedis([
        ['SET', 'wr:claim:' + record.id, user.uid, 'NX', 'EX', String(TOKEN_TTL_SEC)],
      ]);
      if (claimed !== 'OK') {
        // Resume-after-crash: if WE hold the claim but the record is
        // still pending, finish the write; anyone else is too late.
        const [holder] = await runRedis([['GET', 'wr:claim:' + record.id]]);
        if (String(holder || '') !== user.uid) {
          return send(res, 409, { ok: false, error: 'already_confirmed' });
        }
        const fresh = await loadRecord(record.id);
        if (!fresh || fresh.status === 'confirmed') {
          return send(res, 409, { ok: false, error: 'already_confirmed' });
        }
      }
      const updated = Object.assign({}, record, {
        status: 'confirmed', confirmerUid: user.uid,
        confirmerUsername: user.username, confirmedAt: String(now),
      });
      await runRedis([
        ['HMSET', 'wr:rec:' + record.id,
          'status', 'confirmed', 'confirmerUid', user.uid,
          'confirmerUsername', user.username, 'confirmedAt', String(now)],
        // Server-computed counts only: +1 confirmed for the owner.
        ['ZINCRBY', 'wr:board', '1', record.ownerUid],
        ['HSET', 'wr:profile:' + record.ownerUid, 'username', sanitizeUsername(record.ownerUsername)],
        ['HINCRBY', 'wr:profile:' + record.ownerUid, 'confirmed', '1'],
        ['HSET', 'wr:profile:' + user.uid, 'username', user.username],
        ['SET', 'wr:username:' + user.username.toLowerCase(), user.uid],
      ]);
      return send(res, 200, { ok: true, record: publicRecord(updated) });
    } catch (e) { return send(res, 502, { ok: false, error: 'records_unavailable' }); }
  }

  async function handleMine(req, res) {
    const now = nowFn();
    if (rateLimited('ip:' + clientIp(req), 30, now)) {
      return send(res, 429, { ok: false, error: 'rate_limited' });
    }
    const user = await requireUser(req, res);
    if (!user) return;
    try {
      const [ids] = await runRedis([
        ['ZREVRANGE', 'wr:mine:' + user.uid, '0', String(MAX_RECORDS_PER_USER - 1)],
      ]);
      const list = Array.isArray(ids) ? ids.map(String) : [];
      let records = [];
      if (list.length) {
        const hashes = await runRedis(list.map(id => ['HGETALL', 'wr:rec:' + id]));
        records = hashes.map(parseHash).filter(h => h.id).map(publicRecord);
      }
      const confirmedCount = filterConfirmed(records).length;
      return send(res, 200, {
        ok: true, username: user.username, records,
        confirmedCount, profilePath: '/?u=' + encodeURIComponent(user.username),
      });
    } catch (e) { return send(res, 502, { ok: false, error: 'records_unavailable' }); }
  }

  async function handleProfile(req, res, usernameRaw) {
    const now = nowFn();
    if (rateLimited('ip:' + clientIp(req), 60, now)) {
      return send(res, 429, { ok: false, error: 'rate_limited' });
    }
    const username = validUsernameParam(usernameRaw);
    if (!username) return send(res, 400, { ok: false, error: 'invalid_input', field: 'username' });
    try {
      const [uid] = await runRedis([['GET', 'wr:username:' + username.toLowerCase()]]);
      if (!uid) return send(res, 404, { ok: false, error: 'profile_not_found' });
      const [ids, score, profileFlat] = await runRedis([
        ['ZREVRANGE', 'wr:mine:' + uid, '0', String(MAX_RECORDS_PER_USER - 1)],
        ['ZSCORE', 'wr:board', String(uid)],
        ['HGETALL', 'wr:profile:' + uid],
      ]);
      const list = Array.isArray(ids) ? ids.map(String) : [];
      let confirmed = [];
      if (list.length) {
        const hashes = await runRedis(list.map(id => ['HGETALL', 'wr:rec:' + id]));
        confirmed = filterConfirmed(hashes.map(parseHash).filter(h => h.id))
          .sort((a, b) => (Number(b.confirmedAt) || 0) - (Number(a.confirmedAt) || 0))
          .slice(0, PROFILE_RECORDS_MAX)
          .map(publicRecord);
      }
      const profile = parseHash(profileFlat);
      return send(res, 200, {
        ok: true,
        username: sanitizeUsername(profile.username || username),
        confirmedCount: Math.floor(Number(score)) || 0, // server count
        records: confirmed, // confirmed only, pending never exposed
      });
    } catch (e) { return send(res, 502, { ok: false, error: 'records_unavailable' }); }
  }

  async function handleBoard(req, res) {
    const now = nowFn();
    if (rateLimited('ip:' + clientIp(req), 60, now)) {
      return send(res, 429, { ok: false, error: 'rate_limited' });
    }
    try {
      const [flat] = await runRedis([['ZREVRANGE', 'wr:board', '0', '49', 'WITHSCORES']]);
      const entries = [];
      if (Array.isArray(flat)) {
        for (let i = 0; i + 1 < flat.length; i += 2) {
          entries.push({ uid: String(flat[i]), confirmed: Number(flat[i + 1]) || 0 });
        }
      }
      let rows = [];
      if (entries.length) {
        const hashes = await runRedis(entries.map(e => ['HGETALL', 'wr:profile:' + e.uid]));
        rows = entries.map((e, i) => ({
          username: parseHash(hashes[i]).username, confirmed: e.confirmed,
        }));
      }
      return send(res, 200, { ok: true, top: computeLeaderboard(rows, BOARD_MAX) });
    } catch (e) { return send(res, 502, { ok: false, error: 'records_unavailable' }); }
  }

  return async function handler(req, res) {
    const url = new URL(req.url || '/', 'http://localhost');
    if (req.method === 'GET') {
      const action = url.searchParams.get('action') || '';
      if (action === 'mine') return handleMine(req, res);
      if (action === 'profile') return handleProfile(req, res, url.searchParams.get('username') || '');
      if (action === 'board') return handleBoard(req, res);
      return send(res, 400, { ok: false, error: 'unknown_action' });
    }
    if (req.method === 'POST') {
      const body = parseBody(req);
      if (!body || typeof body.action !== 'string') {
        return send(res, 400, { ok: false, error: 'invalid_input', field: 'action' });
      }
      if (body.action === 'create') return handleCreate(req, res, body);
      if (body.action === 'preview') return handlePreview(req, res, body);
      if (body.action === 'confirm') return handleConfirm(req, res, body);
      return send(res, 400, { ok: false, error: 'unknown_action' });
    }
    return send(res, 405, { ok: false, error: 'method_not_allowed' });
  };
}

async function handler(req, res) {
  const cfg = redisConfig();
  if (!cfg) return send(res, 503, { ok: false, error: 'records_not_configured' });
  const inner = createHandler({
    runRedis: commands => redisPipeline(cfg, commands),
    verifyPiUser: verifyPiUserLive,
  });
  return inner(req, res);
}

module.exports = handler;
module.exports._createHandler = createHandler;
module.exports._internals = {
  cleanText, validDate, validateCreateInput, sanitizeUsername,
  validUsernameParam, parseConfirmToken, hashToken, hashesEqual,
  isTokenExpired, evaluateConfirmation, computeLeaderboard,
  filterConfirmed, publicRecord, rateLimited, redisConfig, parseHash,
  TOKEN_TTL_MS, _reset() { rateHits.clear(); },
};
