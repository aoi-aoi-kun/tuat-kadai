// ==TuatLmsCore==
// 農工大 LMS（Sakai）を読む共通部品。提供版の収集スクリプトと、運営者の個人用スクリプトが同じものを使う。
// ・LMS の /direct JSON を、ログイン中のブラウザから読むだけ（書き込みはしない）。送信先の話はここに入れない
// ・返すのは送信先に依存しない「項目」（type: task / session / material / bulletin / alert）
// ・ブラウザの保存領域は呼ぶ側から get/set で受け取る（Tampermonkey なら GM_getValue / GM_setValue）
// 使い方：const core = TuatLmsCore({ get, set, ns, coursePeriods }); const sites = await core.mySites(); …
// ==/TuatLmsCore==
var TuatLmsCore = function TuatLmsCore(opts) {
  'use strict';
  const get = opts.get, set = opts.set;
  const ns = opts.ns || '';
  const coursePeriodsOf = opts.coursePeriods || (() => []);
  const jstDate = (d = new Date()) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(d);
  const today = jstDate();
  const hashOf = (s) => [...s].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) | 0, 7).toString(36);
  const alertItem = (source, target, message) => ({ type: 'alert', source, target: String(target).slice(0, 300), message: String(message).slice(0, 500) });
  const NO_DOWNLOAD = /(ダウンロード|ＤＬ|DL|保存|複製|コピー|転載)\s*(しないで|しない(よう|こと)|禁止|不可|厳禁|はできません|はご遠慮|を禁じ|NG)|(do\s*not|don't|no)\s*download|download\s*(is\s*)?(prohibited|not\s*allowed)/i;
  const PERIOD_START = ['08:45', '10:30', '13:00', '14:45', '16:30', '18:15'];
  const PERIOD_END = ['10:15', '12:00', '14:30', '16:15', '18:00', '19:45'];
  // 同時に limit 件ずつ並べて実行する（LMSへの問い合わせを1件ずつ待たない。サーバーに負担をかけすぎない数に抑える）
  async function pool(list, limit, fn) {
    const out = new Array(list.length);
    let next = 0;
    const worker = async () => { while (next < list.length) { const i = next++; out[i] = await fn(list[i], i); } };
    await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker));
    return out;
  }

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
    // LMS の JSON はブラウザに10分キャッシュされる。ログイン前の「空の一覧」を使い回さないよう、毎回取り直す（実地 12/10 で科目0件になった）
    const res = await fetch('/direct/assignment/my.json?_=' + Date.now(), { credentials: 'include', cache: 'no-store' });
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
    const r = await fetch('/direct/site.json?_limit=300&_=' + Date.now(), { credentials: 'include', cache: 'no-store' });
    if (!r.ok) throw new Error('LMS の科目一覧が読めませんでした');
    const all = ((await r.json()).site_collection || []).filter((s) => s.type === 'course' || s.type === 'project');
    const y = today.slice(0, 4), m = +today.slice(5, 7);
    const ay = m <= 3 ? +y - 1 : +y;                  // 年度
    // 農工大の LMS は科目名の先頭に「['26月1]」のように年度（下2桁）が付く。今年度のものと、年度の付かないサイトだけにする
    const yearOf = (t) => { const mm = String(t || '').match(/^\s*\[\s*'?(\d{2})/); return mm ? 2000 + +mm[1] : null; };
    // 年度の付かないサイトでも、題名に別の年度（例「…2025」）が書かれていれば前の年度のものとして除く
    const otherYear = (t) => { const m4 = String(t || '').match(/(?:^|[^\d])(20\d{2})(?:[^\d]|$)/); return m4 && +m4[1] !== ay && +m4[1] !== ay + 1; };
    const list = all.filter((s) => { const yy = yearOf(s.title); return yy === null ? !otherYear(s.title) : yy === ay; });
    if (!list.length) throw new Error('LMS の科目が1つも見つかりません（ログインが切れているか、一覧を読めていません）');
    return list.map((s) => ({ id: s.id, title: String(s.title || s.id).trim() }));
  }

  async function lmsTaskItems(assignments, sites) {
    const now = Date.now();
    const titleOf = Object.fromEntries(sites.map((s) => [s.id, s.title]));
    const ids = sites.map((s) => s.id);
    const targets = [], undated = [];
    for (const a of assignments) {
      if (!ids.includes(a.context) || a.draft) continue;
      const due = sakaiDate(a.dueTimeString || a.dueTime || a.closeTimeString || a.closeTime); // 表示用の文字列でなく ISO にして送る
      const submitted = isSubmitted(a);
      if (!due) { if (!submitted) undated.push({ site: a.context, id: 'asg:' + a.id, a, open: sakaiDate(a.openTimeString || a.openTime) }); continue; }
      const dueMs = new Date(due).getTime();
      // 締切を過ぎた未提出は送らない（本人決定 12/9：出欠確認など LMS 上だけ未提出のものが多いため）。提出済みは14日以内だけ
      if (dueMs < now && !(submitted && dueMs > now - 14 * 864e5)) continue;
      targets.push({ a, due, submitted });
    }
    const items = await pool(targets, 6, async ({ a, due, submitted }) => ({
      type: 'task', source: 'lms', source_id: 'asg:' + a.id, kind: 'assignment', title: a.title, due_at: due,
      done: submitted, url: await assignmentUrl(a.context, a.id), course_title: titleOf[a.context], site: a.context,
    }));
    const alerts = [];
    const quizzes = await pool(ids, 6, async (site) => {
      const out = [];
      try {
        const r = await fetch('/direct/sam_pub/context/' + site + '.json', { credentials: 'include' });
        if (!r.ok) { if (r.status !== 404) alerts.push(alertItem('lms', '小テスト：' + titleOf[site], `この科目の小テストを読めませんでした（HTTP ${r.status}）`)); return out; }
        for (const q of (await r.json()).sam_pub_collection || []) {
          const dueMs = q.dueDate || q.retractDate;
          if (!dueMs) { undated.push({ site, id: 'quiz:' + q.publishedAssessmentId, q, open: q.startDate ? new Date(q.startDate).toISOString() : null }); continue; }
          if (dueMs < now) continue;
          out.push({ type: 'task', source: 'lms', source_id: 'quiz:' + q.publishedAssessmentId, kind: 'quiz', title: '小テスト: ' + q.title,
            due_at: new Date(dueMs).toISOString(), url: await toolUrl(site, 'sakai.samigo'), course_title: titleOf[site], site });
        }
      } catch { alerts.push(alertItem('lms', '小テスト：' + titleOf[site], 'この科目の小テストを読めませんでした')); }
      return out;
    });
    return [...items, ...quizzes.flat(), ...await undatedItems(undated, titleOf), ...alerts];
  }

  // 締切（期限・受付終了）が設定されていない課題・小テスト（1.2.0〜。以前は捨てていた＝見逃しの原因）
  // 本人ルール（2026-12-09）：締切の記載がないものは「その科目の授業日」を締切として【推定】で登録する（フォームと同じ）。
  // ・授業日＝公開日（分からなければ初めて見た日）以降で、CampusWeb の履修の曜日に当たる最初の日。履修が分からない科目は公開日（初めて見た日）そのもの。
  // ・公開から21日以内（または初めて見た日から21日以内）のもの：上の授業日を【推定】の締切にして課題にする
  // ・それより古い・公開日が分からないもの、授業日がもう過ぎたもの：締切一覧には入れず「要確認」（review）にする
  function classDayFrom(siteTitle, from) {
    for (let k = 0; k < 7; k++) {
      const d = jstDate(new Date(new Date(from + 'T12:00:00+09:00').getTime() + k * 864e5));
      const slot = classSlot(siteTitle, d);
      if (!slot.known) return { date: from, known: false };
      if (slot.classDay) return { date: d, known: true };
    }
    return { date: from, known: false };
  }
  async function undatedItems(list, titleOf) {
    const out = [];
    const seen = get('undatedSeen', {});
    for (const u of list) {
      if (!seen[u.id]) seen[u.id] = today;
      const first = seen[u.id];
      const openDay = u.open ? jstDate(new Date(u.open)) : null;
      const recent = (openDay || first) >= jstDate(new Date(Date.now() - 21 * 864e5));
      const quiz = !!u.q;
      const cd = classDayFrom(titleOf[u.site] || '', openDay || first);
      // 授業日がもう過ぎている（前日より前）ものは、黙って捨てず「要確認」にする（DB は前日より前の締切を入れないため）
      const past = recent && cd.date < jstDate(new Date(Date.now() - 864e5));
      const why = cd.known ? `${openDay ? '公開日' : '見つけた日'}以降の最初の授業日（${cd.date}）` : `授業の曜日が分からないため${openDay ? '公開日' : '見つけた日'}（${cd.date}）を授業日とみなし、その日`;
      out.push({ type: 'task', source: 'lms', source_id: u.id, kind: quiz ? 'quiz' : 'assignment', site: u.site, course_title: titleOf[u.site],
        title: quiz ? '小テスト: ' + u.q.title : u.a.title,
        due_at: recent && !past ? cd.date + 'T23:59:00+09:00' : null, estimated: true, review: !recent || past,
        url: quiz ? await toolUrl(u.site, 'sakai.samigo') : await assignmentUrl(u.site, u.a.id),
        note: `【推定】⚠ LMSに締切が設定されていません${openDay ? `（公開 ${openDay}）` : ''}。` + (past ? `${why}が締切の目安ですが、もう過ぎているため締切一覧には入れず要確認にしています。` : recent ? `${why}を締切にしました。` : '締切一覧には入れず要確認にしています。') + '本当の締切を授業ページ・お知らせで確認してください。' });
    }
    // 古い記録は捨てる（今あるものだけ残す）
    const keep = {}; for (const u of list) keep[u.id] = seen[u.id];
    set('undatedSeen', keep);
    return out;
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
  const PDF_STRONG = /期限|締切|締め切り|〆切|deadline|due/i;
  const PDF_NOT_DATE = /^\s*(くらい|ぐらい|程度|ほど|以上|以下|未満|の人|倍|割)/;  // 「1/3 くらい」のような分数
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
    const key = 'pdfDone:' + ns;
    const doneMap = get(key, {});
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
          if (!PDF_DUE.test(line)) return;
          // 「提出期限」の次の行に日付があることも多い。ただし次の行を見るのは、締切の語（期限・締切など）がある行だけ
          // （「個別に提出してください」の次の行の「1/3 くらい」を日付と読んだ誤検出、実地 12/10）
          const near = line + (PDF_STRONG.test(line) ? ' ' + (lines[li + 1] || '') : '');
          const dm = near.match(SCHED_DATE);
          if (dm && PDF_NOT_DATE.test(near.slice(near.indexOf(dm[0]) + dm[0].length, near.indexOf(dm[0]) + dm[0].length + 6))) return;
          const date = dm && schedDate(dm);
          if (!date || date < today) return;
          if (/(小テスト|試験)の?(日|日程)|授業日|休講/.test(line) && !/提出|締切|期限/.test(line)) return;
          const tm = near.slice(near.indexOf(dm[0]) + dm[0].length).match(PDF_TIME);
          const time = tm && +tm[1] <= 24 ? `${String(Math.min(+tm[1], 23)).padStart(2, '0')}:${tm[2] || '00'}` : '23:59';
          n++;
          items.push({ type: 'task', source: 'lms_pdf', source_id: 'pdf:' + hashOf(m.url) + ':' + date + ':' + hashOf(line), kind: 'other',
            title: '【資料】' + line.replace(SCHED_DATE, '').replace(/^[\s・:：\-－]+/, '').slice(0, 50), due_at: `${date} ${time}`, estimated: !tm,
            url: m.url, course_title: titleOf[m.site], site: m.site, note: `資料「${m.title}」${pi + 1}ページより：「${near.slice(0, 160)}」${tm ? '' : '（時刻の記載なし。23:59 で仮置き）'}` });
        }));
        doneMap[m.url] = sig(m);
      } catch (err) {
        const locked = /password/i.test(err.message);
        items.push(alertItem('lms_pdf', `${titleOf[m.site]}：${m.title}`, locked
          ? 'パスワード付きの PDF なので中を読めません。締切が書かれていないか目で確認してください'
          : `PDF を読めませんでした（${err.message}）。中に締切が書かれていないか目で確認してください`));
        // パスワード付きは何度読んでも同じなので、同じ版は読み直さない（1回15件の枠を毎回ふさがないため）。要確認は残る
        if (locked) doneMap[m.url] = sig(m);
      }
    });
    set(key, doneMap);
    return items;
  }

  // ───── LMSの「授業」ページ（レッスン）本文にあるフォームの締切 ─────
  // 課題ツールに出ない提出物（Googleフォーム・Microsoft Formsのリンク＋本文の「期限 12/16（月）23:59」など）を課題として送る。
  // 締切が見つからないフォームは送らない。同じフォームはURLで1件にまとめる（DB側）。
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

  // fallback：締切もページ名の日付もないときに使う仮の締切（例：お知らせの掲載日＝授業日とみなす）{ date: 'YYYY-MM-DD', why: '…' }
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
          const first = get(seenKey, '') || today;
          set(seenKey, first);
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
      // 授業ページ（お知らせ以外）の「第N回（12/02）」は通常の回として返す（収集スクリプトは送らない。個人用スクリプトが回の題名をメモに使う）
      else if (!String(t.id || '').startsWith('ann:')) {
        const km = title.match(/第\s*(\d{1,2})\s*回|Class\s*(\d{1,2})\b/i);
        const kaisu = km ? `第${km[1] || km[2]}回` : '';
        rows.push({ date: tDate, kind: 'normal', label: (kaisu && !title.includes(kaisu) ? `${kaisu} ${title}` : title).slice(0, 80), evidence: '' });
      }
    }
    for (const line of lines) {
      const m = line.match(SCHED_DATE);
      const date = m && schedDate(m);
      if (!date) continue;
      const st = schedStatus(line);
      // 「オンデマンドへの変更に伴い期限を延長」のような締切の行は、オンデマンドの日にしない（実地 12/10 の誤検出）
      if (st && !(st === 'ondemand' && SCHED_DEADLINE.test(line))) rows.push({ date, kind: st, label: `（${title.slice(0, 40)}より）`, evidence: line.slice(0, 120) });
      else if (SCHED_MAKEUP.test(line) && date >= today) makeups.push(line.slice(0, 120));
    }
    return { rows, makeups };
  }
  // CampusWeb の履修（曜日・時限）から、LMS の科目名に合う授業を探す
  const normName = (s) => String(s || '').normalize('NFKC').replace(/[\s()（）\[\]［］]/g, '').toLowerCase();
  function classSlot(siteTitle, date) {
    const t = normName(siteTitle);
    const c = get('coursePeriods', []).find((x) => x.name && normName(x.name).length >= 2 && t.includes(normName(x.name)));
    if (!c || !c.wd || !c.p) return { known: false };
    const wd = ((new Date(date + 'T00:00:00Z').getUTCDay() + 6) % 7) + 1;
    if (wd !== c.wd) return { known: true, classDay: false };
    const p = Math.min(Math.max(c.p, 1), 6) - 1, pe = Math.min(Math.max(c.pe || c.p, 1), 6) - 1;
    return { known: true, classDay: true, start: PERIOD_START[p], end: PERIOD_END[pe] };
  }
  function scheduleItems(site, siteTitle, texts, readAll, onSchedule) {
    const best = new Map(), items = [], raw = [];
    const last = jstDate(new Date(Date.now() + 180 * 864e5));
    const makeups = [];
    for (const t of texts) {
      let sc;
      try { sc = scheduleIn(t); } catch { continue; } // スケジュールが読めなくても締切は続ける
      makeups.push(...sc.makeups.map((m) => `${t.title || ''}：${m}`));
      raw.push(...sc.rows);
      for (const r of sc.rows) {
        if (r.kind === 'normal') continue;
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
    const key = 'schedSeen:' + ns + site;
    const nowKeys = [...best.values()].map((r) => r.date + ':' + r.kind);
    if (readAll) {
      for (const k of get(key, [])) {
        const [date, kind] = k.split(':');
        if (date >= today && !nowKeys.includes(k))
          items.push(alertItem('lms_page', `${siteTitle}：日程 ${date} 消えた`, `${date} の「${SCHED_WORD[kind] || kind}」の記述が授業ページ・お知らせから見つからなくなりました。予定が戻った可能性があります。確認してください`));
      }
      set(key, nowKeys);
    }
    for (const m of [...new Set(makeups)].slice(0, 5))
      items.push(alertItem('lms_page', `${siteTitle}：日程 ${hashOf(m)}`, `補講・振替の記述があります（時刻が分からないので登録していません）：${m}`));
    // 呼ぶ側が自分の形で登録したいとき用（個人用スクリプト）：その科目で読めた日程の行・補講振替の行をそのまま渡す
    if (onSchedule) onSchedule(site, raw.filter((r) => r.date >= today && r.date <= last), [...new Set(makeups)], readAll);
    return items;
  }

  // callOpts.onSchedule(site, rows, makeups, readAll)：日程の行を呼ぶ側が自分で登録したいとき
  async function pageDeadlineItems(sites, callOpts = {}) {
    const onSchedule = callOpts.onSchedule || opts.onSchedule;
    const titleOf = Object.fromEntries(sites.map((s) => [s.id, s.title]));
    const items = [];
    formsNoDate = [];
    const reviewSet = new Set(get('reviewForms', []));
    await pool(sites.map((s) => s.id), 4, async (site) => {
      const push = (...xs) => items.push(...xs.map((x) => (x.site ? x : { ...x, site })));  // どの科目の項目か分かるように
      const firstScan = !get('pagesBaseline:' + ns + site, 0);
      let texts = [], readAll = true;
      try { texts = await lessonTexts(site); } catch { readAll = false; push(alertItem('lms', '授業ページ：' + titleOf[site], '授業ページを読めませんでした')); }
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
            push({ type: 'bulletin', source: 'lms', source_id: 'ann:' + an.id, course_title: titleOf[site], title: String(an.title || '(題名なし)').trim(),
              body: new DOMParser().parseFromString(an.body || '', 'text/html').body.textContent.replace(/\s+/g, ' ').trim().slice(0, 2000),
              posted_at: posted ? new Date(posted).toISOString() : null, url: annPortal });
          }
        }
        else { readAll = false; if (r.status === 401 || r.status >= 500) push(alertItem('lms', 'お知らせ：' + titleOf[site], `お知らせを読めませんでした（HTTP ${r.status}）`)); }
      } catch { readAll = false; push(alertItem('lms', 'お知らせ：' + titleOf[site], 'お知らせを読めませんでした')); }
      push(...scheduleItems(site, titleOf[site], texts, readAll, onSchedule));
      for (const t of texts) {
        const doc = new DOMParser().parseFromString('<div>' + t.html + '</div>', 'text/html');
        const found = formsIn(doc, site, t.portal, t.title, t.fallback);
        const yesterday = jstDate(new Date(Date.now() - 864e5));
        // その科目を初めて読んだときに見つかった「日付の手がかりが無いフォーム」は、締切一覧ではなく「要確認」に回す
        const noDate = new Set(formsNoDate.filter((x) => x.site === site).map((x) => x.href));
        if (firstScan) for (const h of noDate) reviewSet.add(h);
        for (const f of found) {
          if (f.due.slice(0, 10) < yesterday) continue; // 過ぎた締切は送らない
          push({ type: 'task', source: 'lms_page', source_id: 'form:' + f.url.slice(0, 280), kind: 'form', title: f.title, due_at: f.due,
            estimated: f.estimated, url: f.url, note: f.note, course_title: titleOf[site], review: reviewSet.has(f.url), site, page_url: f.page_url || null });
        }
        // フォームのリンクが無い「〇日まで提出」（レポートのメール提出・紙の提出など）も課題にする（1.2.0〜）
        const texted = textDeadlines(doc, t, site, titleOf[site], found.map((f) => f.due.slice(0, 10)));
        push(...texted);
        // 本文が変わったのに締切が読めなかったページは「読めなかった」として残す
        const body = (doc.body ? doc.body.textContent : '').replace(/\s+/g, ' ').trim();
        const sig = body.length + ':' + hashOf(body);
        const key = 'lessonSig:' + site + ':' + t.id;
        const before = get(key, null);
        set(key, sig);
        if (before !== sig && !found.length && !texted.length && /(期限|締切|締め切り|〆切|提出|フォーム|forms)/i.test(body) && (before || /(期限|締切|締め切り|〆切)/.test(body)))
          push(alertItem('lms_page', `${titleOf[site]}：${t.title || ''}`, '更新された授業ページに提出・締切の記述がありますが、締切を読み取れませんでした。目で確認してください'));
      }
      if (texts.length) set('pagesBaseline:' + ns + site, Date.now());
    });
    set('reviewForms', [...reviewSet].slice(-1000));
    // 同じフォーム URL が複数の科目で使われていたら、科目ごとに別の課題にする（上書きで片方が消えないように）
    const sitesOf = new Map();
    for (const it of items) if (it.source === 'lms_page' && it.kind === 'form') {
      const titles = sitesOf.get(it.source_id) || new Set(); titles.add(it.course_title); sitesOf.set(it.source_id, titles);
    }
    for (const it of items) if (it.source === 'lms_page' && it.kind === 'form' && sitesOf.get(it.source_id).size > 1)
      it.source_id = 'form:' + hashOf(it.course_title || '') + ':' + it.url.slice(0, 260);
    return items;
  }


  // ───── 本文に書かれた締切（フォームのリンクが無いもの。1.2.0〜） ─────
  // 「レポートは 12/20（金）17:00 までにメールで提出」「提出期限：1月15日」のような行を課題にする。
  // ・締切の語（期限・締切・〆切／〇日まで）と、提出の語（提出・回答・レポート・課題など）が同じ行にあるものだけ
  // ・同じページのフォームと同じ日の締切は、フォームのほうで登録済みなので出さない
  // ・題名はその行（日付を除く）。根拠の行をそのまま note に残す
  const TEXT_SUBMIT = /提出|回答|レポート|課題|アップロード|送信|投稿|小テスト|クイズ|quiz|report|submit|assignment/i;
  const TEXT_NOT = /休講|補講|振替|試験(?:日|を実施|は)|授業(?:日|は)|開講|履修登録|成績|返却|公開(?:します|予定)|掲載|配信/;
  function textDeadlines(doc, t, site, siteTitle, formDays) {
    const out = [];
    const yesterday = jstDate(new Date(Date.now() - 864e5));
    const lines = textWithLinks(doc.body || doc).text.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter((l) => l.length >= 4 && l.length <= 240);
    const seen = new Set();
    lines.forEach((line, i) => {
      if (FORM_URL.test(line) || TEXT_NOT.test(line)) return;
      const ctx = line + ' ' + (lines[i + 1] || '');
      // 締切の語が行に無ければ、すぐ前の行（見出し）に提出の語があるときだけ見る
      if (!TEXT_SUBMIT.test(line) && !TEXT_SUBMIT.test(lines[i - 1] || '')) return;
      let hit = null;
      for (const re of DUE_RES) { re.lastIndex = 0; const m = re.exec(line); if (m) { hit = findDue(m[0], 0); if (hit) break; } }
      if (!hit) return;
      const day = hit.due.slice(0, 10);
      // 年の書いていない日付が120日より先になるのは、前の年度の古い記述（例：去年の「5/23まで」）とみなして出さない
      if (!/\d{4}\s*[年/.\-]/.test(hit.raw) && day > jstDate(new Date(Date.now() + 120 * 864e5))) return;
      if (day < yesterday || formDays.includes(day) || seen.has(day + line)) return;
      seen.add(day + line);
      // 題名はその行をそのまま使う（日付を抜くと「レポートは にメールで提出」のように読みにくくなるため）
      let title = line.replace(/^[\s・:：\-－*●■◆○◎※]+|[\s、。:：]+$/g, '').trim();
      if (!TEXT_SUBMIT.test(line) && lines[i - 1]) title = `${lines[i - 1].trim().slice(0, 40)}：${title}`;
      if (t.title && !title.includes(t.title)) title = `${title.slice(0, 60)}（${t.title}）`;
      out.push({ type: 'task', source: 'lms_page', source_id: 'text:' + hashOf(site + '|' + t.id + '|' + day + '|' + line), kind: 'report', site,
        title: title.slice(0, 200), due_at: hit.due, estimated: false, url: t.portal || null, course_title: siteTitle,
        note: [`LMSの${String(t.id).startsWith('ann:') ? 'お知らせ' : '授業ページ'}の本文から自動取得（フォームなし）`, `根拠：「${ctx.slice(0, 160)}」`, hit.warn].filter(Boolean).join('\n') });
    });
    return out.slice(0, 10);
  }

  // 本文の締切（text:）が、同じ科目・同じ日の LMS 課題・小テスト・フォームと重なっていたら、本文のほうを捨てる
  function dropTextDupes(items) {
    const key = (it) => `${it.course_title || ''}|${String(it.due_at || '').slice(0, 10)}`;
    const have = new Set(items.filter((it) => it.type === 'task' && !String(it.source_id || '').startsWith('text:') && it.due_at && !it.estimated).map(key));
    return items.filter((it) => !(it.type === 'task' && String(it.source_id || '').startsWith('text:') && have.has(key(it))));
  }


  return {
    today, jstDate, hashOf, pool, alertItem, sakaiDate, NO_DOWNLOAD, PERIOD_START, PERIOD_END,
    toolUrl, assignmentUrl, lmsLoggedIn, isSubmitted, mySites, lmsTaskItems, listMaterials, materialItems,
    pdfText, pdfDeadlineItems, findDue, formsIn, lessonTexts, scheduleIn, schedDate, SCHED_DATE, pageDeadlineItems, textDeadlines, dropTextDupes,
  };
};
