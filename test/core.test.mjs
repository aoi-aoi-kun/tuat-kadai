// LMS を読む共通部品（collector/lms-core.template.js）の単体試験。LMS の JSON を偽物の fetch で返す
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { DOMParser as LinkeDOMParser } from "linkedom";

// linkedom は断片の HTML だと body が空になるので、ブラウザと同じく html/body で包む
class DOMParser { parseFromString(s, t) { return new LinkeDOMParser().parseFromString(/<html/i.test(s) ? s : `<html><body>${s}</body></html>`, t); } }

const day = (d) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date(Date.now() + d * 864e5));
const md = (d) => { const [, m, dd] = day(d).split("-"); return `${+m}/${+dd}`; };

function load(routes) {
  const store = {};
  const fetch = async (path) => {
    const p = String(path);
    const key = Object.keys(routes).find((k) => p.startsWith(k));
    if (!key) return { ok: false, status: 404, headers: { get: () => "" }, json: async () => ({}) };
    return { ok: true, status: 200, headers: { get: () => "application/json" }, json: async () => routes[key] };
  };
  const ctx = vm.createContext({ fetch, DOMParser, URL, Intl, Date, Math, Promise, Set, Map, Object, Array, String, Number, JSON, RegExp });
  vm.runInContext(readFileSync("collector/lms-core.template.js", "utf8") + "\n;this.TuatLmsCore = TuatLmsCore;", ctx);
  const core = ctx.TuatLmsCore({ get: (k, d) => (k in store ? store[k] : d), set: (k, v) => { store[k] = v; }, ns: "t:" });
  return { core, store };
}
const sites = [{ id: "S1", title: "生態学" }];

test("締切の無い課題・小テストを捨てない（新しいものは推定の締切、古いものは要確認）", async () => {
  const { core } = load({
    "/direct/sam_pub/context/S1": { sam_pub_collection: [
      { publishedAssessmentId: 11, title: "確認テスト", dueDate: null, retractDate: null, startDate: Date.now() - 2 * 864e5 },
      { publishedAssessmentId: 12, title: "古い練習", dueDate: null, startDate: Date.now() - 60 * 864e5 },
      { publishedAssessmentId: 13, title: "期限あり", dueDate: Date.now() + 3 * 864e5 },
    ] },
  });
  const asg = [
    { id: "a1", context: "S1", title: "期限なしレポート", submissions: [] },
    { id: "a2", context: "S1", title: "提出済み期限なし", submissions: [{ submitted: true, dateSubmitted: "x" }] },
    { id: "a3", context: "S9", title: "他の科目", dueTimeString: new Date(Date.now() + 864e5).toISOString() },
  ];
  const items = await core.lmsTaskItems(asg, sites);
  const byId = Object.fromEntries(items.filter((i) => i.type === "task").map((i) => [i.source_id, i]));
  assert.ok(byId["asg:a1"], "期限なしの課題がある");
  assert.equal(byId["asg:a1"].estimated, true);
  assert.equal(byId["asg:a1"].due_at, `${day(7)}T23:59:00+09:00`);
  assert.ok(!byId["asg:a2"], "提出済みの期限なしは出さない");
  assert.equal(byId["quiz:11"].review, false);
  assert.ok(byId["quiz:11"].due_at);
  assert.equal(byId["quiz:12"].review, true);
  assert.equal(byId["quiz:12"].due_at, null);
  assert.ok(byId["quiz:13"] && !byId["quiz:13"].estimated);
  assert.equal(byId["quiz:13"].site, "S1");
});

test("お知らせ本文の「〇日まで提出」（フォームなし）を課題にする。フォームと同じ日は重ねない", async () => {
  const { core } = load({
    "/direct/lessons/site/S1": { lessons_collection: [] },
    "/direct/announcement/site/S1": { announcement_collection: [
      { id: "n1", title: "レポート課題", createdOn: Date.now() - 864e5, body: `<p>最終レポートは ${md(10)}(${"日月火水木金土"[new Date(day(10) + "T12:00:00+09:00").getDay()]}) 17:00 までにメールで提出してください。</p><p>${md(12)}は休講です。</p>` },
      { id: "n2", title: "アンケート", createdOn: Date.now(), body: `<p>回答期限 ${md(5)} 23:59</p><p><a href="https://forms.gle/abc">フォーム</a></p>` },
    ] },
  });
  const items = core.dropTextDupes(await core.pageDeadlineItems(sites));
  const text = items.filter((i) => String(i.source_id).startsWith("text:"));
  assert.equal(text.length, 1, JSON.stringify(items, null, 1));
  assert.equal(text[0].due_at, `${day(10)}T17:00:00+09:00`);
  assert.match(text[0].title, /最終レポート/);
  assert.equal(text[0].kind, "report");
  assert.ok(items.some((i) => i.kind === "form" && i.due_at.startsWith(day(5))), "フォームは別に登録");
  assert.ok(!items.some((i) => i.type === "task" && i.title.includes("休講")), "休講の行は課題にしない");
});

test("本文の締切が LMS 課題と同じ日なら、本文のほうを捨てる", () => {
  const { core } = load({});
  const due = `${day(4)}T23:59:00+09:00`;
  const out = core.dropTextDupes([
    { type: "task", source: "lms", source_id: "asg:1", course_title: "生態学", due_at: due },
    { type: "task", source: "lms_page", source_id: "text:x", course_title: "生態学", due_at: `${day(4)}T17:00:00+09:00` },
    { type: "task", source: "lms_page", source_id: "text:y", course_title: "生態学", due_at: `${day(6)}T17:00:00+09:00` },
  ]);
  assert.deepEqual(out.map((i) => i.source_id), ["asg:1", "text:y"]);
});

test("日程の行を呼ぶ側に渡す（通常の回・休講・補講振替）", async () => {
  const { core } = load({
    "/direct/lessons/site/S1": { lessons_collection: [{ id: 1, lessonTitle: "授業" }] },
    "/direct/lessons/lesson/1": { contentsList: [
      { type: 2, id: 21, name: `第9回/Class9(${md(3)})`, contentsList: [{ type: 5, html: "<p>今日の内容</p>" }] },
      { type: 2, id: 22, name: `第10回(${md(10)}) 休講`, contentsList: [{ type: 5, html: "<p>休講です</p>" }] },
    ] },
    "/direct/announcement/site/S1": { announcement_collection: [{ id: "n9", title: "補講", createdOn: Date.now(), body: `<p>${md(20)} 補講を行います</p>` }] },
  });
  const got = [];
  await core.pageDeadlineItems(sites, { onSchedule: (site, rows, makeups, readAll) => got.push({ site, rows, makeups, readAll }) });
  assert.equal(got.length, 1);
  const kinds = Object.fromEntries(got[0].rows.map((r) => [r.date, r.kind]));
  assert.equal(kinds[day(3)], "normal");
  assert.equal(kinds[day(10)], "cancel");
  assert.equal(got[0].makeups.length, 1);
  assert.equal(got[0].readAll, true);
});
