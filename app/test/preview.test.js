'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPreviewCache, deezerBacklogMs } = require('../lib/catalog');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('preview cache: TTL cache, in-flight coalescing, bounded size', async () => {
  let clock = 1000, calls = 0;
  const get = createPreviewCache({
    fetchPreview: async (id) => { calls++; await sleep(10); return id === '9' ? null : 'https://cdnt-preview.dzcdn.net/' + id + '.mp3'; },
    backlogMs: () => 0, ttlMs: 60000, maxEntries: 3, now: () => clock,
  });
  const [x, y, z] = await Promise.all([get('1'), get('1'), get(1)]);   // three callers, one lookup
  assert.equal(x, 'https://cdnt-preview.dzcdn.net/1.mp3'); assert.equal(y, x); assert.equal(z, x);
  assert.equal(calls, 1);
  assert.equal(await get('1'), x); assert.equal(calls, 1);              // cached
  clock += 59000; await get('1'); assert.equal(calls, 1);
  clock += 2000; await get('1'); assert.equal(calls, 2);                // TTL expired
  assert.equal(await get('9'), null); assert.equal(await get('9'), null);   // "no preview" is cached too
  assert.equal(calls, 3);
  await get('2'); await get('3'); await get('4');                        // maxEntries 3: the oldest are evicted
  const before = calls;
  await get('1'); assert.equal(calls, before + 1);
});

test('preview cache: errors are not cached and do not wedge later calls', async () => {
  let n = 0;
  const get = createPreviewCache({ fetchPreview: async () => { n++; if (n === 1) throw new Error('boom'); return 'u'; }, backlogMs: () => 0 });
  await assert.rejects(get('5'), /boom/);
  assert.equal(await get('5'), 'u');
});

test('preview cache: a backlogged Deezer gate answers "busy" instead of queueing, but cache hits and in-flight joins still work', async () => {
  let backlog = 0, calls = 0, release;
  const gate = new Promise((r) => { release = r; });
  const get = createPreviewCache({ fetchPreview: async () => { calls++; await gate; return 'u'; }, backlogMs: () => backlog, maxBacklogMs: 1500 });
  const first = get('7');                         // goes out (backlog 0) and is now in flight
  backlog = 5000;
  const joined = get('7');                        // coalesced: no new slot reserved
  await assert.rejects(get('8'), (e) => e.busy === true);   // a new lookup would queue behind 5 s of work: refused
  assert.equal(calls, 1);
  release();
  assert.equal(await first, 'u'); assert.equal(await joined, 'u');
  assert.equal(await get('7'), 'u');              // cached: served even while backlogged
  backlog = 1500;                                  // at the cap is still allowed
  await assert.doesNotReject(get('10'));
});

test('deezerBacklogMs is non-negative and idle at start', () => {
  assert.equal(deezerBacklogMs(), 0);
});
