// 提供版 Workers API
// 認証：Authorization: Bearer <合言葉>。利用者 ID は合言葉から決まり、リクエストで指定させない。
// 合言葉は2種類：full（スクリプト・Muse 用、読み書き） / view（Space・閲覧用、読み取りのみ）。
// 利用者データへのアクセスはすべて UserScope（scope.ts）経由。env.DB を直接使うのは system.ts だけ。
// 管理（発行・無効化・学期末削除）は HTTP では受けない。運営者 PC から scripts/admin.mjs（wrangler）で行う。
import { parseIcal } from "./ical";
// @ts-ignore Text として同梱
import collectorTemplate from "../collector/collector.user.template.js";
// @ts-ignore Text として同梱（LMS を読む共通部品）
import lmsCore from "../collector/lms-core.template.js";
import { UserScope } from "./scope";
import { currentTerm, dueFeeds, lookupIcsKey, lookupToken, type Kind } from "./system";
import { coreTitle, decrypt, encrypt, jstDate, jstDay, sameDeadline, normTime, normTitle, nowIso, randomToken, sha256, str } from "./util";

interface Env {
  DB: D1Database;
  RL?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  ICAL_KEY?: string; // base64 32バイト（Secret）
  DAILY_ROWS?: string;
  ICAL_BATCH?: string;
}

type Ctx = { s: UserScope; kind: Kind; env: Env };
type Json = Record<string, unknown>;

const MAX_ITEMS = 40; // D1 クエリ 50回/起動 の上限内に収める
const MAX_BODY = 200_000;
const ICAL_MAX_BYTES = 2_000_000; // これを超えるカレンダーは処理せず alerts に残す（CPU 10ms 対策）
const LMS_HOST = "lms.sirius.tuat.ac.jp";
const PERIODS = ["08:45-10:15", "10:30-12:00", "13:00-14:30", "14:45-16:15", "16:30-18:00", "18:15-19:45"];

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Max-Age": "86400",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...CORS } });
const err = (status: number, code: string, message: string) => json({ error: code, message }, status);
const changes = (res: D1Result[]) => res.reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
// LMS 由来の休講・試験などは、CampusWeb など他の情報源に同じ科目・同じ日の行があれば表示しない（CampusWeb が正）
const NOT_DUP = `NOT (sessions.source = 'lms_page' AND EXISTS (SELECT 1 FROM sessions o WHERE o.user_id = ?1 AND o.source <> 'lms_page'
  AND substr(o.starts_at, 1, 10) = substr(sessions.starts_at, 1, 10) AND o.course_title IS NOT NULL AND sessions.course_title IS NOT NULL
  AND (instr(sessions.course_title, o.course_title) > 0 OR instr(o.course_title, sessions.course_title) > 0)))`;
const label = (r: { title: string; estimated: number }) => (r.estimated ? "【推定】" : "") + r.title;

/** 書き込み行数の1日上限（1人の暴走で全員共有の無料枠を使い切らない） */
async function takeQuota(c: Ctx, rows: number): Promise<boolean> {
  const limit = Number(c.env.DAILY_ROWS ?? 1000);
  if (rows > limit) return false;
  const r = await c.s.first<{ rows: number }>(
    `INSERT INTO usage (user_id, day, rows) VALUES (?1, ?2, ?3)
     ON CONFLICT (user_id, day) DO UPDATE SET rows = rows + ?3 WHERE usage.user_id = ?1 AND rows + ?3 <= ?4
     RETURNING rows`, jstDate(), rows, limit);
  return r != null && r.rows <= limit;
}

// ---------------- 取り込み（重複判定は全部ここ） ----------------
type Item = Json & { type: string; source: string; source_id?: string };

async function keyFor(it: Item): Promise<string> {
  if (it.source_id) {
    const id = String(it.source_id);
    return id.length <= 300 ? id : "h:" + (await sha256(id)).slice(0, 32); // 長い URL 同士が先頭300字で衝突しないように
  }
  // 識別子がないもの：科目＋種別＋締切（実施日）＋題名の正規化
  const basis = [it.course_title ?? "", it.kind ?? it.type, normTime(it.due_at ?? it.starts_at) ?? "", normTitle(String(it.title ?? ""))].join("|");
  return "h:" + (await sha256(basis)).slice(0, 32);
}

