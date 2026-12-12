// Shared image-compositing engine for the client bot's branded screens.
//
// Everything here renders an SVG string (dynamic text/QR/data laid over one
// of four pre-made background photographs) and rasterizes it with resvg-wasm.
// The backgrounds never change; only what's drawn on top of them does, so a
// cold start pays for the background+font fetch once and every request after
// that just re-renders text.

import { Resvg, initWasm } from "npm:@resvg/resvg-wasm@2.6.2";
import QRCode from "npm:qrcode@1.5.3";

const INK = "#101310";
const PAPER = "#F2F0E8";
const LIME = "#C8F560";
const MOSS = "#263B2D";

const BG = {
  poster: "https://app-uploads.krea.ai/public/eb435ffe-d6d7-4857-a6bb-327012e243ea.png",
  card: "https://app-uploads.krea.ai/public/15b4d730-f089-4c36-9fbd-aba402aba655.png",
  table: "https://app-uploads.krea.ai/public/192fd82e-50cb-4942-b696-4e4ec8bc4f7b-image.png",
  ticket: "https://app-uploads.krea.ai/public/4ddb9b96-73e2-4877-baf3-7f560e0883eb.png",
} as const;

// Manrope, served straight from Google's own CDN as WOFF2 — not the
// google/fonts GitHub mirror, where several static-weight paths 404 and
// silently hand back an HTML error page instead of a font (which resvg
// then loads as a zero-glyph face: no error, no text, just a blank image).
// Each weight ships as two subsets so both Cyrillic and Latin/punctuation
// glyphs are covered; resvg picks whichever subset has the glyph it needs.
const FONTS = {
  medium: [
    "https://fonts.gstatic.com/s/manrope/v20/xn7_YHE41ni1AdIRqAuZuw1Bx9mbZk7PFN_G-bnBeA.woff2",
    "https://fonts.gstatic.com/s/manrope/v20/xn7_YHE41ni1AdIRqAuZuw1Bx9mbZk7PFN_C-bk.woff2",
  ],
  bold: [
    "https://fonts.gstatic.com/s/manrope/v20/xn7_YHE41ni1AdIRqAuZuw1Bx9mbZk4aE9_G-bnBeA.woff2",
    "https://fonts.gstatic.com/s/manrope/v20/xn7_YHE41ni1AdIRqAuZuw1Bx9mbZk4aE9_C-bk.woff2",
  ],
  extrabold: [
    "https://fonts.gstatic.com/s/manrope/v20/xn7_YHE41ni1AdIRqAuZuw1Bx9mbZk59E9_G-bnBeA.woff2",
    "https://fonts.gstatic.com/s/manrope/v20/xn7_YHE41ni1AdIRqAuZuw1Bx9mbZk59E9_C-bk.woff2",
  ],
} as const;

let wasmReady: Promise<void> | null = null;
function ensureWasm() {
  if (!wasmReady) {
    wasmReady = (async () => {
      const bytes = await (await fetch("https://unpkg.com/@resvg/resvg-wasm@2.6.2/index_bg.wasm")).arrayBuffer();
      await initWasm(bytes);
    })();
  }
  return wasmReady;
}

const fontCache = new Map<string, Uint8Array[]>();
async function font(name: keyof typeof FONTS): Promise<Uint8Array[]> {
  const cached = fontCache.get(name);
  if (cached) return cached;
  const bytes = await Promise.all(FONTS[name].map(async (u) => new Uint8Array(await (await fetch(u)).arrayBuffer())));
  fontCache.set(name, bytes);
  return bytes;
}

const bgCache = new Map<string, string>();
async function bgDataUri(name: keyof typeof BG): Promise<string> {
  const cached = bgCache.get(name);
  if (cached) return cached;
  const bytes = new Uint8Array(await (await fetch(BG[name])).arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  const uri = `data:image/png;base64,${btoa(bin)}`;
  bgCache.set(name, uri);
  return uri;
}

/// Escapes text dropped into an SVG <text> node.
function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

async function rasterize(svg: string, width: number, fonts: Uint8Array[][]): Promise<Uint8Array> {
  await ensureWasm();
  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: width },
    font: { fontBuffers: fonts.flat(), loadSystemFonts: false, defaultFontFamily: "Manrope" },
  });
  return resvg.render().asPng();
}

