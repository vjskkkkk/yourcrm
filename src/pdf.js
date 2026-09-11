/**
 * Daily Business Review — PDF renderer.
 * ====================================
 * Turns the object from report.js into an A4 document with pdf-lib. No headless
 * browser, so this runs on the Workers free plan and costs nothing per report.
 *
 * The layout is a small flow engine rather than absolute placement: every draw
 * helper advances a `y` cursor and asks for a page break when it would run off
 * the bottom, so sections grow and shrink with the data without anyone having
 * to re-measure the page.
 *
 * Encoding, the one real trap: the PDF standard fonts are WinAnsi, which has no
 * rupee sign and none of the punctuation that creeps in from pasted notes.
 * pdf-lib throws on the first unencodable character, which would take the whole
 * evening's report down over one stray glyph in one lead's notes. Everything
 * user-typed therefore goes through win() on the way in.
 */
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { fmtINR, fmtINRFull, fmtDayKey, reportHeadline } from "./report.js";
import { DBR_LOGO_JPG_BASE64 } from "./logo.js";

/* ---------- page geometry (A4, in points) ---------- */
const PAGE_W = 595.28, PAGE_H = 841.89;
const M = { left: 46, right: 46, top: 44, bottom: 48 };
const CONTENT_W = PAGE_W - M.left - M.right;

/* ---------- palette ----------
   Mirrors the board's light theme so the report reads as the same product. */
const INK = rgb(0.11, 0.13, 0.16);
const MUTED = rgb(0.42, 0.46, 0.51);
const FAINT = rgb(0.58, 0.62, 0.66);
const RULE = rgb(0.85, 0.87, 0.89);
const BAND = rgb(0.96, 0.965, 0.97);
const ACCENT = rgb(0.91, 0.45, 0.05);
const WON = rgb(0.09, 0.5, 0.31);
const LOST = rgb(0.75, 0.18, 0.18);
const SLA_RGB = { red: LOST, orange: rgb(0.84, 0.37, 0.06), yellow: rgb(0.72, 0.53, 0.04), amber: rgb(0.6, 0.5, 0.15), green: WON, neutral: FAINT };

/* ---------- WinAnsi sanitising ----------
   Map what we can to a sensible ASCII equivalent, drop the rest. Silent loss of
   an exotic glyph beats a failed report. */
const CHAR_MAP = {
  "₹": "Rs", "€": "EUR", "£": "GBP",
  "‘": "'", "’": "'", "‚": "'", "‛": "'",
  "“": '"', "”": '"', "„": '"',
  "–": "-", "—": "-", "−": "-", "‐": "-", "‑": "-",
  "•": "-", "·": "-", "…": "...", " ": " ",
  "‹": "<", "›": ">", "«": "<<", "»": ">>",
  "™": "(TM)", "®": "(R)", "©": "(c)", "→": "->", "←": "<-",
  "\t": "  ",
};
export function win(s) {
  let out = "";
  for (const ch of String(s == null ? "" : s)) {
    if (CHAR_MAP[ch] !== undefined) { out += CHAR_MAP[ch]; continue; }
    const c = ch.codePointAt(0);
    if (c === 10 || c === 13) { out += " "; continue; }
    if (c >= 32 && c <= 126) { out += ch; continue; }
    // Latin-1 printable range survives WinAnsi; anything above it does not.
    if (c >= 160 && c <= 255) { out += ch; continue; }
    out += "";
  }
  return out;
}

/* ---------- the flow engine ---------- */
class Doc {
  constructor(pdf, fonts, meta) {
    this.pdf = pdf; this.f = fonts; this.meta = meta;
    this.pages = []; this.page = null; this.y = 0;
    this.newPage();
  }
  newPage() {
    this.page = this.pdf.addPage([PAGE_W, PAGE_H]);
    this.pages.push(this.page);
    this.y = PAGE_H - M.top;
    if (this.pages.length > 1) this.y -= 6;
    return this.page;
  }
  /** Reserve `h` points; break first if they will not fit. */
  need(h) { if (this.y - h < M.bottom + 18) this.newPage(); }
  gap(h) { this.y -= h; }

  width(text, size, bold) { return (bold ? this.f.bold : this.f.reg).widthOfTextAtSize(win(text), size); }

