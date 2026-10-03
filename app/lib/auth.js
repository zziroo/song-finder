'use strict';
// Password login helpers: constant-time compare, login backoff, random session tokens, cookie + origin checks.
const crypto = require('node:crypto');

const sha256 = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest();
// Compares digests, so length differences leak nothing and timingSafeEqual never throws.
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

function parseCookies(header) {
  const out = Object.create(null);
  if (typeof header !== 'string' || header.length > 8192) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (k && !(k in out)) out[k] = v;
  }
  return out;
}

// Failed logins: per-client exponential backoff plus a global brake against distributed guessing.
class LoginLimiter {
  constructor({ free = 3, baseMs = 5000, maxMs = 15 * 60 * 1000, globalMax = 30, globalWindowMs = 10 * 60 * 1000, maxKeys = 5000 } = {}) {
    Object.assign(this, { free, baseMs, maxMs, globalMax, globalWindowMs, maxKeys });
    this.fails = new Map();   // key -> {n, until}
    this.global = [];         // timestamps of recent failures
  }
  // Milliseconds the global brake still holds (0 = off).
  globalRetryAfter(now = Date.now()) {
    this.global = this.global.filter((t) => now - t < this.globalWindowMs);
    return this.global.length >= this.globalMax ? this.globalWindowMs - (now - this.global[0]) : 0;
  }
  // Milliseconds this client's own backoff still holds (0 = may try).
  ipRetryAfter(key, now = Date.now()) {
    const f = this.fails.get(key);
    return f && f.until > now ? f.until - now : 0;
  }
  // Milliseconds the client still has to wait (0 = may try): the longer of the two.
  retryAfter(key, now = Date.now()) { return Math.max(this.globalRetryAfter(now), this.ipRetryAfter(key, now)); }
  fail(key, now = Date.now()) {
    this.global.push(now);
    const f = this.fails.get(key) || { n: 0, until: 0 };
    f.n++;
    if (f.n >= this.free) f.until = now + Math.min(this.maxMs, this.baseMs * 2 ** (f.n - this.free));
    this.fails.delete(key); this.fails.set(key, f);
    while (this.fails.size > this.maxKeys) this.fails.delete(this.fails.keys().next().value);
  }
  // One login attempt, fully synchronous (check -> outcome -> fail/success with no await in between), so parallel
  // requests cannot all slip past a lock that an earlier one is about to set.
  // Trade-off: the global brake only turns a plain 401 into a 429 for WRONG guesses (it never blocks a correct password
  // from a client with a clean record), so a distributed flood of bad guesses cannot lock the owner out. It therefore
  // does not stop distributed guessing by itself: the per-key backoff and the minimum password length (config.js) do.
  attempt(key, correct, now = Date.now()) {
    const own = this.ipRetryAfter(key, now);
    if (own > 0) return { ok: false, wait: own };
    if (correct) { this.success(key); return { ok: true, wait: 0 }; }
    const brake = this.globalRetryAfter(now);
    this.fail(key, now);
    return { ok: false, wait: brake > 0 ? Math.max(brake, this.ipRetryAfter(key, now)) : 0 };
  }
  success(key) { this.fails.delete(key); }
}

// Whole login decision for one request. The early per-client check saves reading the body of a locked-out client;
// the real decision is limiter.attempt() after the body has arrived. -> {ok} | {ok:false, wait:ms (0 = plain wrong password)}
async function processLogin({ limiter, ip, readBody, expected }) {
  const early = limiter.ipRetryAfter(ip);
  if (early > 0) return { ok: false, wait: early };
  const body = await readBody();
  const pw = typeof body.password === 'string' && body.password.length <= 256 ? body.password : '';
  return limiter.attempt(ip, !!pw && safeEqual(pw, expected));
}

// Fixed-window request counter per key. Requests over the limit are NOT recorded, so a flood cannot grow memory.
class RateLimiter {
  constructor({ windowMs = 60 * 1000, maxKeys = 5000 } = {}) { this.windowMs = windowMs; this.maxKeys = maxKeys; this.hits = new Map(); }
  // true = over the limit (reject).
  limited(key, max, now = Date.now()) {
    const e = this.hits.get(key);
    if (!e || now - e.start >= this.windowMs) {
      this.hits.delete(key); this.hits.set(key, { start: now, n: 1 });
      while (this.hits.size > this.maxKeys) this.hits.delete(this.hits.keys().next().value);
      return max < 1;
    }
    if (e.n >= max) return true;
    e.n++;
    return false;
  }
  sweep(now = Date.now()) { for (const [k, e] of this.hits) if (now - e.start >= this.windowMs) this.hits.delete(k); }
}

