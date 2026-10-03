'use strict';
// Step 1: turn a validated input reference into a canonical seed song.
const cat = require('./catalog');
const { cleanYouTubeTitle, splitFreeText, squash } = require('./text');

const HINT = ' Lütfen "Sanatçı - Şarkı" biçiminde yazın.';
function userError(msg, status = 422) { const e = new Error(msg); e.user = true; e.status = status; return e; }
const soft = (p) => p.catch(() => null);

function seedFrom(canon, extra = {}) {
  const years = [canon.year, extra.year].filter((y) => Number.isInteger(y) && y > 1800);
  return {
    title: canon.title, artist: canon.artist, artists: canon.artists && canon.artists.length ? canon.artists : [canon.artist],
    album: canon.album || '', year: years.length ? Math.min(...years) : null, duration: canon.duration || extra.duration || null,
    cover: canon.coverBig || canon.cover || extra.cover || null, isrc: canon.isrc || null, bpm: canon.bpm || null,
    deezerId: canon.deezerId || null, artistId: canon.artistId || null, appleId: canon.appleId || null, appleUrl: canon.appleUrl || null, previewUrl: canon.previewUrl || null,
    genre: canon.genre || '', spotifyId: extra.spotifyId || null, youtubeId: extra.youtubeId || null,
    verified: canon.via === 'deezer' || canon.via === 'itunes', via: canon.via,
  };
}

// Search results lack bpm / release date / contributors: fetch the full track once.
// Deezer's release date is often a reissue date; iTunes usually knows the original year and a genre label.
async function enrich(canon, haveFull = false) {
  if (!canon || canon.via !== 'deezer') return canon;
  const [full, it] = await Promise.all([
    haveFull ? null : soft(cat.deezerTrack(canon.deezerId)),
    soft(cat.itunesSearch(canon.artist + ' ' + canon.title, 5)),
  ]);
  const out = full ? { ...full, title: canon.title } : { ...canon };
  const alt = it ? cat.pickBest(it, canon.artist, canon.title) : null;
  if (alt) {
    if (alt.year && (!out.year || alt.year < out.year)) out.year = alt.year;
    if (alt.genre) out.genre = alt.genre;
  }
  return out;
}

async function resolveSeed(ref) {
  if (ref.kind === 'deezer') {
    const t = await cat.deezerTrack(ref.id).catch(() => null);
    if (!t) throw userError('Deezer linkindeki şarkı bulunamadı.' + HINT);
    return seedFrom(await enrich(t, true));
  }
  if (ref.kind === 'spotify') {
    const meta = await cat.spotifyTrack(ref.id).catch(() => null);
    if (!meta) throw userError('Spotify linkinden şarkı bilgisi alınamadı.' + HINT);
    const extra = { spotifyId: ref.id, year: meta.year, duration: meta.duration, cover: meta.cover };
    const canon = await enrich(await soft(cat.findTrack(meta.artists.join(' & '), meta.title)) || await soft(cat.findTrack(meta.artist, meta.title)));
    if (canon) return seedFrom(canon, extra);
    // Not in Deezer/iTunes: continue with Spotify's own metadata.
    return seedFrom({ title: meta.title, artist: meta.artist, artists: meta.artists, cover: meta.cover, duration: meta.duration, year: meta.year, via: 'spotify' }, extra);
  }
  if (ref.kind === 'apple') {
    const meta = await cat.itunesLookup(ref.id).catch(() => null);
    if (!meta) throw userError('Apple Music linkindeki şarkı bulunamadı.' + HINT);
    const canon = await enrich(await soft(cat.findTrack(meta.artist, meta.fullTitle)));
    if (canon) return { ...seedFrom(canon, { year: meta.year }), appleId: meta.appleId, appleUrl: meta.appleUrl, genre: meta.genre };
    return seedFrom(meta);
  }
  if (ref.kind === 'youtube') {
    const o = await cat.youtubeOembed(ref.id).catch(() => null);
    if (!o) throw userError('YouTube videosunun bilgisi alınamadı (gizli ya da kaldırılmış olabilir).' + HINT);
    const g = cleanYouTubeTitle(o.title, o.author);
    const extra = { youtubeId: ref.id };
    let canon = g.artist && g.title ? await soft(cat.findTrack(g.artist, g.title)) : null;
    if (!canon && g.split) canon = await soft(cat.findTrack(g.title, g.artist));              // "Title - Artist" uploads
    if (!canon && g.split && g.author) canon = await soft(cat.findTrack(g.author, g.title));  // channel name as artist
    if (!canon) canon = await soft(cat.findByQuery(squash(g.artist + ' ' + g.title)));
    if (!canon) throw userError('YouTube videosundaki şarkı tanınamadı ("' + squash(o.title).slice(0, 80) + '").' + HINT);
    return seedFrom(await enrich(canon), extra);
  }
  if (ref.kind === 'text') {
    const p = splitFreeText(ref.text);
    let canon = null;
    if (p.artist) canon = await soft(cat.findTrack(p.artist, p.title)) || await soft(cat.findTrack(p.title, p.artist));
    if (!canon) canon = await soft(cat.findByQuery(p.query));
    if (!canon) throw userError('Şarkı bulunamadı.' + HINT);
    return seedFrom(await enrich(canon));
  }
  throw userError('Desteklenmeyen girdi.' + HINT, 400);
}

module.exports = { resolveSeed, userError, seedFrom };
