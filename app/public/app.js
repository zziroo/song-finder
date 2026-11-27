'use strict';
(function () {
  const $ = (id) => document.getElementById(id);
  // Everything shown comes from the server as data and is rendered with textContent only.
  // URLs are re-checked here: covers/audio must be on the known media hosts, links must be http(s).
  const IMG_HOST = /^https:\/\/(?:(?:[a-z0-9-]+\.)+(?:dzcdn\.net|mzstatic\.com|spotifycdn\.com)|i\.scdn\.co)\//;
  const AUDIO_HOST = /^https:\/\/(?:(?:[a-z0-9-]+\.)+dzcdn\.net|audio-ssl\.itunes\.apple\.com)\//;
  const SOURCE_LABEL = { lastfm: 'Last.fm', listenbrainz: 'ListenBrainz', community: 'Topluluk önerileri (web)', character: 'Karakter analizi', audio: 'Ses analizi (ölçüm)' };
  // Rows of the progress panel. 'community' (a removed worker) still appears as a badge on results stored before.
  const SOURCE_ORDER = ['lastfm', 'listenbrainz', 'character', 'audio'];
  const BADGE_TYPES = SOURCE_ORDER.concat('community');
  const F = window.SFFilter;   // filter.js: popularity tiers and the slider's filtering
  const POS_KEY = 'sf.popPos';

  let session = { authRequired: false, authed: false, open: false, share: true };
  let es = null, pollTimer = null, tickTimer = null, jobId = null, applied = 0, startedAt = 0;
  let current = null;       // result being shown
  const audio = new Audio();
  let playingBtn = null;
  audio.preload = 'none';

  // ---------- helpers ----------
  function el(tag, opts, children) {
    const e = document.createElement(tag);
    if (opts) {
      if (opts.cls) e.className = opts.cls;
      if (opts.text != null) e.textContent = String(opts.text);
      if (opts.title) e.title = String(opts.title);
    }
    (children || []).forEach((c) => c && e.appendChild(c));
    return e;
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function show(node, on) { node.classList.toggle('hidden', !on); }
  function showError(msg) { const e = $('error'); e.textContent = msg || ''; show(e, !!msg); show($('limit'), false); }
  // A daily cap is full (public mode): a short line and the contact link instead of the red error.
  // The "Ziroo'ya yaz" card under it (index.html, ziroo-edge's shared card) completes the message.
  const LIMIT_TEXT = { limit_day: 'Bugünlük aramalar doldu. Yarın tekrar dene.', limit_ip: 'Bugünlük arama hakkın doldu. Yarın tekrar dene.' };
  function showLimit(code) { showError(''); $('limitText').textContent = LIMIT_TEXT[code]; show($('limit'), true); }
  function safeHref(u) {
    if (typeof u !== 'string') return null;
    try { const x = new URL(u); return x.protocol === 'https:' || x.protocol === 'http:' ? x.href : null; } catch { return null; }
  }
  function extLink(href, text, cls) {
    const ok = safeHref(href);
    if (!ok) return null;
    const a = el('a', { text, cls });
    a.href = ok; a.target = '_blank'; a.rel = 'noopener noreferrer';
    return a;
  }
  function setCover(img, url) {
    if (typeof url === 'string' && IMG_HOST.test(url)) { img.src = url; img.referrerPolicy = 'no-referrer'; show(img, true); }
    else { img.removeAttribute('src'); show(img, false); }
  }
  const fmtInt = (n) => (Number.isFinite(n) ? n.toLocaleString('tr-TR') : '–');
  const fmtDur = (s) => (Number.isFinite(s) && s > 0 ? Math.floor(s / 60) + ':' + String(Math.round(s % 60)).padStart(2, '0') : '');
  async function api(path, body) {
    const opt = body === undefined ? { headers: { Accept: 'application/json' } }
      : { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) };
    opt.credentials = 'same-origin';
    let res;
    try { res = await fetch(path, opt); } catch { throw new Error('Sunucuya ulaşılamadı.'); }
    let data = null;
    try { data = await res.json(); } catch { /* non-JSON error page */ }
    if (!res.ok) { const e = new Error((data && typeof data.error === 'string' && data.error) || 'Hata (' + res.status + ')'); e.status = res.status; throw e; }
    return data || {};
  }

  // ---------- session / login ----------
  function applySession() {
    const canSearch = session.authed || session.open;
    show($('form'), canSearch);
    show($('loginForm'), session.authRequired && !session.authed);
    show($('logoutBtn'), session.authRequired && session.authed);
    show($('usageLink'), session.authed);
    show($('refreshBtn'), session.authed && !!current);   // public mode: the server ignores refresh, so no button
    if (!canSearch) show($('history'), false);
  }
  async function loadSession() {
    try { session = await api('api/session'); } catch (e) { showError(e.message); }
    applySession();
    if (session.authed) loadHistory();
  }
  $('loginForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    showError('');
    $('loginBtn').disabled = true;
    try {
      await api('api/login', { password: $('pw').value });
      $('pw').value = '';
      await loadSession();
    } catch (e) { showError(e.message); }
    $('loginBtn').disabled = false;
  });
  $('logoutBtn').addEventListener('click', async () => {
    try { await api('api/logout', {}); } catch { /* cookie is cleared server-side when reachable */ }
    await loadSession();
  });

  // ---------- search & progress ----------
  const srcState = {};
  function renderSources() {
    const ul = $('progSources');
    clear(ul);
    for (const s of SOURCE_ORDER) {
      const st = srcState[s] || { status: 'waiting' };
      let text = 'bekliyor';
      if (st.status === 'running' && s === 'audio' && st.total) text = 'ölçülüyor: ' + fmtInt(st.done) + ' / ' + fmtInt(st.total) + ' parça';
      else if (st.status === 'running') text = 'çalışıyor…';
      else if (st.status === 'done') text = fmtInt(st.count || 0) + (s === 'audio' ? ' parça ölçüldü' : ' aday') + (st.note && !st.count ? ' · ' + st.note : '');
      else if (st.status === 'skipped') text = 'atlandı' + (st.note ? ' · ' + st.note : '');
      else if (st.status === 'failed') text = 'başarısız' + (st.note ? ' · ' + st.note : '');
      ul.appendChild(el('li', { cls: st.status }, [el('span', { text: SOURCE_LABEL[s] }), el('span', { cls: 'st', text })]));
    }
  }
  function setStage(text, pct) {
    $('progTitle').textContent = text;
    if (pct != null) $('progFill').style.width = pct + '%';
  }
  function applyEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (ev.t === 'stage') {
      if (ev.stage === 'queued') setStage(ev.pos > 0 ? 'Sırada bekliyor (' + ev.pos + '. sırada)…' : 'Başlıyor…', 2);
      else if (ev.stage === 'resolve') setStage('Şarkı tanınıyor…', 5);
      else if (ev.stage === 'gather') setStage('Kaynaklar taranıyor (birkaç dakika sürebilir)…', 12);
      else if (ev.stage === 'verify') { setStage('Adaylar müzik kataloğunda doğrulanıyor…', 65); $('progActivity').textContent = ''; }
      else if (ev.stage === 'audio') setStage('Adayların sesi bu şarkıyla karşılaştırılıyor…', 78);
      else if (ev.stage === 'rank') setStage('Doğrulanan ' + fmtInt(ev.total) + ' aday benzerliğe göre sıralanıyor…', 85);
      else if (ev.stage === 'save') setStage('Kaydediliyor…', 98);
    } else if (ev.t === 'seed' && ev.seed) {
      $('progActivity').textContent = 'Şarkı: ' + ev.seed.artist + ' – ' + ev.seed.title;
    } else if (ev.t === 'source' && SOURCE_ORDER.includes(ev.source)) {
      srcState[ev.source] = { status: ev.status, count: ev.count, note: ev.note };
      renderSources();
      const finished = SOURCE_ORDER.filter((s) => srcState[s] && srcState[s].status !== 'running').length;
      $('progFill').style.width = (12 + finished * 13) + '%';
    } else if (ev.t === 'activity' && ev.source === 'character') {
      $('progActivity').textContent = 'Karakter: ' + (ev.tool === 'search' ? 'aranıyor “' + ev.text + '”' : 'okunuyor ' + ev.text);
    } else if (ev.t === 'audio') {
      // Measured in the background from the start; only the counter in the source list moves.
      srcState.audio = { status: 'running', done: ev.done, total: ev.total };
      renderSources();
    } else if (ev.t === 'verify') {
      setStage('Adaylar müzik kataloğunda doğrulanıyor: ' + ev.done + ' / ' + ev.total + ' (' + ev.found + ' bulundu)', 65 + Math.round(20 * ev.done / Math.max(1, ev.total)));
    } else if (ev.t === 'done') {
      stopJob();
      openResult(ev.id, true, ev.cached);
      loadHistory();
    } else if (ev.t === 'fail') {
      stopJob();
      if (current) show($('result'), true);
      if (LIMIT_TEXT[ev.code]) showLimit(ev.code); else showError(ev.error || 'Arama başarısız oldu.');
    }
  }
  function stopJob() {
    if (es) { es.close(); es = null; }
    clearTimeout(pollTimer); clearInterval(tickTimer);
    jobId = null;
    $('goBtn').disabled = false; $('refreshBtn').disabled = false;
    show($('progress'), false);
  }
  function poll() {
    if (!jobId) return;
    const id = jobId;
    api('api/job/' + id).then((j) => {
      if (jobId !== id) return;
      const evs = Array.isArray(j.events) ? j.events : [];
      for (; applied < evs.length && jobId === id; applied++) applyEvent(evs[applied]);
      // The event log is capped; the job's own status is authoritative.
      if (jobId === id && j.status === 'done' && typeof j.resultId === 'string') applyEvent({ t: 'done', id: j.resultId, cached: !!j.cached });
      else if (jobId === id && j.status === 'error') applyEvent({ t: 'fail', error: j.error, code: j.code });
      if (jobId === id) pollTimer = setTimeout(poll, 3000);
    }).catch((e) => {
      if (jobId !== id) return;
      if (e.status === 404 || e.status === 401) { stopJob(); showError(e.message); } else pollTimer = setTimeout(poll, 5000);
    });
  }
  function follow(id) {
    jobId = id; applied = 0; startedAt = Date.now();
    for (const s of SOURCE_ORDER) delete srcState[s];
    renderSources();
    $('progActivity').textContent = '';
    setStage('Başlıyor…', 2);
    show($('progress'), true);
    show($('result'), false);   // the previous result would be mistaken for the new one
    tickTimer = setInterval(() => { $('progTime').textContent = Math.round((Date.now() - startedAt) / 1000) + ' sn'; }, 1000);
    if (window.EventSource) {
      es = new EventSource('api/job/' + id + '/events');
      es.onmessage = (m) => { let ev; try { ev = JSON.parse(m.data); } catch { return; } applied++; applyEvent(ev); };
      // Stream broke (proxy timeout, network): fall back to polling, which replays from the event log.
      es.onerror = () => { if (es) { es.close(); es = null; } if (jobId === id) { clearTimeout(pollTimer); pollTimer = setTimeout(poll, 1500); } };
    } else poll();
  }
  async function startSearch(q, refresh) {
    if (jobId) return;
    showError('');
    stopAudio();
    $('goBtn').disabled = true; $('refreshBtn').disabled = true;
    try {
      const r = await api('api/search', { q, refresh: !!refresh });
      follow(r.jobId);
    } catch (e) {
      $('goBtn').disabled = false; $('refreshBtn').disabled = false;
      if (e.status === 401) { await loadSession(); }
      showError(e.message);
    }
  }
  $('form').addEventListener('submit', (ev) => { ev.preventDefault(); const q = $('q').value.trim(); if (q) startSearch(q, false); });
  $('refreshBtn').addEventListener('click', () => {
    if (!current) return;
    const q = current.seed.deezerId ? 'https://www.deezer.com/track/' + current.seed.deezerId : current.seed.artist + ' - ' + current.seed.title;
    startSearch(q, true);
  });

  // ---------- audio preview ----------
  function stopAudio() {
    audio.pause();
    if (playingBtn) { playingBtn.textContent = '▶ Dinle'; playingBtn = null; }
  }
  audio.addEventListener('ended', stopAudio);
  audio.addEventListener('error', () => { if (playingBtn) { const b = playingBtn; stopAudio(); b.textContent = 'Önizleme yok'; b.disabled = true; } });
  // Deezer preview URLs are signed and expire, so a fresh one is requested at play time.
  // idx: 0 = the seed, n = the n-th result. The server looks the track up in the stored result (no login needed on shared pages).
  async function play(btn, song, idx) {
    if (playingBtn === btn) { stopAudio(); return; }
    stopAudio();
    let url = null;
    btn.disabled = true;
    try {
      if (Number.isSafeInteger(song.deezerId) && song.deezerId > 0 && current && /^[0-9a-f]{32}$/.test(current.id || '')) url = (await api('api/preview?r=' + current.id + '&i=' + idx)).url;
      else if (typeof song.previewUrl === 'string') url = song.previewUrl;
    } catch (e) {
      // 503 = the preview service is busy right now: let the listener try again instead of marking the song as having no preview.
      if (e && e.status === 503) { btn.disabled = false; btn.textContent = '▶ Dinle (meşgul, tekrar dene)'; return; }
      url = null;
    }
    btn.disabled = false;
    if (typeof url !== 'string' || !AUDIO_HOST.test(url)) { btn.textContent = 'Önizleme yok'; btn.disabled = true; return; }
    audio.src = url;
    playingBtn = btn; btn.textContent = '■ Durdur';
    audio.play().catch(() => { if (playingBtn === btn) stopAudio(); });
  }
  const canPreview = (s) => (Number.isSafeInteger(s.deezerId) && s.deezerId > 0) || typeof s.previewUrl === 'string';

  // ---------- result rendering ----------
  function songLinks(s) {
    const q = encodeURIComponent(s.artist + ' ' + s.title);
    const out = [
      extLink('https://open.spotify.com/search/' + q, 'Spotify'),
      extLink('https://www.youtube.com/results?search_query=' + q, 'YouTube'),
    ];
    if (Number.isSafeInteger(s.deezerId) && s.deezerId > 0) out.push(extLink('https://www.deezer.com/track/' + s.deezerId, 'Deezer'));
    if (typeof s.appleUrl === 'string' && /^https:\/\/music\.apple\.com\//.test(s.appleUrl)) out.push(extLink(s.appleUrl, 'Apple Music'));
    return out;
  }
  function sourceBadge(src) {
    const type = BADGE_TYPES.includes(src.type) ? src.type : 'community';
    // Community badges show the link's own host: a name supplied by the model could impersonate another site.
    const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
    let label = type === 'community' ? (host(src.url) || 'Web') : type === 'character' ? 'Karakter analizi' : type === 'audio' ? 'Yalnız ses analiziyle bulundu' : SOURCE_LABEL[type];
    label = String(label).slice(0, 60);
    const a = src.url ? extLink(src.url, label, 'flag ' + type) : null;
    const node = a || el('span', { cls: 'flag ' + type, text: label });
    // "snippet" = the worker saw it only in a search-result summary of that page, not on the page itself.
    const hint = (src.why ? String(src.why) : '') + (src.evidence === 'snippet' ? ' (yalnızca arama özetinde görüldü; sayfa okunamadı)' : '');
    if (hint) node.title = hint.trim();
    if (src.evidence === 'snippet') node.textContent = label + ' · özet';
    return node;
  }
  // Measured acoustic similarity of the 30 s previews (0-1), shown as a small meter. Absent on old results.
  function audioMeter(v) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
    const pct = Math.max(0, Math.min(100, Math.round(v * 100)));
    const level = v >= 0.78 ? 'high' : v >= 0.65 ? 'mid' : 'low';
    const fill = el('span', { cls: 'sim-fill' });
    fill.style.width = pct + '%';
    return el('div', { cls: 'sim ' + level, title: '30 saniyelik önizlemelerin ölçülen akustik benzerliği (tını, enerji, tempo hissi). Sözlere ve anlama bakmaz.' },
      [el('span', { cls: 'sim-bar' }, [fill]), el('span', { cls: 'sim-text', text: 'ses benzerliği %' + pct })]);
  }
  // How well known the song is (absent on results stored before tiers existed). The raw numbers go into the tooltip.
  function tierTag(s) {
    if (F.levelOf(s) === null) return null;
    const p = s.popularity && typeof s.popularity === 'object' ? s.popularity : {};
    const hint = [Number.isFinite(p.rank) ? 'Deezer popülerlik puanı ' + fmtInt(p.rank) : '', Number.isFinite(p.fans) ? 'sanatçının takipçisi ' + fmtInt(p.fans) : ''].filter(Boolean).join(' · ');
    return el('span', { cls: 'tier ' + s.tier, text: F.TIER_LABEL[s.tier], title: hint || 'Bilinirlik verisi yok' });
  }
  // no: the number shown in the visible list; s.rank: the song's place in the stored result (what the preview API takes).
  function renderCard(s, no) {
    const img = el('img', { cls: 'cover hidden' }); img.alt = ''; img.loading = 'lazy';
    setCover(img, s.cover);
    const left = el('div', { cls: 'left' }, [img]);
    if (canPreview(s)) {
      const b = el('button', { cls: 'ghost play', text: '▶ Dinle' }); b.type = 'button';
      b.addEventListener('click', () => play(b, s, s.rank));
      left.appendChild(b);
    }
    const title = el('div', { cls: 'title' }, [el('span', { cls: 'no', text: no + '.' }), document.createTextNode(String(s.title))]);
    const body = el('div', { cls: 'body' }, [title, el('div', { cls: 'artist', text: s.artist }), el('div', { cls: 'meta-row' }, [tierTag(s), audioMeter(s.audio)]), el('p', { cls: 'why', text: s.why })]);
    if (Array.isArray(s.tags) && s.tags.length) body.appendChild(el('div', { cls: 'tags' }, s.tags.slice(0, 6).map((t) => el('span', { cls: 'tag', text: t }))));
    if (Array.isArray(s.sources) && s.sources.length) body.appendChild(el('div', { cls: 'row' }, s.sources.slice(0, 8).map(sourceBadge)));
    body.appendChild(el('div', { cls: 'row links' }, songLinks(s)));
    return el('article', { cls: 'song' }, [left, body]);
  }
  function chip(label, value) { return value ? el('span', { cls: 'chip' }, [el('b', { text: label }), document.createTextNode(String(value))]) : null; }
  function renderProfile(p) {
    show($('profilePanel'), !!p);
    if (!p) return;
    $('profileSummary').textContent = p.summary || '';
    const chips = $('profileChips');
    clear(chips);
    const add = (label, v) => (Array.isArray(v) ? v : [v]).forEach((x) => { const c = chip(label, x); if (c) chips.appendChild(c); });
    add('Ruh hali', p.mood); add('Enerji', p.energy); add('Tempo', p.tempo); add('Enstrüman', p.instrumentation);
    add('Vokal', p.vocals); add('Prodüksiyon', p.production); add('Dönem', p.era); add('Tema', p.theme);
    $('profileDistinct').textContent = p.distinctive ? 'Ayırt edici: ' + p.distinctive : '';
  }
  function renderStats(r, cached) {
    const st = r.stats || {}, c = st.candidates || {}, u = (st.usage && st.usage.total) || {};
    const parts = [];
    if (r.createdAt) parts.push(new Date(r.createdAt).toLocaleString('tr-TR'));
    if (cached) parts.push('önbellekten');
    if (st.elapsedMs) parts.push(Math.round(st.elapsedMs / 1000) + ' sn');
    if (c.raw != null) parts.push(fmtInt(c.raw) + ' aday → ' + fmtInt(c.verified) + ' doğrulandı');
    const au = st.audio;
    if (au && au.measured) parts.push(fmtInt(au.measured) + ' parçanın sesi ölçüldü' + (c.pool ? ' (' + fmtInt(c.pool) + ' katalog komşusu dahil)' : ''));
    else if (au && au.status !== 'ok') parts.push('ses analizi yapılamadı');
    const tok = (u.input || 0) + (u.output || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
    if (tok) parts.push(fmtInt(tok) + ' token' + (u.costUsd ? ' (≈ $' + u.costUsd.toFixed(2) + ')' : ''));
    const failed = Object.keys(st.sources || {}).filter((k) => st.sources[k].status === 'failed').map((k) => SOURCE_LABEL[k] || k);
    if (failed.length) parts.push('çalışmayan kaynak: ' + failed.join(', '));
    if (st.rankFallback) parts.push('sıralama yedek yöntemle yapıldı');
    if (st.notice) parts.push(st.notice);
    $('stats').textContent = parts.join(' · ');
  }
  // ---------- popularity slider ----------
  // The last position is remembered per browser; the page works the same when storage is unavailable.
  function loadPos() { try { const v = localStorage.getItem(POS_KEY); return v === null ? F.DEFAULT_POS : F.clampPos(v); } catch { return F.DEFAULT_POS; } }
  function savePos(p) { try { localStorage.setItem(POS_KEY, String(p)); } catch { /* private mode / storage disabled */ } }
  let popPos = loadPos();
  // Draws the lists of the current result for the slider position. Nothing is fetched: the stored result already holds
  // every song the slider can reveal.
  function renderLists() {
    const v = F.visible(current && current.results, popPos);
    show($('popCtl'), v.tiered);
    $('popRange').value = String(v.pos);
    $('popLabel').textContent = v.tiered ? F.POSITIONS[v.pos].label : '';
    $('popRange').setAttribute('aria-valuetext', v.tiered ? F.POSITIONS[v.pos].label : '');
    $('mainTitle').textContent = v.tiered ? F.POSITIONS[v.pos].title : 'Benzer şarkılar';
    $('mainCount').textContent = '(' + fmtInt(v.main.length) + ')';
    const cards = $('cards'); clear(cards);
    v.main.forEach((x, i) => cards.appendChild(renderCard(x, i + 1)));
    show($('mainEmpty'), v.tiered && !v.main.length);
    const known = $('knownCards'); clear(known);
    v.known.forEach((x, i) => known.appendChild(renderCard(x, i + 1)));
    $('knownCount').textContent = '(' + fmtInt(v.known.length) + ')';
    show($('knownBlock'), v.known.length > 0);
  }
  $('popRange').addEventListener('input', () => {
    popPos = F.clampPos($('popRange').value);
    savePos(popPos);
    stopAudio();   // the playing card may be about to disappear
    renderLists();
  });

  function render(r, cached) {
    current = r;
    stopAudio();
    const s = r.seed || {};
    setCover($('seedCover'), s.cover);
    $('seedName').textContent = s.title || '';
    $('seedArtist').textContent = Array.isArray(s.artists) && s.artists.length ? s.artists.join(', ') : (s.artist || '');
    $('seedMeta').textContent = [s.album, s.year, s.bpm ? s.bpm + ' BPM' : '', fmtDur(s.duration)].filter(Boolean).join(' · ');
    const links = $('seedLinks'); clear(links);
    songLinks(s).forEach((a) => a && links.appendChild(a));
    const sp = $('seedPlay');
    show(sp, canPreview(s)); sp.disabled = false; sp.textContent = '▶ Dinle';
    sp.onclick = () => play(sp, s, 0);
    show($('shareBtn'), !!session.share || session.authed);
    renderProfile(r.profile);
    renderLists();
    renderStats(r, cached);
    show($('result'), true);
    applySession();
    document.title = (s.title ? s.title + ' – ' : '') + 'Benzer Şarkı Bulucu';
  }
  async function openResult(id, push, cached) {
    if (!/^[0-9a-f]{32}$/.test(id)) return;
    showError('');
    try {
      const r = await api('api/result/' + id);
      render(r, cached);
      if (push) history.pushState({ r: id }, '', '?r=' + id);
      window.scrollTo({ top: 0 });
    } catch (e) { show($('result'), false); current = null; showError(e.status === 401 ? 'Bu sonucu görmek için giriş gerekli.' : e.message); }
  }
  $('shareBtn').addEventListener('click', async () => {
    const b = $('shareBtn');
    try { await navigator.clipboard.writeText(location.href); b.textContent = 'Kopyalandı'; }
    catch { b.textContent = 'Kopyalanamadı'; }
    setTimeout(() => { b.textContent = 'Linki kopyala'; }, 1500);
  });

  // ---------- history ----------
  async function loadHistory() {
    if (!session.authed) return;
    let items = [];
    try { items = (await api('api/history')).items || []; } catch { return; }
    const ul = $('histList'); clear(ul);
    for (const it of items.slice(0, 200)) {
      if (!/^[0-9a-f]{32}$/.test(it.id)) continue;
      const img = el('img', { cls: 'cover hidden' }); img.alt = ''; img.loading = 'lazy';
      setCover(img, it.cover);
      const a = el('a', null, [img, el('span', { cls: 't', text: it.artist + ' – ' + it.title }), el('span', { cls: 'muted', text: it.createdAt ? new Date(it.createdAt).toLocaleDateString('tr-TR') : '' })]);
      a.href = '?r=' + it.id;
      a.addEventListener('click', (ev) => { ev.preventDefault(); openResult(it.id, true, false); });
      ul.appendChild(el('li', null, [a]));
    }
    show($('history'), items.length > 0);
  }

  // ---------- boot ----------
  function fromLocation() {
    const id = new URLSearchParams(location.search).get('r') || '';
    if (/^[0-9a-f]{32}$/.test(id)) openResult(id, false, false);
    else { show($('result'), false); current = null; document.title = 'Benzer Şarkı Bulucu'; applySession(); }
  }
  window.addEventListener('popstate', fromLocation);
  loadSession().then(fromLocation);
})();
