'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { UsageLog, totals, normalizeEntry, entryFromResult, failureReason, MAX_ENTRIES } = require('../lib/usage');
const { publicResult } = require('../lib/store');

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'sf-usage-'));
const RID = 'c'.repeat(32);
const call = (o = {}) => ({ worker: 'rank', model: 'sonnet', ok: true, input: 10, output: 20, cacheRead: 300, cacheWrite: 40, costUsd: 0.25, durationMs: 5000, turns: 2, ...o });
const entry = (o = {}) => ({ ts: '2026-03-10T10:00:00.000Z', label: 'A – B', status: 'ok', resultId: RID, elapsedMs: 60000, calls: [call()], audio: { measured: 100, embedded: 90, cached: 10, msPerTrack: 850 }, ...o });

test('usage log: append then read newest first, schema is normalised', async () => {
  const dir = await tmp();
  const log = new UsageLog(dir);
  await Promise.all([1, 2, 3].map((i) => log.append(entry({ ts: '2026-03-10T10:0' + i + ':00.000Z', label: 'S' + i }))));   // queued, not interleaved
  await log.append(entry({ ts: '2026-03-10T10:09:00.000Z', status: 'failed', reason: 'no_candidates', resultId: null, calls: [call({ worker: 'community', ok: false })] }));
  const raw = (await fs.readFile(log.file, 'utf8')).split('\n').filter(Boolean);
  assert.equal(raw.length, 4);
  raw.forEach((l) => JSON.parse(l));
  const got = await log.read();
  assert.deepEqual(got.map((e) => e.ts.slice(14, 16)), ['09', '03', '02', '01']);
  assert.equal(got[0].status, 'failed'); assert.equal(got[0].reason, 'no_candidates'); assert.equal(got[0].resultId, null);
  assert.equal(got[1].reason, null);
  assert.deepEqual(Object.keys(got[1].calls[0]).sort(), ['cacheRead', 'cacheWrite', 'costUsd', 'durationMs', 'input', 'model', 'ok', 'output', 'turns', 'worker']);
  assert.deepEqual(got[1].audio, { measured: 100, embedded: 90, cached: 10, msPerTrack: 850 });
  await fs.rm(dir, { recursive: true, force: true });
});

test('usage log: corrupt and partial lines are skipped, a partial tail does not swallow the next entry', async () => {
  const dir = await tmp();
  const log = new UsageLog(dir);
  const good = JSON.stringify(normalizeEntry(entry({ label: 'good1' })));
  await fs.writeFile(log.file, good + '\n{"ts": "broken\nnot json\n{"ts":"2026-03-10T10:00:00.000Z"}\n[]\n' + JSON.stringify(entry({ label: 'good2' })).slice(0, 40));   // last line cut off, no newline
  await log.append(entry({ label: 'good3' }));
  const got = await log.read();
  assert.deepEqual(got.map((e) => e.label), ['good3', 'good1']);
  assert.deepEqual(await new UsageLog(path.join(dir, 'missing')).read(), []);
  await fs.rm(dir, { recursive: true, force: true });
});

test('usage log: read is capped (entry count and bytes)', async () => {
  const dir = await tmp();
  const log = new UsageLog(dir);
  const lines = [];
  for (let i = 0; i < MAX_ENTRIES + 25; i++) lines.push(JSON.stringify(normalizeEntry(entry({ label: 'n' + i }))));
  await fs.writeFile(log.file, lines.join('\n') + '\n');
  const got = await log.read();
  assert.equal(got.length, MAX_ENTRIES);
  assert.equal(got[0].label, 'n' + (MAX_ENTRIES + 24));
  assert.equal((await log.read(3)).length, 3);
  // a file far above the byte cap: only the tail is read and the cut first line is dropped
  const big = JSON.stringify(normalizeEntry(entry({ label: 'x'.repeat(100) }))) + '\n';
  const total = Math.ceil((5 * 1024 * 1024) / big.length);
  await fs.writeFile(log.file, big.repeat(total));
  const tail = await log.read(100000);
  assert.ok(tail.length > 0 && tail.length < total, String(tail.length));
  await fs.rm(dir, { recursive: true, force: true });
});

test('usage log: a failing append resolves false and never throws', async () => {
  const dir = await tmp();
  const log = new UsageLog(path.join(dir, 'no', 'such', 'dir'));
  const orig = console.error; console.error = () => {};
  try { assert.equal(await log.append(entry()), false); assert.equal(await log.append({ junk: 1 }), false); } finally { console.error = orig; }
  await fs.rm(dir, { recursive: true, force: true });
});

