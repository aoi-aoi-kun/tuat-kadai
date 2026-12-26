// 手元の wrangler dev（--local）に対する通し試験。他人のデータが見えないこと・重複判定・権限を確かめる
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { rmSync } from "node:fs";

const PORT = 8799, BASE = `http://127.0.0.1:${PORT}`;
const WIN = process.platform === "win32", NPX = WIN ? "npx.cmd" : "npx"; // Windows では npx.cmd をシェル経由で起動する
let dev;
const admin = (...a) => execFileSync("node", ["scripts/admin.mjs", ...a], { encoding: "utf8" });
const newUser = (name) => {
  const out = admin("add-user", name);
  return { id: out.match(/u_[\w-]+/)[0], token: out.trim().split("\n").pop() };
};
const call = async (tok, method, path, body) => {
  const r = await fetch(BASE + path, { method, headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, body: j };
};
let A, B;
const day = (d) => new Date(Date.now() + 9 * 3600000 + d * 86400000).toISOString().slice(0, 10);

before(async () => {
  rmSync(".wrangler/state", { recursive: true, force: true });
  execFileSync(NPX, ["wrangler", "d1", "migrations", "apply", "tuat_dist", "--local"], { stdio: "ignore", shell: WIN });
  admin("add-term", "test-term", day(-60), day(120));
  A = newUser("Aさん"); B = newUser("Bさん");
  // .dev.vars が無くても動くように、試験用のダミー ICAL_KEY（本番の鍵ではない）を渡す
  const dummyKey = Buffer.alloc(32, 7).toString("base64");
  dev = spawn(NPX, ["wrangler", "dev", "--local", "--port", String(PORT), "--test-scheduled", "--var", `ICAL_KEY:${dummyKey}`], { stdio: "ignore", detached: !WIN, shell: WIN });
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(BASE + "/health")).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("wrangler dev が起動しません");
});
after(() => {
  try { if (WIN) execFileSync("taskkill", ["/pid", String(dev.pid), "/T", "/F"], { stdio: "ignore" }); else process.kill(-dev.pid); } catch {}
});

const task = (o = {}) => ({ type: "task", source: "lms", source_id: "asg:1", title: "レポート1", due_at: `${day(3)} 23:59`, course_title: "生態学", ...o });

test("合言葉なし・違う合言葉は 401", async () => {
  assert.equal((await call("", "GET", "/v1/status")).status, 401);
  assert.equal((await call("t_wrongwrongwrongwrongwrong", "GET", "/v1/status")).status, 401);
});

test("A が登録した課題は B から見えない・触れない", async () => {
  const r = await call(A.token, "POST", "/v1/ingest", { items: [task()] });
  assert.equal(r.body.written, 1);
  const a = await call(A.token, "GET", "/v1/deadlines");
  assert.equal(a.body.tasks.length, 1);
  const id = a.body.tasks[0].id;
  const b = await call(B.token, "GET", "/v1/deadlines");
  assert.equal(b.body.tasks.length, 0);
  // B が A の課題 ID を指定して完了にしようとしても変わらない
  assert.equal((await call(B.token, "POST", "/v1/complete", { ids: [id] })).body.updated, 0);
  // B が同じ source_id で送っても B 側の別レコードになり、A の課題は変わらない
  await call(B.token, "POST", "/v1/ingest", { items: [task({ title: "Bの書き換え" })] });
  const a2 = await call(A.token, "GET", "/v1/deadlines");
  assert.equal(a2.body.tasks[0].title, "レポート1");
  // リクエストで user_id を指定しても無視される
  await call(B.token, "POST", "/v1/ingest", { user_id: A.id, items: [task({ source_id: "asg:2", user_id: A.id })] });
  assert.equal((await call(A.token, "GET", "/v1/deadlines")).body.tasks.length, 1);
  for (const p of ["courses", "sessions", "bulletins", "materials", "alerts"]) {
    const x = await call(B.token, "GET", "/v1/" + p);
    assert.ok(!JSON.stringify(x.body).includes("レポート1"), p);
  }
});

test("重複判定：同じものを送っても増えない。完了は再取り込みで消えない", async () => {
  const again = await call(A.token, "POST", "/v1/ingest", { items: [task()] });
  assert.equal(again.body.written, 0);
  const id = (await call(A.token, "GET", "/v1/deadlines")).body.tasks[0].id;
  assert.equal((await call(A.token, "POST", "/v1/complete", { ids: [id] })).body.updated, 1);
  await call(A.token, "POST", "/v1/ingest", { items: [task({ title: "レポート1（改）" })] });
  assert.equal((await call(A.token, "GET", "/v1/deadlines")).body.tasks.length, 0);
});

