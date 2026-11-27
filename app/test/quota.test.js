'use strict';
// Daily caps of public mode: counting, refunds, the day boundary, what reaches the disk, and how a public search request
// becomes a job (paid, joined or cache only). The queue is the real JobQueue; the search itself is a stub.
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Quota, submitPublic, meteredRun, limitError, cleanState, KEEP_DAYS } = require('../lib/quota');
const { JobQueue } = require('../lib/jobs');
const { dayKey } = require('../lib/usage');

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'sf-quota-'));
const tick = () => new Promise((r) => setImmediate(r));
const ref = (text) => ({ ok: true, kind: 'text', text });
// 2026-11-27 12:00 in Istanbul (UTC+3)
const NOON = Date.parse('2026-11-27T09:00:00Z');

test('quota: the daily cap counts all visitors, the address cap each one', async () => {
  const q = new Quota({ dir: await tmp(), dailyMax: 4, ipMax: 2, now: () => NOON });
  assert.equal(q.check('1.1.1.1'), null);
  q.take('1.1.1.1'); q.take('1.1.1.1');
  assert.equal(q.check('1.1.1.1'), 'ip');
  assert.equal(q.check('2.2.2.2'), null);
  q.take('2.2.2.2'); q.take('3.3.3.3');
  assert.equal(q.check('4.4.4.4'), 'day');          // 4 of 4 used, whoever asks
  assert.equal(q.check('1.1.1.1'), 'day');          // the daily cap is reported first
  const s = q.snapshot();
  assert.equal(s.used, 4); assert.equal(s.history['2026-11-27'].runs, 4);
});

test('quota: a refund gives the slot back to the day and to the address', async () => {
  const q = new Quota({ dir: await tmp(), dailyMax: 1, ipMax: 1, now: () => NOON });
  const c = q.take('1.1.1.1');
  assert.equal(q.check('1.1.1.1'), 'day');
  q.refund(c);
  assert.equal(q.check('1.1.1.1'), null);
  assert.equal(q.snapshot().used, 0);
  assert.equal(q.snapshot().history['2026-11-27'].runs, 0);
  assert.deepEqual(q.state.ips, {});                 // emptied entries are dropped
  q.refund(c);                                        // a second refund cannot go below zero
  assert.equal(q.snapshot().used, 0);
});

test('quota: zero caps refuse every paid search', async () => {
  const q = new Quota({ dir: await tmp(), dailyMax: 0, ipMax: 3, now: () => NOON });
  assert.equal(q.check('1.1.1.1'), 'day');
  const r = new Quota({ dir: await tmp(), dailyMax: 10, ipMax: 0, now: () => NOON });
  assert.equal(r.check('1.1.1.1'), 'ip');
});

test('quota: a new day (Istanbul midnight) starts from zero with a new salt and keeps the history', async () => {
  let now = Date.parse('2026-11-27T20:59:00Z');      // 23:59 Istanbul
  const q = new Quota({ dir: await tmp(), dailyMax: 1, ipMax: 1, now: () => now });
  const c = q.take('1.1.1.1');
  const salt = q.state.salt;
  assert.equal(q.check('1.1.1.1'), 'day');
  now = Date.parse('2026-11-27T21:01:00Z');           // 00:01 the next day
  assert.equal(q.check('1.1.1.1'), null);
  assert.notEqual(q.state.salt, salt);
  assert.equal(q.state.day, '2026-11-28');
  assert.equal(q.snapshot().history['2026-11-27'].runs, 1);
  q.refund(c);                                        // yesterday's charge only corrects yesterday's history
  assert.equal(q.snapshot().history['2026-11-27'].runs, 0);
  assert.equal(q.snapshot().used, 0);
});

test('quota: the history keeps the last KEEP_DAYS days', async () => {
  let now = NOON;
  const q = new Quota({ dir: await tmp(), dailyMax: 5, ipMax: 5, now: () => now });
  for (let i = 0; i < KEEP_DAYS + 5; i++) { now = NOON + i * 24 * 3600 * 1000; q.take('1.1.1.1'); }
  const days = Object.keys(q.snapshot().history);
  assert.equal(days.length, KEEP_DAYS);
  assert.ok(days.includes(dayKey(now)));
});

test('quota: counters survive a restart; addresses reach the disk only as salted hashes', async () => {
  const dir = await tmp();
  const q = new Quota({ dir, dailyMax: 10, ipMax: 3, now: () => NOON });
  q.take('203.0.113.7'); q.take('203.0.113.7'); q.note('cacheHits'); q.note('deniedIp');
  await q.flush();
  const text = await fs.readFile(path.join(dir, 'quota.json'), 'utf8');
  assert.ok(!text.includes('203.0.113'), text);
  assert.deepEqual(JSON.parse(text).limits, { daily: 10, perIp: 3 });
  const r = new Quota({ dir, dailyMax: 10, ipMax: 3, now: () => NOON });
  await r.load();
  assert.equal(r.snapshot().used, 2);
  assert.equal(r.check('203.0.113.7'), null);
  r.take('203.0.113.7');
  assert.equal(r.check('203.0.113.7'), 'ip');           // the same address is recognised after the restart
  const h = r.snapshot().history['2026-11-27'];
  assert.deepEqual(h, { runs: 3, cacheHits: 1, deniedDay: 0, deniedIp: 1 });
  await r.flush();
  assert.ok(!(await fs.readdir(dir)).some((f) => f.endsWith('.tmp')));
});

