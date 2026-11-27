'use strict';
// resolve -> gather (listener data + raw pool are verified and measured while the character worker is still thinking)
// -> verify the character worker's candidates -> popularity pre-filter -> measure audio similarity -> rank -> store
const { resolveSeed, userError } = require('./resolve');
const { findTrack } = require('./catalog');
const sources = require('./sources');
const workers = require('./workers');
const pool = require('./pool');
const { AudioSession, trackKey, cosine, round3 } = require('./audio');
const { songKey } = require('./text');
const { failureReason } = require('./usage');
const { limitError } = require('./quota');
const { assignTiers, isLesser, tierCounts, popularityDegraded } = require('./popularity');
const {
  mergeRaw, selectForVerify, mergeVerified, fallbackRank, rankInput,
  addPool, selectForRank, selectForMeasure, assemble, isPoolOnly, audioScale, SECTIONS,
} = require('./candidates');

const MAX_VERIFY_LISTENER = 90;   // catalogue lookups for listener-data candidates (done while the character worker runs)
const MAX_VERIFY = 140;           // candidates checked per search, all sources together
const VERIFY_CONCURRENCY = 4;
const POOL_SHARE = 0.2;           // share of the per-search embedding budget the raw pool may compute
const LISTENER_SHARE = 0.4;       // ... and the listener-data candidates; the character worker's candidates get the rest
const LB_SHARE = 0.3;             // part of the listener share held for ListenBrainz while it has not answered yet
const MIN_BACKED = 24;            // embeddings kept for source-backed candidates before the pool gets any
const errText = (e) => String((e && e.message) || 'hata').slice(0, 160);
// Worker failures: the detail (CLI stderr / model text can end up in the message) goes to the server log only;
// what is stored with the result is a generic note.
const WORKER_FAILED = 'Bu kaynak çalıştırılamadı (ayrıntı sunucu günlüğünde).';
const POPULARITY_MISSING = 'Birçok şarkının bilinirlik verisi alınamadı; listede bilinen şarkılar da olabilir. Bu sonuç önbelleğe alınmadı.';

// How the embeddings one search may COMPUTE (AUDIO_MAX_TRACKS, cache hits are free) are split. The parts always add up
// to maxTracks: the seed, the raw pool, the listener-data candidates (both measured early, in the background) and the
// character worker's candidates, which arrive last and so need a share nobody else can spend. Whatever a part leaves
// unused goes to the next one. On a tiny budget the pool gets nothing.
function audioBudget(maxTracks) {
  const rest = Math.max(0, maxTracks - 1);
  const poolPart = Math.max(0, Math.min(Math.floor(maxTracks * POOL_SHARE), rest - MIN_BACKED));
  const listener = Math.min(Math.floor(maxTracks * LISTENER_SHARE), Math.floor((rest - poolPart) / 2));
  return { seed: rest < maxTracks ? 1 : 0, pool: poolPart, listener, character: rest - poolPart - listener };
}
const poolBudget = (maxTracks) => audioBudget(maxTracks).pool;

async function mapPool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; await fn(items[k], k); }
  }));
}

function usageEntry(worker, model, run, ok) {
  const u = (run && run.usage) || {};
  return {
    worker, model, ok, input: u.input || 0, output: u.output || 0, cacheRead: u.cacheRead || 0, cacheWrite: u.cacheWrite || 0,
    costUsd: (run && run.costUsd) || 0, durationMs: (run && run.durationMs) || 0, turns: (run && run.turns) || 0,
  };
}
function usageTotal(calls) {
  const t = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
  for (const c of calls) for (const k of Object.keys(t)) t[k] += c[k];
  t.costUsd = Math.round(t.costUsd * 10000) / 10000;
  return t;
}
// What the audio worker needs to find a track's 30 s preview (works for catalogue records and for the seed).
const trackOf = (c) => ({ key: trackKey(c), preview: c.preview || c.previewUrl || null, deezerId: c.deezerId || null });
const measurable = (c) => !!trackKey(c.canon) && !!(c.canon.hasPreview || c.canon.previewUrl);

