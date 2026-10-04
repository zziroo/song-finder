'use strict';
// Listener-behaviour sources: Last.fm (needs LASTFM_API_KEY) and ListenBrainz (via MusicBrainz ids).
// Fixed hosts only. Every function returns candidates [{artist, title, score, url?}] or throws.
const { getJson } = require('./catalog');
const { squash, matchScore } = require('./text');
const { safeUrl } = require('./extract');

const UA = 'ziroo-song-finder/1.0 (+https://tools.ziroo.net/song-finder)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const name = (v) => (typeof v === 'string' && squash(v) && squash(v).length <= 150 ? squash(v) : null);

// ---------- Last.fm ----------
const lastfmUrl = (key, params) => 'https://ws.audioscrobbler.com/2.0/?' + new URLSearchParams({ ...params, api_key: key, format: 'json', autocorrect: '1' });
// limit: the list is ordered by match. Positions ~40-100 are where the lesser-known neighbours are and they still measure
// close to the seed; beyond ~100 the match score drops to ~0.01 and the tracks no longer sound alike (measured).
async function lastfmSimilar(key, seed, limit = 100) {
  const d = await getJson(lastfmUrl(key, { method: 'track.getsimilar', artist: seed.artist, track: seed.title, limit: String(limit) }));
  if (d && d.error) throw new Error('Last.fm hata ' + Number(d.error));
  const list = d && d.similartracks && Array.isArray(d.similartracks.track) ? d.similartracks.track : [];
  const out = [];
  for (const t of list.slice(0, limit)) {
    const artist = name(t && t.artist && t.artist.name), title = name(t && t.name);
    if (!artist || !title) continue;
    const u = safeUrl(t.url);
    out.push({ artist, title, score: Number(t.match) || 0, url: u && new URL(u).hostname.endsWith('last.fm') ? u : null });
  }
  return out;
}
async function lastfmTags(key, seed) {
  const d = await getJson(lastfmUrl(key, { method: 'track.gettoptags', artist: seed.artist, track: seed.title }));
  const list = d && d.toptags && Array.isArray(d.toptags.tag) ? d.toptags.tag : [];
  return list.map((t) => (t && typeof t.name === 'string' ? squash(t.name).slice(0, 40) : '')).filter(Boolean).slice(0, 10);
}

