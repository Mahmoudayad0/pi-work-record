'use strict';
/* Work Record UI. Two layers, no payments ever:
   1) Local records (51 languages): static, localStorage, link confirmations.
   2) Server records (api/records.js): a real client confirms with a Pi
      sign-in the server verifies itself; owner cannot self-confirm.
      Server-section strings are Arabic/English with English fallback for
      the other 49 languages (stated in README) — the local UI keeps all 51.
   All user/imported/server text is rendered with textContent (never
   innerHTML). UI strings load lazily: only the selected language file. */
var L = window.WorkRecordLogic;
var LANGS = window.WORK_RECORD_LANGS; // [code, nativeName, dir] x51
var LANG_CODES = LANGS.map(function (x) { return x[0]; });
var STORE_KEY = 'workRecord.v1';

function langMeta(code) {
  for (var i = 0; i < LANGS.length; i++) if (LANGS[i][0] === code) return LANGS[i];
  return LANGS[10]; // en
}
function detectLang() {
  var prefs = (navigator.languages && navigator.languages.length) ? navigator.languages : [navigator.language];
  for (var i = 0; i < prefs.length; i++) {
    var low = String(prefs[i] || '').trim().replace(/_/g, '-').toLowerCase();
    if (!low) continue;
    for (var j = 0; j < LANG_CODES.length; j++)
      if (LANG_CODES[j].toLowerCase() === low) return LANG_CODES[j];
    if (/^zh-(tw|hk|mo|hant)/.test(low)) return 'zh-TW';
    if (low === 'zh' || low.indexOf('zh-') === 0) return 'zh-CN';
    var primary = low.split('-')[0];
    var aliases = { tl: 'fil', nb: 'no', nn: 'no', iw: 'he', in: 'id', ckb: 'ku' };
    var code = aliases[primary] || primary;
    if (LANG_CODES.indexOf(code) !== -1) return code;
  }
  return 'en';
}
function el(tag, cls, text) {
  var n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
function toast(msg) {
  var t = document.getElementById('toast');
  t.textContent = msg; t.classList.add('show');
  setTimeout(function () { t.classList.remove('show'); }, 3200);
}

/* ---- state ---- */
var params = new URLSearchParams(location.search);
var previewMode = params.get('preview'); // in-memory only, never persisted
var hadSaved = false, state;
try {
  var rawSaved = localStorage.getItem(STORE_KEY);
  hadSaved = !!rawSaved;
  state = L.sanitizeState(JSON.parse(rawSaved || 'null'), LANG_CODES);
} catch (e) { state = L.sanitizeState(null, LANG_CODES); }
if (!hadSaved && !previewMode) state.lang = detectLang();
function save() { if (!previewMode) { try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (e) {} } }
function todayKey() {
  var d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/* ---- lazy language loading: one file, only when needed ---- */
var strings = null, loadSeq = 0;
function loadLang(code, cb) {
  if (window.WORK_RECORD_STRINGS[code]) { cb(window.WORK_RECORD_STRINGS[code]); return; }
  var s = document.createElement('script');
  s.src = 'langs/' + code + '.js';
  s.onload = function () { cb(window.WORK_RECORD_STRINGS[code] || null); };
  s.onerror = function () { cb(null); };
  document.head.appendChild(s);
}
function setLang(code) {
  var seq = ++loadSeq;
  loadLang(code, function (str) {
    if (seq !== loadSeq) return;
    if (!str && code !== 'en') { setLang('en'); return; } // safe fallback
    strings = str || {};
    state.lang = code;
    var meta = langMeta(code);
    document.documentElement.lang = code;
    document.documentElement.dir = meta[2];
    document.title = strings.name + ' — Work Record';
    save();
    renderChrome();
    render();
  });
}
function t(key) { return (strings && strings[key]) || key; }

/* ---- routing: #c= local confirm, #s= summary, #i= import,
        #k= server confirm token (hash fragment: browsers never send it
        to servers or logs), ?u=<username> public server profile ---- */
function hashRoute() {
  var h = location.hash || '';
  var k = h.match(/^#k=([A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{43})$/);
  if (k) return { kind: 'k', payload: k[1] };
  var m = h.match(/^#([csi])=([A-Za-z0-9_-]+)$/);
  return m ? { kind: m[1], payload: m[2] } : null;
}
var profileUser = params.get('u');
if (profileUser && !/^[A-Za-z0-9_.\-]{1,40}$/.test(profileUser)) profileUser = null;
var route = hashRoute();
var importNotice = null;
if (route && route.kind === 'i' && !previewMode) {
  var res = L.applyConfirmation(state.records, route.payload);
  if (res.status === 'ok') { state.records = res.records; save(); }
  importNotice = res.status;
  route = null;
  try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
}

/* ---- preview/demo state (screenshots; memory only) ---- */
if (previewMode) {
  state.lang = LANG_CODES.indexOf(previewMode) !== -1 ? previewMode : 'ar';
  state.owner = state.lang === 'ar' ? 'أحمد الكهربائي' : 'Ahmed the electrician';
  state.seeded = true;
  state.records = [];
}
function seedExamples() {
  if (state.seeded) return;
  state.seeded = true;
  var d = new Date(); d.setDate(d.getDate() - 6);
  var d2 = new Date(); d2.setDate(d2.getDate() - 2);
  var k = function (x) { return x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0'); };
  state.records = [
    { id: 'example1', title: t('example1Title'), desc: t('example1Desc'), date: k(d),
      skill: t('example1Skill'), client: t('example1Client'), example: true, confirmed: null },
    { id: 'example2', title: t('example2Title'), desc: t('example2Desc'), date: k(d2),
      skill: t('example2Skill'), client: t('example2Client'), example: true, confirmed: null }
  ].concat(state.records);
  save();
}
function previewRecords() {
  var base = [
    { id: 'prevrec01', title: state.lang === 'ar' ? 'صلّحت إضاءة محل بقالة' : 'Fixed grocery shop lighting',
      desc: state.lang === 'ar' ? 'غيّرت ١٢ كشاف وركّبت لوحة مفاتيح جديدة.' : 'Replaced 12 spotlights and fitted a new switch panel.',
      date: '2026-12-20', skill: state.lang === 'ar' ? 'كهرباء' : 'Electrical',
      client: state.lang === 'ar' ? 'سوبر ماركت النور' : 'Al-Noor Market', example: false,
      confirmed: { by: state.lang === 'ar' ? 'أستاذ سامي' : 'Mr. Sami', at: '2026-12-21' } },
    { id: 'prevrec02', title: state.lang === 'ar' ? 'تركيب مروحة سقف' : 'Installed a ceiling fan',
      desc: '', date: '2026-12-27', skill: state.lang === 'ar' ? 'كهرباء' : 'Electrical',
      client: '', example: false, confirmed: null }
  ];
  return base;
}

/* ---- chrome ---- */
function buildLangSelect() {
  var sel = document.getElementById('langSelect');
  LANGS.forEach(function (x) {
    var o = el('option', null, x[1]); o.value = x[0]; sel.appendChild(o);
  });
  sel.addEventListener('change', function (e) {
    if (LANG_CODES.indexOf(e.target.value) !== -1) setLang(e.target.value);
  });
}
function renderChrome() {
  document.getElementById('appName').textContent = t('name');
  document.getElementById('tagline').textContent = t('tag');
  document.getElementById('langSelect').value = state.lang;
  document.getElementById('madeBy').textContent = t('made');
  document.getElementById('privacyLink').textContent = t('privacy');
  document.getElementById('termsLink').textContent = t('terms');
  renderPiBtn();
}

/* ---- shared pieces ---- */
function recordCard(rec, opts) {
  opts = opts || {};
  var card = el('div', 'rec' + (rec.confirmed ? ' confirmed' : ''));
  var badges = el('div');
  if (rec.example) badges.appendChild(el('span', 'badge ex', t('exampleBadge')));
  else if (rec.confirmed) badges.appendChild(el('span', 'badge ok', t('confirmedBadge')));
  else if (!opts.hidePending) badges.appendChild(el('span', 'badge wait', t('pendingBadge')));
  card.appendChild(badges);
  card.appendChild(el('h3', null, rec.title));
  if (rec.desc) card.appendChild(el('p', null, rec.desc));
  var meta = el('div', 'meta');
  meta.appendChild(el('div', null, '🛠️ ' + t('skillLabel') + ': ' + rec.skill));
  var dl = el('div', null, '📅 ' + t('dateLabel') + ': ');
  var ds = el('span', null, rec.date); ds.setAttribute('dir', 'ltr'); dl.appendChild(ds);
  meta.appendChild(dl);
  if (rec.client) meta.appendChild(el('div', null, '🧑 ' + t('clientLabel') + ': ' + rec.client));
  if (rec.confirmed) {
    var cl = el('div', null, '✓ ' + t('byLabel') + ': ' + rec.confirmed.by + ' ' + t('onLabel') + ' ');
    var cs = el('span', null, rec.confirmed.at); cs.setAttribute('dir', 'ltr'); cl.appendChild(cs);
    if (rec.confirmed.pi) cl.appendChild(el('span', null, ' · Pi: ' + rec.confirmed.pi));
    meta.appendChild(cl);
  }
  card.appendChild(meta);
  return card;
}
function linkBox(label, url, shareText) {
  var box = el('div', 'linkbox');
  box.appendChild(el('p', null, label));
  var ta = el('textarea'); ta.value = url; ta.readOnly = true; ta.rows = 2;
  ta.addEventListener('click', function () { ta.select(); });
  box.appendChild(ta);
  var actions = el('div', 'actions');
  var copy = el('button', 'smallbtn', '📋 ' + t('copyLink')); copy.type = 'button';
  copy.addEventListener('click', function () {
    if (navigator.clipboard) navigator.clipboard.writeText(url).then(function () { toast(t('copied')); });
    else { ta.select(); document.execCommand('copy'); toast(t('copied')); }
  });
  actions.appendChild(copy);
  if (navigator.share) {
    var sh = el('button', 'smallbtn', '📤 ' + t('share')); sh.type = 'button';
    sh.addEventListener('click', function () {
      navigator.share({ title: t('name'), text: (shareText ? shareText + ' ' : '') + url }).catch(function () {});
    });
    actions.appendChild(sh);
  }
  box.appendChild(actions);
  return box;
}
function baseUrl() { return location.origin + location.pathname; }

/* ---- server layer UI (Arabic/English; English fallback elsewhere) ---- */
var SERVER_STRINGS = {
  ar: {
    title: 'سجل مؤكد على الخادم ✓', intro: 'ده التأكيد الحقيقي: بتنشئ الشغل هنا، وتبعت رابط التأكيد لعميلك، وهو يدخل بـPi ويؤكد بنفسه — الخادم بيتحقق من هويته، وانت ما تقدرش تأكد شغلك بنفسك. المؤكد بيظهر في ملفك العام ولوحة الصدارة.',
    createBtn: 'إنشاء سجل على الخادم وتوليد رابط التأكيد', working: 'جاري التنفيذ…',
    linkReady: 'رابط تأكيد العميل جاهز — ابعته لعميلك. صالح 14 يومًا ويُستخدم مرة واحدة، وعميلك لازم يدخل بـPi عشان يؤكد:',
    needPi: 'لازم تدخل بـPi الأول عشان نعرف حسابك على الخادم.',
    mineBtn: '📒 سجلاتي على الخادم', boardBtn: '🏆 لوحة الصدارة',
    boardTitle: 'لوحة الصدارة — بعدد الشغل المؤكد من العملاء فقط', boardEmpty: 'لسه مفيش شغل مؤكد على الخادم. كن أول واحد!',
    confirmedUnit: 'شغل مؤكد', pending: '⏳ بانتظار تأكيد العميل', confirmedBy: '✓ أكّده عميل Pi:',
    profileReady: 'ملفك العام الدائم (المؤكد فقط) — شاركه كبطاقة إنجاز:',
    achievement: '🏅 بطاقة إنجازي: عندي {n} شغل مؤكد من العملاء على سجل شغلي. شوف ملفي:',
    errGeneric: 'حصلت مشكلة. جرّب تاني.', errNotConfigured: 'الخادم لسه مش مهيأ (Redis). راجع خطوات TONIGHT.md.',
    errSelf: 'ما تقدرش تأكد شغلك بنفسك — الرابط ده لعميلك، ولسه صالح له.',
    errExpired: 'رابط التأكيد انتهت صلاحيته (14 يومًا). اطلب من صاحب الشغل رابطًا جديدًا.',
    errAlready: 'الشغل ده اتأكد خلاص، والرابط ما بيشتغلش مرتين.',
    errNotFound: 'الرابط ده مش صالح أو اتستخدم قبل كده.',
    confirmTitle: 'تأكيد شغل على الخادم', confirmIntro: 'صاحب الشغل (@{owner}) بيطلب تأكيدك إن الشغل ده اتعمل فعلًا. التأكيد بيتم بدخولك بـPi، واسم مستخدمك هيظهر على السجل.',
    confirmBtn: 'دخول Pi وتأكيد الشغل ✓', confirmDone: 'تم التأكيد ✓ شكرًا! السجل بقى ظاهر في ملف صاحب الشغل العام.',
    profileTitle: 'ملف عام — شغل مؤكد من العملاء', profileEmpty: 'لسه مفيش شغل مؤكد في الملف ده.',
    profileNotFound: 'الملف ده مش موجود على الخادم.'
  },
  en: {
    title: 'Server-confirmed record ✓', intro: 'The real confirmation: create the job here, send the confirmation link to your client, and they sign in with Pi and confirm it themselves — the server verifies their identity, and you cannot confirm your own work. Confirmed jobs appear on your public profile and the leaderboard.',
    createBtn: 'Create server record & generate confirmation link', working: 'Working…',
    linkReady: 'Client confirmation link ready — send it to your client. Valid 14 days, single use, and your client must sign in with Pi to confirm:',
    needPi: 'Sign in with Pi first so the server knows your account.',
    mineBtn: '📒 My server records', boardBtn: '🏆 Leaderboard',
    boardTitle: 'Leaderboard — by client-confirmed jobs only', boardEmpty: 'No server-confirmed jobs yet. Be the first!',
    confirmedUnit: 'confirmed jobs', pending: '⏳ Waiting for client confirmation', confirmedBy: '✓ Confirmed by Pi client:',
    profileReady: 'Your permanent public profile (confirmed only) — share it as your achievement card:',
    achievement: '🏅 My achievement card: I have {n} client-confirmed jobs on Work Record. See my profile:',
    errGeneric: 'Something went wrong. Try again.', errNotConfigured: 'Server not configured yet (Redis). See TONIGHT.md.',
    errSelf: 'You cannot confirm your own work — this link is for your client, and it is still valid for them.',
    errExpired: 'This confirmation link has expired (14 days). Ask the worker for a new link.',
    errAlready: 'This job is already confirmed, and the link cannot be used twice.',
    errNotFound: 'This link is not valid or was already used.',
    confirmTitle: 'Confirm a job on the server', confirmIntro: 'The worker (@{owner}) asks you to confirm this job really happened. Confirmation uses your Pi sign-in, and your username will show on the record.',
    confirmBtn: 'Sign in with Pi & confirm ✓', confirmDone: 'Confirmed ✓ Thank you! The record now shows on the worker\u2019s public profile.',
    profileTitle: 'Public profile — client-confirmed work', profileEmpty: 'No confirmed jobs on this profile yet.',
    profileNotFound: 'This profile does not exist on the server.'
  }
};
function srvT(key) {
  var dict = SERVER_STRINGS[state.lang] || SERVER_STRINGS.en;
  return dict[key] || SERVER_STRINGS.en[key] || key;
}
function serverErrorText(status, json) {
  var e = json && json.error;
  if (status === 503 || e === 'records_not_configured') return srvT('errNotConfigured');
  if (e === 'self_confirmation_forbidden') return srvT('errSelf');
  if (e === 'token_expired') return srvT('errExpired');
  if (e === 'already_confirmed') return srvT('errAlready');
  if (e === 'token_not_found' || e === 'invalid_token_format') return srvT('errNotFound');
  if (e === 'profile_not_found') return srvT('profileNotFound');
  if (status === 401) return srvT('needPi');
  return srvT('errGeneric');
}
/* Pi access token: memory only, sent only to our own /api/records as a
   Bearer header for server verification. Never stored, never logged. */
var piAccessToken = null;
function serverApi(method, query, body) {
  var headers = { 'Content-Type': 'application/json' };
  if (piAccessToken) headers.Authorization = 'Bearer ' + piAccessToken;
  return fetch('/api/records' + (query || ''), {
    method: method, headers: headers,
    body: body ? JSON.stringify(body) : undefined
  }).then(function (r) {
    return r.json().catch(function () { return {}; }).then(function (json) {
      if (r.status === 401) piAccessToken = null; // expired: sign in again, no retry loop
      return { status: r.status, json: json };
    });
  }).catch(function () { return { status: 0, json: {} }; });
}
function ensurePiAuth(cb) {
  if (piAccessToken) { cb(true); return; }
  authenticatePi(function (auth) { cb(!!auth); });
}
function serverRecordCard(rec) {
  var card = el('div', 'rec' + (rec.status === 'confirmed' ? ' confirmed' : ''));
  var badges = el('div');
  badges.appendChild(el('span', 'badge ' + (rec.status === 'confirmed' ? 'ok' : 'wait'),
    rec.status === 'confirmed' ? '✓ ' + srvT('confirmedUnit') : srvT('pending')));
  card.appendChild(badges);
  card.appendChild(el('h3', null, String(rec.title || '').slice(0, 120)));
  if (rec.desc) card.appendChild(el('p', null, String(rec.desc).slice(0, 400)));
  var meta = el('div', 'meta');
  meta.appendChild(el('div', null, '🛠️ ' + t('skillLabel') + ': ' + String(rec.skill || '').slice(0, 80)));
  var dl = el('div', null, '📅 ' + t('dateLabel') + ': ');
  var ds = el('span', null, String(rec.date || '').slice(0, 10)); ds.setAttribute('dir', 'ltr');
  dl.appendChild(ds); meta.appendChild(dl);
  if (rec.client) meta.appendChild(el('div', null, '🧑 ' + t('clientLabel') + ': ' + String(rec.client).slice(0, 100)));
  if (rec.status === 'confirmed' && rec.confirmerUsername) {
    meta.appendChild(el('div', null, srvT('confirmedBy') + ' @' + String(rec.confirmerUsername).slice(0, 40)));
  }
  card.appendChild(meta);
  return card;
}
function renderServerSection(view) {
  var card = el('div', 'card');
  card.appendChild(el('h2', null, srvT('title')));
  card.appendChild(el('p', 'note', srvT('intro')));
  function field(labelKey, input) {
    card.appendChild(el('label', null, t(labelKey))); card.appendChild(input); return input;
  }
  var titleIn = el('input'); titleIn.maxLength = L.LIMITS.title; titleIn.placeholder = t('phTitle');
  var skillIn = el('input'); skillIn.maxLength = L.LIMITS.skill; skillIn.placeholder = t('phSkill');
  var dateIn = el('input'); dateIn.type = 'date'; dateIn.value = todayKey();
  var descIn = el('textarea'); descIn.maxLength = L.LIMITS.desc; descIn.placeholder = t('phDesc');
  var clientIn = el('input'); clientIn.maxLength = L.LIMITS.client; clientIn.placeholder = t('phClient');
  field('fTitle', titleIn); field('fSkill', skillIn); field('fDate', dateIn);
  field('fDesc', descIn); field('fClient', clientIn);
  var holder = el('div');
  var createBtn = el('button', 'cta', srvT('createBtn')); createBtn.type = 'button';
  createBtn.addEventListener('click', function () {
    var title = L.cleanText(titleIn.value, L.LIMITS.title, true);
    var skill = L.cleanText(skillIn.value, L.LIMITS.skill, true);
    var date = L.validDate(dateIn.value);
    if (!title || !skill || !date) { toast(t('required')); return; }
    createBtn.disabled = true; createBtn.textContent = srvT('working');
    ensurePiAuth(function (signedIn) {
      if (!signedIn) {
        createBtn.disabled = false; createBtn.textContent = srvT('createBtn');
        toast(srvT('needPi')); return;
      }
      serverApi('POST', '', { action: 'create', title: title, skill: skill, date: date,
        desc: descIn.value, client: clientIn.value }).then(function (r) {
        createBtn.disabled = false; createBtn.textContent = srvT('createBtn');
        holder.textContent = '';
        if (r.status === 201 && r.json.confirmPath) {
          holder.appendChild(linkBox(srvT('linkReady'),
            location.origin + r.json.confirmPath, srvT('confirmIntro').replace('{owner}', piUsername || '')));
        } else toast(serverErrorText(r.status, r.json));
      });
    });
  });
  card.appendChild(createBtn);
  card.appendChild(holder);
  var actions = el('div', 'actions');
  var mineBtn = el('button', 'ghost', srvT('mineBtn')); mineBtn.type = 'button';
  var boardBtn = el('button', 'ghost', srvT('boardBtn')); boardBtn.type = 'button';
  actions.appendChild(mineBtn); actions.appendChild(boardBtn);
  card.appendChild(actions);
  var listHolder = el('div');
  card.appendChild(listHolder);
  mineBtn.addEventListener('click', function () {
    ensurePiAuth(function (signedIn) {
      if (!signedIn) { toast(srvT('needPi')); return; }
      listHolder.textContent = ''; listHolder.appendChild(el('p', 'note', srvT('working')));
      serverApi('GET', '?action=mine').then(function (r) {
        listHolder.textContent = '';
        if (r.status !== 200) { toast(serverErrorText(r.status, r.json)); return; }
        var count = Number(r.json.confirmedCount) || 0;
        var ach = el('div', 'honesty', srvT('achievement').replace('{n}', String(count)));
        listHolder.appendChild(ach);
        if (r.json.profilePath) {
          listHolder.appendChild(linkBox(srvT('profileReady'), location.origin + r.json.profilePath,
            srvT('achievement').replace('{n}', String(count))));
        }
        (Array.isArray(r.json.records) ? r.json.records : []).forEach(function (rec) {
          listHolder.appendChild(serverRecordCard(rec));
        });
      });
    });
  });
  boardBtn.addEventListener('click', function () {
    listHolder.textContent = ''; listHolder.appendChild(el('p', 'note', srvT('working')));
    serverApi('GET', '?action=board').then(function (r) {
      listHolder.textContent = '';
      if (r.status !== 200) { toast(serverErrorText(r.status, r.json)); return; }
      listHolder.appendChild(el('h3', null, '🏆 ' + srvT('boardTitle')));
      var top = Array.isArray(r.json.top) ? r.json.top : [];
      if (!top.length) listHolder.appendChild(el('div', 'empty', srvT('boardEmpty')));
      top.forEach(function (row) {
        var line = el('div', 'srvrow');
        line.appendChild(el('span', null, '#' + (Number(row.rank) || 0) + ' @' + String(row.username || '').slice(0, 40)));
        line.appendChild(el('b', null, String(Number(row.confirmed) || 0) + ' ✓'));
        listHolder.appendChild(line);
      });
    });
  });
  view.appendChild(card);
}
/* Server confirmation view (#k=<token>): preview first, then the client
   signs in with Pi (button only) and confirms. No auto sign-in loop. */
function renderServerConfirm(view, token) {
  var card = el('div', 'card');
  card.appendChild(el('h2', null, '✓ ' + srvT('confirmTitle')));
  var holder = el('div');
  holder.appendChild(el('p', 'note', srvT('working')));
  card.appendChild(holder);
  view.appendChild(card);
  serverApi('POST', '', { action: 'preview', token: token }).then(function (r) {
    holder.textContent = '';
    if (r.status !== 200 || !r.json.record) {
      holder.appendChild(el('div', 'empty', '⚠️ ' + serverErrorText(r.status, r.json)));
      return;
    }
    var rec = r.json.record;
    holder.appendChild(el('p', 'note',
      srvT('confirmIntro').replace('{owner}', String(rec.ownerUsername || '').slice(0, 40))));
    holder.appendChild(serverRecordCard(rec));
    if (rec.status === 'confirmed') {
      holder.appendChild(el('div', 'honesty', srvT('errAlready'))); return;
    }
    if (r.json.expired) {
      holder.appendChild(el('div', 'honesty', srvT('errExpired'))); return;
    }
    var btn = el('button', 'cta', srvT('confirmBtn')); btn.type = 'button';
    btn.addEventListener('click', function () {
      btn.disabled = true; btn.textContent = srvT('working');
      ensurePiAuth(function (signedIn) {
        if (!signedIn) {
          btn.disabled = false; btn.textContent = srvT('confirmBtn');
          toast(srvT('needPi')); return;
        }
        serverApi('POST', '', { action: 'confirm', token: token }).then(function (r2) {
          if (r2.status === 200) {
            holder.textContent = '';
            holder.appendChild(el('div', 'honesty', srvT('confirmDone')));
            if (r2.json.record) holder.appendChild(serverRecordCard(r2.json.record));
            try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
          } else {
            btn.disabled = false; btn.textContent = srvT('confirmBtn');
            toast(serverErrorText(r2.status, r2.json));
          }
        });
      });
    });
    holder.appendChild(btn);
  });
}
/* Public profile view (?u=<username>): confirmed records only. */
function renderServerProfile(view, username) {
  var card = el('div', 'card');
  card.appendChild(el('h2', null, '🏅 ' + srvT('profileTitle') + ' — @' + username));
  var holder = el('div');
  holder.appendChild(el('p', 'note', srvT('working')));
  card.appendChild(holder);
  view.appendChild(card);
  var home = el('a', 'ghost', t('backHome')); home.href = baseUrl();
  home.style.display = 'block'; home.style.textDecoration = 'none';
  view.appendChild(home);
  serverApi('GET', '?action=profile&username=' + encodeURIComponent(username)).then(function (r) {
    holder.textContent = '';
    if (r.status !== 200) {
      holder.appendChild(el('div', 'empty', '⚠️ ' + serverErrorText(r.status, r.json)));
      return;
    }
    var count = Number(r.json.confirmedCount) || 0;
    holder.appendChild(el('div', 'honesty',
      srvT('achievement').replace('{n}', String(count))));
    var records = Array.isArray(r.json.records) ? r.json.records : [];
    if (!records.length) holder.appendChild(el('div', 'empty', srvT('profileEmpty')));
    records.forEach(function (rec) { holder.appendChild(serverRecordCard(rec)); });
  });
}

/* ---- home view ---- */
function renderHome(view) {
  if (previewMode) state.records = previewRecords();
  else seedExamples();

  if (importNotice) {
    var msg = importNotice === 'ok' ? t('importOk') : importNotice === 'already' ? t('importAlready')
      : importNotice === 'mismatch' ? t('importMismatch') : t('importBad');
    view.appendChild(el('div', 'honesty', msg));
    importNotice = null;
  }

  var st = L.stats(state.records);
  var stats = el('div', 'stats');
  [[st.total, t('statsTotal')], [st.confirmed, t('statsConfirmed')], [st.skills, t('statsSkills')]].forEach(function (p) {
    var d = el('div', 'stat'); d.appendChild(el('b', null, String(p[0]))); d.appendChild(el('span', null, p[1]));
    stats.appendChild(d);
  });
  view.appendChild(stats);
  view.appendChild(el('div', 'honesty', 'ℹ️ ' + t('honesty')));
  renderServerSection(view);

  /* add form */
  var form = el('div', 'card');
  form.appendChild(el('h2', null, '➕ ' + t('addTitle')));
  var ownerIn = el('input'); ownerIn.maxLength = L.LIMITS.owner; ownerIn.value = state.owner;
  ownerIn.placeholder = t('ownerPh');
  ownerIn.addEventListener('change', function () {
    var v = L.cleanText(ownerIn.value, L.LIMITS.owner, false);
    if (v !== null) { state.owner = v; save(); }
  });
  form.appendChild(el('label', null, t('ownerLabel'))); form.appendChild(ownerIn);
  function field(labelKey, input) {
    form.appendChild(el('label', null, t(labelKey))); form.appendChild(input); return input;
  }
  var titleIn = el('input'); titleIn.maxLength = L.LIMITS.title; titleIn.placeholder = t('phTitle');
  var descIn = el('textarea'); descIn.maxLength = L.LIMITS.desc; descIn.placeholder = t('phDesc');
  var dateIn = el('input'); dateIn.type = 'date'; dateIn.value = todayKey();
  var skillIn = el('input'); skillIn.maxLength = L.LIMITS.skill; skillIn.placeholder = t('phSkill');
  var clientIn = el('input'); clientIn.maxLength = L.LIMITS.client; clientIn.placeholder = t('phClient');
  field('fTitle', titleIn); field('fDesc', descIn); field('fDate', dateIn);
  field('fSkill', skillIn); field('fClient', clientIn);
  var addBtn = el('button', 'cta', t('addBtn')); addBtn.type = 'button';
  addBtn.addEventListener('click', function () {
    var rec = L.sanitizeRecord({ id: L.newId(), title: titleIn.value, desc: descIn.value,
      date: dateIn.value, skill: skillIn.value, client: clientIn.value, example: false, confirmed: null });
    if (!rec) { toast(t('required')); return; }
    state.records.unshift(rec);
    if (state.records.length > L.LIMITS.records) state.records = state.records.slice(0, L.LIMITS.records);
    save(); toast(t('added')); render();
  });
  form.appendChild(addBtn);
  view.appendChild(form);

  /* records */
  var sec = el('section', 'block');
  sec.appendChild(el('h3', null, '📒 ' + t('myRecords')));
  var hasExamples = state.records.some(function (r) { return r.example; });
  if (hasExamples) {
    sec.appendChild(el('p', 'note', t('exampleNote')));
    var clear = el('button', 'smallbtn danger', '🗑️ ' + t('clearExamples')); clear.type = 'button';
    clear.style.margin = '10px 0';
    clear.addEventListener('click', function () {
      state.records = state.records.filter(function (r) { return !r.example; });
      save(); render();
    });
    sec.appendChild(clear);
  }
  if (!state.records.length) sec.appendChild(el('div', 'empty', t('empty')));
  state.records.forEach(function (rec) {
    var card = recordCard(rec);
    var actions = el('div', 'actions');
    if (!rec.example && !rec.confirmed) {
      var linkBtn = el('button', 'smallbtn', t('confirmLinkBtn')); linkBtn.type = 'button';
      linkBtn.addEventListener('click', function () {
        var payload = L.makeRequest(rec, state.owner);
        if (!payload) return;
        var old = card.querySelector('.linkbox'); if (old) old.remove();
        card.appendChild(linkBox(t('linkReady'), baseUrl() + '#c=' + payload, t('confirmShareText')));
      });
      actions.appendChild(linkBtn);
    }
    var del = el('button', 'smallbtn danger', '🗑️ ' + t('deleteBtn')); del.type = 'button';
    del.addEventListener('click', function () {
      state.records = state.records.filter(function (r) { return r.id !== rec.id; });
      save(); toast(t('deleted')); render();
    });
    actions.appendChild(del);
    card.appendChild(actions);
    sec.appendChild(card);
  });
  view.appendChild(sec);

  /* import confirmation */
  var imp = el('div', 'card');
  imp.appendChild(el('h2', null, '📥 ' + t('importTitle')));
  var impIn = el('textarea'); impIn.placeholder = t('importPh');
  imp.appendChild(impIn);
  var impBtn = el('button', 'cta', t('importBtn')); impBtn.type = 'button';
  impBtn.addEventListener('click', function () {
    var r = L.applyConfirmation(state.records, impIn.value);
    if (r.status === 'ok') { state.records = r.records; save(); toast(t('importOk')); render(); }
    else toast(r.status === 'already' ? t('importAlready') : r.status === 'mismatch' ? t('importMismatch') : t('importBad'));
  });
  imp.appendChild(impBtn);
  view.appendChild(imp);

  /* summary share */
  var sumBtn = el('button', 'cta', t('summaryBtn')); sumBtn.type = 'button';
  var sumHolder = el('div');
  sumBtn.addEventListener('click', function () {
    var payload = L.makeSummary(state.records, state.owner);
    sumHolder.textContent = '';
    if (!payload) { toast(t('summaryEmpty')); return; }
    sumHolder.appendChild(linkBox(t('summaryReady'), baseUrl() + '#s=' + payload, t('summaryShareText')));
  });
  view.appendChild(sumBtn);
  view.appendChild(sumHolder);

  var how = el('section', 'block');
  how.appendChild(el('h3', null, t('how')));
  how.appendChild(el('p', 'note', t('howText')));
  view.appendChild(how);
}

/* ---- client confirmation view (#c=...) ---- */
function renderConfirm(view, payload) {
  var req = L.parseRequest(payload);
  if (!req) { view.appendChild(el('div', 'empty', '⚠️ ' + t('invalidLink'))); return; }
  var card = el('div', 'card');
  card.appendChild(el('h2', null, '✓ ' + t('confirmPageTitle')));
  var ownerName = req.owner || t('name');
  card.appendChild(el('p', 'note', t('confirmIntro').replace('{owner}', ownerName)));
  card.appendChild(recordCard(req.record, { hidePending: true }));
  card.appendChild(el('label', null, t('yourName')));
  var nameIn = el('input'); nameIn.maxLength = L.LIMITS.by; nameIn.placeholder = t('phYourName');
  if (req.record.client) nameIn.value = req.record.client;
  card.appendChild(nameIn);
  var btn = el('button', 'cta', t('confirmBtn')); btn.type = 'button';
  var holder = el('div');
  btn.addEventListener('click', function () {
    var code = L.makeConfirmation(req, nameIn.value, todayKey(), piUsername || null);
    if (!code) { toast(t('confirmNeedName')); return; }
    holder.textContent = '';
    holder.appendChild(linkBox(t('confirmDone').replace('{owner}', ownerName),
      baseUrl() + '#i=' + code, ''));
    holder.appendChild(el('p', 'note', t('confirmCodeNote')));
    btn.disabled = true;
  });
  card.appendChild(btn);
  card.appendChild(holder);
  view.appendChild(card);
  view.appendChild(el('div', 'honesty', 'ℹ️ ' + t('honesty')));
  var home = el('a', 'ghost', t('backHome')); home.href = baseUrl();
  home.style.display = 'block'; home.style.textDecoration = 'none';
  view.appendChild(home);
}

/* ---- summary view (#s=...) ---- */
function renderSummary(view, payload) {
  var sum = L.parseSummary(payload);
  if (!sum) { view.appendChild(el('div', 'empty', '⚠️ ' + t('invalidLink'))); return; }
  var head = el('div', 'card');
  head.appendChild(el('h2', null, '🏅 ' + t('summaryTitle') + (sum.owner ? ' — ' + sum.owner : '')));
  head.appendChild(el('p', 'note', t('summaryNote') + ' (' + sum.items.length + ')'));
  view.appendChild(head);
  sum.items.forEach(function (it) {
    view.appendChild(recordCard({ title: it.title, desc: it.desc, date: it.date, skill: it.skill,
      client: it.client, example: false, confirmed: { by: it.by, at: it.at } }));
  });
  view.appendChild(el('div', 'honesty', 'ℹ️ ' + t('honesty')));
  var home = el('a', 'ghost', t('backHome')); home.href = baseUrl();
  home.style.display = 'block'; home.style.textDecoration = 'none';
  view.appendChild(home);
}

function render() {
  if (!strings) return;
  var view = document.getElementById('view');
  view.textContent = '';
  if (previewMode === 'confirm' || previewMode === 'summary') {
    var recs = previewRecords();
    if (previewMode === 'confirm') renderConfirm(view, L.makeRequest(
      { id: 'prevrec02', title: recs[1].title, desc: state.lang === 'ar' ? 'تركيب وتوصيل مروحة سقف في الصالة.' : 'Fitted and wired a ceiling fan in the living room.',
        date: recs[1].date, skill: recs[1].skill, client: state.lang === 'ar' ? 'أستاذة منى' : 'Ms. Mona',
        example: false, confirmed: null }, state.owner));
    else renderSummary(view, L.makeSummary(recs, state.owner));
    return;
  }
  if (route && route.kind === 'k') renderServerConfirm(view, route.payload);
  else if (route && route.kind === 'c') renderConfirm(view, route.payload);
  else if (route && route.kind === 's') renderSummary(view, route.payload);
  else if (profileUser) renderServerProfile(view, profileUser);
  else renderHome(view);
}
window.addEventListener('hashchange', function () {
  route = hashRoute();
  if (route && route.kind === 'i') {
    var r = L.applyConfirmation(state.records, route.payload);
    if (r.status === 'ok') { state.records = r.records; save(); }
    importNotice = r.status; route = null;
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
  }
  render();
});

/* ---- Pi sign-in: button/gesture only, one attempt, 30s timeout, 10s
        cooldown, no sign-in loop, no payments ever. The access token is
        kept in memory only and sent only to our own /api/records so the
        server can verify identity with Pi; it is never stored or logged.
        Only the display username goes to sessionStorage (30 minutes). ---- */
var piInFlight = false, piCooldownUntil = 0, piUsername = null;
try {
  var sess = JSON.parse(sessionStorage.getItem('workRecord.piDisplay') || 'null');
  if (sess && sess.username && sess.exp > Date.now()) piUsername = String(sess.username).slice(0, 40);
} catch (e) {}
function piSandbox() {
  try { return location.hostname === 'sandbox.minepi.com' ||
    new URLSearchParams(location.search).get('pi_sandbox') === '1' ||
    document.referrer.indexOf('sandbox.minepi.com') !== -1 ||
    Array.prototype.some.call(location.ancestorOrigins || [], function (o) { return o.indexOf('sandbox.minepi.com') !== -1; });
  } catch (e) { return false; }
}
function renderPiBtn() {
  var btn = document.getElementById('piBtn');
  btn.textContent = piUsername ? t('piIn') + piUsername : t('pi');
}
function authenticatePi(cb) {
  if (piInFlight || Date.now() < piCooldownUntil) { cb(null); return; }
  if (!window.Pi) { toast(t('piMissing')); cb(null); return; }
  piInFlight = true;
  var btn = document.getElementById('piBtn'); btn.disabled = true;
  var settled = false;
  var timer = setTimeout(function () { finish(null); }, 30000);
  function finish(auth) {
    if (settled) return; settled = true; clearTimeout(timer);
    piInFlight = false; btn.disabled = false;
    if (auth && auth.user && auth.user.username && auth.accessToken) {
      piUsername = String(auth.user.username).slice(0, 40);
      piAccessToken = String(auth.accessToken); // memory only, see above
      try { sessionStorage.setItem('workRecord.piDisplay', JSON.stringify({ username: piUsername, exp: Date.now() + 30 * 60 * 1000 })); } catch (e) {}
      renderPiBtn(); toast(t('piWelcome') + piUsername + ' 👋');
      cb(auth);
    } else {
      piAccessToken = null;
      piCooldownUntil = Date.now() + 10000;
      toast(t('piFail'));
      cb(null);
    }
  }
  try {
    Pi.init({ version: '2.0', sandbox: piSandbox() });
    Pi.authenticate(['username', 'payments'], function () { /* no payments in this app: nothing to complete */ })
      .then(finish).catch(function () { finish(null); });
  } catch (e) { finish(null); }
}
document.getElementById('piBtn').addEventListener('click', function () {
  authenticatePi(function () {});
});

buildLangSelect();
setLang(state.lang);
