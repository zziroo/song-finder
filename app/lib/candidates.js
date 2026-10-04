'use strict';
// Pure candidate bookkeeping: merge sources, drop the seed / its versions / its artist, dedupe, final rules.
const { songKey, normTitle, normArtist, involvesArtist, sameArtist } = require('./text');

const { tierLevel, isLesser } = require('./popularity');

const SOURCE_TYPES = ['lastfm', 'listenbrainz', 'character'];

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
const AUDIO = { poolMin: 0.75, low: 0.62 };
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
    map.set(key, {
      key, canon: p.canon, sources: [], sameTitle: sameTitleFlag(seed, p.canon.title), pool: p.via || 'pool', audio: typeof p.audio === 'number' ? p.audio : null,
      ...(p.tier ? { tier: p.tier, popularity: p.popularity } : {}),
    });
  }
  return [...map.values()];
}

// ---------- popularity pre-filter (before any embedding is computed) ----------
// Which candidates of one batch get measured. `budget` = embeddings this batch may COMPUTE; candidates whose embedding is
// already there (c.cached) are free and always measured. Well-known songs cannot enter the main list, so they get only
// the few slots the "known" section can use: `knownMax` known-tier songs and `megaMax` mega-hits (those only when two
// independent sources named them). The rest of the budget goes to lesser-known candidates: named by several sources
// first, then the character worker's, then source order. At most `perArtist` computed tracks per artist, counted across
// batches through the shared `artists` list.
function selectForMeasure(cands, { budget = 0, knownMax = 0, megaMax = 0, perArtist = 2, artists = [] } = {}) {
  const pref = (c) => (typeCount(c) > 1 ? 2 : 0) + (c.sources.some((s) => s.type === 'character') ? 1 : 0);
  const order = cands.map((c, i) => ({ c, i })).sort((a, b) => pref(b.c) - pref(a.c) || a.i - b.i).map((x) => x.c);
  const out = order.filter((c) => c.cached);
  let left = Math.max(0, budget);
  const take = (c) => {
    if (left <= 0 || artists.filter((a) => sameArtist(a, c.canon.artist)).length >= perArtist) return false;
    artists.push(c.canon.artist); out.push(c); left--;
    return true;
  };
  let known = knownMax, mega = megaMax;
  for (const c of order) {
    if (c.cached) continue;
    const level = tierLevel(c.tier);
    if (level === 3 && mega > 0 && typeCount(c) > 1 && take(c)) mega--;
    else if (level === 2 && known > 0 && take(c)) known--;
  }
  // Within the same preference the least known come first ("discovery" before "lesser").
  const lesser = order.filter((c) => !c.cached && isLesser(c));
  for (const c of lesser.slice().sort((a, b) => pref(b) - pref(a) || tierLevel(a.tier) - tierLevel(b.tier))) take(c);
  return out;
}

// What the ranker gets to see: the lesser-known source-backed candidates (the weakest by audio are cut when there are too
// many) plus the pool-only tracks whose measured similarity is high. Without a measurement a pool track is never shown.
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