// ---------- MusicBrainz -> ListenBrainz ----------
// MusicBrainz: descriptive User-Agent, at most 1 request per second.
let mbNext = 0;
// The whole ListenBrainz source (MusicBrainz lookups, retries, the similar-recordings calls) shares one deadline.
const LB_DEADLINE_MS = 20 * 1000;
class Deadline {
  constructor(ms) { this.end = Date.now() + ms; }
  left() { return this.end - Date.now(); }
  check() { if (this.left() <= 0) { const e = new Error('ListenBrainz süre sınırı'); e.deadline = true; throw e; } }
  // Per-request timeout: the usual one, but never past the deadline.
  timeout(ms) { this.check(); return Math.max(500, Math.min(ms, this.left())); }
}
async function musicbrainz(pathAndQuery, dl, get) {
  const now = Date.now(), wait = Math.max(0, mbNext - now);
  if (wait >= dl.left()) { dl.check(); const e = new Error('ListenBrainz süre sınırı'); e.deadline = true; throw e; }
  mbNext = Math.max(now, mbNext) + 1100;
  if (wait) await sleep(wait);
  return get('https://musicbrainz.org/ws/2/' + pathAndQuery, { headers: { 'User-Agent': UA, Accept: 'application/json' }, timeoutMs: dl.timeout(12000) });
}
// Both services answer 503 now and then: one polite retry, then give up (the source is optional).
async function withRetry(fn, dl) {
  try { return await fn(); } catch (e) {
    if (e && e.deadline) throw e;
    if (e && e.status && e.status !== 503 && e.status !== 429 && e.status < 500) throw e;
    if (dl.left() <= 2000) dl.check();
    await sleep(2000);
    dl.check();
    return fn();
  }
}
const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const lucene = (s) => String(s).replace(/(["\\])/g, '\\$1');

async function findMbids(seed, dl = new Deadline(LB_DEADLINE_MS), get = getJson) {
  const found = new Map();   // mbid -> distance from the seed's duration (seconds); plain studio takes first
  const add = (r) => {
    if (!r || r.video || !MBID.test(r.id || '') || found.has(r.id)) return;
    const len = Number.isFinite(r.length) ? r.length / 1000 : null;
    let dist = len && seed.duration ? Math.abs(len - seed.duration) : 30;
    if (r.disambiguation) dist += 60;   // "live", "DJ-mix", "re-recording" ...
    found.set(r.id, dist);
  };
  if (seed.isrc) {
    try {
      const d = await withRetry(() => musicbrainz('isrc/' + encodeURIComponent(seed.isrc) + '?fmt=json', dl, get), dl);
      for (const r of Array.isArray(d.recordings) ? d.recordings : []) add(r);
    } catch (e) { if (e && e.deadline) throw e; /* unknown ISRC is a 404 */ }
  }
  if (found.size < 3) {
    const q = 'recording:"' + lucene(seed.title) + '" AND artist:"' + lucene(seed.artist) + '"';
    const d = await withRetry(() => musicbrainz('recording?fmt=json&limit=10&query=' + encodeURIComponent(q), dl, get), dl);
    for (const r of Array.isArray(d.recordings) ? d.recordings : []) {
      if (!r || !(r.score >= 90)) continue;
      const credit = Array.isArray(r['artist-credit']) ? r['artist-credit'].map((a) => (a && a.name) || '').join(' & ') : '';
      if (matchScore(seed.artist, seed.title, credit, String(r.title || '')) > 0) add(r);
    }
  }
  return [...found].sort((a, b) => a[1] - b[1]).slice(0, 3).map(([id]) => id);
}

const LB_ALGO = 'session_based_days_9000_session_300_contribution_5_threshold_15_limit_50_skip_30';
async function listenbrainzRun(seed, limit, dl, get) {
  const mbids = await findMbids(seed, dl, get);
  if (!mbids.length) return { candidates: [], note: 'MusicBrainz kaydı bulunamadı' };
  const best = new Map();
  let okCalls = 0;
  for (const mbid of mbids) {
    dl.check();
    let rows;
    try {
      rows = await withRetry(() => get('https://labs.api.listenbrainz.org/similar-recordings/json?recording_mbids=' + mbid + '&algorithm=' + LB_ALGO,
        { headers: { 'User-Agent': UA, Accept: 'application/json' }, timeoutMs: dl.timeout(20000) }), dl);
      okCalls++;
    } catch (e) { if (e && e.deadline) throw e; continue; }
    for (const r of Array.isArray(rows) ? rows : []) {
      const artist = name(r && r.artist_credit_name), title = name(r && r.recording_name);
      if (!artist || !title || !MBID.test(r.recording_mbid || '')) continue;
      const score = Number(r.score) || 0, prev = best.get(r.recording_mbid);
      if (!prev || prev.score < score) best.set(r.recording_mbid, { artist, title, score, url: 'https://musicbrainz.org/recording/' + r.recording_mbid });
    }
  }
  if (!okCalls) throw new Error('ListenBrainz yanıt vermedi');
  return { candidates: [...best.values()].sort((a, b) => b.score - a.score).slice(0, limit), note: '' };
}
// Optional source: it must never hold a search up. After `deadlineMs` (retries included) it is skipped with a note.
async function listenbrainzSimilar(seed, limit = 60, { deadlineMs = LB_DEADLINE_MS, getJson: get = getJson } = {}) {
  const dl = new Deadline(deadlineMs);
  const skipped = { candidates: [], skipped: true, note: 'ListenBrainz ' + Math.round(deadlineMs / 1000) + ' sn içinde yanıt vermedi, atlandı' };
  let timer;
  const cut = new Promise((resolve) => { timer = setTimeout(() => resolve(skipped), deadlineMs); });
  const run = listenbrainzRun(seed, limit, dl, get).catch((e) => { if (e && e.deadline) return skipped; throw e; });
  try { return await Promise.race([run, cut]); } finally { clearTimeout(timer); }
}

module.exports = { lastfmSimilar, lastfmTags, listenbrainzSimilar, findMbids };