// --- 1. Welcome poster ------------------------------------------------------

export async function renderPoster(clubName: string, lang: "ru" | "uz"): Promise<Uint8Array> {
  const [bg, extrabold, medium] = await Promise.all([bgDataUri("poster"), font("extrabold"), font("medium")]);
  const lines = lang === "uz" ? ["AJOYIB", "OQSHOM.", "NAVBAT SIZDA."] : ["ХОРОШИЙ", "ВЕЧЕР.", "ВАШ ХОД."];
  const w = 1264, h = 848;
  const textLines = lines
    .map((l, i) => `<text x="56" y="${300 + i * 96}" font-family="Manrope" font-weight="800" font-size="76" fill="${PAPER}">${esc(l)}</text>`)
    .join("\n");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
    <image href="${bg}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="xMidYMid slice"/>
    <circle cx="62" cy="45" r="5" fill="${LIME}"/>
    <text x="80" y="52" font-family="Manrope" font-weight="500" font-size="21" letter-spacing="2" fill="${PAPER}" fill-opacity="0.8">${esc(clubName.toUpperCase())}</text>
    ${textLines}
  </svg>`;
  return rasterize(svg, w, [extrabold, medium]);
}

// --- 2. Player card ----------------------------------------------------------

export async function renderPlayerCard(opts: {
  clubName: string;
  customerName: string;
  levelLabel: string;
  balance: number;
  discountPct: number | null;
  qrValue: string;
  lang: "ru" | "uz";
}): Promise<Uint8Array> {
  const { clubName, customerName, levelLabel, balance, discountPct, qrValue, lang } = opts;
  const [bg, extrabold, bold, medium] = await Promise.all([
    bgDataUri("card"), font("extrabold"), font("bold"), font("medium"),
  ]);
  const w = 1264, h = 848;

  // Shrink the name if it's long so it never collides with the QR panel.
  const nameSize = customerName.length > 20 ? 34 : customerName.length > 13 ? 42 : 52;
  const balanceDigits = String(Math.round(balance)).length;
  const balanceSize = balanceDigits > 6 ? 68 : balanceDigits > 4 ? 84 : 100;

  const qrSvg = await QRCode.toString(qrValue, { type: "svg", margin: 0, color: { dark: INK, light: "#00000000" } });
  const qrInner = qrSvg.replace(/^[\s\S]*?<svg[^>]*>/, "").replace(/<\/svg>\s*$/, "");
  // The light panel in the background photo runs roughly x:806-1213, y:55-790.
  // The QR box (plus its caption underneath) is centered inside that panel,
  // not just dropped at a fixed offset — off-center was the whole complaint.
  const qrSize = 300;
  // Centered in the space left over once the notch/label header and the
  // home-indicator bar (drawn further down) claim their own room at the
  // top and bottom of the panel.
  const panelCx = 1010, panelCy = 443;
  const groupH = (qrSize + 28) + 12 + 22; // outer white box + gap + caption line
  const qrX = panelCx - qrSize / 2;
  const qrY = panelCy - groupH / 2 + 14;

  const discountBlock = discountPct
    ? `<rect x="56" y="640" width="230" height="72" rx="14" fill="none" stroke="${LIME}" stroke-width="2"/>
       <text x="80" y="670" font-family="Manrope" font-weight="500" font-size="15" letter-spacing="1.5" fill="${PAPER}" fill-opacity="0.7">${esc(L(lang, "СКИДКА", "CHEGIRMA"))}</text>
       <text x="80" y="698" font-family="Manrope" font-weight="800" font-size="26" fill="${LIME}">${discountPct}%</text>`
    : "";

  // The light panel reads as a phone screen in the source photo, so it's
  // dressed like one — a notch and a home indicator — instead of leaving the
  // QR floating alone in a bare white rectangle with nothing else going on.
  const panelTop = 55, panelBottom = 790;
  const notchY = panelTop + 22;
  const homeBarY = panelBottom - 30;

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
    <image href="${bg}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="xMidYMid slice"/>
    <text x="56" y="76" font-family="Manrope" font-weight="500" font-size="22" letter-spacing="2" fill="${PAPER}" fill-opacity="0.65">${esc(clubName.toUpperCase())}</text>
    <text x="56" y="${76 + nameSize + 30}" font-family="Manrope" font-weight="800" font-size="${nameSize}" fill="${PAPER}">${esc(customerName)}</text>
    <text x="56" y="${76 + nameSize + 78}" font-family="Manrope" font-weight="700" font-size="19" letter-spacing="1.5" fill="${LIME}">${esc(levelLabel.toUpperCase())}</text>
    <text x="56" y="490" font-family="Manrope" font-weight="500" font-size="20" fill="${PAPER}" fill-opacity="0.6">${esc(L(lang, "БАЛАНС БОНУСОВ", "BONUS BALANSI"))}</text>
    <text x="56" y="${490 + balanceSize + 6}" font-family="Manrope" font-weight="800" font-size="${balanceSize}" fill="${PAPER}">${money(balance)}</text>
    ${discountBlock}
    <rect x="${panelCx - 50}" y="${notchY}" width="100" height="20" rx="10" fill="${INK}" fill-opacity="0.14"/>
    <text x="${panelCx}" y="${notchY + 45}" font-family="Manrope" font-weight="700" font-size="13" letter-spacing="2" fill="${INK}" fill-opacity="0.4" text-anchor="middle">${esc(L(lang, "ЦИФРОВАЯ КАРТА", "RAQAMLI KARTA"))}</text>
    <g transform="translate(${qrX}, ${qrY})">
      <rect x="-14" y="-14" width="${qrSize + 28}" height="${qrSize + 28}" rx="18" fill="#FFFFFF"/>
      <svg x="0" y="0" width="${qrSize}" height="${qrSize}" viewBox="0 0 29 29">${qrInner}</svg>
    </g>
    <text x="${qrX + qrSize / 2}" y="${qrY + qrSize + 46}" font-family="Manrope" font-weight="700" font-size="17" fill="${INK}" fill-opacity="0.75" text-anchor="middle">${esc(L(lang, "Покажите на кассе", "Kassada ko'rsating"))}</text>
    <rect x="${panelCx - 60}" y="${homeBarY}" width="120" height="6" rx="3" fill="${INK}" fill-opacity="0.14"/>
  </svg>`;
  return rasterize(svg, w, [extrabold, bold, medium]);
}

