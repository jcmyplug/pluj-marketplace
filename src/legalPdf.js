/* ─── LEGAL PAGES AS A PDF ───────────────────────────────────────────────────
   Counsel (Dec 2026): give people more than one chance to read the terms, and
   a downloadable copy of the Terms, Privacy Policy, Cancellations and refunds
   and Marketplace Rules, in Spanish as well as English.

   The PDF is written here, in the browser, from the same text the pages show,
   so it can never be out of step with them. No library: one font (Helvetica,
   regular and bold, built into every PDF reader), plain text, page numbers.
   Characters outside Windows-1252 (✓, emoji) are dropped or spelled out.
   Loaded only when someone presses Download. */

const W_REG  = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584,761,556,0,222,556,333,1000,556,556,333,1000,667,333,1000,0,611,0,0,222,222,333,333,350,556,1000,333,1000,500,333,944,0,500,667,278,333,556,556,556,556,260,556,333,737,370,556,584,333,737,333,400,584,333,333,333,556,537,278,333,333,365,556,834,834,834,611,667,667,667,667,667,667,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,500,556,556,556,556,278,278,278,278,556,556,556,556,556,556,556,584,611,556,556,556,556,500,556,500];
const W_BOLD = [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584,761,556,0,278,556,500,1000,556,556,333,1000,667,333,1000,0,611,0,0,278,278,500,500,350,556,1000,333,1000,556,333,944,0,500,667,278,333,556,556,556,556,280,556,333,737,370,556,584,333,737,333,400,584,333,333,333,611,556,278,333,333,365,556,834,834,834,611,722,722,722,722,722,722,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,556,556,556,556,556,278,278,278,278,611,611,611,611,611,611,611,584,611,611,611,611,611,556,611,556];
const CP1252 = { 0x20AC:0x80, 0x201A:0x82, 0x0192:0x83, 0x201E:0x84, 0x2026:0x85, 0x2020:0x86, 0x2021:0x87,
  0x02C6:0x88, 0x2030:0x89, 0x0160:0x8A, 0x2039:0x8B, 0x0152:0x8C, 0x017D:0x8E, 0x2018:0x91, 0x2019:0x92,
  0x201C:0x93, 0x201D:0x94, 0x2022:0x95, 0x2013:0x96, 0x2014:0x97, 0x02DC:0x98, 0x2122:0x99, 0x0161:0x9A,
  0x203A:0x9B, 0x0153:0x9C, 0x017E:0x9E, 0x0178:0x9F };

/* Text → Windows-1252 bytes (as a string of char codes 0–255). */
function enc(text) {
  const t = String(text ?? "")
    .replace(/\u2713\uFE0F?\s?/g, "")        // ✓
    .replace(/\u2192/g, "->").replace(/\u2265/g, ">=").replace(/\u2264/g, "<=")
    .replace(/[\u00A0\u2007\u202F]/g, " ");
  let out = "";
  for (const ch of t) {
    const c = ch.codePointAt(0);
    if ((c >= 32 && c < 127) || (c >= 0xA0 && c <= 0xFF)) out += String.fromCharCode(c);
    else if (CP1252[c]) out += String.fromCharCode(CP1252[c]);
    else if (c === 10 || c === 9) out += " ";
    /* anything else (emoji, symbols) is left out */
  }
  return out.replace(/ {2,}/g, " ");
}

function widthOf(bytes, size, bold) {
  const w = bold ? W_BOLD : W_REG;
  let n = 0;
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes.charCodeAt(i);
    n += c >= 32 ? (w[c - 32] || 556) : 0;
  }
  return n * size / 1000;
}

function wrap(bytes, size, bold, maxW) {
  const words = bytes.split(" ").filter(Boolean);
  const lines = [];
  let cur = "";
  for (const w of words) {
    const next = cur ? cur + " " + w : w;
    if (!cur || widthOf(next, size, bold) <= maxW) { cur = next; continue; }
    lines.push(cur); cur = w;
  }
  if (cur) lines.push(cur);
  return lines.length ? lines : [""];
}

function pdfStr(bytes) {
  let s = "(";
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes.charCodeAt(i);
    if (c === 40 || c === 41 || c === 92) s += "\\" + bytes[i];
    else if (c < 32 || c > 126) s += "\\" + c.toString(8).padStart(3, "0");
    else s += bytes[i];
  }
  return s + ")";
}

const PAGE_W = 612, PAGE_H = 792, M_L = 60, M_R = 60, M_TOP = 64, M_BOT = 64;
const TEXT_W = PAGE_W - M_L - M_R;

/* blocks: [{ kind:"title"|"meta"|"note"|"h1"|"h"|"p"|"li"|"strongH"|"strongP"|"space", text }]
   footer: function(pageNo, pageCount) → text */
