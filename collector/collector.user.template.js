// ==UserScript==
// @name         課題見逃し防止：LMS・CampusWeb 取り込み（農工大・提供版）
// @namespace    tuat-dist
// @version      1.1.1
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
  // ───────────────────────── LMS ─────────────────────────
  const LMS_SITE = 'https://lms.sirius.tuat.ac.jp/portal/site/';
  const pagesCache = {};
  async function toolUrl(site, toolId) {
    if (!(site in pagesCache)) {
      pagesCache[site] = fetch('/direct/site/' + site + '/pages.json', { credentials: 'include' })
        .then((r) => (r.ok ? r.json() : [])).catch(() => []);
    }
    const pages = await pagesCache[site];
    const only = pages.find((p) => (p.tools || []).length === 1 && p.tools[0].toolId === toolId);
    const tool = only ? only.tools[0] : pages.flatMap((p) => p.tools || []).find((t) => t.toolId === toolId);
    return tool ? LMS_SITE + site + '/tool/' + tool.id : LMS_SITE + site;
  }
  async function assignmentUrl(site, id) {
    const page = await toolUrl(site, 'sakai.assignment.grades');
    try {
      const r = await fetch('/direct/assignment/deepLink/' + site + '/' + id + '.json', { credentials: 'include' });
      const open = r.ok && !!(await r.json()).data?.assignmentUrl;
      if (open && page.includes('/tool/')) return page + '?assignmentReference=/assignment/a/' + site + '/' + id + '&sakai_action=doView_submission';
    } catch { /* fall back to the assignments page */ }
    return page;
  }

  async function lmsLoggedIn() {
    const res = await fetch('/direct/assignment/my.json', { credentials: 'include' });
    if (!res.ok || !(res.headers.get('content-type') || '').includes('json')) return null;
    return (await res.json()).assignment_collection || [];
  }

  // 自分の提出が「提出済み」になっているか（下書き保存だけのものは含めない）
  function isSubmitted(a) {
    return (a.submissions || []).some((s) => s && s.submitted === true && !s.draft
      && (s.dateSubmitted || s.submittedDate || s.dateSubmittedEpochSeconds || s.userSubmission !== false));
  }

  // Sakai の更新日時は、数値（ミリ秒）や "yyyyMMddHHmmssSSS"（UTC）で来ることがある
  function sakaiDate(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number') return new Date(v).toISOString();
    const s = String(v);
    const m = s.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{3})?$/);
    if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +(m[7] || 0))).toISOString();
    const t = Date.parse(s);
    return Number.isNaN(t) ? null : new Date(t).toISOString();
  }

  // 自分の LMS 科目（サイト）の一覧。学期の情報があれば今の学期のものだけにする
  async function mySites() {
    const r = await fetch('/direct/site.json?_limit=300', { credentials: 'include' });
    if (!r.ok) throw new Error('LMS の科目一覧が読めませんでした');
    const all = ((await r.json()).site_collection || []).filter((s) => s.type === 'course' || s.type === 'project');
    const y = today.slice(0, 4), m = +today.slice(5, 7);
    const ay = m <= 3 ? +y - 1 : +y;                  // 年度
    // 農工大の LMS は科目名の先頭に「['26月1]」のように年度（下2桁）が付く。今年度のものと、年度の付かないサイトだけにする
    const yearOf = (t) => { const mm = String(t || '').match(/^\s*\[\s*'?(\d{2})/); return mm ? 2000 + +mm[1] : null; };
    const list = all.filter((s) => { const yy = yearOf(s.title); return yy === null || yy === ay; });
    return list.map((s) => ({ id: s.id, title: String(s.title || s.id).trim() }));
  }

  async function lmsTaskItems(assignments, sites) {
    const now = Date.now();
    const titleOf = Object.fromEntries(sites.map((s) => [s.id, s.title]));
    const ids = sites.map((s) => s.id);
    const targets = [];
    for (const a of assignments) {
      if (!ids.includes(a.context) || a.draft) continue;
      const due = sakaiDate(a.dueTimeString || a.dueTime || a.closeTimeString || a.closeTime); // 表示用の文字列でなく ISO にして送る
      if (!due) continue;
      const submitted = isSubmitted(a);
      const dueMs = new Date(due).getTime();
      // 締切を過ぎた未提出は送らない（本人決定 12/9：出欠確認など LMS 上だけ未提出のものが多いため）。提出済みは14日以内だけ
      if (dueMs < now && !(submitted && dueMs > now - 14 * 864e5)) continue;
      targets.push({ a, due, submitted });
    }
    const items = await pool(targets, 6, async ({ a, due, submitted }) => ({
      type: 'task', source: 'lms', source_id: 'asg:' + a.id, kind: 'assignment', title: a.title, due_at: due,
      done: submitted, url: await assignmentUrl(a.context, a.id), course_title: titleOf[a.context],
    }));
    const alerts = [];
    const quizzes = await pool(ids, 6, async (site) => {
      const out = [];
      try {
        const r = await fetch('/direct/sam_pub/context/' + site + '.json', { credentials: 'include' });
        if (!r.ok) return out;
        for (const q of (await r.json()).sam_pub_collection || []) {
          const dueMs = q.dueDate || q.retractDate;
          if (!dueMs || dueMs < now) continue;
          out.push({ type: 'task', source: 'lms', source_id: 'quiz:' + q.publishedAssessmentId, kind: 'quiz', title: '小テスト: ' + q.title,
            due_at: new Date(dueMs).toISOString(), url: await toolUrl(site, 'sakai.samigo'), course_title: titleOf[site] });
        }
      } catch { alerts.push(alertItem('lms', '小テスト：' + titleOf[site], 'この科目の小テストを読めませんでした')); }
      return out;
    });
    return [...items, ...quizzes.flat(), ...alerts];
  }

  // 資料は一覧（題名・場所）だけ送る。ファイルはダウンロードしない
  async function listMaterials(sites) {
    const perSite = await pool(sites, 6, async (site) => {
      const items = [];
      let r;
      try { r = await fetch('/direct/content/site/' + site + '.json', { credentials: 'include' }); } catch { return items; }
      if (!r.ok || !(r.headers.get('content-type') || '').includes('json')) return items;
      const prefix = 'https://lms.sirius.tuat.ac.jp/access/content/group/' + site + '/';
      const all = ((await r.json()).content_collection || []).map((c) => ({
        ...c, url: String(c.url || '').replace('https://lms.sirius.tuat.ac.jp:443/', 'https://lms.sirius.tuat.ac.jp/'),
      }));
      // 「ダウンロードしないで」と書かれたフォルダ（その中身もすべて保存しない）
      const banned = all.filter((c) => c.type === 'collection' && NO_DOWNLOAD.test(`${c.title || ''} ${c.description || ''}`)).map((c) => c.url);
      for (const c of all) {
        const url = c.url;
        if (!url.startsWith(prefix) || url.endsWith('/')) continue;
        if (c.type === 'collection' || c.hidden === true || c.visible === false) continue;
        let path;
        try { path = decodeURIComponent(url.slice(prefix.length)); } catch { path = url.slice(prefix.length); }
        const title = c.title || path.split('/').pop();
        const noDownload = NO_DOWNLOAD.test(`${title} ${path} ${c.description || ''}`) || banned.some((b) => url.startsWith(b.endsWith('/') ? b : b + '/'));
        items.push({ url, site, title, path, size: Number(c.size) || null, modified_at: sakaiDate(c.modifiedDate), noDownload });
      }
      return items;
    });
    return perSite.flat();
  }

  async function materialItems(sites) {
    const titleOf = Object.fromEntries(sites.map((s) => [s.id, s.title]));
    return (await listMaterials(sites.map((s) => s.id))).map((it) => ({
      type: 'material', source: 'lms', source_id: it.url, title: it.title, url: it.url, course_title: titleOf[it.site], no_download: it.noDownload,
    }));
  }

  // ───── PDF 資料の中に書かれた締切（1.1.0〜） ─────
  // ・資料は保存しない。ブラウザの中で文字を読み、「締切・期限・提出」と日付が同じ行にあるものだけを課題として送る（本文は送らない）
  // ・「ダウンロードしないで」とある資料は開かない。15MB まで、1回 15 件まで、前に読んだ版は読み直さない
  const PDF_DUE = /期限|締切|締め切り|〆切|提出|deadline|due/i;
  const PDF_TIME = /(\d{1,2})[:：時](\d{2})?分?/;
  async function pdfText(url) {
    const r = await fetch(url, { credentials: 'include' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const doc = await pdfjsLib.getDocument({ data: new Uint8Array(await r.arrayBuffer()), isEvalSupported: false,
      cMapUrl: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/cmaps/', cMapPacked: true }).promise;
    const pages = [];
    for (let n = 1; n <= Math.min(doc.numPages, 30); n++) {
      const tc = await (await doc.getPage(n)).getTextContent();
      // 同じ高さの文字を1行にまとめる
      const rows = new Map();
      for (const it of tc.items) { const y = Math.round((it.transform || [0, 0, 0, 0, 0, 0])[5]); rows.set(y, (rows.get(y) || '') + it.str); }
      pages.push([...rows.entries()].sort((a, b) => b[0] - a[0]).map(([, t]) => t.normalize('NFKC').replace(/\s+/g, ' ').trim()).filter(Boolean));
    }
    doc.destroy();
    return pages;
  }
  async function pdfDeadlineItems(sites) {
    if (typeof pdfjsLib === 'undefined') return [alertItem('lms_pdf', 'PDF 資料', 'PDF を読む部品を読み込めませんでした。PDF の中の締切は確認できていません')];
    const titleOf = Object.fromEntries(sites.map((s) => [s.id, s.title]));
    const key = 'pdfDone:' + API;
    const doneMap = GM_getValue(key, {});
    const since = jstDate(new Date(Date.now() - 150 * 864e5));
    const list = (await listMaterials(sites.map((s) => s.id)))
      .filter((m) => !m.noDownload && /\.pdf$/i.test(m.path) && (m.size || 0) <= 15e6 && (!m.modified_at || m.modified_at.slice(0, 10) >= since));
    const sig = (m) => `${m.size || ''}|${m.modified_at || ''}`;
    const todo = list.filter((m) => doneMap[m.url] !== sig(m)).slice(0, 15);
    const items = [];
    await pool(todo, 2, async (m) => {
      try {
        const pages = await pdfText(m.url);
        let n = 0;
        pages.forEach((lines, pi) => lines.forEach((line, li) => {
          if (n >= 10 || line.length > 200) return;
          const near = line + ' ' + (lines[li + 1] || ''); // 「提出期限」の次の行に日付があることも多い
          if (!PDF_DUE.test(line)) return;
          const dm = near.match(SCHED_DATE);
          const date = dm && schedDate(dm);
          if (!date || date < today) return;
          if (/(小テスト|試験)の?(日|日程)|授業日|休講/.test(line) && !/提出|締切|期限/.test(line)) return;
          const tm = near.slice(near.indexOf(dm[0]) + dm[0].length).match(PDF_TIME);
          const time = tm && +tm[1] <= 24 ? `${String(Math.min(+tm[1], 23)).padStart(2, '0')}:${tm[2] || '00'}` : '23:59';
          n++;
          items.push({ type: 'task', source: 'lms_pdf', source_id: 'pdf:' + hashOf(m.url) + ':' + date + ':' + hashOf(line), kind: 'other',
            title: '【資料】' + line.replace(SCHED_DATE, '').replace(/^[\s・:：\-－]+/, '').slice(0, 50), due_at: `${date} ${time}`, estimated: !tm,
            url: m.url, course_title: titleOf[m.site], note: `資料「${m.title}」${pi + 1}ページより：「${near.slice(0, 160)}」${tm ? '' : '（時刻の記載なし。23:59 で仮置き）'}` });
        }));
        doneMap[m.url] = sig(m);
      } catch (err) {
        items.push(alertItem('lms_pdf', `${titleOf[m.site]}：${m.title}`, `PDF を読めませんでした（${err.message}）。中に締切が書かれていないか目で確認してください`));
      }
    });
    GM_setValue(key, doneMap);
    return items;
  }

  // ───── LMSの「授業」ページ（レッスン）本文にあるフォームの締切 ─────
  // 課題ツールに出ない提出物（Googleフォーム・Microsoft Formsのリンク＋本文の「期限 12/16（月）23:59」など）を課題として送る。
  // 締切が見つからないフォームは送らない。同じフォームはURLで1件にまとめる（DB側）。
  const PAGES_EVERY_MIN = 180;
  // 日付の手がかりのないフォーム（記録用）
  let formsNoDate = [];
  const FORM_URL = /^https?:\/\/(docs\.google\.com\/forms\/|forms\.gle\/|forms\.office\.com\/|forms\.microsoft\.com\/|forms\.cloud\.microsoft\/)/i;
  const WEEKDAYS = '日月火水木金土';
  const DUE_RES = [
    /(?:提出期限|回答期限|期限|締切り?|締め切り|〆切り?|しめきり)[^0-9\n]{0,10}(?:(\d{4})[年/.\-])?(\d{1,2})[月/.\-](\d{1,2})日?\s*(?:[（(]\s*([日月火水木金土])\s*(?:曜日?)?\s*[）)])?\s*(?:(\d{1,2})(?::|時)(\d{2})?分?)?/g,
    /(?:(\d{4})[年/.\-])?(\d{1,2})[月/](\d{1,2})日?\s*(?:[（(]\s*([日月火水木金土])\s*(?:曜日?)?\s*[）)])?\s*(?:(\d{1,2})(?::|時)(\d{2})?分?)?\s*(?:まで|中に|〆|締切)/g,
  ];
  const GENERIC_LINK = /^(こちら|ここ|リンク|link|here|click|フォーム|google\s*form|回答|提出)$/i;

  function findDue(text, anchorAt) {
    let best = null;
    for (const re of DUE_RES) {
      re.lastIndex = 0;
      for (let m; (m = re.exec(text));) {
        const [, y, mo, d, wd, hh, mm] = m;
        const month = +mo, day = +d;
        if (month < 1 || month > 12 || day < 1 || day > 31) continue;
        const dist = Math.abs(m.index - anchorAt);
        if (!best || dist < best.dist) best = { y: y && +y, month, day, wd, hh: hh != null ? +hh : null, mm: mm != null ? +mm : 0, dist, raw: m[0].trim() };
      }
    }
    if (!best) return null;
    const [ty, tm, td] = today.split('-').map(Number);
    let year = best.y || ty;
    // 年が書いていなければ、60日より前になる日付は来年とみなす（12月に「1/20」と書かれた場合など）
    if (!best.y && Date.UTC(year, best.month - 1, best.day) < Date.UTC(ty, tm - 1, td) - 60 * 864e5) year += 1;
    let hh = best.hh, mm = best.mm;
    if (hh == null || hh >= 24) { hh = 23; mm = 59; }
    const pad = (n) => String(n).padStart(2, '0');
    let date = new Date(Date.UTC(year, best.month - 1, best.day));
    const actual = WEEKDAYS[date.getUTCDay()];
    let warn = null;
    if (best.wd && best.wd !== actual) {
      // 曜日が合わないときは、書かれた曜日のいちばん近い日と日付のうち、早いほうを締切にする（見逃さないため）
      const want = WEEKDAYS.indexOf(best.wd);
      const shift = [0, -1, 1, -2, 2, -3, 3].find((k) => (date.getUTCDay() + k + 7) % 7 === want);
      const alt = new Date(date.getTime() + shift * 864e5);
      const md = (x) => `${x.getUTCMonth() + 1}/${x.getUTCDate()}`;
      if (alt < date) date = alt;
      warn = `⚠ 曜日が合いません：本文は「${best.month}/${best.day}（${best.wd}）」ですが、${best.month}/${best.day}は${actual}曜日です（${best.wd}曜日なら${md(alt)}）。見逃さないよう早いほうの${md(date)}で登録しました。`;
    }
    const due = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}T${pad(hh)}:${pad(mm)}:00+09:00`;
    return { due, raw: best.raw, warn };
  }

  // 要素の文字（段落ごとに改行）と、その中のフォームのリンクの位置
  const BLOCK = /^(P|DIV|LI|UL|OL|H[1-6]|TR|TD|TH|TABLE|BR|SECTION|ARTICLE|BLOCKQUOTE|DD|DT)$/;
  function textWithLinks(root) {
    let text = '';
    const links = [];
    (function walk(n) {
      if (n.nodeType === 3) { text += n.nodeValue.normalize('NFKC'); return; }
      if (n.nodeType !== 1) return;
      const block = BLOCK.test(n.tagName);
      if (block) text += '\n';
      if (n.tagName === 'A' && FORM_URL.test(n.getAttribute('href') || '')) links.push({ a: n, at: text.length });
      for (const c of n.childNodes) walk(c);
      if (block) text += '\n';
    })(root);
    return { text, links };
  }

  // リンクのまわり（広がりすぎない範囲）で締切を探す。ほかのフォームのほうが近い締切は使わない
  function dueFor(a) {
    let el = a;
    for (let i = 0; i < 5 && el.parentElement; i++) {
      el = el.parentElement;
      const { text, links } = textWithLinks(el);
      if (text.length > 2500) break;
      const me = links.find((l) => l.a === a);
      if (!me) continue;
      for (const re of DUE_RES) {
        re.lastIndex = 0;
        for (let m; (m = re.exec(text));) {
          const nearest = links.reduce((x, l) => (Math.abs(l.at - m.index) < Math.abs(x.at - m.index) ? l : x));
          if (nearest !== me) continue;
          const found = findDue(m[0], 0);
          if (found) return { found, text, at: me.at };
        }
      }
    }
    return null;
  }

  // 本文にURLが文字のまま書かれている場合（リンクになっていない）も拾えるよう、リンクに置き換える
  const FORM_URL_IN_TEXT = /https?:\/\/(?:docs\.google\.com\/forms\/|forms\.gle\/|forms\.office\.com\/|forms\.microsoft\.com\/|forms\.cloud\.microsoft\/)[^\s"'<>）)」]+/gi;
  function linkifyForms(doc) {
    const walker = doc.createTreeWalker(doc.body || doc, 4);
    const nodes = [];
    for (let n; (n = walker.nextNode());) {
      if (n.parentElement && !n.parentElement.closest('a, script, style, textarea') && FORM_URL_IN_TEXT.test(n.nodeValue)) nodes.push(n);
      FORM_URL_IN_TEXT.lastIndex = 0;
    }
    for (const n of nodes) {
      const frag = doc.createDocumentFragment();
      let last = 0;
      n.nodeValue.replace(FORM_URL_IN_TEXT, (url, at) => {
        frag.append(n.nodeValue.slice(last, at));
        const a = doc.createElement('a');
        a.setAttribute('href', url);
        a.textContent = url;
        frag.append(a);
        last = at + url.length;
        return url;
      });
      frag.append(n.nodeValue.slice(last));
      n.replaceWith(frag);
    }
  }

  // fallback：締切もページ名の日付もないときに使う仮の締切（例：お知らせの掲載日＋7日）{ date: 'YYYY-MM-DD', why: '…' }
  function formsIn(doc, site, pageUrl, pageTitle, fallback) {
    linkifyForms(doc);
    const out = [];
    for (const a of doc.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href') || '';
      if (!FORM_URL.test(href)) continue;
      let hit = dueFor(a);
      // 締切が書かれていないフォームは、ページ名の日付（例「第9回/Class9(12/02)」＝授業日）を締切として仮に登録する（見逃さないため）
      if (!hit) {
        const pm = (pageTitle || '').normalize('NFKC').match(/(\d{1,2})[/月](\d{1,2})/);
        let f = pm && findDue(`期限 ${pm[1]}/${pm[2]}`, 0);
        // 年の書いていない授業日が来年扱いになったら（過ぎた回）、今年に戻す（過ぎていても授業日のまま。DB側で古すぎるものは入れない）
        if (f && f.due.slice(0, 4) !== today.slice(0, 4) && !(today.slice(5, 7) === '12' && +pm[1] <= 2)) f.due = today.slice(0, 4) + f.due.slice(4);
        if (f) {
          f.raw = `ページ名「${pageTitle}」`;
          f.warn = '【推定】締切の記載がないため、授業日当日（ページ名の日付）を締切にしました。本当の締切を確認してください。';
        } else if (fallback) {
          f = { due: fallback.date + 'T23:59:00+09:00', raw: fallback.why, warn: `【推定】締切の記載がないため、授業日当日とみなして${fallback.why}を締切にしました。本当の締切を確認してください。` };
        } else {
          // 日付の手がかりがまったくないフォーム：初めて見つけた日を授業日とみなして、その日を締切にする（毎回ずれないよう、見つけた日を覚えておく）。
          // （以前は最初の取り込みで既にあったものを除外していたが、見逃しになるので全部候補にする。提出済みなら「終わった」で完了にする）
          formsNoDate.push({ site, href });
          const seenKey = 'formSeen:' + href;
          const first = GM_getValue(seenKey, '') || today;
          GM_setValue(seenKey, first);
          f = { due: first + 'T23:59:00+09:00', raw: `日付の記載なし（${first}に発見）`, warn: '【推定】締切も日付も書かれていないため、見つけた日を授業日とみなして当日を締切にしました。本当の締切を確認してください。' };
        }
        if (!f) continue;
        f.estimated = true;
        const tw = textWithLinks(a.parentElement && a.parentElement.parentElement || a.parentElement || a);
        const me = tw.links.find((l) => l.a === a);
        hit = { found: f, text: tw.text, at: me ? me.at : 0 };
      }
      const { found, text, at } = hit;
      let title = (a.textContent || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
      if (!title || title.length > 80 || FORM_URL.test(title) || GENERIC_LINK.test(title)) {
        // リンクより前の、いちばん近い見出しらしい行（締切の行は除く）
        const lines = text.slice(0, at).split('\n').map((l) => l.trim()).filter((l) => l.length >= 2 && !FORM_URL.test(l) && !l.includes(found.raw));
        title = ([...lines].reverse().find((l) => /第\s*\d+\s*回|レポート|課題|感想|アンケート|小テスト|提出|フォーム|コメント|出席/.test(l)) || lines[lines.length - 1] || 'フォーム提出').slice(0, 60);
      }
      if (pageTitle && !title.includes(pageTitle)) title = `${title}（${pageTitle}）`;
      const note = [`根拠：「${found.raw}」`, found.warn].filter(Boolean).join('\n');
      out.push({ site, url: href, title: title.slice(0, 200), due: found.due, page_url: pageUrl, note, estimated: !!found.estimated });
    }
    return out;
  }

  // レッスン（「授業」ページ）の本文（テキスト項目）を、下の階層のページも含めて集める。
  // 画面のHTMLは「最後に開いたページ」を返すので使わず、状態を持たない /direct/lessons の JSON を読む。
  async function lessonTexts(site) {
    const getJson = async (path) => { try { const r = await fetch(path, { credentials: 'include' }); return r.ok ? await r.json() : null; } catch { return null; } };
    const esc = (v) => String(v || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
    const list = await getJson('/direct/lessons/site/' + site + '.json');
    const texts = [];
    const seen = new Set();
    let fetched = 0;
    // 1ページ分を、画面の順に1つのHTMLにまとめる（本文・リンク・埋め込みのフォームを並べる。締切はリンクの近くの文から探す）
    async function walk(node, id, title, depth) {
      const parts = [];
      const subs = [];
      for (const it of node.contentsList || []) {
        if (it.type === 2) { subs.push(it); continue; }
        if (it.type === 5 && it.html) parts.push('<div>' + it.html + '</div>');
        else if (it.url && /^https?:/i.test(it.url)) {
          const label = it.name && !/^https?:/i.test(it.name) ? it.name : (it.description || it.url);
          parts.push(`<p><a href="${esc(it.url)}">${esc(label)}</a> ${label === it.description ? '' : esc(it.description)}</p>`);
        }
        else if (it.description) parts.push(`<p>${esc(it.name)} ${esc(it.description)}</p>`);
      }
      if (parts.length) texts.push({ id, title, html: parts.join('\n') });
      for (const it of subs) {
        if (seen.has(it.id) || depth >= 4) continue;
        seen.add(it.id);
        let child = (it.contentsList && it.contentsList.length) ? it : null;
        if (!child && it.contentsURL && fetched < 80) { fetched++; child = await getJson(new URL(it.contentsURL).pathname + '.json'); }
        if (child) await walk(child, it.id, (it.name || title || '').trim(), depth + 1);
      }
    }
    for (const l of (list && list.lessons_collection) || []) {
      const top = await getJson('/direct/lessons/lesson/' + l.id + '.json');
      if (top) await walk(top, 'top' + l.id, (l.lessonTitle || '').trim(), 0);
    }
    return texts;
  }

  // ───── 授業ページ・お知らせから授業スケジュール（休講・オンデマンド・試験）を読む（1.0.9〜） ─────
  // ・ページ名に授業日があり、ページ名か本文の冒頭に休講・オンデマンド・試験の語があれば、その日の状態にする
  // ・本文やお知らせの1行に「日付＋休講／オンデマンド／試験」があれば、その日の状態にする（例「1/27 期末試験」「12/16は休講」）
  // ・小テスト・締切の行・解説や返却は試験にしない。補講・振替は時刻が分からないので登録せず「要確認」として知らせる
  // ・同じ科目・同じ日は 試験 > 休講 > オンデマンド。通常の回は送らない。今日から180日まで
  const SCHED_DATE = /(?:(\d{4})[年/.\-](\d{1,2})[月/.\-](\d{1,2})|(?<![\d/])(\d{1,2})[月/](\d{1,2})(?![\d/]))日?/;
  const SCHED_CANCEL = /休講/;
  const SCHED_ONDEMAND = /オンデマンド|動画(?:を)?視聴|録画(?:を)?視聴|教室での授業(?:は)?(?:なし|ありません|行いません)|対面(?:授業)?(?:は)?(?:なし|ありません|行いません)/;
  const SCHED_EXAM = /(?:期末|中間|定期|最終)?(?:試験|テスト|考査)/;
  const SCHED_NOT_EXAM = /解説|返却|結果|小テスト|確認テスト|ミニテスト|単語テスト|テスト(?:の)?提出|試験範囲の|入試|検定|模試|追試験の申請|過去の試験/;
  const SCHED_DEADLINE = /期限|締切|締め切り|〆切|まで(?:に)?提出/;
  const SCHED_MAKEUP = /補講|振替|振り替え/;
  const SCHED_RANK = { exam: 0, cancel: 1, ondemand: 2 };
  const SCHED_WORD = { exam: '試験', cancel: '休講', ondemand: 'オンデマンド' };

  function schedDate(m) {
    const y = m[1], month = +(m[2] || m[4]), day = +(m[3] || m[5]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const [ty, tm] = today.split('-').map(Number);
    // 年が書いていなければ、秋に書かれた1〜3月は翌年、年明けに書かれた9〜12月は前の年
    let year = y ? +y : ty;
    if (!y && tm >= 9 && month <= 3) year = ty + 1;
    if (!y && tm <= 3 && month >= 9) year = ty - 1;
    const dt = new Date(Date.UTC(year, month - 1, day));
    if (dt.getUTCMonth() !== month - 1) return null;
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }
  function schedStatus(s) {
    if (SCHED_CANCEL.test(s)) return 'cancel';
    if (SCHED_EXAM.test(s) && !SCHED_NOT_EXAM.test(s) && !SCHED_DEADLINE.test(s)) return 'exam';
    if (SCHED_ONDEMAND.test(s)) return 'ondemand';
    return null;
  }
  // t: { title, html }（授業ページ1枚、またはお知らせ1件）
  function scheduleIn(t) {
    const rows = [], makeups = [];
    const doc = new DOMParser().parseFromString('<div>' + (t.html || '') + '</div>', 'text/html');
    const lines = textWithLinks(doc.body || doc).text.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter((l) => l.length >= 2 && l.length <= 200);
    const title = String(t.title || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
    const tm = title.match(SCHED_DATE);
    const tDate = tm && schedDate(tm);
    if (tDate) {
      const head = lines.slice(0, 5).join(' ');
      const st = schedStatus(title) || (/休講|オンデマンド(?:に変更|で実施|形式|授業)|教室での授業(?:は)?(?:なし|ありません|行いません)/.test(head) ? schedStatus(head) : null);
      if (st) rows.push({ date: tDate, kind: st, label: title.slice(0, 60), evidence: (schedStatus(title) ? title : head).slice(0, 120) });
    }
    for (const line of lines) {
      const m = line.match(SCHED_DATE);
      const date = m && schedDate(m);
      if (!date) continue;
      const st = schedStatus(line);
      if (st) rows.push({ date, kind: st, label: `（${title.slice(0, 40)}より）`, evidence: line.slice(0, 120) });
      else if (SCHED_MAKEUP.test(line) && date >= today) makeups.push(line.slice(0, 120));
    }
    return { rows, makeups };
  }
  // CampusWeb の履修（曜日・時限）から、LMS の科目名に合う授業を探す
  const normName = (s) => String(s || '').normalize('NFKC').replace(/[\s()（）\[\]［］]/g, '').toLowerCase();
  function classSlot(siteTitle, date) {
    const t = normName(siteTitle);
    const c = GM_getValue('coursePeriods', []).find((x) => x.name && normName(x.name).length >= 2 && t.includes(normName(x.name)));
    if (!c || !c.wd || !c.p) return { known: false };
    const wd = ((new Date(date + 'T00:00:00Z').getUTCDay() + 6) % 7) + 1;
    if (wd !== c.wd) return { known: true, classDay: false };
    const p = Math.min(Math.max(c.p, 1), 6) - 1, pe = Math.min(Math.max(c.pe || c.p, 1), 6) - 1;
    return { known: true, classDay: true, start: PERIOD_START[p], end: PERIOD_END[pe] };
  }
  function scheduleItems(site, siteTitle, texts, readAll) {
    const best = new Map(), items = [];
    const last = jstDate(new Date(Date.now() + 180 * 864e5));
    const makeups = [];
    for (const t of texts) {
      let sc;
      try { sc = scheduleIn(t); } catch { continue; } // スケジュールが読めなくても締切は続ける
      makeups.push(...sc.makeups.map((m) => `${t.title || ''}：${m}`));
      for (const r of sc.rows) {
        if (r.date < today || r.date > last) continue;
        const prev = best.get(r.date);
        if (!prev || SCHED_RANK[r.kind] < SCHED_RANK[prev.kind]) best.set(r.date, r);
      }
    }
    for (const r of best.values()) {
      const slot = classSlot(siteTitle, r.date);
      if (slot.known && !slot.classDay) { // 試験も休講も授業日にしかない。授業のない曜日なら登録せず、目で確かめてもらう
        items.push(alertItem('lms_page', `${siteTitle}：日程 ${r.date}`, `授業のない曜日（${r.date}）に「${SCHED_WORD[r.kind]}」の記述があります。登録していません：${r.evidence}`));
        continue;
      }
      const timed = slot.known && slot.classDay;
      items.push({ type: 'session', source: 'lms_page', source_id: `sched:${site}:${r.date}`, kind: r.kind, course_title: siteTitle,
        title: `${SCHED_WORD[r.kind]}：${siteTitle}`, starts_at: timed ? `${r.date} ${slot.start}` : r.date, ends_at: timed ? `${r.date} ${slot.end}` : null,
        note: `LMSの授業ページ・お知らせから自動取得${timed ? '' : '（時刻は不明。授業の時限を確認してください）'} ${r.label}\n根拠：「${r.evidence}」`.slice(0, 1000) });
    }
    // 前に見つけた休講・オンデマンド・試験の記述が消えたら、1回だけ知らせる（自動では消さない）。授業ページとお知らせを両方読めたときだけ
    const key = 'schedSeen:' + API + site;
    const nowKeys = [...best.values()].map((r) => r.date + ':' + r.kind);
    if (readAll) {
      for (const k of GM_getValue(key, [])) {
        const [date, kind] = k.split(':');
        if (date >= today && !nowKeys.includes(k))
          items.push(alertItem('lms_page', `${siteTitle}：日程 ${date} 消えた`, `${date} の「${SCHED_WORD[kind] || kind}」の記述が授業ページ・お知らせから見つからなくなりました。予定が戻った可能性があります。確認してください`));
      }
      GM_setValue(key, nowKeys);
    }
    for (const m of [...new Set(makeups)].slice(0, 5))
      items.push(alertItem('lms_page', `${siteTitle}：日程 ${hashOf(m)}`, `補講・振替の記述があります（時刻が分からないので登録していません）：${m}`));
    return items;
  }

  async function pageDeadlineItems(sites) {
    const titleOf = Object.fromEntries(sites.map((s) => [s.id, s.title]));
    const items = [];
    formsNoDate = [];
    const reviewSet = new Set(GM_getValue('reviewForms', []));
    await pool(sites.map((s) => s.id), 4, async (site) => {
      const firstScan = !GM_getValue('pagesBaseline:' + API + site, 0);
      let texts = [], readAll = true;
      try { texts = await lessonTexts(site); } catch { readAll = false; items.push(alertItem('lms', '授業ページ：' + titleOf[site], '授業ページを読めませんでした')); }
      const lessonPortal = texts.length ? await toolUrl(site, 'sakai.lessonbuildertool') : null;
      texts.forEach((t) => { t.portal = lessonPortal; });
      try {
        const r = await fetch('/direct/announcement/site/' + site + '.json?n=100&d=60', { credentials: 'include' });
        if (r.ok) {
          const annPortal = await toolUrl(site, 'sakai.announcements');
          for (const an of (await r.json()).announcement_collection || []) {
            const posted = Number(an.createdOn || an.releaseDate || 0);
            const day = posted ? jstDate(new Date(posted)) : null;
            texts.push({ id: 'ann:' + an.id, title: 'お知らせ「' + String(an.title || '').trim().slice(0, 40) + '」', html: an.body || '', portal: annPortal,
              fallback: day && { date: day, why: `お知らせの掲載日（${day}）` } });
            // お知らせは掲示としても送る（本文は先頭だけ）
            items.push({ type: 'bulletin', source: 'lms', source_id: 'ann:' + an.id, course_title: titleOf[site], title: String(an.title || '(題名なし)').trim(),
              body: new DOMParser().parseFromString(an.body || '', 'text/html').body.textContent.replace(/\s+/g, ' ').trim().slice(0, 2000),
              posted_at: posted ? new Date(posted).toISOString() : null, url: annPortal });
          }
        }
        else readAll = false;
      } catch { readAll = false; items.push(alertItem('lms', 'お知らせ：' + titleOf[site], 'お知らせを読めませんでした')); }
      items.push(...scheduleItems(site, titleOf[site], texts, readAll));
      for (const t of texts) {
        const doc = new DOMParser().parseFromString('<div>' + t.html + '</div>', 'text/html');
        const found = formsIn(doc, site, t.portal, t.title, t.fallback);
        const yesterday = jstDate(new Date(Date.now() - 864e5));
        // その科目を初めて読んだときに見つかった「日付の手がかりが無いフォーム」は、締切一覧ではなく「要確認」に回す
        const noDate = new Set(formsNoDate.filter((x) => x.site === site).map((x) => x.href));
        if (firstScan) for (const h of noDate) reviewSet.add(h);
        for (const f of found) {
          if (f.due.slice(0, 10) < yesterday) continue; // 過ぎた締切は送らない
          items.push({ type: 'task', source: 'lms_page', source_id: 'form:' + f.url.slice(0, 280), kind: 'form', title: f.title, due_at: f.due,
            estimated: f.estimated, url: f.url, note: f.note, course_title: titleOf[site], review: reviewSet.has(f.url) });
        }
        // 本文が変わったのに締切が読めなかったページは「読めなかった」として残す
        const body = (doc.body ? doc.body.textContent : '').replace(/\s+/g, ' ').trim();
        const sig = body.length + ':' + hashOf(body);
        const key = 'lessonSig:' + site + ':' + t.id;
        const before = GM_getValue(key, null);
        GM_setValue(key, sig);
        if (before !== sig && !found.length && /(期限|締切|締め切り|〆切|提出|フォーム|forms)/i.test(body) && (before || /(期限|締切|締め切り|〆切)/.test(body)))
          items.push(alertItem('lms_page', `${titleOf[site]}：${t.title || ''}`, '更新された授業ページに提出・締切の記述がありますが、締切を読み取れませんでした。目で確認してください'));
      }
      if (texts.length) GM_setValue('pagesBaseline:' + API + site, Date.now());
    });
    GM_setValue('reviewForms', [...reviewSet].slice(-1000));
    // 同じフォーム URL が複数の科目で使われていたら、科目ごとに別の課題にする（上書きで片方が消えないように）
    const sitesOf = new Map();
    for (const it of items) if (it.source === 'lms_page') {
      const set = sitesOf.get(it.source_id) || new Set(); set.add(it.course_title); sitesOf.set(it.source_id, set);
    }
    for (const it of items) if (it.source === 'lms_page' && sitesOf.get(it.source_id).size > 1)
      it.source_id = 'form:' + hashOf(it.course_title || '') + ':' + it.url.slice(0, 260);
    return items;
  }

  // LMS カレンダーの「公開(プライベート)」URL を見つけたら、自動で登録する（ブラウザを閉じている間の締切も拾うため）
  // LMS は「https://lms.sirius.tuat.ac.jp:443/…」のようにポート番号を付けて表示することがあるので、:443 も拾って外す
  const ICAL_RE = /https:\/\/lms\.sirius\.tuat\.ac\.jp(?::443)?\/access\/calendar\/opaq\/[^\s"'<>]+?\.ics/;
  const icalNorm = (u) => u.trim().replace(/^(https:\/\/lms\.sirius\.tuat\.ac\.jp):443\//, '$1/');
  async function registerIcalIfShown() {
    // リンク・入力欄・画面の文字のどこに出ていても拾う
    const texts = [...document.querySelectorAll('a[href], input, textarea')].map((el) => el.getAttribute('href') || el.value || '');
    texts.push(document.body ? document.body.innerText : '');
    const m = texts.map((v) => (v || '').match(ICAL_RE)).find(Boolean);
    const a = m && icalNorm(m[0]);
    if (!a || icalNorm(GM_getValue('icalUrl', '')) === a) return;
    try {
      await api('POST', 'ical-url', { url: a });
      GM_setValue('icalUrl', a);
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
      try { await api('POST', 'ical-url', { url: icalNorm(u) }); GM_setValue('icalUrl', icalNorm(u)); toast('LMSカレンダーを登録しました'); }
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
        const r = await send(items);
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
