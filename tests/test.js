'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const L = require(path.join(root, 'logic.js'));
const LANGS = require(path.join(root, 'langs.js'));
let n = 0; const ok = (c, m) => { assert(c, m); n++; };

const rec = { id: 'abc123XYZ_-9', title: 'صلّحت إضاءة المحل', desc: 'غيّرت الكشافات',
  date: '2026-12-20', skill: 'كهرباء', client: 'سوبر ماركت النور', example: false, confirmed: null };

// --- record schema ---
ok(L.sanitizeRecord(rec).title === rec.title, 'valid record passes');
ok(L.sanitizeRecord({ ...rec, title: '' }) === null, 'empty title rejected');
ok(L.sanitizeRecord({ ...rec, title: 'x'.repeat(81) }) === null, 'overlong title rejected');
ok(L.sanitizeRecord({ ...rec, desc: 'x'.repeat(281) }) === null, 'overlong desc rejected');
ok(L.sanitizeRecord({ ...rec, date: '2026-02-30' }) === null, 'impossible date rejected');
ok(L.sanitizeRecord({ ...rec, date: '20/12/2026' }) === null, 'wrong date format rejected');
ok(L.sanitizeRecord({ ...rec, id: 'a b!' }) === null, 'bad id rejected');
ok(L.sanitizeRecord({ ...rec, evil: '<script>' }) === null, 'extra key rejected');
ok(L.sanitizeRecord({ ...rec, title: 42 }) === null, 'non-string title rejected');
ok(L.sanitizeRecord(null) === null && L.sanitizeRecord('x') === null && L.sanitizeRecord([]) === null, 'non-objects rejected');
ok(L.sanitizeRecord({ ...rec, title: 'a\u202E b\u0007 c' }).title === 'a b c', 'bidi/control chars stripped');
ok(L.sanitizeRecord({ ...rec, confirmed: { by: 'سامي', at: '2026-12-21' } }).confirmed.by === 'سامي', 'confirmation kept');
ok(L.sanitizeRecord({ ...rec, confirmed: { by: 'سامي', at: 'bad' } }) === null, 'bad confirmation date rejected');
ok(L.sanitizeRecord({ ...rec, confirmed: { by: 'سامي', at: '2026-12-21', admin: true } }) === null, 'confirmation extra key rejected');
ok(/^[A-Za-z0-9]{12}$/.test(L.newId()), 'newId shape');

// --- state sanitize (hostile localStorage) ---
const dirty = L.sanitizeState({ lang: 'xx', owner: 'أحمد', seeded: true, records: [
  rec, rec, { id: 'bad id' }, 'junk', { ...rec, id: 'other12345', title: '' }] }, ['ar', 'en', 'fa']);
ok(dirty.lang === 'ar', 'lang sanitized');
ok(dirty.records.length === 1, 'records deduped+filtered: ' + dirty.records.length);
ok(L.sanitizeState({ lang: 'fa', records: [] }, ['ar', 'en', 'fa']).lang === 'fa', 'valid lang kept');
ok(L.sanitizeState(null).records.length === 0, 'null state safe');
const st = L.stats([rec, { ...rec, id: 'x1234567', confirmed: { by: 'a', at: '2026-12-21' } },
  { ...rec, id: 'example1', example: true, skill: 'سباكة' }]);
ok(st.total === 2 && st.confirmed === 1 && st.skills === 1, 'stats exclude examples');

// --- confirmation request round-trip ---
const reqPayload = L.makeRequest(rec, 'أحمد الكهربائي');
ok(typeof reqPayload === 'string' && /^[A-Za-z0-9_-]+$/.test(reqPayload), 'request payload is base64url');
const req = L.parseRequest(reqPayload);
ok(req && req.record.title === rec.title && req.owner === 'أحمد الكهربائي', 'request round-trip (UTF-8)');
ok(L.makeRequest({ ...rec, example: true }, 'x') === null, 'examples cannot request confirmation');
// tamper: change title inside payload -> fingerprint mismatch
const tamperedObj = L.decodePayload(reqPayload, 4000); tamperedObj.title = 'شغل مزيف';
ok(L.parseRequest(L.encodePayload(tamperedObj)) === null, 'tampered request rejected (fingerprint)');
const extraObj = L.decodePayload(reqPayload, 4000); extraObj.admin = true;
ok(L.parseRequest(L.encodePayload(extraObj)) === null, 'request extra key rejected');
ok(L.parseRequest('!!!not-base64!!!') === null, 'garbage payload rejected');
ok(L.parseRequest('A'.repeat(5000)) === null, 'oversized payload rejected');
ok(L.parseRequest(L.encodePayload({ v: 2, t: 'req' })) === null, 'wrong version rejected');
ok(L.parseRequest(L.encodePayload({ v: 1, t: 'sum', owner: '', items: [] })) === null, 'wrong type rejected');

