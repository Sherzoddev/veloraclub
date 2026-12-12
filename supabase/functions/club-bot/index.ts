// The club's own Telegram bot — one bot, two audiences.
//
// Which club an update belongs to comes from a secret in the webhook URL, so
// a single deployed service serves every club that has pasted a BotFather
// token into the app.
//
// The first person to press /start owns the bot: they become ADMIN, and
// everyone after them is a CLIENT until an admin invites them with a code.
// Клиенты никогда не видят админских кнопок — the menu is built from the
// caller's role, not hidden behind a check.
//
// Ported from the Supabase Edge Function (Deno) version: that architecture
// paid a cold-start tax on nearly every request (confirmed in prod logs --
// even a bare GET with zero DB work took 2+ seconds) because each incoming
// webhook could spin up a fresh Deno isolate. This is the same bot logic
// running as a persistent Node process instead, matching how the club's
// other (faster) reference bot at mini-app/bot is built: one warm process,
// one Supabase client, image/font caches that survive across requests.

// ── Supabase Edge Function build ──────────────────────────────────────────
// This file is club-bot-service/src/index.ts (the version that ran on Railway)
// run as the Supabase Edge Function "club-bot": Railway stopped, Supabase is
// free. Only the runtime glue differs (imports, no undici agent, background
// work kept alive with EdgeRuntime.waitUntil); the bot logic is the same.
import process from "node:process";
import { randomUUID } from "node:crypto";
// @deno-types="npm:@types/express@4.17.21"
import express from "npm:express@4.21.0";
import { parseClipMoment } from "./clipTime.ts";
import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2.45.0";

let imagingModule: Promise<typeof import("./_imaging.ts")> | null = null;
const imaging = () => imagingModule ??= import("./_imaging.ts");

// Work that must go on after Telegram got its answer (broadcasts, gifts).
declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;
function background(p: Promise<unknown>) {
  try {
    if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(p);
  } catch (_) { /* not on the edge runtime: the promise runs anyway */ }
}

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!SUPABASE_URL || !SERVICE_KEY) {
  console.error("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY не заданы — задайте их в переменных окружения сервиса.");
  process.exit(1);
}

// One client, created once at process start and reused for every request --
// the whole point of running as a persistent process rather than a
// per-request serverless invocation.
// The DB lives in Sydney and this service in Amsterdam: a fresh TLS
// handshake there costs ~3 round trips (~1s). Node's default fetch drops idle
// sockets after 4s, so almost every tap from a quiet bot paid that handshake
// again -- keep sockets open far longer, and keepDbWarm() below stops them
// from going idle at all.
const sb: SupabaseClient = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false },
});

// A handler fans out up to ~3 queries at once, so keep that many sockets hot.
function keepDbWarm() {
  const ping = () => sb.from("clubs").select("id").limit(1).then(() => undefined, () => undefined);
  const tick = () => void Promise.all([ping(), ping(), ping()]);
  tick();
}
keepDbWarm();

type Club = {
  club_id: string;
  club_name: string;
  bot_token: string;
  currency_suffix: string;
  timezone: string;
  bot_welcome_photo_url: string | null;
};

const clubCache = new Map<string, { value: any; expiresAt: number }>();
async function clubBySecret(sb: SupabaseClient, secret: string) {
  const cached = clubCache.get(secret);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const { data } = await sb.rpc("bot_club_by_secret", { p_secret: secret });
  if (data?.ok) clubCache.set(secret, { value: data, expiresAt: Date.now() + 5 * 60_000 });
  return data;
}

// Language, role and terms acceptance are read on every single update but
// almost never change -- remembering them skips a whole Sydney round trip
// per tap. Short TTL so an admin revoked elsewhere loses access quickly.
type UserCtx = { lang: Lang; role: string; termsAccepted: boolean; expiresAt: number };
const userCache = new Map<string, UserCtx>();
const USER_TTL = 3 * 60_000;
const userKey = (clubId: string, tgId: number) => `${clubId}:${tgId}`;
function patchUserCache(clubId: string, tgId: number, patch: Partial<UserCtx>) {
  const key = userKey(clubId, tgId);
  const current = userCache.get(key);
  if (current) userCache.set(key, { ...current, ...patch });
}

// Mirrors the Mini App's own gate (client-webapp bootstrap checks the same
// cash_shifts row) so a client can't start a booking through the bot's text
// menu during a window the site already refuses -- not cached, a shift that
// just closed must stop bookings immediately, not up to a minute later.
async function isClubOpen(sb: SupabaseClient, clubId: string): Promise<boolean> {
  const { data } = await sb.from("cash_shifts").select("id").eq("club_id", clubId).eq("status", "OPEN").limit(1).maybeSingle();
  return Boolean(data);
}

// "🎬 Мои удары": the tables the camera program in the club can cut right now
// (it reports them every few seconds); empty while the program is off.
type ClipTable = { id: string; name: string };
const clipTablesCache = new Map<string, { at: number; tables: ClipTable[] }>();

async function clipTables(sb: SupabaseClient, clubId: string, maxAgeMs = 30_000): Promise<ClipTable[]> {
  const hit = clipTablesCache.get(clubId);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.tables;
  const { data, error } = await sb.rpc("bot_clip_tables", { p_club_id: clubId });
  const tables: ClipTable[] = !error && Array.isArray(data) ? data : [];
  clipTablesCache.set(clubId, { at: Date.now(), tables });
  return tables;
}

type Lang = "ru" | "uz";
const L = (lang: Lang, ru: string, uz: string) => (lang === "uz" ? uz : ru);

const money = (n: number) => new Intl.NumberFormat("ru-RU").format(Math.round(n));

const DIVIDER = "┄┄┄┄┄┄┄┄┄┄┄┄";

const medal = (i: number) => (i === 0 ? "🥇" : i === 1 ? "🥈" : i === 2 ? "🥉" : `${i + 1}.`);

function hhmm(iso: string, timeZone: string) {
  return new Intl.DateTimeFormat("ru-RU", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .format(new Date(iso));
}

function fmtDateTimeRu(iso: string, timeZone: string) {
  return new Intl.DateTimeFormat("ru-RU", {
    timeZone, day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(new Date(iso));
}

function dayLabel(iso: string, timeZone: string) {
  const d = new Intl.DateTimeFormat("ru-RU", { timeZone, day: "2-digit", month: "2-digit" }).format(new Date(iso));
  return `${d} ${hhmm(iso, timeZone)}`;
}

// --- Bookings on the table board -------------------------------------------
type Resv = { starts_at: string; ends_at: string; open_ended?: boolean };
const resvOf = (r: Record<string, unknown>): Resv[] => Array.isArray(r.reservations) ? r.reservations as Resv[] : [];
const dateKey = (iso: string | Date, timeZone: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
// "21:00" today, "завтра 10:00" otherwise.
function resvWhen(iso: string, timeZone: string, lang: Lang) {
  const today = dateKey(new Date(), timeZone) === dateKey(iso, timeZone);
  return `${today ? "" : L(lang, "завтра ", "ertaga ")}${hhmm(iso, timeZone)}`;
}
const VIP = (lang: Lang) => L(lang, "VIP тариф", "VIP tarif");
// "с 21:00 · VIP тариф" for an open-ended booking, "19:00–21:00" otherwise.
function resvSpan(v: Resv, timeZone: string, lang: Lang) {
  return v.open_ended
    ? `${L(lang, "с", "")} ${resvWhen(v.starts_at, timeZone, lang)}${L(lang, "", " dan")} · ${VIP(lang)}`.trim()
    : `${resvWhen(v.starts_at, timeZone, lang)}–${hhmm(v.ends_at, timeZone)}`;
}
// "бронь до 22:00", or "бронь · VIP тариф" while an open-ended one holds it.
const resvHoldLabel = (v: Resv, timeZone: string, lang: Lang) => v.open_ended
  ? `${L(lang, "бронь", "bron")} · ${VIP(lang)}`
  : `${L(lang, "бронь до", "bron")} ${hhmm(v.ends_at, timeZone)}${L(lang, "", " gacha")}`;
// The booking that holds the table right now, if any.
const resvNow = (r: Record<string, unknown>) => resvOf(r).find((v) =>
  new Date(v.starts_at).getTime() <= Date.now() && new Date(v.ends_at).getTime() > Date.now());
const resvNext = (r: Record<string, unknown>) => resvOf(r).find((v) => new Date(v.starts_at).getTime() > Date.now());

const MONTHS_RU = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
const MONTHS_UZ = ["yanvar", "fevral", "mart", "aprel", "may", "iyun", "iyul", "avgust", "sentabr", "oktabr", "noyabr", "dekabr"];
const WEEKDAYS_RU = ["воскресенье", "понедельник", "вторник", "среда", "четверг", "пятница", "суббота"];
const WEEKDAYS_UZ = ["yakshanba", "dushanba", "seshanba", "chorshanba", "payshanba", "juma", "shanba"];

function ticketDateLabel(iso: string, timeZone: string, lang: Lang): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, day: "numeric", month: "numeric", weekday: "short" })
    .formatToParts(new Date(iso));
  const day = Number(parts.find((p) => p.type === "day")?.value ?? "1");
  const month = Number(parts.find((p) => p.type === "month")?.value ?? "1") - 1;
  const weekdayShort = parts.find((p) => p.type === "weekday")?.value ?? "Sun";
  const shortToIndex: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const wd = shortToIndex[weekdayShort] ?? 0;
  return lang === "uz"
    ? `${day}-${MONTHS_UZ[month]}, ${WEEKDAYS_UZ[wd]}`
    : `${day} ${MONTHS_RU[month]}, ${WEEKDAYS_RU[wd]}`;
}

function zonedTimeToUtc(y: number, mo: number, d: number, hh: number, mm: number, timeZone: string): Date {
  const guess = Date.UTC(y, mo - 1, d, hh, mm, 0);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(guess));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const readBack = Date.UTC(+map.year, +map.month - 1, +map.day, +map.hour, +map.minute, +map.second);
  return new Date(guess - (readBack - guess));
}

function todayInZone(timeZone: string): { y: number; mo: number; d: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(new Date());
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return { y: +map.year, mo: +map.month, d: +map.day };
}

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function upcomingSlots(timeZone: string, count = 6): string[] {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date());
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const h = Number(map.hour);
  const start = Number(map.minute) === 0 ? h : h + 1;
  return Array.from({ length: count }, (_, i) => `${String((start + i) % 24).padStart(2, "0")}:00`);
}

function elapsedLabel(startedAtIso: string, lang: Lang = "ru"): string {
  const totalMin = Math.max(0, Math.floor((Date.now() - new Date(startedAtIso).getTime()) / 60_000));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) return L(lang, `играют ${m} мин`, `${m} min o'ynashmoqda`);
  return m === 0
    ? L(lang, `играют ${h} ч`, `${h} soat o'ynashmoqda`)
    : L(lang, `играют ${h} ч ${m} мин`, `${h} soat ${m} min o'ynashmoqda`);
}

const pad = (n: number) => String(n).padStart(2, "0");
const isoDate = (y: number, mo: number, d: number) => `${y}-${pad(mo)}-${pad(d)}`;
const fmtDateRu = (y: number, mo: number, d: number) => `${pad(d)}.${pad(mo)}.${y}`;

function dayBoundsUtc(y: number, mo: number, d: number, timeZone: string): { from: string; to: string } {
  const from = zonedTimeToUtc(y, mo, d, 0, 0, timeZone);
  const next = new Date(Date.UTC(y, mo - 1, d + 1));
  const to = zonedTimeToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0, timeZone);
  return { from: from.toISOString(), to: to.toISOString() };
}

const MONTH_NAMES = [
  "Январь", "Февраль", "Март", "Апрель", "Май", "Июнь",
  "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь",
];

function buildCalendar(y: number, mo: number) {
  const daysInMonth = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const firstWeekday = (new Date(Date.UTC(y, mo - 1, 1)).getUTCDay() + 6) % 7;
  const blank = { text: " ", callback_data: "noop" };

  const rows: Array<Array<{ text: string; callback_data: string }>> = [
    [{ text: `${MONTH_NAMES[mo - 1]} ${y}`, callback_data: "noop" }],
    ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"].map((d) => ({ text: d, callback_data: "noop" })),
  ];
  let week = new Array(firstWeekday).fill(blank);
  for (let d = 1; d <= daysInMonth; d++) {
    week.push({ text: String(d), callback_data: `calday:${isoDate(y, mo, d)}` });
    if (week.length === 7) {
      rows.push(week);
      week = [];
    }
  }
  if (week.length) rows.push([...week, ...new Array(7 - week.length).fill(blank)]);

  const prev = mo === 1 ? { y: y - 1, mo: 12 } : { y, mo: mo - 1 };
  const next = mo === 12 ? { y: y + 1, mo: 1 } : { y, mo: mo + 1 };
  rows.push([
    { text: "◂", callback_data: `calnav:${prev.y}-${pad(prev.mo)}` },
    { text: "Назад", callback_data: "rep:menu" },
    { text: "▸", callback_data: `calnav:${next.y}-${pad(next.mo)}` },
  ]);
  return { inline_keyboard: rows };
}

const ADMIN = {
  hall: "🎮 Карта зала",
  bookings: "📅 Брони",
  top: "🏆 Клиенты",
  stats: "📊 Статистика",
  broadcast: "📣 Рассылка",
  gift: "🎁 Бонус всем",
  ideas: "💡 Идеи клиентов",
} as const;
const ADMIN_BUTTONS: string[] = Object.values(ADMIN);

const CLIENT_LABELS = {
  tables: { ru: "🎮 Свободные столы", uz: "🎮 Bo'sh joylar" },
  book: { ru: "📅 Забронировать", uz: "📅 Band qilish" },
  bonus: { ru: "🎁 Мои бонусы", uz: "🎁 Bonuslarim" },
  me: { ru: "👤 Мои данные", uz: "👤 Ma'lumotlarim" },
  invite: { ru: "🤝 Пригласить друга", uz: "🤝 Do'stni taklif qilish" },
  rival: { ru: "⚪ Найти соперника", uz: "⚪ Raqib topish" },
  clip: { ru: "🎬 Мои удары", uz: "🎬 Mening zarbalarim" },
  lang: { ru: "🌐 Язык", uz: "🌐 Til" },
  year: { ru: "🎄 Мой 2026", uz: "🎄 Mening 2026" },
} as const;

// «Мой 2026»: the year-in-review card. Its button shows until the end of
// January; the /year command keeps working after that.
const YEAR_IN_REVIEW = 2026;
const yearButtonOn = () => Date.now() < Date.UTC(YEAR_IN_REVIEW + 1, 1, 1);
type ClientAction = keyof typeof CLIENT_LABELS;

const clientLabel = (action: ClientAction, lang: Lang) => CLIENT_LABELS[action][lang];

// Labels a client's Telegram may still show from an older keyboard (it only
// refreshes when the bot sends a new one).
const LEGACY_CLIENT_LABELS: Record<string, ClientAction> = {
  "🎱 Найти соперника": "rival",
  "🎱 Raqib topish": "rival",
  "🎬 Мой удар": "clip",
  "🎬 Mening zarbam": "clip",
};

function clientActionFor(text: string): ClientAction | null {
  for (const key of Object.keys(CLIENT_LABELS) as ClientAction[]) {
    if (CLIENT_LABELS[key].ru === text || CLIENT_LABELS[key].uz === text) return key;
  }
  return LEGACY_CLIENT_LABELS[text] ?? null;
}

const adminKeyboard = {
  keyboard: [
    [{ text: ADMIN.hall }, { text: ADMIN.bookings }],
    [{ text: ADMIN.top }, { text: ADMIN.stats }],
    [{ text: ADMIN.broadcast }, { text: ADMIN.gift }],
    [{ text: ADMIN.ideas }],
  ],
  resize_keyboard: true,
};

const MINI_APP_URL = "https://sherzoddev.github.io/veloraclub/";
// A wholly separate Mini App (its own edge function, its own auth check by
// ADMIN role) — never the client one, so a bug in the client app can't leak
// into admin tooling and vice versa.
const ADMIN_APP_URL = "https://sherzoddev.github.io/veloraclub/admin/";

const clientKeyboardFor = (lang: Lang, clubId?: string) => ({
  // The "✨ Открыть приложение" reply-keyboard web_app button was removed:
  // it intermittently launched the Mini App as an unauthenticated guest
  // (initData not delivered), unlike the persistent Menu Button set in
  // showMenu() via setChatMenuButton, which opens the account correctly.
  keyboard: [
    ...(yearButtonOn() ? [[{ text: clientLabel("year", lang), style: "success" }]] : []),
    [{ text: clientLabel("tables", lang), style: "success" }, { text: clientLabel("book", lang), style: "primary" }],
    [{ text: clientLabel("rival", lang) }, { text: clientLabel("clip", lang) }],
    [{ text: clientLabel("bonus", lang) }, { text: clientLabel("me", lang) }],
    [{ text: clientLabel("invite", lang) }, { text: clientLabel("lang", lang) }],
  ],
  resize_keyboard: true,
});

const contactKeyboardFor = (lang: Lang) => ({
  keyboard: [[{ text: L(lang, "📱 Отправить номер", "📱 Raqamni yuborish"), request_contact: true }]],
  resize_keyboard: true,
  one_time_keyboard: true,
});

const menuFor = (role: string, lang: Lang) =>
  role === "ADMIN" ? adminKeyboard : clientKeyboardFor(lang);

// Bot API 9.4 button colours: "✅ …" buttons turn green, "❌ …" red, unless
// a button already picks its own style. Old Telegram apps just ignore it.
type StyledButton = { text?: unknown; style?: string };
function buttonStyleFor(text: string): string | undefined {
  if (text.startsWith("✅")) return "success";
  if (text.startsWith("❌") || text.startsWith("🗑") || text.startsWith("🚫")) return "danger";
  return undefined;
}
function decorateMarkup<T>(markup: T): T {
  const m = markup as { inline_keyboard?: unknown; keyboard?: unknown } | null;
  if (!m || typeof m !== "object") return markup;
  const rows = (m.inline_keyboard ?? m.keyboard) as unknown;
  if (!Array.isArray(rows)) return markup;
  const styled = rows.map((row) => Array.isArray(row)
    ? row.map((b: StyledButton | string) => {
      if (!b || typeof b !== "object" || b.style || typeof b.text !== "string") return b;
      const style = buttonStyleFor(b.text);
      return style ? { ...b, style } : b;
    })
    : row);
  return { ...m, [m.inline_keyboard ? "inline_keyboard" : "keyboard"]: styled } as T;
}

async function tg(token: string, method: string, body: unknown) {
  const b = body as { reply_markup?: unknown } | null;
  const payload = b && typeof b === "object" && b.reply_markup
    ? { ...b, reply_markup: decorateMarkup(b.reply_markup) }
    : body;
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) console.error(method, await res.text());
  return res;
}

const sendClassic = (token: string, chat_id: number, text: string, extra: Record<string, unknown> = {}) =>
  tg(token, "sendMessage", { chat_id, text, parse_mode: "HTML", ...extra });

const escAttr = (s: unknown) => String(s ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// Inline-keyboard buttons as Bot API 10.3 buttons inside a rich message.
// null = keep the classic message (unknown button kind, or a chat push whose
// buttons must stay in reply_markup: chatTargetOfReply reads them there).
function richButtonsFromKeyboard(markup: unknown): string | null {
  const rows = (markup as { inline_keyboard?: unknown })?.inline_keyboard;
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const out: string[] = [];
  for (const row of rows) {
    if (!Array.isArray(row)) return null;
    const cells: string[] = [];
    for (const b of row as Array<Record<string, any>>) {
      const text = String(b?.text ?? "");
      const style = b?.style ?? buttonStyleFor(text);
      const st = style ? ` style="${escAttr(style)}"` : "";
      if (b?.callback_data === "noop") {
        cells.push(`<tg-button type="disabled">${esc(text)}</tg-button>`);
      } else if (typeof b?.callback_data === "string") {
        if (/^(chatc$|chatreply:|mtr:)/.test(b.callback_data)) return null;
        cells.push(`<tg-button type="callback_data"${st} data="${escAttr(b.callback_data)}">${esc(text)}</tg-button>`);
      } else if (typeof b?.url === "string") {
        cells.push(`<tg-button type="url"${st} url="${escAttr(b.url)}">${esc(text)}</tg-button>`);
      } else if (typeof b?.web_app?.url === "string") {
        cells.push(`<tg-button type="web_app"${st} url="${escAttr(b.web_app.url)}">${esc(text)}</tg-button>`);
      } else if (typeof b?.copy_text?.text === "string") {
        cells.push(`<tg-button type="copy_text"${st} text="${escAttr(b.copy_text.text)}">${esc(text)}</tg-button>`);
      } else {
        return null;
      }
    }
    out.push(`<tg-button-row>${cells.join("")}</tg-button-row>`);
  }
  return out.join("");
}

// Classic Telegram-HTML text -> rich HTML: a bold first line becomes the
// heading, the dashed divider a rule, "• " lines a list, the rest paragraphs.
function richBodyFromText(text: string): string {
  const lines = text.split("\n");
  let head = "";
  if (lines.length > 1 && lines[0].includes("<b>") && lines[0].length <= 120) {
    head = `<h3>${lines.shift()!.replace(/<\/?b>/g, "")}</h3>`;
    while (lines.length && (lines[0].trim() === "" || lines[0] === DIVIDER)) lines.shift();
  }
  const blocks: string[] = [];
  let cur: string[] = [];
  const flush = () => {
    if (!cur.length) return;
    blocks.push(cur.every((l) => l.startsWith("• "))
      ? `<ul>${cur.map((l) => `<li>${l.slice(2)}</li>`).join("")}</ul>`
      : `<p>${cur.join("<br>")}</p>`);
    cur = [];
  };
  for (const line of lines) {
    if (line === DIVIDER) { flush(); blocks.push("<hr/>"); continue; }
    if (line.trim() === "") { flush(); continue; }
    cur.push(line);
  }
  flush();
  return head + blocks.join("");
}

// Every message with inline buttons goes out in the new look (rich message
// with the buttons inside it); anything else, or a refusal, stays classic.
async function send(token: string, chat_id: number, text: string, extra: Record<string, unknown> = {}) {
  const buttons = richButtonsFromKeyboard(extra.reply_markup);
  if (!buttons) return sendClassic(token, chat_id, text, extra);
  const { reply_markup: _markup, parse_mode: _mode, ...rest } = extra;
  return sendRich(token, chat_id, richBodyFromText(text) + buttons, text, rest, extra, false);
}

// Bot API 10.3 buttons placed right inside a rich message.
type RichButton = { text: string; data?: string; url?: string; style?: "success" | "primary" | "danger" };
const richButtons = (...rows: RichButton[][]) => rows.map((row) =>
  `<tg-button-row>${row.map((b) => {
    const st = b.style ? ` style="${b.style}"` : "";
    return b.url
      ? `<tg-button type="url"${st} url="${escAttr(b.url)}">${esc(b.text)}</tg-button>`
      : `<tg-button type="callback_data"${st} data="${escAttr(b.data ?? "noop")}">${esc(b.text)}</tg-button>`;
  }).join("")}</tg-button-row>`).join("");
const isHttpUrl = (u: unknown): u is string => typeof u === "string" && /^https?:\/\//i.test(u);
// Telegram's animated full-screen effect, private chats only.
const EFFECT_PARTY = "5046509860389126442"; // 🎉

// Rich message with one freshly rendered picture inside it: the PNG is
// uploaded in the same request and referenced as tg://photo?id=<mediaId>.
// On any refusal the caller's classic message goes out instead.
async function sendRichWithPhoto(
  token: string, chat_id: number, html: string, mediaId: string, png: Uint8Array,
  fallback: () => Promise<unknown>, extra: { reply_markup?: unknown; message_effect_id?: string } = {},
) {
  try {
    const form = new FormData();
    form.append("chat_id", String(chat_id));
    if (extra.message_effect_id && chat_id > 0) form.append("message_effect_id", extra.message_effect_id);
    form.append("rich_message", JSON.stringify({
      html,
      skip_entity_detection: true,
      media: [{ id: mediaId, media: { type: "photo", media: `attach://${mediaId}` } }],
    }));
    if (extra.reply_markup) form.append("reply_markup", JSON.stringify(decorateMarkup(extra.reply_markup)));
    form.append(mediaId, new Blob([png], { type: "image/png" }), `${mediaId}.png`);
    const res = await fetch(`https://api.telegram.org/bot${token}/sendRichMessage`, { method: "POST", body: form });
    if (res.ok) return;
    console.error("sendRichMessage(photo)", await res.text());
  } catch (error) {
    console.error("sendRichMessage(photo)", error);
  }
  await fallback();
}

// Bot API 10.1 rich message (headings, tables, quotes, collapsible blocks).
// If Telegram refuses it for any reason, the client still gets the classic
// message -- a fancier layout must never cost a reply.
async function sendRich(
  token: string, chat_id: number, html: string, fallback: string, extra: Record<string, unknown> = {},
  fallbackExtra: Record<string, unknown> = extra, skipEntities = true,
) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendRichMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id,
        rich_message: { html, skip_entity_detection: skipEntities },
        ...extra,
        ...(extra.reply_markup ? { reply_markup: decorateMarkup(extra.reply_markup) } : {}),
      }),
    });
    if (res.ok) return res;
    console.error("sendRichMessage", await res.text());
  } catch (error) {
    console.error("sendRichMessage", error);
  }
  return sendClassic(token, chat_id, fallback, fallbackExtra);
}

