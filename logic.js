/* Work Record pure logic (browser + Node tests). No network, no payments.
   Static-only: records live in the owner's localStorage; confirmation and
   summary links carry small JSON payloads in the URL hash (base64url).
   A confirmation is the client's own statement via the link — it is NOT
   server verification and NOT official documentation. */
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; }
  root.WorkRecordLogic = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var LIMITS = {
    title: 80, desc: 280, skill: 40, client: 60, owner: 60, by: 60,
    id: 32, records: 200, summaryItems: 30,
    reqPayload: 4000, confPayload: 2000, sumPayload: 14000
  };
  var ID_RE = /^[A-Za-z0-9_-]{6,32}$/;
  var DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  function isPlainObject(x) {
    return !!x && typeof x === 'object' && !Array.isArray(x) &&
      (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null);
  }
  function cleanText(v, max, required) {
    if (typeof v !== 'string') return null;
    // strip control chars (incl. bidi overrides / zero-width tricks), collapse ws
    var s = v.replace(/[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, ' ')
             .replace(/\s+/g, ' ').trim();
    if (required && !s) return null;
    if (s.length > max) return null;
    return s;
  }
  function validDate(v) {
    if (typeof v !== 'string' || !DATE_RE.test(v)) return null;
    var p = v.split('-').map(Number);
    if (p[0] < 1970 || p[0] > 2100) return null;
    var d = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
    return (d.getUTCFullYear() === p[0] && d.getUTCMonth() === p[1] - 1 && d.getUTCDate() === p[2]) ? v : null;
  }
  function validId(v) { return (typeof v === 'string' && ID_RE.test(v)) ? v : null; }
  function exactKeys(obj, allowed) {
    return Object.keys(obj).every(function (k) { return allowed.indexOf(k) !== -1; });
  }
  // small non-crypto fingerprint binding a confirmation to one record's content
  function fingerprint(rec) {
    var s = rec.id + '|' + rec.title + '|' + rec.date + '|' + rec.skill;
    var h1 = 0x811c9dc5, h2 = 0x01000193;
    for (var i = 0; i < s.length; i++) {
      h1 = Math.imul(h1 ^ s.charCodeAt(i), 0x01000193) >>> 0;
      h2 = Math.imul(h2 + s.charCodeAt(i), 31) >>> 0;
    }
    return h1.toString(36) + '-' + h2.toString(36);
  }

  /* ---- record schema ---- */
  function sanitizeRecord(raw) {
    if (!isPlainObject(raw)) return null;
    if (!exactKeys(raw, ['id', 'title', 'desc', 'date', 'skill', 'client', 'example', 'confirmed'])) return null;
    var id = validId(raw.id), title = cleanText(raw.title, LIMITS.title, true),
        desc = cleanText(raw.desc == null ? '' : raw.desc, LIMITS.desc, false),
        date = validDate(raw.date), skill = cleanText(raw.skill, LIMITS.skill, true),
        client = cleanText(raw.client == null ? '' : raw.client, LIMITS.client, false);
    if (!id || title === null || desc === null || !date || skill === null || client === null) return null;
    var rec = { id: id, title: title, desc: desc, date: date, skill: skill, client: client,
                example: raw.example === true, confirmed: null };
    if (raw.confirmed != null) {
      var c = sanitizeConfirmation(raw.confirmed);
      if (!c) return null;
      rec.confirmed = c;
    }
    return rec;
  }
  function sanitizeConfirmation(raw) {
    if (!isPlainObject(raw)) return null;
    if (!exactKeys(raw, ['by', 'at', 'pi'])) return null;
    var by = cleanText(raw.by, LIMITS.by, true), at = validDate(raw.at);
    if (by === null || !at) return null;
    var out = { by: by, at: at };
    if (raw.pi != null) {
      var pi = cleanText(raw.pi, 40, false);
      if (pi === null || !/^[A-Za-z0-9_.-]*$/.test(pi)) return null;
      if (pi) out.pi = pi;
    }
    return out;
  }
  function sanitizeState(raw, validLangs) {
    var state = { lang: 'ar', owner: '', seeded: false, records: [] };
    if (!isPlainObject(raw)) return state;
    var ok = Array.isArray(validLangs) && validLangs.length ? validLangs : ['ar', 'en'];
    if (typeof raw.lang === 'string' && ok.indexOf(raw.lang) !== -1) state.lang = raw.lang;
    var owner = cleanText(raw.owner == null ? '' : raw.owner, LIMITS.owner, false);
    if (owner !== null) state.owner = owner;
    state.seeded = raw.seeded === true;
    if (Array.isArray(raw.records)) {
      var seen = {};
      raw.records.slice(0, LIMITS.records).forEach(function (r) {
        var rec = sanitizeRecord(r);
        if (rec && !seen[rec.id]) { seen[rec.id] = 1; state.records.push(rec); }
      });
    }
    return state;
  }
  function newId(rand) {
    var alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    var s = '';
    for (var i = 0; i < 12; i++) s += alphabet[Math.floor((rand ? rand() : Math.random()) * alphabet.length)];
    return s;
  }
  function stats(records) {
    var confirmed = 0, skills = {};
    records.forEach(function (r) {
      if (r.example) return;
      if (r.confirmed) confirmed++;
      skills[r.skill.toLowerCase()] = 1;
    });
    return { total: records.filter(function (r) { return !r.example; }).length,
             confirmed: confirmed, skills: Object.keys(skills).length };
  }

  /* ---- base64url payload codec (UTF-8 safe) ---- */
  function encodePayload(obj) {
    var json = JSON.stringify(obj);
    var bytes = new TextEncoder().encode(json);
    var bin = '';
    bytes.forEach(function (b) { bin += String.fromCharCode(b); });
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function decodePayload(str, maxLen) {
    if (typeof str !== 'string' || !str || str.length > maxLen) return null;
    if (!/^[A-Za-z0-9_-]+$/.test(str)) return null;
    try {
      var b64 = str.replace(/-/g, '+').replace(/_/g, '/');
      while (b64.length % 4) b64 += '=';
      var bin = atob(b64);
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      var obj = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      return isPlainObject(obj) ? obj : null;
    } catch (e) { return null; }
  }

  /* ---- confirmation request link (owner -> client) ---- */
  function makeRequest(record, owner) {
    var rec = sanitizeRecord(record);
    if (!rec || rec.example) return null;
    var o = cleanText(owner == null ? '' : owner, LIMITS.owner, false);
    if (o === null) return null;
    return encodePayload({ v: 1, t: 'req', id: rec.id, fp: fingerprint(rec), owner: o,
      title: rec.title, desc: rec.desc, date: rec.date, skill: rec.skill, client: rec.client });
  }
  function parseRequest(payload) {
    var o = decodePayload(payload, LIMITS.reqPayload);
    if (!o || o.v !== 1 || o.t !== 'req') return null;
    if (!exactKeys(o, ['v', 't', 'id', 'fp', 'owner', 'title', 'desc', 'date', 'skill', 'client'])) return null;
    var rec = sanitizeRecord({ id: o.id, title: o.title, desc: o.desc, date: o.date,
      skill: o.skill, client: o.client, example: false, confirmed: null });
    var owner = cleanText(o.owner == null ? '' : o.owner, LIMITS.owner, false);
    if (!rec || owner === null) return null;
    if (o.fp !== fingerprint(rec)) return null; // tampered content
    return { record: rec, owner: owner, fp: o.fp };
  }

  /* ---- confirmation code/link (client -> owner) ---- */
  function makeConfirmation(req, by, atDate, piUser) {
    if (!req || !req.record) return null;
    var c = sanitizeConfirmation({ by: by, at: atDate, pi: piUser || undefined });
    if (!c) return null;
    var obj = { v: 1, t: 'conf', id: req.record.id, fp: req.fp, by: c.by, at: c.at };
    if (c.pi) obj.pi = c.pi;
    return encodePayload(obj);
  }
  function parseConfirmation(payload) {
    var o = decodePayload(payload, LIMITS.confPayload);
    if (!o || o.v !== 1 || o.t !== 'conf') return null;
    if (!exactKeys(o, ['v', 't', 'id', 'fp', 'by', 'at', 'pi'])) return null;
    var id = validId(o.id);
    var c = sanitizeConfirmation({ by: o.by, at: o.at, pi: o.pi });
    if (!id || !c || typeof o.fp !== 'string' || !/^[a-z0-9-]{3,24}$/.test(o.fp)) return null;
    return { id: id, fp: o.fp, by: c.by, at: c.at, pi: c.pi || null };
  }
  // returns {status:'ok'|'bad'|'mismatch'|'already', records} — never mutates input
  function applyConfirmation(records, payload) {
    var conf = parseConfirmation(extractPayload(payload, 'i'));
    if (!conf) return { status: 'bad', records: records };
    var idx = -1;
    records.forEach(function (r, i) { if (r.id === conf.id) idx = i; });
    if (idx === -1) return { status: 'mismatch', records: records };
    var rec = records[idx];
    if (rec.example || fingerprint(rec) !== conf.fp) return { status: 'mismatch', records: records };
    if (rec.confirmed) return { status: 'already', records: records };
    var next = records.slice();
    var updated = sanitizeRecord(JSON.parse(JSON.stringify(rec)));
    updated.confirmed = { by: conf.by, at: conf.at };
    if (conf.pi) updated.confirmed.pi = conf.pi;
    next[idx] = updated;
    return { status: 'ok', records: next };
  }

  /* ---- experience summary link (owner -> anyone) ---- */
  function makeSummary(records, owner) {
    var o = cleanText(owner == null ? '' : owner, LIMITS.owner, false);
    if (o === null) return null;
    var items = records.filter(function (r) { return !r.example && r.confirmed; })
      .slice(0, LIMITS.summaryItems).map(function (r) {
        return { title: r.title, desc: r.desc, date: r.date, skill: r.skill,
                 client: r.client, by: r.confirmed.by, at: r.confirmed.at };
      });
    if (!items.length) return null;
    var payload = encodePayload({ v: 1, t: 'sum', owner: o, items: items });
    return payload.length <= LIMITS.sumPayload ? payload : null;
  }
  function parseSummary(payload) {
    var o = decodePayload(payload, LIMITS.sumPayload);
    if (!o || o.v !== 1 || o.t !== 'sum') return null;
    if (!exactKeys(o, ['v', 't', 'owner', 'items'])) return null;
    var owner = cleanText(o.owner == null ? '' : o.owner, LIMITS.owner, false);
    if (owner === null || !Array.isArray(o.items) || !o.items.length || o.items.length > LIMITS.summaryItems) return null;
    var items = [];
    for (var i = 0; i < o.items.length; i++) {
      var it = o.items[i];
      if (!isPlainObject(it) || !exactKeys(it, ['title', 'desc', 'date', 'skill', 'client', 'by', 'at'])) return null;
      var title = cleanText(it.title, LIMITS.title, true),
          desc = cleanText(it.desc == null ? '' : it.desc, LIMITS.desc, false),
          date = validDate(it.date), skill = cleanText(it.skill, LIMITS.skill, true),
          client = cleanText(it.client == null ? '' : it.client, LIMITS.client, false),
          by = cleanText(it.by, LIMITS.by, true), at = validDate(it.at);
      if (title === null || desc === null || !date || skill === null || client === null || by === null || !at) return null;
      items.push({ title: title, desc: desc, date: date, skill: skill, client: client, by: by, at: at });
    }
    return { owner: owner, items: items };
  }

  // Accept a full URL, a "#c=..."/"#i=..."/"#s=..." fragment, or a bare payload.
  function extractPayload(input, kind) {
    if (typeof input !== 'string') return null;
    var s = input.trim();
    if (!s || s.length > LIMITS.sumPayload + 500) return null;
    var m = s.match(new RegExp('[#&]' + kind + '=([A-Za-z0-9_-]+)'));
    if (m) return m[1];
    if (/^[A-Za-z0-9_-]+$/.test(s)) return s;
    return null;
  }

  return { LIMITS: LIMITS, cleanText: cleanText, validDate: validDate, validId: validId,
    fingerprint: fingerprint, sanitizeRecord: sanitizeRecord, sanitizeConfirmation: sanitizeConfirmation,
    sanitizeState: sanitizeState, newId: newId, stats: stats,
    encodePayload: encodePayload, decodePayload: decodePayload,
    makeRequest: makeRequest, parseRequest: parseRequest,
    makeConfirmation: makeConfirmation, parseConfirmation: parseConfirmation,
    applyConfirmation: applyConfirmation, makeSummary: makeSummary, parseSummary: parseSummary,
    extractPayload: extractPayload };
});
