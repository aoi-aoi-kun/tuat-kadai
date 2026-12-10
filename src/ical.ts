// iCal の読み取り（解析のみ。外部への通信は含まない）
export type IcalRow = {
  uid: string;
  title: string;
  starts_at: string; // ISO 8601（+09:00 などオフセット付き）
  ends_at: string | null;
  url: string | null;
  hint: string | null; // 授業の手がかり（CATEGORIES）
};

const MAX_BYTES = 5_000_000;

/** 折り返し行をつなげて、1行ずつに分ける（RFC 5545 3.1） */
function unfold(text: string): string[] {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n[ \t]/g, "").split("\n");
}

/** 値のエスケープを戻す（\n \, \; \\） */
function unescapeText(v: string): string {
  return v.replace(/\\([nN,;\\])/g, (_, c) => (c === "n" || c === "N" ? "\n" : c));
}

type Prop = { name: string; params: Record<string, string>; value: string };

function parseLine(line: string): Prop | null {
  // 名前;パラメータ=値:値   （パラメータ値は "..." で囲まれることがある）
  let i = 0;
  let inQuote = false;
  for (; i < line.length; i++) {
    const c = line[i];
    if (c === '"') inQuote = !inQuote;
    else if (c === ":" && !inQuote) break;
  }
  if (i >= line.length) return null;
  const head = line.slice(0, i);
  const value = line.slice(i + 1);
  const parts = head.match(/("[^"]*"|[^;])+/g) ?? [];
  const name = (parts.shift() ?? "").toUpperCase();
  const params: Record<string, string> = {};
  for (const p of parts) {
    const eq = p.indexOf("=");
    if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, "");
  }
  return { name, params, value };
}

/** 指定したタイムゾーンでの、その日時のUTCとの差（分） */
function tzOffsetMinutes(timeZone: string, utcMillis: number): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const p = Object.fromEntries(dtf.formatToParts(new Date(utcMillis)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return Math.round((asUtc - utcMillis) / 60000);
}

function iso(utcMillis: number, offsetMin: number): string {
  const local = new Date(utcMillis + offsetMin * 60000).toISOString().slice(0, 19);
  const sign = offsetMin >= 0 ? "+" : "-";
  const a = Math.abs(offsetMin);
  return `${local}${sign}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
}

const JST = "Asia/Tokyo";

/**
 * DTSTART / DTEND を ISO 文字列にする。
 * 日付だけ（終日）のときは日本時間の 00:00、isEnd なら前日の 23:59（DTEND は翌日を指すため）。
 */
export function toIso(prop: Prop, isEnd = false): string | null {
  const v = prop.value.trim();
  const date = v.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (date || prop.params.VALUE === "DATE") {
    const m = date ?? v.match(/^(\d{4})(\d{2})(\d{2})/);
    if (!m) return null;
    let ms = Date.UTC(+m[1], +m[2] - 1, +m[3]) - 9 * 3600000; // JST 00:00
    if (isEnd) ms -= 60000; // 前日の 23:59
    return iso(ms, 9 * 60);
  }
  const t = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/);
  if (!t) return null;
  const wall = Date.UTC(+t[1], +t[2] - 1, +t[3], +t[4], +t[5], +(t[6] ?? 0));
  if (t[7]) return iso(wall, tzOffsetMinutes(JST, wall));
  let tz = prop.params.TZID ?? JST;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    tz = JST; // Windows 名などで分からないタイムゾーンは日本時間とみなす
  }
  // 壁時計の時刻 → UTC（夏時間の境目も2回で合わせる）
  let utc = wall - tzOffsetMinutes(tz, wall) * 60000;
  utc = wall - tzOffsetMinutes(tz, utc) * 60000;
  return iso(utc, tzOffsetMinutes(JST, utc));
}

/** iCal テキストから VEVENT を取り出す */
export function parseIcal(text: string): IcalRow[] {
  const rows: IcalRow[] = [];
  let cur: Record<string, Prop> | null = null;
  let depth = 0; // VEVENT の中の VALARM などは読み飛ばす
  for (const line of unfold(text)) {
    if (!line) continue;
    const p = parseLine(line);
    if (!p) continue;
    if (p.name === "BEGIN") {
      if (p.value.toUpperCase() === "VEVENT" && !cur) { cur = {}; depth = 0; }
      else if (cur) depth++;
      continue;
    }
    if (p.name === "END") {
      if (cur && depth > 0) { depth--; continue; }
      if (cur && p.value.toUpperCase() === "VEVENT") {
        const start = cur.DTSTART ? toIso(cur.DTSTART) : null;
        const status = cur.STATUS?.value.toUpperCase();
        if (cur.UID && start && status !== "CANCELLED") {
          const allDay = /^\d{8}$/.test(cur.DTSTART.value.trim()) || cur.DTSTART.params.VALUE === "DATE";
          const dtend = cur.DTEND
            ? toIso(cur.DTEND, true)
            : allDay ? start.replace("T00:00:00", "T23:59:00") : null; // 終日で終わりがなければ、その日の 23:59
          const url = cur.URL?.value.trim() ?? null;
          rows.push({
            uid: cur.UID.value.trim(),
            title: unescapeText(cur.SUMMARY?.value ?? "").trim() || "(件名なし)",
            starts_at: start,
            ends_at: dtend && dtend >= start ? dtend : null,
            url: url && /^https:\/\//.test(url) ? url : null,
            hint: cur.CATEGORIES ? unescapeText(cur.CATEGORIES.value.split(/(?<!\\),/)[0]).trim() || null : null,
          });
        }
        cur = null;
      }
      continue;
    }
    if (cur && depth === 0 && !(p.name in cur)) cur[p.name] = p;
  }
  return rows;
}

