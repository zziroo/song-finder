'use strict';
// resolve -> gather (parallel sources + raw pool) -> verify against the catalogue -> measure audio similarity -> rank -> store
const { resolveSeed, userError } = require('./resolve');
const { findTrack } = require('./catalog');
const sources = require('./sources');
const workers = require('./workers');
const pool = require('./pool');
const { AudioSession, trackKey, cosine, round3 } = require('./audio');
const { songKey } = require('./text');
const { failureReason } = require('./usage');
const {
  mergeRaw, selectForVerify, mergeVerified, enforceRank, fallbackRank, rankInput,
  addPool, selectForRank, expansionArtists, isPoolOnly, audioScale,
} = require('./candidates');

const MAX_VERIFY = 110;
const VERIFY_CONCURRENCY = 4;
const POOL_SHARE = 0.45;        // share of the per-search embedding budget the first raw pool may use (an upper bound, see poolBudget)
const EXPAND_MAX = 40;          // second-hop pool tracks
const errText = (e) => String((e && e.message) || 'hata').slice(0, 160);
// Worker failures: the detail (CLI stderr / model text can end up in the message) goes to the server log only;
// what is stored with the result is a generic note.
const WORKER_FAILED = 'Bu kaynak çalıştırılamadı (ayrıntı sunucu günlüğünde).';

// How many embeddings the first raw pool may compute: its share of the budget, but never so many that the seed (1) and
// up to MAX_VERIFY source-backed candidates could no longer all be measured within AUDIO_MAX_TRACKS.
const poolBudget = (maxTracks, { share = POOL_SHARE, reserve = MAX_VERIFY } = {}) => Math.max(0, Math.min(Math.floor(maxTracks * share), maxTracks - 1 - reserve));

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

/**
 * @param {{ref:object, raw:string, refresh:boolean}} payload  validated input reference
 * @param {(ev:object)=>void} emit                             progress events (plain data, rendered as text by the UI)
 * @param {{cfg:object, store:object}} deps
 * @returns {Promise<{id:string, cached:boolean}>}
 */