// Loopback, private (RFC 1918), link-local and unique-local addresses: where a reverse proxy / Docker bridge sits.
function isPrivateAddr(addr) {
  let a = String(addr || '').toLowerCase();
  const m4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
  if (m4) a = m4[1];
  const v4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(a);
  if (v4) {
    const x = Number(v4[1]), y = Number(v4[2]);
    return x === 127 || x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 169 && y === 254);
  }
  return a === '::1' || /^f[cd][0-9a-f]{2}:/.test(a) || /^fe[89ab][0-9a-f]:/.test(a);
}
// Expands an IPv6 text address to eight 16-bit groups, or null when it is not valid IPv6 (an embedded dotted IPv4 tail is allowed).
function parseIPv6(addr) {
  let a = String(addr || '').toLowerCase();
  const z = a.indexOf('%');
  if (z >= 0) a = a.slice(0, z);
  if (!a.includes(':')) return null;
  const tail = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a);
  if (tail) {
    const o = tail.slice(2).map(Number);
    if (o.some((n) => n > 255)) return null;
    a = tail[1] + ((o[0] << 8) | o[1]).toString(16) + ':' + ((o[2] << 8) | o[3]).toString(16);
  }
  const halves = a.split('::');
  if (halves.length > 2) return null;
  const side = (s) => (s === '' ? [] : s.split(':'));
  const head = side(halves[0]), rest = halves.length === 2 ? side(halves[1]) : [];
  let groups;
  if (halves.length === 2) {
    const fill = 8 - head.length - rest.length;
    if (fill < 1) return null;
    groups = [...head, ...Array(fill).fill('0'), ...rest];
  } else groups = head;
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}
// Key for the rate / login limiters: IPv4 as is, IPv4-mapped IPv6 as the IPv4 address, any other IPv6 by its /64 prefix
// (a single subscriber normally controls a whole /64, so the full address would hand out unlimited fresh keys).
function limiterKey(addr) {
  const s = String(addr || '');
  const g = parseIPv6(s);
  if (!g) return s;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join('.');
  return g.slice(0, 4).map((x) => x.toString(16)).join(':') + '::/64';
}
// The client address: the last X-Forwarded-For value (the one the proxy appended), but only when the TCP peer is itself
// a loopback / private address. A direct connection from anywhere else cannot choose its own identity.
function clientIpOf(remoteAddress, xff) {
  const remote = remoteAddress || 'unknown';
  if (xff && isPrivateAddr(remoteAddress)) {
    const last = String(xff).split(',').pop().trim();
    if (last) return last;
  }
  return remote;
}

// Session tokens are random; only HMAC(password, token) is kept (in memory and, optionally, on disk).
// Keying the digest with the password means a password change invalidates every stored session,
// and a leaked sessions file reveals neither tokens nor anything to brute-force the password against.
class Sessions {
  constructor({ ttlMs = 30 * 24 * 3600 * 1000, max = 50, persist = null, secret = '' } = {}) {
    this.ttlMs = ttlMs; this.max = max; this.persist = persist;
    this.key = sha256('sf-session-v1:' + secret);
    this.map = new Map();   // hex(hmac(token)) -> expiry
  }
  digest(token) { return crypto.createHmac('sha256', this.key).update(String(token), 'utf8').digest('hex'); }
  load(entries, now = Date.now()) {
    for (const e of Array.isArray(entries) ? entries : []) {
      if (e && /^[0-9a-f]{64}$/.test(e.h) && Number.isFinite(e.exp) && e.exp > now) this.map.set(e.h, e.exp);
    }
  }
  dump() { return [...this.map].map(([h, exp]) => ({ h, exp })); }
  create(now = Date.now()) {
    const token = crypto.randomBytes(32).toString('base64url');
    this.map.set(this.digest(token), now + this.ttlMs);
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
    if (this.persist) this.persist(this.dump());
    return token;
  }
  valid(token, now = Date.now()) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
    const h = this.digest(token);
    const exp = this.map.get(h);
    if (!exp) return false;
    if (exp <= now) { this.map.delete(h); return false; }
    return true;
  }
  revoke(token) {
    if (typeof token !== 'string') return;
    if (this.map.delete(this.digest(token)) && this.persist) this.persist(this.dump());
  }
}

// CSRF guard for state-changing requests: a browser request must come from this same origin.
// Non-browser clients (no Origin and no Sec-Fetch-Site) pass; they carry no ambient cookie risk
// because the session cookie is SameSite=Strict and bodies must be application/json.
function sameOrigin(headers) {
  const host = headers.host;
  const origin = headers.origin;
  if (origin !== undefined) {
    if (!host || origin === 'null') return false;
    try { return new URL(origin).host.toLowerCase() === String(host).toLowerCase(); } catch { return false; }
  }
  const sfs = headers['sec-fetch-site'];
  if (sfs !== undefined) return sfs === 'same-origin';
  return true;
}
const isJson = (headers) => /^application\/json\s*(;|$)/i.test(String(headers['content-type'] || ''));

function sessionCookie(name, value, { path = '/', secure = false, maxAgeS = 0 } = {}) {
  return name + '=' + value + '; Path=' + path + '; HttpOnly; SameSite=Strict' + (secure ? '; Secure' : '') + '; Max-Age=' + maxAgeS;
}

module.exports = { safeEqual, parseCookies, LoginLimiter, processLogin, RateLimiter, isPrivateAddr, clientIpOf, limiterKey, Sessions, sameOrigin, isJson, sessionCookie };
