// iCal と収集スクリプトの重複判定（表記ゆれ）の単体試験
import { test } from "node:test";
import assert from "node:assert/strict";
import { coreTitle, jstDay, sameDeadline } from "../src/util.ts";

const k = (due, title) => ({ day: jstDay(due), t: coreTitle(title) });

test("表記ゆれは同じ締切とみなす", () => {
  const lms = k("2026-12-20T14:59:00Z", "第3回レポート");
  assert.ok(sameDeadline(lms, k("2026-12-20T14:59:00Z", "締切 第3回レポート")));
  assert.ok(sameDeadline(lms, k("2026-12-20T14:59:00Z", "締切　第３回 レポート"))); // 全角・空白
  assert.ok(sameDeadline(lms, k("2026-12-20T14:59:00Z", "【生態学】第3回レポート")));
  assert.ok(sameDeadline(k("2026-12-20T10:00:00Z", "小テスト: 第5回確認テスト"), k("2026-12-20T14:59:00Z", "締切 第5回確認テスト（再提出可）")));
});

test("日付が違う・題名が違うものは別物", () => {
  const lms = k("2026-12-20T14:59:00Z", "第3回レポート");
  assert.ok(!sameDeadline(lms, k("2026-12-21T14:59:00Z", "締切 第3回レポート")));
  assert.ok(!sameDeadline(lms, k("2026-12-20T14:59:00Z", "締切 第4回レポート")));
  assert.ok(!sameDeadline(k("2026-12-20T14:59:00Z", "課題"), k("2026-12-20T14:59:00Z", "締切 課題提出（期末）"))); // 短すぎる題名は含むだけでは同じにしない
});

test("日本時間の日付で比べる（UTC で日をまたいでも同じ日）", () => {
  assert.equal(jstDay("2026-12-20T15:30:00Z"), "2026-12-21");
  assert.equal(jstDay("2026-12-20T14:59:00Z"), "2026-12-20");
});
