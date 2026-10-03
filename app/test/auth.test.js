'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const a = require('../lib/auth');
const { basePath, load } = require('../lib/config');
const { JobQueue } = require('../lib/jobs');

test('safeEqual', () => {
  assert.equal(a.safeEqual('correct horse', 'correct horse'), true);
  assert.equal(a.safeEqual('correct horse', 'correct horsf'), false);
  assert.equal(a.safeEqual('short', 'a much longer password'), false);
  assert.equal(a.safeEqual('', ''), true);
  assert.equal(a.safeEqual(undefined, 'x'), false);
  assert.equal(a.safeEqual({}, 'x'), false);
});

test('parseCookies', () => {
  assert.equal(a.parseCookies('a=1; sf_session=tok; b=2').sf_session, 'tok');
  assert.equal(a.parseCookies('sf_session=first; sf_session=second').sf_session, 'first');
  assert.equal(a.parseCookies(undefined).sf_session, undefined);
  assert.equal(a.parseCookies('__proto__=x').polluted, undefined);
  assert.equal(a.parseCookies('x'.repeat(9000)).x, undefined);
});

test('LoginLimiter: per-client backoff grows, success resets', () => {
  const l = new a.LoginLimiter({ free: 3, baseMs: 1000, maxMs: 8000 });
  let now = 1_000_000;
  l.fail('ip', now); l.fail('ip', now);
  assert.equal(l.retryAfter('ip', now), 0);
  l.fail('ip', now);
  assert.equal(l.retryAfter('ip', now), 1000);
  assert.equal(l.retryAfter('other', now), 0);
  now += 1000;
  assert.equal(l.retryAfter('ip', now), 0);
  l.fail('ip', now);
  assert.equal(l.retryAfter('ip', now), 2000);
  for (let i = 0; i < 10; i++) l.fail('ip', now);
  assert.equal(l.retryAfter('ip', now), 8000);
  l.success('ip');
  assert.equal(l.retryAfter('ip', now), 0);
});

test('LoginLimiter: global brake', () => {
  const l = new a.LoginLimiter({ globalMax: 5, globalWindowMs: 60000 });
  const now = 5_000_000;
  for (let i = 0; i < 5; i++) l.fail('ip' + i, now);
  assert.ok(l.retryAfter('fresh-ip', now + 1000) > 0);
  assert.equal(l.retryAfter('fresh-ip', now + 61000), 0);
});