async function buildStatements(s: UserScope, term: string, items: Item[]) {
  const st: D1PreparedStatement[] = [];
  const rejected: { index: number; reason: string }[] = [];
  for (const [i, it] of items.entries()) {
    const source = str(it.source, 30);
    const title = str(it.title, 300);
    if (!source || !/^[a-z_]+$/.test(source)) { rejected.push({ index: i, reason: "source が不正" }); continue; }
    const sid = await keyFor(it);
    const est = it.estimated ? 1 : 0;
    switch (it.type) {
      case "task": {
        if (!title) { rejected.push({ index: i, reason: "title がない" }); continue; }
        const kind = ["assignment", "quiz", "form", "report", "other"].includes(String(it.kind)) ? String(it.kind) : "assignment";
        const done = it.done ? nowIso() : null;
        st.push(s.prepare(
          `INSERT INTO tasks (user_id, term_id, course_title, source, source_id, kind, title, due_at, estimated, url, note, done_at, done_by, needs_review)
           VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)
           ON CONFLICT (user_id, source, source_id) DO UPDATE SET
             title = excluded.title,
             course_title = COALESCE(excluded.course_title, tasks.course_title),
             -- 推定は確定を上書きしない／締切が読めなかった（NULL）ときは前の締切を残す／推定どうしは早いほう（見逃さない側）
             due_at = CASE WHEN excluded.due_at IS NULL THEN tasks.due_at
                           WHEN excluded.estimated = 1 AND tasks.estimated = 0 THEN tasks.due_at
                           WHEN excluded.estimated = 1 AND tasks.estimated = 1 AND tasks.due_at IS NOT NULL THEN MIN(tasks.due_at, excluded.due_at)
                           ELSE excluded.due_at END,
             estimated = CASE WHEN excluded.due_at IS NULL THEN tasks.estimated
                              WHEN excluded.estimated = 1 AND tasks.estimated = 0 THEN 0 ELSE excluded.estimated END,
             url = COALESCE(excluded.url, tasks.url),
             note = COALESCE(excluded.note, tasks.note),
             done_at = COALESCE(tasks.done_at, excluded.done_at),
             done_by = COALESCE(tasks.done_by, excluded.done_by),
             -- 要確認は外れる一方（取り込みで戻さない）。外れるのは「要確認の印なしで確定の締切が来た」ときと reviewed だけ
             needs_review = CASE WHEN excluded.needs_review = 0 AND excluded.estimated = 0 AND excluded.due_at IS NOT NULL THEN 0 ELSE tasks.needs_review END,
             updated_at = datetime('now')
           WHERE tasks.user_id = ?1 AND (
                 (tasks.needs_review = 1 AND excluded.needs_review = 0 AND excluded.estimated = 0 AND excluded.due_at IS NOT NULL) OR
                 tasks.title IS NOT excluded.title
              OR (excluded.due_at IS NOT NULL AND NOT (excluded.estimated = 1 AND tasks.estimated = 0)
                  AND NOT (excluded.estimated = 1 AND tasks.estimated = 1 AND tasks.due_at IS NOT NULL AND tasks.due_at <= excluded.due_at)
                  AND (tasks.due_at IS NOT excluded.due_at OR tasks.estimated <> excluded.estimated))
              OR (tasks.done_at IS NULL AND excluded.done_at IS NOT NULL)
              OR (excluded.url IS NOT NULL AND tasks.url IS NOT excluded.url)
              OR (excluded.note IS NOT NULL AND tasks.note IS NOT excluded.note))`,
          term, str(it.course_title, 200), source, sid, kind, title, normTime(it.due_at), est,
          str(it.url, 1000), str(it.note, 1000), done, done ? source : null, it.review ? 1 : 0));
        break;
      }
      case "session": {
        const kind = String(it.kind);
        const starts = normTime(it.starts_at, false);
        if (!title || !starts || !["class", "cancel", "ondemand", "change", "exam", "event"].includes(kind)) {
          rejected.push({ index: i, reason: "title / starts_at / kind が不正" }); continue;
        }
        // LMS の授業ページから読んだ休講・試験などは、CampusWeb など他の情報源に同じ科目・同じ日の行があれば入れない（CampusWeb が正）
        const sameDay = `SELECT 1 FROM sessions o WHERE o.user_id = ?1 AND o.source <> 'lms_page' AND substr(o.starts_at, 1, 10) = substr(?8, 1, 10)
             AND o.course_title IS NOT NULL AND ?3 IS NOT NULL AND (instr(?3, o.course_title) > 0 OR instr(o.course_title, ?3) > 0)`;
        st.push(s.prepare(
          `INSERT INTO sessions (user_id, term_id, course_title, source, source_id, kind, title, starts_at, ends_at, room, note, estimated)
           SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12 WHERE ?4 <> 'lms_page' OR NOT EXISTS (${sameDay})
           ON CONFLICT (user_id, source, source_id) DO UPDATE SET
             kind = excluded.kind, title = excluded.title, course_title = excluded.course_title,
             starts_at = excluded.starts_at, ends_at = excluded.ends_at, room = excluded.room,
             note = excluded.note, estimated = excluded.estimated, updated_at = datetime('now')
           WHERE sessions.user_id = ?1 AND (sessions.kind IS NOT excluded.kind OR sessions.title IS NOT excluded.title
              OR sessions.starts_at IS NOT excluded.starts_at OR sessions.ends_at IS NOT excluded.ends_at
              OR sessions.room IS NOT excluded.room OR sessions.note IS NOT excluded.note
              OR sessions.estimated IS NOT excluded.estimated)`,
          term, str(it.course_title, 200), source, sid, kind, title, starts, normTime(it.ends_at, false),
          str(it.room, 100), str(it.note, 1000), est));
        break;
      }
      case "course": {
        if (!title) { rejected.push({ index: i, reason: "title がない" }); continue; }
        const wd = Number(it.weekday), pd = Number(it.period);
        st.push(s.prepare(
          `INSERT INTO courses (user_id, term_id, source, source_id, title, teacher, room, weekday, period)
           VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)
           ON CONFLICT (user_id, source, source_id) DO UPDATE SET
             title = excluded.title, teacher = excluded.teacher, room = excluded.room,
             weekday = excluded.weekday, period = excluded.period, updated_at = datetime('now')
           WHERE courses.user_id = ?1 AND (courses.title IS NOT excluded.title OR courses.teacher IS NOT excluded.teacher
              OR courses.room IS NOT excluded.room OR courses.weekday IS NOT excluded.weekday
              OR courses.period IS NOT excluded.period)`,
          term, source, sid, title, str(it.teacher, 100), str(it.room, 100),
          wd >= 1 && wd <= 7 ? wd : null, pd >= 1 && pd <= 10 ? pd : null));
        break;
      }
      case "bulletin": {
        if (!title) { rejected.push({ index: i, reason: "title がない" }); continue; }
        st.push(s.prepare(
          `INSERT INTO bulletins (user_id, term_id, source, source_id, course_title, title, body, posted_at, url)
           VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)
           ON CONFLICT (user_id, source, source_id) DO UPDATE SET title = excluded.title, body = excluded.body
           WHERE bulletins.user_id = ?1 AND (bulletins.title IS NOT excluded.title OR bulletins.body IS NOT excluded.body)`,
          term, source, sid, str(it.course_title, 200), title, str(it.body, 2000), normTime(it.posted_at, false), str(it.url, 1000)));
        break;
      }
      case "material": {
        if (!title) { rejected.push({ index: i, reason: "title がない" }); continue; }
        st.push(s.prepare(
          `INSERT INTO materials (user_id, term_id, source, source_id, course_title, title, url, no_download)
           VALUES (?1,?2,?3,?4,?5,?6,?7,?8)
           ON CONFLICT (user_id, source, source_id) DO UPDATE SET title = excluded.title, url = excluded.url, no_download = excluded.no_download
           WHERE materials.user_id = ?1 AND (materials.title IS NOT excluded.title OR materials.url IS NOT excluded.url OR materials.no_download <> excluded.no_download)`,
          term, source, sid, str(it.course_title, 200), title, str(it.url, 1000), it.no_download ? 1 : 0));
        break;
      }
      case "alert": {
        // 読めなかった情報源。resolved=true で解消
        const target = str(it.target, 300);
        if (!target) { rejected.push({ index: i, reason: "target がない" }); continue; }
        st.push(it.resolved
          ? s.prepare(`UPDATE alerts SET resolved_at = datetime('now') WHERE user_id = ?1 AND source = ?2 AND target = ?3 AND resolved_at IS NULL`, source, target)
          : s.prepare(
              `INSERT INTO alerts (user_id, source, target, message) VALUES (?1, ?2, ?3, ?4)
               ON CONFLICT (user_id, source, target) DO UPDATE SET message = excluded.message, resolved_at = NULL, created_at = datetime('now')
               WHERE alerts.user_id = ?1 AND (alerts.resolved_at IS NOT NULL OR alerts.message IS NOT excluded.message)`,
              source, target, str(it.message, 500) ?? "読めませんでした"));
        break;
      }
      default:
        rejected.push({ index: i, reason: "type が不正" });
    }
  }
  return { st, rejected };
}

