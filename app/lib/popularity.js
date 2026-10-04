'use strict';
// How well known is a track? Two free Deezer numbers, both stored with every candidate:
//   rank  the track's popularity score (0 - ~1 000 000), part of every track object. It follows current streaming on
//         Deezer and is compressed for small markets: a Turkish all-time hit sits at 170-400 k, where an international
//         mid-size indie track sits too.
//   fans  the artist's follower count (one request per artist, cached in memory). It is NOT compressed for Turkey
//         (Duman 736 k, Portugal. The Man 139 k), so it separates "song of a big artist" from "song of a small artist".
// Calibration (README "Bilinirlik"): 66 tracks from global hits to obscure ones, Turkish and international, old and new.
const cat = require('./catalog');

const TIERS = ['discovery', 'lesser', 'known', 'mega'];   // level 0-3
const TIER_LABEL = { discovery: 'keşif', lesser: 'az bilinen', known: 'bilinen', mega: 'çok bilinen' };
const T = {
  megaRank: 800000,                             // a global hit whatever the artist
  megaBigRank: 600000, megaBigFans: 500000,     // a big artist's track that is still streamed heavily
  knownRank: 400000,                            // above this a track is its act's well-known single even for small acts
  bigFans: 150000, bigKnownRank: 150000,        // a big artist's track with steady streams is a known song
  discoveryRank: 200000,
};

const numOrNull = (v) => (Number.isFinite(v) && v > 0 ? Math.round(v) : null);
// {rank, fans} -> tier. Missing numbers: no rank (an iTunes-only track) counts as "lesser"; no fans = rank alone decides.
function tierOf(pop) {
  const rank = numOrNull(pop && pop.rank), fans = numOrNull(pop && pop.fans) || 0;
  if (rank === null) return 'lesser';
  if (rank >= T.megaRank || (fans >= T.megaBigFans && rank >= T.megaBigRank)) return 'mega';
  if (rank >= T.knownRank || (fans >= T.bigFans && rank >= T.bigKnownRank)) return 'known';
  if (rank >= T.discoveryRank || fans >= T.bigFans) return 'lesser';
  return 'discovery';
}
const tierLevel = (tier) => { const i = TIERS.indexOf(tier); return i < 0 ? 1 : i; };
const isLesser = (c) => tierLevel(c.tier) <= 1;

// ---------- artist fan counts ----------
// The lookups share the Deezer gate with the catalogue searches and the page's preview requests (/api/preview refuses
// when the gate is backed up), so: one lookup per artist at a time (concurrent callers share it), a small global
// concurrency limit, and a failure is remembered for a few minutes (longer than one search) instead of being retried
// by every later batch through Deezer's quota sleeps.
const fanCache = new Map();   // artistId -> fans (null = Deezer has no number); bounded
const fanFailed = new Map();  // artistId -> time until which a failed lookup is not retried
const fanInflight = new Map();   // artistId -> Promise<fans|null>
const FAN_CACHE_MAX = 5000;
const FAN_FAIL_TTL_MS = 5 * 60 * 1000;
const FAN_CONCURRENCY = 2;
let fanActive = 0;
const fanWaiting = [];
async function fanSlot(fn) {
  if (fanActive >= FAN_CONCURRENCY) await new Promise((r) => fanWaiting.push(r));
  else fanActive++;
  try { return await fn(); } finally {
    const next = fanWaiting.shift();
    if (next) next(); else fanActive--;   // the slot passes straight to the next waiter
  }
}
async function artistFans(artistId, fetchFans = cat.deezerArtistFans) {
  if (!Number.isSafeInteger(artistId) || artistId <= 0) return null;
  if (fanCache.has(artistId)) return fanCache.get(artistId);
  const failedUntil = fanFailed.get(artistId);
  if (failedUntil !== undefined) { if (failedUntil > Date.now()) return null; fanFailed.delete(artistId); }
  if (fanInflight.has(artistId)) return fanInflight.get(artistId);
  const p = (async () => {
    try {
      const fans = numOrNull(await fanSlot(() => fetchFans(artistId)));
      fanCache.set(artistId, fans);
      while (fanCache.size > FAN_CACHE_MAX) fanCache.delete(fanCache.keys().next().value);
      return fans;
    } catch {
      fanFailed.set(artistId, Date.now() + FAN_FAIL_TTL_MS);
      while (fanFailed.size > FAN_CACHE_MAX) fanFailed.delete(fanFailed.keys().next().value);
      return null;
    } finally { fanInflight.delete(artistId); }
  })();
  fanInflight.set(artistId, p);
  return p;
}

// Sets c.popularity = {rank, fans} and c.tier on candidates ({canon}). Fan counts are looked up only where they can
// change the tier (not for tracks whose rank alone makes them mega, not for iTunes-only tracks).
async function assignTiers(cands, { fetchFans, concurrency = FAN_CONCURRENCY } = {}) {
  const need = [...new Set(cands.filter((c) => !c.tier && c.canon && c.canon.artistId && c.canon.rank > 0 && c.canon.rank < T.megaRank).map((c) => c.canon.artistId))];
  const fans = new Map();
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, need.length) }, async () => {
    while (i < need.length) { const id = need[i++]; fans.set(id, await artistFans(id, fetchFans)); }
  }));
  for (const c of cands) {
    if (c.tier || !c.canon) continue;
    c.popularity = { rank: numOrNull(c.canon.rank), fans: fans.has(c.canon.artistId) ? fans.get(c.canon.artistId) : null };
    c.tier = tierOf(c.popularity);
  }
  return cands;
}

const tierCounts = (cands) => { const out = { discovery: 0, lesser: 0, known: 0, mega: 0 }; for (const c of cands) if (out[c.tier] !== undefined) out[c.tier]++; return out; };

// A search whose popularity data is mostly missing: Deezer lookups failed or the candidates came from iTunes (no rank,
// tiered as "lesser" by default, so a mega-hit could pass as a lesser-known song). Such a result is still shown, with a
// note, but not reused from the seed cache. `rankless` = candidates without a Deezer rank, `lookupErrors` = catalogue
// lookups that failed outright.
const RANKLESS_MAX_SHARE = 0.5;
function popularityDegraded({ cands = [], lookups = 0, lookupErrors = 0 } = {}) {
  const rankless = cands.filter((c) => !(c.popularity && numOrNull(c.popularity.rank))).length;
  return (cands.length > 0 && rankless / cands.length > RANKLESS_MAX_SHARE) || (lookups > 0 && lookupErrors / lookups > RANKLESS_MAX_SHARE);
}

module.exports = { TIERS, TIER_LABEL, THRESHOLDS: T, FAN_CONCURRENCY, FAN_FAIL_TTL_MS, tierOf, tierLevel, isLesser, artistFans, assignTiers, tierCounts, popularityDegraded };
