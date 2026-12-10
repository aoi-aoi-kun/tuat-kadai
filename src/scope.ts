// 利用者分離の共通処理（D1 には RLS がないので、ここ1か所で必ず絞り込む）
//
// ルール
//  - 利用者データ（下の USER_TABLES）に触る SQL は、すべて UserScope.prepare() を通す。
//  - その SQL は利用者 ID を ?1 で受ける（WHERE user_id = ?1 / INSERT の先頭列 user_id に ?1）。
//    ?1 には合言葉から決まった利用者 ID を必ずここで入れる。呼び出し側は利用者 ID を渡せない。
//  - プレースホルダは番号付き（?2, ?3 …）だけ。番号なしの ? は位置がずれるので拒否する。
//  - 条件を書き忘れた SQL は実行前に例外になる（テストでも全 SQL を検査する）。
//  - 利用者をまたぐ処理（合言葉の照合・学期・iCal の順番待ち一覧）は system.ts だけが行う。

export const USER_TABLES = [
  "users", "tokens", "courses", "sessions", "tasks", "bulletins", "materials",
  "alerts", "logs", "ical_feeds", "ics_keys", "usage",
] as const;

const TABLE_RE = new RegExp(`\\b(?:FROM|JOIN|UPDATE|INTO)\\s+(${USER_TABLES.join("|")})\\b`, "gi");
const GUARD_RE = /\buser_id\s*=\s*\?1\b/gi;
const INSERT_RE = /\(\s*user_id\b[^)]*\)\s*(?:VALUES\s*\(\s*\?1\b|SELECT\s+\?1\b)/gi;

export class ScopeError extends Error {}

/** 利用者の絞り込みが入っていない SQL を拒否する */
export function assertScoped(sql: string): void {
  if (/\?(?!\d)/.test(sql)) throw new ScopeError("番号なしの ? は使えません（?1 は利用者 ID 用）");
  const tables = sql.match(TABLE_RE)?.length ?? 0;
  if (tables === 0) throw new ScopeError("利用者データのテーブルを使わない SQL は UserScope で実行しません");
  const guards = (sql.match(GUARD_RE)?.length ?? 0) + (sql.match(INSERT_RE)?.length ?? 0);
  if (guards < tables) throw new ScopeError(`利用者の絞り込みが足りません（テーブル ${tables} か所に対し user_id = ?1 が ${guards} か所）: ${sql.slice(0, 120)}`);
}

export class UserScope {
  private readonly db: D1Database;
  readonly userId: string;
  constructor(db: D1Database, userId: string) {
    this.db = db;
    this.userId = userId;
    if (!/^u_[A-Za-z0-9_-]{6,40}$/.test(userId)) throw new ScopeError("利用者 ID が不正");
  }
  /** ?1 = 利用者 ID。args は ?2 から順に入る */
  prepare(sql: string, ...args: unknown[]): D1PreparedStatement {
    assertScoped(sql);
    return this.db.prepare(sql).bind(this.userId, ...args);
  }
  batch(st: D1PreparedStatement[]) {
    return this.db.batch(st);
  }
  first<T>(sql: string, ...args: unknown[]) {
    return this.prepare(sql, ...args).first<T>();
  }
  all<T>(sql: string, ...args: unknown[]) {
    return this.prepare(sql, ...args).all<T>();
  }
}
