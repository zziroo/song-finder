'use strict';
// Results on disk: <DATA_DIR>/results/<id>.json plus a small index for history and the seed cache.
// File names are built only from ids generated here (32 hex chars) and re-validated on every read.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const ID_RE = /^[0-9a-f]{32}$/;
const MAX_INDEX = 2000;
const newId = () => crypto.randomBytes(16).toString('hex');   // 128-bit random

// What a reader without a login gets: exactly what the result page renders. No raw input, cache key, token usage / cost,
// unverified candidates, source failure notes, catalogue ids beyond what the page links, or other internals.
const pickKeys = (o, keys) => { const out = {}; if (o && typeof o === 'object') for (const k of keys) if (o[k] !== undefined) out[k] = o[k]; return out; };
function publicResult(r) {
  if (!r || typeof r !== 'object') return r;
  const st = r.stats || {}, c = st.candidates || {}, au = st.audio || {};
  const sources = {};
  for (const [k, v] of Object.entries(st.sources || {})) sources[k] = { status: v && v.status };
  return {
    id: r.id, version: r.version, createdAt: r.createdAt,
    seed: pickKeys(r.seed, ['title', 'artist', 'artists', 'album', 'year', 'bpm', 'duration', 'cover', 'deezerId', 'appleUrl', 'previewUrl']),
    profile: r.profile || null,
    results: (Array.isArray(r.results) ? r.results : []).map((x) => ({
      ...pickKeys(x, ['rank', 'title', 'artist', 'album', 'cover', 'deezerId', 'appleUrl', 'previewUrl', 'why', 'tags', 'audio', 'section', 'tier']),
      // The popularity slider and the tier tag need the raw signal too (public catalogue numbers). Absent on old results.
      ...(x.popularity && typeof x.popularity === 'object' ? { popularity: pickKeys(x.popularity, ['rank', 'fans']) } : {}),
      sources: (Array.isArray(x.sources) ? x.sources : []).map((src) => pickKeys(src, ['type', 'name', 'url', 'why', 'evidence'])),
    })),
    stats: {
      elapsedMs: st.elapsedMs, rankFallback: !!st.rankFallback, sources,
      ...(typeof st.notice === 'string' && st.notice ? { notice: st.notice.slice(0, 300) } : {}),
      candidates: pickKeys(c, ['raw', 'verified', 'pool']),
      audio: pickKeys(au, ['status', 'measured']),
    },
  };
}

// Write through a temp file and rename, so a crash never leaves a half-written file.
async function writeAtomic(file, text) {
  const tmp = file + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  try {
    await fs.writeFile(tmp, text, { mode: 0o600 });
    await fs.rename(tmp, file);
  } catch (e) { fs.rm(tmp, { force: true }).catch(() => {}); throw e; }
}
// Atomic writes to one file, one at a time and in call order (the last call wins).
class SerialWriter {
  constructor(file) { this.file = file; this.chain = Promise.resolve(); }
  write(text) {
    const p = this.chain.then(() => writeAtomic(this.file, text));
    this.chain = p.catch(() => {});
    return p;
  }
}

class Store {
  constructor(dir) {
    this.dir = dir;
    this.resultsDir = path.join(dir, 'results');
    this.indexFile = path.join(dir, 'index.json');
    this.index = [];
    this.chain = Promise.resolve();
  }
  async init() {
    await fs.mkdir(this.resultsDir, { recursive: true });
    try {
      const raw = JSON.parse(await fs.readFile(this.indexFile, 'utf8'));
      if (Array.isArray(raw)) this.index = raw.filter((e) => e && ID_RE.test(e.id) && typeof e.key === 'string');
    } catch { this.index = []; }
  }
  writeAtomic(file, text) { return writeAtomic(file, text); }
  file(id) {
    if (!ID_RE.test(id)) throw new Error('geçersiz id');
    return path.join(this.resultsDir, id + '.json');
  }
  // Serialised so concurrent saves cannot interleave index writes.
  save(result) {
    const run = async () => {
      const id = newId();
      const full = { id, ...result };
      await this.writeAtomic(this.file(id), JSON.stringify(full));
      this.index.unshift({
        // cache: false = a degraded result (lib/popularity.popularityDegraded): listed in the history, never reused for the seed
        id, key: result.cache === false ? '' : result.key, createdAt: result.createdAt, title: result.seed.title, artist: result.seed.artist,
        // songs of the default list (v3 results also store the "known" section and reserves for the popularity slider)
        cover: result.seed.cover || null, count: result.results.filter((x) => !x.section || x.section === 'main').length,
      });
      if (this.index.length > MAX_INDEX) this.index.length = MAX_INDEX;
      await this.writeAtomic(this.indexFile, JSON.stringify(this.index));
      return full;
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p;
  }
  async get(id) {
    if (!ID_RE.test(id)) return null;
    try { return JSON.parse(await fs.readFile(this.file(id), 'utf8')); } catch { return null; }
  }
  findByKey(key) { const e = key ? this.index.find((x) => x.key === key) : null; return e ? e.id : null; }
  history(limit = 100) { return this.index.slice(0, limit).map(({ key, ...rest }) => rest); }
}

module.exports = { Store, ID_RE, newId, publicResult, writeAtomic, SerialWriter };