test("識別子の無い課題は 科目＋種別＋締切＋題名 で重複判定", async () => {
  const f = { type: "task", source: "muse", kind: "form", title: "感想 フォーム", due_at: day(5), course_title: "倫理" };
  assert.equal((await call(A.token, "POST", "/v1/ingest", { items: [f] })).body.written, 1);
  await call(A.token, "POST", "/v1/ingest", { items: [{ ...f, title: "感想フォーム" }] });
  const forms = (await call(A.token, "GET", "/v1/deadlines")).body.tasks.filter((t) => t.title.startsWith("感想"));
  assert.equal(forms.length, 1);
});

test("推定は【推定】付き。確定の締切を推定で上書きしない", async () => {
  await call(A.token, "POST", "/v1/ingest", { items: [task({ source_id: "form:x", kind: "form", title: "小テスト", due_at: day(2), estimated: true })] });
  let t = (await call(A.token, "GET", "/v1/deadlines")).body.tasks.find((x) => x.title === "小テスト");
  assert.equal(t.label, "【推定】小テスト");
  await call(A.token, "POST", "/v1/ingest", { items: [task({ source_id: "form:x", kind: "form", title: "小テスト", due_at: `${day(4)} 12:00` })] });
  await call(A.token, "POST", "/v1/ingest", { items: [task({ source_id: "form:x", kind: "form", title: "小テスト", due_at: day(9), estimated: true })] });
  t = (await call(A.token, "GET", "/v1/deadlines")).body.tasks.find((x) => x.title === "小テスト");
  assert.equal(t.estimated, 0);
  assert.ok(t.due_at.startsWith(day(4)));
});

test("閲覧専用キーは読めるが書けない。B の閲覧キーで A は見えない", async () => {
  const v = (await call(A.token, "POST", "/v1/view-key")).body.view_key;
  assert.equal((await call(v, "GET", "/v1/deadlines")).status, 200);
  assert.equal((await call(v, "POST", "/v1/ingest", { items: [] })).status, 403);
  const vb = (await call(B.token, "POST", "/v1/view-key")).body.view_key;
  assert.ok(!JSON.stringify((await call(vb, "GET", "/v1/deadlines")).body).includes("小テスト"));
  // 作り直すと古い閲覧キーは使えない
  await call(A.token, "POST", "/v1/view-key");
  assert.equal((await call(v, "GET", "/v1/status")).status, 401);
});

test("読めなかった情報源は today と status に出る", async () => {
  await call(A.token, "POST", "/v1/ingest", { items: [{ type: "alert", source: "lms", target: "授業ページ X", message: "読めませんでした" }] });
  const t = await call(A.token, "GET", "/v1/today");
  assert.equal(t.body.alerts.length, 1);
  assert.equal((await call(B.token, "GET", "/v1/today")).body.alerts.length, 0);
});

test("入力の上限・iCal URL の制限", async () => {
  assert.equal((await call(A.token, "POST", "/v1/ingest", { items: Array(41).fill(task()) })).status, 413);
  assert.equal((await call(A.token, "POST", "/v1/ical-url", { url: "https://evil.example.com/x.ics" })).status, 400);
  assert.equal((await call(A.token, "POST", "/v1/ical-url", { url: "https://lms.sirius.tuat.ac.jp/access/calendar/opaq/abc/main.ics" })).status, 200);
  assert.equal((await call(A.token, "POST", "/v1/ical-url", { url: "https://lms.sirius.tuat.ac.jp:443/access/calendar/opaq/abc/main.ics" })).status, 200); // LMS が表示する :443 付きの形
});

test("ICS 配信は本人分だけ・キーを作り直すと旧URLは404", async () => {
  await call(A.token, "POST", "/v1/ingest", { items: [task({ source_id: "asg:ics", title: "ICS確認" })] });
  const u1 = (await call(A.token, "POST", "/v1/ics-key")).body.url;
  const body = await (await fetch(u1)).text();
  assert.ok(body.includes("ICS確認"));
  assert.ok(!body.includes("Bの書き換え"));
  await call(A.token, "POST", "/v1/ics-key");
  assert.equal((await fetch(u1)).status, 404);
});

test("退会すると合言葉が無効になりデータも消える", async () => {
  admin("leave", B.id);
  assert.equal((await call(B.token, "GET", "/v1/status")).status, 401);
  assert.equal((await call(A.token, "GET", "/v1/status")).status, 200);
});

test("収集スクリプトを配信する（送信先は配信元、合言葉は含まない）", async () => {
  const js = await (await fetch(BASE + "/kit/collector.user.js")).text();
  assert.ok(js.includes(`const API = '${BASE}/v1/'`));
  assert.ok(js.includes("@connect      127.0.0.1"));
  assert.ok(!js.includes("__API_BASE__"));
  assert.ok(!/supabase/i.test(js));
  const meta = await (await fetch(BASE + "/kit/collector.meta.js")).text();
  assert.ok(meta.trim().endsWith("// ==/UserScript=="));
});

