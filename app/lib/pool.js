'use strict';
// Raw candidate pool: cheap catalogue neighbours (the seed artist's Deezer radio) gathered without any LLM.
// A pool track carries NO claim of similarity. It only matters later if its measured audio similarity is high.
const cat = require('./catalog');
const { dropReason } = require('./candidates');
const { songKey, sameArtist, stripVersion } = require('./text');

// Live cuts, remixes, karaoke and the like are poor stand-ins for "the song" in a 30 s excerpt.
const NOISE = /live|canl[ıi]|konser|remix|karaoke|cover|instrumental|enstr[uü]mantal|demo|acoustic|akustik|mix\b|version|versiyon|session|unplugged/i;

function usable(seed, c) {
  if (!c || !c.deezerId || !c.hasPreview) return false;
  if (seed.deezerId && c.deezerId === seed.deezerId) return false;
  if (dropReason(seed, c.artist, c.title)) return false;
  const base = stripVersion(c.fullTitle);   // "Song (Live at X)" -> "Song"
  if (base !== c.fullTitle && NOISE.test(c.fullTitle.slice(base.length))) return false;
  return true;
}

// Round-robin over the lists (so a cap keeps a bit of every origin), deduped, at most `perArtist` tracks per artist.
function mergePool(lists, seed, { max = 100, perArtist = 3, exclude = new Set() } = {}) {
  const out = [], keys = new Set(exclude), artists = [];
  const longest = Math.max(0, ...lists.map((l) => l.tracks.length));
  for (let i = 0; i < longest && out.length < max; i++) {
    for (const { via, tracks } of lists) {
      const c = tracks[i];
      if (out.length >= max || !usable(seed, c)) continue;
      const key = songKey(c.artist, c.title);
      if (keys.has(key)) continue;
      if (artists.filter((a) => sameArtist(a, c.artist)).length >= perArtist) continue;
      keys.add(key); artists.push(c.artist);
      out.push({ key, canon: c, sources: [], via });
    }
  }
  return out;
}

// Pool around the seed: the seed artist's radio (one request, ~80 tracks, mostly lesser-known). The radios of related
// artists were dropped: their lesser-known tracks measured far from the seed (median 0.59 against 0.71 for this radio).
async function seedPool(seed, { max = 80 } = {}) {
  if (!seed.artistId) return { tracks: [], note: 'Deezer sanatçı kimliği yok' };
  const radio = await cat.deezerArtistRadio(seed.artistId, 80).catch(() => []);
  const tracks = mergePool([{ via: 'radio', tracks: radio }], seed, { max, perArtist: 2 });
  return { tracks, note: tracks.length ? '' : 'Deezer radyo listesi boş' };
}

module.exports = { seedPool, mergePool, usable };