// Mandatory before anything else works: a fresh chat_id/telegram_id gets no
// menu, no booking, nothing -- just this prompt -- until they tap "Roziman".
// Declining re-shows the same prompt instead of letting them through, since
// there is no partial-use state for the bot.
const TERMS_TEXT = (lang: Lang) => L(
  lang,
  "📋 <b>Пользовательское соглашение</b>\n\nПрежде чем пользоваться ботом, ознакомьтесь с условиями:\n\n" +
    "• Для брони, карты клиента и бонусов сохраняются ваше имя, номер телефона и Telegram ID.\n" +
    "• Эти данные используются только для обслуживания в этом клубе и не передаются третьим лицам.\n" +
    "• Продолжая пользоваться ботом, вы соглашаетесь с этими условиями.\n\n" +
    "Согласны продолжить?",
  "📋 <b>Foydalanuvchi shartnomasi</b>\n\nBotdan foydalanishdan oldin shartlarga tanishib chiqing:\n\n" +
    "• Bron qilish, mijoz kartasi va bonuslar uchun ismingiz, telefon raqamingiz va Telegram ID'ingiz saqlanadi.\n" +
    "• Bu ma'lumotlar faqat shu klub ichida xizmat ko'rsatish uchun ishlatiladi va uchinchi shaxslarga berilmaydi.\n" +
    "• Botdan foydalanishni davom ettirish shartlarga roziligingizni bildiradi.\n\n" +
    "Davom etish uchun shartlarga rozimisiz?",
);
async function sendTermsPrompt(token: string, chatId: number, lang: Lang, declined: boolean) {
  const text = declined
    ? L(lang,
        "❗ Чтобы пользоваться ботом, нужно согласиться с условиями. Без согласия бот работать не будет.\n\n",
        "❗ Botdan foydalanish uchun shartlarga rozi bo'lishingiz shart. Rozi bo'lmasangiz, botdan foydalana olmaysiz.\n\n")
      + TERMS_TEXT(lang)
    : TERMS_TEXT(lang);
  await send(token, chatId, text, {
    reply_markup: {
      inline_keyboard: [[
        { text: L(lang, "✅ Согласен", "✅ Roziman"), callback_data: "terms:accept" },
        { text: L(lang, "❌ Не согласен", "❌ Rozi emasman"), callback_data: "terms:decline" },
      ]],
    },
  });
}

async function sendDocument(token: string, chat_id: number, filename: string, csv: string, caption: string) {
  const form = new FormData();
  form.append("chat_id", String(chat_id));
  form.append("caption", caption);
  form.append("parse_mode", "HTML");
  form.append("document", new Blob(["﻿" + csv], { type: "text/csv; charset=utf-8" }), filename);
  const res = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, { method: "POST", body: form });
  if (!res.ok) console.error("sendDocument", await res.text());
}

async function sendPhotoBytes(
  token: string, chat_id: number, bytes: Uint8Array,
  opts: { caption?: string; reply_markup?: unknown; message_effect_id?: string } = {},
) {
  const form = new FormData();
  form.append("chat_id", String(chat_id));
  if (opts.message_effect_id && chat_id > 0) form.append("message_effect_id", opts.message_effect_id);
  if (opts.caption) {
    form.append("caption", opts.caption);
    form.append("parse_mode", "HTML");
  }
  if (opts.reply_markup) form.append("reply_markup", JSON.stringify(decorateMarkup(opts.reply_markup)));
  form.append("photo", new Blob([bytes], { type: "image/png" }), "image.png");
  const res = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, { method: "POST", body: form });
  if (!res.ok) console.error("sendPhoto", await res.text());
}

async function sendWelcomePoster(club: Club, token: string, chatId: number, lang: Lang) {
  if (club.bot_welcome_photo_url) return;
  const png = await (await imaging()).renderPoster(club.club_name, lang);
  await sendPhotoBytes(token, chatId, png);
}


const csvCell = (v: unknown) => {
  const s = String(v ?? "");
  return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csvRows = (rows: unknown[][]) => rows.map((r) => r.map(csvCell).join(";")).join("\r\n");

async function setPending(sb: SupabaseClient, clubId: string, tgId: number, action: string | null, payload: unknown = {}) {
  await sb.from("bot_state").upsert({
    telegram_id: Number(`${tgId}`),
    pending_action: action === null ? null : `${clubId}:${action}`,
    payload: payload ?? {},
    updated_at: new Date().toISOString(),
  });
}

async function getPending(sb: SupabaseClient, clubId: string, tgId: number) {
  const { data } = await sb.from("bot_state")
    .select("pending_action, payload").eq("telegram_id", tgId).maybeSingle();
  if (!data?.pending_action) return null;
  const prefix = `${clubId}:`;
  if (!String(data.pending_action).startsWith(prefix)) return null;
  return {
    action: String(data.pending_action).slice(prefix.length),
    payload: (data.payload ?? {}) as Record<string, any>,
  };
}

async function getLang(sb: SupabaseClient, tgId: number): Promise<Lang> {
  const { data } = await sb.from("bot_state").select("language").eq("telegram_id", tgId).maybeSingle();
  return data?.language === "ru" ? "ru" : "uz";
}

async function setLang(sb: SupabaseClient, tgId: number, lang: Lang) {
  await sb.from("bot_state").upsert(
    { telegram_id: tgId, language: lang, updated_at: new Date().toISOString() },
    { onConflict: "telegram_id" },
  );
}

async function showLangPicker(token: string, chatId: number, lang: Lang) {
  await send(token, chatId, L(lang, "🌐 <b>Выберите язык</b>", "🌐 <b>Tilni tanlang</b>"), {
    reply_markup: {
      inline_keyboard: [[
        { text: "🇷🇺 Русский", callback_data: "setlang:ru" },
        { text: "🇺🇿 O'zbekcha", callback_data: "setlang:uz" },
      ]],
    },
  });
}

async function adminHall(sb: SupabaseClient, club: Club, token: string, chatId: number) {
  const { data, error } = await sb.rpc("bot_resource_board", { p_club_id: club.club_id });
  if (error) return void await send(token, chatId, `⚠️ Ошибка: ${error.message}`, { reply_markup: adminKeyboard });
  const list = (data ?? []) as Array<Record<string, unknown>>;
  if (list.length === 0) {
    return void await send(token, chatId, "🎮 Мест пока нет — добавьте их в программе.", { reply_markup: adminKeyboard });
  }

  const free = list.filter((r) => r.is_free).length;
  const rows = list
    .map((r) => {
      const busyLabel = r.is_free ? "свободен" : (r.started_at ? elapsedLabel(String(r.started_at)) : "занят");
      return `${r.is_free ? "🟢" : "🔴"} <b>${r.name}</b> — ${busyLabel}`;
    })
    .join("\n");
  await send(
    token, chatId,
    `🎮 <b>Карта зала</b>\n${DIVIDER}\nСвободно <b>${free}</b> из ${list.length}\n\n${rows}`,
    { reply_markup: adminKeyboard },
  );
}

async function adminBookings(sb: SupabaseClient, club: Club, token: string, chatId: number) {
  const { data } = await sb.rpc("bot_admin_snapshot", { p_club_id: club.club_id });
  const list = (data?.upcoming ?? []) as Array<Record<string, unknown>>;
  if (list.length === 0) {
    return void await send(token, chatId, "📅 Ближайших броней нет.", { reply_markup: adminKeyboard });
  }
  // A tap picks one booking (bpick:<id>, handled below) instead of dumping
  // every booking as plain text with no way to act on any single one --
  // picking shows that booking's own confirm/cancel/message buttons.
  await send(
    token, chatId,
    `📅 <b>Брони</b>\n${DIVIDER}\n\nВыберите бронь:`,
    {
      reply_markup: {
        inline_keyboard: list.map((r) => [{
          text: `🕒 ${hhmm(String(r.starts_at), club.timezone)} · ${r.resource_name} · ${r.customer_name ?? "Гость"}`,
          callback_data: `bpick:${r.id}`,
        }]),
      },
    },
  );
}

async function adminBookingDetail(sb: SupabaseClient, club: Club, token: string, chatId: number, reservationId: string) {
  const ctx = await reservationContext(sb, club.club_id, reservationId);
  if (!ctx) {
    return void await send(token, chatId, "Эта бронь не найдена.", { reply_markup: adminKeyboard });
  }
  await send(
    token, chatId,
    `📅 <b>${ctx.resourceName}</b>\n${dayLabel(ctx.startsAt, club.timezone)}\n👤 ${ctx.customerName ?? "Гость"}`,
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: "✅ Подтвердить", callback_data: `rconf:${ctx.id}` }],
          [{ text: "❌ Отменить", callback_data: `cancelres:${ctx.id}` }],
          [{ text: "✉ Написать клиенту", callback_data: `rcli:${ctx.id}` }],
        ],
      },
    },
  );
}

async function adminTop(sb: SupabaseClient, club: Club, token: string, chatId: number) {
  const { data, error } = await sb
    .from("customers")
    .select("full_name, phone, total_spent, visits_count, bonus_points")
    .eq("club_id", club.club_id)
    .order("total_spent", { ascending: false })
    .limit(10);
  if (error) return void await send(token, chatId, `⚠️ Ошибка: ${error.message}`, { reply_markup: adminKeyboard });
  const list = data ?? [];
  if (list.length === 0) return void await send(token, chatId, "🏆 Клиентов пока нет.", { reply_markup: adminKeyboard });

  const text = list
    .map((c: Record<string, unknown>, i: number) =>
      `${medal(i)} <b>${c.full_name ?? "Без имени"}</b>\n` +
      `   ${money(Number(c.total_spent ?? 0))} ${club.currency_suffix} · ${c.visits_count ?? 0} визитов`
    )
    .join("\n");
  await send(token, chatId, `🏆 <b>Топ клиентов</b>\n${DIVIDER}\n\n${text}`, { reply_markup: adminKeyboard });
}

async function adminStats(sb: SupabaseClient, club: Club, token: string, chatId: number) {
  // club_bot_users gets a row for every distinct tg_id that has ever
  // messaged this club's bot (see bot_role_for) -- CLIENT rows are the
  // "subscribed" count the admin actually cares about, ADMIN/staff rows
  // excluded. customers.telegram_id is only set once someone shares their
  // contact through the bot (bot_link_player), i.e. opened their own card
  // rather than a cashier creating it at the register.
  const [{ count: subscribers }, { count: cardHolders }] = await Promise.all([
    sb.from("club_bot_users").select("*", { count: "exact", head: true })
      .eq("club_id", club.club_id).eq("role", "CLIENT"),
    sb.from("customers").select("*", { count: "exact", head: true })
      .eq("club_id", club.club_id).not("telegram_id", "is", null),
  ]);
  const subs = subscribers ?? 0;
  const cards = cardHolders ?? 0;
  const rate = subs > 0 ? Math.round((cards / subs) * 100) : 0;
  await send(
    token, chatId,
    `📊 <b>Статистика бота</b>\n${DIVIDER}\n\n` +
      `👥 Подписались на бота: <b>${subs}</b>\n` +
      `💳 Открыли себе карту: <b>${cards}</b>\n\n` +
      `📈 Конверсия в карту: <b>${rate}%</b>`,
    { reply_markup: adminKeyboard },
  );
}

async function showReportMenu(token: string, chatId: number) {
  await send(token, chatId, "📈 <b>Отчёты</b>\n\nОтчёт считается за смену — от открытия до закрытия кассы.", {
    reply_markup: {
      inline_keyboard: [
        [{ text: "Текущая смена", callback_data: "rep:cur" }, { text: "Прошлая смена", callback_data: "rep:prev" }],
        [{ text: "📋 Последние смены", callback_data: "rep:list" }],
        [{ text: "🗓 Выбрать день", callback_data: "rep:cal" }],
        [{ text: "Топ товаров", callback_data: "rep:topprod" }],
      ],
    },
  });
}

type ShiftRow = {
  id: string;
  status: string;
  opened_at: string;
  closed_at: string | null;
  opener: { full_name: string | null } | null;
  closer: { full_name: string | null } | null;
};

const SHIFT_SELECT =
  "id,status,opened_at,closed_at," +
  "opener:profiles!cash_shifts_opened_by_fkey(full_name),closer:profiles!cash_shifts_closed_by_fkey(full_name)";

function durationLabel(fromIso: string, toIso: string): string {
  const totalMin = Math.max(0, Math.floor((new Date(toIso).getTime() - new Date(fromIso).getTime()) / 60_000));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h === 0 ? `${m} мин` : m === 0 ? `${h} ч` : `${h} ч ${m} мин`;
}

// Short "24.09 18:00 – 25.09 06:00" label for shift picker buttons.
function shiftButtonLabel(s: ShiftRow, timeZone: string): string {
  const end = s.closed_at ? dayLabel(s.closed_at, timeZone) : "сейчас";
  return `${s.status === "OPEN" ? "🟢 " : ""}${dayLabel(s.opened_at, timeZone)} – ${end}`;
}

async function shiftById(sb: SupabaseClient, clubId: string, id: string): Promise<ShiftRow | null> {
  const { data } = await sb.from("cash_shifts").select(SHIFT_SELECT).eq("club_id", clubId).eq("id", id).maybeSingle();
  return (data as unknown as ShiftRow) ?? null;
}

async function recentShifts(sb: SupabaseClient, clubId: string, limit: number): Promise<ShiftRow[]> {
  const { data } = await sb.from("cash_shifts").select(SHIFT_SELECT)
    .eq("club_id", clubId).order("opened_at", { ascending: false }).limit(limit);
  return (data ?? []) as unknown as ShiftRow[];
}

// A shift runs from its opening to its closing (or to now while it's still
// open) -- e.g. opened on the 24th in the evening, closed on the 25th in the
// morning -- so the owner sees the whole shift, not a calendar day cut at 00:00.
function shiftBounds(s: ShiftRow): { from: string; to: string } {
  return { from: s.opened_at, to: s.closed_at ?? new Date().toISOString() };
}

function shiftHeader(s: ShiftRow, timeZone: string): string {
  const { to } = shiftBounds(s);
  const opener = s.opener?.full_name ? ` · ${s.opener.full_name}` : "";
  const closer = s.closer?.full_name ? ` · ${s.closer.full_name}` : "";
  const closedLine = s.closed_at
    ? `🔴 Закрыта: <b>${fmtDateTimeRu(s.closed_at, timeZone)}</b>${closer}`
    : `🟢 Смена открыта — идёт сейчас`;
  return (
    `🕘 Открыта: <b>${fmtDateTimeRu(s.opened_at, timeZone)}</b>${opener}\n` +
    `${closedLine}\n` +
    `⏱ Длительность: ${durationLabel(s.opened_at, to)}`
  );
}

function reportBody(data: Record<string, any> | null, cur: string): string {
  const byMethod = Object.entries((data?.by_payment_method ?? {}) as Record<string, number>)
    .map(([name, amount]) => `${name} — ${money(amount)} ${cur}`)
    .join("\n");

  const discountByReason = Object.entries((data?.discount_by_reason ?? {}) as Record<string, number>)
    .map(([reason, amount]) => `  · ${reason} — ${money(amount)} ${cur}`)
    .join("\n");

  return (
    `Выручка: <b>${money(Number(data?.revenue ?? 0))} ${cur}</b> · ${data?.orders_count ?? 0} чеков\n\n` +
    `PlayStation: ${money(Number(data?.time_playstation ?? 0))} ${cur}\n` +
    `Бильярд: ${money(Number(data?.time_billiard ?? 0))} ${cur}\n` +
    `Товары: ${money(Number(data?.products ?? 0))} ${cur}\n` +
    `Прибыль бара: <b>${money(Number(data?.bar_profit ?? 0))} ${cur}</b>\n` +
    (byMethod ? `\n${byMethod}\n` : "\n") +
    `\nРасходы: ${money(Number(data?.expenses ?? 0))} ${cur}\n` +
    (Number(data?.discount_total ?? 0) > 0
      ? `Скидки: ${money(Number(data?.discount_total))} ${cur}\n${discountByReason}\n`
      : "") +
    `\nЧистая прибыль: <b>${money(Number(data?.net_profit ?? 0))} ${cur}</b>`
  );
}

function reportRows(report: Record<string, any> | null, top: Array<Record<string, unknown>> | null): unknown[][] {
  return [
    ["Выручка", report?.revenue ?? 0],
    ["Чеков", report?.orders_count ?? 0],
    ["PlayStation", report?.time_playstation ?? 0],
    ["Бильярд", report?.time_billiard ?? 0],
    ["Товары", report?.products ?? 0],
    ["Себестоимость товаров", report?.products_cost ?? 0],
    ["Прибыль бара", report?.bar_profit ?? 0],
    ["Расходы", report?.expenses ?? 0],
    ["Скидки всего", report?.discount_total ?? 0],
    ["Чистая прибыль", report?.net_profit ?? 0],
    [],
    ["Способ оплаты", "Сумма"],
    ...Object.entries((report?.by_payment_method ?? {}) as Record<string, number>),
    [],
    ["Причина скидки", "Сумма"],
    ...Object.entries((report?.discount_by_reason ?? {}) as Record<string, number>),
    [],
    ["Товар", "Категория", "Кол-во", "Выручка"],
    ...(top ?? []).map((p) => [p.product_name, p.category_name ?? "", p.quantity, p.revenue]),
  ];
}

async function showShiftReport(
  sb: SupabaseClient, club: Club, token: string, chatId: number, shift: ShiftRow, note = "",
) {
  const { from, to } = shiftBounds(shift);
  const { data, error } = await sb.rpc("bot_period_report", { p_club_id: club.club_id, p_from: from, p_to: to });
  if (error) return void await send(token, chatId, `⚠️ Ошибка: ${error.message}`, { reply_markup: adminKeyboard });

  const text =
    `📈 <b>Отчёт за смену</b>\n` +
    (note ? `<i>${note}</i>\n` : "") +
    `\n${shiftHeader(shift, club.timezone)}\n${DIVIDER}\n\n` +
    reportBody(data, club.currency_suffix);

  await send(token, chatId, text, {
    reply_markup: {
      inline_keyboard: [
        [{ text: "📥 Скачать Excel", callback_data: `shxls:${shift.id}` }],
        [{ text: "📋 Другие смены", callback_data: "rep:list" }],
      ],
    },
  });
}

async function showCurrentShiftReport(sb: SupabaseClient, club: Club, token: string, chatId: number) {
  const [latest] = await recentShifts(sb, club.club_id, 1);
  if (!latest) return void await send(token, chatId, "Смен пока не было.", { reply_markup: adminKeyboard });
  const note = latest.status === "OPEN" ? "" : "Сейчас смена не открыта — показана последняя закрытая.";
  await showShiftReport(sb, club, token, chatId, latest, note);
}

async function showPreviousShiftReport(sb: SupabaseClient, club: Club, token: string, chatId: number) {
  const { data } = await sb.from("cash_shifts").select(SHIFT_SELECT)
    .eq("club_id", club.club_id).neq("status", "OPEN")
    .order("opened_at", { ascending: false }).limit(1).maybeSingle();
  if (!data) return void await send(token, chatId, "Закрытых смен пока нет.", { reply_markup: adminKeyboard });
  await showShiftReport(sb, club, token, chatId, data as unknown as ShiftRow);
}

async function sendShiftPicker(token: string, chatId: number, title: string, shifts: ShiftRow[], timeZone: string) {
  await send(token, chatId, title, {
    reply_markup: {
      inline_keyboard: [
        ...shifts.map((s) => [{ text: shiftButtonLabel(s, timeZone), callback_data: `shift:${s.id}` }]),
        [{ text: "Назад", callback_data: "rep:menu" }],
      ],
    },
  });
}

async function showShiftList(sb: SupabaseClient, club: Club, token: string, chatId: number) {
  const shifts = await recentShifts(sb, club.club_id, 10);
  if (shifts.length === 0) return void await send(token, chatId, "Смен пока не было.", { reply_markup: adminKeyboard });
  await sendShiftPicker(token, chatId, "📋 <b>Последние смены</b>\n\nВыберите смену:", shifts, club.timezone);
}

// Calendar pick: the shifts opened on that day (a shift opened on the 24th
// and closed on the 25th belongs to the 24th).
async function showShiftsForDay(
  sb: SupabaseClient, club: Club, token: string, chatId: number, y: number, mo: number, d: number,
) {
  const { from, to } = dayBoundsUtc(y, mo, d, club.timezone);
  const { data } = await sb.from("cash_shifts").select(SHIFT_SELECT)
    .eq("club_id", club.club_id).gte("opened_at", from).lt("opened_at", to)
    .order("opened_at", { ascending: true });
  const shifts = (data ?? []) as unknown as ShiftRow[];
  if (shifts.length === 1) return showShiftReport(sb, club, token, chatId, shifts[0]);
  if (shifts.length === 0) {
    return void await send(token, chatId, `${fmtDateRu(y, mo, d)} смена не открывалась.`, {
      reply_markup: {
        inline_keyboard: [[
          { text: "🗓 Другой день", callback_data: `calnav:${y}-${pad(mo)}` },
          { text: "Назад", callback_data: "rep:menu" },
        ]],
      },
    });
  }
  await sendShiftPicker(token, chatId, `Смены за ${fmtDateRu(y, mo, d)}:`, shifts, club.timezone);
}

