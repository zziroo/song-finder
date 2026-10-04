'use strict';
(function () {
  const $ = (id) => document.getElementById(id);
  // Everything shown comes from the server as data and is rendered with textContent only (no innerHTML).
  const WORKER_LABEL = { community: 'Topluluk', character: 'Karakter', rank: 'Sıralama' };
  const REASON_LABEL = {
    catalog_unreachable: 'Müzik kataloğuna ulaşılamadı', no_candidates: 'Doğrulanabilir aday bulunamadı', internal: 'Beklenmeyen hata',
  };
  const RESULT_ID = /^[0-9a-f]{32}$/;

  function el(tag, opts, children) {
    const e = document.createElement(tag);
    if (opts) {
      if (opts.cls) e.className = opts.cls;
      if (opts.text != null) e.textContent = String(opts.text);
      if (opts.title) e.title = String(opts.title);
      if (opts.label) e.setAttribute('data-label', opts.label);
    }
    (children || []).forEach((c) => c && e.appendChild(c));
    return e;
  }
  function show(node, on) { node.classList.toggle('hidden', !on); }
  const fmtInt = (n) => (Number.isFinite(n) ? n.toLocaleString('tr-TR') : '–');
  const fmtUsd = (n) => '$' + (Number.isFinite(n) ? n.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 4 }) : '–');
  function fmtDur(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '–';
    const s = Math.round(ms / 1000);
    return s < 60 ? s + ' sn' : Math.floor(s / 60) + ' dk ' + String(s % 60).padStart(2, '0') + ' sn';
  }
  function fmtDate(iso) {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '–' : d.toLocaleString('tr-TR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  const tokensOf = (e) => e.calls.reduce((t, c) => {
    t.input += c.input; t.output += c.output; t.cacheRead += c.cacheRead; t.cacheWrite += c.cacheWrite; return t;
  }, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  const tokenTotal = (t) => t.input + t.output + t.cacheRead + t.cacheWrite;
  const tokenLine = (t) => 'Giriş ' + fmtInt(t.input) + ' · Çıkış ' + fmtInt(t.output) + ' · Önbellek okuma ' + fmtInt(t.cacheRead) + ' · Önbellek yazma ' + fmtInt(t.cacheWrite);

  function tile(title, s) {
    return el('div', { cls: 'tile' }, [
      el('div', { cls: 'muted', text: title }),
      el('div', { cls: 'tile-n', text: fmtInt(s.searches) + ' arama' }),
      el('div', { text: fmtInt(s.tokens.total) + ' token', title: tokenLine(s.tokens) }),
      el('div', { cls: 'muted', text: fmtUsd(s.costUsd) + ' · ' + fmtDur(s.durationMs) }),
    ]);
  }

  function detail(e) {
    const box = el('div', { cls: 'detail' });
    const list = el('ul', { cls: 'wk' });
    for (const c of e.calls) {
      const t = { input: c.input, output: c.output, cacheRead: c.cacheRead, cacheWrite: c.cacheWrite };
      list.appendChild(el('li', null, [
        el('div', null, [
          el('b', { text: WORKER_LABEL[c.worker] || c.worker }),
          el('span', { cls: c.ok ? 'ok-t' : 'bad-t', text: c.ok ? ' tamamlandı' : ' başarısız' }),
          el('span', { cls: 'muted', text: ' · ' + (c.model || '–') }),
        ]),
        el('div', { cls: 'muted', text: tokenLine(t) }),
        el('div', { cls: 'muted', text: fmtUsd(c.costUsd) + ' · ' + fmtDur(c.durationMs) + ' · ' + fmtInt(c.turns) + ' tur' }),
      ]));
    }
    if (!e.calls.length) list.appendChild(el('li', { cls: 'muted', text: 'Model çağrısı kaydedilmedi.' }));
    box.appendChild(list);
    const a = e.audio || {};
    const parts = [];
    if (a.measured != null) parts.push(fmtInt(a.measured) + ' parça ölçüldü');
    if (a.embedded != null) parts.push(fmtInt(a.embedded) + ' parça hesaplandı');
    if (a.cached != null) parts.push(fmtInt(a.cached) + ' önbellekten');
    if (a.msPerTrack != null) parts.push('parça başına ' + fmtInt(a.msPerTrack) + ' ms');
    box.appendChild(el('p', { cls: 'muted', text: 'Ses analizi: ' + (parts.length ? parts.join(' · ') : 'veri yok') }));
    if (e.status !== 'ok') box.appendChild(el('p', { cls: 'bad-t', text: 'Neden: ' + (REASON_LABEL[e.reason] || REASON_LABEL.internal) }));
    return box;
  }

  function row(e) {
    const t = tokensOf(e);
    const models = [...new Set(e.calls.map((c) => c.model).filter(Boolean))];
    const cost = e.calls.reduce((s, c) => s + c.costUsd, 0);
    const title = el('td', { cls: 'u-song', label: 'Şarkı' });
    if (e.resultId && RESULT_ID.test(e.resultId)) {
      const a = el('a', { text: e.label });
      a.href = './?r=' + e.resultId;
      title.appendChild(a);
    } else title.textContent = e.label;
    const btn = el('button', { cls: 'ghost small', text: 'Ayrıntı' });
    btn.type = 'button';
    btn.setAttribute('aria-expanded', 'false');
    const main = el('tr', { cls: 'main' }, [
      el('td', { text: fmtDate(e.ts), label: 'Tarih' }),
      title,
      el('td', { label: 'Durum' }, [el('span', { cls: 'pill ' + (e.status === 'ok' ? 'ok' : 'bad'), text: e.status === 'ok' ? 'başarılı' : 'başarısız' })]),
      el('td', { text: fmtDur(e.elapsedMs), label: 'Süre' }),
      el('td', { text: models.join(', ') || '–', label: 'Model' }),
      el('td', { label: 'Token' }, [el('div', { cls: 'tok' }, [el('b', { text: fmtInt(tokenTotal(t)) }), el('div', { cls: 'muted', text: tokenLine(t) })])]),
      el('td', { text: fmtUsd(cost), label: 'Maliyet' }),
      el('td', { cls: 'act' }, [btn]),
    ]);
    const more = el('tr', { cls: 'more hidden' }, [el('td', { cls: 'more-cell' }, [detail(e)])]);
    more.firstChild.colSpan = 8;
    btn.addEventListener('click', () => {
      const open = more.classList.contains('hidden');
      show(more, open);
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      btn.textContent = open ? 'Gizle' : 'Ayrıntı';
    });
    return el('tbody', null, [main, more]);
  }

  async function load() {
    let res, data = null;
    try { res = await fetch('api/usage', { credentials: 'same-origin', headers: { Accept: 'application/json' } }); } catch {
      $('msg').textContent = 'Sunucuya ulaşılamadı.'; show($('msg'), true); return;
    }
    if (res.status === 401) { show($('denied'), true); return; }
    try { data = await res.json(); } catch { /* non-JSON error page */ }
    if (!res.ok || !data || !Array.isArray(data.items)) {
      $('msg').textContent = (data && typeof data.error === 'string' && data.error) || 'Hata (' + res.status + ')'; show($('msg'), true); return;
    }
    show($('content'), true);
    const tt = data.totals || {};
    const tiles = $('tiles');
    tiles.appendChild(tile('Bugün', tt.today));
    tiles.appendChild(tile('Son 7 gün', tt.last7d));
    tiles.appendChild(tile('Toplam (listelenen)', tt.all));
    if (!data.items.length) { show($('empty'), true); return; }
    const table = $('table');
    for (const e of data.items) table.appendChild(row(e));
    show(table, true);
    $('foot').textContent = 'En yeni ' + fmtInt(data.items.length) + ' arama gösteriliyor.';
  }
  load();
})();
