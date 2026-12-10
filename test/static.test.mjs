// 静的検査：利用者分離の作りが崩れていないか
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { assertScoped } from "../src/scope.ts";

const src = Object.fromEntries(readdirSync("src").map((f) => [f, readFileSync("src/" + f, "utf8")]));

test("env.DB / db.prepare を直接使うのは system.ts と scope.ts だけ", () => {
  for (const [f, s] of Object.entries(src)) {
    if (f === "system.ts" || f === "scope.ts") continue;
    assert.ok(!/\b(env\.DB|db)\.prepare\s*\(/.test(s), `${f} が DB を直接使っています`);
  }
});

test("UserScope に渡す SQL はすべて user_id = ?1 で絞り込まれている", () => {
  let n = 0;
  for (const [f, s] of Object.entries(src)) {
    for (const m of s.matchAll(/\b(?:s|c\.s)\.(?:prepare|all|first)(?:<[^>]*>)?\(\s*`([^`]*)`/g)) {
      n++;
      assert.doesNotThrow(() => assertScoped(m[1]), `${f}: ${m[1].slice(0, 80)}`);
    }
    for (const m of s.matchAll(/^\s*\w+: `((?:UPDATE|SELECT|INSERT|DELETE)[^`]*)`/gm)) { n++; assertScoped(m[1]); }
  }
  assert.ok(n > 30, `検査した SQL が少なすぎます（${n}）`);
});

test("絞り込みの無い SQL は拒否される", () => {
  assert.throws(() => assertScoped("SELECT * FROM tasks"));
  assert.throws(() => assertScoped("SELECT * FROM tasks WHERE id = ?2"));
  assert.throws(() => assertScoped("UPDATE tasks SET done_at = 1 WHERE id = ?1"));
  assert.throws(() => assertScoped("SELECT * FROM tasks WHERE user_id = ?"));
  assert.throws(() => assertScoped("SELECT * FROM tasks t JOIN sessions s ON 1 WHERE t.user_id = ?1"));
  assert.throws(() => assertScoped("SELECT * FROM tasks WHERE user_id = ?2"));
  assert.doesNotThrow(() => assertScoped("SELECT * FROM tasks WHERE user_id = ?1 AND id = ?2"));
});