test('Sessions: random tokens, expiry, revoke, persistence of hashes only', () => {
  let saved = null;
  const s = new a.Sessions({ ttlMs: 1000, secret: 'pw-1', persist: (list) => { saved = list; } });
  const now = 10_000;
  const tok = s.create(now);
  assert.match(tok, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(tok, s.create(now));
  assert.equal(s.valid(tok, now + 500), true);
  assert.equal(s.valid(tok + 'x', now), false);
  assert.equal(s.valid('', now), false);
  assert.equal(s.valid(undefined, now), false);
  assert.equal(JSON.stringify(saved).includes(tok), false);
  const s2 = new a.Sessions({ ttlMs: 1000, secret: 'pw-1' });
  s2.load(saved, now);
  assert.equal(s2.valid(tok, now + 500), true);
  // a changed password invalidates persisted sessions
  const s3 = new a.Sessions({ ttlMs: 1000, secret: 'pw-2' });
  s3.load(saved, now);
  assert.equal(s3.valid(tok, now + 500), false);
  assert.equal(s.valid(tok, now + 1500), false);
  const t2 = s.create(now); s.revoke(t2);
  assert.equal(s.valid(t2, now), false);
});

test('sameOrigin / isJson (CSRF guard)', () => {
  assert.equal(a.sameOrigin({ host: 'tools.ziroo.net', origin: 'https://tools.ziroo.net' }), true);
  assert.equal(a.sameOrigin({ host: 'localhost:8080', origin: 'http://localhost:8080' }), true);
  assert.equal(a.sameOrigin({ host: 'tools.ziroo.net', origin: 'https://evil.example' }), false);
  assert.equal(a.sameOrigin({ host: 'tools.ziroo.net', origin: 'null' }), false);
  assert.equal(a.sameOrigin({ host: 'tools.ziroo.net', origin: 'garbage' }), false);
  assert.equal(a.sameOrigin({ host: 'tools.ziroo.net', 'sec-fetch-site': 'cross-site' }), false);
  assert.equal(a.sameOrigin({ host: 'tools.ziroo.net', 'sec-fetch-site': 'same-origin' }), true);
  assert.equal(a.sameOrigin({ host: 'tools.ziroo.net' }), true);   // curl & co.
  assert.equal(a.isJson({ 'content-type': 'application/json; charset=utf-8' }), true);
  assert.equal(a.isJson({ 'content-type': 'text/plain' }), false);
  assert.equal(a.isJson({ 'content-type': 'application/x-www-form-urlencoded' }), false);
  assert.equal(a.isJson({}), false);
});

test('sessionCookie flags', () => {
  const c = a.sessionCookie('sf_session', 'tok', { path: '/song-finder/', secure: true, maxAgeS: 60 });
  assert.equal(c, 'sf_session=tok; Path=/song-finder/; HttpOnly; SameSite=Strict; Secure; Max-Age=60');
  assert.equal(a.sessionCookie('sf_session', 'tok').includes('Secure'), false);
});

test('config: base path and bind address', () => {
  assert.equal(basePath(''), '');
  assert.equal(basePath('/'), '');
  assert.equal(basePath('/song-finder/'), '/song-finder');
  assert.throws(() => basePath('song-finder'));
  assert.throws(() => basePath('/a b'));
  assert.equal(load({}).HOST, '127.0.0.1');
  assert.equal(load({ HOST: '0.0.0.0' }).HOST, '127.0.0.1');   // no password: loopback only, HOST ignored
  assert.equal(load({ APP_PASSWORD: 'x'.repeat(16) }).HOST, '0.0.0.0');
  assert.equal(load({ SF_MODEL_RANK: 'opus; rm -rf /' }).MODEL_RANK, 'sonnet');
  assert.equal(load({ SHARE_RESULTS: '0' }).SHARE_RESULTS, false);
  assert.equal(load({}).SHARE_RESULTS, true);
});

test('JobQueue: one at a time, 3 waiting, then busy; duplicates share a job', async () => {
  const gates = [];
  const q = new JobQueue({ run: () => new Promise((res) => gates.push(res)), maxWaiting: 3 });
  const j1 = q.submit({}, 'a');
  assert.equal(q.submit({}, 'a'), j1);
  q.submit({}, 'b'); q.submit({}, 'c'); q.submit({}, 'd');
  assert.throws(() => q.submit({}, 'e'), (e) => e.user === true && e.status === 503 && /meşgul/.test(e.message));
  await new Promise((r) => setImmediate(r));
  assert.equal(j1.status, 'running');
  assert.equal(gates.length, 1);
  gates[0]({ id: 'r1', cached: false });
  await new Promise((r) => setImmediate(r));
  assert.equal(j1.status, 'done');
  assert.equal(j1.events.at(-1).t, 'done');
  assert.equal(gates.length, 2);
  assert.doesNotThrow(() => q.submit({}, 'e'));
});

// ---------- login throttle: atomic decision ----------
const delayed = (body, ms = 20) => () => new Promise((r) => setTimeout(() => r(body), ms));

test('processLogin: parallel wrong guesses with delayed bodies cannot all be evaluated (no check-then-await race)', async () => {
  const l = new a.LoginLimiter({ free: 3, baseMs: 60000, maxMs: 60000, globalMax: 1000 });
  const wrong = (i) => a.processLogin({ limiter: l, ip: '1.2.3.4', readBody: delayed({ password: 'guess' + i }), expected: 'secret' });
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => wrong(i)));
  assert.equal(results.filter((r) => !r.ok && r.wait === 0).length, 3);       // only `free` guesses are judged
  assert.equal(results.filter((r) => !r.ok && r.wait > 0).length, 9);         // the rest are throttled after their bodies arrive
  // a correct password racing the lock does not slip through either
  const late = await a.processLogin({ limiter: l, ip: '1.2.3.4', readBody: delayed({ password: 'secret' }), expected: 'secret' });
  assert.equal(late.ok, false); assert.ok(late.wait > 0);
});