  /** Word-wrapped paragraph. Returns the height consumed. */
  para(t, { x = M.left, size = 9.5, bold = false, color = INK, maxW = CONTENT_W, lead = 12.5 } = {}) {
    const font = bold ? this.f.bold : this.f.reg;
    const lines = wrap(win(t), font, size, maxW);
    for (const ln of lines) {
      this.need(lead);
      this.page.drawText(ln, { x, y: this.y - size, size, font, color });
      this.y -= lead;
    }
    return lines.length * lead;
  }
  rule(color = RULE, h = 0.6) {
    this.page.drawRectangle({ x: M.left, y: this.y, width: CONTENT_W, height: h, color });
  }
}

function wrap(text, font, size, maxW) {
  const words = String(text).split(/\s+/).filter(Boolean);
  if (!words.length) return [""];
  const lines = []; let cur = "";
  for (let w of words) {
    // A single unbreakable token longer than the column (a URL, a long code)
    // would otherwise overflow the cell silently.
    while (font.widthOfTextAtSize(w, size) > maxW) {
      let cut = w.length - 1;
      while (cut > 1 && font.widthOfTextAtSize(w.slice(0, cut) + "-", size) > maxW) cut--;
      if (cur) { lines.push(cur); cur = ""; }
      lines.push(w.slice(0, cut) + "-");
      w = w.slice(cut);
    }
    const next = cur ? cur + " " + w : w;
    if (font.widthOfTextAtSize(next, size) <= maxW) cur = next;
    else { if (cur) lines.push(cur); cur = w; }
  }
  if (cur) lines.push(cur);
  return lines;
}
function clip(text, font, size, maxW) {
  let t = String(text);
  if (font.widthOfTextAtSize(t, size) <= maxW) return t;
  while (t.length > 1 && font.widthOfTextAtSize(t + "...", size) > maxW) t = t.slice(0, -1);
  return t + "...";
}

/* ---------- section + table helpers ---------- */
let SECTION = 0;
function section(d, title) {
  d.need(46);
  d.gap(16);
  SECTION += 1;
  const label = `${String(SECTION).padStart(2, "0")}`;
  d.page.drawText(label, { x: M.left, y: d.y - 10, size: 9, font: d.f.bold, color: ACCENT });
  d.page.drawText(win(title.toUpperCase()), { x: M.left + 22, y: d.y - 10, size: 10.5, font: d.f.bold, color: INK });
  d.y -= 15;
  d.rule(RULE, 0.8);
  d.y -= 9;
}
/** A muted line for a section with nothing in it. Never leave a heading bare —
 *  a blank section reads as a broken report, not as a quiet day. */
function empty(d, msg) {
  d.para(msg, { size: 9, color: FAINT, lead: 12 });
}

/**
 * cols: [{ label, width (fraction of CONTENT_W), align: "l"|"r", key|get, color }]
 */
function table(d, cols, rows, { size = 8.5, pad = 5, headRepeat = true } = {}) {
  const widths = cols.map((c) => c.width * CONTENT_W);
  const xs = []; let acc = M.left;
  for (const w of widths) { xs.push(acc); acc += w; }

  const drawHead = () => {
    const h = size + pad * 2;
    d.need(h + 14);
    d.page.drawRectangle({ x: M.left, y: d.y - h + 3, width: CONTENT_W, height: h, color: BAND });
    cols.forEach((c, i) => {
      const t = win(c.label);
      const tw = d.f.bold.widthOfTextAtSize(t, size - 0.5);
      const x = c.align === "r" ? xs[i] + widths[i] - tw - pad : xs[i] + pad;
      d.page.drawText(t, { x, y: d.y - size - pad + 5, size: size - 0.5, font: d.f.bold, color: MUTED });
    });
    d.y -= h;
  };
  drawHead();

  rows.forEach((row, ri) => {
    // Measure the tallest cell first so a wrapped cell cannot run into the next row.
    const cells = cols.map((c, i) => {
      const raw = c.get ? c.get(row) : row[c.key];
      const text = win(raw == null ? "" : String(raw));
      const font = c.bold ? d.f.bold : d.f.reg;
      const inner = widths[i] - pad * 2;
      return { text, font, lines: c.wrap ? wrap(text, font, size, inner) : [clip(text, font, size, inner)], inner };
    });
    const lineH = size + 3.5;
    const h = Math.max(...cells.map((c) => c.lines.length)) * lineH + pad * 1.6;
    if (d.y - h < M.bottom + 18) { d.newPage(); if (headRepeat) drawHead(); }
    if (ri % 2 === 1) d.page.drawRectangle({ x: M.left, y: d.y - h + 3, width: CONTENT_W, height: h, color: rgb(0.985, 0.985, 0.99) });

    cells.forEach((cell, i) => {
      const c = cols[i];
      const color = typeof c.color === "function" ? c.color(row) : c.color || INK;
      cell.lines.forEach((ln, li) => {
        const tw = cell.font.widthOfTextAtSize(ln, size);
        const x = c.align === "r" ? xs[i] + widths[i] - tw - pad : xs[i] + pad;
        d.page.drawText(ln, { x, y: d.y - size - pad * 0.6 - li * lineH + 1, size, font: cell.font, color });
      });
    });
    d.y -= h;
    d.page.drawRectangle({ x: M.left, y: d.y + 2, width: CONTENT_W, height: 0.4, color: RULE });
  });
  d.y -= 2;
}

