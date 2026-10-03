'use strict';
// Catalogue lookups against FIXED hosts only (Deezer, iTunes, Spotify embed, YouTube oEmbed).
// Callers pass validated ids or search text; no user-supplied URL is ever fetched.
const { squash, stripVersion, matchScore, queryCoverage, isVersionText } = require('./text');

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getText(url, { headers = {}, timeoutMs = 12000, maxBytes = 2 * 1024 * 1024 } = {}) {
  const res = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) { const e = new Error('HTTP ' + res.status); e.status = res.status; throw e; }
  const reader = res.body.getReader();
  const chunks = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) { reader.cancel().catch(() => {}); throw new Error('yanıt çok büyük'); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
async function getJson(url, opts) { return JSON.parse(await getText(url, opts)); }

// ---------- URL allowlists for media that ends up in the browser ----------
function httpsHost(url, test) {
  if (typeof url !== 'string' || url.length > 600) return null;
  try { const u = new URL(url); return u.protocol === 'https:' && !u.username && test(u.hostname.toLowerCase()) ? u.href : null; } catch { return null; }
}
const dzUrl = (u) => httpsHost(u, (h) => h.endsWith('.dzcdn.net'));
const appleImg = (u) => httpsHost(u, (h) => h.endsWith('.mzstatic.com'));
const appleAudio = (u) => httpsHost(u, (h) => h === 'audio-ssl.itunes.apple.com');
const appleLink = (u) => httpsHost(u, (h) => h === 'music.apple.com');
const spotifyImg = (u) => httpsHost(u, (h) => h === 'i.scdn.co' || h.endsWith('.spotifycdn.com'));
// 30 s preview audio that the SERVER downloads for audio analysis: exact hosts the Deezer / iTunes APIs hand out
// (cdnt-preview.dzcdn.net today, cdns-preview-<x>.dzcdn.net historically), default port only.
const PREVIEW_HOST = /^(?:cdn[a-z]?-preview(?:-[0-9a-z])?\.dzcdn\.net|audio-ssl\.itunes\.apple\.com)$/;
function previewAudioUrl(url) {
  if (typeof url !== 'string' || url.length > 600) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.username && !u.password && !u.port && PREVIEW_HOST.test(u.hostname.toLowerCase()) ? u.href : null;
  } catch { return null; }
}

// ---------- Deezer ----------
// Deezer allows 50 requests / 5 s per IP: requests are spaced, quota errors are retried.
let dzNext = 0;
async function deezer(pathAndQuery) {
  for (let attempt = 0; ; attempt++) {
    const now = Date.now(), wait = Math.max(0, dzNext - now);
    dzNext = Math.max(now, dzNext) + 120;
    if (wait) await sleep(wait);
    const d = await getJson('https://api.deezer.com' + pathAndQuery);
    if (d && d.error) {
      if (d.error.code === 4 && attempt < 3) { await sleep(1500 * (attempt + 1)); continue; }
      const e = new Error('Deezer: ' + String(d.error.message || d.error.type || 'hata').slice(0, 100)); e.code = d.error.code; throw e;
    }
    return d;
  }
}
const yearOf = (s) => { const m = /^(\d{4})/.exec(String(s || '')); return m ? Number(m[1]) : null; };
function fromDeezer(t) {
  if (!t || typeof t !== 'object' || !Number.isSafeInteger(t.id) || t.id <= 0) return null;
  const artist = t.artist && typeof t.artist.name === 'string' ? squash(t.artist.name) : '';
  const fullTitle = typeof t.title === 'string' ? squash(t.title) : '';
  if (!artist || !fullTitle) return null;
  const contributors = Array.isArray(t.contributors) ? t.contributors.map((c) => (c && typeof c.name === 'string' ? squash(c.name) : '')).filter(Boolean).slice(0, 8) : [];
  const album = t.album && typeof t.album === 'object' ? t.album : {};
  return {
    title: (typeof t.title_short === 'string' && squash(t.title_short)) || fullTitle, fullTitle,
    artist, artists: contributors.length ? contributors : [artist],
    album: typeof album.title === 'string' ? squash(album.title).slice(0, 200) : '',
    cover: dzUrl(album.cover_medium) || null, coverBig: dzUrl(album.cover_big) || null,
    duration: Number.isFinite(t.duration) && t.duration > 0 ? Math.round(t.duration) : null,
    isrc: /^[A-Z0-9]{12}$/i.test(t.isrc || '') ? String(t.isrc).toUpperCase() : null,
    year: yearOf(t.release_date || album.release_date),
    bpm: Number.isFinite(t.bpm) && t.bpm > 30 ? Math.round(t.bpm) : null,
    deezerId: t.id, hasPreview: typeof t.preview === 'string' && !!dzUrl(t.preview),
    // Used only server-side (audio analysis); signed and short-lived, never stored in results.
    preview: previewAudioUrl(t.preview), artistId: t.artist && Number.isSafeInteger(t.artist.id) && t.artist.id > 0 ? t.artist.id : null,
    rank: Number.isFinite(t.rank) ? t.rank : 0, via: 'deezer',
  };
}
async function deezerSearch(q, limit = 8) {
  const d = await deezer('/search?q=' + encodeURIComponent(q) + '&limit=' + limit);
  return (Array.isArray(d.data) ? d.data : []).map(fromDeezer).filter(Boolean);
}
async function deezerTrack(id) {
  if (!/^\d{1,20}$/.test(String(id))) throw new Error('geçersiz Deezer id');
  return fromDeezer(await deezer('/track/' + id));
}
// Fresh (signed, expiring) preview URL for a track id.
async function deezerPreview(id) {
  if (!/^\d{1,20}$/.test(String(id))) throw new Error('geçersiz Deezer id');
  const d = await deezer('/track/' + id);
  return dzUrl(d && d.preview) || null;
}
// Browser-facing previews share the Deezer gate with searches, so they get their own protection: a short TTL cache,
// coalescing of identical in-flight lookups, and a backlog cap (when the gate is already queued up, refuse instead of queueing).
const deezerBacklogMs = () => Math.max(0, dzNext - Date.now());
function createPreviewCache({ fetchPreview, backlogMs, maxBacklogMs = 1500, ttlMs = 60 * 1000, maxEntries = 500, now = Date.now }) {
  const done = new Map();       // id -> {url, exp}   (url may be null = "no preview")
  const inflight = new Map();   // id -> Promise<url|null>
  return async function get(id) {
    const key = String(id), t = now();
    const hit = done.get(key);
    if (hit && hit.exp > t) return hit.url;
    if (hit) done.delete(key);
    if (inflight.has(key)) return inflight.get(key);
    if (backlogMs() > maxBacklogMs) { const e = new Error('Deezer sırası dolu'); e.busy = true; throw e; }
    const p = (async () => {
      try {
        const url = await fetchPreview(key);
        done.set(key, { url, exp: now() + ttlMs });
        while (done.size > maxEntries) done.delete(done.keys().next().value);
        return url;
      } finally { inflight.delete(key); }
    })();
    inflight.set(key, p);
    return p;
  };
}
const deezerPreviewShared = createPreviewCache({ fetchPreview: deezerPreview, backlogMs: deezerBacklogMs });

