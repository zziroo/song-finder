'use strict';
// Public mode (PUBLIC=1): the daily search allowance, counted on the server and kept in <DATA_DIR>/quota.json so a
// restart does not reset it. Two caps per calendar day (Europe/Istanbul, like the usage log): all visitors together and
// per client address. A search takes a slot when it is queued and gives it back when it turned out to cost nothing
// (the song was already cached, or it was never recognised). Over a cap a search still runs, but cache only, in its own
// small lane: a song someone already searched opens for free, any other stops with the code limit_day / limit_ip.
// Client addresses are kept only as hashes salted per day, and only today's.
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { SerialWriter } = require('./store');
const { dayKey } = require('./usage');

const KEEP_DAYS = 120;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const COUNTERS = ['runs', 'cacheHits', 'deniedDay', 'deniedIp'];
const MESSAGES = {
  day: 'Bugünlük aramalar doldu. Yarın tekrar dene.',
  ip: 'Bugünlük arama hakkın doldu. Yarın tekrar dene.',
};

const count = (v) => (Number.isSafeInteger(v) && v > 0 ? v : 0);
const emptyDay = () => ({ runs: 0, cacheHits: 0, deniedDay: 0, deniedIp: 0 });
const freshState = (day, history = {}) => ({ v: 1, day, salt: crypto.randomBytes(16).toString('hex'), used: 0, ips: {}, history });

// Whatever is on disk is re-validated; anything unusable is dropped rather than trusted.
function cleanState(v) {
  if (!v || typeof v !== 'object' || !DAY_RE.test(v.day) || typeof v.salt !== 'string' || !/^[0-9a-f]{32}$/.test(v.salt)) return null;
  const ips = {};
  for (const [h, n] of Object.entries(v.ips && typeof v.ips === 'object' ? v.ips : {})) if (/^[0-9a-f]{24}$/.test(h) && count(n)) ips[h] = count(n);
  const history = {};
  for (const [d, e] of Object.entries(v.history && typeof v.history === 'object' ? v.history : {})) {
    if (!DAY_RE.test(d) || !e || typeof e !== 'object') continue;
    history[d] = emptyDay();
    for (const k of COUNTERS) history[d][k] = count(e[k]);
  }
  return { v: 1, day: v.day, salt: v.salt, used: count(v.used), ips, history };
}

function limitError(kind) {
  const e = new Error(MESSAGES[kind] || MESSAGES.day);
  e.user = true; e.code = 'limit_' + (kind === 'ip' ? 'ip' : 'day');
  return e;
}