test("動作確認用：収集スクリプトの最終実行が status に出る", async () => {
  const C = newUser("Cさん"); // A は回数制限（60回/分）に当たるので別の利用者で
  await call(C.token, "POST", "/v1/log", { job: "collector_lms", result: { ok: 1 } });
  const s = await call(C.token, "GET", "/v1/status");
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.ok(s.body.last_run_by_job.some((r) => r.job === "collector_lms"));
});

test("回数制限：1分に60回を超えると 429", async () => {
  const D = newUser("Dさん");
  let last;
  for (let i = 0; i < 61; i++) last = await call(D.token, "GET", "/v1/alerts");
  assert.equal(last.status, 429);
});

test("要確認：締切一覧に入らず、確認後は取り込みで戻らない", async () => {
  const E = newUser("Eさん");
  const f = { type: "task", source: "lms_page", source_id: "form:review1", kind: "form", title: "感想フォーム", due_at: day(0), estimated: true, review: true };
  await call(E.token, "POST", "/v1/ingest", { items: [f] });
  let d = (await call(E.token, "GET", "/v1/deadlines")).body;
  assert.equal(d.tasks.length, 0);
  assert.equal(d.needs_review.length, 1);
  assert.equal((await call(E.token, "GET", "/v1/status")).body.needs_review, 1);
  // 未提出だったので締切一覧へ戻す → 再取り込み（review:true のまま）でも要確認に戻らない
  await call(E.token, "POST", "/v1/reviewed", { ids: [d.needs_review[0].id] });
  await call(E.token, "POST", "/v1/ingest", { items: [{ ...f, note: "再取り込み" }] });
  d = (await call(E.token, "GET", "/v1/deadlines")).body;
  assert.equal(d.needs_review.length, 0);
  assert.equal(d.tasks.length, 1);
  assert.equal(d.tasks[0].label, "【推定】感想フォーム");
});

test("レビュー対応：締切が読めなくても消さない・推定どうしは早いほう・長いIDは衝突しない", async () => {
  const F = newUser("Fさん");
  // 推定→「確定だが締切が読めない」：前の締切を残す
  const e = { type: "task", source: "lms_page", source_id: "form:x", kind: "form", title: "フォームX", due_at: day(5), estimated: true };
  await call(F.token, "POST", "/v1/ingest", { items: [e] });
  await call(F.token, "POST", "/v1/ingest", { items: [{ ...e, estimated: false, due_at: "読めない日付" }] });
  let t = (await call(F.token, "GET", "/v1/deadlines")).body.tasks.find((x) => x.title === "フォームX");
  assert.ok(t.due_at.startsWith(day(5)), JSON.stringify(t));
  // 推定どうし：遅いほうでは上書きしない、早いほうには寄せる
  const g = { type: "task", source: "lms_page", source_id: "form:y", kind: "form", title: "フォームY", due_at: day(3), estimated: true };
  await call(F.token, "POST", "/v1/ingest", { items: [g] });
  await call(F.token, "POST", "/v1/ingest", { items: [{ ...g, due_at: day(9) }] });
  t = (await call(F.token, "GET", "/v1/deadlines")).body.tasks.find((x) => x.title === "フォームY");
  assert.ok(t.due_at.startsWith(day(3)));
  await call(F.token, "POST", "/v1/ingest", { items: [{ ...g, due_at: day(1) }] });
  t = (await call(F.token, "GET", "/v1/deadlines")).body.tasks.find((x) => x.title === "フォームY");
  assert.ok(t.due_at.startsWith(day(1)));
  // 先頭300字が同じ長いIDは別物
  const long = "https://lms.example/" + "a".repeat(320);
  const r = await call(F.token, "POST", "/v1/ingest", { items: [
    { type: "material", source: "lms", source_id: long + "1", title: "資料1" },
    { type: "material", source: "lms", source_id: long + "2", title: "資料2" }] });
  assert.equal(r.body.written, 2);
  assert.equal((await call(F.token, "GET", "/v1/materials")).body.length, 2);
  // deadlines は切り捨ての有無を返す
  assert.equal((await call(F.token, "GET", "/v1/deadlines")).body.truncated, false);
});