/* ---------- the document ---------- */
export async function renderReportPDF(r, opts = {}) {
  const orgName = opts.orgName || "Koochie — Sports Infra & Terralux";
  const title = opts.title || "Daily Business Report";
  SECTION = 0;

  const pdf = await PDFDocument.create();
  pdf.setTitle(`${title} — ${r.dateLabel}`);
  pdf.setAuthor(orgName);
  pdf.setSubject(reportHeadline(r));
  pdf.setCreator("Koochie CRM");
  pdf.setProducer("Koochie CRM");
  pdf.setCreationDate(new Date(r.generatedAt));

  const fonts = { reg: await pdf.embedFont(StandardFonts.Helvetica), bold: await pdf.embedFont(StandardFonts.HelveticaBold) };
  const d = new Doc(pdf, fonts, { title, orgName });

  let logo = null;
  try { logo = await pdf.embedJpg(base64ToBytes(DBR_LOGO_JPG_BASE64)); } catch (e) { logo = null; }

  /* masthead */
  if (logo) {
    const lw = 96, lh = (logo.height / logo.width) * lw;
    d.page.drawImage(logo, { x: M.left, y: d.y - lh + 6, width: lw, height: lh });
  }
  const tw = fonts.bold.widthOfTextAtSize(win(title.toUpperCase()), 15);
  d.page.drawText(win(title.toUpperCase()), { x: PAGE_W - M.right - tw, y: d.y - 8, size: 15, font: fonts.bold, color: INK });
  const sub = win(orgName);
  const sw = fonts.reg.widthOfTextAtSize(sub, 9);
  d.page.drawText(sub, { x: PAGE_W - M.right - sw, y: d.y - 21, size: 9, font: fonts.reg, color: MUTED });
  d.y -= 34;
  d.page.drawRectangle({ x: M.left, y: d.y, width: CONTENT_W, height: 1.6, color: ACCENT });
  d.y -= 16;

  /* date + one-line summary */
  d.page.drawText(win(r.dateLabel), { x: M.left, y: d.y - 12, size: 17, font: fonts.bold, color: INK });
  const hl = win(reportHeadline(r));
  const hw = fonts.reg.widthOfTextAtSize(hl, 9.5);
  d.page.drawText(hl, { x: PAGE_W - M.right - hw, y: d.y - 9, size: 9.5, font: fonts.reg, color: MUTED });
  d.y -= 22;

  /* ---- 01 at a glance ---- */
  section(d, "At a glance");
  const tiles = [
    { k: "Pipeline value", v: fmtINR(r.headline.pipelineValue) },
    { k: "Open deals", v: String(r.headline.openDeals) },
    { k: "Win rate", v: r.headline.winRatePct + "%" },
    { k: "Won to date", v: `${r.headline.wonCount} / ${fmtINR(r.headline.wonValue)}` },
    { k: "Open tasks", v: String(r.headline.openTasks) },
    { k: "SLA overdue", v: String(r.headline.overdueSla), color: r.headline.overdueSla ? LOST : INK },
  ];
  const tileW = CONTENT_W / 3, tileH = 38;
  for (let i = 0; i < tiles.length; i++) {
    const col = i % 3, row = Math.floor(i / 3);
    if (col === 0 && row > 0) d.y -= tileH;
    const x = M.left + col * tileW, y = d.y - tileH + 6;
    d.page.drawRectangle({ x, y, width: tileW - 8, height: tileH - 6, color: BAND });
    d.page.drawText(win(tiles[i].k.toUpperCase()), { x: x + 8, y: y + tileH - 20, size: 6.5, font: fonts.bold, color: MUTED });
    d.page.drawText(win(tiles[i].v), { x: x + 8, y: y + 8, size: 12.5, font: fonts.bold, color: tiles[i].color || INK });
  }
  d.y -= tileH + 4;

  /* ---- 02 active projects (from the Gantt) ---- */
  section(d, "Projects under execution");
  if (!r.activeProjects.length) empty(d, "No execution schedule is currently open. Projects appear here once a lead has a Gantt schedule with unfinished tasks.");
  else
    table(d, [
      { label: "Project", width: 0.24, key: "company", bold: true, wrap: true },
      { label: "Owner", width: 0.10, get: (x) => x.owner || "-", color: MUTED },
      { label: "Window", width: 0.21, get: (x) => fmtRange(x.start, x.end), color: MUTED },
      { label: "Done", width: 0.12, align: "r", get: (x) => `${x.progress.done}/${x.progress.total} (${x.progress.pct}%)` },
      { label: "Overdue", width: 0.09, align: "r", get: (x) => (x.overdueCount ? String(x.overdueCount) : "-"), color: (x) => (x.overdueCount ? LOST : FAINT), bold: true },
      { label: "Next up", width: 0.24, get: (x) => (x.nextTask ? `${x.nextTask.text} (${fmtRange(x.nextTask.start)})` : "-"), wrap: true, color: MUTED },
    ], r.activeProjects);

  /* ---- 03 execution tasks ---- */
  section(d, "Execution tasks");
  const taskCols = (dateLabel) => [
    { label: "Project", width: 0.26, key: "company", bold: true, wrap: true },
    { label: "Task", width: 0.46, get: (x) => (x.parent ? `${x.parent} - ${x.text}` : x.text), wrap: true },
    { label: dateLabel, width: 0.28, align: "r", get: (x) => fmtRange(x.start, x.end), color: MUTED },
  ];
  subhead(d, `Overdue (${r.tasks.overdue.length})`, r.tasks.overdue.length ? LOST : MUTED);
  if (!r.tasks.overdue.length) empty(d, "Nothing overdue.");
  else table(d, taskCols("Was due"), r.tasks.overdue);
  subhead(d, `Due today (${r.tasks.today.length})`);
  if (!r.tasks.today.length) empty(d, "No tasks scheduled for today.");
  else table(d, taskCols("Window"), r.tasks.today);
  subhead(d, `Next 7 days (${r.tasks.upcoming.length})`);
  if (!r.tasks.upcoming.length) empty(d, "Nothing scheduled in the coming week.");
  else table(d, taskCols("Starts"), r.tasks.upcoming);

  /* ---- 04 new leads ---- */
  section(d, "New leads today");
  if (!r.newLeads.length) empty(d, "No new leads were booked today.");
  else table(d, leadCols(), r.newLeads);

  /* ---- 05 worked on today ---- */
  section(d, "Leads worked on today");
  if (!r.movedToday.length) empty(d, "No existing lead was updated today.");
  else
    table(d, [
      { label: "Company", width: 0.3, key: "company", bold: true, wrap: true },
      { label: "Now at", width: 0.24, get: (x) => `${String(x.stage).padStart(2, "0")} ${x.stageName}`, color: MUTED },
      { label: "Owner", width: 0.16, get: (x) => x.owner || "-", color: MUTED },
      { label: "Product", width: 0.14, key: "product", color: MUTED },
      { label: "Value", width: 0.16, align: "r", get: (x) => fmtINR(x.value), bold: true },
    ], r.movedToday);

  /* ---- 06 design & quote ---- */
  section(d, "Design & quote in progress");
  if (!r.designQuote.length) empty(d, "Nothing sitting in Design Preparation, Quote Preparation or Quote Shared.");
  else
    table(d, [
      { label: "Company", width: 0.28, key: "company", bold: true, wrap: true },
      { label: "Stage", width: 0.22, get: (x) => `${String(x.stage).padStart(2, "0")} ${x.stageName}`, color: MUTED },
      { label: "Owner", width: 0.14, get: (x) => x.owner || "-", color: MUTED },
      { label: "Age", width: 0.1, align: "r", get: (x) => `${x.ageDays}d` },
      { label: "SLA", width: 0.12, get: (x) => x.slaWord, color: (x) => SLA_RGB[x.sla] || INK, bold: true },
      { label: "Value", width: 0.14, align: "r", get: (x) => fmtINR(x.value), bold: true },
    ], r.designQuote);

  /* ---- 07 priority in negotiation ---- */
  section(d, "Priority leads in negotiation & final revision");
  if (!r.negotiation.priority.length) empty(d, "No lead in Negotiation or Final Revision is flagged priority.");
  else table(d, leadCols(true), r.negotiation.priority);
  if (r.negotiation.otherCount)
    d.para(`Plus ${r.negotiation.otherCount} more lead${r.negotiation.otherCount === 1 ? "" : "s"} at these stages, not flagged priority, worth ${fmtINR(r.negotiation.otherValue)}.`,
      { size: 8.5, color: MUTED, lead: 12 });

  /* ---- 08 closed today ---- */
  section(d, "Closed today");
  const closedAny = r.closedToday.won.length + r.closedToday.lost.length;
  if (!closedAny) empty(d, "No deal was marked won or lost today.");
  else {
    if (r.closedToday.won.length) {
      subhead(d, `Won (${r.closedToday.won.length})`, WON);
      table(d, leadCols(), r.closedToday.won);
    }
    if (r.closedToday.lost.length) {
      subhead(d, `Lost (${r.closedToday.lost.length})`, LOST);
      table(d, leadCols(), r.closedToday.lost);
    }
  }

  /* ---- 09 pipeline by stage ---- */
  section(d, "Open pipeline by stage");
  d.para("Grouped by pipeline stage. The CRM does not record an expected close date, so these are positions in the funnel, not a dated forecast.",
    { size: 8, color: FAINT, lead: 11 });
  d.gap(4);
  for (const b of r.prospects.buckets) {
    if (!b.rows.length) continue;
    subhead(d, `${b.label} - ${b.rows.length} lead${b.rows.length === 1 ? "" : "s"}${b.total ? ", " + fmtINR(b.total) : ", no value recorded"}`);
    table(d, [
      { label: "Project", width: 0.38, key: "company", bold: true, wrap: true },
      { label: "Product", width: 0.16, key: "product", color: MUTED },
      { label: "Owner", width: 0.16, get: (x) => x.owner || "-", color: MUTED },
      { label: "Stage", width: 0.12, align: "r", get: (x) => String(x.stage).padStart(2, "0"), color: MUTED },
      { label: "Value (INR)", width: 0.18, align: "r", get: (x) => fmtINRFull(x.value) },
    ], b.rows.slice(0, 40));
    if (b.rows.length > 40) d.para(`... and ${b.rows.length - 40} more in this group.`, { size: 8, color: FAINT, lead: 11 });
  }
  d.need(22);
  d.gap(6);
  d.page.drawRectangle({ x: M.left, y: d.y - 16, width: CONTENT_W, height: 20, color: BAND });
  d.page.drawText(win("TOTAL OPEN PIPELINE"), { x: M.left + 6, y: d.y - 10, size: 9, font: fonts.bold, color: MUTED });
  const totT = win(fmtINRFull(r.prospects.total) + "   (" + fmtINR(r.prospects.total) + ")");
  const totW = fonts.bold.widthOfTextAtSize(totT, 10);
  d.page.drawText(totT, { x: PAGE_W - M.right - totW - 6, y: d.y - 10.5, size: 10, font: fonts.bold, color: INK });
  d.y -= 22;

  /* ---- 10 team ---- */
  section(d, "Team activity today");
  d.para(`${r.team.completedCount} task${r.team.completedCount === 1 ? "" : "s"} completed today, ${r.team.addedToday} added, ${r.team.openCount} still open across ${r.team.memberCount} member${r.team.memberCount === 1 ? "" : "s"}.`,
    { size: 9, lead: 13 });
  d.gap(2);
  if (!r.team.completed.length) empty(d, "Nothing was ticked off the shared to-do list today.");
  else
    for (const p of r.team.completed) {
      d.need(26);
      d.gap(4);
      d.para(p.name, { size: 9, bold: true, lead: 12 });
      for (const it of p.items) {
        d.need(12);
        d.page.drawText("-", { x: M.left + 8, y: d.y - 8.5, size: 8.5, font: fonts.reg, color: FAINT });
        d.para(it, { x: M.left + 18, size: 8.5, color: MUTED, maxW: CONTENT_W - 18, lead: 11.5 });
      }
    }

  /* ---- 11 strategy projects ---- */
  if (r.strategy.length) {
    section(d, "Strategy projects");
    table(d, [
      { label: "Project", width: 0.46, key: "name", bold: true, wrap: true },
      { label: "Type", width: 0.2, key: "type", color: MUTED },
      { label: "Milestones done", width: 0.17, align: "r", get: (x) => `${x.done}/${x.total}` },
      { label: "Open", width: 0.17, align: "r", get: (x) => String(x.open), color: (x) => (x.open ? INK : FAINT) },
    ], r.strategy);
  }

  /* ---- footers, once the page count is known ---- */
  const total = d.pages.length;
  d.pages.forEach((p, i) => {
    p.drawRectangle({ x: M.left, y: M.bottom + 8, width: CONTENT_W, height: 0.5, color: RULE });
    const left = win(`Generated from the Koochie CRM at ${istStamp(r.generatedAt)} IST`);
    p.drawText(left, { x: M.left, y: M.bottom - 4, size: 7.5, font: fonts.reg, color: FAINT });
    const right = win(`Page ${i + 1} of ${total}`);
    const rw = fonts.reg.widthOfTextAtSize(right, 7.5);
    p.drawText(right, { x: PAGE_W - M.right - rw, y: M.bottom - 4, size: 7.5, font: fonts.reg, color: FAINT });
  });

  return await pdf.save();
}

