'use strict';
// End-to-end checks against a real server process. No network access is needed: only stored results are read,
// and every preview request used here is rejected before anything would be fetched from Deezer.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const TEST_PW = 'test-password-0123456789';
const RID = 'a'.repeat(32);
const stored = {
  id: RID, version: 2, createdAt: '2026-01-01T00:00:00.000Z', key: 'secret-cache-key|x',
  input: { kind: 'text', raw: 'RAW USER INPUT' },
  seed: { title: 'Seed', artist: 'Seed Artist', artists: ['Seed Artist'], album: 'A', year: 2000, bpm: 100, duration: 200, cover: null, isrc: 'USABC1234567', spotifyId: 'spotify-secret', deezerId: 42, artistId: 9, genre: 'x' },
  profile: { summary: 's' }, familiarity: 'high', lastfmTags: ['t'], communityNote: 'CN',
  results: [
    { rank: 1, title: 'One', artist: 'Someone', album: '', cover: null, deezerId: null, appleUrl: null, previewUrl: null, why: 'w', tags: ['a'], audio: 0.8,
      sources: [{ type: 'community', name: 'evil', url: 'https://example.com/x', why: 'because', evidence: 'page' }] },
  ],
  stats: {
    elapsedMs: 1000, rankFallback: false,
    sources: { community: { status: 'failed', note: 'RAW CLI STDERR' }, lastfm: { status: 'done', count: 3 } },
    candidates: { raw: 10, verified: 5, pool: 2, unique: 9, checked: 9 },
    audio: { status: 'ok', measured: 7, seed: true },
    unverified: [{ artist: 'Ghost', title: 'Song', sources: ['character'] }],
    usage: { calls: [{ worker: 'rank', costUsd: 0.5 }], total: { input: 1, output: 1, costUsd: 0.5 } },
  },
};

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  s.on('error', reject);
});

async function withServer(fn, extraEnv = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-srv-'));
  await fs.mkdir(path.join(dir, 'results'), { recursive: true });
  await fs.writeFile(path.join(dir, 'results', RID + '.json'), JSON.stringify(stored));
  const port = await freePort();
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PORT: String(port), HOST: '127.0.0.1', APP_PASSWORD: TEST_PW, DATA_DIR: dir, SHARE_RESULTS: '1', AUDIO_SIM: '0', ...extraEnv };
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stderr.on('data', (c) => { out += c; });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start: ' + out)), 8000);
    child.stdout.on('data', (c) => { out += c; if (out.includes('song-finder:')) { clearTimeout(t); resolve(); } });
    child.on('exit', () => { clearTimeout(t); reject(new Error('server exited: ' + out)); });
  });
  const base = 'http://127.0.0.1:' + port;
  try { await fn({ base, dir }); } finally { child.kill(); await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

const login = (base, password, headers = {}) => fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ password }) });

test('server: shared readers get the public projection, the owner the full record', async () => {
  await withServer(async ({ base, dir }) => {
    const pub = await (await fetch(base + '/api/result/' + RID)).json();
    const txt = JSON.stringify(pub);
    for (const secret of ['RAW USER INPUT', 'secret-cache-key', 'RAW CLI STDERR', 'Ghost', 'costUsd', 'USABC1234567', 'spotify-secret', 'CN']) assert.ok(!txt.includes(secret), 'leaked ' + secret);
    assert.equal(pub.id, RID);
    assert.equal(pub.createdAt, stored.createdAt);
    assert.equal(pub.seed.title, 'Seed'); assert.equal(pub.seed.deezerId, 42);
    assert.deepEqual(pub.results[0].sources, stored.results[0].sources);
    assert.equal(pub.results[0].audio, 0.8);
    assert.equal(pub.stats.sources.community.status, 'failed'); assert.equal(pub.stats.sources.community.note, undefined);
    assert.equal(pub.stats.candidates.verified, 5); assert.equal(pub.stats.audio.measured, 7);
    assert.equal(pub.stats.usage, undefined); assert.equal(pub.stats.unverified, undefined); assert.equal(pub.input, undefined); assert.equal(pub.key, undefined);

    const bad = await login(base, 'wrong');
    assert.equal(bad.status, 401);
    const ok = await login(base, TEST_PW);
    assert.equal(ok.status, 200);
    const cookie = ok.headers.get('set-cookie').split(';')[0];
    const full = await (await fetch(base + '/api/result/' + RID, { headers: { Cookie: cookie } })).json();
    assert.equal(full.input.raw, 'RAW USER INPUT'); assert.equal(full.key, stored.key);
    assert.equal(full.stats.usage.total.costUsd, 0.5); assert.equal(full.stats.sources.community.note, 'RAW CLI STDERR');

    // sessions.json was written atomically: parseable, no temp files left behind
    await new Promise((r) => setTimeout(r, 200));
    const files = await fs.readdir(dir);
    assert.ok(files.includes('sessions.json'));
    assert.ok(!files.some((f) => f.endsWith('.tmp')), files.join(','));
    assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'sessions.json'), 'utf8')).length, 1);
  });
});

test('server: preview without a login only works for tracks of a stored result', async () => {
  await withServer(async ({ base }) => {
    const get = async (q, headers) => { const r = await fetch(base + '/api/preview' + q, { headers }); return r.status; };
    assert.equal(await get('?id=42'), 401);                              // raw Deezer ids are for the owner only
    assert.equal(await get(''), 401);
    assert.equal(await get('?r=zzz&i=0'), 400);
    assert.equal(await get('?r=' + RID + '&i=-1'), 400);
    assert.equal(await get('?r=' + RID), 400);
    assert.equal(await get('?r=' + 'b'.repeat(32) + '&i=0'), 404);      // unknown result
    assert.equal(await get('?r=' + RID + '&i=9'), 404);                  // no such track
    assert.equal(await get('?r=' + RID + '&i=1'), 404);                  // track without a Deezer id
    const cookie = (await login(base, TEST_PW)).headers.get('set-cookie').split(';')[0];
    assert.equal(await get('?id=abc', { Cookie: cookie }), 400);         // the owner still validates the id
  });
});