export function buildPdf(blocks, { title = "PLUJ", footer } = {}) {
  const pages = [];
  let page = null, y = 0;
  const newPage = () => { page = { bg: [], fg: [] }; pages.push(page); y = PAGE_H - M_TOP; };
  newPage();

  const STY = {
    title:   { size: 18, lead: 24, bold: true,  color: "0 0 0",          before: 0,  after: 4 },
    meta:    { size: 9,  lead: 12, bold: false, color: "0.35 0.35 0.4",  before: 0,  after: 0 },
    note:    { size: 9,  lead: 12, bold: false, color: "0.47 0.21 0.06", before: 4,  after: 2 },
    h1:      { size: 14, lead: 18, bold: true,  color: "0 0 0",          before: 14, after: 4 },
    h:       { size: 11, lead: 14, bold: true,  color: "0 0 0",          before: 9,  after: 2 },
    p:       { size: 9.5, lead: 13.5, bold: false, color: "0.15 0.15 0.18", before: 0, after: 2 },
    li:      { size: 9.5, lead: 13.5, bold: false, color: "0.1 0.12 0.28", before: 0, after: 2, indent: 12 },
    strongH: { size: 10.5, lead: 14, bold: true, color: "0 0 0",          before: 11, after: 2, box: true },
    strongP: { size: 9.5, lead: 13.5, bold: true, color: "0 0 0",         before: 0, after: 2, box: true },
  };

  let boxOpen = null;    // {page, top}
  const closeBox = (bottom) => {
    if (!boxOpen) return;
    const p = boxOpen.page, top = boxOpen.top;
    p.bg.push("0.96 0.96 0.9 rg 0.55 0.5 0.3 RG 0.8 w " + (M_L - 6) + " " + (bottom - 4).toFixed(2) + " " +
              (TEXT_W + 12) + " " + (top - bottom + 8).toFixed(2) + " re B");
    boxOpen = null;
  };

  for (const b of blocks) {
    if (b.kind === "space") { y -= b.h || 8; continue; }
    const st = STY[b.kind] || STY.p;
    /* Each conspicuous section gets its own box. */
    if (boxOpen && (!st.box || b.kind === "strongH")) closeBox(y + 2);
    const bytes = enc(b.kind === "strongH" ? String(b.text).toUpperCase() : b.text);
    const indent = st.indent || 0;
    const lines = wrap(bytes, st.size, st.bold, TEXT_W - indent);
    y -= st.before;
    /* Keep a heading with at least two lines of what follows. */
    const need = (b.kind === "h" || b.kind === "h1" || b.kind === "strongH") ? st.lead + 30 : st.lead;
    if (y - need < M_BOT) { if (boxOpen) closeBox(y + 2); newPage(); }
    if (st.box && !boxOpen) boxOpen = { page, top: y + 2 };
    lines.forEach((ln, i) => {
      if (y - st.lead < M_BOT - 4) {
        if (boxOpen) { closeBox(y + 2); }
        newPage();
        if (st.box) boxOpen = { page, top: y + 2 };
      }
      y -= st.lead;
      const x = M_L + indent;
      if (b.kind === "li" && i === 0) {
        page.fg.push("BT /F1 " + st.size + " Tf " + st.color + " rg " + M_L + " " + y.toFixed(2) + " Td " + pdfStr("\x95") + " Tj ET");
      }
      page.fg.push("BT /" + (st.bold ? "F2" : "F1") + " " + st.size + " Tf " + st.color + " rg " +
                   x + " " + y.toFixed(2) + " Td " + pdfStr(ln) + " Tj ET");
    });
    y -= st.after;
  }
  if (boxOpen) closeBox(y + 2);

  const n = pages.length;
  pages.forEach((p, i) => {
    if (footer) {
      const f = enc(footer(i + 1, n));
      p.fg.push("BT /F1 8 Tf 0.45 0.45 0.5 rg " + M_L + " 36 Td " + pdfStr(f) + " Tj ET");
    }
  });

  /* Objects: 1 catalog, 2 pages, 3 font, 4 bold font, 5 info, then page + content pairs. */
  const objs = [];
  const kids = pages.map((_, i) => (6 + i * 2) + " 0 R").join(" ");
  objs[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objs[2] = "<< /Type /Pages /Kids [" + kids + "] /Count " + n + " >>";
  objs[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
  objs[4] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>";
  const d = new Date();
  const pad = (x) => String(x).padStart(2, "0");
  const stamp = "D:" + d.getUTCFullYear() + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate()) + pad(d.getUTCHours()) + pad(d.getUTCMinutes()) + pad(d.getUTCSeconds()) + "Z";
  objs[5] = "<< /Title " + pdfStr(enc(title)) + " /Author (PLUJ) /Producer (pluj.us) /CreationDate (" + stamp + ") >>";
  pages.forEach((p, i) => {
    const pageObj = 6 + i * 2, contentObj = pageObj + 1;
    const stream = p.bg.concat(p.fg).join("\n");
    objs[pageObj] = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 " + PAGE_W + " " + PAGE_H + "] " +
                    "/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents " + contentObj + " 0 R >>";
    objs[contentObj] = "<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream";
  });

  let out = "%PDF-1.4\n%\xE2\xE3\xCF\xD3\n";
  const offsets = [];
  for (let i = 1; i < objs.length; i++) {
    offsets[i] = out.length;
    out += i + " 0 obj\n" + objs[i] + "\nendobj\n";
  }
  const xref = out.length;
  out += "xref\n0 " + objs.length + "\n0000000000 65535 f \n";
  for (let i = 1; i < objs.length; i++) out += String(offsets[i]).padStart(10, "0") + " 00000 n \n";
  out += "trailer\n<< /Size " + objs.length + " /Root 1 0 R /Info 5 0 R >>\nstartxref\n" + xref + "\n%%EOF\n";

  const bytes = new Uint8Array(out.length);
  for (let i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i) & 0xFF;
  return bytes;
}

export function saveBytes(bytes, filename) {
  const blob = new Blob([bytes], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename; a.rel = "noopener";
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
