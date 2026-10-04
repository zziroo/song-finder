'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { previewAudioUrl, fromDeezer } = require('../lib/catalog');
const { AudioSession, EmbeddingCache, trackKey, cosine, workerEnv, DIM } = require('../lib/audio');
const { sniff } = require('../lib/audio-worker');

const DZ = 'https://cdnt-preview.dzcdn.net/api/1/1/5/9/7/0/abc.mp3?hdnea=exp=1~hmac=ff';

test('previewAudioUrl: only the preview hosts the catalogue APIs hand out', () => {
  assert.equal(previewAudioUrl(DZ), DZ);
  assert.ok(previewAudioUrl('https://cdns-preview-d.dzcdn.net/stream/c-deda7fa9316d9e9e880d2c6207e92260-8.mp3'));
  assert.ok(previewAudioUrl('https://audio-ssl.itunes.apple.com/itunes-assets/AudioPreview211/v4/a/b/c/x.plus.aac.p.m4a'));
  for (const bad of [
    'http://cdnt-preview.dzcdn.net/a.mp3',                 // not https
    'https://cdn-images.dzcdn.net/a.mp3',                  // Deezer, but not a preview host
    'https://evil.dzcdn.net/a.mp3', 'https://cdnt-preview.dzcdn.net.evil.example/a.mp3', 'https://dzcdn.net/a.mp3',
    'https://user:pw@cdnt-preview.dzcdn.net/a.mp3', 'https://cdnt-preview.dzcdn.net:8443/a.mp3',
    'https://127.0.0.1/a.mp3', 'https://localhost/a.mp3', 'https://audio-ssl.itunes.apple.com.evil.example/a.m4a',
    'file:///etc/passwd', 'ftp://cdnt-preview.dzcdn.net/a.mp3', '', null, 42, 'https://cdnt-preview.dzcdn.net/' + 'a'.repeat(700),
  ]) assert.equal(previewAudioUrl(bad), null, String(bad).slice(0, 60));
});

test('fromDeezer keeps a validated preview URL and the artist id', () => {
  const t = fromDeezer({ id: 7, title: 'Song', artist: { id: 99, name: 'Band' }, album: {}, preview: DZ });
  assert.equal(t.preview, DZ);
  assert.equal(t.artistId, 99);
  const u = fromDeezer({ id: 7, title: 'Song', artist: { name: 'Band' }, album: {}, preview: 'https://evil.example/x.mp3' });
  assert.equal(u.preview, null);
  assert.equal(u.artistId, null);
});

test('trackKey and cosine', () => {
  assert.equal(trackKey({ deezerId: 7511204 }), 'dz7511204');
  assert.equal(trackKey({ appleId: 12 }), 'it12');
  assert.equal(trackKey({ deezerId: '7; rm -rf' }), null);
  assert.equal(trackKey({}), null);
  assert.ok(Math.abs(cosine([1, 0], [1, 0]) - 1) < 1e-9);
  assert.ok(Math.abs(cosine([1, 0], [0, 1])) < 1e-9);
  assert.equal(cosine([0, 0], [1, 0]), null);
  assert.equal(cosine([1], [1, 2]), null);
});

test('sniff accepts only mp3 and mp4 containers', () => {
  const pad = (head) => Buffer.concat([head, Buffer.alloc(5000)]);
  assert.equal(sniff(pad(Buffer.from('ID3\x04\x00'))), 'mp3');
  assert.equal(sniff(pad(Buffer.from([0xff, 0xfb, 0x90, 0x64]))), 'mp3');
  assert.equal(sniff(pad(Buffer.from('\x00\x00\x00\x18ftypM4A ', 'latin1'))), 'mov');
  assert.equal(sniff(pad(Buffer.from('#EXTM3U\nhttp://127.0.0.1/secret\n'))), null);   // playlists never reach ffmpeg
  assert.equal(sniff(pad(Buffer.from('ffconcat version 1.0\nfile /etc/passwd\n'))), null);
  assert.equal(sniff(Buffer.from('ID3')), null);                                         // too short to be audio
});