test('server: api/usage needs the owner session even when results are shared; it serves the backfilled log', async () => {
  await withServer(async ({ base, dir }) => {
    assert.equal((await fetch(base + '/api/usage')).status, 401);
    assert.equal((await fetch(base + '/api/usage', { headers: { Cookie: 'sf_session=nope' } })).status, 401);
    const cookie = (await login(base, TEST_PW)).headers.get('set-cookie').split(';')[0];
    const r = await fetch(base + '/api/usage', { headers: { Cookie: cookie } });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(r.headers.get('content-security-policy'));
    const data = await r.json();
    assert.equal(data.items.length, 1);                            // backfilled from the one stored result
    assert.equal(data.items[0].resultId, RID);
    assert.equal(data.items[0].label, 'Seed Artist – Seed');
    assert.equal(data.items[0].calls[0].costUsd, 0.5);
    assert.equal(data.totals.all.searches, 1); assert.equal(data.totals.all.costUsd, 0.5);
    assert.ok(!JSON.stringify(data).includes('RAW USER INPUT'));
    assert.ok((await fs.readFile(path.join(dir, 'usage.jsonl'), 'utf8')).endsWith('\n'));
    // the usage page is a static file like the others
    assert.equal((await fetch(base + '/usage.html')).status, 200);
    assert.equal((await fetch(base + '/usage.js')).status, 200);
    // the shared projection never exposes usage
    const pub = JSON.stringify(await (await fetch(base + '/api/result/' + RID)).json());
    assert.ok(!/usage|costUsd|cacheRead|tokens/i.test(pub), pub);
  });
});

test('server: X-Forwarded-For is honoured from a loopback peer (the proxy); counters are per forwarded client', async () => {
  await withServer(async ({ base }) => {
    const hit = async (xff) => (await fetch(base + '/api/preview?r=zzz&i=0', { headers: { 'X-Forwarded-For': xff } })).status;
    for (let i = 0; i < 60; i++) assert.equal(await hit('203.0.113.7'), 400);
    assert.equal(await hit('203.0.113.7'), 429);       // 61st request of that client in the window
    assert.equal(await hit('203.0.113.8'), 400);       // another forwarded client is unaffected
  });
});

test('server: public mode has no login; search and job routes are open, history and usage are not served', async () => {
  // APP_PASSWORD is set on purpose: PUBLIC=1 must ignore it. SHARE_RESULTS=0 is overridden (a visitor opens their own result).
  await withServer(async ({ base, dir }) => {
    const sess = await (await fetch(base + '/api/session')).json();
    assert.deepEqual(sess, { authRequired: false, authed: false, open: true, share: true });
    assert.equal((await login(base, TEST_PW)).status, 404);
    for (const p of ['/api/history', '/api/usage']) assert.equal((await fetch(base + p)).status, 401, p);
    for (const p of ['/usage.html', '/usage.js', '/usage%2Ehtml', '/x/../usage.js']) assert.equal((await fetch(base + p)).status, 404, p);
    assert.equal((await fetch(base + '/')).status, 200);
    assert.equal((await fetch(base + '/healthz')).status, 200);
    // job routes answer without a login (404 = unknown job, not 401)
    assert.equal((await fetch(base + '/api/job/' + 'c'.repeat(32))).status, 404);
    // results: always the public projection
    const pub = JSON.stringify(await (await fetch(base + '/api/result/' + RID)).json());
    assert.ok(!pub.includes('RAW USER INPUT') && !pub.includes('costUsd'), pub);
    assert.equal((await fetch(base + '/api/preview?id=42')).status, 401);   // raw Deezer ids stay closed
    // a search is accepted without a login; SF_DAILY_LIMIT=0 turns it into a cache-only job that takes no slot
    const r = await fetch(base + '/api/search', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ q: 'Zzyzx Qq - Nothing Here' }) });
    assert.equal(r.status, 202);
    const { jobId } = await r.json();
    assert.match(jobId, /^[0-9a-f]{32}$/);
    assert.equal((await fetch(base + '/api/job/' + jobId)).status, 200);
    await new Promise((res) => setTimeout(res, 200));
    const q = JSON.parse(await fs.readFile(path.join(dir, 'quota.json'), 'utf8').catch(() => '{"used":0}'));
    assert.equal(q.used || 0, 0);
  }, { PUBLIC: '1', SHARE_RESULTS: '0', SF_DAILY_LIMIT: '0', CLAUDE_BIN: path.join(os.tmpdir(), 'no-such-claude') });
});

// node:http, because fetch may not send a custom Host header.
const statusWithHost = (base, p, host) => new Promise((resolve, reject) => {
  const u = new URL(base + p);
  require('node:http').get({ hostname: u.hostname, port: u.port, path: u.pathname, headers: { Host: host } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
});
test('server: public mode accepts the proxy\'s Host header; local mode (no password) still refuses it', async () => {
  await withServer(async ({ base }) => {
    assert.equal(await statusWithHost(base, '/api/session', 'tools.ziroo.net'), 200);
  }, { PUBLIC: '1', APP_PASSWORD: '' });
  await withServer(async ({ base }) => {
    assert.equal(await statusWithHost(base, '/api/session', 'tools.ziroo.net'), 403);
    assert.equal(await statusWithHost(base, '/api/session', 'localhost'), 200);
  }, { APP_PASSWORD: '' });
});