// --- confirmation code + import ---
const confPayload = L.makeConfirmation(req, 'أستاذ سامي', '2026-12-21', 'sami_pi');
ok(confPayload && L.parseConfirmation(confPayload).by === 'أستاذ سامي', 'confirmation round-trip');
ok(L.makeConfirmation(req, '   ', '2026-12-21') === null, 'empty confirmer name rejected');
ok(L.makeConfirmation(req, 'سامي', '2026-13-01') === null, 'bad confirmation date rejected');
const applied = L.applyConfirmation([rec], 'https://example.com/app#i=' + confPayload);
ok(applied.status === 'ok' && applied.records[0].confirmed.by === 'أستاذ سامي'
   && applied.records[0].confirmed.pi === 'sami_pi', 'import from full URL applies');
ok(rec.confirmed === null, 'applyConfirmation does not mutate input');
ok(L.applyConfirmation(applied.records, confPayload).status === 'already', 'double import -> already');
ok(L.applyConfirmation([{ ...rec, id: 'different1' }], confPayload).status === 'mismatch', 'unknown id -> mismatch');
ok(L.applyConfirmation([{ ...rec, title: 'عنوان مختلف' }], confPayload).status === 'mismatch', 'edited record -> fingerprint mismatch');
ok(L.applyConfirmation([rec], 'garbage!!').status === 'bad', 'garbage import -> bad');
ok(L.applyConfirmation([rec], '').status === 'bad', 'empty import -> bad');
const confExtra = L.decodePayload(confPayload, 2000); confExtra.role = 'admin';
ok(L.applyConfirmation([rec], L.encodePayload(confExtra)).status === 'bad', 'confirmation extra key -> bad');
const confXss = L.makeConfirmation(req, '<img src=x onerror=alert(1)>', '2026-12-21');
const xssApplied = L.applyConfirmation([rec], confXss);
ok(xssApplied.status === 'ok' && xssApplied.records[0].confirmed.by.includes('<img'), 'hostile name stored as plain text (rendered via textContent)');

// --- summary round-trip ---
const confirmedRec = applied.records[0];
const sumPayload = L.makeSummary([confirmedRec, { ...rec, id: 'pending123' },
  { ...rec, id: 'example1', example: true, confirmed: { by: 'x', at: '2026-12-21' } }], 'أحمد الكهربائي');
const sum = L.parseSummary(sumPayload);
ok(sum && sum.owner === 'أحمد الكهربائي' && sum.items.length === 1, 'summary: confirmed only, examples excluded');
ok(sum.items[0].by === 'أستاذ سامي' && sum.items[0].title === rec.title, 'summary item content');
ok(L.makeSummary([rec], 'أحمد') === null, 'summary needs a confirmed job');
const sumBad = L.decodePayload(sumPayload, 14000); sumBad.items[0].title = 'x'.repeat(200);
ok(L.parseSummary(L.encodePayload(sumBad)) === null, 'summary overlong item rejected');
const sumMany = { v: 1, t: 'sum', owner: '', items: Array.from({ length: 31 }, () => sum.items[0]) };
ok(L.parseSummary(L.encodePayload(sumMany)) === null, 'summary >30 items rejected');
ok(L.parseSummary('AAAA') === null, 'summary garbage rejected');

// --- extractPayload ---
ok(L.extractPayload('https://x.app/#c=abc-DEF_123', 'c') === 'abc-DEF_123', 'extract from URL');
ok(L.extractPayload('abc-DEF_123', 'i') === 'abc-DEF_123', 'bare payload accepted');
ok(L.extractPayload('https://x.app/#s=abc', 'c') === null, 'wrong kind not extracted from URL');

// --- 51 Pi languages: metadata + lazy files + key completeness ---
const EXPECTED_CODES = ['ar','fa','af','id','ms','ca','cs','da','de','et','en','es','fil','fr','hr','it','ku','lv','lt','hu','nl','no','pl','pt','ru','ro','sq','sl','sk','fi','sv','sw','vi','tr','ur','el','bg','mk','sr','uk','ka','he','ne','hi','bn','ml','th','ko','ja','zh-CN','zh-TW'];
ok(LANGS.length === 51, 'exactly 51 languages');
ok(JSON.stringify(LANGS.map(x => x[0])) === JSON.stringify(EXPECTED_CODES), 'language codes match Pi list/order');
const rtl = LANGS.filter(x => x[2] === 'rtl').map(x => x[0]).sort();
ok(JSON.stringify(rtl) === JSON.stringify(['ar','fa','he','ku','ur']), 'RTL set = ar,fa,ku,ur,he');
LANGS.forEach(([code, name, dir]) => ok(name.trim() && (dir === 'rtl' || dir === 'ltr'), 'meta ' + code));

