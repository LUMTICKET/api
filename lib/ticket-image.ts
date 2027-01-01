import fs from "fs";
import path from "path";

/**
 * Draws the Lumticket ticket (same artwork as the website's <TicketSVG>) as an SVG string and turns it
 * into a PNG, so it can be emailed as an image. Email clients can't show SVG, so the PNG is the ticket.
 */

export type TicketData = {
  /** "Events" | "Buses" — the small label above the title. */
  group: string;
  title: string;
  subtitle?: string;
  /** Where: venue / "Departs Lilongwe". */
  place: string;
  /** Pre-formatted date and time. */
  when: string;
  /** Number of tickets (events) — ignored when `seats` is set. */
  quantity: number;
  seats?: string[];
  /** Label and value shown instead of "Admits" (for parcels, e.g. "Weight" / "2.5 kg"). */
  admitLabel?: string;
  admitText?: string;
  /** Text under the QR code. Defaults to the ticket wording. */
  scanText?: string;
  /** Pre-formatted total, e.g. "MWK 15,000". */
  total: string;
  /** The booking reference. It is exactly what the QR code holds. */
  reference: string;
  /** Photo uploaded for this event or bus trip (stored in the database). Drawn at the top of the ticket. */
  photo?: { dataUrl: string; contentType: string };
};

export type TicketLayout = "wide" | "tall";

const NAVY = "#042045";
const NAVY_LIGHT = "#0b3769";
const GOLD = "#cc9f2f";
const GOLD_LIGHT = "#e0b84f";
const CREAM = "#fffdf7";
const MUTED = "#c1ccda";
const FONT = "Liberation Sans, Arial, Helvetica, sans-serif";

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);

function wrap(text: string, max: number, lines: number): string[] {
  const out: string[] = [];
  let line = "";
  for (const w of text.split(/\s+/)) {
    if ((line + " " + w).trim().length <= max) line = (line + " " + w).trim();
    else {
      if (line) out.push(line);
      line = w;
    }
  }
  if (line) out.push(line);
  if (out.length > lines) {
    const kept = out.slice(0, lines);
    kept[lines - 1] = cut(out.slice(lines - 1).join(" "), max);
    return kept;
  }
  return out;
}

type Txt = {
  x: number;
  y: number;
  size: number;
  fill: string;
  weight?: number;
  anchor?: "start" | "middle" | "end";
  spacing?: number;
};
const text = (s: string, o: Txt) =>
  `<text x="${o.x}" y="${o.y}" fill="${o.fill}" font-size="${o.size}" font-weight="${o.weight ?? 400}"` +
  `${o.anchor ? ` text-anchor="${o.anchor}"` : ""}${o.spacing ? ` letter-spacing="${o.spacing}"` : ""}>${esc(s)}</text>`;

/** Module path of a QR code, in module units (`n` modules per side). */
export type QrPath = { n: number; d: string };

