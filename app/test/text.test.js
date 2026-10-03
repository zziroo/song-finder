'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const t = require('../lib/text');
const c = require('../lib/candidates');

test('fold: diacritics and Turkish letters', () => {
  assert.equal(t.fold('IŞIK İstanbul Çağrı Öğün'), 'isik istanbul cagri ogun');
  assert.equal(t.fold('Beyoncé Björk Motörhead'), 'beyonce bjork motorhead');
});

test('stripVersion removes remaster/live/feat suffixes, keeps real brackets', () => {
  assert.equal(t.stripVersion('Never Gonna Give You Up (2022 Remaster)'), 'Never Gonna Give You Up');
  assert.equal(t.stripVersion('Heroes - 2017 Remaster'), 'Heroes');
  assert.equal(t.stripVersion('Hotel California (Live at The Forum)'), 'Hotel California');
  assert.equal(t.stripVersion('Stan (feat. Dido)'), 'Stan');
  assert.equal(t.stripVersion('Stan feat. Dido'), 'Stan');
  assert.equal(t.stripVersion('Song 2 [Radio Edit]'), 'Song 2');
  assert.equal(t.stripVersion("(Don't Fear) The Reaper"), "(Don't Fear) The Reaper");
  assert.equal(t.stripVersion('Gel Gör Beni Aşk Neyledi - Canlı'), 'Gel Gör Beni Aşk Neyledi');
  assert.equal(t.stripVersion('Liverpool Street In The Rain'), 'Liverpool Street In The Rain');
  assert.equal(t.stripVersion('Alive'), 'Alive');
});

test('normTitle / normArtist / songKey', () => {
  assert.equal(t.normTitle('Never Gonna Give You Up - Remastered 2011'), t.normTitle('never gonna give you up'));
  assert.equal(t.normTitle("Don't Stop Me Now"), 'dont stop me now');
  assert.equal(t.normArtist('The Beatles'), 'beatles');
  assert.equal(t.normArtist('Simon & Garfunkel'), 'simon and garfunkel');
  assert.equal(t.songKey('Sezen Aksu', 'Gülümse (Remastered)'), t.songKey('SEZEN AKSU', 'gulumse'));
  assert.notEqual(t.songKey('Adele', 'Hello'), t.songKey('Lionel Richie', 'Hello'));
});

test('artistScore / matchScore', () => {
  assert.equal(t.artistScore('a‐ha', 'a-ha'), 1);
  assert.equal(t.artistScore('AC/DC', 'ACDC'), 1);
  assert.ok(t.artistScore('Sezen Aksu & Tarkan', 'Sezen Aksu') >= 0.9);
  assert.equal(t.artistScore('John Williams', 'John Legend'), 0);
  assert.ok(t.matchScore('Rick Astley', 'Never Gonna Give You Up', 'Rick Astley', 'Never Gonna Give You Up (2022 Remaster)') === 1);
  assert.equal(t.matchScore('Rick Astley', 'Never Gonna Give You Up', 'Karaoke Stars', 'Never Gonna Give You Up'), 0);
  assert.equal(t.matchScore('Rick Astley', 'Together Forever', 'Rick Astley', 'Never Gonna Give You Up'), 0);
});

test('involvesArtist splits collaborations', () => {
  assert.equal(t.involvesArtist('Tarkan feat. Sezen Aksu', ['Sezen Aksu']), true);
  assert.equal(t.involvesArtist('Daft Punk, Pharrell Williams', ['Pharrell Williams']), true);
  assert.equal(t.involvesArtist('Wham!', ['Rick Astley']), false);
});

test('cleanYouTubeTitle', () => {
  assert.deepEqual(pick(t.cleanYouTubeTitle('Rick Astley - Never Gonna Give You Up (Official Video) (4K Remaster)', 'Rick Astley')),
    { artist: 'Rick Astley', title: 'Never Gonna Give You Up', split: true });
  assert.deepEqual(pick(t.cleanYouTubeTitle('Never Gonna Give You Up', 'Rick Astley - Topic')),
    { artist: 'Rick Astley', title: 'Never Gonna Give You Up', split: false });
  assert.deepEqual(pick(t.cleanYouTubeTitle('Duman – Senden Daha Güzel [Official Audio] | Seni Kendime Sakladım', 'Duman')),
    { artist: 'Duman', title: 'Senden Daha Güzel', split: true });
  assert.deepEqual(pick(t.cleanYouTubeTitle('Barış Manço - Dönence (Lyrics / Şarkı Sözleri) HD', 'Nostalji')),
    { artist: 'Barış Manço', title: 'Dönence HD', split: true });
  assert.equal(t.cleanYouTubeTitle('Bohemian Rhapsody (Official Video Remastered)', 'QueenVEVO').artist, 'Queen');
  assert.equal(t.cleanYouTubeAuthor('RickAstleyVEVO'), 'Rick Astley');
  function pick(r) { return { artist: r.artist, title: r.title, split: r.split }; }
});

