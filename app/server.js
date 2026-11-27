'use strict';
// song-finder - zero-dependency Node server. "Bu şarkıya gerçekten benzeyen şarkılar."
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');

let cfg;
try { cfg = require('./lib/config').load(); } catch (e) { console.error('başlatılamadı:', e.message); process.exit(1); }
const { parseInput } = require('./lib/input');
const { Store, ID_RE, publicResult, SerialWriter } = require('./lib/store');
const { JobQueue, terminalEvent } = require('./lib/jobs');
const { runSearch } = require('./lib/pipeline');
const { UsageLog, totals: usageTotals } = require('./lib/usage');
const { deezerPreviewShared } = require('./lib/catalog');
const { killAll } = require('./lib/claude');
const auth = require('./lib/auth');
const { Quota, submitPublic, meteredRun } = require('./lib/quota');

const PUBLIC = path.join(__dirname, 'public');
const OWNER_PAGES = new Set(['usage.html', 'usage.js'].map((f) => path.join(PUBLIC, f)));
const COOKIE = 'sf_session';
const COOKIE_PATH = cfg.BASE_PATH ? cfg.BASE_PATH + '/' : '/';
const MAX_BODY = 4096;
const RATE = { windowMs: 60 * 1000, max: 120, previewMax: 60 };

const store = new Store(cfg.DATA_DIR);
const usage = new UsageLog(cfg.DATA_DIR);
// Public mode only: the daily caps. Elsewhere every search comes from the owner (password or this machine) and runs unmetered.
const quota = cfg.PUBLIC ? new Quota({ dir: cfg.DATA_DIR, dailyMax: cfg.DAILY_LIMIT, ipMax: cfg.IP_DAILY_LIMIT }) : null;
const run = meteredRun(runSearch, quota);
const queue = new JobQueue({ run: (payload, emit) => run(payload, emit, { cfg, store, usage }), maxWaiting: cfg.MAX_QUEUE });
// Public mode, over a cap: cache-only lookups run in their own lane (lib/quota.js submitPublic).
const lookups = quota ? new JobQueue({ run: (payload, emit) => run(payload, emit, { cfg, store, usage }), maxWaiting: 4 }) : null;
const getJob = (id) => queue.get(id) || (lookups && lookups.get(id));
const limiter = new auth.LoginLimiter();
const sessionsFile = path.join(cfg.DATA_DIR, 'sessions.json');
const sessionsWriter = new SerialWriter(sessionsFile);   // atomic (tmp + rename) and in order, like the store
const sessions = new auth.Sessions({
  secret: cfg.APP_PASSWORD,
  persist: (list) => { sessionsWriter.write(JSON.stringify(list)).catch((e) => console.error('session save failed:', e.message)); },
});

// ---------- http helpers ----------
const CSP = "default-src 'self'; img-src 'self' https://*.dzcdn.net https://*.mzstatic.com https://i.scdn.co https://*.spotifycdn.com; "
  + "media-src https://*.dzcdn.net https://audio-ssl.itunes.apple.com; connect-src 'self'; style-src 'self'; script-src 'self'; "
  + "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': CSP,
};
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.png': 'image/png' };

function sendJson(res, code, obj, extra) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS, ...extra });
  res.end(JSON.stringify(obj));
}
// Behind Caddy the last X-Forwarded-For value is the one the proxy appended; it is honoured only for peers on loopback or
// a private network (the proxy / Docker bridge), otherwise the socket address is the identity.
const clientIp = (req) => auth.limiterKey(auth.clientIpOf(req.socket.remoteAddress, req.headers['x-forwarded-for']));
const limiterHits = new auth.RateLimiter({ windowMs: RATE.windowMs });
const rateLimited = (key, max) => limiterHits.limited(key, max);
setInterval(() => { limiterHits.sweep(); queue.sweep(); if (lookups) lookups.sweep(); }, 60 * 1000).unref();

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY) { const e = new Error('too large'); e.status = 413; reject(e); req.resume(); return; }
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { const e = new Error('too large'); e.status = 413; reject(e); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
        resolve(v);
      } catch { const e = new Error('bad json'); e.status = 400; reject(e); }
    });
    req.on('error', reject);
  });
}

