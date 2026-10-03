'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const c = require('../lib/candidates');
const { usable, mergePool } = require('../lib/pool');
const x = require('../lib/extract');
const { songKey } = require('../lib/text');

test('poolBudget: the pool never takes the budget the seed and the verified candidates need', () => {
  const { poolBudget } = require('../lib/pipeline');
  assert.equal(poolBudget(180), 69);                      // 180 - 1 seed - 110 verified; below the 45% share (81)
  assert.equal(poolBudget(400), 180);                     // plenty of room: the 45% share applies
  assert.equal(poolBudget(10), 0);                        // tiny budget: all of it is for seed + source-backed candidates
  assert.equal(poolBudget(111), 0);
  assert.equal(poolBudget(112), 1);
  for (const max of [150, 180, 250, 400]) assert.ok(1 + 110 + poolBudget(max) <= max, String(max));
  assert.equal(poolBudget(180, { share: 0.45, reserve: 40 }), 81);
});

const seed = { title: 'Senden Daha Güzel', artist: 'Duman', artists: ['Duman'], deezerId: 1, artistId: 10 };
const canon = (artist, title, extra = {}) => ({ artist, artists: [artist], title, fullTitle: title, deezerId: Math.floor(Math.random() * 1e9) + 2, hasPreview: true, artistId: null, ...extra });
const backed = (artist, title, audio, types = ['character']) => ({ key: songKey(artist, title), canon: canon(artist, title), sources: types.map((type) => ({ type, why: 'not', traits: [] })), sameTitle: false, audio });
const poolTrack = (artist, title, audio, extra) => ({ key: 'p', canon: canon(artist, title, extra), via: 'radio', audio });

test('addPool: pool tracks carry no source; a track a source also named stays source-backed', () => {
  const verified = [backed('Mor ve Ötesi', 'Bir Derdim Var', 0.82)];
  const all = c.addPool(verified, [
    poolTrack('Zakkum', 'Anason', 0.67), poolTrack('Mor ve Ötesi', 'Bir Derdim Var', 0.82),
    poolTrack('Duman', 'Bal', 0.9),                       // seed artist: dropped
    poolTrack('Someone', 'Senden Daha Güzel', 0.9),       // same title, other artist: kept but flagged, never shown from the pool alone
  ], seed);
  assert.equal(all.length, 3);
  assert.equal(all[0].sources.length, 1); assert.equal(all[0].pool, 'radio');
  assert.equal(c.isPoolOnly(all[1]), true); assert.equal(all[1].audio, 0.67);
  assert.equal(all[2].sameTitle, true);
  assert.ok(!c.selectForRank(all, { poolMin: 0.5 }).some((k) => k.sameTitle));
});

test('selectForRank: pool-only tracks reach the ranker only with a high measured similarity', () => {
  const all = [
    backed('A', 'low but vouched', 0.4), backed('B', 'unmeasured', null),
    { ...poolTrack('P1', 'close', 0.84), sources: [] }, { ...poolTrack('P2', 'meh', 0.7), sources: [] }, { ...poolTrack('P3', 'unmeasured', null), sources: [] },
    { ...poolTrack('P1', 'close two', 0.8), sources: [] }, { ...poolTrack('P1', 'close three', 0.79), sources: [] },
  ];
  const picked = c.selectForRank(all).map((k) => k.canon.title);
  assert.deepEqual(picked, ['low but vouched', 'unmeasured', 'close', 'close two']);   // 0.70 and null pool tracks stay out; max 2 per artist
  // Without any measurement (audio off) nothing from the pool is shown.
  assert.deepEqual(c.selectForRank(all.map((k) => ({ ...k, audio: null }))).map((k) => k.canon.title), ['low but vouched', 'unmeasured']);
  // Too many backed candidates: the ones measuring lowest are cut first.
  const many = Array.from({ length: 30 }, (_, i) => backed('X' + i, 't' + i, i / 30));
  const kept = c.selectForRank(many, { maxBacked: 10 });
  assert.equal(kept.length, 10);
  assert.ok(kept.every((k) => k.audio >= 20 / 30));
});