test('splitFreeText and queryCoverage', () => {
  assert.deepEqual(t.splitFreeText('Sezen Aksu - Gülümse'), { artist: 'Sezen Aksu', title: 'Gülümse', query: 'Sezen Aksu Gülümse' });
  assert.equal(t.splitFreeText('duman senden daha güzel').artist, '');
  assert.equal(t.queryCoverage('duman senden daha guzel', 'Duman', 'Senden Daha Güzel'), 1);
  assert.ok(t.queryCoverage('totally different words', 'Duman', 'Senden Daha Güzel') === 0);
});

// ---------- candidate bookkeeping ----------
const seed = { title: 'Never Gonna Give You Up', artist: 'Rick Astley', artists: ['Rick Astley'], deezerId: 1 };

test('dropReason: seed, its versions, its artist, covers', () => {
  assert.equal(c.dropReason(seed, 'Rick Astley', 'Never Gonna Give You Up (Live)'), 'seed');
  assert.equal(c.dropReason(seed, 'Rick Astley', 'Together Forever'), 'artist');
  assert.equal(c.dropReason(seed, 'Some DJ feat. Rick Astley', 'Other Song'), 'artist');
  // same title by another artist (cover / remix / unrelated song) is kept; the sameTitle flag lets the ranker decide
  assert.equal(c.dropReason(seed, 'The Rickrollerz', 'Never Gonna Give You Up - Remix'), null);
  assert.equal(c.dropReason({ title: 'Hold On', artist: 'Wilson Phillips', artists: ['Wilson Phillips'] }, 'Alabama Shakes', 'Hold On'), null);
  assert.equal(c.dropReason({ title: 'Stay With Me', artist: 'Sam Smith', artists: ['Sam Smith'] }, 'Faces', 'Stay With Me'), null);
  assert.equal(c.dropReason(seed, 'Wham!', 'Wake Me Up Before You Go-Go'), null);
  // one-word titles are not treated as covers
  assert.equal(c.dropReason({ title: 'Hello', artist: 'Adele', artists: ['Adele'] }, 'Lionel Richie', 'Hello'), null);
});

test('mergeRaw dedupes across sources and ignores version suffixes', () => {
  const { candidates, total, dropped } = c.mergeRaw([
    { type: 'listenbrainz', items: [{ artist: 'a‐ha', title: 'Take On Me' }, { artist: 'Rick Astley', title: 'Together Forever' }] },
    { type: 'community', items: [{ artist: 'A-ha', title: 'Take on Me (Remastered)', name: 'Reddit', url: 'https://reddit.com/x', why: 'w' }] },
    { type: 'character', items: [{ artist: 'Wham!', title: 'Wake Me Up Before You Go-Go', traits: ['neşeli'] }] },
  ], seed);
  assert.equal(total, 4);
  assert.equal(dropped, 1);
  assert.equal(candidates.length, 2);
  assert.deepEqual(candidates[0].sources.map((s) => s.type), ['listenbrainz', 'community']);
  assert.equal(c.typeCount(candidates[0]), 2);
});

test('selectForVerify keeps multi-source candidates and balances sources', () => {
  const mk = (type, i) => ({ artist: type + i, title: 't' + i, key: type + i, sources: [{ type }] });
  const list = [];
  for (let i = 0; i < 10; i++) list.push(mk('listenbrainz', i));
  for (let i = 0; i < 10; i++) list.push(mk('character', i));
  const multi = { artist: 'm', title: 'm', key: 'm', sources: [{ type: 'community' }, { type: 'character' }] };
  list.push(multi);
  const sel = c.selectForVerify(list, 7);
  assert.equal(sel.length, 7);
  assert.ok(sel.includes(multi));
  assert.equal(sel.filter((x) => x.sources[0].type === 'listenbrainz').length, 3);
  assert.equal(sel.filter((x) => x.sources[0].type === 'character').length, 3);
});