function money(n: number): string {
  return new Intl.NumberFormat("ru-RU").format(Math.round(n));
}
function L(lang: "ru" | "uz", ru: string, uz: string) {
  return lang === "uz" ? uz : ru;
}

// --- 3. Table board -----------------------------------------------------------

export type TableStatus = { name: string; free: boolean };

export async function renderTableBoard(tables: TableStatus[], updatedLabel: string, lang: "ru" | "uz"): Promise<Uint8Array> {
  const [icon, bold, medium] = await Promise.all([bgDataUri("table"), font("bold"), font("medium")]);
  const cols = tables.length <= 2 ? tables.length : 3;
  const rows = Math.ceil(tables.length / cols);
  const cell = 300;
  const iconSize = 200;
  const w = cols * cell;
  const h = rows * cell + 70;

  const cells = tables.map((t, i) => {
    const col = i % cols, row = Math.floor(i / cols);
    const cx = col * cell + cell / 2;
    const cy = row * cell + 30;
    const overlay = t.free
      ? `<rect x="${cx - iconSize / 2 - 6}" y="${cy - 6}" width="${iconSize + 12}" height="${iconSize + 12}" rx="16" fill="none" stroke="${LIME}" stroke-width="4"/>`
      : `<rect x="${cx - iconSize / 2}" y="${cy}" width="${iconSize}" height="${iconSize}" rx="12" fill="${INK}" fill-opacity="0.55"/>`;
    const statusText = t.free ? L(lang, "СВОБОДЕН", "BO'SH") : L(lang, "ЗАНЯТ", "BAND");
    const statusColor = t.free ? LIME : PAPER;
    const statusOpacity = t.free ? 1 : 0.45;
    return `
      <image href="${icon}" x="${cx - iconSize / 2}" y="${cy}" width="${iconSize}" height="${iconSize}" opacity="${t.free ? 1 : 0.5}"/>
      ${overlay}
      <text x="${cx}" y="${cy + iconSize + 34}" font-family="Manrope" font-weight="700" font-size="24" fill="${PAPER}" text-anchor="middle">${esc(t.name)}</text>
      <text x="${cx}" y="${cy + iconSize + 58}" font-family="Manrope" font-weight="700" font-size="16" letter-spacing="1" fill="${statusColor}" fill-opacity="${statusOpacity}" text-anchor="middle">${esc(statusText)}</text>
    `;
  }).join("\n");

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
    <rect width="${w}" height="${h}" fill="${INK}"/>
    ${cells}
    <text x="${w / 2}" y="${h - 18}" font-family="Manrope" font-weight="500" font-size="15" fill="${PAPER}" fill-opacity="0.4" text-anchor="middle">${esc(L(lang, "Обновлено", "Yangilandi"))} ${esc(updatedLabel)}</text>
  </svg>`;
  return rasterize(svg, w, [bold, medium]);
}

// --- 4. Booking ticket ---------------------------------------------------------

export async function renderTicket(opts: {
  clubName: string;
  tableName: string;
  dateLabel: string;
  timeLabel: string;
  durationLabel?: string | null;
  lang: "ru" | "uz";
}): Promise<Uint8Array> {
  const { clubName, tableName, dateLabel, timeLabel, durationLabel, lang } = opts;
  const [bg, extrabold, bold, medium] = await Promise.all([
    bgDataUri("ticket"), font("extrabold"), font("bold"), font("medium"),
  ]);
  const w = 1584, h = 672;
  const leftCx = 460, rightCx = 1150;

  const duration = durationLabel
    ? `<text x="${rightCx}" y="470" font-family="Manrope" font-weight="500" font-size="24" fill="${INK}" fill-opacity="0.6" text-anchor="middle">${esc(durationLabel)}</text>`
    : "";

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
    <image href="${bg}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="xMidYMid slice"/>
    <text x="${w / 2}" y="115" font-family="Manrope" font-weight="600" font-size="22" letter-spacing="2" fill="${INK}" fill-opacity="0.55" text-anchor="middle">${esc(clubName.toUpperCase())}</text>
    <text x="${w / 2}" y="160" font-family="Manrope" font-weight="700" font-size="30" fill="${INK}" text-anchor="middle">${esc(L(lang, "Ваша игра", "Sizning o'yiningiz"))}</text>
    <text x="${leftCx}" y="320" font-family="Manrope" font-weight="600" font-size="26" letter-spacing="2" fill="${INK}" fill-opacity="0.55" text-anchor="middle">${esc(L(lang, "СТОЛ", "STOL"))}</text>
    <text x="${leftCx}" y="470" font-family="Manrope" font-weight="800" font-size="150" fill="${INK}" text-anchor="middle">${esc(tableName)}</text>
    <text x="${rightCx}" y="330" font-family="Manrope" font-weight="700" font-size="34" fill="${INK}" text-anchor="middle">${esc(dateLabel)}</text>
    <text x="${rightCx}" y="410" font-family="Manrope" font-weight="800" font-size="60" fill="${INK}" text-anchor="middle">${esc(timeLabel)}</text>
    ${duration}
  </svg>`;
  return rasterize(svg, w, [extrabold, bold, medium]);
}

