'use strict';
// Owner-only usage log: one JSON line per search that really ran the pipeline (cache hits are not logged), appended to
// <DATA_DIR>/usage.jsonl. Notional costs come from the CLI; the subscription limits are what is actually drawn on.
const fs = require('node:fs/promises');
const path = require('node:path');
const { writeAtomic, ID_RE } = require('./store');

const MAX_ENTRIES = 500;                 // entries served by read()
const MAX_READ_BYTES = 4 * 1024 * 1024;  // only the tail of the file is ever read
const MAX_CALLS = 20;
const TZ = 'Europe/Istanbul';            // "today" in the totals is the owner's calendar day
const WORKERS = new Set(['character', 'rank', 'community']);   // 'community' only in entries written before that worker was removed

const num = (v) => (Number.isFinite(v) && v >= 0 ? v : 0);
const str = (v, n) => String(v == null ? '' : v).slice(0, n);

// Generic failure categories only: raw CLI stderr / model text never reach the log.
const REASONS = new Set(['catalog_unreachable', 'no_candidates', 'internal']);
const failureReason = (e) => (e && REASONS.has(e.reason) ? e.reason : 'internal');

function cleanCall(c) {
  return {
    worker: WORKERS.has(c && c.worker) ? c.worker : str(c && c.worker, 20), model: str(c && c.model, 60), ok: !!(c && c.ok),
    input: num(c && c.input), output: num(c && c.output), cacheRead: num(c && c.cacheRead), cacheWrite: num(c && c.cacheWrite),
    costUsd: Math.round(num(c && c.costUsd) * 10000) / 10000, durationMs: Math.round(num(c && c.durationMs)), turns: Math.round(num(c && c.turns)),
  };
}
// Normalises whatever the caller (or a stored line) provides into the log schema; returns null when it is unusable.
function normalizeEntry(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
  const ts = typeof e.ts === 'string' && Number.isFinite(Date.parse(e.ts)) ? e.ts : null;
  if (!ts || !Array.isArray(e.calls)) return null;
  const a = e.audio && typeof e.audio === 'object' ? e.audio : {};
  const opt = (v) => (Number.isFinite(v) && v >= 0 ? v : null);
  return {
    ts, label: str(e.label, 120) || 'Bilinmeyen girdi',
    status: e.status === 'ok' ? 'ok' : 'failed',
    reason: e.status === 'ok' ? null : (REASONS.has(e.reason) ? e.reason : 'internal'),
    resultId: typeof e.resultId === 'string' && ID_RE.test(e.resultId) ? e.resultId : null,
    elapsedMs: Math.round(num(e.elapsedMs)),
    calls: e.calls.slice(0, MAX_CALLS).map(cleanCall),
    audio: { measured: opt(a.measured), embedded: opt(a.embedded), cached: opt(a.cached), msPerTrack: opt(a.msPerTrack) },
    ...(e.backfilled ? { backfilled: true } : {}),
  };
}

// Entry built from an already stored result (the part of the history that predates the log).
function entryFromResult(r) {
  const st = r && r.stats, calls = st && st.usage && st.usage.calls;
  if (!Array.isArray(calls) || !r.seed) return null;
  const au = st.audio || {};
  return normalizeEntry({
    ts: r.createdAt, label: r.seed.artist + ' – ' + r.seed.title, status: 'ok', resultId: r.id, elapsedMs: st.elapsedMs, calls,
    audio: { measured: au.measured, embedded: au.embedded, cached: au.cached, msPerTrack: au.msPerTrack }, backfilled: true,
  });
}