test('processLogin: correct password wins for a clean client while the global brake is on; wrong ones are still rejected', async () => {
  const l = new a.LoginLimiter({ free: 3, globalMax: 4, globalWindowMs: 60000 });
  for (let i = 0; i < 4; i++) l.fail('attacker' + i);
  assert.ok(l.globalRetryAfter() > 0);
  const run = (ip, password) => a.processLogin({ limiter: l, ip, readBody: delayed({ password }, 1), expected: 'secret' });
  assert.deepEqual(await run('owner', 'secret'), { ok: true, wait: 0 });
  const bad = await run('other', 'nope');
  assert.equal(bad.ok, false); assert.ok(bad.wait > 0);                        // 429 while the brake holds
  assert.equal(l.ipRetryAfter('other') >= 0, true);
  // the client's own lock still beats a correct password
  const l2 = new a.LoginLimiter({ free: 1, baseMs: 60000, globalMax: 100 });
  assert.equal((await a.processLogin({ limiter: l2, ip: 'x', readBody: delayed({ password: 'bad' }, 1), expected: 'secret' })).wait, 0);
  assert.equal((await a.processLogin({ limiter: l2, ip: 'x', readBody: delayed({ password: 'secret' }, 1), expected: 'secret' })).ok, false);
});

test('LoginLimiter.attempt: plain wrong password is 401-like (wait 0) until a lock or the brake applies', () => {
  const l = new a.LoginLimiter({ free: 3 });
  assert.deepEqual(l.attempt('ip', false), { ok: false, wait: 0 });
  assert.equal(l.attempt('ip', true).ok, true);
  assert.equal(l.fails.has('ip'), false);
});

test('JobQueue: the event cap never drops the terminal event', async () => {
  const { MAX_EVENTS, terminalEvent } = require('../lib/jobs');
  const q = new JobQueue({ run: async (p, emit) => { for (let i = 0; i < MAX_EVENTS * 2; i++) emit({ t: 'activity', i }); return { id: 'r1', cached: false }; } });
  const job = q.submit({}, 'k');
  while (job.status === 'queued' || job.status === 'running') await new Promise((r) => setTimeout(r, 5));
  assert.equal(job.status, 'done');
  assert.ok(job.events.length <= MAX_EVENTS + 1);
  assert.deepEqual(job.events[job.events.length - 1], { t: 'done', id: 'r1', cached: false });
  assert.deepEqual(terminalEvent(job), { t: 'done', id: 'r1', cached: false });

  const q2 = new JobQueue({ run: async (p, emit) => { for (let i = 0; i < MAX_EVENTS + 50; i++) emit({ t: 'activity', i }); const e = new Error('x'); e.user = true; throw e; } });
  const j2 = q2.submit({}, 'k2');
  while (j2.status === 'queued' || j2.status === 'running') await new Promise((r) => setTimeout(r, 5));
  assert.equal(j2.events[j2.events.length - 1].t, 'fail');
  assert.deepEqual(terminalEvent(j2), { t: 'fail', error: 'x' });
});

// ---------- rate limiter, client address, atomic writes ----------
test('RateLimiter: over-limit requests are not recorded, the window resets', () => {
  const r = new a.RateLimiter({ windowMs: 1000 });
  for (let i = 0; i < 3; i++) assert.equal(r.limited('k', 3, 100), false);
  for (let i = 0; i < 5000; i++) assert.equal(r.limited('k', 3, 200), true);
  assert.equal(r.hits.get('k').n, 3);                    // a flood does not grow the counter
  assert.equal(r.limited('other', 3, 200), false);
  assert.equal(r.limited('k', 3, 1100), false);          // new window
  r.sweep(5000);
  assert.equal(r.hits.size, 0);
  const small = new a.RateLimiter({ windowMs: 1000, maxKeys: 3 });
  for (let i = 0; i < 10; i++) small.limited('k' + i, 1, 0);
  assert.ok(small.hits.size <= 3);
});