test('quota: a corrupt or foreign state file is not trusted', async () => {
  const dir = await tmp();
  await fs.writeFile(path.join(dir, 'quota.json'), '{"day":"2026-11-27","salt":"x","used":999}');
  const q = new Quota({ dir, dailyMax: 10, ipMax: 3, now: () => NOON });
  const err = console.error; console.error = () => {};
  try { await q.load(); } finally { console.error = err; }
  assert.equal(q.snapshot().used, 0);
  assert.ok((await fs.readdir(dir)).includes('quota.json.bad'));      // kept aside, not overwritten
  assert.equal(cleanState(null), null);
  const ok = cleanState({ day: '2026-11-27', salt: 'a'.repeat(32), used: -5, ips: { ['b'.repeat(24)]: 2, bad: 9 }, history: { nope: {}, '2026-11-26': { runs: 'x', cacheHits: 2 } } });
  assert.equal(ok.used, 0);
  assert.deepEqual(ok.ips, { ['b'.repeat(24)]: 2 });
  assert.deepEqual(ok.history, { '2026-11-26': { runs: 0, cacheHits: 2, deniedDay: 0, deniedIp: 0 } });
});

// ---------- request -> job ----------
function harness({ dailyMax = 2, ipMax = 1, maxWaiting = 3, search } = {}) {
  return (async () => {
    const quota = new Quota({ dir: await tmp(), dailyMax, ipMax, now: () => NOON });
    const seen = [];
    const gate = [];
    // Default search: waits until released, then reaches the paid part unless the payload is cache only.
    const fake = search || (async (payload, emit, deps) => {
      seen.push(payload);
      await new Promise((r) => gate.push(r));
      if (payload.cacheOnly) throw limitError(payload.cacheOnly);
      deps.onStart();
      return { id: 'f'.repeat(32), cached: false };
    });
    const queue = new JobQueue({ run: (p, emit) => meteredRun(fake, quota)(p, emit, {}), maxWaiting });
    const lookups = new JobQueue({ run: (p, emit) => meteredRun(fake, quota)(p, emit, {}), maxWaiting: 4 });
    const release = async () => { while (!gate.length) await tick(); gate.shift()(); await tick(); await tick(); };
    return { quota, queue, lookups, seen, release };
  })();
}
const done = async (job) => { while (job.status === 'queued' || job.status === 'running') await tick(); return job; };

test('submitPublic: a paid search takes a slot; the same song already running is joined for free', async () => {
  const { quota, queue, lookups, release } = await harness({ dailyMax: 5, ipMax: 3 });
  const a = submitPublic({ quota, queue, lookups, ip: '1.1.1.1', ref: ref('Artist - Song'), raw: 'Artist - Song', refresh: false });
  const b = submitPublic({ quota, queue, lookups, ip: '2.2.2.2', ref: ref('ARTIST - song'), raw: 'ARTIST - song', refresh: false });
  assert.equal(a, b);
  assert.equal(quota.snapshot().used, 1);
  await release(); await done(a);
  assert.equal(a.status, 'done');
  assert.equal(quota.snapshot().used, 1);              // it reached the paid part: the slot stays used
});

test('submitPublic: over a cap the search runs cache only and stops with the limit code', async () => {
  const { quota, queue, lookups, seen, release } = await harness({ dailyMax: 5, ipMax: 1 });
  const a = submitPublic({ quota, queue, lookups, ip: '1.1.1.1', ref: ref('a - a'), raw: 'a - a', refresh: false });
  const b = submitPublic({ quota, queue, lookups, ip: '1.1.1.1', ref: ref('b - b'), raw: 'b - b', refresh: true });
  assert.notEqual(a, b);
  assert.equal(quota.snapshot().used, 1);              // the second one took no slot
  await release(); await done(a);
  await release(); await done(b);
  assert.equal(seen[1].cacheOnly, 'ip');
  assert.equal(seen[1].refresh, false);                // a cache-only search never bypasses the cache
  assert.equal(seen[1].charge, undefined);
  assert.equal(b.status, 'error'); assert.equal(b.code, 'limit_ip');
  const fail = b.events.find((e) => e.t === 'fail');
  assert.deepEqual(fail, { t: 'fail', error: limitError('ip').message, code: 'limit_ip' });
  assert.equal(quota.snapshot().history['2026-11-27'].deniedIp, 1);
});

