'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const pop = require('../lib/popularity');
const c = require('../lib/candidates');
const { publicResult } = require('../lib/store');
const { buildArgs } = require('../lib/claude');
const config = require('../lib/config');
const F = require('../public/filter.js');
const { songKey } = require('../lib/text');

let nextId = 100;
const cand = (artist, title, audio, tier, types = ['character'], extra = {}) => ({
  key: songKey(artist, title), canon: { artist, artists: [artist], title, fullTitle: title, deezerId: nextId++, hasPreview: true, artistId: null },
  sources: types.map((type) => ({ type, why: type === 'character' ? 'karakter notu' : '', traits: type === 'character' ? ['iz'] : [] })), sameTitle: false,
  ...(audio === undefined ? {} : { audio }), tier, ...extra,
});

test('tierOf: thresholds on the Deezer rank, shifted by the artist\'s fan count (calibration tracks)', () => {
  const t = (rank, fans) => pop.tierOf({ rank, fans });
  // global hits
  assert.equal(t(984833, 14718477), 'mega');     // The Weeknd - Blinding Lights
  assert.equal(t(885403, 138873), 'mega');       // Portugal. The Man - Feel It Still
  assert.equal(t(707655, 541375), 'mega');       // Tarkan - Şımarık: a big artist's track that is still streamed heavily
  // well known
  assert.equal(t(582933, 138873), 'known');      // Portugal. The Man - So Young
  assert.equal(t(405950, 735849), 'known');      // Duman - Senden Daha Güzel: Deezer's rank is compressed for Turkey, the fans are not
  assert.equal(t(167921, 494753), 'known');      // Teoman - Paramparça
  assert.equal(t(484306, 1145681), 'known');     // Tame Impala - Mind Mischief
  // lesser known
  assert.equal(t(362843, 45591), 'lesser');      // Unknown Mortal Orchestra - Necessary Evil
  assert.equal(t(344848, 1900), 'lesser');       // Jakuzi - Koca Bir Saçmalık
  assert.equal(t(120000, 735849), 'lesser');     // a deep cut of a big artist is never a "discovery"
  // discoveries
  assert.equal(t(38475, 1093), 'discovery');     // The Ruby Suns - Tane Mahuta
  assert.equal(t(163064, 2783), 'discovery');    // Replikas - Yaş Elli
  assert.equal(t(67166, 138873), 'discovery');   // Portugal. The Man - Chicago
  // edges and missing data
  assert.equal(t(800000, 0), 'mega'); assert.equal(t(799999, 0), 'known');
  assert.equal(t(400000, null), 'known'); assert.equal(t(399999, null), 'lesser');
  assert.equal(t(460479, 106125), 'known');      // Grizzly Bear - Yet Again: a small act's well-known single
  assert.equal(t(200000, 0), 'lesser'); assert.equal(t(199999, 149999), 'discovery'); assert.equal(t(199999, 150000), 'known');
  assert.equal(t(149999, 150000), 'lesser');
  assert.equal(t(0, 5000000), 'lesser');         // no rank (iTunes-only track): unknown, treated as lesser
  assert.equal(pop.tierOf(null), 'lesser'); assert.equal(pop.tierOf({ rank: NaN }), 'lesser');
  assert.deepEqual(pop.TIERS.map(pop.tierLevel), [0, 1, 2, 3]);
  assert.equal(pop.tierLevel(undefined), 1);
  assert.deepEqual(Object.keys(pop.TIER_LABEL), pop.TIERS);
  assert.deepEqual(F.TIER_LABEL, pop.TIER_LABEL);   // the page and the server use the same names
});

test('assignTiers: one fan lookup per artist, none where the rank alone decides; raw signal stored', async () => {
  const asked = [];
  const fetchFans = async (id) => { asked.push(id); if (id === 9003) throw new Error('down'); return { 9001: 700000, 9002: 900 }[id]; };
  const mk = (artistId, rank) => ({ canon: { artistId, rank } });
  const list = [mk(9001, 300000), mk(9001, 100000), mk(9002, 100000), mk(9004, 950000), mk(null, 250000), mk(9003, 300000), mk(9005, 0)];
  await pop.assignTiers(list, { fetchFans });
  assert.deepEqual(asked.slice().sort(), [9001, 9002, 9003]);     // not for the mega-hit, the artist without id or the rankless track
  assert.deepEqual(list.map((x) => x.tier), ['known', 'lesser', 'discovery', 'mega', 'lesser', 'lesser', 'lesser']);
  assert.deepEqual(list[0].popularity, { rank: 300000, fans: 700000 });
  assert.deepEqual(list[5].popularity, { rank: 300000, fans: null });   // failed lookup: the rank alone decides
  assert.deepEqual(list[6].popularity, { rank: null, fans: null });
  asked.length = 0;
  await pop.assignTiers([mk(9001, 50000), mk(9003, 1)], { fetchFans });
  assert.deepEqual(asked, []);                                     // answers are cached, failures for a while too
  assert.deepEqual(pop.tierCounts(list), { discovery: 1, lesser: 4, known: 1, mega: 1 });
});