const tokenOf = (req) => auth.parseCookies(req.headers.cookie)[COOKIE];
// The owner: whoever holds a session, or anyone on this machine when there is no password. Public mode has no owner.
const isAuthed = (req) => !cfg.PUBLIC && (!cfg.APP_PASSWORD || sessions.valid(tokenOf(req)));
const canSearch = (req) => cfg.PUBLIC || isAuthed(req);
const cookieSecure = (req) => cfg.COOKIE_SECURE || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
// Without a password (and not public) the server only listens on loopback; also refuse foreign Host headers (DNS rebinding).
function hostAllowed(req) {
  if (cfg.APP_PASSWORD || cfg.PUBLIC) return true;
  const h = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
}
// State-changing endpoints: JSON bodies only, same-origin only.
function guardPost(req, res) {
  if (!auth.isJson(req.headers)) { sendJson(res, 415, { error: 'Yalnızca JSON kabul edilir.' }); return false; }
  if (!auth.sameOrigin(req.headers)) { sendJson(res, 403, { error: 'İstek bu siteden gelmiyor.' }); return false; }
  return true;
}
const needLogin = (res) => sendJson(res, 401, { error: 'Giriş gerekli.' });

// ---------- handlers ----------
async function handleLogin(req, res) {
  if (!guardPost(req, res)) return;
  if (cfg.PUBLIC) return sendJson(res, 404, { error: 'Bulunamadı.' });
  if (!cfg.APP_PASSWORD) return sendJson(res, 200, { ok: true });
  const r = await auth.processLogin({ limiter, ip: clientIp(req), readBody: () => readJsonBody(req), expected: cfg.APP_PASSWORD });
  if (!r.ok) {
    if (r.wait > 0) {
      const s = Math.ceil(r.wait / 1000);
      return sendJson(res, 429, { error: 'Çok fazla hatalı deneme. ' + s + ' sn sonra tekrar deneyin.', retryAfter: s }, { 'Retry-After': String(s) });
    }
    return sendJson(res, 401, { error: 'Parola yanlış.' });
  }
  const token = sessions.create();
  sendJson(res, 200, { ok: true }, { 'Set-Cookie': auth.sessionCookie(COOKIE, token, { path: COOKIE_PATH, secure: cookieSecure(req), maxAgeS: Math.floor(sessions.ttlMs / 1000) }) });
}
function handleLogout(req, res) {
  if (!guardPost(req, res)) return;
  sessions.revoke(tokenOf(req));
  sendJson(res, 200, { ok: true }, { 'Set-Cookie': auth.sessionCookie(COOKIE, '', { path: COOKIE_PATH, secure: cookieSecure(req), maxAgeS: 0 }) });
}
async function handleSearch(req, res) {
  if (!guardPost(req, res)) return;
  if (!canSearch(req)) return needLogin(res);
  const body = await readJsonBody(req);
  const ref = parseInput(body.q);
  if (!ref.ok) return sendJson(res, 400, { error: ref.error });
  // Public mode: no re-searching an answered song (it would spend a daily slot and replace the stored result).
  const refresh = body.refresh === true && !cfg.PUBLIC;
  const dedupeKey = JSON.stringify([ref.kind, ref.id || ref.text.toLowerCase(), refresh]);
  try {
    // No await from here to the submit: the cap check and the slot it takes happen in one step.
    const job = quota ? submitPublic({ quota, queue, lookups, ip: clientIp(req), ref, raw: body.q, refresh })
      : queue.submit({ ref, raw: body.q, refresh }, dedupeKey);
    sendJson(res, 202, { jobId: job.id });
  } catch (e) {
    if (e && e.user) return sendJson(res, e.status || 503, { error: e.message });
    throw e;
  }
}
const jobView = (job) => ({ status: job.status, events: job.events, resultId: job.result ? job.result.id : null, cached: !!(job.result && job.result.cached), error: job.error, code: job.code || null });
function handleJobEvents(req, res, job) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', ...SEC_HEADERS });
  const alive = () => !res.writableEnded && !res.destroyed;
  let ping = null;
  const send = (ev) => {
    if (!alive()) return;
    res.write('data: ' + JSON.stringify(ev) + '\n\n');
    if (ev.t === 'done' || ev.t === 'fail') { clearInterval(ping); job.listeners.delete(send); res.end(); }
  };
  for (const ev of job.events.slice()) send(ev);
  if (!alive()) return;
  // Already finished but the log did not carry the terminal event: say so and close.
  const fin = terminalEvent(job);
  if (fin) { send(fin); if (alive()) res.end(); return; }
  job.listeners.add(send);
  ping = setInterval(() => { if (alive()) res.write(': ping\n\n'); }, 15000);
  res.on('close', () => { clearInterval(ping); job.listeners.delete(send); });
}
// Preview URLs are signed and short-lived, so they are fetched at play time. Without a login the track must belong to a
// stored result: ?r=<result id>&i=<n>, where n = 0 is the seed and n = 1.. is results[n-1] (its rank); the Deezer id
// is looked up here, never taken from the caller. A logged-in owner may also pass ?id=<deezerId>.
async function handlePreview(req, res, url) {
  const authed = isAuthed(req);
  if (!cfg.SHARE_RESULTS && !authed) return needLogin(res);
  if (rateLimited('p:' + clientIp(req), RATE.previewMax)) return sendJson(res, 429, { error: 'Çok fazla istek, biraz bekleyin.' });
  const rid = url.searchParams.get('r'), idx = url.searchParams.get('i');
  let id = '';
  if (rid !== null || idx !== null) {
    if (!ID_RE.test(rid || '') || !/^\d{1,3}$/.test(idx || '')) return sendJson(res, 400, { error: 'Geçersiz istek.' });
    const r = await store.get(rid);
    const n = Number(idx);
    const track = r ? (n === 0 ? r.seed : Array.isArray(r.results) ? r.results[n - 1] : null) : null;
    if (!track) return sendJson(res, 404, { error: 'Parça bulunamadı.' });
    id = Number.isSafeInteger(track.deezerId) && track.deezerId > 0 ? String(track.deezerId) : '';
    if (!id) return sendJson(res, 404, { error: 'Bu şarkı için önizleme yok.' });
  } else if (authed) {
    id = url.searchParams.get('id') || '';
  } else return needLogin(res);
  if (!/^[1-9]\d{0,19}$/.test(id)) return sendJson(res, 400, { error: 'Geçersiz parça numarası.' });
  try {
    const u = await deezerPreviewShared(id);
    if (!u) return sendJson(res, 404, { error: 'Bu şarkı için önizleme yok.' });
    sendJson(res, 200, { url: u });
  } catch (e) {
    if (e && e.busy) return sendJson(res, 503, { error: 'Önizleme servisi şu an yoğun, birkaç saniye sonra tekrar deneyin.' }, { 'Retry-After': '2' });
    sendJson(res, 502, { error: 'Önizleme alınamadı.' });
  }
}
async function handleStatic(req, res, pathname) {
  let p;
  try { p = decodeURIComponent(pathname); } catch { res.writeHead(400, SEC_HEADERS); return res.end(); }
  if (p === '/' || p === '') p = '/index.html';
  const file = path.normalize(path.join(PUBLIC, p));
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403, SEC_HEADERS); return res.end(); }
  // The usage page needs the owner's api/usage, which public mode does not serve (checked on the decoded path).
  if (cfg.PUBLIC && OWNER_PAGES.has(file)) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SEC_HEADERS }); return res.end('Not found'); }
  try {
    const body = await fs.readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', ...SEC_HEADERS });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SEC_HEADERS }); res.end('Not found'); }
}