/**
 * @param {{ref:object, raw:string, refresh:boolean}} payload  validated input reference
 * @param {(ev:object)=>void} emit                             progress events (plain data, rendered as text by the UI)
 * @param {{cfg:object, store:object, usage?:object, onStart?:()=>void}} deps  onStart: called once the paid part begins
 * @returns {Promise<{id:string, cached:boolean}>}
 * payload.cacheOnly ('day' | 'ip'): a daily cap is full, so only a stored result may be served; anything else stops here.
 */
async function runSearch({ ref, raw, refresh, cacheOnly }, emit, { cfg, store, usage, onStart }) {
  const t0 = Date.now();
  emit({ t: 'stage', stage: 'resolve' });
  const seed = await resolveSeed(ref);
  const key = songKey(seed.artist, seed.title);
  emit({ t: 'seed', seed: { title: seed.title, artist: seed.artist, cover: seed.cover } });
  if (!refresh) {
    const id = store.findByKey(key);
    if (id && await store.get(id)) return { id, cached: true };
  }
  if (cacheOnly) throw limitError(cacheOnly);
  if (onStart) onStart();
  const audio = new AudioSession(cfg);
  const background = [];   // un-awaited tasks that use the audio session: all settled before it is closed
  const rec = { calls: [], measured: null };   // filled by search(); logged to the usage log whether the search succeeds or fails
  const logUsage = (fields) => {
    if (!usage) return;
    try {
    const au = audio.summary();
    usage.append({
      ts: new Date().toISOString(), label: seed.artist + ' – ' + seed.title, elapsedMs: Date.now() - t0, calls: rec.calls,
      audio: { measured: rec.measured, embedded: au.embedded, cached: au.cached, msPerTrack: au.msPerTrack }, ...fields,
    }).catch(() => {});   // append() never rejects; this is only a guard, the search result must not depend on the log
    } catch (err) { console.error('usage log failed:', err && err.message); }
  };
  try {
    const res = await search({ ref, raw, seed, key, t0 }, emit, { cfg, store, audio, background, rec });
    logUsage({ status: 'ok', resultId: res.id });
    return res;
  } catch (e) {
    logUsage({ status: 'failed', reason: failureReason(e) });
    throw e;
  } finally {
    audio.close();   // stops the analysis child process whatever happened; embed() is a no-op from here on
    await Promise.allSettled(background);
  }
}