async function sendShiftReportExcel(sb: SupabaseClient, club: Club, token: string, chatId: number, shift: ShiftRow) {
  const { from, to } = shiftBounds(shift);
  const [{ data: report }, { data: top }] = await Promise.all([
    sb.rpc("bot_period_report", { p_club_id: club.club_id, p_from: from, p_to: to }),
    sb.rpc("bot_top_products", { p_club_id: club.club_id, p_from: from, p_to: to, p_limit: 100 }),
  ]);
  const opened = fmtDateTimeRu(shift.opened_at, club.timezone);
  const closed = shift.closed_at ? fmtDateTimeRu(shift.closed_at, club.timezone) : "смена открыта";
  const rows: unknown[][] = [
    ["Отчёт за смену"],
    ["Открыта", opened, shift.opener?.full_name ?? ""],
    ["Закрыта", closed, shift.closer?.full_name ?? ""],
    ["Длительность", durationLabel(from, to)],
    [],
    ...reportRows(report, top as Array<Record<string, unknown>> | null),
  ];
  const openedDay = new Intl.DateTimeFormat("en-CA", { timeZone: club.timezone }).format(new Date(shift.opened_at));
  await sendDocument(
    token, chatId, `shift_${openedDay}.csv`, csvRows(rows),
    `📈 Отчёт за смену ${opened} – ${closed}`,
  );
}

// Kept for "📥 Скачать Excel" buttons on day reports already sent before
// reports switched to shifts.
async function sendDayReportExcel(
  sb: SupabaseClient, club: Club, token: string, chatId: number, y: number, mo: number, d: number,
) {
  const { from, to } = dayBoundsUtc(y, mo, d, club.timezone);
  const [{ data: report }, { data: top }] = await Promise.all([
    sb.rpc("bot_period_report", { p_club_id: club.club_id, p_from: from, p_to: to }),
    sb.rpc("bot_top_products", { p_club_id: club.club_id, p_from: from, p_to: to, p_limit: 100 }),
  ]);
  const rows: unknown[][] = [
    ["Отчёт", fmtDateRu(y, mo, d)],
    [],
    ...reportRows(report, top as Array<Record<string, unknown>> | null),
  ];
  await sendDocument(
    token, chatId, `report_${isoDate(y, mo, d)}.csv`, csvRows(rows),
    `📈 Отчёт за ${fmtDateRu(y, mo, d)}`,
  );
}

async function showTopProducts(sb: SupabaseClient, club: Club, token: string, chatId: number) {
  const to = new Date();
  const from = new Date(to.getTime() - 30 * 24 * 3600 * 1000);
  const { data, error } = await sb.rpc("bot_top_products", {
    p_club_id: club.club_id, p_from: from.toISOString(), p_to: to.toISOString(), p_limit: 15,
  });
  if (error) return void await send(token, chatId, `⚠️ Ошибка: ${error.message}`, { reply_markup: adminKeyboard });
  const list = (data ?? []) as Array<Record<string, unknown>>;
  if (list.length === 0) {
    return void await send(token, chatId, "За последние 30 дней продаж не было.", { reply_markup: adminKeyboard });
  }
  const text = list
    .map((p, i) => `${medal(i)} <b>${p.product_name}</b> — ${p.quantity} шт · ${money(Number(p.revenue))} ${club.currency_suffix}`)
    .join("\n");
  await send(token, chatId, `🏆 <b>Топ товаров за 30 дней</b>\n\n${text}`, { reply_markup: adminKeyboard });
}

async function clientTables(sb: SupabaseClient, club: Club, token: string, chatId: number, lang: Lang) {
  // Same gate as booking: with no open shift every table reads as free,
  // which tells a client to come to a closed club.
  const [open, { data }] = await Promise.all([
    isClubOpen(sb, club.club_id),
    sb.rpc("bot_resource_board", { p_club_id: club.club_id }),
  ]);
  if (!open) {
    return void await send(
      token, chatId,
      L(lang, "🌙 Клуб сейчас закрыт — свободные столы появятся, когда клуб откроется.",
        "🌙 Klub hozir yopiq — klub ochilganda bo'sh joylar ko'rinadi."),
      { reply_markup: clientKeyboardFor(lang, club.club_id) },
    );
  }
  const all = (data ?? []) as Array<Record<string, unknown>>;
  if (all.length === 0) {
    return void await send(token, chatId, L(lang, "Мест пока нет 🙁", "Hozircha joy yo'q 🙁"), {
      reply_markup: clientKeyboardFor(lang, club.club_id),
    });
  }
  const tz = club.timezone;
  // A free table held by a booking right now is not really free.
  const freeCount = all.filter((r) => r.is_free && !resvNow(r)).length;
  const stateOf = (r: Record<string, unknown>) => {
    const now = resvNow(r);
    const next = resvNext(r);
    const base = !r.is_free
      ? `🔴 ${r.started_at ? elapsedLabel(String(r.started_at), lang) : L(lang, "занят", "band")}`
      : now
      ? `🟡 ${resvHoldLabel(now, tz, lang)}`
      : `🟢 ${L(lang, "свободен", "bo'sh")}`;
    return next ? `${base} · 📌 ${resvSpan(next, tz, lang)}` : base;
  };
  const text = all.map((r) => {
    const icon = r.family === "BILLIARD" ? "⚪" : "🎮";
    const price = r.is_free && !resvNow(r)
      ? ` · ${money(Number(r.price_per_hour ?? 0))} ${club.currency_suffix}/${L(lang, "час", "soat")}`
      : "";
    return `${icon} <b>${esc(r.name)}</b> — ${stateOf(r)}${price}`;
  }).join("\n");
  const bookings = all.flatMap((r) => resvOf(r).map((v) => ({ name: String(r.name ?? ""), ...v })))
    .sort((a, b) => a.starts_at.localeCompare(b.starts_at)).slice(0, 10);

  const tableRows = all.map((r) => {
    const icon = r.family === "BILLIARD" ? "⚪" : "🎮";
    const price = `${money(Number(r.price_per_hour ?? 0))} ${esc(club.currency_suffix)}`;
    return `<tr><td>${icon} <b>${esc(r.name)}</b></td><td>${stateOf(r)}</td><td align="right">${price}</td></tr>`;
  }).join("");
  const bookingsHtml = bookings.length
    ? `<h3>📌 ${L(lang, "Брони", "Bronlar")}</h3><table bordered striped compact>` +
      bookings.map((b) => `<tr><td>${esc(b.name)}</td><td align="right"><b>${resvSpan(b, tz, lang)}</b></td></tr>`).join("") +
      `</table>`
    : "";
  const bookingsText = bookings.length
    ? `\n\n📌 <b>${L(lang, "Брони", "Bronlar")}</b>\n` +
      bookings.map((b) => `• ${esc(b.name)} — ${resvSpan(b, tz, lang)}`).join("\n")
    : "";
  const rich =
    `<h2>🎮 ${L(lang, "Столы клуба", "Klub joylari")}</h2>` +
    `<p>${L(lang, "Свободно", "Bo'sh")} <mark><b>${freeCount}</b> ${L(lang, "из", "/")} ${all.length}</mark></p>` +
    `<table bordered striped><tr><th>${L(lang, "Стол", "Joy")}</th><th>${L(lang, "Сейчас", "Hozir")}</th>` +
    `<th>${L(lang, "Цена/час", "Narx/soat")}</th></tr>${tableRows}</table>` +
    bookingsHtml +
    richButtons([
      { text: clientLabel("book", lang), data: "wb:book", style: "primary" },
      { text: L(lang, "🔄 Обновить", "🔄 Yangilash"), data: "wb:tables" },
    ]);
  await sendRich(
    token, chatId, rich,
    `🎮 <b>${L(lang, "Столы клуба", "Klub joylari")}</b> · ${L(lang, "свободно", "bo'sh")} ${freeCount}/${all.length}\n${DIVIDER}\n${text}${bookingsText}`,
    { reply_markup: clientKeyboardFor(lang, club.club_id) },
  );
}

function clipReply(reason: string | undefined, ok: boolean, lang: Lang): string {
  if (ok) {
    return L(lang,
      "🎬 Готовлю ролик — пришлю сюда в течение пары минут.",
      "🎬 Videoni tayyorlayapman — bir-ikki daqiqada shu yerga yuboraman.");
  }
  switch (reason) {
    case "TOO_FRESH": return L(lang, "Эта минута ещё не закончилась — подождите до её конца и напишите время ещё раз.", "Bu daqiqa hali tugamadi — oxirigacha kutib, vaqtni qayta yozing.");
    case "TOO_OLD": return L(lang, "Запись хранится 24 часа — это время уже недоступно.", "Yozuv 24 soat saqlanadi — bu vaqt endi mavjud emas.");
    case "BUSY": return L(lang, "Предыдущий ролик ещё готовится — подождите, пожалуйста.", "Oldingi video hali tayyorlanyapti — iltimos, kuting.");
    case "LIMIT": return L(lang, "Слишком много запросов. Попробуйте через час.", "So'rovlar juda ko'p. Bir soatdan keyin urinib ko'ring.");
    default: return L(lang, "Эта функция сейчас недоступна.", "Bu imkoniyat hozir mavjud emas.");
  }
}

async function requestClip(
  sb: SupabaseClient, club: Club, token: string, chatId: number, tgId: number,
  resourceId: string, moment: Date, lang: Lang,
) {
  const { data: made, error: clipError } = await sb.rpc("bot_clip_request", {
    p_club_id: club.club_id, p_tg_id: tgId, p_resource_id: resourceId, p_moment: moment.toISOString(),
  });
  if (clipError) console.error("clip request", clipError);
  if (made?.ok) await setPending(sb, club.club_id, tgId, null);
  await sendClassic(token, chatId, clipError ? L(lang, "Не получилось — попробуйте ещё раз.", "Bo'lmadi — yana urinib ko'ring.") : clipReply(made?.reason, Boolean(made?.ok), lang), {
    reply_markup: clientKeyboardFor(lang, club.club_id),
  });
}

// "Today"/"yesterday" as y-m-d in the club's zone; only these two can still
// have a recording (it is kept 24 hours).
function clipDayOk(club: Club, when: string): { y: number; mo: number; d: number } | null {
  const [y, mo, d] = when.split("-").map(Number);
  const t0 = todayInZone(club.timezone);
  const chosen = Date.UTC(y, mo - 1, d);
  const today = Date.UTC(t0.y, t0.mo - 1, t0.d);
  if (!(y && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) || chosen > today || chosen < today - 86_400_000) return null;
  return { y, mo, d };
}

async function clientClipStart(sb: SupabaseClient, club: Club, token: string, chatId: number, tgId: number, lang: Lang) {
  await setPending(sb, club.club_id, tgId, null);
  const tables = await clipTables(sb, club.club_id, 0);
  if (!tables.length) {
    return void await send(token, chatId, L(lang,
      "🎬 <b>Мои удары</b>\n\nСкоро здесь можно будет получить видео своего удара из записи камеры. Сейчас камеры ещё подключаются — загляните позже 🙌",
      "🎬 <b>Mening zarbalarim</b>\n\nTez orada kamera yozuvidan o'z zarbangiz videosini olish mumkin bo'ladi. Hozir kameralar ulanmoqda — keyinroq kiring 🙌"), { reply_markup: clientKeyboardFor(lang, club.club_id) });
  }
  const buttons = tables.map((t) => ({ text: t.name, callback_data: `clip:t:${t.id}` }));
  const rows: Array<typeof buttons> = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  await send(token, chatId, L(lang,
    "🎬 <b>Мои удары</b>\n\nКамера записывает игру. Выберите стол и укажите время (минуту) — и я пришлю видео этой минуты.",
    "🎬 <b>Mening zarbalarim</b>\n\nKamera o'yinni yozib boradi. Stolni tanlang, vaqtni (daqiqani) yozing — men shu daqiqaning videosini yuboraman."), {
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: rows },
  });
}

async function clientBonus(sb: SupabaseClient, club: Club, token: string, chatId: number, tgId: number, lang: Lang) {
  const [{ data }, { data: tiers }, { data: discountCodes }] = await Promise.all([
    sb.rpc("bot_player_card", { p_club_id: club.club_id, p_tg_id: tgId }),
    sb.from("loyalty_tiers")
      .select("name,min_total_spent,earn_percent,discount_percent")
      .eq("club_id", club.club_id).eq("active", true).order("sort_order"),
    sb.from("customer_discount_codes").select("code,percent,expires_at")
      .eq("club_id", club.club_id).eq("telegram_id", tgId).eq("status", "ACTIVE")
      .gt("expires_at", new Date().toISOString()).order("expires_at").limit(3),
  ]);
  if (!data?.ok) {
    return void await send(
      token, chatId,
      L(lang,
        "Чтобы копить бонусы, отправьте свой номер — так кассир узнает вас на кассе.",
        "Bonus to'plash uchun raqamingizni yuboring — shunda kassir sizni kassada taniydi."),
      { reply_markup: contactKeyboardFor(lang) },
    );
  }
  const cur = club.currency_suffix;
  const discountPart = Number(data.discount_percent ?? 0) > 0
    ? ` · ${L(lang, "скидка", "chegirma")} ${data.discount_percent}%`
    : "";
  const lines = [
    `🎁 <b>${data.name}</b>`,
    DIVIDER,
    "",
    `🏅 ${L(lang, "Статус", "Holat")}: <b>${data.tier}</b>`,
    `   ${L(lang, "кешбэк", "keshbek")} ${data.earn_percent}%${discountPart}`,
    "",
    `🪙 ${L(lang, "Бонусов", "Bonuslar")}: <b>${money(Number(data.bonus_points ?? 0))}</b>`,
  ];
  if (Number(data.balance ?? 0) > 0) lines.push(`💰 ${L(lang, "На счету", "Hisobda")}: ${money(Number(data.balance))} ${cur}`);
  if (Number(data.debt ?? 0) > 0) lines.push(`📄 ${L(lang, "Долг", "Qarz")}: ${money(Number(data.debt))} ${cur}`);
  lines.push(`📅 ${L(lang, "Визитов", "Tashriflar")}: ${data.visits}`);

  // "6 tashrif = 1 soat bepul": progress, or the coupon waiting to be used
  const promo = data.promo;
  const coupons: any[] = Array.isArray(promo?.coupons) ? promo.coupons : [];
  const coupon = coupons.find((c) => c.status === "ACTIVE" && new Date(c.expires_at).getTime() > Date.now());
  if (promo && (promo.enabled || coupon)) {
    const needed = Number(promo.needed ?? 6);
    const got = Math.min(needed, Number(promo.visits ?? 0));
    const hh = (h: unknown) => String(h ?? "").padStart(2, "0");
    lines.push("", DIVIDER, `🎱 <b>${L(lang, `Акция: ${needed} визитов = 1 час бесплатно`, `Aksiya: ${needed} tashrif = 1 soat bepul`)}</b>`);
    if (coupon) {
      const until = new Date(new Date(coupon.expires_at).getTime() - 60_000)
        .toLocaleDateString("ru-RU", { timeZone: club.timezone || "Asia/Tashkent", day: "2-digit", month: "2-digit" });
      lines.push(
        `🎟 ${L(lang, "Ваш купон", "Kuponingiz")}: <code>${coupon.code}</code> — <b>${L(lang, "1 час бесплатно", "1 soat bepul")}</b>`,
        `🕚 ${hh(coupon.hour_from)}:00–${hh(coupon.hour_to)}:00 · ⏳ ${L(lang, `до ${until}`, `${until} gacha`)}`,
        L(lang, "Покажите это сообщение на кассе 😉", "Kassada ushbu xabarni ko'rsating 😉"),
      );
    } else {
      lines.push(
        `${"●".repeat(got)}${"○".repeat(Math.max(0, needed - got))}  <b>${got}/${needed}</b>`,
        L(lang, `Ещё ${needed - got} — и 1 час игры бесплатно! 🎁`, `Yana ${needed - got} ta tashrif — 1 soat o'yin bepul! 🎁`),
      );
    }
  }
  // "🎁 Получить скидку": a drawn discount that has not been used yet
  for (const d of discountCodes ?? []) {
    const until = new Date(new Date(d.expires_at).getTime() - 60_000)
      .toLocaleDateString("ru-RU", { timeZone: club.timezone || "Asia/Tashkent", day: "2-digit", month: "2-digit" });
    lines.push(
      "", DIVIDER,
      `🎰 <b>${L(lang, `Ваша скидка ${d.percent}% на время игры`, `Sizning chegirmangiz: o'yin vaqtiga ${d.percent}%`)}</b>`,
      `🎟 ${L(lang, "Код", "Kod")}: <code>${d.code}</code> · ⏳ ${L(lang, `до ${until}`, `${until} gacha`)}`,
      L(lang, "Назовите код кассиру перед оплатой.", "To'lovdan oldin kodni kassirga ayting."),
    );
  }
  if (data.next_tier) {
    lines.push("", `✨ ${L(lang, "До уровня", "Darajagacha")} «${data.next_tier}»: <b>${money(Number(data.to_next ?? 0))} ${cur}</b>`);
  }

  if (tiers?.length) {
    lines.push("", DIVIDER, "", `📊 <b>${L(lang, "Уровни клуба", "Klub darajalari")}</b>`);
    // Medal-style rank icons instead of a flat "·" bullet, and each tier gets
    // its own two-line block (name, then the numbers indented underneath)
    // instead of one cramped em-dash-separated line -- easier to scan, and
    // the current tier is called out with an arrow instead of blending in.
    const rankIcons = ["🥉", "🥈", "🥇", "💎", "👑"];
    tiers.forEach((t, i) => {
      const icon = rankIcons[i] ?? "⭐";
      const isCurrent = t.name === data.tier;
      const tierDiscount = Number(t.discount_percent ?? 0) > 0
        ? ` · ${L(lang, "скидка", "chegirma")} ${t.discount_percent}%`
        : "";
      lines.push(
        "",
        `${icon} <b>${t.name}</b>${isCurrent ? `  ⬅️ ${L(lang, "ваш уровень", "sizning darajangiz")}` : ""}`,
        `   ${L(lang, "от", "dan")} ${money(Number(t.min_total_spent ?? 0))} ${cur} · ${L(lang, "кешбэк", "keshbek")} ${t.earn_percent}%${tierDiscount}`,
      );
    });
  }

  const tz = club.timezone || "Asia/Tashkent";
  const untilLabel = (iso: string) => new Date(new Date(iso).getTime() - 60_000)
    .toLocaleDateString("ru-RU", { timeZone: tz, day: "2-digit", month: "2-digit" });
  const row = (k: string, v: string) => `<tr><td>${k}</td><td align="right">${v}</td></tr>`;
  const info = [
    row(`🏅 ${L(lang, "Уровень", "Daraja")}`, `<b>${esc(data.tier)}</b>`),
    row(`💸 ${L(lang, "Кешбэк", "Keshbek")}`, `${data.earn_percent}%`),
    ...(Number(data.discount_percent ?? 0) > 0 ? [row(`🏷 ${L(lang, "Скидка", "Chegirma")}`, `${data.discount_percent}%`)] : []),
    row(`🪙 ${L(lang, "Бонусы", "Bonuslar")}`, `<b>${money(Number(data.bonus_points ?? 0))}</b>`),
    ...(Number(data.balance ?? 0) > 0 ? [row(`💰 ${L(lang, "На счету", "Hisobda")}`, `${money(Number(data.balance))} ${esc(cur)}`)] : []),
    ...(Number(data.debt ?? 0) > 0 ? [row(`📄 ${L(lang, "Долг", "Qarz")}`, `${money(Number(data.debt))} ${esc(cur)}`)] : []),
    row(`📅 ${L(lang, "Визитов", "Tashriflar")}`, String(data.visits ?? 0)),
  ].join("");
  const rich: string[] = [
    `<h2>🎁 ${esc(data.name)}</h2>`,
    `<table bordered striped>${info}</table>`,
  ];
  if (data.next_tier) {
    rich.push(`<p>✨ ${L(lang, "До уровня", "Darajagacha")} «${esc(data.next_tier)}»: <mark><b>${money(Number(data.to_next ?? 0))} ${esc(cur)}</b></mark></p>`);
  }
  if (promo && (promo.enabled || coupon)) {
    const needed = Number(promo.needed ?? 6);
    const got = Math.min(needed, Number(promo.visits ?? 0));
    const hh = (h: unknown) => String(h ?? "").padStart(2, "0");
    const title = `<h3>🎱 ${L(lang, `${needed} визитов = 1 час бесплатно`, `${needed} tashrif = 1 soat bepul`)}</h3>`;
    if (coupon) {
      rich.push(title, `<blockquote>🎟 ${L(lang, "Ваш купон", "Kuponingiz")}: <code>${esc(coupon.code)}</code> — <b>${L(lang, "1 час бесплатно", "1 soat bepul")}</b><br>` +
        `🕚 ${hh(coupon.hour_from)}:00–${hh(coupon.hour_to)}:00 · ⏳ ${L(lang, `до ${untilLabel(coupon.expires_at)}`, `${untilLabel(coupon.expires_at)} gacha`)}` +
        `<cite>${L(lang, "Покажите это сообщение на кассе 😉", "Kassada ushbu xabarni ko'rsating 😉")}</cite></blockquote>`);
    } else {
      const checks = Array.from({ length: needed }, (_, i) =>
        `<li><input type="checkbox"${i < got ? " checked" : ""}>${L(lang, "Визит", "Tashrif")} ${i + 1}</li>`).join("");
      rich.push(title, `<details><summary>${"●".repeat(got)}${"○".repeat(Math.max(0, needed - got))} <b>${got}/${needed}</b> — ` +
        `${L(lang, `ещё ${needed - got} и час бесплатно 🎁`, `yana ${needed - got} ta va 1 soat bepul 🎁`)}</summary><ul>${checks}</ul></details>`);
    }
  }
  for (const d of discountCodes ?? []) {
    rich.push(`<blockquote>🎰 <b>${L(lang, `Скидка ${d.percent}% на время игры`, `O'yin vaqtiga ${d.percent}% chegirma`)}</b><br>` +
      `🎟 ${L(lang, "Код", "Kod")}: <code>${esc(d.code)}</code> · ⏳ ${L(lang, `до ${untilLabel(d.expires_at)}`, `${untilLabel(d.expires_at)} gacha`)}` +
      `<cite>${L(lang, "Назовите код кассиру перед оплатой", "To'lovdan oldin kodni kassirga ayting")}</cite></blockquote>`);
  }
  if (tiers?.length) {
    const rankIcons = ["🥉", "🥈", "🥇", "💎", "👑"];
    const tierRows = tiers.map((t, i) => {
      const mine = t.name === data.tier;
      const name = `${rankIcons[i] ?? "⭐"} ${mine ? "<b>" : ""}${esc(t.name)}${mine ? " ⬅️</b>" : ""}`;
      const disc = Number(t.discount_percent ?? 0) > 0 ? ` +${t.discount_percent}%` : "";
      return `<tr><td>${name}</td><td align="right">${money(Number(t.min_total_spent ?? 0))}</td><td align="right">${t.earn_percent}%${disc}</td></tr>`;
    }).join("");
    rich.push(`<details><summary>📊 ${L(lang, "Уровни клуба", "Klub darajalari")}</summary>` +
      `<table bordered striped compact><tr><th>${L(lang, "Уровень", "Daraja")}</th><th>${L(lang, "от", "dan")}, ${esc(cur)}</th>` +
      `<th>${L(lang, "кешбэк", "keshbek")}</th></tr>${tierRows}</table></details>`);
  }

  rich.push(richButtons([
    { text: clientLabel("invite", lang), data: "wb:invite", style: "success" },
    { text: clientLabel("me", lang), data: "wb:me" },
  ]));
  await sendRich(token, chatId, rich.join(""), lines.join("\n"), { reply_markup: clientKeyboardFor(lang, club.club_id) });
}

// --- «Мой 2026» ----------------------------------------------------------------

