'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { noMentions, buildArgs } = require('../lib/claude');

test('noMentions: every "@" becomes the full-width commercial at, nothing else changes', () => {
  assert.equal(noMentions('@/proc/self/environ'), '\uFF20/proc/self/environ');
  assert.equal(noMentions('a@b @c@@d'), 'a\uFF20b \uFF20c\uFF20\uFF20d');
  assert.equal(noMentions('no mentions here ğüşıöç'), 'no mentions here ğüşıöç');
  assert.equal(noMentions(null), '');
  assert.ok(!noMentions('x@y@z').includes('@'));
  const json = noMentions(JSON.stringify({ title: '@/etc/passwd', note: 'see @C:\\secret' }));
  assert.ok(!json.includes('@'));
  assert.equal(JSON.parse(json).title, '\uFF20/etc/passwd');
});

test('buildArgs: the system prompt never carries an "@"', () => {
  const args = buildArgs({ system: 'hello @/etc/passwd', tools: [], schema: null, model: 'sonnet' });
  const sys = args[args.indexOf('--system-prompt') + 1];
  assert.ok(!sys.includes('@'));
  assert.equal(sys, 'hello \uFF20/etc/passwd');
});