async function search({ ref, raw, seed, key, t0 }, emit, { cfg, store, audio, background = [], rec = { calls: [] } }) {
  // ---------- gather ----------
  emit({ t: 'stage', stage: 'gather' });
  const tGather = Date.now();
  const timings = { resolveMs: tGather - t0 };
  const srcStats = {}, calls = rec.calls;
  const mark = (source, status, extra = {}) => { srcStats[source] = { status, ...extra }; emit({ t: 'source', source, status, ...extra }); };
  const activity = (source) => (e) => emit({ t: 'activity', source, tool: e.tool, text: e.text });
  let profile = null, familiarity = null, tags = [], characterScope = null;

  // Audio: the seed is embedded first; everything else is compared against it.
  let seedVec = null, aDone = 0, aTotal = 0;
  const seedVecP = audio.enabled ? audio.embed(trackOf(seed), 0) : Promise.resolve(null);
  const measuredBy = new Map();   // track key -> measured value (or null = failed): later passes carry it over
  const measure = async (cands, priority) => {
    if (!seedVec || !cands.length) return;
    // The progress counts new work only: a track this search already has (or the disk cache holds) costs nothing.
    const work = cands.filter((c) => !c.cached).length;
    aTotal += work;
    await Promise.all(cands.map(async (c) => {
      const v = await audio.embed(trackOf(c.canon), priority);
      const s = v ? cosine(seedVec, v) : null;
      c.audio = s === null ? null : round3(s);
      measuredBy.set(trackKey(c.canon), c.audio);
      if (c.cached) return;
      aDone++;
      if (aDone % 8 === 0 || aDone === aTotal) emit({ t: 'audio', done: aDone, total: aTotal });
    }));
  };
  // One batch of candidates: popularity tiers, then the pre-filter (which of them are worth an embedding), then the
  // measurement. `left` is what the search may still compute; a batch takes its picks out of it before measuring, so
  // batches running side by side cannot spend the same embedding twice.
  const budget = audioBudget(cfg.AUDIO_MAX_TRACKS);
  let left = Math.max(0, cfg.AUDIO_MAX_TRACKS - 1);
  const backedArtists = [], poolArtists = [];
  // `max` is a function: it is read only at the moment of picking, after the lookups this batch had to wait for.
  const measureBatch = async (cands, { max, priority, knownMax = 0, megaMax = 0, artists = backedArtists, onPicked }) => {
    await assignTiers(cands);
    seedVec = seedVec || await seedVecP;
    if (!seedVec) return;
    const fresh = cands.filter((c) => c.audio === undefined && measurable(c));
    await Promise.all(fresh.map(async (c) => { c.cached = await audio.has(trackOf(c.canon)); }));
    const picks = selectForMeasure(fresh, { budget: Math.min(max(), left), knownMax, megaMax, artists });
    const computed = picks.filter((c) => !c.cached).length;
    left -= computed;
    if (onPicked) onPicked(computed);
    await measure(picks, priority);
  };

  // Raw pool (no LLM): fetched and measured in the background while the research worker runs. Lesser-known tracks only.
  const poolTask = (async () => {
    if (!audio.enabled) { mark('audio', 'skipped', { note: audio.reason }); return []; }
    mark('audio', 'running');
    try {
      seedVec = await seedVecP;
      if (!seedVec) { mark('audio', 'failed', { note: audio.reason || 'kaynak şarkının önizlemesi analiz edilemedi' }); return []; }
      const p = await pool.seedPool(seed);
      await assignTiers(p.tracks);
      const lesser = p.tracks.filter(isLesser);
      await measureBatch(lesser, { max: () => budget.pool, priority: 2, artists: poolArtists });
      return lesser;
    } catch (e) { console.error('pool failed:', errText(e)); return []; }
  })();
  background.push(poolTask);

  const lastfm = async () => {
    if (!cfg.LASTFM_API_KEY) { mark('lastfm', 'skipped', { note: 'LASTFM_API_KEY tanımlı değil' }); return []; }
    mark('lastfm', 'running');
    try {
      const [sim, tg] = await Promise.all([sources.lastfmSimilar(cfg.LASTFM_API_KEY, seed), sources.lastfmTags(cfg.LASTFM_API_KEY, seed).catch(() => [])]);
      tags = tg;
      mark('lastfm', 'done', { count: sim.length });
      return sim.map((c) => ({ artist: c.artist, title: c.title, url: c.url, score: c.score, why: 'Last.fm dinleyici verisi: bu şarkıyı dinleyenler bunu da dinliyor.' }));
    } catch (e) { mark('lastfm', 'failed', { note: errText(e) }); return []; }
  };
  const listenbrainz = async () => {
    mark('listenbrainz', 'running');
    try {
      const r = await sources.listenbrainzSimilar(seed);
      mark('listenbrainz', r.skipped ? 'skipped' : 'done', { count: r.candidates.length, note: r.note });
      return r.candidates.map((c) => ({ artist: c.artist, title: c.title, url: c.url, score: c.score, why: 'ListenBrainz dinleme oturumlarında bu şarkıyla birlikte çalınıyor.' }));
    } catch (e) { mark('listenbrainz', 'failed', { note: errText(e) }); return []; }
  };
  const character = async () => {
    mark('character', 'running');
    try {
      const { data, run } = await workers.characterWorker(seed, cfg, activity('character'));
      calls.push(usageEntry('character', cfg.MODEL_CHARACTER, run, true));
      profile = data.profile; familiarity = data.familiarity;
      characterScope = { total: data.candidates.length, outside: data.candidates.filter((c) => c.scope === 'outside').length };
      if (profile) emit({ t: 'profile', profile });
      mark('character', 'done', { count: data.candidates.length });
      return data.candidates.map((c) => ({ artist: c.artist, title: c.title, why: c.why, traits: c.traits }));
    } catch (e) {
      calls.push(usageEntry('character', cfg.MODEL_CHARACTER, e.run || e.partial, false));
      console.error('character worker failed:', errText(e));
      mark('character', 'failed', { note: WORKER_FAILED }); return [];
    }
  };

  // Catalogue lookups, remembered per raw candidate so the early (listener) pass and the final pass never repeat one.
  const looked = new Map();
  let lookups = 0, lookupErrors = 0;
  const verify = async (cands, onProgress) => {
    let done = 0, found = 0;
    await mapPool(cands, VERIFY_CONCURRENCY, async (rawCand) => {
      if (!looked.has(rawCand.key)) {
        let canon = null;
        lookups++;
        try { canon = await findTrack(rawCand.artist, rawCand.title); } catch { lookupErrors++; }
        looked.set(rawCand.key, canon);
      }
      if (looked.get(rawCand.key)) found++;
      done++;
      if (onProgress && (done % 4 === 0 || done === cands.length)) onProgress(done, found);
    });
    return cands.map((rawCand) => ({ raw: rawCand, canon: looked.get(rawCand.key) || null }));
  };

  // Listener data arrives within seconds: it is verified and measured right away, in the background.
  // Each source gets its own pass (a slow ListenBrainz must not hold Last.fm's candidates back); they share one budget.
  // While a source has not picked yet, part of the shared budget stays reserved for it (ListenBrainz LB_SHARE, Last.fm
  // the rest), so whichever source answers first cannot take every slot. A reservation ends as soon as its source has
  // picked or settled without candidates (empty, skipped, failed); a source that was held back by it is then topped up.
  let lf = [], lb = [], listenerLeft = budget.listener;
  const lbReserve = Math.round(budget.listener * LB_SHARE);
  const reserve = { lastfm: budget.listener - lbReserve, listenbrainz: lbReserve };
  const pending = { lastfm: true, listenbrainz: true };
  const settled = {};   // type -> its early candidates, once its pass is over
  const otherOf = (type) => (type === 'lastfm' ? 'listenbrainz' : 'lastfm');
  const listenerMax = (type) => Math.max(0, listenerLeft - (pending[otherOf(type)] ? reserve[otherOf(type)] : 0));
  const earlyPass = async (type, items) => {
    let cands = [];
    try {
      if (items.length) {
        const early = mergeRaw([{ type, items }], seed);
        cands = mergeVerified(await verify(selectForVerify(early.candidates, MAX_VERIFY_LISTENER)), seed);
        await measureBatch(cands, {
          max: () => listenerMax(type), priority: 1, knownMax: type === 'lastfm' ? 5 : 1, megaMax: type === 'lastfm' ? 1 : 0,
          onPicked: (n) => { listenerLeft -= n; pending[type] = false; },
        });
      }
    } catch (e) { console.error('early listener pass failed:', errText(e)); }
    pending[type] = false;
    settled[type] = cands;
    if (!settled[otherOf(type)]) return;
    // The last pass to end: a source that picked while the other still held its reservation gets what is left
    // (lesser-known candidates only; whatever is already measured is skipped).
    for (const t of ['lastfm', 'listenbrainz']) {
      if (!settled[t].length || listenerLeft <= 0) continue;
      try {
        await measureBatch(settled[t], { max: () => listenerLeft, priority: 1, onPicked: (n) => { listenerLeft -= n; } });
      } catch (e) { console.error('early listener top-up failed:', errText(e)); }
    }
  };
  const listenerTask = (async () => {
    await Promise.all([
      lastfm().then((items) => { lf = items; return earlyPass('lastfm', items); }),
      listenbrainz().then((items) => { lb = items; return earlyPass('listenbrainz', items); }),
    ]);
    listenerLeft = 0;   // both listener passes are over: what they left goes to the character worker's candidates
    timings.listenerMs = Date.now() - tGather;
  })();
  background.push(listenerTask);
  const ch = await character();
  timings.characterMs = Date.now() - tGather;
  audio.beginPhase();   // the research phase may have been slow: what is measured from here on gets a fresh time budget (hard-capped)
  // The character worker's candidates are looked up and queued for measurement at once, while the listener pass may
  // still be measuring: the audio worker never idles through a lookup phase, and the final pass below finds them done.
  // Whatever the listener pass has not picked yet stays reserved for it (left - listenerLeft); the final pass gives the
  // character candidates that missed out here whatever is left over.
  const characterTask = (async () => {
    try {
      const early = mergeRaw([{ type: 'character', items: ch }], seed);
      const cands = mergeVerified(await verify(selectForVerify(early.candidates, MAX_VERIFY)), seed);
      await measureBatch(cands, { max: () => left - listenerLeft, priority: 1, knownMax: 3 });
    } catch (e) { console.error('early character pass failed:', errText(e)); }
  })();
  background.push(characterTask);
  await Promise.all([listenerTask, characterTask]);
  timings.gatherMs = Date.now() - tGather;

  // ---------- verify & clean ----------
  const tVerify = Date.now();
  const merged = mergeRaw([{ type: 'lastfm', items: lf }, { type: 'listenbrainz', items: lb }, { type: 'character', items: ch }], seed);
  // Every candidate the early passes already looked up stays (its lookup and measurement are done and often it is one
  // of the deep, lesser-known positions); MAX_VERIFY caps only the new lookups, with the multi-source priority.
  const carried = merged.candidates.filter((c) => looked.has(c.key));
  const added = new Set(selectForVerify(merged.candidates.filter((c) => !looked.has(c.key)), Math.max(0, MAX_VERIFY - carried.length)));
  const toVerify = merged.candidates.filter((c) => looked.has(c.key) || added.has(c));
  emit({ t: 'stage', stage: 'verify', total: toVerify.length });
  const pairs = await verify(toVerify, (done, found) => emit({ t: 'verify', done, total: toVerify.length, found }));
  const verified = mergeVerified(pairs, seed);
  await assignTiers(verified);
  timings.verifyMs = Date.now() - tVerify;

  // ---------- measured audio similarity ----------
  // What the early passes measured is carried over (no second embedding). The rest of the budget goes to the candidates
  // not measured yet (named by two sources: only now can a mega-hit qualify), then to what is left of the pool.
  const tAudio = Date.now();
  for (const c of verified) { const k = trackKey(c.canon); if (measuredBy.has(k)) c.audio = measuredBy.get(k); }
  emit({ t: 'stage', stage: 'audio', total: verified.length });
  seedVec = await seedVecP;
  await measureBatch(verified, { max: () => left, priority: 1, knownMax: 2, megaMax: 1 });
  const poolTracks = await poolTask;
  if (seedVec && left > 0) await measureBatch(poolTracks, { max: () => left, priority: 2, artists: poolArtists });
  for (const c of verified) if (typeof c.audio !== 'number') c.audio = null;
  const all = addPool(verified, poolTracks, seed);
  const measuredCount = all.filter((c) => typeof c.audio === 'number').length;
  if (seedVec) mark('audio', measuredCount ? 'done' : 'failed', { count: measuredCount, note: measuredCount ? '' : (audio.reason || 'hiçbir önizleme analiz edilemedi') });
  timings.audioMs = Date.now() - tAudio;

  const scale = audioScale(all);
  const forRank = selectForRank(all, { poolMin: scale.poolMin, floor: scale.floor });
  if (!forRank.length) {
    const unreachable = lookups && lookupErrors === lookups;
    const err = userError(unreachable
      ? 'Müzik kataloğuna (Deezer/iTunes) ulaşılamadı; biraz sonra tekrar deneyin.'
      : 'Bu şarkı için doğrulanabilir, az bilinen benzer şarkı adayı bulunamadı. Biraz sonra "yeniden ara" ile tekrar deneyin.', 502);
    err.reason = unreachable ? 'catalog_unreachable' : 'no_candidates';
    throw err;
  }

  // ---------- rank ----------
  const tRank = Date.now();
  emit({ t: 'stage', stage: 'rank', total: forRank.length });
  let picks, rankFallback = false;
  try {
    const { data, run } = await workers.rankWorker({ seed, profile, tags, candidates: rankInput(forRank), audioFloor: scale.floor, count: cfg.RESULT_COUNT + SECTIONS.reserveMax }, cfg);
    calls.push(usageEntry('rank', cfg.MODEL_RANK, run, true));
    picks = data.results;
  } catch (e) {
    calls.push(usageEntry('rank', cfg.MODEL_RANK, e.run || e.partial, false));
    console.error('rank failed:', errText(e));
    picks = fallbackRank(forRank); rankFallback = true;
  }
  timings.rankMs = Date.now() - tRank;
  // Main picks, reserves, the "known" section and its reserves, as one list ordered from most to least similar.
  const list = assemble(picks, forRank, all, { count: cfg.RESULT_COUNT, scale });

  // ---------- store ----------
  emit({ t: 'stage', stage: 'save' });
  const results = list.map(({ candidate: c, why, tags: tg, section }, i) => ({
    rank: i + 1, title: c.canon.title, artist: c.canon.artist, album: c.canon.album || '', cover: c.canon.cover || null,
    deezerId: c.canon.deezerId || null, appleUrl: c.canon.appleUrl || null, previewUrl: c.canon.previewUrl || null,
    why, tags: tg,
    audio: typeof c.audio === 'number' ? c.audio : null,   // measured similarity of the 30 s excerpts (0-1); null = not measured
    section,                                               // 'main' | 'known' | 'reserve' (see candidates.assemble)
    tier: c.tier || null, popularity: c.popularity || null,   // how well known: tier + the raw signal {rank, fans}
    sources: isPoolOnly(c)
      ? [{ type: 'audio', name: null, url: null, why: 'Hiçbir kaynak önermedi: katalog komşuları arasından yalnızca ölçülen ses benzerliğiyle bulundu.' }]
      : c.sources.map((s) => ({ type: s.type, name: s.name || null, url: s.url || null, why: s.why || '' })),
  }));
  // Candidates the catalogue did not confirm (possible hallucinations or songs missing from Deezer/iTunes), kept for inspection.
  const unverified = pairs.filter((p) => !p.canon).slice(0, 40).map((p) => ({ artist: p.raw.artist, title: p.raw.title, sources: [...new Set(p.raw.sources.map((s) => s.type))] }));
  const poolOnly = all.filter(isPoolOnly);
  const fromCharacter = (x) => x.sources.some((s) => s.type === 'character');
  if (characterScope) {
    // How many of the character worker's candidates exist in the catalogue, and how well known the surviving ones are.
    characterScope.checked = pairs.filter((p) => fromCharacter(p.raw)).length;
    characterScope.verified = pairs.filter((p) => p.canon && fromCharacter(p.raw)).length;
    characterScope.tiers = tierCounts(verified.filter(fromCharacter));
  }
  rec.measured = measuredCount;
  // Popularity data missing for many songs (Deezer trouble): a well-known song may sit among the lesser-known ones. The
  // result is kept and shown with a note, but the next search for this seed runs fresh instead of reusing it.
  const degraded = popularityDegraded({ cands: verified, lookups, lookupErrors });
  const section = (name) => results.filter((r) => r.section === name).length;
  const saved = await store.save({
    version: 3, createdAt: new Date().toISOString(), key, cache: !degraded, input: { kind: ref.kind, raw: String(raw).slice(0, 300) },
    seed, profile, familiarity, lastfmTags: tags, results,
    stats: {
      elapsedMs: Date.now() - t0, timings, sources: srcStats, rankFallback,
      ...(degraded ? { notice: POPULARITY_MISSING } : {}),
      candidates: {
        raw: merged.total, droppedSeedRelated: merged.dropped, unique: merged.candidates.length, checked: toVerify.length, carried: carried.length, verified: verified.length,
        pool: poolOnly.length, ranked: forRank.length, poolRanked: forRank.filter(isPoolOnly).length,
        tiers: tierCounts(all), main: section('main'), known: section('known'), reserve: section('reserve'),
      },
      audio: { ...audio.summary(), seed: !!seedVec, measured: measuredCount, budget: { ...budget, unused: left }, floor: scale.floor, poolMin: scale.poolMin },
      character: characterScope,
      unverified,
      usage: { calls, total: usageTotal(calls) },
    },
  });
  return { id: saved.id, cached: false };
}

module.exports = { runSearch, audioBudget, poolBudget };