class UsageLog {
  constructor(dir) {
    this.file = path.join(dir, 'usage.jsonl');
    this.dir = dir;
    this.chain = Promise.resolve();
    this.checkedTail = false;
  }
  // Appends are queued one after another so lines never interleave. Never rejects: the log must not fail a search.
  append(entry) {
    const e = normalizeEntry(entry);
    if (!e) return Promise.resolve(false);
    const run = async () => {
      let prefix = '';
      if (!this.checkedTail) {
        // A crash can leave a partial last line: start on a fresh line so the next entry stays readable.
        try {
          const fh = await fs.open(this.file, 'r');
          try {
            const { size } = await fh.stat();
            if (size > 0) { const b = Buffer.alloc(1); await fh.read(b, 0, 1, size - 1); if (b[0] !== 10) prefix = '\n'; }
          } finally { await fh.close(); }
        } catch { /* no file yet */ }
      }
      await fs.appendFile(this.file, prefix + JSON.stringify(e) + '\n', { mode: 0o600 });
      this.checkedTail = true;
      return true;
    };
    const p = this.chain.then(run, run).catch((err) => { this.checkedTail = false; console.error('usage log append failed:', err && err.message); return false; });
    this.chain = p;
    return p;
  }
  // Newest entries first, at most `limit`; corrupt or partial lines are skipped; only the file's tail is read.
  async read(limit = MAX_ENTRIES) {
    let text = '';
    try {
      const fh = await fs.open(this.file, 'r');
      try {
        const { size } = await fh.stat();
        const len = Math.min(size, MAX_READ_BYTES), start = size - len;
        const buf = Buffer.alloc(len);
        if (len) await fh.read(buf, 0, len, start);
        text = buf.toString('utf8');
        if (start > 0) { const nl = text.indexOf('\n'); text = nl < 0 ? '' : text.slice(nl + 1); }   // first line may be cut off
      } finally { await fh.close(); }
    } catch { return []; }
    const out = [];
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      if (!lines[i].trim()) continue;
      let v = null;
      try { v = normalizeEntry(JSON.parse(lines[i])); } catch { /* corrupt line */ }
      if (v) out.push(v);
    }
    return out;
  }
  // First start only: build the log from the stored results so the history is not empty. Does nothing when the file exists.
  async backfill() {
    try { await fs.access(this.file); return 0; } catch { /* missing: backfill */ }
    let names = [];
    try { names = (await fs.readdir(path.join(this.dir, 'results'))).filter((n) => ID_RE.test(n.replace(/\.json$/, '')) && n.endsWith('.json')); } catch { /* no results yet */ }
    const entries = [];
    for (const n of names) {
      try { const e = entryFromResult(JSON.parse(await fs.readFile(path.join(this.dir, 'results', n), 'utf8'))); if (e) entries.push(e); } catch { /* unreadable result */ }
    }
    entries.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
    await writeAtomic(this.file, entries.map((e) => JSON.stringify(e) + '\n').join(''));
    return entries.length;
  }
}

const dayKey = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
function sumOf(entries) {
  const t = { searches: entries.length, failed: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, costUsd: 0, durationMs: 0 };
  for (const e of entries) {
    if (e.status !== 'ok') t.failed++;
    for (const c of e.calls) { for (const k of ['input', 'output', 'cacheRead', 'cacheWrite']) t.tokens[k] += c[k]; t.costUsd += c.costUsd; }
    t.durationMs += e.elapsedMs;
  }
  t.tokens.total = t.tokens.input + t.tokens.output + t.tokens.cacheRead + t.tokens.cacheWrite;
  t.costUsd = Math.round(t.costUsd * 10000) / 10000;
  return t;
}
// Totals for today (calendar day in TZ), the last 7 days (rolling 168 h) and all given entries.
function totals(entries, now = Date.now()) {
  const today = dayKey(now), weekAgo = now - 7 * 24 * 3600 * 1000;
  return {
    today: sumOf(entries.filter((e) => dayKey(Date.parse(e.ts)) === today)),
    last7d: sumOf(entries.filter((e) => { const t = Date.parse(e.ts); return t > weekAgo && t <= now; })),
    all: sumOf(entries),
  };
}

module.exports = { UsageLog, totals, dayKey, normalizeEntry, entryFromResult, failureReason, MAX_ENTRIES, MAX_READ_BYTES };
