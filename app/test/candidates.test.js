'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const c = require('../lib/candidates');
const { usable, mergePool } = require('../lib/pool');
const x = require('../lib/extract');
const { songKey } = require('../lib/text');

test('audioBudget: seed + pool + listener + character always add up to AUDIO_MAX_TRACKS; the pool comes last', () => {
  const { audioBudget, poolBudget } = require('../lib/pipeline');
  assert.deepEqual(audioBudget(70), { seed: 1, pool: 14, listener: 27, character: 28 });   // the default
  assert.deepEqual(audioBudget(10), { seed: 1, pool: 0, listener: 4, character: 5 });      // tiny budget: nothing for the pool
  assert.equal(poolBudget(25), 0);                        // 24 source-backed embeddings come before any pool track
  assert.equal(poolBudget(26), 1);
  assert.equal(poolBudget(400), 80);                      // plenty of room: the 20% share applies
  for (let max = 10; max <= 400; max++) {
    const b = audioBudget(max);
    assert.equal(b.seed + b.pool + b.listener + b.character, max, String(max));
    assert.ok(b.pool >= 0 && b.listener >= 0 && b.character >= b.listener, String(max));   // the late arrivals never get less
    assert.ok(b.listener + b.character >= Math.min(24, max - 1), String(max));
  }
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
    backed('A', 'low but vouched', 0.6), backed('B', 'unmeasured', null), backed('F', 'far below the floor', 0.4),
    { ...backed('K', 'well known', 0.9), tier: 'known' }, { ...backed('M', 'mega hit', 0.95), tier: 'mega' },
    { ...poolTrack('P1', 'close', 0.84), sources: [] }, { ...poolTrack('P2', 'meh', 0.7), sources: [] }, { ...poolTrack('P3', 'unmeasured', null), sources: [] },
    { ...poolTrack('P1', 'close two', 0.8), sources: [] }, { ...poolTrack('P1', 'close three', 0.79), sources: [] },
  ];
  const picked = c.selectForRank(all).map((k) => k.canon.title);
  // 0.70 and null pool tracks stay out; max 2 per artist; well-known songs and clear misses never reach the ranker
  assert.deepEqual(picked, ['low but vouched', 'unmeasured', 'close', 'close two']);
  // Without any measurement (audio off) nothing from the pool is shown.
  assert.deepEqual(c.selectForRank(all.map((k) => ({ ...k, audio: null }))).map((k) => k.canon.title), ['low but vouched', 'unmeasured', 'far below the floor']);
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
