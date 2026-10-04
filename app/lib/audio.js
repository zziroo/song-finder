'use strict';
// Measured audio similarity: CLAP embeddings of 30 s previews (seed vs candidate), cosine similarity.
// This file is the parent side: on-disk embedding cache, budget, and a single low-priority child process
// (audio-worker.js) that owns the model, ffmpeg and the preview downloads. Everything here is optional:
// when the model, the npm package or ffmpeg is missing the session reports "unavailable" and the search goes on.
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { previewAudioUrl, deezerPreview } = require('./catalog');

const MODEL_ID = 'Xenova/larger_clap_music_and_speech';   // ONNX export of laion/larger_clap_music_and_speech (Apache-2.0)
const MODEL_FILES = ['config.json', 'preprocessor_config.json', 'onnx/audio_model_quantized.onnx'];
// Cache namespace: change it whenever the model, its quantisation or the windowing changes.
const CACHE_TAG = 'clap-lms-q8-w3';
const DIM = 512;
const READY_TIMEOUT_MS = 120 * 1000;
const JOB_TIMEOUT_MS = 60 * 1000;
const HARD_FACTOR = 2;           // overall upper bound on the time budget, as a multiple of AUDIO_TIME_BUDGET_MS
const POOL_PRIORITY = 2;         // jobs at this priority or later are raw-pool tracks

// Catalogue track id -> cache key (digits only, so it is safe as a file name).
function trackKey(canon) {
  if (canon && Number.isSafeInteger(canon.deezerId) && canon.deezerId > 0) return 'dz' + canon.deezerId;
  if (canon && Number.isSafeInteger(canon.appleId) && canon.appleId > 0) return 'it' + canon.appleId;
  return null;
}
const KEY_RE = /^(?:dz|it)\d{1,20}$/;

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return null;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  const d = Math.sqrt(na * nb);
  return d > 0 ? dot / d : null;
}
const round3 = (x) => Math.round(x * 1000) / 1000;

function modelPresent(dir) {
  try { return MODEL_FILES.every((f) => fsSync.statSync(path.join(dir, ...MODEL_ID.split('/'), ...f.split('/'))).isFile()); } catch { return false; }
}
function packagePresent() {
  try { require.resolve('@huggingface/transformers'); return true; } catch { return false; }
}

// Only what the child (node + onnxruntime + ffmpeg) needs: no app secrets, no Claude variables.
function workerEnv(cfg, src = process.env) {
  const out = {};
  for (const k of Object.keys(src)) if (/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|HOME|USERPROFILE|LANG|LC_ALL)$/i.test(k)) out[k] = src[k];
  out.SF_AUDIO_MODEL_DIR = cfg.AUDIO_MODEL_DIR;
  out.SF_AUDIO_THREADS = String(cfg.AUDIO_THREADS);
  out.SF_FFMPEG = cfg.FFMPEG_BIN;
  return out;
}

class EmbeddingCache {
  constructor(dataDir) { this.dir = path.join(dataDir, 'audio-cache', CACHE_TAG); }
  file(key) {
    if (!KEY_RE.test(key)) throw new Error('geçersiz önbellek anahtarı');
    return path.join(this.dir, key.slice(-2).replace(/\D/g, '0').padStart(2, '0'), key + '.f32');
  }
  async get(key) {
    try {
      const b = await fs.readFile(this.file(key));
      if (b.length !== DIM * 4) return null;
      const v = new Float32Array(DIM);
      for (let i = 0; i < DIM; i++) v[i] = b.readFloatLE(i * 4);
      if (!v.every(Number.isFinite)) return null;   // NaN / Infinity from a damaged file: a miss, recomputed
      return v;
    } catch { return null; }
  }
  async put(key, vec) {
    const f = this.file(key);
    const b = Buffer.alloc(DIM * 4);
    for (let i = 0; i < DIM; i++) b.writeFloatLE(vec[i], i * 4);
    await fs.mkdir(path.dirname(f), { recursive: true });
    const tmp = f + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    await fs.writeFile(tmp, b, { mode: 0o600 });
    await fs.rename(tmp, f);
  }
}

/**
 * One search = one session. embed() resolves to a Float32Array or null (never rejects).
 * Budget: at most cfg.AUDIO_MAX_TRACKS computed embeddings (cache hits are free) and cfg.AUDIO_TIME_BUDGET_MS of wall time.
 * The time budget restarts when the verified-candidate phase begins (beginPhase), but never past HARD_FACTOR x the budget
 * from session creation. Raw-pool jobs (priority >= 2) may additionally be capped (poolLimit) so that the seed and the
 * source-backed candidates always find budget left.
 */
