// 利用者をまたぐ処理はこのファイルだけ（ここ以外で env.DB を直接使わない。テストで検査する）
import { sha256 } from "./util";

export type Kind = "full" | "view";

/** 合言葉 → 利用者 ID。見つからない・無効・退会済みなら null */
export async function lookupToken(db: D1Database, token: string): Promise<{ userId: string; kind: Kind } | null> {
  // 形の合わないもの（総当たり・いたずら）は DB に問い合わせずに断る
  if (!/^[tv]_[A-Za-z0-9_-]{20,64}$/.test(token)) return null;
  const row = await db.prepare(
    `SELECT t.user_id, t.kind FROM tokens t JOIN users u ON u.id = t.user_id
     WHERE t.hash = ?1 AND t.active = 1 AND u.status = 'active'`,
  ).bind(await sha256(token)).first<{ user_id: string; kind: Kind }>();
  return row ? { userId: row.user_id, kind: row.kind } : null;
}

/** ICS 配信キー → 利用者 ID */
export async function lookupIcsKey(db: D1Database, key: string): Promise<string | null> {
  const row = await db.prepare(
    `SELECT k.user_id FROM ics_keys k JOIN users u ON u.id = k.user_id WHERE k.hash = ?1 AND k.active = 1 AND u.status = 'active'`,
  ).bind(await sha256(key)).first<{ user_id: string }>();
  return row?.user_id ?? null;
}

/** 今日を含む学期（全員共通の学年暦） */
export async function currentTerm(db: D1Database, today: string): Promise<string> {
  const r = await db.prepare(`SELECT id FROM terms WHERE starts_on <= ?1 AND ends_on >= ?1 ORDER BY starts_on DESC LIMIT 1`)
    .bind(today).first<{ id: string }>();
  return r?.id ?? "unknown";
}

/** iCal 取得の順番待ち（利用者 ID と暗号化 URL だけを返す。中身の処理は UserScope で行う） */
export async function dueFeeds(db: D1Database, n: number) {
  return (await db.prepare(
    `SELECT f.user_id, f.url_enc FROM ical_feeds f JOIN users u ON u.id = f.user_id
     WHERE u.status = 'active' AND (f.last_run_at IS NULL OR f.last_run_at < datetime('now', '-55 minutes'))
     ORDER BY f.last_run_at IS NOT NULL, f.last_run_at LIMIT ?1`,
  ).bind(n).all<{ user_id: string; url_enc: string }>()).results;
}