test('artistFans: concurrent lookups share one request, one global concurrency limit, failures retried only after a while', async (t) => {
  const calls = [];
  let active = 0, peak = 0;
  const fetchFans = async (id) => {
    calls.push(id); active++; peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
    if (id === 7003) throw new Error('Deezer quota');
    return id * 10;
  };
  // the same artist from two batches at once: one request
  const [a, b] = await Promise.all([pop.artistFans(7001, fetchFans), pop.artistFans(7001, fetchFans)]);
  assert.equal(a, 70010); assert.equal(b, 70010);
  assert.deepEqual(calls, [7001]);
  // several batches (each with its own per-call concurrency) never exceed the global limit
  calls.length = 0;
  const batch = (ids) => pop.assignTiers(ids.map((artistId) => ({ canon: { artistId, rank: 100000 } })), { fetchFans, concurrency: 4 });
  await Promise.all([batch([7101, 7102, 7103, 7104, 7105]), batch([7106, 7107, 7108, 7101, 7102]), batch([7109, 7110, 7111, 7112])]);
  assert.equal(calls.length, 12);                                  // 7101 and 7102 asked once
  assert.ok(peak <= pop.FAN_CONCURRENCY, 'peak ' + peak);
  // a failure is remembered (no second request through the quota sleeps) until its TTL has passed
  calls.length = 0;
  assert.equal(await pop.artistFans(7003, fetchFans), null);
  assert.equal(await pop.artistFans(7003, fetchFans), null);
  assert.deepEqual(calls, [7003]);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + pop.FAN_FAIL_TTL_MS + 1 });
  assert.equal(await pop.artistFans(7003, async () => 5), 5);
  t.mock.timers.reset();
});

test('popularityDegraded: more than half of the candidates without a Deezer rank, or most lookups failed', () => {
  const withRank = (rank) => ({ popularity: { rank, fans: null } });
  assert.equal(pop.popularityDegraded({ cands: [withRank(1000), withRank(null), withRank(2000)] }), false);
  assert.equal(pop.popularityDegraded({ cands: [withRank(1000), withRank(null)] }), false);           // exactly half
  assert.equal(pop.popularityDegraded({ cands: [withRank(1000), withRank(null), {}] }), true);
  assert.equal(pop.popularityDegraded({ cands: [withRank(1000)], lookups: 10, lookupErrors: 6 }), true);
  assert.equal(pop.popularityDegraded({ cands: [], lookups: 0, lookupErrors: 0 }), false);
  assert.equal(pop.popularityDegraded(), false);
});