test('rankInput exposes the measurement and marks pool-only candidates', () => {
  const input = c.rankInput([backed('A', 'x', 0.8349), { ...poolTrack('P', 'y', 0.91), sources: [], sameTitle: false }, backed('B', 'z', null)]);
  assert.equal(input[0].audio, 0.83); assert.equal(input[0].independent_sources, 1); assert.equal(input[0].sources[0].type, 'character');
  assert.deepEqual(input[1].sources, [{ type: 'audio_pool' }]); assert.equal(input[1].independent_sources, 0);
  assert.equal(input[2].audio, null);
});

test('fallbackRank puts measured similarity before source counts', () => {
  const cands = [backed('A', 'two sources, far', 0.45, ['character', 'community']), backed('B', 'one source, close', 0.86), { ...poolTrack('P', 'pool, closest', 0.93), sources: [], sameTitle: false }, backed('C', 'unmeasured', null)];
  const order = c.fallbackRank(cands).map((p) => cands[p.ref].canon.title);
  assert.deepEqual(order, ['pool, closest', 'one source, close', 'unmeasured', 'two sources, far']);
  assert.ok(c.fallbackRank(cands)[0].why.length > 10);
});

test('expansionArtists: best-measuring artists outside the already covered scene', () => {
  const k = (artistId, audio) => ({ canon: { artistId }, audio, sources: [] });
  assert.deepEqual(c.expansionArtists([k(10, 0.9), k(11, 0.85), k(20, 0.8), k(21, 0.79), k(20, 0.78), k(22, 0.5), k(null, 0.95), k(23, null)], [10, 11]), [20, 21]);
});

test('pool: filters seed-related and non-studio tracks, caps per artist, dedupes', () => {
  assert.equal(usable(seed, canon('Adamlar', 'Öyle Bir Geçer (Live @FadeOut Studios)')), false);
  assert.equal(usable(seed, canon('X', 'Song (2011 Remaster)')), true);
  assert.equal(usable(seed, canon('Duman', 'Bal')), false);
  assert.equal(usable(seed, canon('X', 'No preview', { hasPreview: false })), false);
  const lists = [
    { via: 'radio', tracks: [canon('A', 'one'), canon('A', 'two'), canon('A', 'three'), canon('A', 'four'), canon('B', 'b1')] },
    { via: 'related', tracks: [canon('A', 'One'), canon('C', 'c1')] },
  ];
  const out = mergePool(lists, seed, { max: 10, perArtist: 3 });
  assert.deepEqual(out.map((t) => t.canon.title), ['one', 'two', 'c1', 'three', 'b1']);
  assert.equal(mergePool(lists, seed, { max: 2 }).length, 2);
});

test('validateCharacter keeps the scope flag and accepts about 40-50 candidates', () => {
  const cand = (i) => ({ artist: 'A' + i, title: 'T' + i, scope: i % 2 ? 'outside' : 'scene', traits: [], why: 'w' });
  const v = x.validateCharacter({ profile: null, familiarity: 'high', candidates: Array.from({ length: 70 }, (_, i) => cand(i)) });
  assert.equal(v.candidates.length, 50);
  assert.equal(v.candidates[1].scope, 'outside');
  assert.equal(x.validateCharacter({ candidates: [{ artist: 'A', title: 'T', scope: 'weird' }] }).candidates[0].scope, 'scene');
});

test('audioScale: fixed thresholds for a normal run, relative ones when everything measures low', () => {
  const { audioScale } = require('../lib/candidates');
  const mk = (xs) => xs.map((audio) => ({ audio }));
  assert.deepEqual(audioScale([]), { floor: 0.62, poolMin: 0.75 });
  const normal = mk(Array.from({ length: 60 }, (_, i) => 0.92 - i * 0.01));
  assert.deepEqual(audioScale(normal), { floor: 0.62, poolMin: 0.75 });
  const low = audioScale(mk(Array.from({ length: 60 }, (_, i) => 0.65 - i * 0.01)));
  assert.equal(low.floor, 0.46);
  assert.equal(low.poolMin, 0.54);
  assert.deepEqual(audioScale(mk([0.5, NaN, null])), { floor: 0.5, poolMin: 0.55 });
});