test('workerEnv passes no secrets to the analysis process', () => {
  const env = workerEnv({ AUDIO_MODEL_DIR: '/m', AUDIO_THREADS: 1, FFMPEG_BIN: 'ffmpeg' },
    { PATH: '/bin', APP_PASSWORD: 'x', LASTFM_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN: 't', ANTHROPIC_API_KEY: 'a', HOME: '/h' });
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'PATH', 'SF_AUDIO_MODEL_DIR', 'SF_AUDIO_THREADS', 'SF_FFMPEG']);
});

test('EmbeddingCache round-trips vectors and rejects odd keys', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-audio-'));
  try {
    const cache = new EmbeddingCache(dir);
    const v = Float32Array.from({ length: DIM }, (_, i) => i / DIM);
    assert.equal(await cache.get('dz123'), null);
    await cache.put('dz123', v);
    assert.deepEqual(Array.from(await cache.get('dz123')), Array.from(v));
    assert.throws(() => cache.file('../../etc/passwd'));
    assert.throws(() => cache.file('dz12/../x'));
    await fs.writeFile(cache.file('dz123'), 'short');
    assert.equal(await cache.get('dz123'), null);   // damaged file = cache miss
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

// A stand-in for audio-worker.js: answers every job with a vector derived from the URL.
function fakeWorker({ ready = true, fail = () => false, expired = () => false } = {}) {
  const seen = [];
  const spawnWorker = () => {
    const child = new EventEmitter();
    child.exitCode = null; child.pid = 0;
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => { if (child.exitCode === null) { child.exitCode = 0; setImmediate(() => child.emit('close', 0)); } };
    let buf = '';
    child.stdin = new Writable({
      write(chunk, enc, cb) {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const job = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
          seen.push(job.url);
          const v = Float32Array.from({ length: DIM }, (_, k) => (k === job.url.length % DIM ? 1 : 0));
          const res = expired(job.url) ? { t: 'res', id: job.id, ok: false, expired: true }
            : fail(job.url) ? { t: 'res', id: job.id, ok: false, error: 'HTTP 500' }
            : { t: 'res', id: job.id, ok: true, vec: Buffer.from(v.buffer).toString('base64') };
          setImmediate(() => child.stdout.write('some library noise on stdout\n' + JSON.stringify(res) + '\n'));
        }
        cb();
      },
    });
    setImmediate(() => child.stdout.write(JSON.stringify(ready ? { t: 'ready' } : { t: 'fatal', error: 'model yüklenemedi' }) + '\n'));
    return child;
  };
  return { spawnWorker, seen };
}
const cfgFor = (dir, extra = {}) => ({ AUDIO_SIM: true, DATA_DIR: dir, AUDIO_MODEL_DIR: dir, AUDIO_CONCURRENCY: 1, AUDIO_THREADS: 1, AUDIO_MAX_TRACKS: 50, AUDIO_TIME_BUDGET_MS: 60000, FFMPEG_BIN: 'ffmpeg', ...extra });
const url = (n) => 'https://cdnt-preview.dzcdn.net/api/' + 'x'.repeat(n) + '.mp3';

test('AudioSession: embeds through the worker, caches on disk, honours priority and the per-search cap', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-audio-'));
  try {
    const w = fakeWorker();
    const s = new AudioSession(cfgFor(dir, { AUDIO_MAX_TRACKS: 3 }), { spawnWorker: w.spawnWorker, available: true });
    assert.equal(s.enabled, true);
    // Which track loses the cap depends on how the (parallel) disk-cache lookups finish, so assert on the set, not the order.
    const res = await Promise.all([
      s.embed({ key: 'dz1', preview: url(1) }, 2), s.embed({ key: 'dz2', preview: url(2) }, 2),
      s.embed({ key: 'dz3', preview: url(3) }, 0), s.embed({ key: 'dz4', preview: url(4) }, 2),
    ]);
    assert.equal(res.filter((v) => v instanceof Float32Array).length, 3);
    assert.equal(res.filter((v) => v === null).length, 1);   // exactly one track is over the cap of 3
    const keep = res.findIndex((v) => v instanceof Float32Array);
    const tracks = [{ key: 'dz1', preview: url(1) }, { key: 'dz2', preview: url(2) }, { key: 'dz3', preview: url(3) }, { key: 'dz4', preview: url(4) }];
    const a = res[keep];
    // priority 0 jumped the queue: only a job that was already dispatched can precede it
    if (res[2] !== null) assert.ok(w.seen.indexOf(url(3)) <= 1, w.seen.length + ' jobs');
    assert.equal(await s.embed(tracks[keep]), a);   // memoised within the search
    assert.equal(await s.embed({ key: 'dz9', preview: 'https://evil.example/a.mp3' }), null);
    assert.equal(await s.embed({ key: '../x', preview: url(5) }), null);
    const sum = s.summary();
    assert.equal(sum.embedded, 3); assert.equal(sum.skipped, 1); assert.equal(sum.status, 'ok');
    s.close();

    // A second search finds the three vectors in the disk cache and never starts a worker.
    const w2 = fakeWorker();
    const s2 = new AudioSession(cfgFor(dir), { spawnWorker: w2.spawnWorker, available: true });
    const again = await s2.embed(tracks[keep]);
    assert.deepEqual(Array.from(again), Array.from(a));
    assert.equal(w2.seen.length, 0);
    assert.equal(s2.summary().cached, 1);
    s2.close();
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('AudioSession: disabled, broken worker and failed tracks all resolve to null (the search goes on)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-audio-'));
  try {
    const off = new AudioSession(cfgFor(dir, { AUDIO_SIM: false }), { spawnWorker: fakeWorker().spawnWorker, available: true });
    assert.equal(off.enabled, false);
    assert.equal(await off.embed({ key: 'dz1', preview: url(1) }), null);
    assert.equal(off.summary().status, 'off');

    const noModel = new AudioSession(cfgFor(dir));           // no model files in `dir`
    assert.equal(noModel.enabled, false);
    assert.match(noModel.reason, /model|npm/);

    const broken = new AudioSession(cfgFor(dir), { spawnWorker: fakeWorker({ ready: false }).spawnWorker, available: true });
    assert.equal(await broken.embed({ key: 'dz1', preview: url(1) }), null);
    assert.equal(await broken.embed({ key: 'dz2', preview: url(2) }), null);
    assert.equal(broken.summary().status, 'failed');
    broken.close();

    const throwing = new AudioSession(cfgFor(dir), { spawnWorker: () => { throw new Error('ENOENT'); }, available: true });
    assert.equal(await throwing.embed({ key: 'dz1', preview: url(1) }), null);

    const flaky = new AudioSession(cfgFor(dir), { spawnWorker: fakeWorker({ fail: (u) => u === url(6) }).spawnWorker, available: true });
    assert.equal(await flaky.embed({ key: 'dz6', preview: url(6) }), null);
    assert.ok(await flaky.embed({ key: 'dz7', preview: url(7) }));
    assert.equal(flaky.summary().failed, 1);
    flaky.close();
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('EmbeddingCache: a vector with a non-finite value is a miss', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-audio-'));
  try {
    const cache = new EmbeddingCache(dir);
    for (const bad of [NaN, Infinity, -Infinity]) {
      const v = Float32Array.from({ length: DIM }, (_, i) => i / DIM);
      v[7] = bad;
      await cache.put('dz55', v);
      assert.equal(await cache.get('dz55'), null);
    }
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('AudioSession.close(): a later embed() spawns nothing and resolves null', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-audio-'));
  try {
    let spawned = 0;
    const w = fakeWorker();
    const counting = (c) => { spawned++; return w.spawnWorker(c); };
    const s = new AudioSession(cfgFor(dir), { spawnWorker: counting, available: true });
    s.close();                                   // closed before any job: no child yet
    assert.equal(await s.embed({ key: 'dz1', preview: url(1) }), null);
    assert.equal(spawned, 0);

    const s2 = new AudioSession(cfgFor(dir), { spawnWorker: counting, available: true });
    assert.ok(await s2.embed({ key: 'dz2', preview: url(2) }));
    assert.equal(spawned, 1);
    s2.close();
    assert.equal(await s2.embed({ key: 'dz3', preview: url(3) }), null);
    assert.equal(await s2.embed({ key: 'dz4', preview: url(4) }, 0), null);
    assert.equal(spawned, 1);                    // nothing new was started
    assert.equal(s2.summary().status, 'ok');     // a normally finished search still reports ok after close
    assert.equal(await s2._start(), false);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('AudioSession budget: raw-pool jobs obey poolLimit, source-backed ones keep the rest of AUDIO_MAX_TRACKS', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-audio-'));
  try {
    const w = fakeWorker();
    const s = new AudioSession(cfgFor(dir, { AUDIO_MAX_TRACKS: 6 }), { spawnWorker: w.spawnWorker, available: true });
    s.poolLimit = 2;
    // the pool asks first and for more than it may have
    const pool = await Promise.all([1, 2, 3, 4, 5].map((n) => s.embed({ key: 'dz' + n, preview: url(n) }, 2)));
    assert.equal(pool.filter(Boolean).length, 2);
    // seed + backed candidates still find 4 slots
    const backed = await Promise.all([11, 12, 13, 14, 15].map((n) => s.embed({ key: 'dz' + n, preview: url(n) }, n === 11 ? 0 : 1)));
    assert.equal(backed.filter(Boolean).length, 4);
    assert.equal(s.started, 6);
    // second hop: no pool cap, but the overall cap is spent
    s.poolLimit = Infinity;
    assert.equal(await s.embed({ key: 'dz21', preview: url(21) }, 2), null);
    s.close();

    // cache hits are free: they consume neither the cap nor the pool limit
    const s2 = new AudioSession(cfgFor(dir, { AUDIO_MAX_TRACKS: 1 }), { spawnWorker: fakeWorker().spawnWorker, available: true });
    s2.poolLimit = 0;
    const n = pool.findIndex(Boolean) + 1;
    assert.ok(await s2.embed({ key: 'dz' + n, preview: url(n) }, 2));
    assert.equal(s2.started, 0);
    s2.close();
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('AudioSession budget: an expired-preview retry is the same track and does not take a second slot', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-audio-'));
  try {
    const w = fakeWorker({ expired: (u) => u === url(1) });
    const asked = [];
    const fetchPreview = async (id) => { asked.push(id); return url(40); };
    const s = new AudioSession(cfgFor(dir, { AUDIO_MAX_TRACKS: 2 }), { spawnWorker: w.spawnWorker, available: true, fetchPreview });
    const [a, b] = await Promise.all([s.embed({ key: 'dz1', preview: url(1), deezerId: 1 }), s.embed({ key: 'dz2', preview: url(2), deezerId: 2 })]);
    assert.ok(a instanceof Float32Array, 'retried track measured');
    assert.ok(b instanceof Float32Array);
    assert.deepEqual(asked, [1]);
    assert.deepEqual(w.seen.slice().sort(), [url(1), url(2), url(40)].sort());
    assert.equal(s.started, 2);
    // the cap on distinct tracks still holds
    assert.equal(await s.embed({ key: 'dz3', preview: url(3), deezerId: 3 }), null);
    assert.equal(s.summary().embedded, 2); assert.equal(s.summary().skipped, 1);
    s.close();
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('AudioSession time budget restarts per phase but has a hard upper bound', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-audio-'));
  try {
    t.mock.timers.enable({ apis: ['Date'], now: 1000000 });
    const s = new AudioSession(cfgFor(dir, { AUDIO_TIME_BUDGET_MS: 1000 }), { spawnWorker: fakeWorker().spawnWorker, available: true });
    assert.equal(s.deadline, 1001000);
    assert.equal(s.hardDeadline, 1002000);
    t.mock.timers.tick(1500);                     // slow research phase: the original budget is gone
    assert.equal(await s.embed({ key: 'dz31', preview: url(31) }), null);
    assert.equal(s.stats.skipped, 1);
    s.beginPhase();                               // the verified phase gets a fresh budget ...
    assert.equal(s.deadline, 1002000);            // ... capped by the hard bound (now + 1000 would be 1002500)
    assert.ok(await s.embed({ key: 'dz32', preview: url(32) }));
    t.mock.timers.tick(600);                      // past the hard bound
    s.beginPhase();
    assert.equal(s.deadline, 1002000);
    assert.equal(await s.embed({ key: 'dz33', preview: url(33) }), null);
    s.close();
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
