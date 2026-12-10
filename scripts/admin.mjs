// 運営者用の管理（HTTP の管理口は作らない。運営者 PC から wrangler で D1 を直接操作する）
//   node scripts/admin.mjs add-user "表示名" [--remote]   … 利用者を作り、合言葉を1回だけ表示
//   node scripts/admin.mjs reissue <user_id> [--remote]   … 旧合言葉を全部無効化してから新しく発行
//   node scripts/admin.mjs view-key <user_id> [--remote] … 読み取り専用キーを発行（旧い閲覧キーは無効化。合言葉はそのまま）
//   node scripts/admin.mjs revoke <user_id> [--remote]    … 合言葉を即時無効化（漏えい時）
//   node scripts/admin.mjs leave <user_id> [--remote]     … 退会：無効化＋その利用者のデータ削除
//   node scripts/admin.mjs purge-term <term_id> [--remote] … 学期末削除（件数を logs に控えてから削除）
//   node scripts/admin.mjs add-term <id> <開始日> <終了日> [--remote]
// 既定は --local（手元の試験用DB）。本番は --remote を付ける。
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const remote = args.includes("--remote");
const clip = args.includes("--clip"); // 合言葉を画面に出さずクリップボードへ（Windows）
const [cmd, a1, a2, a3] = args.filter((x) => !x.startsWith("--"));
const DB = process.env.TUAT_DB || "tuat_dist";
const CONFIG = process.env.TUAT_CONFIG ? ["-c", process.env.TUAT_CONFIG] : [];
function showToken(t, label) {
  if (clip) { execFileSync("clip", { input: t }); console.log(label + "：クリップボードにコピーしました（画面には出しません）"); }
  else console.log(label + "（この画面でしか表示しません。本人へ個別に渡してください）:\n" + t);
}
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
const token = (p) => p + randomBytes(24).toString("base64url");
const sha = (s) => createHash("sha256").update(s).digest("hex");
const idOk = (v) => /^u_[A-Za-z0-9_-]{6,40}$/.test(v ?? "") || die("user_id が不正です");
function die(m) { console.error("✗ " + m); process.exit(1); }
function sql(s) {
  // shell を通すと Windows で SQL が空白で分割されるため、wrangler の JS を node で直接起動する
  const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
  const out = execFileSync(process.execPath, [wrangler, "d1", "execute", DB, ...CONFIG, remote ? "--remote" : "--local", "--json", "--command", s], { encoding: "utf8" });
  return JSON.parse(out);
}
const USER_DATA = ["courses", "sessions", "tasks", "bulletins", "materials", "alerts", "logs", "ical_feeds", "ics_keys", "usage"];

switch (cmd) {
  case "add-user": {
    if (!a1) die("表示名を指定してください");
    const id = "u_" + randomBytes(9).toString("base64url");
    const t = token("t_");
    sql(`INSERT INTO users (id, display_name) VALUES (${q(id)}, ${q(a1)}); INSERT INTO tokens (hash, user_id, kind) VALUES (${q(sha(t))}, ${q(id)}, 'full');`);
    console.log(`✓ 利用者 ${id}（${a1}）を作りました`);
    showToken(t, "合言葉");
    break;
  }
  case "reissue": {
    idOk(a1);
    const t = token("t_");
    sql(`UPDATE tokens SET active = 0, revoked_at = datetime('now') WHERE user_id = ${q(a1)} AND active = 1; INSERT INTO tokens (hash, user_id, kind) VALUES (${q(sha(t))}, ${q(a1)}, 'full');`);
    console.log("✓ 旧合言葉を無効化して再発行しました（閲覧キー・ICSは利用者が作り直し）");
    showToken(t, "新しい合言葉");
    break;
  }
  case "view-key": {
    idOk(a1);
    const t = token("v_");
    sql(`UPDATE tokens SET active = 0, revoked_at = datetime('now') WHERE user_id = ${q(a1)} AND kind = 'view' AND active = 1; INSERT INTO tokens (hash, user_id, kind) VALUES (${q(sha(t))}, ${q(a1)}, 'view');`);
    console.log("✓ 読み取り専用キーを発行しました（合言葉・収集スクリプトはそのまま）");
    showToken(t, "読み取り専用キー");
    break;
  }
  case "revoke":
    idOk(a1);
    sql(`UPDATE tokens SET active = 0, revoked_at = datetime('now') WHERE user_id = ${q(a1)} AND active = 1; UPDATE ics_keys SET active = 0 WHERE user_id = ${q(a1)};`);
    console.log("✓ 無効化しました");
    break;
  case "leave":
    idOk(a1);
    sql([
      `UPDATE tokens SET active = 0, revoked_at = datetime('now') WHERE user_id = ${q(a1)}`,
      ...USER_DATA.map((t) => `DELETE FROM ${t} WHERE user_id = ${q(a1)}`),
      `UPDATE users SET status = 'left', display_name = '(退会)' WHERE id = ${q(a1)}`,
    ].join("; ") + ";");
    console.log("✓ 退会処理をしました（D1 のバックアップ（Time Travel）からは最大7日で消えます）");
    break;
  case "purge-term": {
    if (!a1) die("学期 ID を指定してください");
    const tables = ["bulletins", "materials", "tasks", "sessions", "courses"];
    const counts = sql(tables.map((t) => `SELECT '${t}' t, COUNT(*) n FROM ${t} WHERE term_id = ${q(a1)}`).join(" UNION ALL "));
    const summary = JSON.stringify(counts[0]?.results ?? []);
    sql([
      `INSERT INTO logs (user_id, job, result) VALUES ('_operator', 'purge-term', ${q(JSON.stringify({ term: a1, counts: JSON.parse(summary) }))})`,
      ...tables.map((t) => `DELETE FROM ${t} WHERE term_id = ${q(a1)}`),
      `DELETE FROM logs WHERE user_id <> '_operator' AND created_at < (SELECT ends_on FROM terms WHERE id = ${q(a1)})`,
      `DELETE FROM usage WHERE day < date('now', '-30 days')`,
    ].join("; ") + ";");
    console.log(`✓ ${a1} を削除しました: ${summary}`);
    break;
  }
  case "add-term":
    if (!a1 || !/^\d{4}-\d{2}-\d{2}$/.test(a2 ?? "") || !/^\d{4}-\d{2}-\d{2}$/.test(a3 ?? "")) die("add-term <id> <YYYY-MM-DD> <YYYY-MM-DD>");
    sql(`INSERT INTO terms (id, starts_on, ends_on) VALUES (${q(a1)}, ${q(a2)}, ${q(a3)}) ON CONFLICT (id) DO UPDATE SET starts_on = excluded.starts_on, ends_on = excluded.ends_on;`);
    console.log("✓ 学期を登録しました");
    break;
  default:
    die("使い方はファイル先頭のコメントを見てください");
}
