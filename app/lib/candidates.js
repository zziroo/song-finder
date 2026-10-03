'use strict';
// Pure candidate bookkeeping: merge sources, drop the seed / its versions / its artist, dedupe, final rules.
const { songKey, normTitle, normArtist, involvesArtist, sameArtist } = require('./text');

const SOURCE_TYPES = ['lastfm', 'listenbrainz', 'community', 'character'];

// Why a candidate must be dropped relative to the seed (null = keep).
//  'seed'   same title + same artist            'artist' any song by the seed's artist
// A same-title song by another artist (cover, remix, or an unrelated "Hold On") is KEPT: it carries the sameTitle
// flag and the ranker decides.
function dropReason(seed, artist, title) {
  const seedArtists = seed.artists && seed.artists.length ? seed.artists : [seed.artist];
  const sameTitle = normTitle(title) === normTitle(seed.title);
  const bySeedArtist = involvesArtist(artist, seedArtists);
  if (sameTitle && bySeedArtist) return 'seed';
  if (bySeedArtist) return 'artist';
  return null;
}
// Same-title songs by other artists collide with the seed ("Hello", "Hold On", covers): kept, but flagged for the ranker.
const sameTitleFlag = (seed, title) => normTitle(title) === normTitle(seed.title);

function addSource(list, s) {
  if (!list.some((x) => x.type === s.type && (x.url || '') === (s.url || ''))) list.push(s);
}

// lists: [{type, items:[{artist,title,why?,traits?,name?,url?,score?}]}] -> unique raw candidates in first-seen order.
function mergeRaw(lists, seed) {
  const map = new Map();
  let total = 0, dropped = 0;
  for (const { type, items } of lists) {
    for (const it of items || []) {
      total++;
      if (dropReason(seed, it.artist, it.title)) { dropped++; continue; }
      const key = songKey(it.artist, it.title);
      if (key.length < 3) continue;
      let c = map.get(key);
      if (!c) { c = { artist: it.artist, title: it.title, key, sources: [] }; map.set(key, c); }
      addSource(c.sources, { type, name: it.name || null, url: it.url || null, why: it.why || '', traits: it.traits || [], score: it.score || 0, evidence: it.evidence || null });
    }
  }
  return { candidates: [...map.values()], total, dropped };
}

const typeCount = (c) => new Set(c.sources.map((s) => s.type)).size;

// Caps the number of catalogue lookups: multi-source candidates first, then round-robin over source types.
function selectForVerify(candidates, max) {
  if (candidates.length <= max) return candidates.slice();
  const picked = new Set();
  for (const c of candidates) if (typeCount(c) > 1 && picked.size < max) picked.add(c);
  const queues = SOURCE_TYPES.map((t) => candidates.filter((c) => !picked.has(c) && c.sources[0].type === t));
  for (let i = 0; picked.size < max && queues.some((q) => i < q.length); i++) {
    for (const q of queues) if (i < q.length && picked.size < max) picked.add(q[i]);
  }
  return candidates.filter((c) => picked.has(c));
}

// pairs: [{raw, canon}] with canon = catalogue record (or null). Dedupes on canonical artist+title and re-applies the seed rules.
function mergeVerified(pairs, seed) {
  const map = new Map();
  for (const { raw, canon } of pairs) {
    if (!canon) continue;
    if (dropReason(seed, canon.artist, canon.title) || (canon.artists || []).some((a) => dropReason(seed, a, canon.title) === 'seed' || dropReason(seed, a, canon.title) === 'artist')) continue;
    if (seed.deezerId && canon.deezerId === seed.deezerId) continue;
    const key = songKey(canon.artist, canon.title);
    let c = map.get(key);
    if (!c) { c = { key, canon, sources: [], sameTitle: sameTitleFlag(seed, canon.title) }; map.set(key, c); }
    for (const s of raw.sources) addSource(c.sources, s);
  }
  return [...map.values()];
}

// Final guard on the ranker's picks: valid refs only, at most `perArtist` songs per artist, at most `n` results.
function enforceRank(picks, candidates, n, perArtist = 2) {
  const out = [], artists = [];
  for (const p of picks) {
    const c = candidates[p.ref];
    if (!c) continue;
    const a = c.canon.artist;
    if (artists.filter((x) => sameArtist(x, a)).length >= perArtist) continue;
    artists.push(a);
    out.push({ candidate: c, why: p.why, tags: p.tags });
    if (out.length >= n) break;
  }
  return out;
}

// ---------- measured audio similarity ----------
// Thresholds for the CLAP model in lib/audio.js (see README "Ses benzerliği" for the measurements behind them).
const AUDIO = { poolMin: 0.75, expandMin: 0.72, low: 0.62 };
const isPoolOnly = (c) => !c.sources.length;
const hasAudio = (c) => typeof c.audio === 'number';

// Adds raw pool tracks to the verified (source-backed) candidates. A pool track that a source also named stays source-backed.
function addPool(verified, poolTracks, seed) {
  const map = new Map(verified.map((c) => [c.key, c]));
  for (const p of poolTracks) {
    const key = songKey(p.canon.artist, p.canon.title);
    const known = map.get(key);
    if (known) { known.pool = known.pool || p.via; continue; }
    if (dropReason(seed, p.canon.artist, p.canon.title)) continue;
    map.set(key, { key, canon: p.canon, sources: [], sameTitle: sameTitleFlag(seed, p.canon.title), pool: p.via || 'pool', audio: typeof p.audio === 'number' ? p.audio : null });
  }
  return [...map.values()];
}