export function buildTicketSvg(t: TicketData, layout: TicketLayout, qr: QrPath): string {
  const tall = layout === "tall";
  const hasPhoto = Boolean(t.photo?.dataUrl);
  const W = tall ? 360 : 900;
  const H = tall ? (hasPhoto ? 790 : 660) : 300;
  const SPLIT = tall ? (hasPhoto ? 570 : 440) : 650;
  const seatsLabel = t.seats?.length
    ? t.seats.length > 1 ? "Seats" : "Seat"
    : (t.admitLabel ?? "Admits");
  const admits = t.seats?.length
    ? t.seats.join(", ")
    : (t.admitText ?? `${t.quantity} ${t.quantity > 1 ? "tickets" : "ticket"}`);
  const sub = t.subtitle ?? "";

  const brand = (x: number, y: number) =>
    `<rect x="${x}" y="${y - 16}" width="22" height="22" rx="6" fill="${CREAM}"/>` +
    text("L", { x: x + 11, y, size: 14, fill: NAVY, weight: 800, anchor: "middle" }) +
    `<text x="${x + 32}" y="${y}" fill="${MUTED}" font-size="13" font-weight="600">Powered by ` +
    `<tspan fill="${CREAM}" font-weight="800">Lum</tspan><tspan fill="${GOLD_LIGHT}" font-weight="800">Ticket</tspan></text>`;

  let body = "";
  if (tall) {
    const lines = wrap(t.title, 17, 2);
    const shift = lines.length === 1 ? -38 : 0;
    const photoH = hasPhoto ? 130 : 0;
    const rows = [
      { label: "Date", value: cut(t.when, 28) },
      { label: "Where", value: cut(t.place, 28) },
      { label: seatsLabel, value: cut(admits, 28) },
    ];
    body +=
      `<circle cx="36" cy="64" r="4" fill="${GOLD}"/>` +
      text(t.group, { x: 48, y: 68, size: 14, fill: GOLD_LIGHT, weight: 700 }) +
      `<rect x="222" y="46" width="110" height="28" rx="14" fill="${GOLD}"/>` +
      text("Confirmed", { x: 277, y: 65, size: 13, fill: NAVY, weight: 800, anchor: "middle" });
    if (hasPhoto) {
      body += `<clipPath id="photoTall"><rect x="28" y="86" width="304" height="${photoH}" rx="12"/></clipPath>` +
        `<g clip-path="url(#photoTall)"><image href="${t.photo!.dataUrl}" x="28" y="86" width="304" height="${photoH}" preserveAspectRatio="xMidYMid slice"/></g>` +
        `<rect x="28" y="86" width="304" height="${photoH}" rx="12" fill="none" stroke="${GOLD}" stroke-opacity="0.4"/>`;
    }
    lines.forEach((l, i) => {
      body += text(l, { x: 28, y: 132 + photoH + i * 38, size: 32, fill: CREAM, weight: 700, spacing: -1 });
    });
    if (sub) body += text(cut(sub, 38), { x: 28, y: 206 + shift + photoH, size: 15, fill: MUTED });
    body += `<line x1="28" y1="${228 + shift + photoH}" x2="332" y2="${228 + shift + photoH}" stroke="${CREAM}" stroke-opacity="0.16"/>`;
    rows.forEach((r, i) => {
      body +=
        text(r.label, { x: 28, y: 254 + shift + photoH + i * 52, size: 11, fill: GOLD_LIGHT, weight: 700 }) +
        text(r.value, { x: 28, y: 275 + shift + photoH + i * 52, size: 17, fill: CREAM, weight: 700 });
    });
    body += brand(28, 424 + photoH) + text(t.total, { x: 332, y: 424 + photoH, size: 17, fill: GOLD_LIGHT, weight: 800, anchor: "end" });
  } else {
    const titleSize = t.title.length > 20 ? 32 : 40;
    body +=
      `<circle cx="52" cy="92" r="4" fill="${GOLD}"/>` +
      text(t.group, { x: 64, y: 96, size: 14, fill: GOLD_LIGHT, weight: 700 }) +
      `<rect x="486" y="76" width="118" height="28" rx="14" fill="${GOLD}"/>` +
      text("Confirmed", { x: 545, y: 95, size: 13, fill: NAVY, weight: 800, anchor: "middle" });
    if (hasPhoto) {
      body += `<clipPath id="photoWide"><rect x="44" y="112" width="560" height="64" rx="12"/></clipPath>` +
        `<g clip-path="url(#photoWide)"><image href="${t.photo!.dataUrl}" x="44" y="112" width="560" height="64" preserveAspectRatio="xMidYMid slice"/></g>` +
        `<rect x="44" y="112" width="560" height="64" rx="12" fill="none" stroke="${GOLD}" stroke-opacity="0.4"/>`;
    }
    body += text(cut(t.title, 26), { x: 44, y: 150 + (hasPhoto ? 64 : 0), size: titleSize, fill: CREAM, weight: 700, spacing: -1.2 });
    if (sub) body += text(cut(sub, 52), { x: 44, y: 180 + (hasPhoto ? 64 : 0), size: 16, fill: MUTED });
    body += `<line x1="44" y1="${206 + (hasPhoto ? 64 : 0)}" x2="604" y2="${206 + (hasPhoto ? 64 : 0)}" stroke="${CREAM}" stroke-opacity="0.16"/>`;
    [
      { x: 44, label: "Date", value: cut(t.when, 20) },
      { x: 214, label: "Where", value: cut(t.place, 24) },
      { x: 424, label: seatsLabel, value: cut(admits, 22) },
    ].forEach((c) => {
      body +=
        text(c.label, { x: c.x, y: 230 + (hasPhoto ? 64 : 0), size: 11, fill: GOLD_LIGHT, weight: 700 }) +
        text(c.value, { x: c.x, y: 251 + (hasPhoto ? 64 : 0), size: 16, fill: CREAM, weight: 700 });
    });
    body += brand(44, 282);
  }

  // ---- stub: the scannable QR (payload = the booking reference) ----
  const qrSize = tall ? 142 : 160;
  const qx = tall ? (W - qrSize) / 2 : 650 + (250 - qrSize) / 2;
  const qy = tall ? 460 : 28;
  const cx = tall ? W / 2 : 775;
  const refY = tall ? 628 : 214;
  const cell = qrSize / (qr.n + 4); // 2-module quiet zone each side
  let stub =
    `<g transform="translate(${qx} ${qy})">` +
    `<rect width="${qrSize}" height="${qrSize}" rx="${qrSize * 0.07}" fill="#fff" stroke="${GOLD}" stroke-opacity="0.4"/>` +
    `<g transform="translate(${2 * cell} ${2 * cell}) scale(${cell})"><path d="${qr.d}" fill="${NAVY}" shape-rendering="crispEdges"/></g></g>` +
    text(t.reference, { x: cx, y: refY, size: tall ? 15 : 14, fill: NAVY, weight: 800, anchor: "middle", spacing: 0.6 }) +
    text(t.scanText ?? "Scan at boarding or entry", { x: cx, y: refY + (tall ? 20 : 18), size: 11, fill: "#788394", weight: 600, anchor: "middle" });
  if (!tall) {
    stub +=
      `<line x1="680" y1="244" x2="870" y2="244" stroke="${NAVY}" stroke-opacity="0.14" stroke-dasharray="3 5"/>` +
      text("Total paid", { x: 680, y: 264, size: 11, fill: "#788394", weight: 600 }) +
      text(t.total, { x: 680, y: 288, size: t.total.length > 12 ? 20 : 24, fill: NAVY, weight: 800, spacing: -0.6 });
  }

  const cuts = tall
    ? `<circle cx="0" cy="${SPLIT}" r="15" fill="#000"/><circle cx="${W}" cy="${SPLIT}" r="15" fill="#000"/>`
    : `<circle cx="${SPLIT}" cy="0" r="15" fill="#000"/><circle cx="${SPLIT}" cy="${H}" r="15" fill="#000"/>`;
  const stubClip = tall
    ? `<rect x="0" y="${SPLIT}" width="${W}" height="${H - SPLIT}"/>`
    : `<rect x="${SPLIT}" y="0" width="${W - SPLIT}" height="${H}"/>`;
  const perf = tall
    ? `<line x1="24" y1="${SPLIT}" x2="${W - 24}" y2="${SPLIT}" stroke="${GOLD}" stroke-width="2" stroke-dasharray="3 7" stroke-linecap="round"/>`
    : `<line x1="${SPLIT}" y1="24" x2="${SPLIT}" y2="${H - 24}" stroke="${GOLD}" stroke-width="2" stroke-dasharray="3 7" stroke-linecap="round"/>`;
  const rings = `cx="${tall ? 250 : 560}" cy="${tall ? 200 + (hasPhoto ? 130 : 0) : 150}"`;

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="${FONT}">` +
    `<defs>` +
    `<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${NAVY}"/><stop offset="1" stop-color="${NAVY_LIGHT}"/></linearGradient>` +
    `<mask id="cut"><rect width="${W}" height="${H}" rx="22" fill="#fff"/>${cuts}</mask>` +
    `<clipPath id="stub">${stubClip}</clipPath>` +
    `</defs>` +
    `<g mask="url(#cut)">` +
    `<rect width="${W}" height="${H}" fill="url(#bg)"/>` +
    (tall && hasPhoto
      ? `<image href="${t.photo!.dataUrl}" x="0" y="0" width="${W}" height="${H}" preserveAspectRatio="xMidYMid slice" opacity="0.16"/>`
      : "") +
    `<circle cx="0" cy="0" r="${tall ? 52 : 58}" fill="${GOLD}"/>` +
    (tall ? "" : `<circle cx="610" cy="${H}" r="40" fill="${GOLD_LIGHT}" opacity="0.95"/>`) +
    `<circle ${rings} r="150" fill="none" stroke="${GOLD}" stroke-opacity="0.14" stroke-width="1.5"/>` +
    `<circle ${rings} r="108" fill="none" stroke="${GOLD}" stroke-opacity="0.1" stroke-width="1.5"/>` +
    `<g clip-path="url(#stub)"><rect width="${W}" height="${H}" fill="${CREAM}"/></g>` +
    `</g>${perf}${body}${stub}</svg>`
  );
}

