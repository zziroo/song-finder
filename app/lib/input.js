'use strict';
// User input -> a validated reference. The server never fetches the user's URL itself:
// only ids extracted here are used to build requests to fixed API hosts.
const { squash } = require('./text');

const MAX_INPUT = 300;
const MAX_TEXT = 120;
const fail = (error) => ({ ok: false, error });
const HELP = 'Şarkı linki (Spotify, YouTube, YouTube Music, Apple Music, Deezer) yapıştırın ya da "Sanatçı - Şarkı" yazın.';

const SPOTIFY_HOSTS = new Set(['open.spotify.com']);
const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']);
const APPLE_HOSTS = new Set(['music.apple.com']);
const DEEZER_HOSTS = new Set(['deezer.com', 'www.deezer.com']);
const DEEZER_SHORT_HOSTS = new Set(['link.deezer.com', 'deezer.page.link', 'dzr.page.link']);
const YT_ID = /^[A-Za-z0-9_-]{11}$/;

function parseInput(raw) {
  if (typeof raw !== 'string') return fail(HELP);
  if (raw.length > MAX_INPUT) return fail('Girdi çok uzun.');
  const s = squash(raw);
  if (!s) return fail(HELP);

  let m = s.match(/^spotify:track:([A-Za-z0-9]{22})$/);
  if (m) return { ok: true, kind: 'spotify', id: m[1] };

  const looksLikeUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /^(www\.|open\.spotify\.|youtu\.be\/|music\.|m\.youtube\.|youtube\.com|deezer\.com|link\.deezer\.)/i.test(s);
  if (looksLikeUrl) {
    let u;
    try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : 'https://' + s); } catch { return fail('Link okunamadı. ' + HELP); }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return fail('Desteklenmeyen link. ' + HELP);
    if (u.username || u.password || (u.port && u.port !== '443' && u.port !== '80')) return fail('Desteklenmeyen link. ' + HELP);
    const host = u.hostname.toLowerCase();
    const seg = u.pathname.split('/').filter(Boolean);

    if (SPOTIFY_HOSTS.has(host)) {
      const i = seg.indexOf('track');
      if (i >= 0 && /^[A-Za-z0-9]{22}$/.test(seg[i + 1] || '')) return { ok: true, kind: 'spotify', id: seg[i + 1] };
      return fail('Yalnızca Spotify şarkı (track) linkleri destekleniyor; albüm ya da çalma listesi olmaz.');
    }
    if (YOUTUBE_HOSTS.has(host)) {
      let id = '';
      if (host === 'youtu.be') id = seg[0] || '';
      else if (seg[0] === 'watch') id = u.searchParams.get('v') || '';
      else if (seg[0] === 'shorts' || seg[0] === 'embed' || seg[0] === 'live') id = seg[1] || '';
      if (YT_ID.test(id)) return { ok: true, kind: 'youtube', id };
      return fail('YouTube linkinde video bulunamadı (çalma listesi/kanal linkleri desteklenmiyor).');
    }
    if (APPLE_HOSTS.has(host)) {
      const i = u.searchParams.get('i') || '';
      if (/^\d{1,20}$/.test(i)) return { ok: true, kind: 'apple', id: i };
      if (seg[1] === 'song' && /^\d{1,20}$/.test(seg[seg.length - 1] || '')) return { ok: true, kind: 'apple', id: seg[seg.length - 1] };
      return fail('Apple Music linki bir şarkıyı göstermiyor (albüm linkinde "?i=" olmalı).');
    }
    if (DEEZER_HOSTS.has(host)) {
      const i = seg.indexOf('track');
      if (i >= 0 && /^\d{1,20}$/.test(seg[i + 1] || '')) return { ok: true, kind: 'deezer', id: seg[i + 1] };
      return fail('Yalnızca Deezer şarkı (track) linkleri destekleniyor.');
    }
    if (DEEZER_SHORT_HOSTS.has(host)) return fail('Deezer kısa linkleri desteklenmiyor; şarkı sayfasının tam linkini yapıştırın ya da "Sanatçı - Şarkı" yazın.');
    return fail('Desteklenmeyen link. ' + HELP);
  }

  if (s.length > MAX_TEXT) return fail('Metin çok uzun (en fazla ' + MAX_TEXT + ' karakter). "Sanatçı - Şarkı" biçiminde yazın.');
  if (!/[\p{L}\p{N}]/u.test(s)) return fail(HELP);
  return { ok: true, kind: 'text', text: s };
}

module.exports = { parseInput, MAX_INPUT, MAX_TEXT };
