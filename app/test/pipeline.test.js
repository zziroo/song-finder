'use strict';
// search() end to end with every outside dependency stubbed: no network, no Claude CLI, a fake audio session.
// The stubs replace module exports BEFORE lib/pipeline.js is loaded (it destructures some of them at require time).
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs/promises');
const path = require('node:path');
const cat = require('../lib/catalog');
const audio = require('../lib/audio');
const resolve = require('../lib/resolve');
const sources = require('../lib/sources');
const workers = require('../lib/workers');
const pool = require('../lib/pool');
const { Store, publicResult } = require('../lib/store');
const { songKey } = require('../lib/text');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tick = () => new Promise((r) => setImmediate(r));   // async, but without the ~15 ms timer granularity of Windows
const SEED = { title: 'Seed Song', artist: 'Zzyzx', artists: ['Zzyzx'], deezerId: 1, hasPreview: true };
const VEC = new Float32Array([1, 0.2, 0, 0]);

// ---------- stubs ----------
let S;              // the running scenario
let session;        // the fake audio session of the running search
let nextId = 1000;
const titleOf = new Map();   // track key -> title (to read the embeddings back)
const deezerCanon = (artist, title, rank) => {
  const id = ++nextId; titleOf.set('dz' + id, title);
  return { artist, title, artists: [artist], fullTitle: title, deezerId: id, hasPreview: true, preview: null, artistId: null, rank, via: 'deezer' };
};
const itunesCanon = (artist, title) => {
  const id = ++nextId; titleOf.set('it' + id, title);
  return { artist, title, artists: [artist], fullTitle: title, appleId: id, previewUrl: 'https://audio-ssl.itunes.apple.com/x/' + id + '.m4a', rank: 0, via: 'itunes' };
};
cat.findTrack = async (artist, title) => {
  S.lookups.set(title, (S.lookups.get(title) || 0) + 1);
  await tick();
  return S.canon(artist, title);
};
cat.deezerArtistFans = async () => { throw new Error('no network in tests'); };
resolve.resolveSeed = async () => ({ ...SEED });
sources.lastfmSimilar = async () => { await sleep(S.lfDelay); return S.lf; };
sources.lastfmTags = async () => [];
sources.listenbrainzSimilar = async () => { await sleep(S.lbDelay); return S.lb; };
workers.characterWorker = async () => {
  await sleep(S.chDelay);
  S.atCharacter = session.embeds.slice();   // what the early (listener) passes measured while the worker "thought"
  return { data: { profile: null, familiarity: 'medium', candidates: S.ch.map((c) => ({ ...c, why: 'w', traits: [], scope: 'scene' })) }, run: { usage: { input: 1 } } };
};
workers.rankWorker = async ({ candidates, count }) => {
  S.rankIn = candidates.map((c) => c.title);
  return { data: { results: candidates.map((c, ref) => ({ ref, why: 'w', tags: [] })).slice(0, count) }, run: { usage: { input: 1 } } };
};
pool.seedPool = async () => ({ tracks: [] });
audio.AudioSession = class {
  constructor(cfg) { this.cfg = cfg; this.enabled = true; this.reason = ''; this.memo = new Map(); this.started = 0; this.embeds = []; session = this; }
  beginPhase() {}
  close() { this.closed = true; }
  summary() { return { status: 'ok', embedded: this.started, cached: 0, msPerTrack: 1 }; }
  async has(t) { return !this.closed && this.memo.has(t.key); }
  embed(t) {
    if (this.closed) return Promise.resolve(null);
    let p = this.memo.get(t.key);
    if (!p) {
      p = (async () => {
        if (this.started >= this.cfg.AUDIO_MAX_TRACKS) return null;
        this.started++; this.embeds.push(titleOf.get(t.key) || t.key);
        await tick();
        return VEC;
      })();
      this.memo.set(t.key, p);
    }
    return p;
  }
};
const { runSearch, audioBudget } = require('../lib/pipeline');

// ---------- helpers ----------
const items = (prefix, n) => Array.from({ length: n }, (_, i) => ({ artist: prefix + ' Band ' + i, title: prefix + ' song ' + i, url: null, score: 1 }));
const cfg = { AUDIO_MAX_TRACKS: 70, RESULT_COUNT: 25, LASTFM_API_KEY: 'k', MODEL_CHARACTER: 'c', MODEL_RANK: 'r' };
const BUDGET = audioBudget(cfg.AUDIO_MAX_TRACKS);
const LB_RESERVE = Math.round(BUDGET.listener * 0.3);
const KEY = songKey(SEED.artist, SEED.title);