test('usage log: backfill from stored results, once, and never raw input', async () => {
  const dir = await tmp();
  await fs.mkdir(path.join(dir, 'results'));
  const res = (id, createdAt, withUsage = true) => ({
    id, createdAt, input: { raw: 'SECRET RAW' }, seed: { artist: 'Art', title: 'Tit' }, results: [],
    stats: { elapsedMs: 1234, audio: { measured: 50, embedded: 40, cached: 10, msPerTrack: 800 }, ...(withUsage ? { usage: { calls: [call(), call({ worker: 'character', costUsd: 0.5 })], total: {} } } : {}) },
  });
  await fs.writeFile(path.join(dir, 'results', 'a'.repeat(32) + '.json'), JSON.stringify(res('a'.repeat(32), '2026-03-02T00:00:00.000Z')));
  await fs.writeFile(path.join(dir, 'results', 'b'.repeat(32) + '.json'), JSON.stringify(res('b'.repeat(32), '2026-03-01T00:00:00.000Z')));
  await fs.writeFile(path.join(dir, 'results', 'd'.repeat(32) + '.json'), JSON.stringify(res('d'.repeat(32), '2026-03-03T00:00:00.000Z', false)));   // v1: no usage
  await fs.writeFile(path.join(dir, 'results', 'e'.repeat(32) + '.json'), '{broken');
  const log = new UsageLog(dir);
  assert.equal(await log.backfill(), 2);
  const got = await log.read();
  assert.deepEqual(got.map((e) => e.resultId), ['a'.repeat(32), 'b'.repeat(32)]);
  assert.equal(got[0].ts, '2026-03-02T00:00:00.000Z'); assert.equal(got[0].label, 'Art – Tit'); assert.equal(got[0].elapsedMs, 1234);
  assert.equal(got[0].calls.length, 2); assert.equal(got[0].audio.measured, 50); assert.equal(got[0].backfilled, true);
  assert.ok(!(await fs.readFile(log.file, 'utf8')).includes('SECRET RAW'));
  await log.append(entry({ label: 'new' }));
  assert.equal(await log.backfill(), 0);                           // file exists: untouched
  assert.equal((await log.read()).length, 3);
  assert.equal(entryFromResult({ id: RID, seed: { artist: 'a', title: 't' }, stats: {} }), null);
  await fs.rm(dir, { recursive: true, force: true });
});

test('usage totals: tokens, cost, duration for today / last 7 days / all (fixed clock)', () => {
  const now = Date.parse('2026-03-10T12:00:00.000Z');   // 15:00 in Istanbul
  const e = (ts, o) => normalizeEntry(entry({ ts, ...o }));
  const items = [
    e('2026-03-10T09:30:00.000Z', { elapsedMs: 1000, calls: [call({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4, costUsd: 0.1 })] }),                 // today
    e('2026-03-09T21:30:00.000Z', { elapsedMs: 2000, status: 'failed', reason: 'internal', calls: [call({ input: 10, output: 20, cacheRead: 30, cacheWrite: 40, costUsd: 0.2 }), call({ costUsd: 0.05, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })] }),   // 00:30 Mar 10 in Istanbul: today
    e('2026-03-09T20:30:00.000Z', { elapsedMs: 4000, calls: [call({ input: 100, output: 200, cacheRead: 300, cacheWrite: 400, costUsd: 0.4 })] }),        // 23:30 Mar 9 in Istanbul: not today, within 7 days
    e('2026-03-03T11:59:00.000Z', { elapsedMs: 8000, calls: [call({ input: 1000, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0.8 })] }),               // just over 7 days
  ];
  const t = totals(items, now);
  assert.equal(t.today.searches, 2); assert.equal(t.today.failed, 1);
  assert.deepEqual(t.today.tokens, { input: 11, output: 22, cacheRead: 33, cacheWrite: 44, total: 110 });
  assert.equal(t.today.costUsd, 0.35); assert.equal(t.today.durationMs, 3000);
  assert.equal(t.last7d.searches, 3); assert.equal(t.last7d.tokens.total, 110 + 1000); assert.equal(t.last7d.costUsd, 0.75); assert.equal(t.last7d.durationMs, 7000);
  assert.equal(t.all.searches, 4); assert.equal(t.all.tokens.input, 1111); assert.equal(t.all.costUsd, 1.55); assert.equal(t.all.durationMs, 15000);
  assert.equal(totals([], now).all.searches, 0);
});

test('usage: failure reasons are generic categories; the public projection exposes no usage', () => {
  assert.equal(failureReason({ reason: 'catalog_unreachable', message: 'x' }), 'catalog_unreachable');
  assert.equal(failureReason(new Error('claude exited: SECRET STDERR')), 'internal');
  assert.equal(normalizeEntry(entry({ status: 'failed', reason: 'SECRET STDERR' })).reason, 'internal');
  const pub = JSON.stringify(publicResult({
    id: RID, createdAt: 'x', seed: { title: 't', artist: 'a' }, results: [],
    stats: { elapsedMs: 1, usage: { calls: [call()], total: { input: 1, costUsd: 9 } }, audio: { status: 'ok', measured: 1, msPerTrack: 5, embedded: 3 } },
  }));
  assert.ok(!/usage|costUsd|cacheRead|msPerTrack|embedded/.test(pub), pub);
});