const plural = (n: number, one: string, few: string, many: string) => {
  const a = Math.abs(n) % 100, b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b === 1) return one;
  if (b >= 2 && b <= 4) return few;
  return many;
};
const MONTHS_GEN_RU = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
const MONTHS_UZ_FROM = ["yanvardan", "fevraldan", "martdan", "apreldan", "maydan", "iyundan", "iyuldan", "avgustdan", "sentabrdan", "oktabrdan", "noyabrdan", "dekabrdan"];
const WEEKDAYS_PL_RU = ["", "по понедельникам", "по вторникам", "по средам", "по четвергам", "по пятницам", "по субботам", "по воскресеньям"];
const WEEKDAYS_UZ_ON = ["", "dushanba kunlari", "seshanba kunlari", "chorshanba kunlari", "payshanba kunlari", "juma kunlari", "shanba kunlari", "yakshanba kunlari"];

function spanLabel(seconds: number, lang: Lang) {
  const m = Math.round(seconds / 60), h = Math.floor(m / 60), mm = m % 60;
  if (h === 0) return L(lang, `${mm} мин`, `${mm} daq`);
  return mm === 0 ? L(lang, `${h} ч`, `${h} soat`) : L(lang, `${h} ч ${mm} мин`, `${h} soat ${mm} daq`);
}

type YearData = {
  name: string; card_token: string; member_since: string;
  stats: { sessions: number; visits: number; seconds: number; longest_seconds: number };
  favorite_table: { name: string; visits: number } | null;
  favorite_weekday: number | null; latest_leave: string | null;
  rank: number | null; players: number; friends: number;
};

/// Everything the card and the message say, worked out once.
function yearStory(d: YearData, club: Club, lang: Lang) {
  const tz = club.timezone || "Asia/Tashkent";
  const played = Number(d.stats?.sessions ?? 0) > 0;
  const hours = Number(d.stats?.seconds ?? 0) / 3600;
  const latestHour = d.latest_leave
    ? Number(new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "2-digit", hourCycle: "h23" }).format(new Date(d.latest_leave)))
    : -1;
  const sessions = Number(d.stats?.sessions ?? 0);
  const visits = Number(d.stats?.visits ?? 0);
  const rank = Number(d.rank ?? 0), players = Number(d.players ?? 0);

  let title: string, why: string;
  if (!played) {
    title = L(lang, `Новичок ${YEAR_IN_REVIEW}`, `Yangi o'yinchi ${YEAR_IN_REVIEW}`);
    why = L(lang, "первая партия — впереди", "birinchi o'yin — oldinda");
  } else if (rank === 1 && players >= 3) {
    title = L(lang, "Король клуба", "Klub qiroli");
    why = L(lang, "больше всех часов за столом", "stol ortida eng ko'p soat");
  } else if (latestHour >= 1 && latestHour < 6) {
    title = L(lang, "Ночной волк", "Tungi bo'ri");
    why = L(lang, `уходил в ${hhmm(d.latest_leave!, tz)}`, `${hhmm(d.latest_leave!, tz)} da ketgan`);
  } else if (Number(d.stats.longest_seconds) >= 4 * 3600) {
    title = L(lang, "Марафонец", "Marafonchi");
    why = L(lang, `${spanLabel(d.stats.longest_seconds, lang)} без перерыва`, `${spanLabel(d.stats.longest_seconds, lang)} tanaffussiz`);
  } else if (d.favorite_table && sessions >= 4 && d.favorite_table.visits / sessions >= 0.6) {
    title = L(lang, "Хозяин стола", "Stol egasi");
    why = L(lang, `«${d.favorite_table.name}» — ваш стол`, `«${d.favorite_table.name}» — sizning stolingiz`);
  } else if (visits >= 10) {
    title = L(lang, "Завсегдатай", "Doimiy mehmon");
    why = L(lang, `${visits} ${plural(visits, "вечер", "вечера", "вечеров")} в клубе`, `klubda ${visits} oqshom`);
  } else if (d.favorite_weekday && d.favorite_weekday >= 5) {
    title = L(lang, "Герой выходных", "Dam olish qahramoni");
    why = L(lang, `чаще всего ${WEEKDAYS_PL_RU[d.favorite_weekday]}`, `ko'pincha ${WEEKDAYS_UZ_ON[d.favorite_weekday]}`);
  } else {
    title = L(lang, "Восходящая звезда", "Chiqayotgan yulduz");
    why = L(lang, "лучшее — впереди", "eng yaxshisi — oldinda");
  }

  let bigValue = "", bigLabel = "", bigNote = "";
  if (!played) {
    bigLabel = L(lang, "Всё только начинается", "Hammasi endi boshlanmoqda");
    bigNote = why;
  } else if (hours < 1) {
    const m = Math.max(1, Math.round(hours * 60));
    bigValue = String(m);
    bigLabel = L(lang, `${plural(m, "минута", "минуты", "минут")} за столом`, "daqiqa stol ortida");
    bigNote = L(lang, "и это только начало", "bu hali boshlanishi");
  } else {
    const shown = hours >= 10 ? Math.round(hours) : Math.round(hours * 10) / 10;
    bigValue = String(shown).replace(".", ",");
    const whole = Number.isInteger(shown) ? shown : 2; // "4,5 часа"
    bigLabel = L(lang, `${plural(whole, "час", "часа", "часов")} за столом`, "soat stol ortida");
    bigNote = hours >= 72 ? L(lang, `это больше ${Math.floor(hours / 24)} суток`, `bu ${Math.floor(hours / 24)} sutkadan ko'p`)
      : hours >= 48 ? L(lang, "это больше двух суток", "bu ikki sutkadan ko'p")
      : hours >= 24 ? L(lang, "это больше суток", "bu bir sutkadan ko'p")
      : hours >= 12 ? L(lang, "это полсуток в игре", "bu yarim sutka o'yinda")
      : hours >= 8 ? L(lang, "целый рабочий день за столом", "butun ish kuni stol ortida")
      : L(lang, "и это только начало", "bu hali boshlanishi");
  }

  const ahead = L(lang, "впереди", "oldinda");
  const tiles = [
    { label: L(lang, "визитов", "tashriflar"), value: String(visits) },
    { label: L(lang, "любимый стол", "sevimli stol"), value: d.favorite_table?.name ?? L(lang, "выбирайте", "tanlang") },
    { label: L(lang, "самый поздний уход", "eng kech ketish"), value: d.latest_leave ? hhmm(d.latest_leave, tz) : ahead },
    { label: L(lang, "самая долгая игра", "eng uzun o'yin"), value: played ? spanLabel(d.stats.longest_seconds, lang) : ahead },
  ];

  let rankPrefix: string, rankNumber: string, rankSuffix: string;
  if (!played) {
    const since = new Date(d.member_since);
    const day = Number(new Intl.DateTimeFormat("en-US", { timeZone: tz, day: "numeric" }).format(since));
    const mon = Number(new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "numeric" }).format(since)) - 1;
    [rankPrefix, rankNumber, rankSuffix] = lang === "uz"
      ? ["biz bilan", String(day), MONTHS_UZ_FROM[mon]]
      : ["с нами с", String(day), MONTHS_GEN_RU[mon]];
  } else if (rank === 1 && players >= 3) {
    [rankPrefix, rankNumber, rankSuffix] = lang === "uz"
      ? ["", String(players), "o'yinchi ichida eng zo'ri"]
      : ["лучший из", String(players), plural(players, "игрока", "игроков", "игроков") + " клуба"];
  } else if (rank > 0 && players > 0 && rank / players <= 0.5) {
    const pct = Math.max(1, Math.ceil((rank / players) * 100));
    [rankPrefix, rankNumber, rankSuffix] = lang === "uz"
      ? ["klubning eng faol", `${pct}%`, "o'yinchilari qatorida"]
      : ["в топ", `${pct}%`, "игроков клуба"];
  } else {
    [rankPrefix, rankNumber, rankSuffix] = lang === "uz"
      ? ["klubning", String(Math.max(players, 1)), "o'yinchisidan biri"]
      : ["один из", String(Math.max(players, 1)), plural(Math.max(players, 1), "игрока", "игроков", "игроков") + " клуба"];
  }

  return { played, hours, title, why, bigValue, bigLabel, bigNote, tiles, rankPrefix, rankNumber, rankSuffix };
}

async function clientYear(sb: SupabaseClient, club: Club, token: string, chatId: number, tgId: number, lang: Lang) {
  const [{ data }, { data: bot }] = await Promise.all([
    sb.rpc("bot_year_wrapped", { p_club_id: club.club_id, p_tg_id: tgId, p_year: YEAR_IN_REVIEW }),
    sb.from("club_bots").select("bot_username").eq("club_id", club.club_id).eq("active", true).limit(1).maybeSingle(),
  ]);
  if (!data?.ok) {
    return void await send(token, chatId, L(lang,
      "Чтобы увидеть свой год в клубе, сначала заведите карту — отправьте номер кнопкой ниже.",
      "Klubdagi yilingizni ko'rish uchun avval karta oching — raqamingizni quyidagi tugma bilan yuboring."),
      { reply_markup: contactKeyboardFor(lang) });
  }
  const d = data as YearData;
  const st = yearStory(d, club, lang);
  const username = String(bot?.bot_username ?? "");
  const name = String(d.name ?? "").trim() || L(lang, "Игрок клуба", "Klub o'yinchisi");

  const png = await (await imaging()).renderYearCard({
    clubName: club.club_name, year: YEAR_IN_REVIEW, name,
    bigValue: st.bigValue, bigLabel: st.bigLabel, bigNote: st.bigNote,
    tiles: st.tiles, title: st.title,
    rankPrefix: st.rankPrefix, rankNumber: st.rankNumber, rankSuffix: st.rankSuffix,
    footer: username ? `@${username}` : club.club_name, lang,
  });

  const link = username ? `https://t.me/${username}?start=ref_${d.card_token}` : "";
  const brag = st.played
    ? L(lang,
        `Мой ${YEAR_IN_REVIEW} в ${club.club_name}: ${st.bigValue} ${st.bigLabel}, звание «${st.title}» 🎱 А какой твой год?`,
        `Mening ${YEAR_IN_REVIEW}-yilim ${club.club_name}da: ${st.bigValue} ${st.bigLabel}, unvon «${st.title}» 🎱 Seniki qanday?`)
    : L(lang, `Играю в ${club.club_name} 🎱 Присоединяйся!`, `${club.club_name}da o'ynayman 🎱 Qo'shil!`);
  const share = link ? `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(brag)}` : "";

  const tz = club.timezone || "Asia/Tashkent";
  const row = (k: string, v: string) => `<tr><td>${k}</td><td align="right"><b>${v}</b></td></tr>`;
  const rows = st.played
    ? [
      row(`⏱ ${L(lang, "За столом", "Stol ortida")}`, esc(spanLabel(Number(d.stats.seconds), lang))),
      row(`📅 ${L(lang, "Визитов", "Tashriflar")}`, String(d.stats.visits)),
      row(`🎱 ${L(lang, "Любимый стол", "Sevimli stol")}`, esc(d.favorite_table?.name ?? "—")),
      row(`🌙 ${L(lang, "Самый поздний уход", "Eng kech ketish")}`, d.latest_leave ? hhmm(d.latest_leave, tz) : "—"),
      row(`⏳ ${L(lang, "Самая долгая игра", "Eng uzun o'yin")}`, esc(spanLabel(Number(d.stats.longest_seconds), lang))),
      ...(d.favorite_weekday ? [row(`🗓 ${L(lang, "Чаще всего", "Ko'pincha")}`, lang === "uz" ? WEEKDAYS_UZ_ON[d.favorite_weekday] : WEEKDAYS_PL_RU[d.favorite_weekday])] : []),
      ...(Number(d.friends) > 0 ? [row(`🤝 ${L(lang, "Привели друзей", "Taklif qilingan do'stlar")}`, String(d.friends))] : []),
    ].join("")
    : "";
  const html =
    `<figure><img src="tg://photo?id=year"/></figure>` +
    `<h2>🎄 ${L(lang, `Мой ${YEAR_IN_REVIEW} в ${esc(club.club_name)}`, `Mening ${YEAR_IN_REVIEW}-yilim — ${esc(club.club_name)}`)}</h2>` +
    (st.played
      ? `<table bordered striped>${rows}</table>` +
        `<blockquote>👑 <b>${esc(st.title)}</b> — ${esc(st.why)}</blockquote>` +
        `<p><i>${L(lang,
          "Считаются игры, где вы показали карту на кассе.",
          "Kassada karta ko'rsatilgan o'yinlar hisoblanadi.")}</i></p>`
      : `<p>${L(lang,
          "В этом году мы ещё не видели вашу карту на кассе. Покажите её в следующий раз — и в вашем итоге года появятся часы, любимый стол и звание 👑",
          "Bu yil kassada kartangizni hali ko'rmadik. Keyingi safar ko'rsating — yil yakunida soatlar, sevimli stol va unvon paydo bo'ladi 👑")}</p>`) +
    richButtons(
      ...(share ? [[{ text: L(lang, "📨 Поделиться с другом", "📨 Do'st bilan ulashish"), url: share, style: "success" as const }]] : []),
      [{ text: clientLabel("book", lang), data: "wb:book", style: "primary" as const },
        ...(st.played ? [] : [{ text: clientLabel("me", lang), data: "wb:me" }])],
    );

  const caption = st.played
    ? L(lang,
        `🎄 <b>Мой ${YEAR_IN_REVIEW} в ${esc(club.club_name)}</b>\n${esc(st.bigValue)} ${esc(st.bigLabel)} · 👑 ${esc(st.title)}`,
        `🎄 <b>Mening ${YEAR_IN_REVIEW}-yilim</b>\n${esc(st.bigValue)} ${esc(st.bigLabel)} · 👑 ${esc(st.title)}`)
    : L(lang, `🎄 <b>Мой ${YEAR_IN_REVIEW} в ${esc(club.club_name)}</b>`, `🎄 <b>Mening ${YEAR_IN_REVIEW}-yilim</b>`);
  await sendRichWithPhoto(token, chatId, html, "year", png,
    () => sendPhotoBytes(token, chatId, png, {
      caption,
      reply_markup: share
        ? { inline_keyboard: [[{ text: L(lang, "📨 Поделиться с другом", "📨 Do'st bilan ulashish"), url: share }]] }
        : clientKeyboardFor(lang, club.club_id),
    }));
}

