'use strict';
// Child process of lib/audio.js. Protocol: one JSON object per line.
//   stdin : {id, url}                       url = 30 s preview on an allowlisted Deezer / iTunes host
//   stdout: {t:'ready'} | {t:'fatal', error} | {t:'res', id, ok, vec?: base64 float32[512], error?, expired?}
// The model is read from a local directory only (nothing is downloaded at runtime). Audio is decoded by ffmpeg,
// which only ever sees bytes on stdin with a forced demuxer and the "pipe" protocol: never a URL or a file name.
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const { previewAudioUrl } = require('./catalog');
const { MODEL_ID, DIM } = require('./audio');

const RATE = 48000;                       // CLAP's sampling rate
const WINDOW = 10 * RATE;                 // the model sees 10 s at a time
const WINDOWS = 3;                        // evenly spread over the excerpt, embeddings mean-pooled
const MAX_SECONDS = 31;
const MAX_DOWNLOAD = 3 * 1024 * 1024;     // Deezer mp3 previews are ~0.5 MB, iTunes m4a ~1 MB
const DOWNLOAD_TIMEOUT_MS = 15000;
const FFMPEG_TIMEOUT_MS = 20000;
const FFMPEG = process.env.SF_FFMPEG || 'ffmpeg';

const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');

async function download(url) {
  const safe = previewAudioUrl(url);
  if (!safe) throw new Error('izin verilmeyen önizleme adresi');
  const res = await fetch(safe, { redirect: 'error', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!res.ok) { res.body && res.body.cancel().catch(() => {}); const e = new Error('HTTP ' + res.status); e.expired = res.status === 403 || res.status === 404 || res.status === 410; throw e; }
  if (Number(res.headers.get('content-length')) > MAX_DOWNLOAD) { res.body.cancel().catch(() => {}); throw new Error('önizleme çok büyük'); }
  const reader = res.body.getReader();
  const chunks = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_DOWNLOAD) { reader.cancel().catch(() => {}); throw new Error('önizleme çok büyük'); }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

// Only plain MP3 and MP4/M4A are accepted; the demuxer is forced so ffmpeg never probes playlist-like formats.
function sniff(buf) {
  if (buf.length < 4096) return null;
  if (buf.subarray(0, 3).toString('latin1') === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) return 'mp3';
  if (buf.subarray(4, 8).toString('latin1') === 'ftyp') return 'mov';
  return null;
}

function decode(buf, format) {
  return new Promise((resolve, reject) => {
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-protocol_whitelist', 'pipe', '-f', format, '-i', 'pipe:0',
      '-map', '0:a:0', '-vn', '-sn', '-dn', '-ac', '1', '-ar', String(RATE), '-t', String(MAX_SECONDS), '-f', 'f32le', 'pipe:1'];
    let ff;
    try { ff = spawn(FFMPEG, args, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }); } catch (e) { reject(new Error('ffmpeg başlatılamadı')); return; }
    const out = []; let size = 0, done = false;
    const cap = (MAX_SECONDS + 1) * RATE * 4;
    const finish = (err, val) => { if (done) return; done = true; clearTimeout(timer); if (err) { try { ff.kill('SIGKILL'); } catch { /* gone */ } reject(err); } else resolve(val); };
    const timer = setTimeout(() => finish(new Error('ffmpeg zaman aşımı')), FFMPEG_TIMEOUT_MS);
    ff.stdout.on('data', (c) => { size += c.length; if (size > cap) finish(new Error('ses çok uzun')); else out.push(c); });
    ff.on('error', (e) => { const err = new Error('ffmpeg çalıştırılamadı'); err.fatal = e && e.code === 'ENOENT'; finish(err); });
    ff.on('close', (code) => {
      if (code !== 0) return finish(new Error('ffmpeg hata kodu ' + code));
      const b = Buffer.concat(out);
      const pcm = new Float32Array(Math.floor(b.length / 4));
      for (let i = 0; i < pcm.length; i++) pcm[i] = b.readFloatLE(i * 4);
      finish(null, pcm);
    });
    ff.stdin.on('error', () => { /* ffmpeg stopped reading early; the close handler decides */ });
    ff.stdin.end(buf);
  });
}

let processor = null, model = null;
async function load() {
  const T = require('@huggingface/transformers');
  T.env.allowRemoteModels = false;        // runtime never downloads
  T.env.allowLocalModels = true;
  T.env.localModelPath = process.env.SF_AUDIO_MODEL_DIR;
  T.env.useFSCache = false;               // read-only filesystem friendly
  T.env.useBrowserCache = false;
  const threads = Math.min(8, Math.max(1, Number.parseInt(process.env.SF_AUDIO_THREADS, 10) || 1));
  processor = await T.AutoProcessor.from_pretrained(MODEL_ID, { local_files_only: true });
  model = await T.ClapAudioModelWithProjection.from_pretrained(MODEL_ID, {
    dtype: 'q8', local_files_only: true, session_options: { intraOpNumThreads: threads, interOpNumThreads: 1 },
  });
}

function unit(v) {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  n = Math.sqrt(n);
  if (!(n > 0) || !Number.isFinite(n)) throw new Error('geçersiz gömme');
  return Float32Array.from(v, (x) => x / n);
}
async function embedPcm(pcm) {
  if (pcm.length < 5 * RATE) throw new Error('önizleme çok kısa');
  let energy = 0;
  for (let i = 0; i < pcm.length; i += 16) energy += pcm[i] * pcm[i];
  if (!(energy / (pcm.length / 16) > 1e-8)) throw new Error('önizleme sessiz');
  const starts = pcm.length <= WINDOW ? [0] : Array.from({ length: WINDOWS }, (_, i) => Math.round(i * (pcm.length - WINDOW) / (WINDOWS - 1)));
  const mean = new Float32Array(DIM);
  for (const s of starts) {
    const inputs = await processor(pcm.subarray(s, Math.min(pcm.length, s + WINDOW)));
    const { audio_embeds } = await model(inputs);
    if (!audio_embeds || audio_embeds.data.length !== DIM) throw new Error('beklenmeyen model çıktısı');
    const u = unit(audio_embeds.data);
    for (let i = 0; i < DIM; i++) mean[i] += u[i];
  }
  return unit(mean);
}

// Inference is serialised; downloads and decoding of concurrent jobs may overlap.
let chain = Promise.resolve();
async function handle(job) {
  try {
    if (!job || !Number.isSafeInteger(job.id) || typeof job.url !== 'string') return;
    const buf = await download(job.url);
    const format = sniff(buf);
    if (!format) throw new Error('tanınmayan ses biçimi');
    const pcm = await decode(buf, format);
    const run = chain.then(() => embedPcm(pcm));
    chain = run.catch(() => {});
    const vec = await run;
    send({ t: 'res', id: job.id, ok: true, vec: Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength).toString('base64') });
  } catch (e) {
    if (e && e.fatal) { send({ t: 'fatal', error: 'ffmpeg bulunamadı' }); process.exit(1); }
    send({ t: 'res', id: job && job.id, ok: false, error: String((e && e.message) || 'hata').slice(0, 120), expired: !!(e && e.expired) });
  }
}

async function main() {
  try { await load(); } catch (e) { send({ t: 'fatal', error: 'model yüklenemedi: ' + String((e && e.message) || e).slice(0, 160) }); process.exit(1); }
  send({ t: 'ready' });
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (line.length > 2000) return;
    let job; try { job = JSON.parse(line); } catch { return; }
    handle(job);
  });
  rl.on('close', () => process.exit(0));   // parent closed the pipe (search finished or server stopped)
}
if (require.main === module) main();

module.exports = { sniff, download, decode };