test('submitPublic: the daily cap reports limit_day', async () => {
  const { quota, queue, lookups, release } = await harness({ dailyMax: 1, ipMax: 5 });
  const a = submitPublic({ quota, queue, lookups, ip: '1.1.1.1', ref: ref('a - a'), raw: 'a - a', refresh: false });
  const b = submitPublic({ quota, queue, lookups, ip: '2.2.2.2', ref: ref('b - b'), raw: 'b - b', refresh: false });
  await release(); await done(a); await release(); await done(b);
  assert.equal(b.code, 'limit_day');
  assert.equal(quota.snapshot().history['2026-11-27'].deniedDay, 1);
});

test('submitPublic: a full queue refuses and gives the slot back', async () => {
  const { quota, queue, lookups } = await harness({ dailyMax: 10, ipMax: 10, maxWaiting: 1 });
  submitPublic({ quota, queue, lookups, ip: '1.1.1.1', ref: ref('a - a'), raw: 'a', refresh: false });
  submitPublic({ quota, queue, lookups, ip: '1.1.1.1', ref: ref('b - b'), raw: 'b', refresh: false });
  assert.equal(quota.snapshot().used, 2);
  assert.throws(() => submitPublic({ quota, queue, lookups, ip: '1.1.1.1', ref: ref('c - c'), raw: 'c', refresh: false }), (e) => e.status === 503);
  assert.equal(quota.snapshot().used, 2);
});

test('submitPublic: cache-only lookups run in their own lane, one pending per address', async () => {
  const { quota, queue, lookups, seen, release } = await harness({ dailyMax: 1, ipMax: 1, maxWaiting: 1 });
  const paid = submitPublic({ quota, queue, lookups, ip: '1.1.1.1', ref: ref('a - a'), raw: 'a', refresh: false });
  // the daily cap is full: these never touch the paid queue, so it still has its one waiting place
  const l1 = submitPublic({ quota, queue, lookups, ip: '2.2.2.2', ref: ref('b - b'), raw: 'b', refresh: false });
  const l2 = submitPublic({ quota, queue, lookups, ip: '3.3.3.3', ref: ref('c - c'), raw: 'c', refresh: false });
  assert.equal(queue.pending().length, 1);
  assert.equal(lookups.pending().length, 2);
  assert.ok(lookups.get(l1.id) && lookups.get(l2.id) && queue.get(paid.id));
  // a second lookup from the same address while the first is pending: refused for that client only
  assert.throws(() => submitPublic({ quota, queue, lookups, ip: '2.2.2.2', ref: ref('d - d'), raw: 'd', refresh: false }), (e) => e.status === 429 && e.user);
  // the same song from another capped address joins the pending lookup
  assert.equal(submitPublic({ quota, queue, lookups, ip: '4.4.4.4', ref: ref('B - B'), raw: 'B', refresh: false }), l1);
  // the lookup lane does not wait for the paid search: both have started before anything finished
  await tick(); await tick();
  assert.equal(seen.length, 2);
  assert.equal(seen[1].cacheOnly, 'day');
  await release(); await release(); await done(l1);
  assert.equal(l1.code, 'limit_day');
  assert.equal(paid.status, 'done');
  // once it finished, the same address may look up again
  const l3 = submitPublic({ quota, queue, lookups, ip: '2.2.2.2', ref: ref('d - d'), raw: 'd', refresh: false });
  assert.ok(lookups.get(l3.id));
});

test('meteredRun: a cache hit or an unrecognised song gives the slot back; a started search keeps it', async () => {
  const quota = new Quota({ dir: await tmp(), dailyMax: 5, ipMax: 5, now: () => NOON });
  const cached = meteredRun(async () => ({ id: 'x', cached: true }), quota);
  await cached({ charge: quota.take('1.1.1.1') }, () => {}, {});
  assert.equal(quota.snapshot().used, 0);
  assert.equal(quota.snapshot().history['2026-11-27'].cacheHits, 1);

  const unknown = meteredRun(async () => { const e = new Error('Şarkı bulunamadı.'); e.user = true; throw e; }, quota);
  await assert.rejects(unknown({ charge: quota.take('1.1.1.1') }, () => {}, {}));
  assert.equal(quota.snapshot().used, 0);

  const failsLate = meteredRun(async (p, emit, deps) => { deps.onStart(); throw new Error('claude zaman aşımı'); }, quota);
  await assert.rejects(failsLate({ charge: quota.take('1.1.1.1') }, () => {}, {}));
  assert.equal(quota.snapshot().used, 1);              // the paid part ran: the money is spent, the slot stays used

  // without a quota (password or local mode) it is a plain pass-through
  const plain = meteredRun(async (p, emit, deps) => { assert.equal(typeof deps.onStart, 'function'); return { id: 'y', cached: true }; }, null);
  assert.deepEqual(await plain({}, () => {}, {}), { id: 'y', cached: true });
});

test('jobs: only the known limit codes reach the client', async () => {
  const q = new JobQueue({ run: async () => { const e = new Error('x'); e.user = true; e.code = 'ECONNRESET'; throw e; } });
  const j = await done(q.submit({}, 'k'));
  assert.equal(j.code, null);
  assert.deepEqual(j.events.find((e) => e.t === 'fail'), { t: 'fail', error: 'x' });
});