// What the ranker gets to see: every source-backed candidate (the weakest by audio are cut when there are too many)
// plus the pool-only tracks whose measured similarity is high. Without a measurement a pool track is never shown.
// Thresholds for one search. The fixed ones fit a typical modern recording; an unusual or old recording measures low
// against everything, so the floor follows the run: at least ~20 measured candidates stay above it.
function audioScale(all) {
  const s = all.map((c) => c.audio).filter(Number.isFinite).sort((a, b) => b - a);
  if (!s.length) return { floor: AUDIO.low, poolMin: AUDIO.poolMin };
  const at = (i) => s[Math.min(i, s.length - 1)];
  const floor = Math.min(AUDIO.low, at(19));
  const poolMin = Math.min(AUDIO.poolMin, Math.max(floor + 0.05, at(11)));
  return { floor: Math.round(floor * 100) / 100, poolMin: Math.round(poolMin * 100) / 100 };
}

function selectForRank(all, { maxBacked = 100, maxPool = 30, poolMin = AUDIO.poolMin, perArtist = 2 } = {}) {
  let backed = all.filter((c) => !isPoolOnly(c));
  if (backed.length > maxBacked) {
    const order = (c) => (typeCount(c) > 1 ? 1 : 0) + (hasAudio(c) ? c.audio : 0.6);
    const keep = new Set(backed.slice().sort((a, b) => order(b) - order(a)).slice(0, maxBacked));
    backed = backed.filter((c) => keep.has(c));
  }
  const pool = [], artists = [];
  for (const c of all.filter((x) => isPoolOnly(x) && hasAudio(x) && x.audio >= poolMin && !x.sameTitle).sort((a, b) => b.audio - a.audio)) {
    if (pool.length >= maxPool) break;
    if (artists.filter((a) => sameArtist(a, c.canon.artist)).length >= perArtist) continue;
    artists.push(c.canon.artist); pool.push(c);
  }
  return [...backed, ...pool];
}

// Artists worth a second-hop radio: best-measuring candidates whose artist is outside the already-covered set.
function expansionArtists(all, coveredArtistIds, { max = 3, min = AUDIO.expandMin } = {}) {
  const out = [], seen = new Set(coveredArtistIds);
  for (const c of all.filter((x) => hasAudio(x) && x.audio >= min && x.canon.artistId).sort((a, b) => b.audio - a.audio)) {
    if (seen.has(c.canon.artistId)) continue;
    seen.add(c.canon.artistId); out.push(c.canon.artistId);
    if (out.length >= max) break;
  }
  return out;
}

// Used only when the ranking call fails: measured audio similarity first (when there is one), then source agreement.
function fallbackRank(candidates) {
  const weight = (c) => (hasAudio(c) ? c.audio * 100 : 55) + typeCount(c) * 4 + (c.sources.some((s) => s.type === 'character') ? 2 : 0) + (c.sources.some((s) => s.type === 'community') ? 1 : 0) - (c.sameTitle ? 40 : 0);
  return candidates.map((c, ref) => ({ ref, w: weight(c) })).sort((a, b) => b.w - a.w || a.ref - b.ref).map(({ ref }) => {
    const c = candidates[ref];
    const s = c.sources.find((x) => x.type === 'character' && x.why) || c.sources.find((x) => x.why);
    const tags = (c.sources.find((x) => x.traits && x.traits.length) || { traits: [] }).traits.slice(0, 4);
    return { ref, why: s ? s.why : isPoolOnly(c) ? 'Ses analizi: 30 saniyelik kesitlerin tınısı, enerjisi ve temposu bu şarkıya çok yakın ölçüldü.' : 'Dinleyici verilerinde bu şarkıyla birlikte dinleniyor.', tags };
  });
}

// Compact, bounded view of the candidates for the ranking prompt.
function rankInput(candidates) {
  const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
  return candidates.map((c, ref) => {
    const o = { ref, artist: c.canon.artist, title: c.canon.title, audio: hasAudio(c) ? Math.round(c.audio * 100) / 100 : null, independent_sources: typeCount(c) };
    if (c.sameTitle) o.sameTitle = true;
    if (isPoolOnly(c)) { o.sources = [{ type: 'audio_pool' }]; return o; }
    o.sources = c.sources.slice(0, 5).map((s) => {
      const x = { type: s.type };
      if (s.type === 'community' && s.name) x.where = cut(s.name, 60);
      if (s.evidence === 'snippet') x.weak_evidence = true;   // seen only in a search summary
      if (s.why) x.note = cut(s.why, 220);
      if (s.traits && s.traits.length) x.traits = s.traits.slice(0, 4);
      return x;
    });
    return o;
  });
}

module.exports = {
  dropReason, mergeRaw, selectForVerify, mergeVerified, enforceRank, fallbackRank, rankInput, typeCount, SOURCE_TYPES, normArtist,
  addPool, selectForRank, expansionArtists, isPoolOnly, AUDIO, audioScale,
};
