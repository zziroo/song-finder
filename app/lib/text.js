'use strict';
// Pure text helpers: normalization, title cleaning, matching, dedupe keys.

// Control, format (zero-width, bidi override, BOM) and line/paragraph separator characters become spaces.
const stripControl = (s) => String(s == null ? '' : s).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');
const squash = (s) => stripControl(s).replace(/\s+/g, ' ').trim();

// Lower-case and strip combining diacritics (U+0300-U+036F only, after decomposition), Turkish dotless i included.
// Other marks are part of the letters in Japanese, Thai, Indic or Arabic text and must survive, or distinct titles collapse.
function fold(s) {
  return String(s == null ? '' : s).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').normalize('NFC')
    .replace(/ı/g, 'i').replace(/ø/g, 'o').replace(/ß/g, 'ss').replace(/æ/g, 'ae').replace(/œ/g, 'oe')
    .replace(/đ/g, 'd').replace(/ł/g, 'l');
}

// Words that mark a bracket/dash suffix as "another version of the same song" or upload noise.
const VERSION_RE = new RegExp('(?<![\\p{L}\\p{N}])(' + [
  're-?master(ed)?', 'live', 'canl[ıi]', 'konser', 'feat\\.?', 'ft\\.?', 'featuring', 'with', 'version', 'versiyon', 'edit',
  'mix', 're-?mix', 'mono', 'stereo', 'deluxe', 'bonus', 'acoustic', 'akustik', 'demo', 'explicit', 'clean', 'instrumental',
  'karaoke', 'official', 'resmi', 'video', 'audio', 'lyrics?', 'visuali[sz]er', 'klip', 'hd', 'hq', '4k', '8k', 'from', 'soundtrack',
  'ost', 'anniversary', 'edition', 'single', 'album', 'original', 're-?recorded', 'session', 'unplugged', 'radio',
  'extended', 'cover', 'mv', 'prod\\.?', 's[öo]zleri', 'taylor[\'’]?s',
].join('|') + ')(?![\\p{L}\\p{N}])', 'iu');
const YEAR_ONLY = /^\s*(19|20)\d{2}\s*$/;
const isVersionText = (s) => VERSION_RE.test(s) || YEAR_ONLY.test(s);

// "Song (Remastered 2011)" / "Song - Live at X" / "Song feat. Y" -> "Song". Keeps meaningful brackets ("(Don't Fear) The Reaper").
function stripVersion(title) {
  let t = squash(title);
  t = t.replace(/\s*[(\[{【]([^)\]}】]*)[)\]}】]/g, (m, inner) => (isVersionText(inner) ? ' ' : m));
  for (let i = 0; i < 3; i++) {
    const m = t.match(/^(.+?)\s+[-–—|]\s+([^-–—|]+)$/);
    if (m && isVersionText(m[2])) t = m[1]; else break;
  }
  t = t.replace(/\s+(feat\.?|ft\.?|featuring)\s+.*$/i, '');
  t = squash(t);
  return t || squash(title);
}