async function run(scenario) {
  S = {
    lfDelay: 2, lbDelay: 5, chDelay: 150, lf: [], lb: { candidates: [], note: '' }, ch: [],
    canon: (artist, title) => deezerCanon(artist, title, 300000),
    ...scenario, lookups: new Map(), atCharacter: null, rankIn: null,
  };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-pipe-'));
  const store = new Store(dir); await store.init();
  const lines = [];
  const usage = { append: async (l) => { lines.push(l); } };
  let res = null, error = null;
  try { res = await runSearch({ ref: { kind: 'text' }, raw: 'x', refresh: false }, () => {}, { cfg, store, usage }); } catch (e) { error = e; }
  const saved = res ? await store.get(res.id) : null;
  await fs.rm(dir, { recursive: true, force: true });
  return { res, error, saved, store, lines, embeds: session.embeds, started: session.started, atCharacter: S.atCharacter, rankIn: S.rankIn, lookups: S.lookups };
}
const count = (list, prefix) => (list || []).filter((t) => t.startsWith(prefix)).length;

test('final pass: candidates the early passes already measured reach the ranker even when unique > MAX_VERIFY', async () => {
  // Last.fm positions 80-89 are the deep, lesser-known ones; everything else is a mega-hit. 100 + 60 + 45 unique > 140.
  const deep = (t) => /^lf song (8\d)$/.test(t);
  const r = await run({
    lf: items('lf', 100), lb: { candidates: items('lb', 60), note: '' }, ch: items('ch', 45),
    canon: (artist, title) => deezerCanon(artist, title, deep(title) ? 50000 : 900000),
  });
  assert.equal(r.error, null);
  const deepTitles = items('lf', 100).map((x) => x.title).filter(deep);
  assert.equal(deepTitles.length, 10);
  for (const t of deepTitles) assert.ok(r.atCharacter.includes(t), t + ' measured early');
  for (const t of deepTitles) assert.ok(r.rankIn.includes(t), t + ' reaches the ranker');
  assert.ok(r.rankIn.length <= 70);                                                   // still bounded by selectForRank
  assert.equal(new Set(r.embeds).size, r.embeds.length);                              // no second embedding
  assert.ok([...r.lookups.values()].every((n) => n === 1));                           // no second lookup
  const c = r.saved.stats.candidates;
  assert.equal(c.unique, 205);
  assert.equal(c.carried, 90 + 60 + 45);                                              // every early lookup kept
  assert.equal(r.saved.stats.audio.measured, r.started - 1);                          // every computed embedding but the seed's is in the result
  assert.equal(r.lines.length, 1); assert.equal(r.lines[0].status, 'ok');
  assert.deepEqual(r.lines[0].calls.map((x) => x.worker), ['character', 'rank']);
  assert.equal(r.store.findByKey(KEY), r.res.id);                                     // a normal result serves the seed cache
  assert.equal(r.saved.stats.notice, undefined);
});

test('listener budget: both sources are measured early when both deliver, whichever answers first', async () => {
  for (const [lfDelay, lbDelay] of [[2, 40], [40, 2]]) {
    const r = await run({ lfDelay, lbDelay, lf: items('lf', 40), lb: { candidates: items('lb', 30), note: '' }, ch: items('ch', 5) });
    assert.equal(r.error, null);
    assert.equal(count(r.atCharacter, 'lf '), BUDGET.listener - LB_RESERVE, 'Last.fm, lf after ' + lfDelay + ' ms');
    assert.equal(count(r.atCharacter, 'lb '), LB_RESERVE, 'ListenBrainz, lb after ' + lbDelay + ' ms');
    assert.equal(r.lines.length, 1);
  }
});

test('listener budget: a skipped ListenBrainz releases its reservation (before or after Last.fm picked)', async () => {
  for (const lbDelay of [0, 60]) {
    const r = await run({ lbDelay, lf: items('lf', 40), lb: { skipped: true, candidates: [], note: 'kapalı' }, ch: items('ch', 5) });
    assert.equal(r.error, null);
    assert.equal(count(r.atCharacter, 'lf '), BUDGET.listener, 'ListenBrainz skipped after ' + lbDelay + ' ms');
    assert.equal(r.saved.stats.sources.listenbrainz.status, 'skipped');
    assert.equal(r.lines.length, 1);
  }
});

test('popularity data missing (iTunes-only matches): result shown with a note, but not stored under the seed key', async () => {
  const r = await run({ lf: items('lf', 30), ch: items('ch', 10), canon: (artist, title) => itunesCanon(artist, title) });
  assert.equal(r.error, null);
  assert.ok(r.saved.results.length > 0);
  assert.match(r.saved.stats.notice, /bilinirlik verisi/);
  assert.equal(r.saved.cache, false);
  assert.equal(r.store.findByKey(KEY), null);                                         // the next search runs fresh
  assert.ok(r.store.history().some((e) => e.id === r.res.id));                        // still listed and viewable by id
  assert.equal(publicResult(r.saved).stats.notice, r.saved.stats.notice);
  assert.equal(r.lines.length, 1);
});

test('usage log: exactly one line for a failed run too', async () => {
  const r = await run({ lf: items('lf', 10), ch: items('ch', 5), canon: () => null });
  assert.ok(r.error);
  assert.equal(r.error.reason, 'no_candidates');
  assert.equal(r.lines.length, 1); assert.equal(r.lines[0].status, 'failed');
});
