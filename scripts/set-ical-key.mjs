// iCal URL 暗号化用の鍵（Secret ICAL_KEY）を作り直して設定する。値は画面にもファイルにも出さない。
//   node scripts/set-ical-key.mjs            … 本番（wrangler.toml）
//   node scripts/set-ical-key.mjs -c wrangler.test.toml … 試験
// 注意：作り直すと、登録済みの iCal URL は読めなくなる（利用者に登録し直してもらう）
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const key = randomBytes(32).toString("base64"); // 44文字、改行や BOM を付けない
const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
execFileSync(process.execPath, [wrangler, "secret", "put", "ICAL_KEY", ...process.argv.slice(2)], { input: key, stdio: ["pipe", "inherit", "inherit"] });
console.log("✓ ICAL_KEY を設定しました（値は表示しません）");