async function runSearch({ ref, raw, refresh }, emit, { cfg, store, usage }) {
  const t0 = Date.now();
  emit({ t: 'stage', stage: 'resolve' });
  const seed = await resolveSeed(ref);
  const key = songKey(seed.artist, seed.title);
  emit({ t: 'seed', seed: { title: seed.title, artist: seed.artist, cover: seed.cover } });
  if (!refresh) {
    const id = store.findByKey(key);
    if (id && await store.get(id)) return { id, cached: true };
  }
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
  const srcStats = {}, calls = rec.calls;
  const mark = (source, status, extra = {}) => { srcStats[source] = { status, ...extra }; emit({ t: 'source', source, status, ...extra }); };
  const activity = (source) => (e) => emit({ t: 'activity', source, tool: e.tool, text: e.text });
  let profile = null, familiarity = null, tags = [], communityNote = '', characterScope = null;

  // Audio: the seed is embedded first; everything else is compared against it.
  let seedVec = null, aDone = 0, aTotal = 0;
  const seedVecP = audio.enabled ? audio.embed(trackOf(seed), 0) : Promise.resolve(null);
  const measure = async (cands, priority) => {
    if (!seedVec || !cands.length) return;
    aTotal += cands.length;
    await Promise.all(cands.map(async (c) => {
      const v = await audio.embed(trackOf(c.canon), priority);
      const s = v ? cosine(seedVec, v) : null;
      c.audio = s === null ? null : round3(s);
      aDone++;
      if (aDone % 8 === 0 || aDone === aTotal) emit({ t: 'audio', done: aDone, total: aTotal });
    }));
  };
  // Raw pool (no LLM): fetched and measured in the background while the research workers run.
  const poolCap = poolBudget(cfg.AUDIO_MAX_TRACKS);
  audio.poolLimit = poolCap;   // the raw pool cannot eat the budget the source-backed candidates need
  const poolTask = (async () => {
    const none = { tracks: [], related: [] };
    if (!audio.enabled) { mark('audio', 'skipped', { note: audio.reason }); return none; }
    mark('audio', 'running');
    try {
      seedVec = await seedVecP;
      if (!seedVec) { mark('audio', 'failed', { note: audio.reason || 'kaynak şarkının önizlemesi analiz edilemedi' }); return none; }
      const p = await pool.seedPool(seed, { max: poolCap });
      await measure(p.tracks, 2);
      return p;
    } catch (e) { console.error('pool failed:', errText(e)); return none; }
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
  const community = async () => {
    mark('community', 'running');
    try {
      const { data, run } = await workers.communityWorker(seed, cfg, activity('community'));
      calls.push(usageEntry('community', cfg.MODEL_RESEARCH, run, true));
      communityNote = data.notes;
      mark('community', 'done', { count: data.candidates.length, note: data.notes });
      return data.candidates.map((c) => ({ artist: c.artist, title: c.title, name: c.sourceName, url: c.sourceUrl, why: c.why, evidence: c.evidence }));
    } catch (e) {
      calls.push(usageEntry('community', cfg.MODEL_RESEARCH, e.run || e.partial, false));
      console.error('community worker failed:', errText(e));
      mark('community', 'failed', { note: WORKER_FAILED }); return [];
    }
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
  const [lf, lb, cm, ch] = await Promise.all([lastfm(), listenbrainz(), community(), character()]);

  // ---------- verify & clean ----------
  const merged = mergeRaw([
    { type: 'lastfm', items: lf }, { type: 'listenbrainz', items: lb }, { type: 'community', items: cm }, { type: 'character', items: ch },
  ], seed);
  const toVerify = selectForVerify(merged.candidates, MAX_VERIFY);
  emit({ t: 'stage', stage: 'verify', total: toVerify.length });
  const pairs = [];
  let done = 0, found = 0, lookupErrors = 0;
  await mapPool(toVerify, VERIFY_CONCURRENCY, async (rawCand) => {
    let canon = null;
    try { canon = await findTrack(rawCand.artist, rawCand.title); } catch { lookupErrors++; }
    if (canon) found++;
    pairs.push({ raw: rawCand, canon });
    done++;
    if (done % 4 === 0 || done === toVerify.length) emit({ t: 'verify', done, total: toVerify.length, found });
  });
  // Keep the original (source) order stable regardless of lookup timing.
  pairs.sort((a, b) => toVerify.indexOf(a.raw) - toVerify.indexOf(b.raw));
  const verified = mergeVerified(pairs, seed);

  // ---------- measured audio similarity ----------
  // Source-backed candidates first (they jump the queue), then whatever is left of the pool, then one second hop.
  emit({ t: 'stage', stage: 'audio', total: verified.length });
  seedVec = await seedVecP;
  audio.beginPhase();       // the research phase may have been slow: the verified candidates get a fresh time budget (hard-capped)
  await measure(verified, 1);
  const firstPool = await poolTask;
  audio.poolLimit = Infinity;   // second hop: whatever budget the verified candidates left over
  let all = addPool(verified, firstPool.tracks, seed);
  let expanded = 0;
  if (seedVec) {
    try {
      const covered = [seed.artistId, ...firstPool.related.map((a) => a.id)].filter(Boolean);
      const artistIds = expansionArtists(all, covered);
      if (artistIds.length) {
        const extra = await pool.expandPool(artistIds, seed, { max: EXPAND_MAX, exclude: new Set(all.map((c) => c.key)) });
        await measure(extra, 2);
        all = addPool(all, extra, seed);
        expanded = artistIds.length;
      }
    } catch (e) { console.error('pool expansion failed:', errText(e)); }
    const measured = all.filter((c) => typeof c.audio === 'number').length;
    mark('audio', measured ? 'done' : 'failed', { count: measured, note: measured ? '' : (audio.reason || 'hiçbir önizleme analiz edilemedi') });
  }
  const scale = audioScale(all);
  const forRank = selectForRank(all, { poolMin: scale.poolMin });
  if (!forRank.length) {
    const unreachable = toVerify.length && lookupErrors === toVerify.length;
    const err = userError(unreachable
      ? 'Müzik kataloğuna (Deezer/iTunes) ulaşılamadı; biraz sonra tekrar deneyin.'
      : 'Bu şarkı için doğrulanabilir benzer şarkı adayı bulunamadı. Biraz sonra "yeniden ara" ile tekrar deneyin.', 502);
    err.reason = unreachable ? 'catalog_unreachable' : 'no_candidates';
    throw err;
  }

  // ---------- rank ----------
  emit({ t: 'stage', stage: 'rank', total: forRank.length });
  let picks, rankFallback = false;
  try {
    const { data, run } = await workers.rankWorker({ seed, profile, tags, candidates: rankInput(forRank), audioFloor: scale.floor, count: cfg.RESULT_COUNT }, cfg);
    calls.push(usageEntry('rank', cfg.MODEL_RANK, run, true));
    picks = data.results;
  } catch (e) {
    calls.push(usageEntry('rank', cfg.MODEL_RANK, e.run || e.partial, false));
    console.error('rank failed:', errText(e));
    picks = fallbackRank(forRank); rankFallback = true;
  }
  const top = enforceRank(picks, forRank, cfg.RESULT_COUNT);

  // ---------- store ----------
  emit({ t: 'stage', stage: 'save' });
  const results = top.map(({ candidate: c, why, tags: tg }, i) => ({
    rank: i + 1, title: c.canon.title, artist: c.canon.artist, album: c.canon.album || '', cover: c.canon.cover || null,
    deezerId: c.canon.deezerId || null, appleUrl: c.canon.appleUrl || null, previewUrl: c.canon.previewUrl || null,
    why, tags: tg,
    audio: typeof c.audio === 'number' ? c.audio : null,   // measured similarity of the 30 s excerpts (0-1); null = not measured
    sources: isPoolOnly(c)
      ? [{ type: 'audio', name: null, url: null, why: 'Hiçbir kaynak önermedi: katalog komşuları arasından yalnızca ölçülen ses benzerliğiyle bulundu.' }]
      : c.sources.map((s) => ({ type: s.type, name: s.name || null, url: s.url || null, why: s.why || '', ...(s.evidence ? { evidence: s.evidence } : {}) })),
  }));
  // Candidates the catalogue did not confirm (possible hallucinations or songs missing from Deezer/iTunes), kept for inspection.
  const unverified = pairs.filter((p) => !p.canon).slice(0, 40).map((p) => ({ artist: p.raw.artist, title: p.raw.title, sources: [...new Set(p.raw.sources.map((s) => s.type))] }));
  const poolOnly = all.filter(isPoolOnly);
  rec.measured = all.filter((c) => typeof c.audio === 'number').length;
  const saved = await store.save({
    version: 2, createdAt: new Date().toISOString(), key, input: { kind: ref.kind, raw: String(raw).slice(0, 300) },
    seed, profile, familiarity, lastfmTags: tags, communityNote, results,
    stats: {
      elapsedMs: Date.now() - t0, sources: srcStats, rankFallback,
      candidates: {
        raw: merged.total, droppedSeedRelated: merged.dropped, unique: merged.candidates.length, checked: toVerify.length, verified: verified.length,
        pool: poolOnly.length, ranked: forRank.length, poolRanked: forRank.filter(isPoolOnly).length,
      },
      audio: { ...audio.summary(), seed: !!seedVec, measured: all.filter((c) => typeof c.audio === 'number').length, expandedArtists: expanded },
      character: characterScope,
      unverified,
      usage: { calls, total: usageTotal(calls) },
    },
  });
  return { id: saved.id, cached: false };
}

module.exports = { runSearch, poolBudget };
