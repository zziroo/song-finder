'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { listenbrainzSimilar } = require('../lib/sources');

const seed = { title: 'Song', artist: 'Artist', duration: 200, isrc: null };

test('listenbrainzSimilar: a hanging service is skipped at the deadline with a note', async () => {
  const t0 = Date.now();
  const r = await listenbrainzSimilar(seed, 40, { deadlineMs: 150, getJson: () => new Promise(() => {}) });   // never answers
  assert.ok(Date.now() - t0 < 1500, 'took ' + (Date.now() - t0) + ' ms');
  assert.equal(r.skipped, true);
  assert.deepEqual(r.candidates, []);
  assert.match(r.note, /atlandı/);
});

test('listenbrainzSimilar: the retry pause counts against the deadline', async () => {
  let calls = 0;
  const get = () => { calls++; const e = new Error('HTTP 503'); e.status = 503; return Promise.reject(e); };
  const t0 = Date.now();
  const r = await listenbrainzSimilar(seed, 40, { deadlineMs: 300, getJson: get });
  assert.ok(Date.now() - t0 < 1500, 'took ' + (Date.now() - t0) + ' ms');   // not the 2 s retry pause plus more
  assert.equal(r.skipped, true);
  assert.ok(calls <= 1);   // the second attempt never started
});

test('listenbrainzSimilar: a healthy run is not affected by the deadline', async () => {
  const mbid = '11111111-2222-3333-4444-555555555555', other = '66666666-7777-8888-9999-000000000000';
  const get = async (url) => {
    if (url.includes('musicbrainz.org')) return { recordings: [{ id: mbid, score: 100, title: 'Song', 'artist-credit': [{ name: 'Artist' }], length: 200000 }] };
    return [{ artist_credit_name: 'Other Act', recording_name: 'Other Song', recording_mbid: other, score: 5 }];
  };
  const r = await listenbrainzSimilar(seed, 40, { deadlineMs: 5000, getJson: get });
  assert.equal(r.skipped, undefined);
  assert.equal(r.candidates.length, 1);
  assert.equal(r.candidates[0].artist, 'Other Act');
});