async function ingest(c: Ctx, body: Json) {
  const items = Array.isArray(body.items) ? (body.items as Item[]) : null;
  if (!items) return err(400, "bad_request", "items（配列）が必要です");
  if (items.length > MAX_ITEMS) return err(413, "too_many", `1回 ${MAX_ITEMS} 件までです。分けて送ってください`);
  const { st, rejected } = await buildStatements(c.s, await currentTerm(c.env.DB, jstDate()), items);
  if (body.dry) return json({ ok: true, dry: true, accepted: st.length, rejected });
  if (st.length && !(await takeQuota(c, st.length))) return err(429, "daily_limit", "今日の登録上限に達しました。明日また送ってください");
  const written = st.length ? changes(await c.s.batch(st)) : 0;
  return json({ ok: true, received: items.length, written, unchanged: st.length - written, rejected });
}

// ---------------- 読み取り ----------------
type TaskRow = { id: number; title: string; estimated: number; due_at: string | null } & Json;

async function deadlineData(s: UserScope, days: number) {
  const today = jstDate();
  const until = jstDate(Date.now() + days * 86400000) + "T23:59:59+09:00";
  const [t, rv, e] = await s.batch([
    s.prepare(`SELECT id, course_title, kind, title, due_at, estimated, url, note, source FROM tasks
               WHERE user_id = ?1 AND done_at IS NULL AND needs_review = 0 AND (due_at IS NULL OR due_at <= ?2)
               ORDER BY due_at IS NULL, due_at LIMIT 201`, until),
    s.prepare(`SELECT id, course_title, kind, title, due_at, estimated, url, note, source FROM tasks
               WHERE user_id = ?1 AND done_at IS NULL AND needs_review = 1 ORDER BY course_title, title LIMIT 201`),
    s.prepare(`SELECT id, course_title, title, starts_at, room, estimated FROM sessions
               WHERE user_id = ?1 AND kind = 'exam' AND starts_at >= ?2 AND starts_at <= ?3 AND ${NOT_DUP} ORDER BY starts_at`, today, until),
  ]);
  const now = nowIso(), tomorrow = jstDate(Date.now() + 86400000);
  const bucket = (due: string | null) =>
    !due ? "no_due" : due < now ? "overdue" : due.startsWith(today) ? "today" : due.startsWith(tomorrow) ? "tomorrow" : "later";
  const cut = (rows: unknown[]) => (rows as TaskRow[]).slice(0, 200);
  const truncated = t.results.length > 200 || rv.results.length > 200; // 200件を超えたら黙って切らずに知らせる
  return {
    today, truncated,
    tasks: cut(t.results).map((r) => ({ ...r, label: label(r), bucket: bucket(r.due_at) })),
    exams: (e.results as TaskRow[]).map((r) => ({ ...r, label: label(r) })),
    // 要確認：初回に見つかった、締切の手がかりが無いフォーム。締切一覧には入れず、提出済みか利用者に確かめてもらう
    needs_review: cut(rv.results).map((r) => ({ ...r, label: "【要確認】" + r.title })),
  };
}