test('Store: a result saved with cache: false is listed but never found by its seed key', async () => {
  const os = require('node:os'), fs = require('node:fs/promises'), path = require('node:path');
  const { Store } = require('../lib/store');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-store-'));
  try {
    const s = new Store(dir); await s.init();
    const base = { createdAt: 'x', seed: { title: 't', artist: 'a' }, version: 3, results: NEW };
    const good = await s.save({ ...base, key: 'k' });
    const degraded = await s.save({ ...base, key: 'k', cache: false });
    assert.equal(s.findByKey('k'), good.id);                        // the newer, degraded one is skipped
    assert.equal(s.findByKey(''), null);
    assert.deepEqual(s.history().map((e) => e.id), [degraded.id, good.id]);
    assert.equal((await s.get(degraded.id)).key, 'k');
    const again = new Store(dir); await again.init();                // survives a restart
    assert.equal(again.findByKey('k'), good.id); assert.equal(again.history().length, 2);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('selectForMeasure: no embeddings for mega-hits, a few for known songs, the rest for lesser-known ones', () => {
  const list = [
    cand('M1', 'mega one source', undefined, 'mega', ['lastfm']),
    cand('M2', 'mega two sources', undefined, 'mega', ['lastfm', 'listenbrainz']),
    cand('M3', 'mega two sources b', undefined, 'mega', ['lastfm', 'character']),
    cand('K1', 'known a', undefined, 'known', ['lastfm']), cand('K2', 'known b', undefined, 'known', ['lastfm']), cand('K3', 'known c', undefined, 'known', ['lastfm']),
    cand('L1', 'lesser listener', undefined, 'lesser', ['lastfm']),
    cand('L2', 'lesser character', undefined, 'discovery', ['character']),
    cand('L3', 'lesser both', undefined, 'lesser', ['lastfm', 'character']),
    cand('L4', 'lesser cached', undefined, 'lesser', ['lastfm'], { cached: true }),
    cand('M4', 'mega cached', undefined, 'mega', ['lastfm'], { cached: true }),
    cand('L3', 'same artist two', undefined, 'lesser', ['lastfm']), cand('L3', 'same artist three', undefined, 'lesser', ['lastfm']),
  ];
  const titles = (o) => c.selectForMeasure(list, o).map((x) => x.canon.title);
  // cached ones are free; one mega (needs two sources), two known, then lesser by preference (both > character > listener)
  assert.deepEqual(titles({ budget: 6, knownMax: 2, megaMax: 1 }),
    ['lesser cached', 'mega cached', 'mega two sources b', 'known a', 'known b', 'lesser both', 'lesser character', 'lesser listener']);
  // no slots for well-known songs: only lesser-known ones are computed; at most 2 per artist
  assert.deepEqual(titles({ budget: 20 }), ['lesser cached', 'mega cached', 'lesser both', 'lesser character', 'lesser listener', 'same artist two']);
  assert.deepEqual(titles({ budget: 0, knownMax: 5, megaMax: 5 }), ['lesser cached', 'mega cached']);
  // the per-artist cap counts across batches through the shared list
  const artists = ['L3', 'L3'];
  assert.ok(!c.selectForMeasure(list, { budget: 20, artists }).some((x) => x.canon.artist === 'L3'));
  assert.equal(artists.length, 4);   // L1, L2 were added
});

test('assemble: main list of lesser-known picks, known section apart, mega-hits only when extremely close, 2 per artist', () => {
  const ranked = [
    cand('A', 'a1', 0.9, 'lesser'), cand('A', 'a2', 0.88, 'discovery'), cand('A', 'a3', 0.87, 'lesser'),
    cand('B', 'b1', 0.8, 'discovery'), cand('C', 'c1', 0.7, 'lesser'), cand('D', 'd1', null, 'lesser'), cand('E', 'e1', 0.66, 'discovery'),
    cand('X', 'slipped through', 0.99, 'known'),
  ];
  const famous = [
    cand('K1', 'known close', 0.86, 'known', ['lastfm']), cand('K2', 'known ok', 0.7, 'known', ['lastfm']), cand('K3', 'known far', 0.4, 'known', ['lastfm']),
    cand('M1', 'mega extremely close', 0.91, 'mega', ['lastfm']), cand('M2', 'mega second', 0.89, 'mega', ['lastfm']), cand('M3', 'mega close', 0.8, 'mega', ['lastfm']),
    cand('A', 'known by a capped artist', 0.95, 'known', ['lastfm']), cand('K4', 'known unmeasured', null, 'known', ['lastfm']),
    cand('K5', 'known same title', 0.9, 'known', ['lastfm'], { sameTitle: true }),
  ];
  const all = [...ranked, ...famous];
  const picks = [7, 0, 1, 2, 3, 4, 5, 6, 99].map((ref) => ({ ref, why: 'neden ' + ref, tags: ['t'] }));
  const out = c.assemble(picks, ranked, all, { count: 3, scale: { floor: 0.62, poolMin: 0.75 } });
  const of = (section) => out.filter((x) => x.section === section).map((x) => x.candidate.canon.title);
  assert.deepEqual(of('main'), ['a1', 'a2', 'b1']);                   // the ranker's order; a3 = third song of artist A; the known one never enters
  // by measurement; one mega at most, only at >= 0.85; a known song the ranker was (wrongly) offered lands here, not in the main list
  assert.deepEqual(of('known'), ['slipped through', 'mega extremely close', 'known close']);
  assert.deepEqual(of('reserve'), ['mega second', 'mega close', 'c1', 'known ok', 'd1', 'e1'].sort((a, b) => out.findIndex((x) => x.candidate.canon.title === a) - out.findIndex((x) => x.candidate.canon.title === b)));
  assert.ok(!out.some((x) => ['known far', 'known by a capped artist', 'known unmeasured', 'known same title', 'a3'].includes(x.candidate.canon.title)));
  // one list from most to least similar; an unmeasured ranker pick keeps its place among the ranker's picks
  assert.deepEqual(out.map((x) => x.candidate.canon.title), ['slipped through', 'mega extremely close', 'a1', 'mega second', 'a2', 'known close', 'b1', 'mega close', 'c1', 'd1', 'known ok', 'e1']);
  assert.equal(out[2].why, 'neden 0');                                // the ranker's text for its picks
  assert.equal(out[1].why, 'Dinleyici verilerinde bu şarkıyla birlikte dinleniyor.');   // server-side text for the rest
  // caps
  const many = Array.from({ length: 60 }, (_, i) => cand('R' + i, 'r' + i, 0.9 - i / 1000, 'lesser'));
  const fam = Array.from({ length: 30 }, (_, i) => cand('F' + i, 'f' + i, 0.9 - i / 1000, 'known', ['lastfm']));
  const big = c.assemble(many.map((_, ref) => ({ ref, why: 'w', tags: [] })), many, [...many, ...fam], { count: 25, scale: { floor: 0.62, poolMin: 0.75 } });
  const n = (s) => big.filter((x) => x.section === s).length;
  assert.equal(n('main'), 25); assert.equal(n('known'), c.SECTIONS.knownMax); assert.equal(n('reserve'), c.SECTIONS.reserveMax + c.SECTIONS.knownReserveMax);
  assert.equal(big.length, 45);
  // measurement unavailable: known songs need two independent sources, mega-hits stay out
  const off = c.assemble([{ ref: 0, why: 'w', tags: [] }], [cand('A', 'a1', null, 'lesser')],
    [cand('A', 'a1', null, 'lesser'), cand('K', 'two sources', null, 'known', ['lastfm', 'listenbrainz']), cand('K9', 'one source', null, 'known', ['lastfm']), cand('M', 'mega', null, 'mega', ['lastfm', 'listenbrainz'])],
    { count: 3 });
  assert.deepEqual(off.map((x) => x.section + ':' + x.candidate.canon.title), ['main:a1', 'known:two sources']);
});

const stored = (v) => ({ rank: v.rank, title: 'T' + v.rank, artist: 'A', why: 'w', tags: [], audio: 0.8, sources: [{ type: 'lastfm', name: null, url: null, why: '' }], ...v });
const NEW = [
  stored({ rank: 1, section: 'known', tier: 'mega', popularity: { rank: 900000, fans: 5, internal: 'x' } }),
  stored({ rank: 2, section: 'main', tier: 'lesser', popularity: { rank: 300000, fans: 10 } }),
  stored({ rank: 3, section: 'main', tier: 'discovery', popularity: { rank: 1000, fans: null } }),
  stored({ rank: 4, section: 'known', tier: 'known', popularity: { rank: 600000, fans: 10 } }),
  stored({ rank: 5, section: 'reserve', tier: 'discovery', popularity: { rank: 50, fans: 1 } }),
  stored({ rank: 6, section: 'reserve', tier: 'known', popularity: { rank: 550000, fans: 1 } }),
  stored({ rank: 7, section: 'reserve', tier: 'lesser', popularity: null }),
  stored({ rank: 8, section: 'reserve', tier: 'mega', popularity: { rank: 990000, fans: 1 } }),
];
const OLD = [1, 2, 3].map((rank) => stored({ rank, sources: [{ type: 'community', name: 'reddit.com', url: 'https://reddit.com/x', why: 'w', evidence: 'snippet' }] }));

test('slider filter: positions reveal or hide stored songs, order preserved; the default is the two-section view', () => {
  const ranks = (list) => list.map((r) => r.rank);
  const at = (pos) => { const v = F.visible(NEW, pos); return { main: ranks(v.main), known: ranks(v.known) }; };
  assert.deepEqual(at(F.DEFAULT_POS), { main: [2, 3], known: [1, 4] });       // "Keşifler" + "Bilinen benzerler"
  assert.deepEqual(at(0), { main: [3], known: [] });                           // only the discoveries of the default view
  assert.deepEqual(at(2), { main: [1, 2, 3, 4, 5, 6, 7], known: [] });         // the default view + reserves up to "known", one list
  assert.deepEqual(at(3), { main: [1, 2, 3, 4, 5, 6, 7, 8], known: [] });      // everything
  // monotonic: each step down shows a subset of the step above
  const shown = (pos) => { const v = F.visible(NEW, pos); return [...v.main, ...v.known].map((r) => r.rank); };
  for (let p = 1; p < F.POSITIONS.length; p++) {
    for (const r of shown(p - 1)) assert.ok(shown(p).includes(r), 'rank ' + r + ' shown at ' + (p - 1) + ' but not at ' + p);
  }
  for (const bad of [undefined, null, '', 'x', 7, -1, 1.5, NaN]) assert.deepEqual(at(bad), at(1), String(bad));
  assert.deepEqual(at('2'), at(2));                                            // the range input and localStorage hand over strings
  assert.equal(F.visible(NEW, 0).tiered, true); assert.equal(F.visible(NEW, 0).pos, 0);
  // results stored before tiers existed: everything shown, no slider
  const old = F.visible(OLD, 0);
  assert.equal(old.tiered, false); assert.deepEqual(ranks(old.main), [1, 2, 3]); assert.deepEqual(old.known, []);
  assert.deepEqual(F.visible(null, 1), { tiered: false, pos: 1, main: [], known: [] });
  assert.deepEqual(F.visible([null, 'x', NEW[2]], 0).main, [NEW[2]]);
  assert.equal(F.POSITIONS.length, 4);
  assert.equal(NEW.length, 8);                                                 // visible() never mutates its input
});

test('publicResult: new results carry section, tier and the raw signal; old (v2) results pass through unchanged', () => {
  const wrap = (version, results) => ({ id: 'a'.repeat(32), version, createdAt: 'x', key: 'KEY', seed: { title: 't', artist: 'a' }, results: results.map((r) => ({ ...r, secret: 'S' })), stats: { candidates: { tiers: { mega: 1 } } } });
  const pub = publicResult(wrap(3, NEW));
  assert.equal(pub.version, 3);
  assert.deepEqual(pub.results.map((r) => [r.rank, r.section, r.tier]), NEW.map((r) => [r.rank, r.section, r.tier]));
  assert.deepEqual(pub.results[0].popularity, { rank: 900000, fans: 5 });      // only the two numbers
  assert.equal(pub.results[6].popularity, undefined);
  assert.ok(!JSON.stringify(pub).includes('"S"') && !JSON.stringify(pub).includes('KEY') && !JSON.stringify(pub).includes('internal'));
  assert.deepEqual(F.visible(pub.results, 1), F.visible(NEW.map((r) => pub.results[r.rank - 1]), 1));
  assert.deepEqual(F.visible(pub.results, 1).main.map((r) => r.rank), [2, 3]);   // the page gets what the slider needs
  const old = publicResult(wrap(2, OLD));
  assert.equal(old.results.length, 3);
  assert.equal(old.results[0].tier, undefined); assert.equal(old.results[0].section, undefined); assert.equal(old.results[0].popularity, undefined);
  assert.equal(old.results[0].sources[0].type, 'community'); assert.equal(old.results[0].sources[0].evidence, 'snippet');
  assert.equal(F.visible(old.results, 3).tiered, false);
  assert.equal(F.visible(old.results, 3).main.length, 3);
});

test('history count: songs of the default list (main) for v3 results, every song for v2 results', async () => {
  const os = require('node:os'), fs = require('node:fs/promises'), path = require('node:path');
  const { Store } = require('../lib/store');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-store-'));
  try {
    const s = new Store(dir); await s.init();
    const base = { createdAt: 'x', seed: { title: 't', artist: 'a' } };
    await s.save({ ...base, version: 3, key: 'k3', results: NEW });
    await s.save({ ...base, version: 2, key: 'k2', results: OLD });
    assert.deepEqual(s.history().map((e) => e.count), [3, 2]);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('SF_EFFORT: passed to the CLI only when it is one of the allowed levels', () => {
  assert.equal(config.load({}).EFFORT, '');
  assert.equal(config.load({ SF_EFFORT: 'low' }).EFFORT, 'low');
  assert.equal(config.load({ SF_EFFORT: 'turbo; rm -rf' }).EFFORT, '');
  const args = (effort) => buildArgs({ system: 's', tools: [], schema: null, model: 'sonnet', effort });
  assert.ok(!args('').includes('--effort')); assert.ok(!args(undefined).includes('--effort')); assert.ok(!args('--model').includes('--effort'));
  const a = args('xhigh');
  assert.equal(a[a.indexOf('--effort') + 1], 'xhigh');
  assert.ok(a.indexOf('--effort') < a.indexOf('--system-prompt'));
  assert.equal(config.load({}).RESULT_COUNT, 25); assert.equal(config.load({ SF_RESULT_COUNT: '99' }).RESULT_COUNT, 40);
  assert.equal(config.load({}).AUDIO_MAX_TRACKS, 70); assert.equal(config.load({}).AUDIO_TIME_BUDGET_MS, 240000);
});
