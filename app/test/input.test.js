'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseInput } = require('../lib/input');
const { parseSpotifyEmbed, pickBest, fromDeezer } = require('../lib/catalog');

const ok = (raw, expect) => assert.deepEqual(parseInput(raw), { ok: true, ...expect }, raw);
const bad = (raw) => { const r = parseInput(raw); assert.equal(r.ok, false, String(raw)); assert.equal(typeof r.error, 'string'); };

test('spotify links', () => {
  ok('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT', { kind: 'spotify', id: '4cOdK2wGLETKBW3PvgPWqT' });
  ok('https://open.spotify.com/intl-tr/track/4cOdK2wGLETKBW3PvgPWqT?si=abc', { kind: 'spotify', id: '4cOdK2wGLETKBW3PvgPWqT' });
  ok('open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT', { kind: 'spotify', id: '4cOdK2wGLETKBW3PvgPWqT' });
  ok('spotify:track:4cOdK2wGLETKBW3PvgPWqT', { kind: 'spotify', id: '4cOdK2wGLETKBW3PvgPWqT' });
  bad('https://open.spotify.com/album/4cOdK2wGLETKBW3PvgPWqT');
  bad('https://open.spotify.com/track/short');
});

test('youtube links', () => {
  ok('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123', { kind: 'youtube', id: 'dQw4w9WgXcQ' });
  ok('https://youtu.be/dQw4w9WgXcQ?t=10', { kind: 'youtube', id: 'dQw4w9WgXcQ' });
  ok('https://music.youtube.com/watch?v=dQw4w9WgXcQ&si=x', { kind: 'youtube', id: 'dQw4w9WgXcQ' });
  ok('https://m.youtube.com/shorts/dQw4w9WgXcQ', { kind: 'youtube', id: 'dQw4w9WgXcQ' });
  bad('https://www.youtube.com/playlist?list=PL123');
  bad('https://www.youtube.com/watch?v=../../etc');
});

test('apple music and deezer links', () => {
  ok('https://music.apple.com/tr/album/never-gonna-give-you-up/1559523357?i=1559523359', { kind: 'apple', id: '1559523359' });
  ok('https://music.apple.com/us/song/never-gonna-give-you-up/1559523359', { kind: 'apple', id: '1559523359' });
  bad('https://music.apple.com/tr/album/whenever-you-need-somebody/1559523357');
  ok('https://www.deezer.com/tr/track/781592622', { kind: 'deezer', id: '781592622' });
  ok('https://deezer.com/track/781592622?utm=1', { kind: 'deezer', id: '781592622' });
  bad('https://www.deezer.com/album/123');
  bad('https://link.deezer.com/s/abcdef');
});

test('unknown hosts and tricks are rejected (no SSRF surface)', () => {
  bad('https://evil.example/track/4cOdK2wGLETKBW3PvgPWqT');
  bad('http://127.0.0.1:8080/admin');
  bad('http://169.254.169.254/latest/meta-data');
  bad('https://open.spotify.com.evil.example/track/4cOdK2wGLETKBW3PvgPWqT');
  bad('https://open.spotify.com@evil.example/track/4cOdK2wGLETKBW3PvgPWqT');
  bad('https://user:pw@open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT');
  bad('https://open.spotify.com:8443/track/4cOdK2wGLETKBW3PvgPWqT');
  bad('file:///etc/passwd');
  bad('javascript://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT');
  bad('www.evil.example/x');
});

test('free text', () => {
  ok('  Sezen Aksu  -  Gülümse ', { kind: 'text', text: 'Sezen Aksu - Gülümse' });
  ok('duman senden daha güzel', { kind: 'text', text: 'duman senden daha güzel' });
  ok('Sezen\u0000 Aksu\n- Gülümse', { kind: 'text', text: 'Sezen Aksu - Gülümse' });
  bad('');
  bad('   ');
  bad('---');
  bad('x'.repeat(121));
  bad('y'.repeat(5000));
  bad(null);
  bad({ a: 1 });
});

test('parseSpotifyEmbed', () => {
  const entity = { type: 'track', name: 'Never Gonna Give You Up', artists: [{ name: 'Rick Astley' }], duration: 213573, releaseDate: { isoString: '1987-11-12T00:00:00Z' },
    visualIdentity: { image: [{ url: 'https://image-cdn-fa.spotifycdn.com/image/abc', maxWidth: 300 }, { url: 'https://evil.example/x.png', maxWidth: 64 }] } };
  const html = '<html><script id="__NEXT_DATA__" type="application/json">' + JSON.stringify({ props: { pageProps: { state: { data: { entity } } } } }) + '</script></html>';
  assert.deepEqual(parseSpotifyEmbed(html), { title: 'Never Gonna Give You Up', artists: ['Rick Astley'], artist: 'Rick Astley', duration: 214, year: 1987, cover: 'https://image-cdn-fa.spotifycdn.com/image/abc' });
  assert.equal(parseSpotifyEmbed('<html>no data</html>'), null);
  assert.equal(parseSpotifyEmbed('<script id="__NEXT_DATA__">{broken</script>'), null);
  const evil = JSON.parse(JSON.stringify(entity)); evil.visualIdentity.image = [{ url: 'https://evil.example/x.png', maxWidth: 300 }];
  const html2 = '<script id="__NEXT_DATA__" type="application/json">' + JSON.stringify({ props: { pageProps: { state: { data: { entity: evil } } } } }) + '</script>';
  assert.equal(parseSpotifyEmbed(html2).cover, null);
});

test('fromDeezer validates ids and media hosts; pickBest prefers the studio recording', () => {
  assert.equal(fromDeezer({ id: 'x', title: 'a', artist: { name: 'b' } }), null);
  const d = fromDeezer({ id: 5, title: 'Song (Remastered)', title_short: 'Song', artist: { name: 'Artist' }, preview: 'https://cdnt-preview.dzcdn.net/a.mp3', album: { title: 'Alb', cover_medium: 'https://evil.example/c.jpg' } });
  assert.equal(d.title, 'Song'); assert.equal(d.cover, null); assert.equal(d.hasPreview, true);
  const hit = (id, title, artist, hasPreview = true) => ({ title, fullTitle: title, artist, artists: [artist], deezerId: id, hasPreview, via: 'deezer' });
  const best = pickBest([hit(1, 'Take On Me (Live)', 'a-ha'), hit(2, 'Take On Me', 'a-ha'), hit(3, 'Take On Me', 'Karaoke Kings')], 'a‐ha', 'Take on Me');
  assert.equal(best.deezerId, 2);
  assert.equal(pickBest([hit(3, 'Take On Me', 'Karaoke Kings')], 'a-ha', 'Take On Me'), null);
});