async function today(c: Ctx, url: URL) {
  const q = url.searchParams.get("date") ?? "";
  const date = /^\d{4}-\d{2}-\d{2}$/.test(q) ? q : jstDate();
  const wd = ((new Date(date + "T00:00:00Z").getUTCDay() + 6) % 7) + 1; // 1=月
  const [classes, sessions, alerts, runs] = await c.s.batch([
    c.s.prepare(`SELECT id, title, teacher, room, period FROM courses WHERE user_id = ?1 AND weekday = ?2 ORDER BY period`, wd),
    c.s.prepare(`SELECT id, course_title, kind, title, starts_at, ends_at, room, note, estimated FROM sessions
                 WHERE user_id = ?1 AND starts_at >= ?2 AND starts_at < ?3 AND ${NOT_DUP} ORDER BY starts_at`, date, date + "T99"),
    c.s.prepare(`SELECT source, target, message, created_at FROM alerts WHERE user_id = ?1 AND resolved_at IS NULL ORDER BY created_at DESC LIMIT 20`),
    c.s.prepare(`SELECT job, MAX(created_at) AS last FROM logs WHERE user_id = ?1 AND job IN ('collector_lms', 'collector_campusweb') GROUP BY job`),
  ]);
  const dl = await deadlineData(c.s, 7);
  // 取り込みが1日以上止まっていたら朝の報告で知らせる（ブラウザで LMS・CampusWeb を開かないと取り込まれないため）
  const lastOf = Object.fromEntries((runs.results as { job: string; last: string }[]).map((r) => [r.job, r.last]));
  const stale = (["collector_lms", "collector_campusweb"] as const).flatMap((job) => {
    const last = lastOf[job];
    const hours = last ? Math.floor((Date.now() - Date.parse(last.replace(" ", "T") + "Z")) / 3600000) : null;
    if (hours !== null && hours < 24) return [];
    const name = job === "collector_lms" ? "LMS" : "CampusWeb";
    return [{ job, last_at: last ? nowIso(Date.parse(last.replace(" ", "T") + "Z")) : null, hours,
      message: hours === null ? `${name} からまだ一度も取り込んでいません` : `${name} の取り込みが ${Math.floor(hours / 24)} 日止まっています。ブラウザで ${name} を開いてください` }];
  });
  return json({
    date, weekday: wd,
    timetable: (classes.results as { period: number | null }[]).map((r) => ({ ...r, time: r.period ? PERIODS[r.period - 1] ?? null : null })),
    sessions: (sessions.results as TaskRow[]).map((r) => ({ ...r, label: label(r) })),
    overdue: dl.tasks.filter((t) => t.bucket === "overdue"),
    due_today: dl.tasks.filter((t) => t.bucket === "today"),
    due_tomorrow: dl.tasks.filter((t) => t.bucket === "tomorrow"),
    needs_review_count: dl.needs_review.length,
    alerts: alerts.results, // 読めなかった情報源（朝の報告で必ず伝える）
    stale, // 取り込みが止まっている情報源（朝の報告で必ず伝える）
  });
}