/** QR modules for `value`, as one SVG path (one unit square per dark module). */
async function qrPath(value: string): Promise<QrPath> {
  const QRCode = (await import("qrcode")).default;
  const qr = QRCode.create(value, { errorCorrectionLevel: "M" });
  const n = qr.modules.size;
  let d = "";
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (qr.modules.get(y, x)) d += `M${x} ${y}h1v1h-1z`;
  return { n, d };
}

const FONT_FILES = ["LiberationSans-Regular.ttf", "LiberationSans-Bold.ttf"].map((f) => path.join(/*turbopackIgnore: true*/ process.cwd(), "lib", "fonts", f));

/** PNG of the ticket at 2x. The fonts ship with the app, so rendering never depends on the host's fonts. */
export async function renderTicketPng(t: TicketData, layout: TicketLayout): Promise<Buffer> {
  const { Resvg } = await import("@resvg/resvg-js");
  const width = layout === "tall" ? 360 : 900;
  const svg = buildTicketSvg(t, layout, await qrPath(t.reference));
  const png = new Resvg(svg, {
    fitTo: { mode: "width", value: width * 2 },
    font: {
      fontFiles: FONT_FILES.filter((f) => fs.existsSync(/*turbopackIgnore: true*/ f)),
      loadSystemFonts: false,
      defaultFontFamily: "Liberation Sans",
    },
  }).render();
  return png.asPng();
}