/** "05 Sep - 17 Sep 2026", dropping the year (and month) that would only repeat.
 *  The long form overflowed the column and was silently clipped to "17 Se...". */
function fmtRange(a, b) {
  if (!a) return "-";
  if (!b || b === a) return fmtDayKey(a);
  const [ay, am] = a.split("-"), [by, bm] = b.split("-");
  const left = ay === by ? (am === bm ? fmtDayKey(a).split(" ")[0] : fmtDayKey(a).slice(0, 6)) : fmtDayKey(a);
  return `${left} - ${fmtDayKey(b)}`;
}
function subhead(d, t, color) {
  d.need(20);
  d.gap(7);
  d.page.drawText(win(t), { x: M.left, y: d.y - 8, size: 8.5, font: d.f.bold, color: color || MUTED });
  d.y -= 13;
}
function leadCols(showPriority) {
  return [
    { label: "Company", width: showPriority ? 0.28 : 0.3, key: "company", bold: true, wrap: true },
    { label: "Contact", width: 0.18, get: (x) => x.contact || "-", color: MUTED },
    { label: "Owner", width: 0.14, get: (x) => x.owner || "-", color: MUTED },
    { label: "Product", width: 0.13, key: "product", color: MUTED },
    ...(showPriority ? [{ label: "Stage", width: 0.12, get: (x) => `${String(x.stage).padStart(2, "0")} ${x.stageName}`, color: MUTED }] : []),
    { label: "Value", width: showPriority ? 0.15 : 0.25, align: "r", get: (x) => fmtINR(x.value), bold: true },
  ];
}
function istStamp(iso) {
  const t = new Date(new Date(iso).getTime() + 330 * 60 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(t.getUTCDate())}/${p(t.getUTCMonth() + 1)} ${p(t.getUTCHours())}:${p(t.getUTCMinutes())}`;
}
function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