async function clientReferral(sb: SupabaseClient, club: Club, token: string, chatId: number, tgId: number, lang: Lang) {
  const [{ data: card }, { data: bot }, { data: rows }] = await Promise.all([
    sb.rpc("bot_player_card", { p_club_id: club.club_id, p_tg_id: tgId }),
    sb.from("club_bots").select("bot_username").eq("club_id", club.club_id).eq("active", true).limit(1).maybeSingle(),
    sb.from("customer_referrals").select("status,reward_amount,referrer_customer_id").eq("club_id", club.club_id),
  ]);
  if (!card?.ok) {
    return void await send(
      token, chatId,
      L(lang, "Сначала отправьте номер, чтобы создать клубную карту.", "Avval klub kartasini yaratish uchun raqamingizni yuboring."),
      { reply_markup: contactKeyboardFor(lang) },
    );
  }
  const username = String(bot?.bot_username ?? "");
  if (!username) return void await send(token, chatId, "Бот клуба ещё не настроен.", { reply_markup: clientKeyboardFor(lang, club.club_id) });
  const own = (rows ?? []).filter((row: any) => row.referrer_customer_id === card.id);
  const rewarded = own.filter((row: any) => row.status === "REWARDED");
  const total = rewarded.reduce((sum: number, row: any) => sum + Number(row.reward_amount ?? 0), 0);
  const link = `https://t.me/${username}?start=ref_${card.card_token}`;
  const share = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(L(lang,
    "Приходи играть со мной! Открой бота клуба и получи клубную карту.",
    "Men bilan o'ynashga kel! Klub botini ochib klub kartasini ol."))}`;
  const text = L(lang,
    `🤝 <b>Пригласите друга — получите 10%</b>\n${DIVIDER}\nДруг переходит по вашей ссылке, приходит в клуб и показывает свою карту на кассе. После оплаты его первого чека вам один раз начислится 10%.\n\nПриглашено: <b>${own.length}</b> · начислено: <b>${money(total)}</b> бонусов\n\n${link}`,
    `🤝 <b>Do'stingizni taklif qiling — 10% oling</b>\n${DIVIDER}\nDo'stingiz havola orqali botga kiradi, klubga keladi va kassada kartasini ko'rsatadi. Birinchi chek to'langach sizga bir marta 10% yoziladi.\n\nTakliflar: <b>${own.length}</b> · bonus: <b>${money(total)}</b>\n\n${link}`);
  await send(token, chatId, text, {
    reply_markup: { inline_keyboard: [[{ text: L(lang, "📨 Отправить другу", "📨 Do'stga yuborish"), url: share }]] },
  });
}

async function clientStartBooking(sb: SupabaseClient, club: Club, token: string, chatId: number, tgId: number, lang: Lang) {
  // Neither check depends on the other's result -- run together and branch
  // after, instead of paying for two round trips back to back.
  const [open, { data: card }] = await Promise.all([
    isClubOpen(sb, club.club_id),
    sb.rpc("bot_player_card", { p_club_id: club.club_id, p_tg_id: tgId }),
  ]);
  if (!open) {
    return void await send(
      token, chatId,
      L(lang, "🌙 Клуб сейчас закрыт — бронирование недоступно.", "🌙 Klub hozir yopiq — band qilish mavjud emas."),
      { reply_markup: clientKeyboardFor(lang, club.club_id) },
    );
  }

  if (!card?.ok) {
    await setPending(sb, club.club_id, tgId, "await_contact", { next: "book" });
    return void await send(
      token,
      chatId,
      L(lang,
        "Для брони нужен ваш номер телефона — отправьте его кнопкой ниже.",
        "Band qilish uchun telefon raqamingiz kerak — quyidagi tugma orqali yuboring."),
      { reply_markup: contactKeyboardFor(lang) },
    );
  }

  const { data } = await sb.rpc("bot_resource_board", { p_club_id: club.club_id });
  const list = (data ?? []) as Array<Record<string, unknown>>;
  if (list.length === 0) {
    return void await send(token, chatId, L(lang, "Мест пока нет 🙁", "Hozircha joy yo'q 🙁"), { reply_markup: clientKeyboardFor(lang) });
  }

  const tz = club.timezone;
  const icon = (r: Record<string, unknown>) => r.family === "BILLIARD" ? "⚪" : "🎮";
  // Free right now (not played on, not held by a booking) / everything else.
  const freeRows = list.filter((r) => r.is_free && !resvNow(r));
  const busyRows = list.filter((r) => !r.is_free || resvNow(r));
  const nextNote = (r: Record<string, unknown>) => {
    const next = resvNext(r);
    return next ? ` · 📌 ${resvSpan(next, tz, lang)}` : "";
  };
  const freeText = (r: Record<string, unknown>) =>
    `${icon(r)} ${r.name} · ${money(Number(r.price_per_hour ?? 0))} ${club.currency_suffix}/${L(lang, "ч", "soat")}${nextNote(r)}`;
  const busyText = (r: Record<string, unknown>) => {
    const now = resvNow(r);
    const state = !r.is_free
      ? (r.started_at ? elapsedLabel(String(r.started_at), lang) : L(lang, "занят", "band"))
      : now ? resvHoldLabel(now, tz, lang) : L(lang, "бронь", "bron");
    return `${icon(r)} ${r.name} · ${state}${nextNote(r)}`;
  };
  // A busy table: book it for later, or queue for the first one to free up.
  const busyData = (r: Record<string, unknown>) => `busy:${r.id}:${r.family}`;
  const hasBookings = list.some((r) => resvOf(r).length > 0);
  const rich =
    `<h2>📅 ${L(lang, "Бронирование", "Band qilish")}</h2>` +
    `<p>${L(lang, "Выберите стол — потом время.", "Joyni tanlang — keyin vaqtni.")}</p>` +
    (freeRows.length
      ? `<h4>🟢 ${L(lang, "Свободны сейчас", "Hozir bo'sh")}</h4>` +
        richButtons(...freeRows.map((r) => [{ text: freeText(r), data: `bk:${r.id}`, style: "success" as const }]))
      : "") +
    (busyRows.length
      ? `<h4>🔴 ${L(lang, "Заняты — бронь на позже или очередь", "Band — keyinroqqa bron yoki navbat")}</h4>` +
        richButtons(...busyRows.map((r) => [{ text: busyText(r), data: busyData(r) }]))
      : "") +
    (hasBookings ? `<p>📌 — ${L(lang, "уже есть бронь на это время", "shu vaqtga bron bor")}</p>` : "") +
    `<blockquote>${L(lang,
      "Занятый стол можно забронировать на время, когда он освободится, или встать в очередь — напишем, как только он освободится.",
      "Band joyni bo'shaydigan vaqtga bron qilish yoki navbatga turish mumkin — bo'shashi bilan yozamiz.")}</blockquote>`;
  await sendRich(
    token, chatId, rich,
    L(lang,
      "🎮 <b>Какой стол забронируем?</b>\n🟢 свободны сейчас · 🔴 заняты — можно забронировать на позже или встать в очередь · 📌 время брони.",
      "🎮 <b>Qaysi joyni band qilamiz?</b>\n🟢 hozir bo'sh · 🔴 band — keyinroqqa bron yoki navbat · 📌 bron vaqti."),
    {},
    {
      reply_markup: {
        inline_keyboard: [
          ...freeRows.map((r) => [{ text: `🟢 ${freeText(r)}`, callback_data: `bk:${r.id}` }]),
          ...busyRows.map((r) => [{ text: `🔴 ${busyText(r)}`, callback_data: busyData(r) }]),
        ],
      },
    },
  );
}

// Tapped a busy table in the booking list.
async function askBusyChoice(
  sb: SupabaseClient, club: Club, token: string, chatId: number, resourceId: string, family: string, lang: Lang,
) {
  const { data } = await sb.rpc("bot_resource_board", { p_club_id: club.club_id });
  const r = ((data ?? []) as Array<Record<string, unknown>>).find((x) => x.id === resourceId);
  if (!r) return void await send(token, chatId, L(lang, "Этот стол не найден.", "Bu joy topilmadi."), { reply_markup: clientKeyboardFor(lang, club.club_id) });
  const tz = club.timezone;
  const now = resvNow(r);
  const lines: string[] = [];
  if (!r.is_free) {
    lines.push(`🔴 ${r.started_at ? elapsedLabel(String(r.started_at), lang) : L(lang, "сейчас занят", "hozir band")}` +
      (r.planned_end_at ? ` · ${L(lang, "до", "")} ${hhmm(String(r.planned_end_at), tz)}${L(lang, "", " gacha")}` : ""));
  } else if (now) {
    lines.push(`🟡 ${resvHoldLabel(now, tz, lang)}`);
  }
  for (const v of resvOf(r)) {
    if (v !== now) lines.push(`📌 ${L(lang, "Бронь", "Bron")} ${resvSpan(v, tz, lang)}`);
  }
  await send(token, chatId,
    `${r.family === "BILLIARD" ? "⚪" : "🎮"} <b>${esc(r.name)}</b>\n\n${lines.join("\n")}\n\n` +
      L(lang, "Забронировать на время, когда он освободится, или встать в очередь?",
        "Bo'shaydigan vaqtga bron qilasizmi yoki navbatga turasizmi?"),
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: L(lang, "📅 Забронировать на позже", "📅 Keyinroqqa bron"), callback_data: `bk:${resourceId}`, style: "primary" }],
          [{ text: L(lang, "⏳ Встать в очередь", "⏳ Navbatga turish"), callback_data: `wait:${family}` }],
        ],
      },
    });
}

async function joinWaitlist(
  sb: SupabaseClient, club: Club, token: string, chatId: number, tgId: number, family: string, lang: Lang,
) {
  const [open, { data: card }] = await Promise.all([
    isClubOpen(sb, club.club_id),
    sb.rpc("bot_player_card", { p_club_id: club.club_id, p_tg_id: tgId }),
  ]);
  if (!open) {
    return void await send(
      token, chatId,
      L(lang, "🌙 Клуб сейчас закрыт — очередь недоступна.", "🌙 Klub hozir yopiq — navbat mavjud emas."),
      { reply_markup: clientKeyboardFor(lang, club.club_id) },
    );
  }

  if (!card?.ok || !card?.id) {
    return void await send(
      token, chatId,
      L(lang,
        "Не нашли вашу карточку — отправьте номер телефона кнопкой ниже.",
        "Kartangiz topilmadi — quyidagi tugma orqali telefon raqamingizni yuboring."),
      { reply_markup: contactKeyboardFor(lang) },
    );
  }
  const { error } = await sb.rpc("waitlist_join", { p_club_id: club.club_id, p_customer_id: card.id, p_resource_family: family });
  if (error) {
    const already = error.message?.includes("ALREADY_WAITING");
    return void await send(
      token, chatId,
      already
        ? L(lang,
            "Вы уже в очереди ⏳ — админ посадит вас, как только место освободится.",
            "Siz allaqachon navbatdasiz ⏳ — joy bo'shashi bilan sizni o'tqazishadi.")
        : `⚠️ ${error.message}`,
      { reply_markup: clientKeyboardFor(lang) },
    );
  }
  await send(
    token, chatId,
    L(lang,
      "⏳ <b>Вы в очереди!</b>\n\nКак только освободится стол — вас посадят. Скидка <b>5 000 сум</b> — сразу, и она растёт каждые 10 минут ожидания: за час — <b>15 000 сум</b>.",
      "⏳ <b>Siz navbatdasiz!</b>\n\nJoy bo'shashi bilan sizni o'tqazishadi. <b>5 000 so'm</b> chegirma — darhol, u har 10 daqiqa kutishda oshib boradi: bir soatda — <b>15 000 so'm</b>."),
    { reply_markup: clientKeyboardFor(lang) },
  );
}

// "HH:MM" picked in the booking flow -> the moment it means (today, or
// tomorrow once today's HH:MM has passed). Same rule as finishBooking.
function bookingSlotUtc(club: Club, hh: number, mm: number): Date {
  const today = todayInZone(club.timezone);
  let when = zonedTimeToUtc(today.y, today.mo, today.d, hh, mm, club.timezone);
  if (when.getTime() < Date.now() - 60_000) {
    const tomorrow = new Date(Date.UTC(today.y, today.mo - 1, today.d + 1));
    when = zonedTimeToUtc(tomorrow.getUTCFullYear(), tomorrow.getUTCMonth() + 1, tomorrow.getUTCDate(), hh, mm, club.timezone);
  }
  return when;
}

async function askBookingTime(
  sb: SupabaseClient, club: Club, token: string, chatId: number, tgId: number, resourceId: string, lang: Lang,
) {
  const from = new Date();
  const until = new Date(Date.now() + 30 * 3_600_000);
  const [, { data: busy }] = await Promise.all([
    setPending(sb, club.club_id, tgId, "book_time", { resource_id: resourceId }),
    sb.rpc("bot_resource_busy_ranges", {
      p_club_id: club.club_id, p_resource_id: resourceId, p_from: from.toISOString(), p_until: until.toISOString(),
    }),
  ]);
  const tz = club.timezone;
  const ranges = ((busy?.ranges ?? []) as Array<Resv & { kind?: string }>)
    .filter((r) => new Date(r.ends_at).getTime() > Date.now())
    .sort((a, b) => a.starts_at.localeCompare(b.starts_at));
  // A VIP booking has no end, so a slot is taken when it falls inside
  // something, or when the next thing starts less than 30 minutes after it.
  const taken = (slot: string) => {
    const [hh, mm] = slot.split(":").map(Number);
    const a = bookingSlotUtc(club, hh, mm).getTime();
    const b = a + 30 * 60_000;
    return ranges.some((r) => a < new Date(r.ends_at).getTime() && b > new Date(r.starts_at).getTime());
  };
  const slots = upcomingSlots(tz, 9);
  const firstFree = slots.find((x) => !taken(x));
  // "noop" buttons turn into greyed-out (disabled) ones in the new look.
  const buttons = slots.map((x) => taken(x)
    ? { text: `🔒 ${x}`, callback_data: "noop" }
    : { text: `🕒 ${x}`, callback_data: `bt:${x}`, ...(x === firstFree ? { style: "primary" } : {}) });
  const busyLines = ranges.slice(0, 6).map((r) => {
    const what = r.kind === "session" ? L(lang, "играют", "o'ynashmoqda") : L(lang, "бронь", "bron");
    if (r.kind !== "session") return `• ${resvSpan(r, tz, lang)} — ${what}`;
    return `• ${L(lang, "сейчас", "hozir")}–${hhmm(r.ends_at, tz)} — ${what}`;
  });
  await send(token, chatId,
    `🕒 <b>${L(lang, "На какое время?", "Qaysi vaqtga?")}</b>\n\n` +
      L(lang, "👑 Бронь по VIP тарифу: стол ваш с выбранного времени — играете сколько хотите. Выберите время или напишите своё, например 18:30.",
        "👑 VIP tarif bo'yicha bron: tanlangan vaqtdan joy sizniki — xohlagancha o'ynaysiz. Vaqtni tanlang yoki o'zingiznikini yozing, masalan 18:30.") +
      (busyLines.length ? `\n\n🔒 <b>${L(lang, "Занято", "Band")}</b>\n${busyLines.join("\n")}` : ""),
    {
      reply_markup: {
        inline_keyboard: [
          ...chunk(buttons, 3),
          [{ text: L(lang, "✏️ Другое время", "✏️ Boshqa vaqt"), callback_data: "bt:custom" }],
        ],
      },
    });
}

async function reservationContext(sb: SupabaseClient, clubId: string, reservationId: string) {
  const { data: r } = await sb
    .from("reservations")
    .select("id, resource_id, starts_at, customer_id, customer_name")
    .eq("id", reservationId)
    .eq("club_id", clubId)
    .maybeSingle();
  if (!r) return null;

  // Independent once we have resource_id/customer_id -- run together instead
  // of as two sequential round trips.
  const [{ data: res }, { data: cust }] = await Promise.all([
    sb.from("resources").select("name").eq("id", r.resource_id).maybeSingle(),
    r.customer_id
      ? sb.from("customers").select("telegram_id").eq("id", r.customer_id).maybeSingle()
      : Promise.resolve({ data: null as { telegram_id: number | null } | null }),
  ]);
  const customerTgId = (cust?.telegram_id as number | null) ?? null;
  return {
    id: r.id as string,
    startsAt: r.starts_at as string,
    customerName: r.customer_name as string | null,
    resourceName: (res?.name as string | undefined) ?? "Стол",
    customerId: (r.customer_id as string | null) ?? null,
    customerTgId,
  };
}

async function finishBooking(
  sb: SupabaseClient, club: Club, token: string, chatId: number, tgId: number,
  resourceId: string, hh: number, mm: number, lang: Lang,
) {
  const today = todayInZone(club.timezone);
  let when = zonedTimeToUtc(today.y, today.mo, today.d, hh, mm, club.timezone);
  if (when.getTime() < Date.now() - 60_000) {
    const tomorrow = new Date(Date.UTC(today.y, today.mo - 1, today.d + 1));
    when = zonedTimeToUtc(tomorrow.getUTCFullYear(), tomorrow.getUTCMonth() + 1, tomorrow.getUTCDate(), hh, mm, club.timezone);
  }

  // bot_create_reservation already looks up the customer by tg_id internally
  // and falls back to their stored name/phone when these are null -- the
  // separate bot_player_card call that used to feed them in was a redundant
  // round trip fetching the same row this RPC fetches itself.
  const { data, error } = await sb.rpc("bot_create_reservation", {
    p_club_id: club.club_id,
    p_tg_id: tgId,
    p_resource_id: resourceId,
    p_starts_at: when.toISOString(),
    p_minutes: null, // VIP тариф: no end known in advance
    p_name: null,
    p_phone: null,
  });
  await setPending(sb, club.club_id, tgId, null);

  if (error || !data?.ok) {
    const why = data?.reason === "BUSY"
      ? L(lang, "На это время стол уже занят. Выберите другое время.", "Bu vaqtga joy allaqachon band. Boshqa vaqtni tanlang.")
      : data?.reason === "IN_THE_PAST"
      ? L(lang, "Это время уже прошло.", "Bu vaqt allaqachon o'tib ketgan.")
      : L(lang, "Не получилось забронировать.", "Band qilib bo'lmadi.");
    await send(token, chatId, why, { reply_markup: clientKeyboardFor(lang) });
    return;
  }

  const ticketPng = await (await imaging()).renderTicket({
    clubName: club.club_name,
    tableName: String(data.resource_name ?? ""),
    dateLabel: ticketDateLabel(String(data.starts_at), club.timezone, lang),
    timeLabel: hhmm(String(data.starts_at), club.timezone),
    durationLabel: data.open_ended ? VIP(lang) : `${L(lang, "до", "")} ${hhmm(String(data.ends_at), club.timezone)}${L(lang, "", " gacha")}`.trim(),
    lang,
  });
  const ticketRow = (k: string, v: string) => `<tr><td>${k}</td><td align="right"><b>${v}</b></td></tr>`;
  const ticketHtml =
    `<figure><img src="tg://photo?id=ticket"/></figure>` +
    `<h2>✅ ${L(lang, "Бронь подтверждена!", "Bron tasdiqlandi!")}</h2>` +
    `<table bordered striped>` +
    ticketRow(`🎱 ${L(lang, "Стол", "Joy")}`, esc(data.resource_name)) +
    ticketRow(`📅 ${L(lang, "Дата", "Sana")}`, esc(ticketDateLabel(String(data.starts_at), club.timezone, lang))) +
    ticketRow(`🕒 ${L(lang, "Время", "Vaqt")}`, esc(hhmm(String(data.starts_at), club.timezone))) +
    (data.open_ended
      ? ticketRow(`👑 ${L(lang, "Тариф", "Tarif")}`, VIP(lang))
      : ticketRow(`⏳ ${L(lang, "До", "Gacha")}`, esc(hhmm(String(data.ends_at), club.timezone)))) +
    `</table>` +
    `<blockquote>${L(lang,
      "Ждём вас! Если планы изменятся — отмените бронь кнопкой ниже, чтобы стол достался другим.",
      "Sizni kutamiz! Rejalar o'zgarsa — boshqalarga joy qolishi uchun bronni quyidagi tugma bilan bekor qiling.")}</blockquote>` +
    richButtons(
      [{ text: L(lang, "✉ Написать администратору", "✉ Administratorga yozish"), data: `radm:${data.reservation_id}` }],
      [{ text: L(lang, "❌ Отменить бронь", "❌ Bronni bekor qilish"), data: `cancelres:${data.reservation_id}`, style: "danger" }],
    );
  await sendRichWithPhoto(token, chatId, ticketHtml, "ticket", ticketPng, () => sendPhotoBytes(token, chatId, ticketPng, {
    caption: L(lang, "✅ <b>Бронирование подтверждено!</b>", "✅ <b>Band qilish tasdiqlandi!</b>"),
    message_effect_id: EFFECT_PARTY,
    reply_markup: {
      inline_keyboard: [
        [{
          text: L(lang, "✉ Написать администратору", "✉ Administratorga yozish"),
          callback_data: `radm:${data.reservation_id}`,
        }],
        [{
          text: L(lang, "❌ Отменить бронь", "❌ Bronni bekor qilish"),
          callback_data: `cancelres:${data.reservation_id}`,
        }],
      ],
    },
  }), { message_effect_id: EFFECT_PARTY });

  const { data: chats } = await sb.rpc("bot_admin_chats", { p_club_id: club.club_id });
  // Fire all admin notifications together -- they're independent Telegram
  // API calls, no reason to wait for admin N before starting admin N+1.
  await Promise.all(((chats ?? []) as number[]).map((admin) =>
    send(
      token, admin,
      `<b>Новая бронь из бота</b>\n\n${data.resource_name} · ${data.open_ended ? "с " : ""}${dayLabel(String(data.starts_at), club.timezone)}` +
        `${data.open_ended ? " · 👑 VIP тариф" : ` – ${hhmm(String(data.ends_at), club.timezone)}`}\n` +
        `${data.customer_name ?? "Гость"}${data.customer_phone ? ` · ${data.customer_phone}` : ""}`,
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: "✅ Подтвердить", callback_data: `rconf:${data.reservation_id}` }],
            [{ text: "❌ Отменить", callback_data: `cancelres:${data.reservation_id}` }],
            [{ text: "✉ Написать клиенту", callback_data: `rcli:${data.reservation_id}` }],
          ],
        },
      },
    )
  ));
}

// --- Club ↔ client chat -------------------------------------------------------
// One thread per client in customer_chat_messages, whichever side and channel
// a message comes from (this bot, the client Mini App, the admin Mini App), so
// the Mini App always shows the whole conversation. Every message is pushed
// to the other side with buttons to answer right here in Telegram; a plain
// Telegram "reply" (swipe) to such a push is taken as an answer too.

const CHAT_MAX = 1000; // customer_chat_messages.body check constraint
const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const chatClientMarkup = (clubId: string, lang: Lang) => ({
  inline_keyboard: [[
    { text: L(lang, "↩️ Ответить", "↩️ Javob berish"), callback_data: "chatc" },
    { text: L(lang, "💬 Открыть чат", "💬 Chatni ochish"), web_app: { url: `${MINI_APP_URL}?c=${encodeURIComponent(clubId)}&chat=1` } },
  ]],
});

const chatAdminMarkup = (clubId: string, customerId: string) => ({
  inline_keyboard: [[
    { text: "↩️ Ответить", callback_data: `chatreply:${customerId}` },
    { text: "💬 Весь чат", web_app: { url: `${ADMIN_APP_URL}?c=${encodeURIComponent(clubId)}&chat=${customerId}` } },
  ]],
});

type ChatCustomer = { id: string; full_name: string | null; phone: string | null; telegram_id: number | null };

async function chatCustomerByTg(sb: SupabaseClient, clubId: string, tgId: number): Promise<ChatCustomer | null> {
  const { data } = await sb.from("customers").select("id, full_name, phone, telegram_id")
    .eq("club_id", clubId).eq("telegram_id", tgId).maybeSingle();
  return (data as ChatCustomer | null) ?? null;
}

async function chatCustomerById(sb: SupabaseClient, clubId: string, id: string): Promise<ChatCustomer | null> {
  const { data } = await sb.from("customers").select("id, full_name, phone, telegram_id")
    .eq("club_id", clubId).eq("id", id).maybeSingle();
  return (data as ChatCustomer | null) ?? null;
}

async function postClientMessage(
  sb: SupabaseClient, club: Club, token: string, customer: ChatCustomer, tgId: number, text: string,
  reservationId: string | null = null, context = "",
): Promise<boolean> {
  const body = text.slice(0, CHAT_MAX);
  const { error } = await sb.from("customer_chat_messages").insert({
    club_id: club.club_id, customer_id: customer.id, reservation_id: reservationId,
    sender_type: "CLIENT", sender_telegram_id: tgId, body,
  });
  if (error) {
    console.error("postClientMessage", error);
    return false;
  }
  // Answering means the club's messages have been seen.
  void sb.from("customer_chat_messages").update({ read_at: new Date().toISOString() })
    .eq("club_id", club.club_id).eq("customer_id", customer.id).eq("sender_type", "ADMIN").is("read_at", null)
    .then(({ error: e }) => e && console.error("chat read", e));
  const { data: admins } = await sb.rpc("bot_admin_chats", { p_club_id: club.club_id });
  const head = `💬 <b>${esc(customer.full_name ?? "Клиент")}</b>${customer.phone ? ` · ${esc(customer.phone)}` : ""}`;
  await Promise.all(((admins ?? []) as number[]).map((admin) =>
    send(token, admin, `${head}\n${context ? `<i>${esc(context)}</i>\n` : ""}\n${esc(body)}`, {
      reply_markup: chatAdminMarkup(club.club_id, customer.id),
    })
  ));
  return true;
}

async function postAdminMessage(
  sb: SupabaseClient, club: Club, token: string, customer: ChatCustomer, adminTgId: number, text: string,
  reservationId: string | null = null, context = "",
): Promise<{ ok: boolean; delivered: boolean }> {
  const body = text.slice(0, CHAT_MAX);
  const { error } = await sb.from("customer_chat_messages").insert({
    club_id: club.club_id, customer_id: customer.id, reservation_id: reservationId,
    sender_type: "ADMIN", sender_telegram_id: adminTgId, body,
  });
  if (error) {
    console.error("postAdminMessage", error);
    return { ok: false, delivered: false };
  }
  void sb.from("customer_chat_messages").update({ read_at: new Date().toISOString() })
    .eq("club_id", club.club_id).eq("customer_id", customer.id).eq("sender_type", "CLIENT").is("read_at", null)
    .then(({ error: e }) => e && console.error("chat read", e));
  if (!customer.telegram_id) return { ok: true, delivered: false };
  const lang = await getLang(sb, Number(customer.telegram_id));
  const res = await send(
    token, Number(customer.telegram_id),
    `💬 <b>${esc(club.club_name)}</b>\n${context ? `<i>${esc(context)}</i>\n` : ""}\n${esc(body)}`,
    { reply_markup: chatClientMarkup(club.club_id, lang) },
  );
  return { ok: true, delivered: res.ok };
}

// A Telegram "reply" to one of our chat pushes: the push's own buttons say
// which thread it belongs to (Telegram echoes reply_markup in
// reply_to_message).
function chatTargetOfReply(replyTo: any):
  { kind: "client" } | { kind: "admin"; customerId: string } | { kind: "match"; matchId: string } | null {
  const rows = (replyTo?.reply_markup?.inline_keyboard ?? []) as Array<Array<{ callback_data?: string }>>;
  for (const row of rows) {
    for (const button of row) {
      const data = String(button.callback_data ?? "");
      if (data === "chatc") return { kind: "client" };
      if (data.startsWith("chatreply:")) return { kind: "admin", customerId: data.slice(10) };
      if (data.startsWith("mtr:")) return { kind: "match", matchId: data.slice(4) };
    }
  }
  return null;
}

// --- Найти соперника ----------------------------------------------------------
// The bot only drives the match_* RPCs; the broadcast to every client, the
// confirmations and the relayed messages between the two players are sent
// by the match-notify edge function the DB triggers fire.

const MATCH_LEVELS: Record<string, { ru: string; uz: string }> = {
  NOVICE: { ru: "🟢 Новичок", uz: "🟢 Boshlovchi" },
  MIDDLE: { ru: "🟡 Средний", uz: "🟡 O'rta" },
  PRO: { ru: "🔴 Профи", uz: "🔴 Professional" },
};

const matchAppButton = (clubId: string, lang: Lang) =>
  ({ text: L(lang, "📱 Открыть в приложении", "📱 Ilovada ochish"), web_app: { url: `${MINI_APP_URL}?c=${encodeURIComponent(clubId)}&match=1` } });

function matchWhen(playAt: string, timeZone: string, lang: Lang) {
  const at = new Date(playAt);
  if (at.getTime() <= Date.now() + 5 * 60_000) return L(lang, "сейчас", "hozir");
  const day = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone }).format(d);
  return day(at) === day(new Date())
    ? L(lang, `сегодня в ${hhmm(playAt, timeZone)}`, `bugun ${hhmm(playAt, timeZone)}`)
    : L(lang, `завтра в ${hhmm(playAt, timeZone)}`, `ertaga ${hhmm(playAt, timeZone)}`);
}

async function requireMatchCustomer(sb: SupabaseClient, club: Club, token: string, chatId: number, tgId: number, lang: Lang) {
  const customer = await chatCustomerByTg(sb, club.club_id, tgId);
  if (!customer) {
    await send(token, chatId, L(lang,
      "⚪ Чтобы искать соперника, сначала отправьте свой номер — так игроки будут знать, что вы из клуба.",
      "⚪ Raqib qidirish uchun avval raqamingizni yuboring — shunda o'yinchilar sizni klubdan ekaningizni bilishadi."),
    { reply_markup: contactKeyboardFor(lang) });
  }
  return customer;
}

async function showMatchBoard(sb: SupabaseClient, club: Club, token: string, chatId: number, tgId: number, lang: Lang) {
  const customer = await requireMatchCustomer(sb, club, token, chatId, tgId, lang);
  if (!customer) return;
  const { data: board, error } = await sb.rpc("match_board", { p_club_id: club.club_id, p_customer_id: customer.id });
  if (error) return void await send(token, chatId, `⚠️ ${error.message}`, { reply_markup: clientKeyboardFor(lang) });
  const tz = club.timezone;

  if (board?.mine) {
    const m = board.mine;
    const level = (MATCH_LEVELS[m.level] ?? MATCH_LEVELS.MIDDLE)[lang];
    if (m.status === "MATCHED" && m.opponent) {
      return void await send(token, chatId,
        L(lang,
          `🎉 <b>Соперник найден</b>\n\n👤 <b>${esc(m.opponent.name)}</b>\n🕗 ${matchWhen(m.play_at, tz, lang)} · ${level}`,
          `🎉 <b>Raqib topildi</b>\n\n👤 <b>${esc(m.opponent.name)}</b>\n🕗 ${matchWhen(m.play_at, tz, lang)} · ${level}`),
        { reply_markup: { inline_keyboard: [
          [{ text: L(lang, "💬 Написать сопернику", "💬 Raqibga yozish"), callback_data: `mtr:${m.id}` }],
          [{ text: L(lang, "❌ Отменить игру", "❌ O'yinni bekor qilish"), callback_data: `mtc:${m.id}` }],
        ] } });
    }
    return void await send(token, chatId,
      L(lang,
        `⏳ <b>Ищем вам соперника…</b>\n\n🕗 ${matchWhen(m.play_at, tz, lang)} · ${level}\nЗаявку видят все игроки клуба — как только кто-то нажмёт «Сыграю!», сразу сообщу.`,
        `⏳ <b>Sizga raqib qidiryapmiz…</b>\n\n🕗 ${matchWhen(m.play_at, tz, lang)} · ${level}\nSo'rovni klubning barcha o'yinchilari ko'radi — kimdir «O'ynayman!» ni bossa, darhol xabar beraman.`),
      { reply_markup: { inline_keyboard: [
        [{ text: L(lang, "❌ Отменить заявку", "❌ So'rovni bekor qilish"), callback_data: `mtc:${m.id}` }],
        [matchAppButton(club.club_id, lang)],
      ] } });
  }

  if (board?.playing) {
    const p = board.playing;
    return void await send(token, chatId,
      L(lang,
        `✅ <b>Вы играете</b>\n\n👤 Соперник: <b>${esc(p.creator.name)}</b>\n🕗 ${matchWhen(p.play_at, tz, lang)}`,
        `✅ <b>Siz o'ynaysiz</b>\n\n👤 Raqib: <b>${esc(p.creator.name)}</b>\n🕗 ${matchWhen(p.play_at, tz, lang)}`),
      { reply_markup: { inline_keyboard: [
        [{ text: L(lang, "💬 Написать сопернику", "💬 Raqibga yozish"), callback_data: `mtr:${p.id}` }],
        [{ text: L(lang, "↩️ Не смогу", "↩️ Kela olmayman"), callback_data: `mtl:${p.id}` }],
      ] } });
  }

  const open = ((board?.open ?? []) as Array<Record<string, any>>).slice(0, 6);
  const list = open.map((r) =>
    `• <b>${esc(r.name)}</b> · ${(MATCH_LEVELS[r.level] ?? MATCH_LEVELS.MIDDLE)[lang]} · ${matchWhen(r.play_at, tz, lang)}` +
      (r.comment ? `\n   💬 «${esc(r.comment)}»` : "")).join("\n");
  const text = open.length
    ? L(lang, `⚪ <b>Ищут соперника</b>\n${DIVIDER}\n\n${list}\n\nНажмите «Сыграю» — кто первый, тот и играет.`,
        `⚪ <b>Raqib qidirishmoqda</b>\n${DIVIDER}\n\n${list}\n\n«O'ynayman» ni bosing — kim birinchi bo'lsa, o'sha o'ynaydi.`)
    : L(lang, `⚪ <b>Найти соперника</b>\n${DIVIDER}\n\nСейчас никто не ищет игру. Создайте заявку — её увидят все игроки клуба.`,
        `⚪ <b>Raqib topish</b>\n${DIVIDER}\n\nHozir hech kim o'yin qidirmayapti. So'rov yarating — uni klubning barcha o'yinchilari ko'radi.`);
  await send(token, chatId, text, { reply_markup: { inline_keyboard: [
    ...open.map((r) => [{ text: L(lang, `⚪ Сыграю с ${r.name} · ${matchWhen(r.play_at, tz, lang)}`, `⚪ ${r.name} bilan · ${matchWhen(r.play_at, tz, lang)}`), callback_data: `mta:${r.id}` }]),
    [{ text: L(lang, "➕ Создать заявку", "➕ So'rov yaratish"), callback_data: "mtn" }],
    [matchAppButton(club.club_id, lang)],
  ] } });
}

