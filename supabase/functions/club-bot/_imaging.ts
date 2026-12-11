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
  // Playfair Display (Cyrillic + Latin): the year card's display face --
  // upright 800 for the numbers, italic 700 for the little words.
  serif: [
    "https://fonts.gstatic.com/s/playfairdisplay/v40/nuFvD-vYSZviVYUb_rj3ij__anPXJzDwcbmjWBN2PKfFunDTbtPY_Q.woff2",
    "https://fonts.gstatic.com/s/playfairdisplay/v40/nuFvD-vYSZviVYUb_rj3ij__anPXJzDwcbmjWBN2PKfFunDXbtM.woff2",
  ],
  serifItalic: [
    "https://fonts.gstatic.com/s/playfairdisplay/v40/nuFRD-vYSZviVYUb_rj3ij__anPXDTnCjmHKM4nYO7KN_k-UXtXA-W2r.woff2",
    "https://fonts.gstatic.com/s/playfairdisplay/v40/nuFRD-vYSZviVYUb_rj3ij__anPXDTnCjmHKM4nYO7KN_k-UXtHA-Q.woff2",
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
// A Russian-billiards table seen from above: mahogany rail with six pockets,
// emerald felt under a lamp, a pyramid of ivory balls and the red cue ball,
// the year set in gold. Pure SVG, 4:5 (reads well in a chat and as a story).
// All wording comes in ready-made from the bot; this only lays it out.

export type YearTile = { label: string; value: string };

const GOLD_STOPS = `<stop offset="0" stop-color="#FFF1C1"/><stop offset="0.45" stop-color="#E9C46A"/><stop offset="0.75" stop-color="#B8862F"/><stop offset="1" stop-color="#F6DE97"/>`;

/// One glossy ball: soft shadow on the felt, body gradient, specular spot,
/// and (ivory balls) the printed number.
function ball(cx: number, cy: number, r: number, kind: "ivory" | "red", num?: number): string {
  const body = kind === "red" ? "url(#ballRed)" : "url(#ballIvory)";
  const label = num == null ? "" :
    `<text x="${cx}" y="${cy + r * 0.3}" font-family="Manrope" font-weight="800" font-size="${Math.round(r * 0.82)}" fill="#2A2118" text-anchor="middle">${num}</text>`;
  return `
    <ellipse cx="${cx + r * 0.18}" cy="${cy + r * 0.78}" rx="${r * 0.95}" ry="${r * 0.42}" fill="#000" fill-opacity="0.45" filter="url(#soft)"/>
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="${body}"/>
    ${label}
    <ellipse cx="${cx - r * 0.36}" cy="${cy - r * 0.42}" rx="${r * 0.32}" ry="${r * 0.2}" fill="#fff" fill-opacity="0.85" transform="rotate(-28 ${cx - r * 0.36} ${cy - r * 0.42})"/>`;
}

/// Four-point twinkle.
function sparkle(x: number, y: number, s: number, o: number): string {
  return `<path d="M${x} ${y - s} Q${x + s * 0.16} ${y - s * 0.16} ${x + s} ${y} Q${x + s * 0.16} ${y + s * 0.16} ${x} ${y + s} Q${x - s * 0.16} ${y + s * 0.16} ${x - s} ${y} Q${x - s * 0.16} ${y - s * 0.16} ${x} ${y - s}Z" fill="#F6DE97" fill-opacity="${o}"/>`;
}

export async function renderYearCard(opts: {
  clubName: string;
  year: number;
  name: string;
  bigValue: string;         // "50" -- or "" for the welcome variant
  bigLabel: string;         // "часов за столом" / "Всё только начинается"
  bigNote: string;          // "это больше двух суток"
  tiles: YearTile[];        // up to 4
  title: string;            // "Король клуба"
  subtitle: string;         // "№1 из 38 игроков клуба"
  footer: string;           // "@billion_bot"
  lang: "ru" | "uz";
}): Promise<Uint8Array> {
  const { clubName, year, name, bigValue, bigLabel, bigNote, tiles, title, subtitle, footer, lang } = opts;
  const [extrabold, bold, medium, serif, serifItalic] = await Promise.all([
    font("extrabold"), font("bold"), font("medium"), font("serif"), font("serifItalic"),
  ]);
  const w = 1080, h = 1350;
  const rail = 46;              // mahogany rail width
  const cx = w / 2;
  const nameSize = name.length > 24 ? 34 : name.length > 16 ? 40 : 46;

  // The Russian pyramid: 15 ivory balls, apex towards the red cue ball, which
  // sits on the aiming line as if the break is a second away.
  const r = 29;
  const rowStep = r * 2 * 0.866 + 1;
  const apexX = 690, apexY = 640;
  let pyramid = "";
  let n = 1;
  for (let row = 0; row < 5; row++) {
    for (let k = 0; k <= row; k++) {
      pyramid += ball(apexX + row * rowStep, apexY + (k - row / 2) * (r * 2 + 1), r, "ivory", n++);
    }
  }
  const cueX = 520;
  const cue = `<line x1="${cueX + r + 8}" y1="${apexY}" x2="${apexX - r - 10}" y2="${apexY}" stroke="#FBF6E9" stroke-opacity="0.35" stroke-width="2" stroke-dasharray="2 9" stroke-linecap="round"/>` +
    ball(cueX, apexY, r, "red");

  const sparkles = [
    [150, 150, 16, 0.9], [905, 168, 12, 0.7], [960, 300, 20, 0.85], [118, 410, 10, 0.55],
    [840, 112, 8, 0.6], [1000, 470, 9, 0.5], [92, 250, 7, 0.5], [770, 330, 7, 0.45],
  ].map(([x, y, s, o]) => sparkle(x, y, s, o)).join("");
  const snow = Array.from({ length: 46 }, (_, i) => {
    const x = 70 + ((i * 197) % 940);
    const y = 70 + ((i * 131) % 470);
    const rr = 1.2 + (i % 3) * 0.9;
    return `<circle cx="${x}" cy="${y}" r="${rr}" fill="#FFFFFF" fill-opacity="${0.12 + (i % 4) * 0.06}"/>`;
  }).join("");

  // Stats: an elegant 2x2 scoreboard -- gold hairlines, no boxes.
  const tx = [96, 572], ty = [905, 1035];
  const tileSvg = tiles.slice(0, 4).map((t, i) => {
    const x = tx[i % 2], y = ty[Math.floor(i / 2)];
    const vSize = t.value.length > 12 ? 40 : t.value.length > 8 ? 48 : 58;
    return `
      <text x="${x}" y="${y}" font-family="Manrope" font-weight="700" font-size="18" letter-spacing="3" fill="#E9C46A" fill-opacity="0.9">${esc(t.label.toUpperCase())}</text>
      <text x="${x}" y="${y + 66}" font-family="Playfair Display" font-weight="800" font-size="${vSize}" fill="#FBF6E9">${esc(t.value)}</text>`;
  }).join("");

  // Gold ribbon for the title, sized to the text.
  const ribbonW = Math.min(820, Math.max(420, Math.round(title.length * 25) + 150));
  const rx0 = cx - ribbonW / 2, ry0 = 1148, rh = 70;
  const ribbon = `
    <path d="M${rx0 - 34} ${ry0 + 12} L${rx0 + 18} ${ry0 + 12} L${rx0 + 18} ${ry0 + rh + 12} L${rx0 - 34} ${ry0 + rh + 12} L${rx0 - 14} ${ry0 + rh / 2 + 12}Z" fill="#8C6420"/>
    <path d="M${rx0 + ribbonW + 34} ${ry0 + 12} L${rx0 + ribbonW - 18} ${ry0 + 12} L${rx0 + ribbonW - 18} ${ry0 + rh + 12} L${rx0 + ribbonW + 34} ${ry0 + rh + 12} L${rx0 + ribbonW + 14} ${ry0 + rh / 2 + 12}Z" fill="#8C6420"/>
    <rect x="${rx0}" y="${ry0}" width="${ribbonW}" height="${rh}" rx="6" fill="url(#gold)"/>
    <rect x="${rx0 + 8}" y="${ry0 + 8}" width="${ribbonW - 16}" height="${rh - 16}" rx="3" fill="none" stroke="#5A3F12" stroke-opacity="0.35" stroke-width="1.5"/>
    <text x="${cx}" y="${ry0 + 47}" font-family="Manrope" font-weight="800" font-size="30" letter-spacing="4" fill="#2A1C06" text-anchor="middle">${esc(title.toUpperCase())}</text>`;

  const hero = bigValue
    ? `<text x="96" y="700" font-family="Playfair Display" font-weight="800" font-size="${bigValue.length > 3 ? 170 : 210}" fill="#FBF6E9">${esc(bigValue)}</text>
       <text x="102" y="768" font-family="Manrope" font-weight="700" font-size="34" fill="#FBF6E9">${esc(bigLabel)}</text>
       <text x="102" y="812" font-family="Playfair Display" font-style="italic" font-weight="700" font-size="28" fill="#E9C46A">${esc(bigNote)}</text>`
    : `<text x="96" y="640" font-family="Playfair Display" font-weight="800" font-size="64" fill="#FBF6E9">${esc(bigLabel)}</text>
       <text x="100" y="700" font-family="Playfair Display" font-style="italic" font-weight="700" font-size="32" fill="#E9C46A">${esc(bigNote)}</text>`;

  const pocket = (x: number, y: number) =>
    `<circle cx="${x}" cy="${y}" r="34" fill="#050505"/><circle cx="${x}" cy="${y}" r="34" fill="none" stroke="#C9A24D" stroke-opacity="0.55" stroke-width="3"/>`;

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
    <defs>
      <radialGradient id="felt" cx="0.5" cy="0.34" r="0.78">
        <stop offset="0" stop-color="#2F8A57"/>
        <stop offset="0.45" stop-color="#17603A"/>
        <stop offset="1" stop-color="#062A17"/>
      </radialGradient>
      <linearGradient id="wood" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#6E3A1E"/><stop offset="0.5" stop-color="#3E1D0E"/><stop offset="1" stop-color="#5A2E16"/>
      </linearGradient>
      <linearGradient id="gold" x1="0" y1="0" x2="1" y2="1">${GOLD_STOPS}</linearGradient>
      <linearGradient id="goldText" x1="0" y1="0" x2="0" y2="1">${GOLD_STOPS}</linearGradient>
      <radialGradient id="ballIvory" cx="0.36" cy="0.32" r="0.75">
        <stop offset="0" stop-color="#FFFFFF"/><stop offset="0.35" stop-color="#F7F0DC"/><stop offset="0.8" stop-color="#D9CBA4"/><stop offset="1" stop-color="#A8966A"/>
      </radialGradient>
      <radialGradient id="ballRed" cx="0.36" cy="0.32" r="0.75">
        <stop offset="0" stop-color="#FF8A7A"/><stop offset="0.35" stop-color="#E0362A"/><stop offset="0.85" stop-color="#8E1410"/><stop offset="1" stop-color="#5A0A08"/>
      </radialGradient>
      <radialGradient id="lamp" cx="0.5" cy="0.3" r="0.5">
        <stop offset="0" stop-color="#FFF6D6" stop-opacity="0.18"/><stop offset="1" stop-color="#FFF6D6" stop-opacity="0"/>
      </radialGradient>
      <filter id="soft" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="6"/></filter>
      <filter id="glow" x="-20%" y="-40%" width="140%" height="180%"><feGaussianBlur stdDeviation="14"/></filter>
      <filter id="grain" x="0" y="0" width="100%" height="100%">
        <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed="7"/>
        <feColorMatrix type="saturate" values="0"/>
        <feComponentTransfer><feFuncA type="linear" slope="0.07"/></feComponentTransfer>
      </filter>
    </defs>

    <rect width="${w}" height="${h}" fill="url(#wood)"/>
    <rect x="${rail - 10}" y="${rail - 10}" width="${w - (rail - 10) * 2}" height="${h - (rail - 10) * 2}" rx="18" fill="none" stroke="url(#gold)" stroke-width="2" stroke-opacity="0.7"/>
    <rect x="${rail}" y="${rail}" width="${w - rail * 2}" height="${h - rail * 2}" rx="10" fill="url(#felt)"/>
    <rect x="${rail}" y="${rail}" width="${w - rail * 2}" height="${h - rail * 2}" rx="10" filter="url(#grain)"/>
    <rect x="${rail}" y="${rail}" width="${w - rail * 2}" height="${h - rail * 2}" rx="10" fill="url(#lamp)"/>
    ${pocket(rail, rail)}${pocket(w - rail, rail)}${pocket(rail, h - rail)}${pocket(w - rail, h - rail)}
    ${pocket(rail - 6, h / 2)}${pocket(w - rail + 6, h / 2)}
    ${snow}${sparkles}

    <text x="${cx}" y="148" font-family="Manrope" font-weight="700" font-size="22" letter-spacing="8" fill="#E9C46A" text-anchor="middle">${esc(clubName.toUpperCase())}</text>
    <text x="${cx}" y="228" font-family="Playfair Display" font-style="italic" font-weight="700" font-size="54" fill="#FBF6E9" text-anchor="middle">${esc(L(lang, "мой", "mening"))}</text>
    <text x="${cx}" y="418" font-family="Playfair Display" font-weight="800" font-size="230" fill="#E9C46A" fill-opacity="0.35" text-anchor="middle" filter="url(#glow)">${year}</text>
    <text x="${cx}" y="418" font-family="Playfair Display" font-weight="800" font-size="230" fill="url(#goldText)" text-anchor="middle">${year}</text>
    <text x="${cx}" y="482" font-family="Manrope" font-weight="700" font-size="${nameSize}" fill="#FBF6E9" fill-opacity="0.9" text-anchor="middle">${esc(name)}</text>
    <line x1="${cx - 60}" y1="512" x2="${cx + 60}" y2="512" stroke="url(#gold)" stroke-width="2"/>

    ${hero}
    ${bigValue ? pyramid + cue : `<g transform="translate(60 40)">${pyramid}</g>`}

    <line x1="96" y1="860" x2="${w - 96}" y2="860" stroke="#E9C46A" stroke-opacity="0.35" stroke-width="1.5"/>
    <line x1="${cx}" y1="882" x2="${cx}" y2="1110" stroke="#E9C46A" stroke-opacity="0.25" stroke-width="1.5"/>
    ${tileSvg}

    ${ribbon}
    <text x="${cx}" y="1262" font-family="Playfair Display" font-style="italic" font-weight="700" font-size="30" fill="#FBF6E9" text-anchor="middle">${esc(subtitle)}</text>
    <text x="${cx}" y="1298" font-family="Manrope" font-weight="500" font-size="19" letter-spacing="2" fill="#E9C46A" fill-opacity="0.75" text-anchor="middle">${esc(footer)}</text>
  </svg>`;
  // Manrope must come first: with Playfair loaded ahead of it, resvg ends up
  // drawing the "Manrope" text in Playfair too.
  return rasterize(svg, w, [extrabold, bold, medium, serif, serifItalic]);
}