// --- 5. «Мой 2026»: year-in-review card ---------------------------------------
// BILLION has its own art (assets/year2026_billion.jpg: the club's design with
// every per-client spot wiped clean); the text is laid over it at the same
// places and sizes. Other clubs get a plain green-and-gold card.

export type YearTile = { label: string; value: string };

export type YearCard = {
  clubName: string;
  year: number;
  name: string;
  bigValue: string;         // "50" -- or "" for the welcome variant
  bigLabel: string;         // "часов за столом" / "Всё только начинается"
  bigNote: string;          // "это больше двух суток"
  tiles: YearTile[];        // exactly 4: visits, favourite table, latest leave, longest game
  title: string;            // "Король клуба"
  rankPrefix: string;       // "лучший из" -- the line under the ribbon is
  rankNumber: string;       // "38"            prefix + number + suffix,
  rankSuffix: string;       // "игроков клуба"  the number set larger
  footer: string;           // "@billion_bot"
  lang: "ru" | "uz";
};

const yearArtCache = new Map<string, string>();
async function yearArt(file: string): Promise<string> {
  const cached = yearArtCache.get(file);
  if (cached) return cached;
  // Next to this module first; the deployed bundle may not ship the asset,
  // so fall back to the repository copy.
  const load = async (u: URL | string) => {
    const r = await fetch(u);
    if (!r.ok) throw new Error(`${r.status} ${u}`);
    return new Uint8Array(await r.arrayBuffer());
  };
  let bytes: Uint8Array;
  try {
    bytes = await load(new URL(`./assets/${file}`, import.meta.url));
  } catch (e) {
    console.error("year art (local)", e);
    bytes = await load(`https://raw.githubusercontent.com/Sherzoddev/veloraclub/main/supabase/functions/club-bot/assets/${file}`);
  }
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  const uri = `data:image/jpeg;base64,${btoa(bin)}`;
  yearArtCache.set(file, uri);
  return uri;
}