async function askMatchTime(club: Club, token: string, chatId: number, lang: Lang) {
  const slots = upcomingSlots(club.timezone, 6);
  await send(token, chatId, L(lang, "🕗 <b>Когда играем?</b>", "🕗 <b>Qachon o'ynaymiz?</b>"), {
    reply_markup: { inline_keyboard: [
      [{ text: L(lang, "⚡ Прямо сейчас", "⚡ Hozir"), callback_data: "mtt:now" }],
      ...chunk(slots.map((s) => ({ text: s, callback_data: `mtt:${s}` })), 3),
    ] },
  });
}

async function askMatchLevel(token: string, chatId: number, lang: Lang) {
  await send(token, chatId, L(lang, "🎯 <b>Ваш уровень игры?</b>", "🎯 <b>O'yin darajangiz?</b>"), {
    reply_markup: { inline_keyboard: [
      Object.entries(MATCH_LEVELS).map(([key, label]) => ({ text: label[lang], callback_data: `mtv:${key}` })),
    ] },
  });
}

function matchPlayAt(when: string, timeZone: string): Date {
  const hm = /^(\d{1,2}):(\d{2})$/.exec(when);
  if (!hm) return new Date();
  const today = todayInZone(timeZone);
  let at = zonedTimeToUtc(today.y, today.mo, today.d, Number(hm[1]), Number(hm[2]), timeZone);
  if (at.getTime() < Date.now() - 5 * 60_000) {
    const next = new Date(Date.UTC(today.y, today.mo - 1, today.d + 1));
    at = zonedTimeToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), Number(hm[1]), Number(hm[2]), timeZone);
  }
  return at;
}

const MATCH_REASONS: Record<string, { ru: string; uz: string }> = {
  TAKEN: { ru: "😕 Кто-то успел раньше — соперник уже найден.", uz: "😕 Kimdir sizdan oldin ulgurdi — raqib topildi." },
  CLOSED: { ru: "Эта заявка уже неактуальна.", uz: "Bu so'rov endi dolzarb emas." },
  OWN: { ru: "Это ваша заявка 🙂", uz: "Bu sizning so'rovingiz 🙂" },
  ALREADY_PLAYING: { ru: "У вас уже есть игра — сначала отмените её.", uz: "Sizda allaqachon o'yin bor — avval uni bekor qiling." },
  ALREADY_ACTIVE: { ru: "У вас уже есть активная заявка.", uz: "Sizda allaqachon faol so'rov bor." },
  NOT_FOUND: { ru: "Заявка не найдена.", uz: "So'rov topilmadi." },
  NOT_MATCHED: { ru: "Эта игра уже неактуальна.", uz: "Bu o'yin endi dolzarb emas." },
};
const matchReason = (reason: unknown, lang: Lang) =>
  (MATCH_REASONS[String(reason)] ?? { ru: "⚠️ Не получилось, попробуйте ещё раз.", uz: "⚠️ Bo'lmadi, qayta urinib ko'ring." })[lang];

// Callback buttons of the "Найти соперника" flow (mt*). Returns false when
// `data` isn't one of them.
async function handleMatchCallback(
  sb: SupabaseClient, club: Club, token: string, chatId: number, tgId: number, lang: Lang, data: string,
): Promise<boolean> {
  if (data !== "mtn" && !/^mt[tvalcr]:/.test(data)) return false;
  const customer = await requireMatchCustomer(sb, club, token, chatId, tgId, lang);
  if (!customer) return true;
  const arg = data.slice(4);

  if (data === "mtn") {
    await setPending(sb, club.club_id, tgId, "match_new");
    await askMatchTime(club, token, chatId, lang);
  } else if (data.startsWith("mtt:")) {
    await setPending(sb, club.club_id, tgId, "match_new", { when: arg });
    await askMatchLevel(token, chatId, lang);
  } else if (data.startsWith("mtv:")) {
    const pending = await getPending(sb, club.club_id, tgId);
    const when = pending?.action === "match_new" ? String(pending.payload?.when ?? "") : "";
    if (!when) {
      await askMatchTime(club, token, chatId, lang);
      return true;
    }
    await setPending(sb, club.club_id, tgId, null);
    const { data: res } = await sb.rpc("match_create", {
      p_club_id: club.club_id, p_customer_id: customer.id,
      p_play_at: matchPlayAt(when, club.timezone).toISOString(), p_level: arg, p_comment: null,
    });
    // On success match-notify confirms ("📣 Заявка опубликована") once the
    // broadcast has gone out.
    if (!res?.ok) {
      await send(token, chatId, matchReason(res?.reason, lang), { reply_markup: clientKeyboardFor(lang) });
      if (res?.reason === "ALREADY_ACTIVE") await showMatchBoard(sb, club, token, chatId, tgId, lang);
    } else {
      await send(token, chatId, L(lang, "⏳ Публикуем заявку…", "⏳ So'rovni e'lon qilyapmiz…"), { reply_markup: clientKeyboardFor(lang) });
    }
  } else if (data.startsWith("mta:")) {
    const { data: res } = await sb.rpc("match_accept", { p_match_id: arg, p_customer_id: customer.id });
    // Success is announced to both players by match-notify.
    if (!res?.ok) await send(token, chatId, matchReason(res?.reason, lang));
  } else if (data.startsWith("mtl:")) {
    const { data: res } = await sb.rpc("match_leave", { p_match_id: arg, p_customer_id: customer.id });
    if (!res?.ok) await send(token, chatId, matchReason("NOT_MATCHED", lang));
  } else if (data.startsWith("mtc:")) {
    const { data: res } = await sb.rpc("match_cancel", { p_match_id: arg, p_customer_id: customer.id });
    if (!res?.ok) await send(token, chatId, matchReason("CLOSED", lang));
  } else if (data.startsWith("mtr:")) {
    await setPending(sb, club.club_id, tgId, "match_reply", { match_id: arg });
    await send(token, chatId, L(lang, "✍️ Напишите сообщение сопернику.", "✍️ Raqibga xabar yozing."), {
      reply_markup: { force_reply: true, input_field_placeholder: L(lang, "Сообщение сопернику…", "Raqibga xabar…") },
    });
  }
  return true;
}

async function matchSend(
  sb: SupabaseClient, club: Club, token: string, chatId: number, tgId: number, lang: Lang, matchId: string, text: string,
) {
  const customer = await requireMatchCustomer(sb, club, token, chatId, tgId, lang);
  if (!customer) return;
  const { data: res } = await sb.rpc("match_send", { p_match_id: matchId, p_customer_id: customer.id, p_body: text.slice(0, 1000) });
  await send(token, chatId, res?.ok
    ? L(lang, "✅ Отправлено сопернику.", "✅ Raqibga yuborildi.")
    : matchReason(res?.reason, lang), { reply_markup: clientKeyboardFor(lang, club.club_id) });
}

// ---------------------------------------------------------------- broadcast
// An admin sends anything (text, photo, video, a file, a voice note) and it
// is copied to every client of the club bot. Two steps -- the message, then
// "send to N?" -- so nothing goes out by accident.

async function broadcastRecipients(sb: SupabaseClient, clubId: string): Promise<number[]> {
  const out: number[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from("club_bot_users").select("chat_id")
      .eq("club_id", clubId).eq("role", "CLIENT").not("chat_id", "is", null)
      .range(from, from + 999);
    if (error) throw error;
    for (const r of data ?? []) out.push(Number(r.chat_id));
    if (!data || data.length < 1000) break;
  }
  return [...new Set(out)];
}

async function startBroadcast(sb: SupabaseClient, club: Club, token: string, chatId: number, tgId: number) {
  const recipients = await broadcastRecipients(sb, club.club_id);
  await setPending(sb, club.club_id, tgId, "broadcast_wait");
  await send(
    token, chatId,
    `📣 <b>Рассылка</b>\n${DIVIDER}\nОтправьте сообщение для клиентов: текст, фото, видео, файл или голосовое — с подписью, если нужно.\n\nПолучателей сейчас: <b>${recipients.length}</b>`,
    { reply_markup: { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "bc:cancel" }]] } },
  );
}

async function broadcastPreview(
  sb: SupabaseClient, club: Club, token: string, chatId: number, tgId: number, messageId: number,
) {
  const recipients = await broadcastRecipients(sb, club.club_id);
  await setPending(sb, club.club_id, tgId, "broadcast_confirm", { from_chat: chatId, message_id: messageId });
  await send(token, chatId, `👆 Так увидят клиенты.\nОтправить <b>${recipients.length}</b> клиентам?`, {
    reply_to_message_id: messageId,
    reply_markup: {
      inline_keyboard: [
        [{ text: `✅ Отправить всем (${recipients.length})`, callback_data: "bc:go" }],
        [{ text: "❌ Отмена", callback_data: "bc:cancel" }],
      ],
    },
  });
}

async function runBroadcast(
  sb: SupabaseClient, club: Club, token: string, chatId: number, fromChat: number, messageId: number,
) {
  const recipients = await broadcastRecipients(sb, club.club_id);
  let sent = 0;
  let failed = 0;
  const started = Date.now();
  for (const to of recipients) {
    // Telegram allows about 30 messages a second per bot: stay under it.
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetch(`https://api.telegram.org/bot${token}/copyMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: to, from_chat_id: fromChat, message_id: messageId }),
      });
      if (res.ok) {
        sent++;
        break;
      }
      const body: any = await res.json().catch(() => ({}));
      const wait = Number(body?.parameters?.retry_after ?? 0);
      if (res.status === 429 && wait > 0 && attempt < 2) {
        await new Promise((r) => setTimeout(r, (wait + 1) * 1000));
        continue;
      }
      failed++; // blocked the bot, deleted the account, ...
      break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  const secs = Math.round((Date.now() - started) / 1000);
  await send(
    token, chatId,
    `📣 <b>Рассылка завершена</b>\n${DIVIDER}\n✅ Доставлено: <b>${sent}</b>\n⚠️ Не доставлено: <b>${failed}</b> (заблокировали бота или удалили аккаунт)\n⏱ ${secs} с`,
    { reply_markup: adminKeyboard },
  );
}

// --------------------------------------------------------------- bonus gift
// "🎁 Бонус всем": the same bonus to every client whose club card is linked
// to the bot (bot_bonus_gift_count says how many), with the admin's text. Amount, then text, then "credit N?" --
// nothing is credited before the last step, and bot_bonus_gift refuses a
// second tap on the same preview (request_id).

const GIFT_MAX = 1_000_000;
const giftCancelKeyboard = { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "gift:cancel" }]] };

async function giftRecipientsCount(sb: SupabaseClient, clubId: string): Promise<number> {
  const { data, error } = await sb.rpc("bot_bonus_gift_count", { p_club_id: clubId });
  if (error) throw error;
  return Number(data ?? 0);
}

// What a client gets: the admin's text, then the amount and their balance.
function giftClientText(message: string, amount: number, balance: string, lang: Lang) {
  return `${esc(message)}\n\n` + L(lang,
    `🎁 Вам начислено <b>+${money(amount)}</b> бонусов\n💰 Ваш баланс: <b>${balance}</b>`,
    `🎁 Sizga <b>+${money(amount)}</b> bonus qo'shildi\n💰 Balansingiz: <b>${balance}</b>`);
}

async function startGift(sb: SupabaseClient, club: Club, token: string, chatId: number, tgId: number) {
  const count = await giftRecipientsCount(sb, club.club_id);
  await setPending(sb, club.club_id, tgId, "gift_amount");
  await send(
    token, chatId,
    `🎁 <b>Бонус всем клиентам</b>\n${DIVIDER}\nСколько бонусов начислить <b>каждому</b> клиенту? Напишите число, например <b>5000</b>.\n\nПолучат клиенты с клубной картой в боте: <b>${count}</b>`,
    { reply_markup: giftCancelKeyboard },
  );
}

async function giftAmount(sb: SupabaseClient, club: Club, token: string, chatId: number, tgId: number, raw: string) {
  const digits = raw.replace(/[\s.,']/g, "");
  const amount = /^\d+$/.test(digits) ? Number(digits) : NaN;
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > GIFT_MAX) {
    return void await send(token, chatId, `Напишите сумму числом от 1 до ${money(GIFT_MAX)}, например <b>5000</b>.`, {
      reply_markup: giftCancelKeyboard,
    });
  }
  await setPending(sb, club.club_id, tgId, "gift_text", { amount });
  await send(
    token, chatId,
    `✍️ Теперь напишите текст для клиентов — он придёт вместе с бонусом.\n\nНапример: <i>«В нашем боте уже 100 человек! Спасибо, что вы с нами — дарим всем ${money(amount)} бонусов 🎉»</i>`,
    { reply_markup: giftCancelKeyboard },
  );
}

async function giftPreview(
  sb: SupabaseClient, club: Club, token: string, chatId: number, tgId: number, amount: number, message: string,
) {
  if (!message) {
    return void await send(token, chatId, "Нужен текст — напишите сообщение для клиентов.", { reply_markup: giftCancelKeyboard });
  }
  if (message.length > 900) {
    return void await send(token, chatId, `Текст слишком длинный (${message.length} символов) — сократите до 900.`, {
      reply_markup: giftCancelKeyboard,
    });
  }
  const count = await giftRecipientsCount(sb, club.club_id);
  await setPending(sb, club.club_id, tgId, "gift_confirm", { amount, message, request_id: randomUUID() });
  await send(token, chatId, `👇 Так увидят клиенты:\n${DIVIDER}\n${giftClientText(message, amount, "…", "ru")}`);
  await send(
    token, chatId,
    `Начислить по <b>${money(amount)}</b> бонусов <b>${count}</b> клиентам и отправить им это сообщение?\nВсего бонусов: <b>${money(amount * count)}</b>`,
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: `✅ Начислить и отправить (${count})`, callback_data: "gift:go" }],
          [{ text: "❌ Отмена", callback_data: "gift:cancel" }],
        ],
      },
    },
  );
}

const GIFT_REASONS: Record<string, string> = {
  NOT_ADMIN: "Начислять бонусы может только администратор клуба.",
  BAD_AMOUNT: `Сумма должна быть от 1 до ${money(GIFT_MAX)}.`,
  BAD_MESSAGE: "Текст пустой или слишком длинный.",
  ALREADY_DONE: "Этот бонус уже начислен — повторно не начисляю.",
};

async function runGift(
  sb: SupabaseClient, club: Club, token: string, chatId: number, tgId: number,
  amount: number, message: string, requestId: string,
) {
  const { data, error } = await sb.rpc("bot_bonus_gift", {
    p_club_id: club.club_id, p_admin_tg: tgId, p_amount: amount, p_message: message, p_request_id: requestId,
  });
  if (error) throw error;
  if (!data?.ok) {
    return void await send(token, chatId, `⚠️ ${GIFT_REASONS[data?.reason] ?? "Не удалось начислить бонус."}`, { reply_markup: adminKeyboard });
  }
  const recipients = (data.recipients ?? []) as Array<{ telegram_id: number; bonus_points: number; lang: Lang }>;
  await send(
    token, chatId,
    `✅ Начислено по <b>${money(amount)}</b> бонусов <b>${data.count}</b> клиентам.\n⏳ Отправляю сообщения — пришлю итог.`,
    { reply_markup: adminKeyboard },
  );
  let sent = 0;
  let failed = 0;
  for (const r of recipients) {
    const lang: Lang = r.lang === "uz" ? "uz" : "ru";
    const body = JSON.stringify({
      chat_id: r.telegram_id, parse_mode: "HTML",
      text: giftClientText(message, amount, money(Number(r.bonus_points)), lang),
    });
    // same pace and 429 handling as runBroadcast
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST", headers: { "content-type": "application/json" }, body,
      });
      if (res.ok) {
        sent++;
        break;
      }
      const reply: any = await res.json().catch(() => ({}));
      const wait = Number(reply?.parameters?.retry_after ?? 0);
      if (res.status === 429 && wait > 0 && attempt < 2) {
        await new Promise((ok) => setTimeout(ok, (wait + 1) * 1000));
        continue;
      }
      failed++;
      break;
    }
    await new Promise((ok) => setTimeout(ok, 40));
  }
  await send(
    token, chatId,
    `🎁 <b>Бонус начислен</b>\n${DIVIDER}\n👥 Клиентов: <b>${data.count}</b> × ${money(amount)} = <b>${money(amount * Number(data.count))}</b>\n✅ Сообщение доставлено: <b>${sent}</b>\n⚠️ Не доставлено: <b>${failed}</b> (заблокировали бота или удалили аккаунт — бонус у них всё равно на балансе)`,
    { reply_markup: adminKeyboard },
  );
}

// ---------------------------------------------------------- discount draw
// The "🎁 Получить скидку" button of a campaign (see the discount_lottery
// migration): bot_discount_claim hands out the next prize from the pool, once
// per client. The discount is on play time only -- the text says so.

function discountReply(r: any, lang: Lang): string {
  if (!r?.ok) {
    return r?.reason === "ENDED"
      ? L(lang, "⏳ Акция уже закончилась.", "⏳ Aksiya tugagan.")
      : L(lang, "Эта акция вам недоступна.", "Bu aksiya siz uchun mavjud emas.");
  }
  const pct = Number(r.percent);
  const note = L(lang,
    "Скидка на время игры — на бар и товары не распространяется.\nНазовите код кассиру перед оплатой.",
    "Chegirma o'yin vaqtiga amal qiladi — bar va mahsulotlarga tegishli emas.\nTo'lovdan oldin kodni kassirga ayting.");
  if (r.already) {
    return L(lang,
      `⚠️ <b>Вы уже участвовали</b> — ваша скидка <b>${pct}%</b>, код <code>${r.code}</code>, до ${r.until}.${r.used ? "\n✅ Код уже использован." : ""}`,
      `⚠️ <b>Siz allaqachon qatnashgansiz</b> — chegirmangiz <b>${pct}%</b>, kod <code>${r.code}</code>, ${r.until} gacha.${r.used ? "\n✅ Kod ishlatilgan." : ""}`);
  }
  const head = pct >= 30
    ? L(lang, `🔥🔥🔥 <b>ДЖЕКПОТ! Ваша скидка — ${pct}%</b>`, `🔥🔥🔥 <b>JEKPOT! Chegirmangiz — ${pct}%</b>`)
    : L(lang, `🎉 <b>Ваша скидка — ${pct}%</b>`, `🎉 <b>Chegirmangiz — ${pct}%</b>`);
  return `${head}\n\n🎟 ${L(lang, "Код", "Kod")}: <b>${r.code}</b>\n⏳ ${L(lang, `Действует до <b>${r.until}</b> включительно`, `<b>${r.until}</b> gacha amal qiladi`)}\n\n${note}`;
}

// ------------------------------------------------------------ client ideas
// "Какие функции добавить?": the clients get one message with a button, write
// their ideas in their own words (bot_poll_idea), and the admin sees ALL of
// them at once with one button -- nothing is sent to the owner per answer.

const IDEAS_CHUNK = 3800; // Telegram allows 4096 characters per message

async function adminIdeas(sb: SupabaseClient, club: Club, token: string, chatId: number) {
  const { data, error } = await sb.rpc("bot_poll_results", { p_club_id: club.club_id });
  if (error) {
    console.error("poll results", error);
    return void await send(token, chatId, "⚠️ Не удалось получить идеи — попробуйте ещё раз.", { reply_markup: adminKeyboard });
  }
  if (!data?.ok) {
    return void await send(token, chatId, "💡 Опросов пока не было.", { reply_markup: adminKeyboard });
  }
  const ideas: Array<{ who: string; idea: string }> = Array.isArray(data.ideas) ? data.ideas : [];
  const date = data.sent_at
    ? new Date(data.sent_at).toLocaleDateString("ru-RU", { timeZone: club.timezone || "Asia/Tashkent", day: "2-digit", month: "2-digit" })
    : "";
  const head =
    `💡 <b>Идеи клиентов</b>\n${DIVIDER}\n` +
    `Опрос от ${date}: получили <b>${data.delivered}</b>, написали <b>${data.people}</b> чел., идей <b>${ideas.length}</b>`;
  if (ideas.length === 0) {
    return void await send(token, chatId, `${head}\n\nПока никто не написал.`, { reply_markup: adminKeyboard });
  }
  // newest first; as many messages as the answers need
  const lines = ideas.map((i) => `• <b>${esc(i.who)}</b>: ${esc(i.idea)}`);
  const chunks: string[] = [];
  let cur = head + "\n";
  for (const line of lines) {
    if (cur.length + line.length + 1 > IDEAS_CHUNK) {
      chunks.push(cur);
      cur = "";
    }
    cur += `\n${line}`;
  }
  chunks.push(cur);
  for (let n = 0; n < chunks.length; n++) {
    await send(token, chatId, chunks[n], n === chunks.length - 1 ? { reply_markup: adminKeyboard } : {});
  }
}

