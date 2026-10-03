'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const x = require('../lib/extract');
const { childEnv, buildArgs, describeEvent } = require('../lib/claude');

test('extractJson: raw, fenced, with prose around', () => {
  assert.deepEqual(x.extractJson('{"a":1}'), { a: 1 });
  assert.deepEqual(x.extractJson('```json\n{"a":[1,2]}\n```\nHope this helps!'), { a: [1, 2] });
  assert.deepEqual(x.extractJson('Here is the result:\n{"a":{"b":"} tricky { \\" brace"}}\nDone.'), { a: { b: '} tricky { " brace' } });
  assert.deepEqual(x.extractJson('note {not json} then {"ok":true} end'), { ok: true });
  assert.equal(x.extractJson('no json here'), null);
  assert.equal(x.extractJson(''), null);
  assert.equal(x.extractJson(null), null);
  assert.equal(x.extractJson('"just a string"'), null);
  assert.equal(x.extractJson('{' + 'a'.repeat(700 * 1024) + '}'), null);
});

test('modelJson prefers structured output', () => {
  assert.deepEqual(x.modelJson({ structured: { a: 1 }, text: '{"a":2}' }), { a: 1 });
  assert.deepEqual(x.modelJson({ structured: null, text: '```json\n{"a":2}\n```' }), { a: 2 });
});

test('safeUrl accepts only http(s) without credentials', () => {
  assert.equal(x.safeUrl('https://www.reddit.com/r/ifyoulikeblank/comments/abc/'), 'https://www.reddit.com/r/ifyoulikeblank/comments/abc/');
  assert.equal(x.safeUrl('javascript:alert(1)'), null);
  assert.equal(x.safeUrl('data:text/html,<script>1</script>'), null);
  assert.equal(x.safeUrl('//evil.example'), null);
  assert.equal(x.safeUrl('https://user:pw@evil.example/'), null);
  assert.equal(x.safeUrl('http://localhost/'), null);
  assert.equal(x.safeUrl('https://a.example/' + 'x'.repeat(700)), null);
  assert.equal(x.safeUrl(42), null);
});

test('validateCommunity: strict items, source URL required, sizes capped', () => {
  const good = { artist: 'a-ha', title: 'Take On Me', source_name: 'Reddit r/ifyoulikeblank', source_url: 'https://reddit.com/r/x', why: 'same vibe' };
  const out = x.validateCommunity({ candidates: [
    good,
    { ...good, source_url: 'javascript:alert(1)' },
    { ...good, artist: 42 },
    { ...good, title: 'x'.repeat(151) },
    { ...good, title: '' },
    'string item', null,
    { ...good, title: 'Other', source_name: 7, why: 'y'.repeat(900) },
  ], notes: 5 });
  assert.equal(out.candidates.length, 2);
  assert.equal(out.candidates[0].sourceUrl, 'https://reddit.com/r/x');
  assert.equal(out.candidates[1].sourceName, 'reddit.com');
  assert.ok(out.candidates[1].why.length <= 400);
  assert.equal(out.notes, '');
  assert.equal(x.validateCommunity({ candidates: 'nope' }), null);
  assert.equal(x.validateCommunity(null), null);
  const many = x.validateCommunity({ candidates: Array.from({ length: 200 }, (_, i) => ({ ...good, title: 'T' + i })) });
  assert.equal(many.candidates.length, x.LIMITS.candidates);
});

test('validateCharacter: profile + candidates', () => {
  const profile = { summary: 'Neşeli synth-pop', mood: ['neşeli', 'neşeli', 3, 'x'.repeat(100)], energy: 'yüksek', tempo: '113 BPM', instrumentation: ['synth bas'], vocals: 'bariton', production: 'parlak', era: '80\'ler', theme: 'bağlılık', distinctive: 'd' };
  const out = x.validateCharacter({ profile, familiarity: 'weird', candidates: [{ artist: 'Wham!', title: 'Freedom', traits: ['neşeli', {}, 'x'], why: 'w' }, { artist: 'A' }] });
  assert.deepEqual(out.profile.mood, ['neşeli']);
  assert.equal(out.familiarity, 'medium');
  assert.equal(out.candidates.length, 1);
  assert.deepEqual(out.candidates[0].traits, ['neşeli', 'x']);
  assert.equal(x.validateCharacter({ profile: 'text', candidates: [] }), null);
  assert.equal(x.validateProfile({ summary: 'only one field' }), null);
  assert.equal(x.validateProfile([]), null);
});