const hasYearArt = (clubName: string, year: number) => year === 2026 && /billion/i.test(clubName);

/// Fake italic for Manrope (it has no italic face): a slant around (x, y).
const slant = (x: number, y: number) => `transform="translate(${x} ${y}) skewX(-11) translate(${-x} ${-y})"`;

export async function renderYearCard(c: YearCard): Promise<Uint8Array> {
  return hasYearArt(c.clubName, c.year) ? renderYearBillion(c) : renderYearGeneric(c);
}

async function renderYearBillion(c: YearCard): Promise<Uint8Array> {
  const [art, extrabold, bold, medium] = await Promise.all([
    yearArt("year2026_billion.jpg"), font("extrabold"), font("bold"), font("medium"),
  ]);
  const w = 1122, h = 1402;
  const nameSize = c.name.length > 26 ? 30 : c.name.length > 18 ? 36 : 42;

  // The pyramid in the art (15 balls; the 15th was added into the apex of the
  // rack), numbered row by row.
  const balls = [
    [720, 610], [784, 610], [845, 610], [903, 610], [961, 610],
    [758, 662], [821, 662], [878, 662], [935, 662],
    [792, 712], [852, 712], [907, 712],
    [829, 765], [881, 765],
    [855, 817],
  ].map(([x, y], i) =>
    `<text x="${x}" y="${y + 8}" font-family="Manrope" font-weight="800" font-size="${i >= 9 ? 21 : 23}" fill="#2B2416" fill-opacity="0.92" text-anchor="middle">${i + 1}</text>`).join("");

  const tilePos = [[207, 960], [627, 960], [207, 1083], [627, 1083]];
  const tiles = c.tiles.slice(0, 4).map((t, i) => {
    const [x, y] = tilePos[i];
    const size = t.value.length > 11 ? 40 : t.value.length > 8 ? 48 : 58;
    return `<text x="${x}" y="${y}" font-family="Manrope" font-weight="800" font-size="${size}" fill="#F4EFE4" filter="url(#lift)">${esc(t.value)}</text>`;
  }).join("");

  // Ribbon text: starts right after the crown, shrinks to fit before the tip.
  const titleText = c.title.toUpperCase();
  const titleSize = Math.min(34, Math.floor(305 / Math.max(1, titleText.length * 0.66)));
  const hero = c.bigValue
    ? `<text x="200" y="725" font-family="Manrope" font-weight="800" font-size="${c.bigValue.length > 3 ? 150 : 190}" fill="url(#ivory)" filter="url(#lift)">${esc(c.bigValue)}</text>
       <text x="205" y="790" font-family="Manrope" font-weight="700" font-size="34" fill="#F4EFE4">${esc(c.bigLabel)}</text>
       <text x="205" y="824" font-family="Manrope" font-weight="700" font-size="25" fill="#E2B85C" ${slant(205, 824)}>${esc(c.bigNote)}</text>`
    : (() => {
      // Two lines, so it stays clear of the cue ball and the pyramid.
      const words = c.bigLabel.split(" ");
      const half = Math.ceil(words.length / 2);
      const [l1, l2] = [words.slice(0, half).join(" "), words.slice(half).join(" ")];
      return `<text x="200" y="660" font-family="Manrope" font-weight="800" font-size="56" fill="#F4EFE4" filter="url(#lift)">${esc(l1)}</text>
       <text x="200" y="728" font-family="Manrope" font-weight="800" font-size="56" fill="#F4EFE4" filter="url(#lift)">${esc(l2)}</text>
       <text x="205" y="790" font-family="Manrope" font-weight="700" font-size="27" fill="#E2B85C" ${slant(205, 790)}>${esc(c.bigNote)}</text>`;
    })();

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
    <defs>
      <linearGradient id="goldName" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#F3D38B"/><stop offset="1" stop-color="#C99A45"/>
      </linearGradient>
      <linearGradient id="ivory" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#FFFFFF"/><stop offset="0.6" stop-color="#F1ECE0"/><stop offset="1" stop-color="#CFC7B4"/>
      </linearGradient>
      <filter id="lift" x="-10%" y="-20%" width="130%" height="150%">
        <feGaussianBlur in="SourceAlpha" stdDeviation="4"/>
        <feOffset dx="0" dy="5" result="b"/>
        <feComponentTransfer><feFuncA type="linear" slope="0.6"/></feComponentTransfer>
        <feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge>
      </filter>
    </defs>
    <image href="${art}" x="0" y="0" width="${w}" height="${h}"/>
    <text x="${w / 2}" y="500" font-family="Manrope" font-weight="700" font-size="${nameSize}" fill="url(#goldName)" text-anchor="middle">${esc(c.name)}</text>
    ${hero}
    ${balls}
    ${tiles}
    <text x="476" y="${1153 + titleSize * 0.36}" font-family="Manrope" font-weight="800" font-size="${titleSize}" fill="#2A1A05" ${slant(476, 1153)}>${esc(titleText)}</text>
    <text x="${w / 2}" y="1236" font-family="Manrope" font-weight="500" font-size="26" letter-spacing="2" fill="#E2B85C" text-anchor="middle" ${slant(w / 2, 1236)}>${esc(c.rankPrefix)} <tspan font-weight="800" font-size="36" fill="#F0C964">${esc(c.rankNumber)}</tspan> ${esc(c.rankSuffix)}</text>
  </svg>`;
  return rasterize(svg, w, [extrabold, bold, medium]);
}

async function renderYearGeneric(c: YearCard): Promise<Uint8Array> {
  const [extrabold, bold, medium] = await Promise.all([font("extrabold"), font("bold"), font("medium")]);
  const w = 1080, h = 1350, cx = w / 2;
  const tilePos = [[110, 930], [580, 930], [110, 1060], [580, 1060]];
  const tiles = c.tiles.slice(0, 4).map((t, i) => {
    const [x, y] = tilePos[i];
    const size = t.value.length > 11 ? 38 : t.value.length > 8 ? 46 : 54;
    return `<text x="${x}" y="${y - 50}" font-family="Manrope" font-weight="700" font-size="22" fill="#E9C46A">${esc(t.label)}</text>
      <text x="${x}" y="${y + 8}" font-family="Manrope" font-weight="800" font-size="${size}" fill="#F4EFE4">${esc(t.value)}</text>`;
  }).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
    <defs>
      <radialGradient id="bg" cx="0.5" cy="0.3" r="0.9"><stop offset="0" stop-color="#1D5A38"/><stop offset="1" stop-color="#03140B"/></radialGradient>
      <linearGradient id="gold" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFE7A3"/><stop offset="0.5" stop-color="#E2B85C"/><stop offset="1" stop-color="#A87A2C"/></linearGradient>
    </defs>
    <rect width="${w}" height="${h}" fill="url(#bg)"/>
    <rect x="40" y="40" width="${w - 80}" height="${h - 80}" rx="36" fill="none" stroke="url(#gold)" stroke-width="3" stroke-opacity="0.8"/>
    <text x="${cx}" y="150" font-family="Manrope" font-weight="800" font-size="46" letter-spacing="6" fill="#F4EFE4" text-anchor="middle">${esc(c.clubName.toUpperCase())}</text>
    <text x="${cx}" y="235" font-family="Manrope" font-weight="700" font-size="30" letter-spacing="14" fill="url(#gold)" text-anchor="middle">${esc(L(c.lang, "МОЙ", "MENING"))}</text>
    <text x="${cx}" y="420" font-family="Manrope" font-weight="800" font-size="200" fill="url(#gold)" text-anchor="middle">${c.year}</text>
    <text x="${cx}" y="490" font-family="Manrope" font-weight="700" font-size="40" fill="url(#gold)" text-anchor="middle">${esc(c.name)}</text>
    ${c.bigValue
      ? `<text x="110" y="700" font-family="Manrope" font-weight="800" font-size="180" fill="#F4EFE4">${esc(c.bigValue)}</text>
         <text x="114" y="760" font-family="Manrope" font-weight="700" font-size="34" fill="#F4EFE4">${esc(c.bigLabel)}</text>
         <text x="114" y="800" font-family="Manrope" font-weight="700" font-size="26" fill="#E9C46A" ${slant(114, 800)}>${esc(c.bigNote)}</text>`
      : `<text x="110" y="680" font-family="Manrope" font-weight="800" font-size="54" fill="#F4EFE4">${esc(c.bigLabel)}</text>
         <text x="114" y="730" font-family="Manrope" font-weight="700" font-size="28" fill="#E9C46A" ${slant(114, 730)}>${esc(c.bigNote)}</text>`}
    <line x1="110" y1="840" x2="${w - 110}" y2="840" stroke="#E9C46A" stroke-opacity="0.4"/>
    ${tiles}
    <rect x="${cx - 260}" y="1130" width="520" height="70" rx="12" fill="url(#gold)"/>
    <text x="${cx}" y="1176" font-family="Manrope" font-weight="800" font-size="30" letter-spacing="2" fill="#2A1A05" text-anchor="middle">${esc(c.title.toUpperCase())}</text>
    <text x="${cx}" y="1250" font-family="Manrope" font-weight="500" font-size="26" fill="#E9C46A" text-anchor="middle">${esc(c.rankPrefix)} <tspan font-weight="800">${esc(c.rankNumber)}</tspan> ${esc(c.rankSuffix)}</text>
    <text x="${cx}" y="1300" font-family="Manrope" font-weight="500" font-size="20" fill="#F4EFE4" fill-opacity="0.5" text-anchor="middle">${esc(c.footer)}</text>
  </svg>`;
  return rasterize(svg, w, [extrabold, bold, medium]);
}