// Symbol-only names ("!!!", "?") normalise to nothing: fall back to the raw lower-cased text so they stay distinguishable.
const alnum = (s) => fold(s).replace(/&/g, ' and ').replace(/['’`´]/g, '').replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim() || squash(s).toLowerCase();
const normTitle = (title) => alnum(stripVersion(title));
const normArtist = (artist) => alnum(squash(artist)).replace(/^the /, '');
const tokens = (norm) => norm.split(' ').filter((t) => t && t !== 'and' && t !== 'the');

function jaccard(a, b) {
  const A = new Set(a), B = new Set(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}
const containsWords = (hay, needle) => (' ' + hay + ' ').includes(' ' + needle + ' ');

// "A feat. B", "A & B", "A, B" ... -> the full credit plus its credited parts, all normalised (no duplicates).
// Two kinds of connector: STRONG ones (feat./ft./featuring/vs/x/with) mark a guest or collaborator, so every part after them
// counts as a credited act. WEAK ones (, ; & + and ve) may be part of one act's name ("She & Him", "Earth, Wind & Fire",
// "Sam & Dave"): their parts count only when asked for (`weak`), except the first-listed one ("Sam Smith, Normani" ~ "Sam Smith").
// Word connectors must stand alone: not glued to a letter or number on either side (Unicode-aware, "Feather", "FTISLAND",
// "Neşve Tan" and "Xênia França" do not split) and not at the very start of the credit.
const STRONG_SPLIT = /\s*(?<=[^\p{L}\p{N}])(?:feat\.?|ft\.?|featuring|vs\.?|x|with)(?![\p{L}\p{N}])\s*/iu;
const WEAK_SPLIT = /\s*(?:[,;&+]|(?<=[^\p{L}\p{N}])(?:ve|and)(?![\p{L}\p{N}]))\s*/iu;
function creditParts(credit, weak = false) {
  const text = String(credit == null ? '' : credit);
  const full = normArtist(text);
  const out = new Set(full ? [full] : []);
  text.split(STRONG_SPLIT).forEach((seg, i) => {
    const n = normArtist(seg); if (n) out.add(n);
    seg.split(WEAK_SPLIT).forEach((p, j) => { if (weak || (i === 0 && j === 0)) { const q = normArtist(p); if (q) out.add(q); } });
  });
  return [...out];
}
const sameName = (x, y) => x === y || x.replace(/ /g, '') === y.replace(/ /g, '');

// 0..1: how well two artist credits refer to the same act. 1 = the same credit; 0.9 = the same act appears as one
// credited part ("Sezen Aksu" ~ "Sezen Aksu & Tarkan"). Mere word containment ("Air" in "Air Supply") is NOT a match.
// `weak`: also let parts split on & / and / ve / , / + match (only for dropping candidates that involve the seed artist).
function artistScore(a, b, weak = false) {
  const na = normArtist(a), nb = normArtist(b);
  if (!na || !nb) return 0;
  if (sameName(na, nb)) return 1;
  const pa = creditParts(a, weak), pb = creditParts(b, weak);
  return pa.some((x) => pb.some((y) => sameName(x, y))) ? 0.9 : 0;
}
function titleScore(a, b) {
  const na = normTitle(a), nb = normTitle(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const [short, long] = na.length <= nb.length ? [na, nb] : [nb, na];
  if (containsWords(long, short) && short.length / long.length >= 0.6) return 0.8;
  return jaccard(tokens(na), tokens(nb)) >= 0.75 ? 0.7 : 0;
}
// 0 = not the same recording; otherwise confidence that (artist,title) pairs match.
const matchScore = (wantArtist, wantTitle, hitArtist, hitTitle) => artistScore(wantArtist, hitArtist) * titleScore(wantTitle, hitTitle);

const songKey = (artist, title) => normArtist(artist) + '|' + normTitle(title);
const sameArtist = (a, b) => artistScore(a, b) > 0;

// True when `artist` (possibly "A & B feat. C") is, or credits as one of its parts, any of the seed's artists (equality, not containment).
// Deliberately generous (every part, "&" / "," included): a wrongly dropped collaboration costs less than a near-copy of the seed.
function involvesArtist(artist, seedArtists) {
  return seedArtists.some((s) => artistScore(artist, s, true) >= 0.9);
}

// ---------- YouTube title cleaning ----------
const YT_NOISE = /(official|resmi|orijinal|video|audio|lyric|visuali[sz]er|klip|\bmv\b|m\/v|\bhd\b|\bhq\b|\b[48]k\b|remaster|sözleri|sozleri|full album|upgrade|\bprod\b)/i;
function cleanYouTubeAuthor(author) {
  let a = squash(author).replace(/\s*-\s*topic$/i, '').replace(/\s*official(\s+(channel|music))?$/i, '');
  if (/vevo$/i.test(a)) a = a.replace(/vevo$/i, '').replace(/([a-z])([A-Z])/g, '$1 $2');
  return squash(a);
}
// oEmbed {title, author_name} -> best guess {artist, title}. `split` tells whether the title itself carried "Artist - Title".
function cleanYouTubeTitle(rawTitle, rawAuthor) {
  let t = squash(rawTitle);
  t = t.replace(/\s*[(\[{【]([^)\]}】]*)[)\]}】]/g, (m, inner) => (YT_NOISE.test(inner) || isVersionText(inner) ? ' ' : m));
  t = t.replace(/\s+[|｜]\s+.*$/, '');
  t = t.replace(/\s+[-–—]?\s*(official|resmi)\s+(music\s+|lyric\s+)?(video|audio|klip)\s*$/i, '');
  t = t.replace(/\s+(lyrics|lyric video|şarkı sözleri|sözleri)\s*$/i, '');
  t = squash(t);
  const author = cleanYouTubeAuthor(rawAuthor);
  const unquote = (s) => squash(s.replace(/^["“”'‘’«]+|["“”'‘’»]+$/g, ''));
  const m = t.match(/^(.+?)\s+[-–—]\s+(.+)$/) || t.match(/^(.+?)\s*[–—]\s*(.+)$/);
  if (m) return { artist: unquote(m[1]), title: stripVersion(unquote(m[2])), split: true, author };
  return { artist: author, title: stripVersion(unquote(t)), split: false, author };
}

// Free text "Artist - Title" -> parts (or just a query when there is no separator).
function splitFreeText(text) {
  const t = squash(text);
  const m = t.match(/^(.+?)\s+[-–—]\s+(.+)$/) || t.match(/^(.+?)\s*[–—]\s*(.+)$/);
  if (m) return { artist: squash(m[1]), title: squash(m[2]), query: squash(m[1] + ' ' + m[2]) };
  return { artist: '', title: '', query: t };
}

// Share of the query's words that appear in "artist title" of a hit (free-text search sanity check).
function queryCoverage(query, artist, title) {
  const q = tokens(alnum(query));
  if (!q.length) return 0;
  const hay = new Set(tokens(alnum(artist + ' ' + title)));
  return q.filter((w) => hay.has(w)).length / q.length;
}

module.exports = {
  stripControl, squash, fold, creditParts, stripVersion, normTitle, normArtist, artistScore, titleScore, matchScore,
  songKey, sameArtist, involvesArtist, cleanYouTubeTitle, cleanYouTubeAuthor, splitFreeText, queryCoverage, isVersionText,
};
