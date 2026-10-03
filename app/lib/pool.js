'use strict';
// Raw candidate pool: cheap catalogue neighbours (Deezer artist radios) gathered without any LLM.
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
      out.push({ key, canon: c, via });
    }
  }
  return out;
}

// Pool around the seed: the seed artist's radio plus the radios of its closest related artists.
async function seedPool(seed, { max = 90 } = {}) {
  if (!seed.artistId) return { tracks: [], related: [], note: 'Deezer sanatçı kimliği yok' };
  const soft = (p) => p.catch(() => []);
  const [radio, related] = await Promise.all([soft(cat.deezerArtistRadio(seed.artistId, 80)), soft(cat.deezerRelatedArtists(seed.artistId, 20))]);
  const more = await Promise.all(related.slice(0, 3).map((a) => soft(cat.deezerArtistRadio(a.id, 40))));
  const lists = [{ via: 'radio', tracks: radio }, ...more.map((tracks) => ({ via: 'related', tracks }))];
  const tracks = mergePool(lists, seed, { max });
  return { tracks, related, note: tracks.length ? '' : 'Deezer radyo listesi boş' };
}

// Second hop: radios of artists whose candidates measured closest to the seed (how the pool leaves the seed's scene).
async function expandPool(artistIds, seed, { max = 40, exclude } = {}) {
  const lists = await Promise.all(artistIds.map(async (id) => ({ via: 'expand', tracks: await cat.deezerArtistRadio(id, 40).catch(() => []) })));
  return mergePool(lists, seed, { max, exclude });
}

module.exports = { seedPool, expandPool, mergePool, usable };