class Quota {
  constructor({ dir, dailyMax, ipMax, now = Date.now }) {
    this.file = path.join(dir, 'quota.json');
    this.writer = new SerialWriter(this.file);
    this.dailyMax = dailyMax; this.ipMax = ipMax; this.now = now;
    this.state = freshState(dayKey(now()));
  }
  async load() {
    let text = null;
    try { text = await fs.readFile(this.file, 'utf8'); } catch (e) {
      if (!e || e.code !== 'ENOENT') console.error('quota.json okunamadı, sayaç sıfırdan başlıyor:', e && e.message);
    }
    if (text !== null) {
      let s = null;
      try { s = cleanState(JSON.parse(text)); } catch { /* handled below */ }
      if (s) this.state = s;
      else {
        // Kept aside instead of being overwritten by the next save, so the history can still be recovered by hand.
        console.error('quota.json bozuk, quota.json.bad olarak ayrıldı; sayaç sıfırdan başlıyor');
        await fs.rename(this.file, this.file + '.bad').catch(() => {});
      }
    }
    this.roll();
  }
  // A new calendar day starts with empty counters and a new salt; the per-day history is kept for KEEP_DAYS.
  roll() {
    const day = dayKey(this.now());
    if (this.state.day !== day) {
      const keep = Object.keys(this.state.history).sort().slice(-(KEEP_DAYS - 1));
      const history = {};
      for (const d of keep) history[d] = this.state.history[d];
      this.state = freshState(day, history);
    }
    if (!this.state.history[day]) this.state.history[day] = emptyDay();
    return this.state.history[day];
  }
  hash(ip) { return crypto.createHash('sha256').update(this.state.salt + '|' + String(ip)).digest('hex').slice(0, 24); }
  // null = a paid search may run now; 'day' / 'ip' = which cap is full.
  check(ip) {
    this.roll();
    if (this.state.used >= this.dailyMax) return 'day';
    if ((this.state.ips[this.hash(ip)] || 0) >= this.ipMax) return 'ip';
    return null;
  }
  // Takes one slot; the returned charge is what refund() needs.
  take(ip) {
    const today = this.roll();
    const h = this.hash(ip);
    this.state.used++; this.state.ips[h] = (this.state.ips[h] || 0) + 1; today.runs++;
    this.save();
    return { day: this.state.day, h };
  }
  // Gives a slot back. A charge from an earlier day only corrects that day's history (today's counters started at zero).
  refund(charge) {
    if (!charge || !DAY_RE.test(charge.day)) return;
    this.roll();
    const hist = this.state.history[charge.day];
    if (hist && hist.runs > 0) hist.runs--;
    if (charge.day === this.state.day) {
      if (this.state.used > 0) this.state.used--;
      const n = (this.state.ips[charge.h] || 0) - 1;
      if (n > 0) this.state.ips[charge.h] = n; else delete this.state.ips[charge.h];
    }
    this.save();
  }
  note(field) {
    if (!COUNTERS.includes(field)) return;
    this.roll()[field]++;
    this.save();
  }
  snapshot() {
    this.roll();
    return { day: this.state.day, used: this.state.used, dailyMax: this.dailyMax, ipMax: this.ipMax, history: this.state.history };
  }
  save() {
    // The limits are written along so the report script can show them; they are read from the config, not from here.
    const text = JSON.stringify({ ...this.state, limits: { daily: this.dailyMax, perIp: this.ipMax } });
    this.writer.write(text).catch((e) => console.error('quota save failed:', e && e.message));
  }
  flush() { return this.writer.chain; }
}

function tooMany() { const e = new Error('Çok fazla istek, biraz bekleyin.'); e.user = true; e.status = 429; return e; }

// One public search request -> the job that serves it. Synchronous from check to submit, so parallel requests cannot all
// pass a cap that an earlier one is about to fill. The same song already being searched is joined at no cost.
// Over a cap the request goes to `lookups`, a separate one-at-a-time lane: cache-only lookups never wait behind a paid
// search and cannot fill its queue. One pending lookup per address, so a single client cannot fill that lane either
// (it also keeps their load on the shared Deezer gate to one lookup at a time).
function submitPublic({ quota, queue, lookups, ip, ref, raw, refresh }) {
  const base = [ref.kind, ref.id || ref.text.toLowerCase()];
  const key = JSON.stringify([...base, refresh]);
  const running = queue.find(key);
  if (running) return running;
  const over = quota.check(ip);
  if (!over) {
    const charge = quota.take(ip);
    try { return queue.submit({ ref, raw, refresh, charge }, key); } catch (e) { quota.refund(charge); throw e; }
  }
  const lookupKey = JSON.stringify([...base, 'cache-only', over]);
  const same = lookups.find(lookupKey);
  if (same) return same;
  const by = quota.hash(ip);
  if (lookups.pending().some((j) => j.by === by)) throw tooMany();
  const job = lookups.submit({ ref, raw, refresh: false, cacheOnly: over }, lookupKey);
  job.by = by;
  return job;
}

// Wraps runSearch: a slot whose search never reached the paid part (cache hit, unknown song, cache-only stop) is
// given back, and the day's counters note cache hits and searches turned away.
function meteredRun(runSearch, quota) {
  return async (payload, emit, deps) => {
    let started = false;
    try {
      const r = await runSearch(payload, emit, { ...deps, onStart: () => { started = true; } });
      if (quota && r && r.cached) quota.note('cacheHits');
      return r;
    } catch (e) {
      if (quota && e && e.code === 'limit_day') quota.note('deniedDay');
      else if (quota && e && e.code === 'limit_ip') quota.note('deniedIp');
      throw e;
    } finally {
      if (quota && payload && payload.charge && !started) quota.refund(payload.charge);
    }
  };
}

module.exports = { Quota, submitPublic, meteredRun, limitError, cleanState, KEEP_DAYS };