// Only the two lower tiers reach the ranker (the main list is for lesser-known songs). Backed candidates that measured
// clearly below the run's floor are left out: the ranker would drop them anyway and they only cost input tokens.
function selectForRank(all, { maxBacked = 50, maxPool = 20, poolMin = AUDIO.poolMin, floor = AUDIO.low, perArtist = 2 } = {}) {
  all = all.filter(isLesser);
  let backed = all.filter((c) => !isPoolOnly(c) && !(hasAudio(c) && c.audio < floor - 0.05));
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

// Text for a song the ranker did not write about (the "known" section, the reserves, and the fallback ranking):
// the character worker's own note when there is one, otherwise a plain statement of where the song came from.
function fallbackText(c) {
  const s = c.sources.find((x) => x.type === 'character' && x.why) || c.sources.find((x) => x.why);
  const tags = (c.sources.find((x) => x.traits && x.traits.length) || { traits: [] }).traits.slice(0, 4);
  return { why: s ? s.why : isPoolOnly(c) ? 'Ses analizi: 30 saniyelik kesitlerin tınısı, enerjisi ve temposu bu şarkıya çok yakın ölçüldü.' : 'Dinleyici verilerinde bu şarkıyla birlikte dinleniyor.', tags };
}

// Used only when the ranking call fails: measured audio similarity first (when there is one), then source agreement.
function fallbackRank(candidates) {
  const weight = (c) => (hasAudio(c) ? c.audio * 100 : 55) + typeCount(c) * 4 + (c.sources.some((s) => s.type === 'character') ? 2 : 0) - (c.sameTitle ? 40 : 0);
  return candidates.map((c, ref) => ({ ref, w: weight(c) })).sort((a, b) => b.w - a.w || a.ref - b.ref).map(({ ref }) => ({ ref, ...fallbackText(candidates[ref]) }));
}

// ---------- the stored list ----------
// Caps of what one result stores besides the `count` main picks (so the popularity slider has something to reveal).
const SECTIONS = { reserveMax: 8, knownMax: 6, megaMax: 1, knownReserveMax: 6, megaMin: 0.85 };

/**
 * Turns the ranker's picks into the stored, ordered list. Every item gets a section:
 *   'main'     the first `count` lesser-known picks, in the ranker's order ("Keşifler")
 *   'reserve'  further lesser-known picks (at most reserveMax), shown only when the slider asks for them
 *   'known'    well-known songs that measure very close (at most knownMax; known tier >= scale.poolMin, at most megaMax
 *              mega-hits and only at >= megaMin), by measured similarity ("Bilinen benzerler")
 *   'reserve'  also: further well-known songs at or above the run's floor (at most knownReserveMax), slider only
 * At most `perArtist` songs per artist over the whole list. The two orders (ranker's / measured) are merged by the
 * measured value, each keeping its own order, so the array as a whole runs from most to least similar.
 */
function assemble(picks, ranked, all, { count, scale = { floor: AUDIO.low, poolMin: AUDIO.poolMin }, perArtist = 2, limits = SECTIONS } = {}) {
  const artists = [], used = new Set();
  const fits = (c) => !used.has(c) && artists.filter((a) => sameArtist(a, c.canon.artist)).length < perArtist;
  const add = (list, c, text, section) => { used.add(c); artists.push(c.canon.artist); list.push({ candidate: c, why: text.why, tags: text.tags || [], section }); };
  const lesser = [];
  for (const p of picks) {
    const c = ranked[p.ref];
    if (!c || !isLesser(c) || !fits(c)) continue;
    if (lesser.length >= count + limits.reserveMax) break;
    add(lesser, c, p, lesser.length < count ? 'main' : 'reserve');
  }
  const famous = [], measuredAny = all.some(hasAudio);
  let shown = 0, megas = 0, spare = 0;
  const pool = all.filter((c) => tierLevel(c.tier) >= 2 && !c.sameTitle && (measuredAny ? hasAudio(c) : typeCount(c) > 1))
    .sort((a, b) => (b.audio || 0) - (a.audio || 0) || typeCount(b) - typeCount(a));
  for (const c of pool) {
    if (!fits(c)) continue;
    const mega = tierLevel(c.tier) === 3;
    const close = !measuredAny ? !mega : mega ? c.audio >= limits.megaMin && megas < limits.megaMax : c.audio >= scale.poolMin;
    if (close && shown < limits.knownMax) { add(famous, c, fallbackText(c), 'known'); shown++; if (mega) megas++; }
    else if (measuredAny && c.audio >= scale.floor && spare < limits.knownReserveMax) { add(famous, c, fallbackText(c), 'reserve'); spare++; }
  }
  const out = [];
  let i = 0, j = 0;
  const val = (x) => (hasAudio(x.candidate) ? x.candidate.audio : Infinity);   // an unmeasured ranker pick keeps its place
  while (i < lesser.length || j < famous.length) {
    if (j >= famous.length || (i < lesser.length && val(lesser[i]) >= (famous[j].candidate.audio || 0))) out.push(lesser[i++]);
    else out.push(famous[j++]);
  }
  return out;
}

// Compact, bounded view of the candidates for the ranking prompt.
function rankInput(candidates) {
  const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
  return candidates.map((c, ref) => {
    const o = { ref, artist: c.canon.artist, title: c.canon.title, audio: hasAudio(c) ? Math.round(c.audio * 100) / 100 : null, independent_sources: typeCount(c) };
    if (c.tier) o.fame = c.tier === 'discovery' ? 'obscure' : 'lesser-known';
    if (c.sameTitle) o.sameTitle = true;
    if (isPoolOnly(c)) { o.sources = [{ type: 'audio_pool' }]; return o; }
    o.sources = c.sources.slice(0, 4).map((s) => {
      const x = { type: s.type };
      // Listener-data notes are one fixed sentence per source type: the type says it all.
      if (s.why && s.type === 'character') x.note = cut(s.why, 160);
      if (s.traits && s.traits.length) x.traits = s.traits.slice(0, 4);
      return x;
    });
    return o;
  });
}

module.exports = {
  dropReason, mergeRaw, selectForVerify, mergeVerified, enforceRank, fallbackRank, rankInput, typeCount, SOURCE_TYPES, normArtist,
  addPool, selectForRank, selectForMeasure, assemble, fallbackText, isPoolOnly, AUDIO, audioScale, SECTIONS,
};
