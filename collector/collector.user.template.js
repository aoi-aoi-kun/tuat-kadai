// ==UserScript==
// @name         課題見逃し防止：LMS・CampusWeb 取り込み（農工大・提供版）
// @namespace    tuat-dist
// @version      1.2.0
// @description  あなたのブラウザでLMS（SIRIUS）とCampusWebを読み、課題・小テスト・授業ページのフォーム締切・休講・教室変更・掲示の表題を、あなた専用の保存先に送ります。大学のID・パスワードは扱いません。資料のファイルは保存しません（PDF は締切を探すためにブラウザの中で読むだけ。「ダウンロードしないで」とある資料は読みません）。
// @match        https://web.sirius.tuat.ac.jp/campusweb/portal.do*
// @match        https://lms.sirius.tuat.ac.jp/*
// @run-at       document-idle
// @require      https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js#sha256=5b5799e6f8c680663207ac5b42ee14eed2a406fa7af48f50c154f0c0b1566946
// @require      https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js#sha256=feabdf309770ed24bba31a5467836cdc8cf639c705af27d52b585b041bb8527b
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_openInTab
// @grant        GM_registerMenuCommand
// @connect      __API_HOST__
// @updateURL    __API_BASE__/kit/collector.meta.js
// @downloadURL  __API_BASE__/kit/collector.user.js
// ==/UserScript==

/*__LMS_CORE__*/