test('clientIpOf: X-Forwarded-For only from loopback / private peers', () => {
  assert.equal(a.clientIpOf('127.0.0.1', '9.9.9.9, 203.0.113.5'), '203.0.113.5');
  assert.equal(a.clientIpOf('::1', '203.0.113.5'), '203.0.113.5');
  assert.equal(a.clientIpOf('::ffff:172.18.0.1', '203.0.113.5'), '203.0.113.5');
  assert.equal(a.clientIpOf('10.1.2.3', '203.0.113.5'), '203.0.113.5');
  assert.equal(a.clientIpOf('192.168.1.9', '203.0.113.5'), '203.0.113.5');
  assert.equal(a.clientIpOf('fd12::1', '203.0.113.5'), '203.0.113.5');
  assert.equal(a.clientIpOf('198.51.100.9', '203.0.113.5'), '198.51.100.9');      // public peer cannot choose its identity
  assert.equal(a.clientIpOf('::ffff:8.8.8.8', '1.1.1.1'), '::ffff:8.8.8.8');
  assert.equal(a.clientIpOf('172.32.0.1', '1.1.1.1'), '172.32.0.1');              // just outside 172.16/12
  assert.equal(a.clientIpOf('127.0.0.1', undefined), '127.0.0.1');
  assert.equal(a.clientIpOf(undefined, '1.1.1.1'), 'unknown');
});

test('limiterKey: IPv6 is keyed on its /64, IPv4 and mapped IPv4 as IPv4', () => {
  const k = a.limiterKey;
  assert.equal(k('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), k('2001:db8:1:2::1'));      // same /64
  assert.equal(k('2001:db8:1:2:0:0:0:1'), k('2001:0db8:0001:0002::ffff'));         // expanded vs compressed
  assert.notEqual(k('2001:db8:1:2::1'), k('2001:db8:1:3::1'));                     // different /64
  assert.notEqual(k('2001:db8:1:2::1'), k('2001:db8:2:2::1'));
  assert.equal(k('2001:DB8::1'), k('2001:db8:0:0:5::9'));                          // case, and "::" inside the prefix
  assert.equal(k('fe80::1%eth0'), k('fe80::2'));                                   // zone id ignored
  assert.equal(k('::ffff:203.0.113.5'), '203.0.113.5');
  assert.equal(k('::ffff:cb00:7105'), '203.0.113.5');
  assert.equal(k('203.0.113.5'), '203.0.113.5');
  assert.equal(k('::1'), k('0:0:0:0:1:2:3:4'));
  assert.notEqual(k('2001:db8::1'), k('203.0.113.5'));
  assert.equal(k('unknown'), 'unknown');
  assert.equal(k('1:2:3:4:5:6:7:8:9'), '1:2:3:4:5:6:7:8:9');                       // invalid: left as is
  // a limiter keyed this way: guesses from one /64 share one backoff
  const l = new a.LoginLimiter({ free: 1, baseMs: 60000 });
  l.fail(k('2001:db8:1:2::1'));
  assert.ok(l.ipRetryAfter(k('2001:db8:1:2:9::7')) > 0);
  assert.equal(l.ipRetryAfter(k('2001:db8:1:3::1')), 0);
});

test('config: APP_PASSWORD must be at least 16 characters', () => {
  assert.throws(() => load({ APP_PASSWORD: 'kisa-parola' }), /en az 16 karakter/);
  assert.throws(() => load({ APP_PASSWORD: 'x'.repeat(15) }), /randomBytes/);
  assert.equal(load({ APP_PASSWORD: 'x'.repeat(16) }).APP_PASSWORD, 'x'.repeat(16));
  assert.equal(load({}).APP_PASSWORD, '');   // no password: login off, loopback only, no length rule
});

test('SerialWriter: concurrent writes are atomic, ordered, and leave no temp files', async () => {
  const fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path');
  const { SerialWriter } = require('../lib/store');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-w-'));
  try {
    const file = path.join(dir, 'sessions.json');
    const w = new SerialWriter(file);
    await Promise.all(Array.from({ length: 40 }, (_, i) => w.write(JSON.stringify({ n: i, pad: 'x'.repeat(50000) }))));
    assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).n, 39);       // the last call wins
    assert.deepEqual(await fs.readdir(dir), ['sessions.json']);
    // a failing write does not wedge the chain
    const bad = new SerialWriter(path.join(dir, 'missing-dir', 'x.json'));
    await assert.rejects(bad.write('1'));
    await assert.rejects(bad.write('2'));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