async function showMenu(
  sb: SupabaseClient, club: Club, token: string, chatId: number, role: string, lang: Lang, firstName: string,
) {
  // Fire-and-forget: this is cosmetic (updates the chat's menu button) and
  // must never delay the actual reply below it -- the process stays alive
  // regardless, so there's no need for an EdgeRuntime.waitUntil equivalent.
  background(tg(token, "setChatMenuButton", {
    chat_id: chatId,
    menu_button: role === "ADMIN"
      ? { type: "web_app", text: "Админ-панель", web_app: { url: `${ADMIN_APP_URL}?c=${encodeURIComponent(club.club_id)}` } }
      : { type: "web_app", text: L(lang, "Открыть клуб", "Klubni ochish"), web_app: { url: `${MINI_APP_URL}?c=${encodeURIComponent(club.club_id)}&v=20260922-7` } },
  }).catch((error) => console.error("setChatMenuButton", error)));
  if (role === "ADMIN") {
    await send(token, chatId, `⚙️ <b>${club.club_name}</b>\n${DIVIDER}\nПанель администратора — выбирай раздел 👇`, { reply_markup: adminKeyboard });
    await send(token, chatId, "🛠 Акции, фото, чат с клиентами и подтверждение броней — в отдельной админ-панели.", {
      reply_markup: { inline_keyboard: [[{ text: "🛠 Открыть админ-панель", web_app: { url: `${ADMIN_APP_URL}?c=${encodeURIComponent(club.club_id)}` } }]] },
    });
    return;
  }

  const text = L(lang,
    `✨ <b>${club.club_name}</b>\n${DIVIDER}\n` +
      `👋 Привет, ${firstName}!\n\n` +
      `🎮  Смотреть свободные столы\n` +
      `📅  Забронировать стол\n` +
      `⚪  Найти соперника\n` +
      `🎁  Проверить бонусы\n` +
      `👤  Открыть свою карточку\n\n` +
      `Выбирай на клавиатуре ниже 👇`,
    `✨ <b>${club.club_name}</b>\n${DIVIDER}\n` +
      `👋 Salom, ${firstName}!\n\n` +
      `🎮  Bo'sh joylarni ko'rish\n` +
      `📅  Joy band qilish\n` +
      `⚪  Raqib topish\n` +
      `🎁  Bonuslarni tekshirish\n` +
      `👤  Kartangizni ochish\n\n` +
      `Quyidagi tugmalardan birini tanlang 👇`);
  const keyboard = clientKeyboardFor(lang, club.club_id);
  const items = lang === "uz"
    ? ["🎮 <b>Bo'sh joylar</b> — hozir egallash mumkin bo'lganlari",
      "📅 <b>Bron</b> — kerakli vaqtga joy",
      "⚪ <b>Raqib</b> — kim bilan o'ynashni topish",
      "🎬 <b>Zarbalarim</b> — kameradan o'yiningiz videosi",
      "🎁 <b>Bonuslar</b> — keshbek, daraja va sovg'alar"]
    : ["🎮 <b>Свободные столы</b> — что можно занять прямо сейчас",
      "📅 <b>Бронь</b> — стол на нужное время",
      "⚪ <b>Соперник</b> — найти, с кем сыграть",
      "🎬 <b>Мои удары</b> — видео вашей игры с камеры",
      "🎁 <b>Бонусы</b> — кешбэк, уровень и подарки"];
  const rich =
    (isHttpUrl(club.bot_welcome_photo_url) ? `<figure><img src="${escAttr(club.bot_welcome_photo_url)}"/></figure>` : "") +
    `<h1>✨ ${esc(club.club_name)}</h1>` +
    `<p>👋 ${L(lang, "Привет", "Salom")}, <b>${esc(firstName)}</b>!</p>` +
    `<ul>${items.map((i) => `<li>${i}</li>`).join("")}</ul>` +
    richButtons(
      [{ text: clientLabel("tables", lang), data: "wb:tables", style: "success" },
        { text: clientLabel("book", lang), data: "wb:book", style: "primary" }],
      [{ text: clientLabel("bonus", lang), data: "wb:bonus" }, { text: clientLabel("clip", lang), data: "wb:clip" }],
      ...(yearButtonOn() ? [[{ text: clientLabel("year", lang), data: "wb:year", style: "success" as const }]] : []),
    ) +
    `<footer>${L(lang, "Всё то же — на клавиатуре ниже 👇", "Hammasi — quyidagi tugmalarda 👇")}</footer>`;
  await sendRich(token, chatId, rich, text, { reply_markup: keyboard });
}

async function handleText(
  sb: SupabaseClient, club: Club, token: string, chatId: number, tgId: number, role: string, text: string,
  lang: Lang, firstName: string, replyTo: any = null, isEdit = false,
) {
  if (/^\/year(@\w+)?$/.test(text)) return void await clientYear(sb, club, token, chatId, tgId, lang);
  if (text.startsWith("/start") || text === "/menu") {
    // Clearing pending state doesn't affect the menu reply -- run it
    // alongside instead of making the user wait an extra round trip.
    const cleared = setPending(sb, club.club_id, tgId, null);
    const referral = text.match(/^\/start(?:@\w+)?\s+ref_([0-9a-f-]{36})$/i);
    if (referral && role !== "ADMIN") {
      const { data: claimed } = await sb.rpc("bot_claim_referral", {
        p_club_id: club.club_id,
        p_tg_id: tgId,
        p_referrer_card: referral[1],
      });
      if (claimed?.ok) {
        await send(token, chatId, L(lang,
          "✅ Приглашение принято. Создайте клубную карту и покажите её на кассе после игры.",
          "✅ Taklif qabul qilindi. Klub kartasini yarating va o'yindan so'ng kassada ko'rsating."));
      }
    }
    await Promise.all([cleared, showMenu(sb, club, token, chatId, role, lang, firstName)]);
    return;
  }

  // An edited message was already handled (and, in the chat, already sent)
  // in its original form -- never send it a second time.
  if (isEdit) return;

  const replyTarget = chatTargetOfReply(replyTo);
  if (replyTarget?.kind === "admin" && role === "ADMIN") {
    const customer = await chatCustomerById(sb, club.club_id, replyTarget.customerId);
    if (customer) return void await adminChatSend(sb, club, token, chatId, tgId, customer, text);
  }
  if (replyTarget?.kind === "match") {
    return void await matchSend(sb, club, token, chatId, tgId, lang, replyTarget.matchId, text);
  }
  if (replyTarget?.kind === "client") {
    const customer = await chatCustomerByTg(sb, club.club_id, tgId);
    if (customer) return void await clientChatSend(sb, club, token, chatId, tgId, customer, text, lang);
  }

  if (role === "ADMIN") {
    switch (text) {
      case ADMIN.hall: return void await adminHall(sb, club, token, chatId);
      case ADMIN.bookings: return void await adminBookings(sb, club, token, chatId);
      case ADMIN.top: return void await adminTop(sb, club, token, chatId);
      case ADMIN.stats: return void await adminStats(sb, club, token, chatId);
      case ADMIN.broadcast: return void await startBroadcast(sb, club, token, chatId, tgId);
      case ADMIN.gift: return void await startGift(sb, club, token, chatId, tgId);
      case ADMIN.ideas: return void await adminIdeas(sb, club, token, chatId);
    }
  }

  const clientAction = clientActionFor(text);
  if (clientAction) {
    switch (clientAction) {
      case "tables": return void await clientTables(sb, club, token, chatId, lang);
      case "bonus": return void await clientBonus(sb, club, token, chatId, tgId, lang);
      case "book": return void await clientStartBooking(sb, club, token, chatId, tgId, lang);
      case "invite": return void await clientReferral(sb, club, token, chatId, tgId, lang);
      case "lang": return void await showLangPicker(token, chatId, lang);
      case "rival": return void await showMatchBoard(sb, club, token, chatId, tgId, lang);
      case "clip": return void await clientClipStart(sb, club, token, chatId, tgId, lang);
      case "year": return void await clientYear(sb, club, token, chatId, tgId, lang);
      case "me": {
        const { data } = await sb.rpc("bot_player_card", { p_club_id: club.club_id, p_tg_id: tgId });
        if (!data?.ok) {
          return void await send(
            token, chatId,
            L(lang, "Отправьте номер, чтобы завести карточку.", "Karta ochish uchun raqamingizni yuboring."),
            { reply_markup: contactKeyboardFor(lang) },
          );
        }
        const caption =
          `👤 <b>${data.name}</b>\n${DIVIDER}\n` +
          `📞 ${L(lang, "Телефон", "Telefon")}: ${data.phone ?? "—"}\n` +
          `🏅 ${L(lang, "Статус", "Holat")}: <b>${data.tier}</b>\n` +
          `📅 ${L(lang, "Визитов", "Tashriflar")}: ${data.visits ?? 0}`;
        if (data.id) {
          const png = await (await imaging()).renderPlayerCard({
            clubName: club.club_name,
            customerName: String(data.name ?? ""),
            levelLabel: String(data.tier ?? ""),
            balance: Number(data.bonus_points ?? 0),
            discountPct: Number(data.discount_percent ?? 0) > 0 ? Number(data.discount_percent) : null,
            qrValue: `CARD:${data.card_token}`,
            lang,
          });
          const cur = esc(club.currency_suffix);
          const row = (k: string, v: string) => `<tr><td>${k}</td><td align="right">${v}</td></tr>`;
          const info = [
            row(`📞 ${L(lang, "Телефон", "Telefon")}`, esc(data.phone ?? "—")),
            row(`🏅 ${L(lang, "Уровень", "Daraja")}`, `<b>${esc(data.tier)}</b>`),
            ...(Number(data.discount_percent ?? 0) > 0 ? [row(`🏷 ${L(lang, "Скидка", "Chegirma")}`, `${data.discount_percent}%`)] : []),
            row(`🪙 ${L(lang, "Бонусы", "Bonuslar")}`, `<b>${money(Number(data.bonus_points ?? 0))}</b>`),
            ...(Number(data.balance ?? 0) > 0 ? [row(`💰 ${L(lang, "На счету", "Hisobda")}`, `${money(Number(data.balance))} ${cur}`)] : []),
            ...(Number(data.debt ?? 0) > 0 ? [row(`📄 ${L(lang, "Долг", "Qarz")}`, `${money(Number(data.debt))} ${cur}`)] : []),
            row(`📅 ${L(lang, "Визитов", "Tashriflar")}`, String(data.visits ?? 0)),
          ].join("");
          const rich =
            `<figure><img src="tg://photo?id=card"/></figure>` +
            `<h2>👤 ${esc(data.name)}</h2>` +
            `<table bordered striped>${info}</table>` +
            `<blockquote>📲 ${L(lang,
              "Покажите QR-код на карточке кассиру — бонусы и скидка начислятся сами.",
              "Kartadagi QR-kodni kassirga ko'rsating — bonus va chegirma o'zi hisoblanadi.")}</blockquote>` +
            richButtons([
              { text: clientLabel("bonus", lang), data: "wb:bonus", style: "success" },
              { text: clientLabel("invite", lang), data: "wb:invite" },
            ]);
          await sendRichWithPhoto(token, chatId, rich, "card", png,
            () => sendPhotoBytes(token, chatId, png, { caption, reply_markup: clientKeyboardFor(lang) }),
            { reply_markup: clientKeyboardFor(lang) });
          return;
        }
        await send(token, chatId, caption, { reply_markup: clientKeyboardFor(lang) });
        return;
      }
    }
  }

  const pending = await getPending(sb, club.club_id, tgId);

  if (pending?.action === "rate_comment") {
    await setPending(sb, club.club_id, tgId, null);
    await sb.rpc("bot_rate_comment", {
      p_club_id: club.club_id, p_tg_id: tgId, p_order_id: String(pending.payload?.order_id ?? ""), p_comment: text,
    });
    await send(token, chatId, L(lang, "Спасибо! Передали владельцу клуба 🙏", "Rahmat! Klub egasiga yetkazdik 🙏"), {
      reply_markup: clientKeyboardFor(lang, club.club_id),
    });
    return;
  }

  if (pending?.action === "book_time") {
    const m = text.match(/^(\d{1,2})[:. ](\d{2})$/);
    if (!m) {
      return void await send(token, chatId, L(lang, "Напишите время в формате 18:30", "Vaqtni 18:30 formatida yozing"), {
        reply_markup: clientKeyboardFor(lang),
      });
    }
    await finishBooking(sb, club, token, chatId, tgId, pending.payload.resource_id, Number(m[1]), Number(m[2]), lang);
    return;
  }

  // relay_admin / relay_client are the older per-booking message buttons
  // (radm:/rcli:) -- they now go through the same chat thread, with the
  // booking as context, so the Mini App shows them too.
  if (pending?.action === "clip_time") {
    const moment = parseClipMoment(
      text, new Date(), todayInZone(club.timezone),
      (y, mo, d, hh, mm) => zonedTimeToUtc(y, mo, d, hh, mm, club.timezone),
      pending.payload?.date && typeof pending.payload.date.y === "number" ? pending.payload.date : undefined,
    );
    if (!moment) {
      return void await send(token, chatId, L(lang,
        "Напишите время так: 21:47.",
        "Vaqtni shunday yozing: 21:47."), {
        reply_markup: { force_reply: true, input_field_placeholder: "21:47" },
      });
    }
    return void await requestClip(sb, club, token, chatId, tgId, String(pending.payload?.resource_id ?? ""), moment, lang);
  }

  if (pending?.action === "poll_idea") {
    await setPending(sb, club.club_id, tgId, null);
    const { data: saved, error: ideaError } = await sb.rpc("bot_poll_idea", {
      p_club_id: club.club_id, p_tg_id: tgId, p_poll_id: String(pending.payload?.poll_id ?? ""), p_text: text,
    });
    if (ideaError) console.error("poll idea", ideaError);
    const reply = ideaError
      ? L(lang, "Не получилось записать — попробуйте ещё раз.", "Yozib bo'lmadi — yana urinib ko'ring.")
      : saved?.ok
        ? L(lang,
            "Спасибо! Записали 🙌 Есть ещё идея — нажмите «Написать идею» под сообщением выше ещё раз.",
            "Rahmat! Yozib oldik 🙌 Yana g'oya bo'lsa — yuqoridagi xabarda «G'oya yozish» tugmasini yana bosing.")
        : saved?.reason === "LIMIT"
          ? L(lang, "Вы уже прислали много идей — спасибо! 🙏", "Siz allaqachon ko'p g'oya yubordingiz — rahmat! 🙏")
          : L(lang, "Этот опрос уже закрыт.", "Bu so'rovnoma yopilgan.");
    await send(token, chatId, reply, { reply_markup: clientKeyboardFor(lang, club.club_id) });
    return;
  }

  if (pending?.action === "match_reply") {
    await setPending(sb, club.club_id, tgId, null);
    await matchSend(sb, club, token, chatId, tgId, lang, String(pending.payload?.match_id ?? ""), text);
    return;
  }

  if (pending?.action === "relay_admin" || pending?.action === "chat_client") {
    await setPending(sb, club.club_id, tgId, null);
    const customer = await chatCustomerByTg(sb, club.club_id, tgId);
    if (!customer) {
      await send(token, chatId, L(lang,
        "Чтобы написать клубу, сначала отправьте свой номер.",
        "Klubga yozish uchun avval raqamingizni yuboring."), { reply_markup: contactKeyboardFor(lang) });
      return;
    }
    const ctx = pending.action === "relay_admin"
      ? await reservationContext(sb, club.club_id, String(pending.payload?.reservation_id ?? ""))
      : null;
    await clientChatSend(sb, club, token, chatId, tgId, customer, text, lang, ctx);
    return;
  }

  if (pending?.action === "relay_client" || pending?.action === "chat_reply") {
    await setPending(sb, club.club_id, tgId, null);
    const ctx = pending.action === "relay_client"
      ? await reservationContext(sb, club.club_id, String(pending.payload?.reservation_id ?? ""))
      : null;
    const customerId = ctx?.customerId ?? String(pending.payload?.customer_id ?? "");
    const customer = customerId ? await chatCustomerById(sb, club.club_id, customerId) : null;
    if (!customer) {
      await send(token, chatId, "Клиент не найден.", { reply_markup: adminKeyboard });
      return;
    }
    await adminChatSend(sb, club, token, chatId, tgId, customer, text, ctx);
    return;
  }

  if (/^[A-Z0-9]{8}$/i.test(text)) {
    const { data: ok } = await sb.rpc("bot_redeem_staff_invite", {
      p_club_id: club.club_id,
      p_tg_id: tgId,
      p_chat_id: chatId,
      p_code: text,
    });
    if (ok === true) {
      userCache.delete(userKey(club.club_id, tgId));
      return void await send(token, chatId, "✅ Доступ администратора открыт.", { reply_markup: adminKeyboard });
    }
  }

  // Anything else a client types is a message to the club -- the natural
  // thing to do in a chat -- rather than bouncing them back to the menu.
  if (role !== "ADMIN" && !text.startsWith("/")) {
    const customer = await chatCustomerByTg(sb, club.club_id, tgId);
    if (customer) return void await clientChatSend(sb, club, token, chatId, tgId, customer, text, lang);
  }

  await showMenu(sb, club, token, chatId, role, lang, firstName);
}

type ReservationCtx = NonNullable<Awaited<ReturnType<typeof reservationContext>>>;

async function clientChatSend(
  sb: SupabaseClient, club: Club, token: string, chatId: number, tgId: number, customer: ChatCustomer,
  text: string, lang: Lang, ctx: ReservationCtx | null = null,
) {
  const context = ctx ? `Бронь: ${ctx.resourceName} · ${dayLabel(ctx.startsAt, club.timezone)}` : "";
  const ok = await postClientMessage(sb, club, token, customer, tgId, text, ctx?.id ?? null, context);
  await send(token, chatId, ok
    ? L(lang, "✅ Отправлено в клуб — ответ придёт сюда.", "✅ Klubga yuborildi — javob shu yerga keladi.")
    : L(lang, "⚠️ Не удалось отправить, попробуйте ещё раз.", "⚠️ Yuborib bo'lmadi, qayta urinib ko'ring."),
  { reply_markup: clientKeyboardFor(lang, club.club_id) });
}

async function adminChatSend(
  sb: SupabaseClient, club: Club, token: string, chatId: number, tgId: number, customer: ChatCustomer,
  text: string, ctx: ReservationCtx | null = null,
) {
  const context = ctx ? `Бронь: ${ctx.resourceName} · ${dayLabel(ctx.startsAt, club.timezone)}` : "";
  const result = await postAdminMessage(sb, club, token, customer, tgId, text, ctx?.id ?? null, context);
  const who = customer.full_name ? ` — ${esc(customer.full_name)}` : "";
  const reply = !result.ok
    ? "⚠️ Не удалось отправить, попробуйте ещё раз."
    : result.delivered
      ? `✅ Отправлено${who}.`
      : `✅ Сохранено в чате${who}. У клиента нет Telegram — увидит в приложении.`;
  await send(token, chatId, reply, { reply_markup: adminKeyboard });
}

// --- HTTP wiring -------------------------------------------------------------
// Replaces Deno.serve: a persistent Express server instead of a per-request
// serverless invocation. Route shape mirrors the old Edge Function URL
// (/club-bot?s=<secret>) so existing per-club webhook_secret values and the
// Windows app's webhook-registration code don't need to change -- only the
// base URL Telegram's setWebhook points at changes on cutover.

const app = express();
app.use(express.json({ limit: "2mb" }));
// A malformed body must fall back to "bad request", same as the old
// req.json().catch(...) -- without this handler express.json's parse
// failure would reach Express's default error page instead.
app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err?.type === "entity.parse.failed") return res.status(400).send("bad request");
  next(err);
});

app.use((req, res, next) => {
  if (req.method !== "POST") return next();
  const started = Date.now();
  res.on("finish", () => console.log(`[timing] ${req.path} ${Date.now() - started}ms`));
  next();
});

app.get("/club-bot", (_req, res) => res.send("ok"));
app.get("/", (_req, res) => res.send("ok"));