class AudioSession {
  // `spawnWorker`, `available` and `fetchPreview` exist for tests (a fake worker, no model on disk, no network).
  constructor(cfg, { spawnWorker, available, fetchPreview } = {}) {
    this.cfg = cfg;
    this.cache = new EmbeddingCache(cfg.DATA_DIR);
    this.spawnWorker = spawnWorker || defaultSpawn;
    this.fetchPreview = fetchPreview || deezerPreview;
    this.reason = !cfg.AUDIO_SIM ? 'AUDIO_SIM=0' : available === true ? '' : !packagePresent() ? 'npm paketi kurulu değil (npm ci)' : !modelPresent(cfg.AUDIO_MODEL_DIR) ? 'model dosyaları yok (npm run fetch-model)' : '';
    this.enabled = !this.reason;
    this.stats = { embedded: 0, cached: 0, failed: 0, skipped: 0, workMs: 0 };
    this.started = 0;              // jobs handed to the worker (counts against the budget)
    this.deadline = Date.now() + cfg.AUDIO_TIME_BUDGET_MS;
    this.hardDeadline = Date.now() + cfg.AUDIO_TIME_BUDGET_MS * HARD_FACTOR;
    this.poolLimit = Infinity;     // max jobs the raw pool (priority >= 2) may start
    this.poolStarted = 0;
    this.child = null; this.ready = null; this.dead = false;
    this.queue = []; this.inflight = new Map(); this.nextId = 1; this.buf = '';
    this.memo = new Map();         // key -> Promise<Float32Array|null> (one embedding per track per search)
  }

  // A new phase (the verified candidates) gets a fresh time budget, bounded by the hard deadline.
  beginPhase(now = Date.now()) { this.deadline = Math.min(now + this.cfg.AUDIO_TIME_BUDGET_MS, this.hardDeadline); }

  // track: {key, preview?: url, deezerId?: number}; lower `priority` runs first.
  embed(track, priority = 1) {
    if (this.closed || !this.enabled || !track || !track.key || !KEY_RE.test(track.key)) return Promise.resolve(null);
    let p = this.memo.get(track.key);
    if (!p) { p = this._embed(track, priority).catch(() => null); this.memo.set(track.key, p); }
    return p;
  }
  // True when embed() for this track costs nothing: already asked for in this search, or on disk. A disk hit is counted
  // and remembered here, so the pipeline can plan its budget around what really has to be computed.
  async has(track) {
    if (this.closed || !this.enabled || !track || !track.key || !KEY_RE.test(track.key)) return false;
    if (this.memo.has(track.key)) return true;
    const hit = await this.cache.get(track.key);
    if (!hit || this.memo.has(track.key)) return this.memo.has(track.key);
    this.stats.cached++;
    this.memo.set(track.key, Promise.resolve(hit));
    return true;
  }
  async _embed(track, priority) {
    const hit = await this.cache.get(track.key);
    if (hit) { this.stats.cached++; return hit; }
    let vec = await this._job(track, previewAudioUrl(track.preview), priority);
    if (vec === 'retry' && track.deezerId) {
      // Signed Deezer URLs expire: ask for a fresh one once. The retry is the same track, so it does not count again.
      const fresh = previewAudioUrl(await this.fetchPreview(track.deezerId).catch(() => null));
      vec = fresh ? await this._job(track, fresh, priority, true) : null;
    }
    if (!(vec instanceof Float32Array)) { this.stats.failed++; return null; }
    this.stats.embedded++;
    await this.cache.put(track.key, vec).catch((e) => console.error('audio cache write failed:', e.message));
    return vec;
  }
  // `retry`: a second job for a track that already counted against the budget (expired preview URL).
  async _job(track, url, priority, retry = false) {
    if (!url) {
      if (!track.deezerId) return null;
      url = previewAudioUrl(await this.fetchPreview(track.deezerId).catch(() => null));
      if (!url) return null;
    }
    const isPool = priority >= POOL_PRIORITY;
    if (this.dead || Date.now() > this.deadline) { this.stats.skipped++; return null; }
    if (!retry) {
      if (this.started >= this.cfg.AUDIO_MAX_TRACKS || (isPool && this.poolStarted >= this.poolLimit)) { this.stats.skipped++; return null; }
      this.started++;
      if (isPool) this.poolStarted++;
    }
    return new Promise((resolve) => {
      this.queue.push({ id: this.nextId++, url, priority, resolve });
      this.queue.sort((a, b) => a.priority - b.priority || a.id - b.id);
      this._pump();
    });
  }

