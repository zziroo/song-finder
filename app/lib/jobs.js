'use strict';
// One search runs at a time; up to `maxWaiting` more wait in line; beyond that submit() refuses.
const crypto = require('node:crypto');

const MAX_EVENTS = 400;
const KEEP_MS = 15 * 60 * 1000;
const isTerminal = (ev) => !!ev && (ev.t === 'done' || ev.t === 'fail');
// The event a finished job ends with (used when the stored log could not replay it).
const terminalEvent = (job) => (job.status === 'done' && job.result ? { t: 'done', id: job.result.id, cached: !!job.result.cached }
  : job.status === 'error' ? failEvent(job) : null);
// Machine-readable reason a client may act on (only these; every other failure has none).
const USER_CODES = new Set(['limit_day', 'limit_ip']);
const failEvent = (job) => (job.code ? { t: 'fail', error: job.error, code: job.code } : { t: 'fail', error: job.error });

class JobQueue {
  constructor({ run, maxWaiting = 3 }) {
    this.run = run;            // async (payload, emit) => {id, cached}
    this.maxWaiting = maxWaiting;
    this.jobs = new Map();     // id -> job
    this.waiting = [];
    this.active = null;
  }
  // Jobs that are queued or running.
  pending() { return [...this.jobs.values()].filter((j) => j.status === 'queued' || j.status === 'running'); }
  // The queued or running job for this key, if any.
  find(dedupeKey) { return this.pending().find((j) => j.dedupeKey === dedupeKey) || null; }
  submit(payload, dedupeKey) {
    const same = this.find(dedupeKey);
    if (same) return same;
    if (this.active && this.waiting.length >= this.maxWaiting) {
      const e = new Error('Sunucu meşgul: şu an bir arama çalışıyor ve sıra dolu. Biraz sonra tekrar deneyin.');
      e.user = true; e.status = 503; throw e;
    }
    const job = {
      id: crypto.randomBytes(16).toString('hex'), dedupeKey, payload, status: 'queued',
      events: [], listeners: new Set(), result: null, error: null, code: null, createdAt: Date.now(), doneAt: 0,
    };
    this.jobs.set(job.id, job);
    this.waiting.push(job);
    this.emit(job, { t: 'stage', stage: 'queued', pos: this.waiting.length - (this.active ? 0 : 1) });
    this.pump();
    return job;
  }
  emit(job, ev) {
    // Progress is capped, but the terminal event (done/fail) is always kept so a late reader can finish.
    if (isTerminal(ev) || job.events.length < MAX_EVENTS) job.events.push(ev);
    for (const l of job.listeners) { try { l(ev); } catch { /* a broken listener must not stop the job */ } }
  }
  pump() {
    if (this.active || !this.waiting.length) return;
    const job = this.waiting.shift();
    this.active = job;
    job.status = 'running';
    Promise.resolve()
      .then(() => this.run(job.payload, (ev) => this.emit(job, ev)))
      .then((res) => { job.status = 'done'; job.result = res; this.emit(job, { t: 'done', id: res.id, cached: !!res.cached }); })
      .catch((e) => {
        job.status = 'error';
        job.error = e && e.user ? e.message : 'Arama sırasında beklenmeyen bir hata oluştu.';
        job.code = e && e.user && USER_CODES.has(e.code) ? e.code : null;
        if (!(e && e.user)) console.error('search failed:', e && e.message);
        this.emit(job, failEvent(job));
      })
      .finally(() => {
        job.doneAt = Date.now(); job.payload = null; this.active = null;
        this.sweep(); this.pump();
      });
  }
  get(id) { return this.jobs.get(id) || null; }
  sweep() {
    const now = Date.now();
    for (const [id, j] of this.jobs) if (j.doneAt && now - j.doneAt > KEEP_MS) this.jobs.delete(id);
  }
}

module.exports = { JobQueue, MAX_EVENTS, isTerminal, terminalEvent };
