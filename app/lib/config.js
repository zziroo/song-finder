'use strict';
const path = require('node:path');

const int = (v, def, min, max) => { const n = Number.parseInt(v, 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def; };
const model = (v) => (/^[A-Za-z0-9._\[\]-]{1,64}$/.test(v || '') ? v : 'sonnet');

// Path prefix the app is published under (e.g. "/song-finder"). The frontend only uses relative URLs,
// so the prefix matters for two things: the session cookie's Path and requests that arrive unstripped.
function basePath(v) {
  const s = String(v || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  if (!/^(\/[A-Za-z0-9._~-]+)+$/.test(s)) throw new Error('BASE_PATH geçersiz: "/song-finder" gibi olmalı');
  return s;
}

const MIN_PASSWORD = 16;
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];   // `claude --help`: --effort <level>

function load(env = process.env) {
  // PUBLIC=1: anyone may search, within the daily caps (lib/quota.js); there is no login, APP_PASSWORD is ignored.
  const PUBLIC = env.PUBLIC === '1';
  const APP_PASSWORD = PUBLIC ? '' : (env.APP_PASSWORD || '');
  // The global login brake never blocks a correct password (so guessing floods cannot lock the owner out),
  // which makes the password's own entropy the defence against distributed guessing.
  if (APP_PASSWORD && APP_PASSWORD.length < MIN_PASSWORD) {
    throw new Error('APP_PASSWORD en az ' + MIN_PASSWORD + ' karakter olmalı (şu an ' + APP_PASSWORD.length + '). Dağıtık parola denemelerine karşı asıl koruma parolanın uzunluğudur. '
      + 'Rastgele bir parola üretmek için: node -e "console.log(require(\'crypto\').randomBytes(18).toString(\'base64url\'))"');
  }
  return {
    PORT: int(env.PORT, 8080, 1, 65535),
    // Without a password (and not public) the server is reachable from this machine only.
    HOST: APP_PASSWORD || PUBLIC ? (env.HOST || '0.0.0.0') : '127.0.0.1',
    APP_PASSWORD,
    PUBLIC,
    PASSWORD_IGNORED: PUBLIC && !!env.APP_PASSWORD,
    // Public mode: paid searches per calendar day (Europe/Istanbul), all visitors together and per client address.
    DAILY_LIMIT: int(env.SF_DAILY_LIMIT, 10, 0, 1000),
    IP_DAILY_LIMIT: int(env.SF_IP_DAILY_LIMIT, 3, 0, 1000),
    BASE_PATH: basePath(env.BASE_PATH),
    DATA_DIR: path.resolve(env.DATA_DIR || './data'),
    // A public visitor must be able to open the result of their own search, so sharing is always on there.
    SHARE_RESULTS: PUBLIC || env.SHARE_RESULTS !== '0',
    COOKIE_SECURE: env.COOKIE_SECURE === '1',
    LASTFM_API_KEY: /^[A-Za-z0-9]{16,64}$/.test(env.LASTFM_API_KEY || '') ? env.LASTFM_API_KEY : '',
    CLAUDE_BIN: env.CLAUDE_BIN || 'claude',
    MODEL_RESEARCH: model(env.SF_MODEL_RESEARCH),
    MODEL_CHARACTER: model(env.SF_MODEL_CHARACTER || env.SF_MODEL_RESEARCH),
    MODEL_RANK: model(env.SF_MODEL_RANK),
    TIMEOUT_RESEARCH_MS: int(env.SF_TIMEOUT_RESEARCH_S, 300, 30, 900) * 1000,
    TIMEOUT_RANK_MS: int(env.SF_TIMEOUT_RANK_S, 180, 30, 600) * 1000,
    RESULT_COUNT: int(env.SF_RESULT_COUNT, 25, 5, 40),   // size of the main ("Keşifler") list; reserves and the known section come on top
    EFFORT: EFFORTS.includes(env.SF_EFFORT) ? env.SF_EFFORT : '',   // passed to the CLI as --effort when set
    MAX_QUEUE: 3,
    // Measured audio similarity (CLAP embeddings of 30 s previews). Optional: the search works without it.
    AUDIO_SIM: env.AUDIO_SIM !== '0',
    AUDIO_MODEL_DIR: path.resolve(env.AUDIO_MODEL_DIR || path.join(__dirname, '..', 'models')),
    AUDIO_CONCURRENCY: int(env.AUDIO_CONCURRENCY, 1, 1, 4),      // previews in flight (download + decode); inference is serial
    AUDIO_THREADS: int(env.AUDIO_THREADS, 1, 1, 8),              // CPU threads for inference
    // Embeddings computed per search, the seed included (cache hits are free). This is what a search costs in time:
    // 70 x ~2.8 s on the 1-CPU production box is about 3.3 minutes of measuring, much of it while the character worker runs.
    AUDIO_MAX_TRACKS: int(env.AUDIO_MAX_TRACKS, 70, 10, 400),
    AUDIO_TIME_BUDGET_MS: int(env.AUDIO_TIME_BUDGET_S, 240, 30, 1800) * 1000,
    FFMPEG_BIN: env.FFMPEG_BIN || 'ffmpeg',
  };
}

module.exports = { load, basePath, MIN_PASSWORD, EFFORTS };
