'use strict';
// Daily usage report: paid searches and their cost (usage.jsonl), plus free cache hits and searches turned away by the
// daily caps (quota.json, public mode). Read-only.
// On the server:  ssh ist-1 'docker exec song-finder node scripts/kullanim.js [days, default 14]'
// Locally:        DATA_DIR=./data node app/scripts/kullanim.js
const fs = require('node:fs');
const path = require('node:path');
const { UsageLog, dayKey } = require('../lib/usage');
const { cleanState } = require('../lib/quota');

const days = Math.min(400, Math.max(1, Number.parseInt(process.argv[2], 10) || 14));
const dir = path.resolve(process.env.DATA_DIR || './data');

async function main() {
  const entries = await new UsageLog(dir).read(100000);
  let quota = null, limits = null;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'quota.json'), 'utf8'));
    quota = cleanState(raw);
    limits = raw && raw.limits;
  } catch { /* not public yet */ }

  const byDay = new Map();
  const row = (d) => { if (!byDay.has(d)) byDay.set(d, { searches: 0, failed: 0, cost: 0 }); return byDay.get(d); };
  for (const e of entries) {
    const r = row(dayKey(Date.parse(e.ts)));
    r.searches++;
    if (e.status !== 'ok') r.failed++;
    for (const c of e.calls) r.cost += c.costUsd;
  }

  const today = dayKey(Date.now());
  const list = [];
  for (let i = 0; i < days; i++) list.push(dayKey(Date.now() - i * 24 * 3600 * 1000));
  const usd = (n) => '$' + n.toFixed(2);
  const pad = (v, n) => String(v).padStart(n);

  if (quota && limits) {
    const used = quota.day === today ? quota.used : 0;
    console.log('Bugün (' + today + '): ' + used + ' / ' + limits.daily + ' ücretli arama · adres başına ' + limits.perIp);
  } else console.log('Bugün (' + today + ') · günlük sınır kaydı yok (herkese açık kip kapalı ya da henüz arama olmadı)');
  console.log('');
  console.log('gün          arama  başarısız  maliyet  önbellekten  sınıra takılan (genel / adres)');
  let tot = { searches: 0, cost: 0 };
  for (const d of list) {
    const r = byDay.get(d) || { searches: 0, failed: 0, cost: 0 };
    const h = quota && quota.history[d];
    tot.searches += r.searches; tot.cost += r.cost;
    const turned = h ? pad(h.deniedDay + h.deniedIp, 6) + ' (' + h.deniedDay + ' / ' + h.deniedIp + ')' : pad('-', 6);
    console.log(d + pad(r.searches, 7) + pad(r.failed, 11) + pad(usd(r.cost), 9) + pad(h ? h.cacheHits : '-', 13) + '  ' + turned);
  }
  console.log('');
  const avg = tot.searches ? tot.cost / tot.searches : 0;
  console.log('Son ' + days + ' gün: ' + tot.searches + ' arama, ' + usd(tot.cost) + (tot.searches ? ' (arama başı ortalama ' + usd(avg) + ')' : ''));
  console.log('Maliyet CLI\'nin bildirdiği tahmindir; gerçek harcama Console > Usage (song-finder-prod anahtarı).');
}

main().catch((e) => { console.error('rapor çıkarılamadı:', e.message); process.exit(1); });