test('mergeVerified drops unverified, seed-related and merges same canonical song', () => {
  const canon = (artist, title, deezerId) => ({ artist, title, artists: [artist], deezerId });
  const src = (type) => [{ type, url: null }];
  const out = c.mergeVerified([
    { raw: { sources: src('character') }, canon: null },
    { raw: { sources: src('character') }, canon: canon('Rick Astley', 'Whenever You Need Somebody', 5) },
    { raw: { sources: src('community') }, canon: canon('Cover Band', 'Never Gonna Give You Up', 6) },
    { raw: { sources: src('listenbrainz') }, canon: canon('a-ha', 'Take On Me', 7) },
    { raw: { sources: src('character') }, canon: canon('a-ha', 'Take on Me', 7) },
  ], seed);
  assert.equal(out.length, 2);   // the same-title "Cover Band" song is kept, flagged for the ranker
  assert.equal(out[0].canon.artist, 'Cover Band');
  assert.equal(out[0].sameTitle, true);
  out.shift();
  assert.equal(out[0].canon.artist, 'a-ha');
  assert.equal(out[0].sameTitle, false);
  assert.deepEqual(out[0].sources.map((s) => s.type), ['listenbrainz', 'character']);
});

test('enforceRank: max 2 per artist, cap, invalid refs skipped', () => {
  const cands = ['A', 'A', 'A', 'B', 'C'].map((a, i) => ({ canon: { artist: a, title: 's' + i }, sources: [] }));
  const picks = [0, 1, 2, 3, 9, 4].map((ref) => ({ ref, why: 'w', tags: [] }));
  const out = c.enforceRank(picks, cands, 3);
  assert.deepEqual(out.map((o) => o.candidate.canon.title), ['s0', 's1', 's3']);
});

test('fallbackRank prefers agreement between sources', () => {
  const cands = [
    { canon: { artist: 'A', title: 'x' }, sources: [{ type: 'character', why: 'karakter', traits: ['t'] }] },
    { canon: { artist: 'B', title: 'y' }, sources: [{ type: 'listenbrainz', why: 'lb' }, { type: 'community', why: 'c' }] },
  ];
  const r = c.fallbackRank(cands);
  assert.equal(r[0].ref, 1);
  assert.equal(r[1].why, 'karakter');
});

test('fold: only combining diacritics go; other scripts and symbol-only names stay distinct', () => {
  assert.equal(t.fold('ığüşöç İĞÜŞÖÇ'), 'igusoc igusoc');
  assert.equal(t.fold('Sezen Aksu - Gülümse'), 'sezen aksu - gulumse');
  assert.notEqual(t.normTitle('こんにちは'), t.normTitle('さようなら'));
  assert.notEqual(t.normTitle('สวัสดี'), t.normTitle('ขอบคุณ'));
  assert.notEqual(t.normTitle('नमस्ते'), t.normTitle('धन्यवाद'));
  assert.notEqual(t.normTitle('مرحبا'), t.normTitle('شكرا'));
  assert.equal(t.fold('สวัสดี'), 'สวัสดี');
  // symbol-only names fall back to their raw lower-cased text
  assert.equal(t.normArtist('!!!'), '!!!');
  assert.equal(t.normTitle('?'), '?');
  assert.notEqual(t.songKey('!!!', 'Me and Giuliani'), t.songKey('???', 'Me and Giuliani'));
  assert.equal(t.artistScore('!!!', '???'), 0);
  assert.equal(t.artistScore('!!!', '!!!'), 1);
  assert.notEqual(t.songKey('X', '!!!'), t.songKey('X', '???'));
});

test('artistScore: containment is not identity, collaboration credits still match', () => {
  assert.equal(t.artistScore('Air', 'Air Supply'), 0);
  assert.equal(t.artistScore('James', 'James Blake'), 0);
  assert.equal(t.artistScore('Prince', 'Prince Royce'), 0);
  assert.ok(t.artistScore('Beyoncé', 'Beyoncé feat. Jay-Z') >= 0.9);
  assert.ok(t.artistScore('Sam Smith', 'Sam Smith, Normani') >= 0.9);
  assert.ok(t.artistScore('Queen', 'Queen + Adam Lambert') >= 0.9);
  assert.equal(t.artistScore('Beyoncé', 'Beyonce'), 1);
});

test('seed-artist rule: equality with the credit or one credited part, never containment', () => {
  assert.equal(t.involvesArtist('Air Supply', ['Air']), false);
  assert.equal(t.involvesArtist('James Blake', ['James']), false);
  assert.equal(t.involvesArtist('Prince Royce', ['Prince']), false);
  assert.equal(t.involvesArtist('Air', ['Air']), true);
  assert.equal(t.involvesArtist('Beyoncé feat. Jay-Z', ['Beyoncé']), true);
  assert.equal(t.involvesArtist('Sam Smith, Normani', ['Sam Smith']), true);
  assert.equal(t.involvesArtist('Sam Smith & Normani', ['Normani']), true);
  assert.equal(c.dropReason({ title: 'Sexy Resolutions', artist: 'Air', artists: ['Air'] }, 'Air Supply', 'All Out of Love'), null);
  assert.equal(c.dropReason({ title: 'Sexy Resolutions', artist: 'Air', artists: ['Air'] }, 'Air', 'Playground Love'), 'artist');
});