// Raw candidate pool (no API key): an artist's "radio" (a mix of that artist and neighbouring artists) and related artists.
async function deezerArtistRadio(artistId, limit = 60) {
  if (!/^\d{1,20}$/.test(String(artistId))) throw new Error('geçersiz Deezer sanatçı id');
  const d = await deezer('/artist/' + artistId + '/radio?limit=' + Math.min(100, Math.max(1, limit | 0)));
  return (Array.isArray(d.data) ? d.data : []).map(fromDeezer).filter(Boolean);
}
async function deezerRelatedArtists(artistId, limit = 20) {
  if (!/^\d{1,20}$/.test(String(artistId))) throw new Error('geçersiz Deezer sanatçı id');
  const d = await deezer('/artist/' + artistId + '/related?limit=' + Math.min(50, Math.max(1, limit | 0)));
  return (Array.isArray(d.data) ? d.data : [])
    .filter((a) => a && Number.isSafeInteger(a.id) && a.id > 0 && typeof a.name === 'string' && squash(a.name))
    .map((a) => ({ id: a.id, name: squash(a.name).slice(0, 150) }));
}

// ---------- iTunes ----------
function fromItunes(r) {
  if (!r || typeof r !== 'object' || r.wrapperType !== 'track' || r.kind !== 'song') return null;
  const artist = typeof r.artistName === 'string' ? squash(r.artistName) : '';
  const fullTitle = typeof r.trackName === 'string' ? squash(r.trackName) : '';
  if (!artist || !fullTitle) return null;
  const art = appleImg(r.artworkUrl100);
  return {
    title: stripVersion(fullTitle), fullTitle, artist, artists: [artist],
    album: typeof r.collectionName === 'string' ? squash(r.collectionName).slice(0, 200) : '',
    cover: art ? art.replace(/\/100x100bb\./, '/300x300bb.') : null, coverBig: art ? art.replace(/\/100x100bb\./, '/600x600bb.') : null,
    duration: Number.isFinite(r.trackTimeMillis) ? Math.round(r.trackTimeMillis / 1000) : null,
    isrc: null, year: yearOf(r.releaseDate), bpm: null,
    appleId: Number.isSafeInteger(r.trackId) ? r.trackId : null, appleUrl: appleLink(r.trackViewUrl), previewUrl: appleAudio(r.previewUrl),
    genre: typeof r.primaryGenreName === 'string' ? squash(r.primaryGenreName).slice(0, 60) : '',
    rank: 0, via: 'itunes',
  };
}
async function itunesSearch(q, limit = 6) {
  const d = await getJson('https://itunes.apple.com/search?entity=song&limit=' + limit + '&term=' + encodeURIComponent(q));
  return (Array.isArray(d.results) ? d.results : []).map(fromItunes).filter(Boolean);
}
async function itunesLookup(id) {
  if (!/^\d{1,20}$/.test(String(id))) throw new Error('geçersiz Apple id');
  const d = await getJson('https://itunes.apple.com/lookup?entity=song&id=' + id);
  return (Array.isArray(d.results) ? d.results : []).map(fromItunes).filter(Boolean)[0] || null;
}