const enSource = JSON.parse(fs.readFileSync(path.join(root, 'tools', 'ui_en.json'), 'utf8'));
const UI_KEYS = Object.keys(enSource);
ok(UI_KEYS.length >= 55, 'UI key count ' + UI_KEYS.length);
const sandbox = { WORK_RECORD_STRINGS: {} };
vm.createContext(sandbox);
let totalLangBytes = 0;
EXPECTED_CODES.forEach(code => {
  const file = path.join(root, 'langs', code + '.js');
  ok(fs.existsSync(file), 'lang file exists ' + code);
  const src = fs.readFileSync(file, 'utf8');
  totalLangBytes += Buffer.byteLength(src);
  ok(Buffer.byteLength(src) < 30000, 'lang file small (lazy) ' + code + ' ' + Buffer.byteLength(src));
  vm.runInContext(src, sandbox);
  const ui = sandbox.WORK_RECORD_STRINGS[code] || {};
  UI_KEYS.forEach(k => ok(typeof ui[k] === 'string' && ui[k].trim().length > 0, `ui key ${code}.${k}`));
  ok(ui.confirmIntro.includes('{owner}') && ui.confirmDone.includes('{owner}'), '{owner} placeholder ' + code);
});
['fa','de','ja','zh-CN','ur','he','sw','ka'].forEach(code => {
  ok(sandbox.WORK_RECORD_STRINGS[code].honesty !== enSource.honesty, 'honesty localized ' + code);
  ok(sandbox.WORK_RECORD_STRINGS[code].addTitle !== enSource.addTitle, 'addTitle localized ' + code);
});
ok(sandbox.WORK_RECORD_STRINGS.ar.honesty.includes('مش تحقق من خادم'), 'ar honesty disclosure');
ok(enSource.honesty.includes('not verified by a server'), 'en honesty disclosure');

// --- security / honesty static checks ---
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
const logic = fs.readFileSync(path.join(root, 'logic.js'), 'utf8');
const all = html + app + logic;
ok(!/createPayment/.test(all), 'NO Pi payment code anywhere');
// Server layer: the Pi access token exists in memory only and is sent
// only to our own /api/records for server-side verification — never to
// any storage and never logged. (Detailed server tests: server.test.js)
ok(/piAccessToken = String\(auth\.accessToken\)/.test(app), 'access token kept in memory variable only');
ok(!/(localStorage|sessionStorage)\.setItem\([^)]*[Tt]oken/.test(app), 'access token never stored');
ok(!/console\./.test(app), 'no logging in app (token can never be logged)');
ok(app.includes("fetch('/api/records'"), 'server calls go to own /api/records only');
ok(!/\.innerHTML/.test(app), 'server data also rendered via textContent only');
ok(/Pi\.authenticate\(\['username', 'payments'\]/.test(app), 'username+payments scopes (Pi auth lesson)');
ok(/piInFlight/.test(app) && /30000/.test(app) && /10000/.test(app), 'one in-flight + 30s timeout + 10s cooldown');
ok(!/localStorage\.setItem\([^)]*pi/i.test(app), 'no Pi data in localStorage');
ok(/sessionStorage\.setItem\('workRecord\.piDisplay'/.test(app), 'display name in sessionStorage only');
ok(!/\.innerHTML/.test(app), 'no innerHTML at all — textContent rendering only');
ok(!/eval\(|new Function/.test(all), 'no eval');
ok(/Content-Security-Policy/.test(html) && /object-src 'none'/.test(html), 'CSP present');
ok(/langs\/' \+ code \+ '\.js'/.test(app), 'lazy per-language loading wired');
ok(!/i18n\.js/.test(html), 'no monolithic i18n bundle');
['privacy.html', 'terms.html', 'README.md', 'assets/icon.svg', 'assets/icon-1024.png',
 'listing/preview-1.png', 'listing/preview-2.png', 'listing/preview-3.png'].forEach(f =>
  ok(fs.existsSync(path.join(root, f)), 'exists ' + f));
const priv = fs.readFileSync(path.join(root, 'privacy.html'), 'utf8');
const terms = fs.readFileSync(path.join(root, 'terms.html'), 'utf8');
ok(priv.includes('لا يُخزَّن') && priv.includes('never stored'), 'privacy token statement ar+en');
ok(terms.includes('ليس تحققًا من خادم') && terms.includes('not verified by a server'), 'terms honesty ar+en');
ok(terms.includes('ليس توثيقًا رسميًا') && terms.includes('not official documentation'), 'terms no-official-doc ar+en');

console.log('ALL TESTS PASSED:', n, 'assertions; total lang bytes:', totalLangBytes);