test('matchScore: a containment-only artist match cannot verify the wrong act', () => {
  assert.equal(t.matchScore('Air', 'All I Need', 'Air Supply', 'All I Need'), 0);
  assert.equal(t.matchScore('James', 'Come Home', 'James Blake', 'Come Home'), 0);
  assert.ok(t.matchScore('Beyoncé', 'Halo', 'Beyoncé feat. Jay-Z', 'Halo') >= 0.9);
  assert.ok(t.matchScore('Sam Smith', 'Stay With Me', 'Sam Smith, Normani', 'Stay With Me') >= 0.9);
  const { pickBest } = require('../lib/catalog');
  const hit = (artist, id) => ({ artist, artists: [artist], fullTitle: 'All I Need', title: 'All I Need', via: 'deezer', hasPreview: true, deezerId: id });
  assert.equal(pickBest([hit('Air Supply', 1)], 'Air', 'All I Need'), null);
  assert.equal(pickBest([hit('Air Supply', 1), hit('Air', 2)], 'Air', 'All I Need').deezerId, 2);
});

test('credit splitting: connectors are whole words (Unicode-aware), no false artist matches', () => {
  // glued connectors and non-ASCII letters are not boundaries
  assert.deepEqual(t.creditParts('Feather'), ['feather']);
  assert.deepEqual(t.creditParts('FTISLAND'), ['ftisland']);
  assert.deepEqual(t.creditParts('Neşve Tan', true), ['nesve tan']);
  assert.deepEqual(t.creditParts('Xênia França', true), ['xenia franca']);
  assert.deepEqual(t.creditParts('X Ambassadors', true), ['x ambassadors']);
  assert.equal(t.artistScore('Her', 'Feather'), 0);
  assert.equal(t.artistScore('Island', 'FTISLAND'), 0);
  assert.equal(t.artistScore('Tan', 'Neşve Tan', true), 0);
  assert.equal(t.artistScore('Franca', 'Xênia França', true), 0);
  // "&" / "and" / "," / "+" parts do not verify a catalogue match (matchScore) ...
  assert.equal(t.artistScore('Him', 'She & Him'), 0);
  assert.equal(t.artistScore('Dave', 'Sam & Dave'), 0);
  assert.equal(t.artistScore('Fire', 'Earth, Wind & Fire'), 0);
  assert.equal(t.matchScore('Him', 'In the Sun', 'She & Him', 'In the Sun'), 0);
  assert.equal(t.matchScore('Fire', 'September', 'Earth, Wind & Fire', 'September'), 0);
  // ... but the first-listed part and the full credit still do
  assert.ok(t.artistScore('Sam Smith', 'Sam Smith, Normani') >= 0.9);
  assert.ok(t.artistScore('Queen', 'Queen + Adam Lambert') >= 0.9);
  assert.ok(t.artistScore('Beyoncé', 'Beyoncé feat. Jay-Z') >= 0.9);
  assert.equal(t.artistScore('She & Him', 'She and Him'), 1);
  assert.equal(t.artistScore('Tyler, The Creator', 'Tyler The Creator'), 1);
  assert.equal(t.artistScore('AC/DC', 'ACDC'), 1);
  assert.equal(t.artistScore('The Beatles', 'Beatles'), 1);
  // feat./ft./featuring/with/vs/x parts keep matching
  for (const credit of ['Tarkan feat. Sezen Aksu', 'Tarkan ft. Sezen Aksu', 'Tarkan featuring Sezen Aksu', 'Tarkan with Sezen Aksu', 'Tarkan vs. Sezen Aksu', 'Tarkan x Sezen Aksu']) {
    assert.ok(t.artistScore('Sezen Aksu', credit) >= 0.9, credit);
  }
  // the seed-artist drop rule stays generous
  assert.equal(t.involvesArtist('She & Him', ['Him']), true);
  assert.equal(t.involvesArtist('Sam & Dave', ['Dave']), true);
  assert.equal(t.involvesArtist('Earth, Wind & Fire', ['Fire']), true);
  assert.equal(t.involvesArtist('Tarkan ve Sezen Aksu', ['Sezen Aksu']), true);
  assert.equal(t.involvesArtist('Feather', ['Her']), false);
  assert.equal(t.involvesArtist('Neşve Tan', ['Tan']), false);
});
