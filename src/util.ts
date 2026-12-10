// 共通の小道具（DB に触らない）
export async function sha256(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export function randomToken(prefix: string): string {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return prefix + btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
/** 日本時間の日付 'YYYY-MM-DD' */
export const jstDate = (ms = Date.now()) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
export const nowIso = (ms = Date.now()) => new Date(ms + 9 * 3600000).toISOString().slice(0, 19) + "+09:00";

/** 日時を JST の ISO に揃える（'2026-12-10 23:59' / Z 付き / 日付のみ を受ける） */
export function normTime(v: unknown, endOfDay = true): string | null {
  if (v == null || v === "") return null;
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s}T${endOfDay ? "23:59:00" : "00:00:00"}+09:00`;
  const local = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(:\d{2})?$/);
  if (local) return `${local[1]}T${local[2]}${local[3] ?? ":00"}+09:00`;
  const ms = Date.parse(s);
  return Number.isNaN(ms) ? null : nowIso(ms);
}
export const str = (v: unknown, max: number): string | null => (v == null || v === "" ? null : String(v).slice(0, max));
export const normTitle = (t: string) => t.normalize("NFKC").replace(/\s+/g, "").replace(/^締切/, "").toLowerCase();

// iCal と収集スクリプトの重複判定（表記ゆれ対策）。前置き（締切・小テスト:・【…】）と括弧・記号を除いた題名で比べる
export const jstDay = (iso: string) => nowIso(Date.parse(iso)).slice(0, 10);
export const coreTitle = (t: string) =>
  normTitle(t).replace(/^(小テスト[:：]|課題[:：]|【[^】]*】)/, "").replace(/[「」『』()（）\[\]［］【】:：・\-－_]/g, "");
// 同じ日で、題名が同じか、4文字以上で片方がもう片方を含むものを同じ締切とみなす
export const sameDeadline = (a: { day: string; t: string }, b: { day: string; t: string }) =>
  a.day === b.day && (a.t === b.t || (Math.min(a.t.length, b.t.length) >= 4 && (a.t.includes(b.t) || b.t.includes(a.t))));

// iCal URL の暗号化（AES-GCM、鍵は Secret ICAL_KEY）
async function aesKey(b64?: string): Promise<CryptoKey> {
  if (!b64) throw new Error("ICAL_KEY が未設定");
  const clean = b64.replace(/[^A-Za-z0-9+/=]/g, ""); // 設定時に紛れ込んだ改行・BOM などを除く
  return crypto.subtle.importKey("raw", Uint8Array.from(atob(clean), (c) => c.charCodeAt(0)), "AES-GCM", false, ["encrypt", "decrypt"]);
}
export async function encrypt(keyB64: string | undefined, plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(keyB64), new TextEncoder().encode(plain)));
  const all = new Uint8Array(12 + ct.length); all.set(iv); all.set(ct, 12);
  return btoa(String.fromCharCode(...all));
}
export async function decrypt(keyB64: string | undefined, enc: string): Promise<string> {
  const all = Uint8Array.from(atob(enc), (c) => c.charCodeAt(0));
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.slice(0, 12) }, await aesKey(keyB64), all.slice(12)));
}