test('validateRank: refs must be valid, unique integers with a reason', () => {
  const out = x.validateRank({ results: [
    { ref: 2, why: 'iyi', tags: ['a', 'b'] }, { ref: 2, why: 'dup', tags: [] }, { ref: 9, why: 'out of range', tags: [] },
    { ref: '1', why: 'string ref', tags: [] }, { ref: 1.5, why: 'float', tags: [] }, { ref: 0, why: '', tags: [] },
    { ref: 1, why: 'ok', tags: ['1', '2', '3', '4', '5', '6', '7', '8'] },
  ] }, 3);
  assert.deepEqual(out.results.map((r) => r.ref), [2, 1]);
  assert.equal(out.results[1].tags.length, x.LIMITS.tags);
  assert.equal(x.validateRank({ results: [] }, 3), null);
  assert.equal(x.validateRank({ results: [{ ref: -1, why: 'x' }] }, 3), null);
  assert.equal(x.validateRank('nope', 3), null);
});

test('control characters are stripped from model text', () => {
  const out = x.validateRank({ results: [{ ref: 0, why: 'a' + String.fromCodePoint(0) + 'b' + String.fromCodePoint(0x202e) + 'c' + String.fromCodePoint(10) + 'd', tags: [] }] }, 1);
  assert.equal(out.results[0].why, 'a b c d');
});

test('claude child env: parent-session and secret variables are removed', () => {
  const env = childEnv({ PATH: '/bin', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CODE_SESSION_ID: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'tok', CLAUDE_CONFIG_DIR: '/c', APP_PASSWORD: 'pw', LASTFM_API_KEY: 'k', ANTHROPIC_API_KEY: 'sk', HOME: '/h' });
  assert.deepEqual(env, { PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'tok', CLAUDE_CONFIG_DIR: '/c', HOME: '/h' });
});

test('claude args: only web tools can be enabled, ranker gets none', () => {
  const a = buildArgs({ system: 'S', tools: ['WebSearch', 'Bash', 'WebFetch'], schema: null, model: 'sonnet' });
  assert.equal(a[a.indexOf('--tools') + 1], 'WebSearch,WebFetch');
  assert.equal(a[a.indexOf('--allowedTools') + 1], 'WebSearch,WebFetch');
  assert.ok(a.includes('--restricted') && a.includes('--strict-mcp-config') && a.includes('--no-session-persistence'));
  const b = buildArgs({ system: 'S', tools: [], schema: { type: 'object' }, model: 'sonnet' });
  assert.equal(b[b.indexOf('--tools') + 1], '');
  assert.equal(b.includes('--allowedTools'), false);
  assert.equal(b[b.indexOf('--json-schema') + 1], '{"type":"object"}');
});

test('describeEvent summarises tool use as plain short strings', () => {
  assert.deepEqual(describeEvent({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebSearch', input: { query: 'songs like x' } }] } }), { tool: 'search', text: 'songs like x' });
  assert.deepEqual(describeEvent({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebFetch', input: { url: 'https://www.reddit.com/r/x?y=1' } }] } }), { tool: 'fetch', text: 'www.reddit.com' });
  assert.equal(describeEvent({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } }), null);
  assert.equal(describeEvent({ type: 'user' }), null);
});

test('extractJson: a huge unterminated fence of whitespace returns quickly (no quadratic backtracking)', () => {
  const t0 = Date.now();
  assert.equal(x.extractJson('```json' + ' '.repeat(200000)), null);
  assert.equal(x.extractJson('```' + '\n '.repeat(100000)), null);
  assert.ok(Date.now() - t0 < 1000, 'took ' + (Date.now() - t0) + ' ms');
  assert.deepEqual(x.extractJson('x\n```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(x.extractJson('```{"a":2}```'), { a: 2 });
});

test('validateCommunity: the badge label is the URL host, never the model-supplied name', () => {
  const out = x.validateCommunity({ candidates: [
    { artist: 'a', title: 'b', source_name: 'Reddit', source_url: 'https://www.evil.example.com/p', evidence: 'page', why: 'w' },
    { artist: 'c', title: 'd', source_name: 'Reddit r/ifyoulikeblank', source_url: 'https://www.reddit.com/r/x', evidence: 'page', why: 'w' },
  ], notes: '' });
  assert.equal(out.candidates[0].sourceName, 'evil.example.com');
  assert.equal(out.candidates[1].sourceName, 'reddit.com');
});