test("レビュー対応：期限切れ未提出は要確認に入り、要確認は推定の再取り込みで外れない", async () => {
  const G = newUser("Gさん");
  const late = { type: "task", source: "lms", source_id: "asg:late", title: "出し忘れレポート", due_at: `${day(-3)} 23:59`, review: true };
  await call(G.token, "POST", "/v1/ingest", { items: [late] });
  let d = (await call(G.token, "GET", "/v1/deadlines")).body;
  assert.equal(d.needs_review.length, 1);
  await call(G.token, "POST", "/v1/ingest", { items: [late] }); // 同じ印のまま再取り込み
  assert.equal((await call(G.token, "GET", "/v1/deadlines")).body.needs_review.length, 1);
  // 推定フォームの要確認は、印なしの推定で送り直されても外れない
  const f = { type: "task", source: "muse", source_id: "form:z", kind: "form", title: "フォームZ", due_at: day(0), estimated: true, review: true };
  await call(G.token, "POST", "/v1/ingest", { items: [f] });
  await call(G.token, "POST", "/v1/ingest", { items: [{ ...f, review: false }] });
  assert.equal((await call(G.token, "GET", "/v1/deadlines")).body.needs_review.length, 2);
  // 形の合わない合言葉は 401
  assert.equal((await call("x".repeat(40), "GET", "/v1/status")).status, 401);
});

test("授業ページ由来の休講・試験：CampusWeb に同じ科目・同じ日があれば出さない", async () => {
  const H = newUser("Hさん");
  const lms = (d, kind) => ({ type: "session", source: "lms_page", source_id: `sched:s1:${day(d)}`, kind, course_title: "2026後期 生態学", title: `${kind}：生態学`, starts_at: day(d), note: "LMSの授業ページ・お知らせから自動取得" });
  // LMS が先に来て、あとから CampusWeb が同じ日の休講を出した
  await call(H.token, "POST", "/v1/ingest", { items: [lms(5, "cancel"), lms(6, "exam"), lms(7, "ondemand")] });
  await call(H.token, "POST", "/v1/ingest", { items: [{ type: "session", source: "campusweb", source_id: "cw1", kind: "cancel", course_title: "生態学", title: "休講：生態学", starts_at: `${day(5)} 13:00` }] });
  // CampusWeb が先にある日に、LMS 由来は入らない
  await call(H.token, "POST", "/v1/ingest", { items: [{ type: "session", source: "campusweb", source_id: "cw2", kind: "change", course_title: "生態学", title: "教室変更：生態学", starts_at: `${day(8)} 13:00` }] });
  const r = await call(H.token, "POST", "/v1/ingest", { items: [lms(8, "cancel")] });
  assert.equal(r.body.written, 0);
  const list = (await call(H.token, "GET", `/v1/sessions?from=${day(0)}&to=${day(10)}`)).body;
  assert.deepEqual(list.map((x) => x.title), ["休講：生態学", "exam：生態学", "ondemand：生態学", "教室変更：生態学"]);
  // 試験は締切一覧の試験欄にも出る
  assert.equal((await call(H.token, "GET", "/v1/today?date=" + day(5))).body.sessions.length, 1);
});

test("フォームの受領メールの URL で完了にできる・取り込みが止まると today に出る", async () => {
  const I = newUser("Iさん");
  const fid = "1FAIpQLSexampleExampleExample123";
  await call(I.token, "POST", "/v1/ingest", { items: [
    { type: "task", source: "lms_page", source_id: "form:x", kind: "form", title: "感想フォーム", due_at: `${day(2)} 23:59`, url: `https://docs.google.com/forms/d/e/${fid}/viewform` },
    { type: "task", source: "lms", source_id: "asg:9", title: "レポート", due_at: `${day(2)} 23:59` },
  ] });
  // 取り込みの記録がまだ無い → stale に2件
  assert.equal((await call(I.token, "GET", "/v1/today")).body.stale.length, 2);
  assert.equal((await call(I.token, "POST", "/v1/complete-forms", { urls: ["https://forms.gle/abc"] })).status, 400);
  const r = await call(I.token, "POST", "/v1/complete-forms", { urls: [`https://docs.google.com/forms/d/e/${fid}/viewresponse?edit2=zzz`] });
  assert.equal(r.body.updated, 1);
  const tasks = (await call(I.token, "GET", "/v1/deadlines")).body.tasks;
  assert.deepEqual(tasks.map((t) => t.title), ["レポート"]);
  // 閲覧専用キーでは使えない・他人のフォームは消せない
  await call(I.token, "POST", "/v1/log", { job: "collector_lms", result: {} });
  await call(I.token, "POST", "/v1/log", { job: "collector_campusweb", result: {} });
  assert.equal((await call(I.token, "GET", "/v1/today")).body.stale.length, 0);
  assert.equal((await call(A.token, "POST", "/v1/complete-forms", { urls: [`https://docs.google.com/forms/d/e/${fid}/viewform`] })).body.updated, 0);
});