  _start() {
    if (this.closed) return Promise.resolve(false);   // never spawn a child nobody will kill
    if (this.ready) return this.ready;
    this.ready = new Promise((resolve) => {
      let child;
      try { child = this.spawnWorker(this.cfg); } catch (e) { this._die('ses işçisi başlatılamadı: ' + e.message); return resolve(false); }
      this.child = child;
      const timer = setTimeout(() => { this._die('ses modeli zamanında yüklenemedi'); resolve(false); }, READY_TIMEOUT_MS);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        this.buf += chunk;
        if (this.buf.length > 4 * 1024 * 1024) { this._die('ses işçisi çıktısı çok büyük'); return; }
        let i;
        while ((i = this.buf.indexOf('\n')) >= 0) {
          const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
          let m; try { m = JSON.parse(line); } catch { continue; }
          if (!m || typeof m !== 'object') continue;
          if (m.t === 'ready') { clearTimeout(timer); resolve(true); }
          else if (m.t === 'fatal') { clearTimeout(timer); this._die(String(m.error || 'ses işçisi hatası').slice(0, 200)); resolve(false); }
          else if (m.t === 'res') this._onResult(m);
        }
      });
      let err = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (c) => { if (err.length < 2000) err += c; });
      child.on('error', (e) => { clearTimeout(timer); this._die('ses işçisi çalıştırılamadı: ' + e.message); resolve(false); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (!this.closed) this._die('ses işçisi kapandı (kod ' + code + ')' + (err ? ': ' + err.trim().slice(-200) : ''));
        resolve(false);
      });
      child.stdin.on('error', () => { /* child gone; the close handler reports it */ });
    });
    return this.ready;
  }
  _die(reason) {
    if (this.dead) return;
    this.dead = true; this.reason = this.reason || reason;
    if (!this.closed) console.error('audio:', reason);
    for (const j of this.inflight.values()) { clearTimeout(j.timer); j.resolve(null); }
    this.inflight.clear();
    for (const j of this.queue.splice(0)) j.resolve(null);
    this._kill();
  }
  _kill() {
    const c = this.child;
    if (c && c.exitCode === null) { try { c.stdin.end(); } catch { /* gone */ } try { c.kill(); } catch { /* gone */ } }
  }
  async _pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      if (!(await this._start())) return;
      while (!this.dead && this.queue.length && this.inflight.size < this.cfg.AUDIO_CONCURRENCY) {
        const job = this.queue.shift();
        if (Date.now() > this.deadline) { this.stats.skipped++; job.resolve(null); continue; }
        job.t0 = Date.now();
        job.timer = setTimeout(() => { this.inflight.delete(job.id); job.resolve(null); this._pump(); }, JOB_TIMEOUT_MS);
        this.inflight.set(job.id, job);
        this.child.stdin.write(JSON.stringify({ id: job.id, url: job.url }) + '\n');
      }
    } finally { this.pumping = false; }
  }
  _onResult(m) {
    const job = this.inflight.get(m.id);
    if (!job) return;
    this.inflight.delete(m.id); clearTimeout(job.timer);
    this.stats.workMs += Date.now() - job.t0;
    let out = null;
    if (m.ok && typeof m.vec === 'string') {
      const b = Buffer.from(m.vec, 'base64');
      if (b.length === DIM * 4) {
        out = new Float32Array(DIM);
        for (let i = 0; i < DIM; i++) out[i] = b.readFloatLE(i * 4);
        if (!out.every(Number.isFinite)) out = null;
      }
    } else if (m.expired) out = 'retry';
    job.resolve(out);
    this._pump();
  }
  close() {
    this.closed = true; this.dead = true;
    for (const j of this.queue.splice(0)) j.resolve(null);
    for (const j of this.inflight.values()) { clearTimeout(j.timer); j.resolve(null); }
    this.inflight.clear();
    this._kill();
  }
  summary() {
    const s = this.stats;
    return {
      status: !this.enabled ? 'off' : this.dead && !this.closed && !s.embedded && !s.cached ? 'failed' : 'ok',
      note: this.reason || '', model: MODEL_ID, embedded: s.embedded, cached: s.cached, failed: s.failed, skipped: s.skipped,
      msPerTrack: s.embedded ? Math.round(s.workMs / s.embedded) : null,
    };
  }
}

function defaultSpawn(cfg) {
  const child = spawn(process.execPath, [path.join(__dirname, 'audio-worker.js')], {
    env: workerEnv(cfg), shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  // The box is shared with latency-sensitive services: analysis runs at low CPU priority.
  try { if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not permitted: keep default */ }
  return child;
}

module.exports = { AudioSession, EmbeddingCache, trackKey, cosine, round3, workerEnv, modelPresent, MODEL_ID, MODEL_FILES, CACHE_TAG, DIM };