(async () => {
  'use strict';

  const API = '__API_BASE__/v1/';
  // 合言葉はこのファイルに書かず、Tampermonkey の保存領域にだけ置く
  const askToken = () => {
    const t = (window.prompt('運営者から受け取った「合言葉」を貼り付けてください（このブラウザの Tampermonkey にだけ保存されます）') || '').trim();
    if (t) { GM_setValue('distToken', t); GM_setValue('sentHashes', {}); }
    return t;
  };
  GM_registerMenuCommand('🔑 合言葉を設定', () => { if (askToken()) location.reload(); });
  // 送信先（試験→本番など）が変わったら、前の合言葉・送信済みの記録・カレンダー登録を捨てて最初からやり直す
  if (GM_getValue('apiBase', '') !== API) {
    ['distToken', 'icalUrl'].forEach((k) => GM_setValue(k, ''));
    ['lmsDoneAt', 'campusSyncedAt', 'lmsPagesAt'].forEach((k) => GM_setValue(k, 0));
    GM_setValue('sentHashes', {});
    GM_setValue('apiBase', API);
  }
  // カレンダーの「公開(プライベート)」URL は枠（iframe）の中に出ることがあるので、枠の中でも動く。ただし枠の中では URL を拾うことしかしない
  const IN_FRAME = window.top !== window.self;
  if (IN_FRAME && location.hostname !== 'lms.sirius.tuat.ac.jp') return;
  const TOKEN = GM_getValue('distToken', '') || (IN_FRAME ? '' : askToken());
  if (!TOKEN) return;

  const LMS_ENTRY = 'https://web.sirius.tuat.ac.jp/campusweb/campussquare.do?_flowId=PTW8201000-flow';
  const BULLETIN_GENRES = ['【全　学】', '【府　中】教務', '【府　中】学生生活', '【小金井】教務', '【小金井】学生生活', '個人掲示板', '授業掲示板'];
  const NO_DOWNLOAD = /(ダウンロード|ＤＬ|DL|保存|複製|コピー|転載)\s*(しないで|しない(よう|こと)|禁止|不可|厳禁|はできません|はご遠慮|を禁じ|NG)|(do\s*not|don't|no)\s*download|download\s*(is\s*)?(prohibited|not\s*allowed)/i;
  const PERIOD_START = ['08:45', '10:30', '13:00', '14:45', '16:30', '18:15'];
  const PERIOD_END = ['10:15', '12:00', '14:30', '16:15', '18:00', '19:45'];

  const jstDate = (d = new Date()) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(d);
  const today = jstDate();
  const LMS_EVERY_MIN = 60;
  const CAMPUS_EVERY_MIN = 180;
  const stale = (key, min) => Date.now() - (Number(GM_getValue(key, 0)) || 0) >= min * 60000;

  function api(method, path, body) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method, url: API + path,
        headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        data: body ? JSON.stringify(body) : undefined,
        timeout: 30000,
        onload: (r) => {
          let data = null;
          try { data = JSON.parse(r.responseText); } catch { /* not JSON */ }
          if (r.status >= 200 && r.status < 300) resolve(data);
          else if (r.status === 401) reject(new Error('合言葉が違うか無効です（Tampermonkey のメニュー「🔑 合言葉を設定」で貼り直してください）'));
          else reject(new Error((data && data.message) || 'HTTP ' + r.status));
        },
        onerror: () => reject(new Error('通信エラー')),
        ontimeout: () => reject(new Error('タイムアウト')),
      });
    });
  }

  // 前回送った内容と同じものは送らない（全員で分け合う無料枠を節約。週1回は全件送り直す）
  const hashOf = (s) => [...s].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) | 0, 7).toString(36);
  const VERSION = (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) || '';
  if (GM_getValue('sentVersion', '') !== VERSION) { GM_setValue('sentHashes', {}); GM_setValue('sentVersion', VERSION); GM_setValue('lmsDoneAt', 0); GM_setValue('campusSyncedAt', 0); GM_setValue('lmsPagesAt', 0); } // 版が変わったら、すぐに全件を送り直す
  GM_registerMenuCommand('♻ 全件を送り直す', () => { GM_setValue('sentHashes', {}); toast('次の取り込みで全件を送り直します'); });
  async function ingestWithRetry(chunk) {
    for (let attempt = 0; ; attempt++) {
      try { return await api('POST', 'ingest', { items: chunk }); }
      catch (err) {
        // 回数の上限（429）なら1分待ってやり直す（3回まで）
        if (attempt < 3 && /多すぎ|429|rate/.test(err.message)) { await sleep(61000); continue; }
        throw err;
      }
    }
  }
  async function send(items) {
    if (stale('sentHashesAt', 7 * 24 * 60)) { GM_setValue('sentHashes', {}); GM_setValue('sentHashesAt', Date.now()); }
    const sent = GM_getValue('sentHashes', {});
    const keyOf = (it) => `${it.type}:${it.source}:${it.source_id || it.target || it.title}`;
    const todo = items.filter((it) => sent[keyOf(it)] !== hashOf(JSON.stringify(it)));
    const out = { sent: todo.length, written: 0, rejected: 0 };
    for (let i = 0; i < todo.length; i += 40) {
      const chunk = todo.slice(i, i + 40);
      if (i) await sleep(1100);  // 1分に60回の上限を超えないよう間をあける
      const r = await ingestWithRetry(chunk);
      out.written += r.written || 0;
      const bad = new Set((r.rejected || []).map((x) => x.index));
      out.rejected += bad.size;
      chunk.forEach((it, j) => { if (!bad.has(j)) sent[keyOf(it)] = hashOf(JSON.stringify(it)); });
      GM_setValue('sentHashes', sent);
    }
    return out;
  }
  // 画面の左下に小さな「今すぐ取り込む」ボタンを出す（Tampermonkey のメニューを探さなくてよいように）
  function floatButton(label, onClick) {
    if (!document.body || document.getElementById('tuat-dist-btn')) return;
    const b = document.createElement('button');
    b.id = 'tuat-dist-btn';
    b.type = 'button';
    b.textContent = label;
    b.title = '課題見逃し防止：今すぐ取り込む';
    b.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:2147483646;padding:6px 10px;border:none;border-radius:16px;font:12px/1.4 sans-serif;color:#fff;background:#1d4f73;opacity:.75;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.25)';
    b.addEventListener('mouseenter', () => { b.style.opacity = '1'; });
    b.addEventListener('mouseleave', () => { b.style.opacity = '.75'; });
    b.addEventListener('click', async () => { b.disabled = true; b.textContent = '取り込み中…'; try { await onClick(); } finally { b.disabled = false; b.textContent = label; } });
    document.body.appendChild(b);
  }
  const alertItem = (source, target, message) => ({ type: 'alert', source, target: String(target).slice(0, 300), message: String(message).slice(0, 500) });

  function toast(text, isError) {
    const el = document.createElement('div');
    el.textContent = text;
    el.style.cssText = [
      'position:fixed', 'right:16px', 'bottom:16px', 'z-index:2147483647', 'max-width:400px', 'white-space:pre-line',
      'padding:10px 14px', 'border-radius:8px', 'font:14px/1.5 sans-serif', 'color:#fff',
      'box-shadow:0 4px 16px rgba(0,0,0,.25)', 'background:' + (isError ? '#b42318' : '#1d4f73'),
    ].join(';');
    document.body.appendChild(el);
    setTimeout(() => el.remove(), isError ? 15000 : 10000);
  }

  const parse = (html) => new DOMParser().parseFromString(html, 'text/html');
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // 同時に limit 件ずつ並べて実行する（LMSへの問い合わせを1件ずつ待たない。サーバーに負担をかけすぎない数に抑える）
  async function pool(list, limit, fn) {
    const out = new Array(list.length);
    let next = 0;
    const worker = async () => { while (next < list.length) { const i = next++; out[i] = await fn(list[i], i); } };
    await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker));
    return out;
  }

  // ───────────────────────── LMS ─────────────────────────
  // LMS を読む部分は共通部品（collector/lms-core.template.js）。個人版などほかのスクリプトも同じものを使う
  const core = TuatLmsCore({ get: GM_getValue, set: GM_setValue, ns: API, coursePeriods: () => GM_getValue('coursePeriods', []) });
  const { lmsLoggedIn, mySites, lmsTaskItems, materialItems, pdfDeadlineItems, pageDeadlineItems, dropTextDupes } = core;

  // LMS カレンダーの「公開(プライベート)」URL を見つけたら、自動で登録する（ブラウザを閉じている間の締切も拾うため）
  const ICAL_RE = /https:\/\/lms\.sirius\.tuat\.ac\.jp\/access\/calendar\/opaq\/[^\s"'<>]+?\.ics/;
  async function registerIcalIfShown() {
    // リンク・入力欄・画面の文字のどこに出ていても拾う
    const texts = [...document.querySelectorAll('a[href], input, textarea')].map((el) => el.getAttribute('href') || el.value || '');
    texts.push(document.body ? document.body.innerText : '');
    const m = texts.map((v) => (v || '').match(ICAL_RE)).find(Boolean);
    const a = m && m[0];
    if (!a || GM_getValue('icalUrl', '') === a.trim()) return;
    try {
      await api('POST', 'ical-url', { url: a.trim() });
      GM_setValue('icalUrl', a.trim());
      toast('LMSカレンダーを登録しました。ブラウザを閉じている間の締切も自動で拾います');
    } catch (err) { toast('LMSカレンダーの登録に失敗しました：' + err.message, true); }
  }

  // ─────────────────────── CampusWeb ───────────────────────
  // ─────────────────────── CampusWeb ───────────────────────
  async function cwGet(url) {
    return parse(await (await fetch(url, { credentials: 'include' })).text());
  }
  async function cwPost(params) {
    const r = await fetch('/campusweb/campussquare.do', { method: 'POST', credentials: 'include', body: new URLSearchParams(params) });
    return parse(await r.text());
  }
  const flowKey = (doc) => doc.querySelector('input[name=_flowExecutionKey][value]:not([value=""])')?.value;
  const listTable = (doc) => [...doc.querySelectorAll('table')].find((t) => /時間割コード/.test(t.textContent) && !t.querySelector('table'));

  async function fetchClassChanges() {
    const end = new Date(Date.now() + 150 * 86400000);
    const [sy, sm, sd] = today.split('-').map(Number);
    const [ey, em, ed] = jstDate(end).split('-').map(Number);
    let doc = await cwGet('/campusweb/campussquare.do?_flowId=KHW0001100-flow');
    doc = await cwPost({ _flowExecutionKey: flowKey(doc), _eventId: 'search', dispType: 'list', dispData: 'chg' });
    doc = await cwPost({
      _flowExecutionKey: flowKey(doc), _eventId: 'search', dispType: 'list', dispData: 'chg',
      startDay: `${sy}/${String(sm).padStart(2, '0')}/${String(sd).padStart(2, '0')}`, startDay_year: sy, startDay_month: sm, startDay_day: sd,
      endDay: `${ey}/${String(em).padStart(2, '0')}/${String(ed).padStart(2, '0')}`, endDay_year: ey, endDay_month: em, endDay_day: ed,
      rishuchuFlg: 'true', _rishuchuFlg: '1', kyokanCode: '', campusCode: '', shozokuCode: '',
    });
    let key = flowKey(doc);
    const table = listTable(doc);
    if (!table) throw new Error('休講補講の一覧が読めませんでした');
    const changes = [];
    for (const row of [...table.rows].slice(1)) {
      const q = (row.querySelector('a[onclick]')?.getAttribute('onclick') || '').match(/'([^']+)'/)?.[1];
      if (!q) continue;
      const p = new URLSearchParams(q.replace(/&amp;/g, '&'));
      const ymd = p.get('taishoymd'), period = Number(p.get('jigen')), code = p.get('jikanwaricd');
      if (!/^\d{8}$/.test(ymd || '') || !code) continue;
      const fields = {};
      const detail = await cwGet('/campusweb/campussquare.do?_flowExecutionKey=' + key + q.replace(/&amp;/g, '&'));
      for (const tr of detail.querySelectorAll('tr')) {
        if (tr.cells.length >= 2) fields[clean(tr.cells[0].textContent)] = clean(tr.cells[1].textContent);
      }
      key = flowKey(detail) || key;
      const cells = [...row.cells].map((c) => clean(c.textContent));
      changes.push({
        ref: `${ymd}-${period}-${code}`,
        date: `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`,
        period, code,
        kind: fields['変更区分'] || (row.className.includes('kyuko-kyuko') ? '休講' : ''),
        room: fields['教室'] || cells[cells.length - 1] || '',
        reason: fields['休講理由'] || '',
        makeup: fields['補講有無'] || '',
        remark: fields['備考'] || '',
      });
    }
    return changes;
  }

  // 今週の時間割（全情報）から、科目ごとの教室を読む
  async function fetchRooms() {
    let doc = await cwGet('/campusweb/campussquare.do?_flowId=KHW0001100-flow');
    doc = await cwPost({ _flowExecutionKey: flowKey(doc), _eventId: 'search', dispType: 'list', dispData: 'all' });
    const table = listTable(doc);
    if (!table) return [];
    const rooms = [];
    for (const row of [...table.rows].slice(1)) {
      const cells = [...row.cells].map((c) => clean(c.textContent));
      if (cells.length < 6) continue;
      const code = cells[2];
      const room = cells[cells.length - 1];
      if (/^[A-Za-z0-9]{1,20}$/.test(code) && room) rooms.push({ code, room });
    }
    return rooms;
  }

  // 履修登録・登録状況照会（RSW0001000）から、登録した科目を読む。1コマに2科目あることや、同じ科目が続くコマ（実験など）もある
  async function fetchRegistrations() {
    const m = new Date(today).getMonth() + 1;
    const half = m >= 4 && m <= 8 ? '前期' : '後期';
    let doc = await cwGet('/campusweb/campussquare.do?_flowId=RSW0001000-flow');
    const tab = [...doc.querySelectorAll('.rs-gakki-tab a')].find((a) => clean(a.textContent) === half);
    if (tab) doc = await cwGet(tab.getAttribute('href').replace(/^https?:\/\/[^/]+/, ''));
    const head = [...doc.querySelectorAll('td')].map((td) => clean(td.textContent)).find((t) => /^\d{4}年度\s*(前期|後期)$/.test(t));
    if (!head) throw new Error('履修登録状況の年度・学期が読めませんでした');
    const [, year, shownHalf] = head.match(/^(\d{4})年度\s*(前期|後期)$/);
    const grid = doc.querySelector('table.rishu-koma');
    if (!grid) throw new Error('履修登録状況の表が読めませんでした');
    const byCode = new Map();
    for (const tr of grid.rows) {
      const per = Number((clean(tr.cells[0]?.textContent).match(/^(\d)限$/) || [])[1]);
      if (!per) continue;
      [...tr.cells].slice(1, 7).forEach((td, i) => {
        const inner = td.querySelector('table.rishu-koma-inner td');
        if (!inner) return;
        const parts = inner.innerHTML.split(/<br\s*\/?>/i).map((h) => clean(parse(h).body.textContent)).filter(Boolean);
        for (let j = 0; j + 3 < parts.length; j += 4) {
          const [code, name, instructor, credits] = parts.slice(j, j + 4);
          if (!/^[A-Za-z0-9]{1,20}$/.test(code)) continue;
          const prev = byCode.get(code);
          if (prev && prev.day_of_week === i + 1) { prev.period = Math.min(prev.period, per); prev.period_end = Math.max(prev.period_end, per); continue; }
          byCode.set(code, { code, name, instructor, credits: parseFloat(credits) || null, day_of_week: i + 1, period: per, period_end: per });
        }
      });
    }
    // 集中講義など（曜日・時限のない科目）
    const extra = [...doc.querySelectorAll('table')].find((t) => /集中講義など/.test(t.textContent) && !t.querySelector('table.rishu-koma'));
    for (const tr of extra ? extra.querySelectorAll('tr') : []) {
      const c = [...tr.cells].map((td) => clean(td.textContent));
      const code = c.find((x) => /^[A-Za-z0-9]{6,20}$/.test(x));
      if (!code || byCode.has(code)) continue;
      const k = c.indexOf(code);
      byCode.set(code, { code, name: c[k + 1] || code, instructor: c[k + 2] || null, credits: parseFloat(c[k + 3]) || null, day_of_week: null, period: null, period_end: null });
    }
    return { year: Number(year), half: shownHalf, rows: [...byCode.values()] };
  }


  async function fetchBulletins() {
    const out = [];
    for (const genre of BULLETIN_GENRES) {
      const top = await cwGet('/campusweb/campussquare.do?_flowId=KJW0001100-flow');
      const links = [...top.querySelectorAll('a')].filter((a) => clean(a.textContent) === clean(genre) && /dispKeijiListGenre/.test(a.getAttribute('href') || ''));
      for (const link of links) {
        const list = await cwGet('/campusweb/' + link.getAttribute('href'));
        for (const tr of list.querySelectorAll('tr')) {
          const a = tr.querySelector('a[href*="_eventId=confirm"]');
          if (!a || tr.cells.length < 6) continue;
          const p = new URLSearchParams(a.getAttribute('href').split('?')[1]);
          const period = clean(tr.cells[4].textContent).match(/(\d{4}\/\d{2}\/\d{2}).*?(\d{4}\/\d{2}\/\d{2})/);
          const posted = clean(tr.cells[5].textContent).match(/(\d{4})\/(\d{2})\/(\d{2}) (\d{2}:\d{2}:\d{2})/);
          out.push({
            id: `${p.get('genrecd')}:${p.get('seqNo')}`,
            genre: clean(tr.cells[0].textContent),
            title: clean(a.textContent),
            shown_from: period ? period[1].replace(/\//g, '-') : null,
            shown_to: period ? period[2].replace(/\//g, '-') : null,
            posted_at: posted ? `${posted[1]}-${posted[2]}-${posted[3]}T${posted[4]}+09:00` : null,
          });
        }
      }
    }
    return out;
  }

  async function syncLmsInBackgroundTab() {
    if (!stale('lmsDoneAt', LMS_EVERY_MIN)) return 'already';
    const start = Date.now();
    const tab = GM_openInTab(LMS_ENTRY, { active: false, insert: true, setParent: true });
    for (let i = 0; i < 600; i++) {          // 最大5分待つ
      await sleep(500);
      if (Number(GM_getValue('lmsDoneAt', 0)) >= start) break;
    }
    try { tab.close(); } catch { /* already closed */ }
    return Number(GM_getValue('lmsDoneAt', 0)) >= start ? GM_getValue('lmsLastResult') : null;
  }

  // ───────────────────────── 実行 ─────────────────────────
  if (IN_FRAME) {
    // 枠の中：カレンダーの URL を拾うだけ（2分間、画面の変化も見る）
    await registerIcalIfShown();
    if (document.body) {
      let busy = false;
      const ob = new MutationObserver(() => { if (busy) return; busy = true; setTimeout(async () => { await registerIcalIfShown(); busy = false; }, 800); });
      ob.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['value', 'href'] });
      setTimeout(() => ob.disconnect(), 120000);
    }
    return;
  }
  if (location.hostname === 'lms.sirius.tuat.ac.jp') {
    await registerIcalIfShown();
    // 「公開(プライベート)」はボタンを押した後に URL が出ることがあるので、2分間は画面の変化を見て拾う
    if (document.body) {
      let busy = false;
      const ob = new MutationObserver(() => { if (busy) return; busy = true; setTimeout(async () => { await registerIcalIfShown(); busy = false; }, 800); });
      ob.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['value', 'href'] });
      setTimeout(() => ob.disconnect(), 120000);
    }
    GM_registerMenuCommand('📅 LMSカレンダーのURLを登録', async () => {
      const u = (window.prompt('LMS のカレンダー →「公開(プライベート)」に出る URL（…/access/calendar/opaq/…ics）を貼り付けてください') || '').trim();
      if (!u) return;
      try { await api('POST', 'ical-url', { url: u }); GM_setValue('icalUrl', u); toast('LMSカレンダーを登録しました'); }
      catch (err) { toast('登録に失敗しました：' + err.message, true); }
    });
    let running = false;
    const runLms = async (force) => {
      if (running || (!force && !stale('lmsDoneAt', LMS_EVERY_MIN))) return;
      if (!force && !stale('lmsRunningAt', 10)) return;
      running = true;
      GM_setValue('lmsRunningAt', Date.now());
      const result = { sent: 0, written: 0, errors: [] };
      try {
        const assignments = await lmsLoggedIn();
        if (!assignments) { if (force) toast('LMSにログインしていません', true); return; }
        const sites = await mySites();
        const items = [];
        try { items.push(...await lmsTaskItems(assignments, sites)); } catch (err) { result.errors.push('課題: ' + err.message); items.push(alertItem('lms', 'LMSの課題', '課題一覧を読めませんでした：' + err.message)); }
        try { items.push(...await materialItems(sites)); } catch (err) { result.errors.push('資料: ' + err.message); }
        if (force || stale('lmsPdfAt', 180)) {
          try { items.push(...await pdfDeadlineItems(sites)); GM_setValue('lmsPdfAt', Date.now()); }
          catch (err) { result.errors.push('PDF 資料: ' + err.message); }
        }
        if (force || stale('lmsPagesAt', 180)) {
          try { items.push(...await pageDeadlineItems(sites)); GM_setValue('lmsPagesAt', Date.now()); }
          catch (err) { result.errors.push('授業ページ: ' + err.message); }
        }
        const r = await send(dropTextDupes(items));
        result.sent = r.sent; result.written = r.written;
        await api('POST', 'log', { job: 'collector_lms', result: { sites: sites.length, items: items.length, ...r, errors: result.errors } }).catch(() => {});
        GM_setValue('lmsLastResult', result);
        GM_setValue('lmsDoneAt', Date.now());
        if (force || r.written || result.errors.length)
          toast(`LMSを取り込みました（新規・更新 ${r.written} 件）` + (result.errors.length ? '\n' + result.errors.join('\n') : ''), !!result.errors.length);
      } catch (err) {
        GM_setValue('lmsLastResult', { error: err.message });
        GM_setValue('lmsDoneAt', Date.now());
        toast('LMSの取り込みに失敗しました：' + err.message, true);
      } finally {
        running = false;
        GM_setValue('lmsRunningAt', 0);
      }
    };
    GM_registerMenuCommand('🔄 今すぐLMSを取り込む', () => runLms(true));
    floatButton('🔄 課題を取り込む', () => runLms(true));
    await runLms(false);
    // LMSを開いている間は5分ごとに確認（取り込みは1時間に1回まで）
    setInterval(() => runLms(false), 5 * 60000);
    return;
  }

  // CampusWeb のホーム画面だけで動かす
  const page = new URLSearchParams(location.search).get('page');
  if (page && page !== 'main') return;
  if (!document.querySelector('a[href*="page=logout"]')) return; // 未ログイン
  const forceNow = () => { GM_setValue('campusSyncedAt', 0); GM_setValue('lmsDoneAt', 0); location.reload(); };
  GM_registerMenuCommand('🔄 今すぐ取り込む（CampusWeb・LMS）', forceNow);
  floatButton('🔄 課題を取り込む', async () => forceNow());
  const campusDue = stale('campusSyncedAt', CAMPUS_EVERY_MIN);
  if (!campusDue && !stale('lmsDoneAt', LMS_EVERY_MIN)) return;

  const lines = [];
  toast('取り込み中…（LMSのタブが裏で開きます）');
  const lmsPromise = syncLmsInBackgroundTab();
  if (campusDue) try {
    const items = [];
    // 履修（時間割）：科目コード → 科目名 の対応にも使う
    let reg = null;
    try { reg = await fetchRegistrations(); } catch (err) { items.push(alertItem('campusweb', '履修登録状況', '履修登録状況を読めませんでした：' + err.message)); }
    const nameOf = Object.fromEntries((reg ? reg.rows : []).map((r) => [r.code, r.name]));
    let rooms = [];
    try { rooms = await fetchRooms(); } catch { /* 教室は任意 */ }
    const roomOf = Object.fromEntries(rooms.map((r) => [r.code, r.room]));
    if (reg) GM_setValue('coursePeriods', reg.rows.map((r) => ({ name: r.name, wd: r.day_of_week, p: r.period, pe: r.period_end }))); // LMS の休講などに時刻を付けるため
    for (const r of reg ? reg.rows : []) {
      items.push({ type: 'course', source: 'campusweb', source_id: `${reg.year}${reg.half}:${r.code}`, title: r.name, teacher: r.instructor, room: roomOf[r.code] || null, weekday: r.day_of_week, period: r.period });
    }
    let changes = [];
    try { changes = await fetchClassChanges(); } catch (err) { items.push(alertItem('campusweb', '休講・補講・教室変更', err.message)); }
    for (const c of changes) {
      const kind = /休講/.test(c.kind) ? 'cancel' : /補講/.test(c.kind) ? 'class' : 'change';
      const p = Math.min(Math.max(c.period, 1), 6) - 1;
      items.push({ type: 'session', source: 'campusweb', source_id: c.ref, kind, course_title: nameOf[c.code] || c.code,
        title: `${c.kind || '変更'}：${nameOf[c.code] || c.code}`, starts_at: `${c.date} ${PERIOD_START[p]}`, ends_at: `${c.date} ${PERIOD_END[p]}`,
        room: c.room || null, note: [c.reason, c.makeup && '補講：' + c.makeup, c.remark].filter(Boolean).join(' / ') || null });
    }
    let bulletins = [];
    try { bulletins = await fetchBulletins(); } catch (err) { items.push(alertItem('campusweb', '掲示', '掲示を読めませんでした：' + err.message)); }
    for (const b of bulletins) items.push({ type: 'bulletin', source: 'campusweb', source_id: b.id, course_title: b.genre, title: b.title, posted_at: b.posted_at });
    const r = await send(items);
    await api('POST', 'log', { job: 'collector_campusweb', result: { items: items.length, ...r } }).catch(() => {});
    GM_setValue('campusSyncedAt', Date.now());
    lines.push(`CampusWeb：新規・更新 ${r.written} 件（履修 ${reg ? reg.rows.length : 0} 科目・休講等 ${changes.length} 件・掲示 ${bulletins.length} 件）`);
  } catch (err) {
    toast('CampusWebの取り込みに失敗しました：' + err.message, true);
  }
  try {
    const lms = await lmsPromise;
    if (lms === 'already') { /* 1時間以内に取り込み済み */ }
    else if (lms && !lms.error) lines.push(`LMS：新規・更新 ${lms.written} 件`);
    else lines.push('LMS：取り込めませんでした' + (lms && lms.error ? '（' + lms.error + '）' : '（LMSを開くともう一度試します）'));
  } catch (err) {
    lines.push('LMS：' + err.message);
  }
  if (lines.length) toast('取り込みました\n' + lines.join('\n'));
})();