async function route(req, res) {
  const url = new URL(req.url, 'http://x');
  let p = url.pathname;
  // Works both when the proxy strips the prefix (Caddy handle_path) and when it does not.
  if (cfg.BASE_PATH && (p === cfg.BASE_PATH || p.startsWith(cfg.BASE_PATH + '/'))) {
    if (p === cfg.BASE_PATH) { res.writeHead(308, { Location: cfg.BASE_PATH + '/' + url.search, ...SEC_HEADERS }); return res.end(); }
    p = p.slice(cfg.BASE_PATH.length);
  }
  const m = req.method;
  if (p === '/healthz' && (m === 'GET' || m === 'HEAD')) return sendJson(res, 200, { ok: true });
  if (!hostAllowed(req)) return sendJson(res, 403, { error: 'Bu adresten erişilemez.' });

  if (p.startsWith('/api/')) {
    if (rateLimited('a:' + clientIp(req), RATE.max)) return sendJson(res, 429, { error: 'Çok fazla istek, biraz bekleyin.' });
    if (m === 'POST') {
      if (p === '/api/login') return handleLogin(req, res);
      if (p === '/api/logout') return handleLogout(req, res);
      if (p === '/api/search') return handleSearch(req, res);
      return sendJson(res, 404, { error: 'Bulunamadı.' });
    }
    if (m !== 'GET') { res.writeHead(405, { Allow: 'GET, POST', ...SEC_HEADERS }); return res.end(); }
    if (p === '/api/session') return sendJson(res, 200, { authRequired: !!cfg.APP_PASSWORD, authed: isAuthed(req), open: cfg.PUBLIC, share: cfg.SHARE_RESULTS });
    if (p === '/api/preview') return handlePreview(req, res, url);
    let mm = /^\/api\/result\/([0-9a-f]{32})$/.exec(p);
    if (mm) {
      // Result ids are 128-bit random: readable by link when sharing is on, otherwise owner only.
      if (!cfg.SHARE_RESULTS && !isAuthed(req)) return needLogin(res);
      const r = ID_RE.test(mm[1]) ? await store.get(mm[1]) : null;
      // Owner gets the full record; link readers only what the page renders.
      return r ? sendJson(res, 200, isAuthed(req) ? r : publicResult(r)) : sendJson(res, 404, { error: 'Sonuç bulunamadı.' });
    }
    // Job ids are 128-bit random, like result ids: whoever may search may follow the job they were given.
    mm = /^\/api\/job\/([0-9a-f]{32})(\/events)?$/.exec(p);
    if (mm) {
      if (!canSearch(req)) return needLogin(res);
      const job = getJob(mm[1]);
      if (!job) return sendJson(res, 404, { error: 'Arama bulunamadı (süresi dolmuş olabilir).' });
      return mm[2] ? handleJobEvents(req, res, job) : sendJson(res, 200, jobView(job));
    }
    // Owner only: in public mode nobody (the usage is read on the server: scripts/kullanim.js).
    if (!isAuthed(req)) return needLogin(res);
    if (p === '/api/history') return sendJson(res, 200, { items: store.history(200) });
    if (p === '/api/usage') { const items = await usage.read(); return sendJson(res, 200, { items, totals: usageTotals(items), note: 'costUsd: CLI tarafından bildirilen, API fiyatı karşılığı varsayımsal tutar.' }); }
    return sendJson(res, 404, { error: 'Bulunamadı.' });
  }
  if (m !== 'GET' && m !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD', ...SEC_HEADERS }); return res.end(); }
  return handleStatic(req, res, p);
}

const server = http.createServer((req, res) => {
  route(req, res).catch((e) => {
    const status = e && Number.isInteger(e.status) ? e.status : 500;
    if (status === 500) console.error('request error:', e && e.message);
    if (!res.headersSent) sendJson(res, status, { error: status === 413 ? 'İstek çok büyük.' : status === 400 ? 'Geçersiz istek.' : 'Sunucu hatası.' });
    else res.end();
  });
});
server.headersTimeout = 20000;
server.requestTimeout = 30000;

async function main() {
  await store.init();
  try { const n = await usage.backfill(); if (n) console.log('kullanım günlüğü: ' + n + ' kayıt, saklanan sonuçlardan oluşturuldu'); } catch (e) { console.error('usage backfill failed:', e.message); }
  if (cfg.APP_PASSWORD) {
    try { sessions.load(JSON.parse(await fs.readFile(sessionsFile, 'utf8'))); } catch { /* no saved sessions */ }
  }
  if (quota) await quota.load();
  server.listen(cfg.PORT, cfg.HOST, () => {
    console.log('song-finder: http://' + cfg.HOST + ':' + cfg.PORT + (cfg.BASE_PATH || '') + '/  (veri: ' + cfg.DATA_DIR + ')');
    if (cfg.PUBLIC) console.log('herkese açık (PUBLIC=1): günde ' + cfg.DAILY_LIMIT + ' arama, adres başına ' + cfg.IP_DAILY_LIMIT + '; bugün kullanılan ' + quota.snapshot().used + (cfg.PASSWORD_IGNORED ? '; APP_PASSWORD yok sayıldı' : ''));
    else if (!cfg.APP_PASSWORD) console.log('APP_PASSWORD tanımlı değil: giriş kapalı, sunucu yalnızca 127.0.0.1 üzerinde dinliyor.');
    if (!cfg.LASTFM_API_KEY) console.log('LASTFM_API_KEY tanımlı değil: Last.fm kaynağı atlanacak.');
  });
}
function shutdown() { killAll(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1500).unref(); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
main().catch((e) => { console.error('başlatılamadı:', e.message); process.exit(1); });
