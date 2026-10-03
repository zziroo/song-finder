'use strict';
// Build-time / one-off download of the CLAP audio model into ./models (never called by the server).
// Files are pinned to one Hugging Face revision and verified by SHA-256 before they are put in place.
//   node scripts/fetch-model.js [targetDir]
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { Readable } = require('node:stream');

const MODEL_ID = 'Xenova/larger_clap_music_and_speech';
const REVISION = 'e9fd5ac1dbf3280936a7fc3ec8a020453ff184db';
const FILES = {
  'config.json': '82a388031546d4dd20069ed73a39990baf033fa5f3b057386bc05ed09ece3322',
  'preprocessor_config.json': '9739f58296aa6f9ac18008fd0150fb2649bc554985fbde86d0a4041c882ac753',
  'onnx/audio_model_quantized.onnx': '021dd4fb962b4ed20cc3a6730b09e0ccf9f9c49931047032118a3b64828513a6',   // 78 MB
};

const sha256 = (file) => new Promise((resolve, reject) => {
  const h = crypto.createHash('sha256');
  fs.createReadStream(file).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
});

async function main() {
  const root = path.resolve(process.argv[2] || path.join(__dirname, '..', 'models'));
  for (const [name, want] of Object.entries(FILES)) {
    const dest = path.join(root, ...MODEL_ID.split('/'), ...name.split('/'));
    if (fs.existsSync(dest) && await sha256(dest) === want) { console.log('ok (already present):', name); continue; }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const url = 'https://huggingface.co/' + MODEL_ID + '/resolve/' + REVISION + '/' + name;
    console.log('downloading', url);
    const res = await fetch(url, { signal: AbortSignal.timeout(10 * 60 * 1000) });
    if (!res.ok) throw new Error('HTTP ' + res.status + ' for ' + name);
    const tmp = dest + '.part';
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
    const got = await sha256(tmp);
    if (got !== want) { fs.rmSync(tmp, { force: true }); throw new Error('checksum mismatch for ' + name + ': ' + got); }
    fs.renameSync(tmp, dest);
    console.log('ok:', name);
  }
  console.log('model ready in', root);
}
main().catch((e) => { console.error('fetch-model failed:', e.message); process.exit(1); });