// ---------- Spotify embed page ----------
function parseSpotifyEmbed(html) {
  const m = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(String(html || ''));
  if (!m) return null;
  let e;
  try { e = JSON.parse(m[1]).props.pageProps.state.data.entity; } catch { return null; }
  if (!e || e.type !== 'track' || typeof e.name !== 'string') return null;
  const artists = (Array.isArray(e.artists) ? e.artists : []).map((a) => (a && typeof a.name === 'string' ? squash(a.name) : '')).filter(Boolean).slice(0, 8);
  if (!artists.length) return null;
  const imgs = e.visualIdentity && Array.isArray(e.visualIdentity.image) ? e.visualIdentity.image : [];
  const img = imgs.find((i) => i && i.maxWidth === 300) || imgs[0];
  return {
    title: squash(e.name).slice(0, 200), artists, artist: artists[0],
    duration: Number.isFinite(e.duration) ? Math.round(e.duration / 1000) : null,
    year: yearOf(e.releaseDate && e.releaseDate.isoString),
    cover: img ? spotifyImg(img.url) : null,
  };
}
async function spotifyTrack(id) {
  if (!/^[A-Za-z0-9]{22}$/.test(id)) throw new Error('geçersiz Spotify id');
  const html = await getText('https://open.spotify.com/embed/track/' + id, { headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'en' } });
  return parseSpotifyEmbed(html);
}

// ---------- YouTube oEmbed ----------
async function youtubeOembed(id) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) throw new Error('geçersiz YouTube id');
  const d = await getJson('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + id));
  if (!d || typeof d.title !== 'string') return null;
  return { title: squash(d.title).slice(0, 300), author: typeof d.author_name === 'string' ? squash(d.author_name).slice(0, 200) : '' };
}

// ---------- matching ----------
// Best catalogue hit for a wanted (artist, title); null when nothing is the same recording.
function pickBest(hits, artist, title) {
  let best = null, bestScore = 0;
  const wantsVersion = title !== stripVersion(title);
  for (const h of hits) {
    let s = Math.max(matchScore(artist, title, h.artist, h.fullTitle), ...h.artists.map((a) => matchScore(artist, title, a, h.fullTitle)));
    if (s <= 0) continue;
    // Prefer the plain studio recording over live/remix/karaoke entries of the same title.
    if (!wantsVersion && h.fullTitle !== stripVersion(h.fullTitle) && /live|canl|remix|karaoke|cover|instrumental|demo|acoustic|akustik/i.test(h.fullTitle)) s -= 0.15;
    if (h.via === 'deezer' && !h.hasPreview) s -= 0.03;
    if (s > bestScore) { best = h; bestScore = s; }
  }
  return best;
}
const firstArtist = (artist) => squash(String(artist).split(/\s*(?:,|;|&|\bfeat\.?|\bft\.?|\bfeaturing\b|\bvs\.?|\bx\b)\s*/i)[0] || artist);

// Verifies that a song exists: Deezer first, iTunes as fallback. Returns canonical data or null.
async function findTrack(artist, title) {
  const base = stripVersion(title);
  const queries = [squash(artist + ' ' + base)];
  const fa = firstArtist(artist);
  if (fa && fa !== squash(artist)) queries.push(squash(fa + ' ' + base));
  let deezerFailed = false;
  for (const q of queries) {
    try {
      const hit = pickBest(await deezerSearch(q.slice(0, 200), 8), artist, title);
      if (hit) return hit;
    } catch { deezerFailed = true; break; }
  }
  try {
    const hit = pickBest(await itunesSearch(queries[0].slice(0, 200), 6), artist, title);
    if (hit) return hit;
  } catch (e) { if (deezerFailed) throw new Error('katalog servislerine ulaşılamadı'); }
  return null;
}

// Free text without a clear "Artist - Title" split: trust the top hit only if it covers the query words.
async function findByQuery(query) {
  const q = squash(query).slice(0, 200);
  const ok = (h) => queryCoverage(q, h.artists.join(' ') + ' ' + h.artist, h.fullTitle) >= 0.75;
  let hits = [];
  try { hits = await deezerSearch(q, 8); } catch { /* fall through to iTunes */ }
  const plain = (h) => !(h.fullTitle !== stripVersion(h.fullTitle) && isVersionText(h.fullTitle.replace(h.title, '')));
  let hit = hits.filter(ok).sort((a, b) => Number(plain(b)) - Number(plain(a)))[0];
  if (hit) return hit;
  try { hits = await itunesSearch(q, 6); } catch { hits = []; }
  return hits.find(ok) || null;
}

module.exports = {
  deezerSearch, deezerTrack, deezerPreview, deezerPreviewShared, createPreviewCache, deezerBacklogMs, deezerArtistRadio, deezerRelatedArtists, previewAudioUrl, itunesSearch, itunesLookup, spotifyTrack, youtubeOembed,
  findTrack, findByQuery, pickBest, parseSpotifyEmbed, fromDeezer, fromItunes, getJson, dzUrl, firstArtist,
};