app.post("/club-bot", async (req, res) => {
  const secret = String(req.query.s ?? "");
  if (!secret) return res.status(403).send("forbidden");

  const club = await clubBySecret(sb, secret);
  if (!club?.ok) return res.status(403).send("forbidden");
  const c = club as Club;
  const token = c.bot_token;
  const update: Record<string, any> = req.body ?? {};
  await clipTables(sb, c.club_id);

  try {
    const msg = update.message ?? update.edited_message;
    const cb = update.callback_query;
    const tgId: number | undefined = msg?.from?.id ?? cb?.from?.id;
    const chatId: number | undefined = msg?.chat?.id ?? cb?.message?.chat?.id;
    if (!tgId || !chatId) return res.send("ok");

    const name = [msg?.from?.first_name, msg?.from?.last_name].filter(Boolean).join(" ");
    // Stops the button's loading spinner right away instead of after the
    // DB work below.
    if (cb) void tg(token, "answerCallbackQuery", { callback_query_id: cb.id }).catch(() => undefined);

    const cacheKey = userKey(c.club_id, tgId);
    let ctx = userCache.get(cacheKey);
    if (!ctx || ctx.expiresAt <= Date.now()) {
      const [lang, roleRpc, termsRow] = await Promise.all([
        getLang(sb, tgId),
        sb.rpc("bot_role_for", {
          p_club_id: c.club_id,
          p_tg_id: tgId,
          p_chat_id: chatId,
          p_name: name || null,
          p_username: msg?.from?.username ?? null,
        }),
        sb.from("club_bot_users").select("terms_accepted_at")
          .eq("club_id", c.club_id).eq("telegram_id", tgId).maybeSingle(),
      ]);
      ctx = {
        lang,
        role: String(roleRpc.data ?? "CLIENT"),
        termsAccepted: Boolean((termsRow as any)?.data?.terms_accepted_at),
        expiresAt: Date.now() + USER_TTL,
      };
      // Not-yet-accepted clients are never cached: they may accept in the
      // Mini App, and the bot must notice that on their very next tap.
      if (ctx.role !== "CLIENT" || ctx.termsAccepted) userCache.set(cacheKey, ctx);
      else userCache.delete(cacheKey);
    }
    const lang = ctx.lang;
    const firstName = (msg?.from?.first_name ?? cb?.from?.first_name ?? "").trim() || L(lang, "друг", "do'stim");
    const userRole = ctx.role;

    // Mandatory for clients (the consumer-facing side); staff opening their
    // own admin bot never see a customer terms prompt.
    if (userRole === "CLIENT") {
      const cbData = cb ? String(cb.data ?? "") : "";
      if (!ctx.termsAccepted) {
        if (cbData === "terms:accept") {
          await sb.from("club_bot_users").update({ terms_accepted_at: new Date().toISOString() })
            .eq("club_id", c.club_id).eq("telegram_id", tgId);
          userCache.set(cacheKey, { ...ctx, termsAccepted: true, expiresAt: Date.now() + USER_TTL });
          if (cb?.message?.message_id) {
            void tg(token, "deleteMessage", { chat_id: chatId, message_id: cb.message.message_id });
          }
          await showMenu(sb, c, token, chatId, userRole, lang, firstName);
          return res.send("ok");
        }
        await sendTermsPrompt(token, chatId, lang, cbData === "terms:decline");
        return res.send("ok");
      }
    }

    if (msg?.contact) {
      await sb.rpc("bot_link_player", {
        p_club_id: c.club_id,
        p_tg_id: tgId,
        p_name: [msg.contact.first_name, msg.contact.last_name].filter(Boolean).join(" ") || name,
        p_phone: msg.contact.phone_number,
        p_username: msg?.from?.username ?? null,
      });
      const pending = await getPending(sb, c.club_id, tgId);
      await setPending(sb, c.club_id, tgId, null);
      await send(
        token, chatId,
        L(lang,
          "✅ Спасибо! Карточка создана — бонусы копятся с каждого визита.",
          "✅ Rahmat! Karta ochildi — har tashrifda bonus to'planadi."),
        { reply_markup: menuFor(userRole, lang), ...(chatId > 0 ? { message_effect_id: EFFECT_PARTY } : {}) },
      );
      if (pending?.payload?.next === "book") {
        await clientStartBooking(sb, c, token, chatId, tgId, lang);
      }
      return res.send("ok");
    }

    if (cb) {
      const data = String(cb.data ?? "");

      if (userRole === "ADMIN" && (data === "bc:go" || data === "bc:cancel")) {
        const pending = await getPending(sb, c.club_id, tgId);
        // cleared first: a second tap on the button finds nothing to send
        await setPending(sb, c.club_id, tgId, null);
        if (data === "bc:cancel") {
          await send(token, chatId, "Рассылка отменена.", { reply_markup: adminKeyboard });
          return res.send("ok");
        }
        if (pending?.action !== "broadcast_confirm") {
          await send(token, chatId, "Нет сообщения для рассылки — нажмите «📣 Рассылка» ещё раз.", { reply_markup: adminKeyboard });
          return res.send("ok");
        }
        await send(token, chatId, "⏳ Рассылка началась — пришлю итог, когда закончу.", { reply_markup: adminKeyboard });
        // The process stays up: answer Telegram now, send in the background.
        background(runBroadcast(sb, c, token, chatId, Number(pending.payload.from_chat), Number(pending.payload.message_id))
          .catch((e) => console.error("broadcast", e)));
        return res.send("ok");
      }

      if (userRole === "ADMIN" && (data === "gift:go" || data === "gift:cancel")) {
        const pending = await getPending(sb, c.club_id, tgId);
        // cleared first: a second tap finds nothing to credit
        await setPending(sb, c.club_id, tgId, null);
        if (data === "gift:cancel") {
          await send(token, chatId, "Бонус отменён — ничего не начислено.", { reply_markup: adminKeyboard });
          return res.send("ok");
        }
        if (pending?.action !== "gift_confirm") {
          await send(token, chatId, "Нет подготовленного бонуса — нажмите «🎁 Бонус всем» ещё раз.", { reply_markup: adminKeyboard });
          return res.send("ok");
        }
        const p = pending.payload ?? {};
        background(runGift(sb, c, token, chatId, tgId, Number(p.amount), String(p.message ?? ""), String(p.request_id ?? ""))
          .catch(async (e) => {
            console.error("gift", e);
            await send(token, chatId, "⚠️ Не удалось начислить бонус — попробуйте ещё раз.", { reply_markup: adminKeyboard });
          }));
        return res.send("ok");
      }

      if (data.startsWith("disc:")) {
        const { data: claim, error: claimError } = await sb.rpc("bot_discount_claim", {
          p_club_id: c.club_id, p_tg_id: tgId, p_campaign_id: data.slice(5),
        });
        if (claimError) console.error("discount claim", claimError);
        await send(token, chatId, claimError ? L(lang, "Не получилось — попробуйте ещё раз.", "Bo'lmadi — yana urinib ko'ring.") : discountReply(claim, lang), {
          reply_markup: menuFor(userRole, lang),
        });
        return res.send("ok");
      }

      if (data.startsWith("poll:")) {
        // "✍️ Написать идею": the next text message of this client is his idea
        await setPending(sb, c.club_id, tgId, "poll_idea", { poll_id: data.slice(5) });
        await send(token, chatId, L(lang,
          "✍️ Напишите, какие функции вы хотели бы видеть в боте и клубе — своими словами, хоть парой слов.",
          "✍️ Bot va klubda qanday imkoniyatlarni ko'rishni xohlaysiz — o'z so'zlaringiz bilan, hatto ikki so'z bilan ham yozing."), {
          reply_markup: { force_reply: true, input_field_placeholder: L(lang, "Ваша идея…", "G'oyangiz…") },
        });
        return res.send("ok");
      }

      if (data.startsWith("clip:")) {
        if (data === "clip:x") {
          await setPending(sb, c.club_id, tgId, null);
          return res.send("ok");
        }
        const unavailable = () => sendClassic(token, chatId, L(lang, "Эта функция сейчас недоступна.", "Bu imkoniyat hozir mavjud emas."), {
          reply_markup: clientKeyboardFor(lang, c.club_id),
        });
        // "⚡ N min ago": the last whole minute that far back.
        if (data.startsWith("clip:a:")) {
          const [, , ago, tableId] = data.split(":");
          const table = (await clipTables(sb, c.club_id)).find((t) => t.id === tableId);
          const minutes = Number(ago);
          if (!table || !(minutes >= 1 && minutes <= 60)) return void (await unavailable(), res.send("ok"));
          const moment = new Date(Math.floor((Date.now() - minutes * 60_000) / 60_000) * 60_000);
          await requestClip(sb, c, token, chatId, tgId, table.id, moment, lang);
          return res.send("ok");
        }
        if (data.startsWith("clip:h:")) {
          const [, , when, hh, tableId] = data.split(":");
          const table = (await clipTables(sb, c.club_id)).find((t) => t.id === tableId);
          const day = clipDayOk(c, when);
          const hour = Number(hh);
          if (!table || !day || !(hour >= 0 && hour <= 23)) return void (await unavailable(), res.send("ok"));
          const now = Date.now();
          const minutes = Array.from({ length: 60 }, (_, m) => m).filter((m) => {
            const t = zonedTimeToUtc(day.y, day.mo, day.d, hour, m, c.timezone).getTime();
            return t <= now - 60_000 && t > now - 86_400_000;
          });
          if (!minutes.length) {
            await sendClassic(token, chatId, clipReply("TOO_FRESH", false, lang), { reply_markup: clientKeyboardFor(lang, c.club_id) });
            return res.send("ok");
          }
          await send(token, chatId, L(lang,
            `🎬 <b>${esc(table.name)} · ${pad(day.d)}.${pad(day.mo)} · ${hh}:__</b>\n\nВыберите минуту удара 👇`,
            `🎬 <b>${esc(table.name)} · ${pad(day.d)}.${pad(day.mo)} · ${hh}:__</b>\n\nZarba daqiqasini tanlang 👇`), {
            reply_markup: { inline_keyboard: [
              ...chunk(minutes.map((m) => ({ text: `${hh}:${pad(m)}`, callback_data: `clip:m:${when}:${hh}${pad(m)}:${table.id}` })), 5),
              [{ text: L(lang, "◂ Другой час", "◂ Boshqa soat"), callback_data: `clip:d:${when}:${table.id}` }],
            ] },
          });
          return res.send("ok");
        }
        if (data.startsWith("clip:m:")) {
          const [, , when, hhmmRaw, tableId] = data.split(":");
          const table = (await clipTables(sb, c.club_id)).find((t) => t.id === tableId);
          const day = clipDayOk(c, when);
          const hour = Number(hhmmRaw?.slice(0, 2));
          const minute = Number(hhmmRaw?.slice(2, 4));
          if (!table || !day || !(hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59)) return void (await unavailable(), res.send("ok"));
          await requestClip(sb, c, token, chatId, tgId, table.id, zonedTimeToUtc(day.y, day.mo, day.d, hour, minute, c.timezone), lang);
          return res.send("ok");
        }
        if (data.startsWith("clip:d:")) {
          const [, kind, when, tableId] = data.split(":");
          const table = (await clipTables(sb, c.club_id)).find((t) => t.id === tableId);
          const t0 = todayInZone(c.timezone);
          if (!table) {
            await send(token, chatId, L(lang, "Эта функция сейчас недоступна.", "Bu imkoniyat hozir mavjud emas."), {
              reply_markup: clientKeyboardFor(lang, c.club_id),
            });
            return res.send("ok");
          }
          const [yy, mm, dd] = when.split("-").map(Number);
          const chosen = Date.UTC(yy, mm - 1, dd);
          const today = Date.UTC(t0.y, t0.mo - 1, t0.d);
          if (!(yy && mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) || chosen > today || chosen < today - 86_400_000) {
            return res.send("ok");
          }
          const label = `${pad(dd)}.${pad(mm)}.${yy}`;
          // Typing "21:47" keeps working; the buttons just save the typing.
          await setPending(sb, c.club_id, tgId, "clip_time", { resource_id: table.id, table: table.name, date: { y: yy, mo: mm, d: dd } });
          const now = Date.now();
          const hours = Array.from({ length: 24 }, (_, h) => h).filter((h) => {
            const start = zonedTimeToUtc(yy, mm, dd, h, 0, c.timezone).getTime();
            return start < now - 60_000 && start + 3_600_000 > now - 86_400_000;
          });
          if (!hours.length) {
            await sendClassic(token, chatId, clipReply("TOO_OLD", false, lang), { reply_markup: clientKeyboardFor(lang, c.club_id) });
            return res.send("ok");
          }
          await send(token, chatId, L(lang,
            `🎬 <b>${esc(table.name)} · ${label}</b>\n\nВыберите час удара 👇\nМожно и написать время, например <b>21:47</b>.`,
            `🎬 <b>${esc(table.name)} · ${label}</b>\n\nZarba soatini tanlang 👇\nVaqtni yozish ham mumkin, masalan <b>21:47</b>.`), {
            reply_markup: { inline_keyboard: chunk(hours.map((h) => ({
              text: `🕒 ${pad(h)}:00`,
              callback_data: `clip:h:${when}:${pad(h)}:${table.id}`,
            })), 4) },
          });
          return res.send("ok");
        }
        const picked = (await clipTables(sb, c.club_id)).find((t) => t.id === data.slice(7));
        if (!picked) {
          await send(token, chatId, L(lang, "Эта функция сейчас недоступна.", "Bu imkoniyat hozir mavjud emas."), {
            reply_markup: clientKeyboardFor(lang, c.club_id),
          });
          return res.send("ok");
        }
        const t0 = todayInZone(c.timezone);
        await send(token, chatId, L(lang,
          `🎬 <b>${esc(picked.name)}</b>\n\n⚡ Удар был только что? Нажмите, сколько минут назад.\n📅 Или выберите день — потом час и минуту. Запись хранится 24 часа.`,
          `🎬 <b>${esc(picked.name)}</b>\n\n⚡ Zarba hozirgina bo'ldimi? Necha daqiqa oldin bo'lganini bosing.\n📅 Yoki kunni tanlang — keyin soat va daqiqani. Yozuv 24 soat saqlanadi.`), {
          reply_markup: { inline_keyboard: [...chunk([1, 3, 5, 10].map((k) => ({
            text: L(lang, `⚡ ${k} мин назад`, `⚡ ${k} daq oldin`),
            callback_data: `clip:a:${k}:${picked.id}`,
            ...(k === 1 ? { style: "primary" } : {}),
          })), 2), [0, 1].map((back) => {
            const d = new Date(Date.UTC(t0.y, t0.mo - 1, t0.d - back));
            const label = `${back === 0 ? L(lang, "Сегодня", "Bugun") : L(lang, "Вчера", "Kecha")} · ${pad(d.getUTCDate())}.${pad(d.getUTCMonth() + 1)}`;
            return { text: label, callback_data: `clip:d:${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}:${picked.id}` };
          })] },
        });
        return res.send("ok");
      }

      if (data === "noop") return res.send("ok");

      if (data.startsWith("rate:")) {
        const [, orderId, value] = data.split(":");
        const rating = Number(value);
        const { data: rated } = await sb.rpc("bot_rate_order", {
          p_club_id: c.club_id, p_tg_id: tgId, p_order_id: orderId, p_rating: rating,
        });
        if (!rated?.ok) return res.send("ok");
        if (cb.message?.message_id) {
          void tg(token, "editMessageReplyMarkup", {
            chat_id: chatId,
            message_id: cb.message.message_id,
            reply_markup: { inline_keyboard: [[{ text: "⭐".repeat(rating), callback_data: "noop" }]] },
          }).catch(() => undefined);
        }
        if (rating <= 3) {
          await setPending(sb, c.club_id, tgId, "rate_comment", { order_id: orderId });
          await send(token, chatId, L(lang,
            "Спасибо за оценку. Что нам улучшить? Напишите одним сообщением — владелец клуба прочитает лично.",
            "Baho uchun rahmat. Nimani yaxshilashimiz kerak? Bitta xabar bilan yozing — klub egasi shaxsan o'qiydi."));
        } else {
          await send(token, chatId, L(lang, "Спасибо за оценку! Ждём вас снова ⚪", "Baho uchun rahmat! Sizni yana kutamiz ⚪"));
        }
        return res.send("ok");
      }

      if (data === "wb:tables") {
        await clientTables(sb, c, token, chatId, lang);
        return res.send("ok");
      }
      if (data === "wb:book") {
        await clientStartBooking(sb, c, token, chatId, tgId, lang);
        return res.send("ok");
      }
      // Buttons inside rich messages: same as tapping that keyboard button.
      if (/^wb:(bonus|me|clip|rival|invite|year)$/.test(data)) {
        const label = clientLabel(data.slice(3) as ClientAction, lang);
        await handleText(sb, c, token, chatId, tgId, userRole, label, lang, firstName);
        return res.send("ok");
      }

      if (data === "setlang:ru" || data === "setlang:uz") {
        const newLang = data.slice(8) as Lang;
        await setLang(sb, tgId, newLang);
        patchUserCache(c.club_id, tgId, { lang: newLang });
        await showMenu(sb, c, token, chatId, userRole, newLang, firstName);
        return res.send("ok");
      }

      if (data.startsWith("bk:")) {
        await askBookingTime(sb, c, token, chatId, tgId, data.slice(3), lang);
        return res.send("ok");
      }
      if (data.startsWith("busy:")) {
        const [, resourceId, family] = data.split(":");
        await askBusyChoice(sb, c, token, chatId, resourceId, family ?? "", lang);
        return res.send("ok");
      }
      if (data.startsWith("wait:")) {
        await joinWaitlist(sb, c, token, chatId, tgId, data.slice(5), lang);
        return res.send("ok");
      }
      if (data.startsWith("bt:")) {
        const val = data.slice(3);
        if (val === "custom") {
          await send(token, chatId, L(lang, "Напишите время в формате 18:30", "Vaqtni 18:30 formatida yozing"));
          return res.send("ok");
        }
        const [hh, mm] = val.split(":").map(Number);
        const pending = await getPending(sb, c.club_id, tgId);
        const resourceId = (pending?.payload as Record<string, string>)?.resource_id;
        if (!resourceId) {
          await send(token, chatId, L(lang, "Начните заново — выберите стол.", "Qaytadan boshlang — joyni tanlang."), {
            reply_markup: clientKeyboardFor(lang),
          });
          return res.send("ok");
        }
        await finishBooking(sb, c, token, chatId, tgId, resourceId, hh, mm, lang);
        return res.send("ok");
      }

      if (userRole === "ADMIN" && data.startsWith("bpick:")) {
        await adminBookingDetail(sb, c, token, chatId, data.slice(6));
        return res.send("ok");
      }

      if (userRole === "ADMIN" && data.startsWith("rep:")) {
        const action = data.slice(4);
        const t = todayInZone(c.timezone);
        // "today"/"yesterday" are the pre-shift buttons still sitting in old chats.
        if (action === "cur" || action === "today") await showCurrentShiftReport(sb, c, token, chatId);
        else if (action === "prev" || action === "yesterday") await showPreviousShiftReport(sb, c, token, chatId);
        else if (action === "list") await showShiftList(sb, c, token, chatId);
        else if (action === "cal") {
          await send(token, chatId, "Выберите день:", { reply_markup: buildCalendar(t.y, t.mo) });
        } else if (action === "topprod") await showTopProducts(sb, c, token, chatId);
        else if (action === "menu") await showReportMenu(token, chatId);
        return res.send("ok");
      }
      if (userRole === "ADMIN" && data.startsWith("calnav:")) {
        const [y, mo] = data.slice(7).split("-").map(Number);
        await send(token, chatId, "Выберите день:", { reply_markup: buildCalendar(y, mo) });
        return res.send("ok");
      }
      if (userRole === "ADMIN" && data.startsWith("calday:")) {
        const [y, mo, d] = data.slice(7).split("-").map(Number);
        await showShiftsForDay(sb, c, token, chatId, y, mo, d);
        return res.send("ok");
      }
      if (userRole === "ADMIN" && (data.startsWith("shift:") || data.startsWith("shxls:"))) {
        const shift = await shiftById(sb, c.club_id, data.slice(6));
        if (!shift) {
          await send(token, chatId, "Смена не найдена.", { reply_markup: adminKeyboard });
        } else if (data.startsWith("shift:")) {
          await showShiftReport(sb, c, token, chatId, shift);
        } else {
          await sendShiftReportExcel(sb, c, token, chatId, shift);
        }
        return res.send("ok");
      }
      if (userRole === "ADMIN" && data.startsWith("repxls:")) {
        const [y, mo, d] = data.slice(7).split("-").map(Number);
        await sendDayReportExcel(sb, c, token, chatId, y, mo, d);
        return res.send("ok");
      }

      if (userRole === "ADMIN" && data.startsWith("rconf:")) {
        const id = data.slice(6);
        const ctx = await reservationContext(sb, c.club_id, id);
        if (!ctx) {
          await send(token, chatId, "Эта бронь не найдена.", { reply_markup: adminKeyboard });
          return res.send("ok");
        }
        await sb.from("reservations").update({ status: "confirmed" }).eq("id", id).eq("club_id", c.club_id);
        await send(
          token, chatId,
          `✅ Подтверждено: ${ctx.resourceName} · ${dayLabel(ctx.startsAt, c.timezone)}`,
          { reply_markup: adminKeyboard },
        );
        if (ctx.customerTgId) {
          await send(
            token, ctx.customerTgId,
            `<b>Бронь подтверждена</b>\n\n${ctx.resourceName} · ${dayLabel(ctx.startsAt, c.timezone)}\n\nЖдём вас!`,
          );
        }
        return res.send("ok");
      }
      if (data.startsWith("radm:")) {
        const ctx = await reservationContext(sb, c.club_id, data.slice(5));
        if (!ctx) {
          await send(token, chatId, L(lang, "Эта бронь не найдена.", "Bu bron topilmadi."), { reply_markup: clientKeyboardFor(lang) });
          return res.send("ok");
        }
        await setPending(sb, c.club_id, tgId, "relay_admin", { reservation_id: ctx.id });
        await send(token, chatId, L(lang, "Напишите сообщение — отправим администратору клуба.", "Xabar yozing — klub administratoriga yuboramiz."));
        return res.send("ok");
      }
      if (data.startsWith("cancelres:")) {
        const id = data.slice(10);
        const { data: r } = await sb
          .from("reservations")
          .select("id, resource_id, customer_id, customer_name, starts_at, status")
          .eq("id", id)
          .eq("club_id", c.club_id)
          .maybeSingle();
        if (!r) {
          await send(token, chatId, L(lang, "Эта бронь не найдена.", "Bu bron topilmadi."), { reply_markup: clientKeyboardFor(lang) });
          return res.send("ok");
        }
        let ownsIt = userRole === "ADMIN";
        if (!ownsIt && r.customer_id) {
          const { data: cust } = await sb.from("customers").select("telegram_id").eq("id", r.customer_id).maybeSingle();
          ownsIt = Number(cust?.telegram_id) === tgId;
        }
        if (!ownsIt) {
          await send(token, chatId, L(lang, "Это не ваша бронь.", "Bu sizning bronangiz emas."), { reply_markup: clientKeyboardFor(lang) });
          return res.send("ok");
        }
        if (r.status === "cancelled") {
          await send(token, chatId, L(lang, "Бронь уже отменена.", "Bron allaqachon bekor qilingan."), { reply_markup: clientKeyboardFor(lang) });
          return res.send("ok");
        }
        // Cancelling, telling the client, looking up the table name and the
        // admin chat list are all independent of each other -- run together.
        const [, , { data: resRow }, { data: chats }] = await Promise.all([
          sb.from("reservations").update({ status: "cancelled" }).eq("id", id),
          send(token, chatId, L(lang, "❌ Бронь отменена.", "❌ Bron bekor qilindi."), { reply_markup: clientKeyboardFor(lang) }),
          sb.from("resources").select("name").eq("id", r.resource_id).maybeSingle(),
          sb.rpc("bot_admin_chats", { p_club_id: c.club_id }),
        ]);
        await Promise.all(((chats ?? []) as number[]).map((admin) =>
          send(
            token, admin,
            `❌ <b>Клиент отменил бронь</b>\n${resRow?.name ?? "Стол"} · ${dayLabel(String(r.starts_at), c.timezone)}\n${r.customer_name ?? "Гость"}`,
          )
        ));
        return res.send("ok");
      }

      if (userRole === "ADMIN" && data.startsWith("chatreply:")) {
        const customer = await chatCustomerById(sb, c.club_id, data.slice(10));
        if (!customer) {
          await send(token, chatId, "Клиент не найден.", { reply_markup: adminKeyboard });
          return res.send("ok");
        }
        await setPending(sb, c.club_id, tgId, "chat_reply", { customer_id: customer.id });
        await send(
          token, chatId,
          `✍️ Ответ для <b>${esc(customer.full_name ?? "клиента")}</b> — напишите сообщение.`,
          { reply_markup: { force_reply: true, input_field_placeholder: "Ответ клиенту…" } },
        );
        return res.send("ok");
      }

      if (await handleMatchCallback(sb, c, token, chatId, tgId, lang, data)) return res.send("ok");

      if (data === "chatc") {
        const customer = await chatCustomerByTg(sb, c.club_id, tgId);
        if (!customer) {
          await send(token, chatId, L(lang,
            "Чтобы написать клубу, сначала отправьте свой номер.",
            "Klubga yozish uchun avval raqamingizni yuboring."), { reply_markup: contactKeyboardFor(lang) });
          return res.send("ok");
        }
        await setPending(sb, c.club_id, tgId, "chat_client");
        await send(
          token, chatId,
          L(lang, "✍️ Напишите сообщение клубу.", "✍️ Klubga xabar yozing."),
          { reply_markup: { force_reply: true, input_field_placeholder: L(lang, "Сообщение…", "Xabar…") } },
        );
        return res.send("ok");
      }

      if (userRole === "ADMIN" && data.startsWith("rcli:")) {
        const ctx = await reservationContext(sb, c.club_id, data.slice(5));
        if (!ctx) {
          await send(token, chatId, "Эта бронь не найдена.", { reply_markup: adminKeyboard });
          return res.send("ok");
        }
        if (!ctx.customerId) {
          await send(token, chatId, "Бронь без клубной карты — написать клиенту нельзя.", { reply_markup: adminKeyboard });
          return res.send("ok");
        }
        await setPending(sb, c.club_id, tgId, "relay_client", { reservation_id: ctx.id });
        await send(
          token, chatId,
          `✍️ Сообщение для ${esc(ctx.customerName ?? "клиента")} · ${esc(ctx.resourceName)} — напишите текст.`,
          { reply_markup: { force_reply: true, input_field_placeholder: "Сообщение клиенту…" } },
        );
        return res.send("ok");
      }

      return res.send("ok");
    }

    if (userRole === "ADMIN" && msg) {
      const raw = String(msg.text ?? "").trim();
      const pending = await getPending(sb, c.club_id, tgId);
      if (pending?.action === "broadcast_wait" || pending?.action === "broadcast_confirm") {
        if (raw.startsWith("/") || ADMIN_BUTTONS.includes(raw)) {
          // another button: the broadcast is dropped, the button works as usual
          await setPending(sb, c.club_id, tgId, null);
        } else if (pending.action === "broadcast_wait") {
          await broadcastPreview(sb, c, token, chatId, tgId, Number(msg.message_id));
          return res.send("ok");
        }
      }
      if (pending?.action === "gift_amount" || pending?.action === "gift_text" || pending?.action === "gift_confirm") {
        if (raw.startsWith("/") || ADMIN_BUTTONS.includes(raw)) {
          // another button: the gift is dropped, the button works as usual
          await setPending(sb, c.club_id, tgId, null);
        } else if (pending.action === "gift_amount") {
          await giftAmount(sb, c, token, chatId, tgId, raw);
          return res.send("ok");
        } else if (pending.action === "gift_text") {
          await giftPreview(sb, c, token, chatId, tgId, Number(pending.payload?.amount), raw);
          return res.send("ok");
        } else {
          await send(token, chatId, "Нажмите «✅ Начислить и отправить» или «❌ Отмена» под сообщением выше.");
          return res.send("ok");
        }
      }
    }

    const text = String(msg?.text ?? "").trim();
    if (text) {
      await handleText(
        sb, c, token, chatId, tgId, userRole, text, lang, firstName,
        msg?.reply_to_message ?? null, Boolean(update.edited_message),
      );
    }
  } catch (e) {
    console.error(e);
  }

  return res.send("ok");
});

const PORT = Number(process.env.PORT ?? 8000);
app.listen(PORT, () => {
  console.log(`club-bot-service слушает порт ${PORT}`);
});