async function status(c: Ctx) {
  const s = c.s, now = nowIso();
  const r = await s.batch([
    s.prepare(`SELECT COUNT(*) n FROM tasks WHERE user_id = ?1 AND done_at IS NULL AND needs_review = 0`),
    s.prepare(`SELECT COUNT(*) n FROM tasks WHERE user_id = ?1 AND done_at IS NULL AND needs_review = 0 AND due_at < ?2`, now),
    s.prepare(`SELECT COUNT(*) n FROM tasks WHERE user_id = ?1 AND done_at IS NULL AND needs_review = 1`),
    s.prepare(`SELECT COUNT(*) n FROM alerts WHERE user_id = ?1 AND resolved_at IS NULL`),
    s.prepare(`SELECT COUNT(*) n FROM bulletins WHERE user_id = ?1 AND triaged_at IS NULL`),
    s.prepare(`SELECT COUNT(*) n FROM materials WHERE user_id = ?1 AND read_at IS NULL`),
    s.prepare(`SELECT source, MAX(last) last FROM (
                 SELECT source, MAX(updated_at) last FROM tasks WHERE user_id = ?1 GROUP BY source
                 UNION ALL SELECT source, MAX(updated_at) FROM sessions WHERE user_id = ?1 GROUP BY source
                 UNION ALL SELECT source, MAX(updated_at) FROM courses WHERE user_id = ?1 GROUP BY source) GROUP BY source`),
    s.prepare(`SELECT last_ok_at, fail_count, last_error FROM ical_feeds WHERE user_id = ?1`),
    s.prepare(`SELECT job, MAX(created_at) last FROM logs WHERE user_id = ?1 GROUP BY job`),
  ]);
  const n = (i: number) => (r[i].results[0] as { n: number }).n;
  return json({
    kind: c.kind, term: await currentTerm(c.env.DB, jstDate()), now,
    open_tasks: n(0), overdue: n(1), needs_review: n(2), alerts: n(3), untriaged_bulletins: n(4), unread_materials: n(5),
    last_sync_by_source: r[6].results, ical: r[7].results[0] ?? null,
    last_run_by_job: r[8].results, // collector_lms / collector_campusweb が最近動いたか（動作確認用）
  });
}

async function list(c: Ctx, what: string, url: URL) {
  const q = url.searchParams, s = c.s;
  switch (what) {
    case "courses":
      return json((await s.all(`SELECT id, title, teacher, room, weekday, period, source FROM courses WHERE user_id = ?1 ORDER BY weekday, period`)).results);
    case "sessions": {
      const from = q.get("from") ?? jstDate(), to = q.get("to") ?? jstDate(Date.now() + 14 * 86400000);
      const rows = await s.all<TaskRow>(`SELECT id, course_title, kind, title, starts_at, ends_at, room, note, estimated FROM sessions
                                         WHERE user_id = ?1 AND starts_at >= ?2 AND starts_at <= ?3 AND ${NOT_DUP} ORDER BY starts_at LIMIT 500`, from, to + "T99");
      return json(rows.results.map((r) => ({ ...r, label: label(r) })));
    }
    case "bulletins":
      return json((await s.all(`SELECT id, course_title, title, body, posted_at, url, triaged_at FROM bulletins
                                WHERE user_id = ?1 AND (?2 = 0 OR triaged_at IS NULL) ORDER BY posted_at DESC LIMIT 100`,
        q.get("untriaged") === "1" ? 1 : 0)).results);
    case "materials":
      return json((await s.all(`SELECT id, course_title, title, url, no_download, read_at FROM materials
                                WHERE user_id = ?1 AND (?2 = 0 OR read_at IS NULL) ORDER BY id DESC LIMIT 200`,
        q.get("unread") === "1" ? 1 : 0)).results);
    case "alerts":
      return json((await s.all(`SELECT source, target, message, created_at FROM alerts WHERE user_id = ?1 AND resolved_at IS NULL ORDER BY created_at DESC`)).results);
  }
  return err(404, "not_found", "ありません");
}

// ---------------- 書き込み（Muse） ----------------
const ids = (v: unknown): number[] => (Array.isArray(v) ? v.map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, MAX_ITEMS) : []);

const FLAG_SQL = {
  triage: `UPDATE bulletins SET triaged_at = datetime('now') WHERE user_id = ?1 AND id = ?2 AND triaged_at IS NULL`,
  materials_read: `UPDATE materials SET read_at = datetime('now') WHERE user_id = ?1 AND id = ?2 AND read_at IS NULL`,
  complete: `UPDATE tasks SET done_at = ?3, done_by = 'user', updated_at = datetime('now') WHERE user_id = ?1 AND id = ?2 AND done_at IS NULL`,
  reviewed: `UPDATE tasks SET needs_review = 0, updated_at = datetime('now') WHERE user_id = ?1 AND id = ?2 AND needs_review = 1`,
  uncomplete: `UPDATE tasks SET done_at = NULL, done_by = NULL, updated_at = datetime('now') WHERE user_id = ?1 AND id = ?2 AND done_at IS NOT NULL`,
} as const;

async function setFlag(c: Ctx, which: keyof typeof FLAG_SQL, body: Json) {
  const list = ids(body.ids);
  if (!list.length) return err(400, "bad_request", "ids（数値の配列）が必要です");
  const extra = which === "complete" ? [nowIso()] : [];
  const res = await c.s.batch(list.map((id) => c.s.prepare(FLAG_SQL[which], id, ...extra)));
  return json({ ok: true, updated: changes(res) });
}

// フォームの受領メールなどから、提出済みのフォームを完了にする（Muse が Gmail の受領メールの URL を渡す）
const FORM_ID = /(?:docs\.google\.com\/forms\/d\/(?:e\/)?|forms\.office\.com\/[^?#]*[?&]id=|forms\.cloud\.microsoft\/[^?#]*[?&]id=)([A-Za-z0-9_-]{20,120})/;
async function completeForms(c: Ctx, body: Json) {
  const urls = Array.isArray(body.urls) ? body.urls.slice(0, MAX_ITEMS).map((u) => String(u).slice(0, 2000)) : [];
  const formIds = [...new Set(urls.map((u) => u.match(FORM_ID)?.[1]).filter((v): v is string => !!v))];
  if (!formIds.length) return err(400, "bad_request", "urls（フォームの URL の配列）が必要です。forms.gle の短縮 URL は照合できません");
  const res = await c.s.batch(formIds.map((fid) => c.s.prepare(
    `UPDATE tasks SET done_at = ?3, done_by = 'mail', updated_at = datetime('now')
     WHERE user_id = ?1 AND done_at IS NULL AND url IS NOT NULL AND instr(url, ?2) > 0 RETURNING id, title`, fid, nowIso())));
  const done = res.flatMap((r) => (r.results ?? []) as { id: number; title: string }[]);
  return json({ ok: true, matched_forms: formIds.length, updated: done.length, tasks: done });
}

async function writeLog(c: Ctx, body: Json) {
  const job = str(body.job, 60);
  if (!job) return err(400, "bad_request", "job が必要です");
  await c.s.prepare(`INSERT INTO logs (user_id, job, result) VALUES (?1, ?2, ?3)`, job, JSON.stringify(body.result ?? null).slice(0, 4000)).run();
  return json({ ok: true });
}

/** 閲覧専用キー（Space 用）を作り直す。古い閲覧キーは無効にする */
async function newViewKey(c: Ctx) {
  const tok = randomToken("v_");
  await c.s.batch([
    c.s.prepare(`UPDATE tokens SET active = 0, revoked_at = datetime('now') WHERE user_id = ?1 AND kind = 'view' AND active = 1`),
    c.s.prepare(`INSERT INTO tokens (user_id, hash, kind) VALUES (?1, ?2, 'view')`, await sha256(tok)),
  ]);
  return json({ ok: true, view_key: tok, note: "読み取り専用。Space にはこちらを使い、利用者の合言葉は入れない" });
}

async function newIcsKey(c: Ctx, origin: string) {
  const key = randomToken("c_");
  await c.s.batch([
    c.s.prepare(`UPDATE ics_keys SET active = 0 WHERE user_id = ?1`),
    c.s.prepare(`INSERT INTO ics_keys (user_id, hash) VALUES (?1, ?2)`, await sha256(key)),
  ]);
  return json({ ok: true, url: `${origin}/ics/${key}.ics` });
}

async function setIcalUrl(c: Ctx, body: Json) {
  let u: URL;
  try { u = new URL(String(body.url ?? "")); } catch { return err(400, "bad_url", "URL が読めません"); }
  if (u.protocol !== "https:" || u.hostname !== LMS_HOST) return err(400, "bad_url", `${LMS_HOST} の URL だけ登録できます`);
  await c.s.prepare(
    `INSERT INTO ical_feeds (user_id, url_enc) VALUES (?1, ?2)
     ON CONFLICT (user_id) DO UPDATE SET url_enc = excluded.url_enc, fail_count = 0, last_error = NULL, last_run_at = NULL
     WHERE ical_feeds.user_id = ?1`, await encrypt(c.env.ICAL_KEY, u.toString())).run();
  return json({ ok: true });
}

// ---------------- ICS 配信 ----------------
const icsEsc = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\n/g, "\\n");
const icsTime = (iso: string) => new Date(iso).toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";

async function ics(env: Env, key: string) {
  const userId = await lookupIcsKey(env.DB, key);
  if (!userId) return new Response("not found", { status: 404 });
  const s = new UserScope(env.DB, userId);
  const from = jstDate(Date.now() - 30 * 86400000), to = jstDate(Date.now() + 200 * 86400000) + "T99";
  const [t, ss] = await s.batch([
    s.prepare(`SELECT id, title, due_at, estimated, course_title, url FROM tasks WHERE user_id = ?1 AND done_at IS NULL AND needs_review = 0 AND due_at >= ?2 AND due_at <= ?3 ORDER BY due_at LIMIT 500`, from, to),
    s.prepare(`SELECT id, kind, title, starts_at, ends_at, room, estimated FROM sessions WHERE user_id = ?1 AND starts_at >= ?2 AND starts_at <= ?3 AND ${NOT_DUP} ORDER BY starts_at LIMIT 500`, from, to),
  ]);
  const stamp = icsTime(new Date().toISOString());
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//tuat-dist//JA", "X-WR-CALNAME:課題・予定"];
  for (const r of t.results as { id: number; title: string; due_at: string; estimated: number; course_title: string | null; url: string | null }[]) {
    lines.push("BEGIN:VEVENT", `UID:task-${r.id}@tuat-dist`, `DTSTAMP:${stamp}`, `DTSTART:${icsTime(r.due_at)}`,
      `SUMMARY:${icsEsc("締切 " + label(r) + (r.course_title ? `（${r.course_title}）` : ""))}`, ...(r.url ? [`URL:${r.url}`] : []), "END:VEVENT");
  }
  for (const r of ss.results as { id: number; title: string; starts_at: string; ends_at: string | null; room: string | null; estimated: number }[]) {
    lines.push("BEGIN:VEVENT", `UID:session-${r.id}@tuat-dist`, `DTSTAMP:${stamp}`, `DTSTART:${icsTime(r.starts_at)}`,
      ...(r.ends_at ? [`DTEND:${icsTime(r.ends_at)}`] : []), `SUMMARY:${icsEsc(label(r))}`, ...(r.room ? [`LOCATION:${icsEsc(r.room)}`] : []), "END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return new Response(lines.join("\r\n"), { headers: { "Content-Type": "text/calendar; charset=utf-8", "Cache-Control": "private, max-age=900" } });
}

// ---------------- iCal 定期取得（数人ずつ） ----------------
async function icalToItems(s: UserScope, text: string, now = nowIso()): Promise<Item[]> {
  const rows = parseIcal(text).filter((r) => (r.ends_at ?? r.starts_at) >= now); // 過去の締切は入れない
  const existing = await s.all<{ source: string; source_id: string; title: string; due_at: string }>(
    `SELECT source, source_id, title, due_at FROM tasks WHERE user_id = ?1 AND due_at >= ?2`, now.slice(0, 10));
  // スクリプト側で入っている同じ締切は送らない。同じ日で、題名が同じか片方がもう片方を含む（「締切 」「小テスト: 」など前置きの違い）ものを同じとみなす
  const others = existing.results.filter((r) => r.source !== "ical").map((r) => ({ day: jstDay(r.due_at), t: coreTitle(r.title) }));
  const dup = (due: string, title: string) => others.some((o) => sameDeadline(o, { day: jstDay(due), t: coreTitle(title) }));
  // 前回までに iCal から入れて変わっていないものも送らない（1回の上限で後ろの分が永遠に入らない、を防ぐ）
  const same = new Set(existing.results.filter((r) => r.source === "ical").map((r) => r.source_id + "|" + r.due_at + "|" + r.title));
  return rows
    .map((r) => ({ due: r.ends_at ?? r.starts_at, r, title: r.title.replace(/^締切\s*/, "") }))
    .filter(({ due, r, title }) => !dup(due, r.title) && !same.has(r.uid + "|" + due + "|" + title))
    .sort((a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : 0)) // 締切の近い順に、上限まで。残りは次の回に入る
    .slice(0, MAX_ITEMS - 4)
    .map(({ due, r, title }) => ({ type: "task", source: "ical", source_id: r.uid, title, due_at: due, url: r.url, course_title: r.hint }));
}

async function runCron(env: Env, fetcher: typeof fetch = fetch) {
  const feeds = await dueFeeds(env.DB, Math.min(Number(env.ICAL_BATCH ?? 3), 10));
  const term = await currentTerm(env.DB, jstDate());
  for (const f of feeds) {
    const s = new UserScope(env.DB, f.user_id);
    try {
      const res = await fetcher(await decrypt(env.ICAL_KEY, f.url_enc), { signal: AbortSignal.timeout(15000), headers: { Accept: "text/calendar" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (Number(res.headers.get("Content-Length") ?? 0) > ICAL_MAX_BYTES) throw new Error("カレンダーが大きすぎます");
      const text = await res.text();
      if (text.length > ICAL_MAX_BYTES) throw new Error("カレンダーが大きすぎます");
      if (!text.includes("BEGIN:VCALENDAR")) throw new Error("iCal 形式ではありません（ログイン画面の可能性）");
      const { st } = await buildStatements(s, term, await icalToItems(s, text));
      await s.batch([
        ...st,
        s.prepare(`UPDATE ical_feeds SET last_run_at = datetime('now'), last_ok_at = datetime('now'), fail_count = 0, last_error = NULL WHERE user_id = ?1`),
        s.prepare(`UPDATE alerts SET resolved_at = datetime('now') WHERE user_id = ?1 AND source = 'ical' AND resolved_at IS NULL`),
      ]);
    } catch (e) {
      const msg = (e instanceof Error ? e.message : String(e)).slice(0, 300);
      await s.batch([
        s.prepare(`UPDATE ical_feeds SET last_run_at = datetime('now'), fail_count = fail_count + 1, last_error = ?2 WHERE user_id = ?1`, msg),
        // 3回続けて失敗したら、利用者に見える形（朝の報告）で残す
        s.prepare(`INSERT INTO alerts (user_id, source, target, message)
                   SELECT ?1, 'ical', 'LMSカレンダー', 'LMSカレンダーを読めません：' || ?2 FROM ical_feeds WHERE user_id = ?1 AND fail_count >= 3
                   ON CONFLICT (user_id, source, target) DO UPDATE SET message = excluded.message, resolved_at = NULL
                   WHERE alerts.user_id = ?1`, msg),
      ]);
    }
  }
}

// ---------------- ルーティング ----------------
async function readBody(req: Request): Promise<Json | null> {
  if (Number(req.headers.get("Content-Length") ?? 0) > MAX_BODY) return null;
  const t = await req.text();
  if (t.length > MAX_BODY) return null;
  try { const v = JSON.parse(t || "{}"); return v && typeof v === "object" && !Array.isArray(v) ? v : null; } catch { return null; }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (url.pathname === "/" || url.pathname === "/health") return json({ ok: true, service: "tuat-dist" });
    const icsM = url.pathname.match(/^\/ics\/(c_[A-Za-z0-9_-]{20,64})\.ics$/);
    if (icsM && req.method === "GET") return ics(env, icsM[1]);
    if (url.pathname === "/kit/collector.user.js" || url.pathname === "/kit/collector.meta.js") {
      const full = (collectorTemplate as string).replace("/*__LMS_CORE__*/", () => lmsCore as string).replaceAll("__API_BASE__", url.origin).replaceAll("__API_HOST__", url.hostname);
      const body = url.pathname.endsWith(".meta.js") ? full.slice(0, full.indexOf("// ==/UserScript==") + 18) + "\n" : full;
      return new Response(body, { headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "public, max-age=300" } });
    }
    if (!url.pathname.startsWith("/v1/")) return err(404, "not_found", "ありません");

    const h = req.headers.get("Authorization") ?? "";
    const a = h.startsWith("Bearer ") ? await lookupToken(env.DB, h.slice(7).trim()) : null;
    if (!a) return err(401, "invalid_token", "合言葉が違うか、無効です");
    if (env.RL && !(await env.RL.limit({ key: a.userId })).success) return err(429, "rate_limited", "呼び出しが多すぎます。1分待ってください");
    const c: Ctx = { s: new UserScope(env.DB, a.userId), kind: a.kind, env };

    const path = url.pathname.slice(4);
    if (req.method === "GET") {
      if (path === "status") return status(c);
      if (path === "deadlines") return json(await deadlineData(c.s, Math.min(Math.max(Number(url.searchParams.get("days") ?? 30) || 30, 1), 180)));
      if (path === "today") return today(c, url);
      if (["courses", "sessions", "bulletins", "materials", "alerts"].includes(path)) return list(c, path, url);
      return err(404, "not_found", "ありません");
    }
    if (req.method !== "POST") return err(405, "method", "GET か POST を使ってください");
    if (a.kind !== "full") return err(403, "read_only", "閲覧専用キーでは書き込めません");
    const body = await readBody(req);
    if (!body) return err(400, "bad_request", "JSON が読めないか、大きすぎます");
    switch (path) {
      case "ingest": return ingest(c, body);
      case "complete": return setFlag(c, body.undo === true ? "uncomplete" : "complete", body);
      case "complete-forms": return completeForms(c, body);
      case "triage": return setFlag(c, "triage", body);
      case "reviewed": return setFlag(c, "reviewed", body); // 要確認 → 締切一覧へ（未提出だった場合）
      case "materials_read": return setFlag(c, "materials_read", body);
      case "log": return writeLog(c, body);
      case "view-key": return newViewKey(c);
      case "ics-key": return newIcsKey(c, url.origin);
      case "ical-url": return setIcalUrl(c, body);
    }
    return err(404, "not_found", "ありません");
  },
  async scheduled(_e: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(runCron(env));
  },
} satisfies ExportedHandler<Env>;
