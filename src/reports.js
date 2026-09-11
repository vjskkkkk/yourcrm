/**
 * Daily report — build, store, serve.
 * ==================================
 * The cron builds the day's report and files it. Nothing is sent anywhere; this
 * module's whole job is to make sure that by 18:30 IST a finished report for
 * today exists and can be fetched — by a person, or by another agent.
 *
 * Storage is D1, as base64 in a row. R2 or KV would be the textbook answer for
 * binary, but both mean another binding to provision, and at ~27KB a day this
 * is about 10MB a year against a 5GB free tier. It also matches how the app
 * already stores board/todos/projects, so there is one storage story, not two.
 *
 * Each day is stored twice over: the PDF for a human, and the report's
 * structured JSON for an agent. A model asked to reason about the pipeline
 * should read the JSON — parsing prose back out of a PDF to recover numbers we
 * already had in a clean shape would be silly.
 */
import { buildReport, reportHeadline, istDayKey } from "./report.js";
import { renderReportPDF } from "./pdf.js";

/** Days of history to keep. Past this the row is dropped on the next run. */
export const RETENTION_DAYS = 180;

export const DEFAULT_SETTINGS = {
  title: "Daily Business Report",
  orgName: "Koochie Sports & Infrastructure Division",
};

/* ---------- settings (D1 key/value) ---------- */
export async function getSetting(env, key) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?1").bind(key).first();
  return row ? row.value : null;
}
export async function putSetting(env, key, value) {
  await env.DB.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3) " +
      "ON CONFLICT(key) DO UPDATE SET value = ?2, updated_at = ?3"
  ).bind(key, String(value), new Date().toISOString()).run();
}
export async function getReportSettings(env) {
  const raw = await getSetting(env, "report_settings");
  try { return { ...DEFAULT_SETTINGS, ...(raw ? JSON.parse(raw) : {}) }; }
  catch (e) { return { ...DEFAULT_SETTINGS }; }
}
export async function putReportSettings(env, patch) {
  const next = { ...(await getReportSettings(env)), ...patch };
  await putSetting(env, "report_settings", JSON.stringify(next));
  return next;
}

/* ---------- base64 ---------- */
/** String.fromCharCode(...bytes) overflows the argument limit well below the
 *  size of a real report, so the conversion is chunked. */
export function bytesToBase64(bytes) {
  let s = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  return btoa(s);
}
export function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/* ---------- data ---------- */
async function blob(env, table) {
  const row = await env.DB.prepare(`SELECT data FROM ${table} WHERE id = 1`).first();
  try {
    const v = JSON.parse((row && row.data) || "[]");
    return Array.isArray(v) ? v : [];
  } catch (e) {
    return [];
  }
}
export async function loadCrmData(env) {
  const [leads, todos, projects, membersRs] = await Promise.all([
    blob(env, "board"),
    blob(env, "todos"),
    blob(env, "projects"),
    env.DB.prepare("SELECT email, name, role FROM users ORDER BY created_at").all(),
  ]);
  return { leads, todos, projects, members: (membersRs && membersRs.results) || [] };
}

/* ---------- build ---------- */
export async function buildReportPdf(env, now = new Date()) {
  const data = await loadCrmData(env);
  const settings = await getReportSettings(env);
  const report = buildReport({ ...data, now });
  const bytes = await renderReportPDF(report, { title: settings.title, orgName: settings.orgName });
  return { report, bytes, settings, filename: `Daily-Business-Report-${report.dayKey}.pdf` };
}

/* ---------- store ---------- */
/**
 * Build today's report and file it. Re-running for a day that already has one
 * replaces it rather than erroring — a manual re-run after correcting a lead
 * should produce a corrected report, not a conflict.
 */
export async function generateAndStore(env, now = new Date()) {
  const { report, bytes, filename } = await buildReportPdf(env, now);
  const dayKey = report.dayKey;
  await env.DB.prepare(
    "INSERT INTO reports (day, filename, pdf_base64, data_json, bytes, headline, generated_at) " +
      "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) " +
      "ON CONFLICT(day) DO UPDATE SET filename = ?2, pdf_base64 = ?3, data_json = ?4, bytes = ?5, " +
      "headline = ?6, generated_at = ?7"
  )
    .bind(dayKey, filename, bytesToBase64(bytes), JSON.stringify(report), bytes.length, reportHeadline(report), new Date().toISOString())
    .run();

  const cutoff = cutoffDay(now, RETENTION_DAYS);
  const pruned = await env.DB.prepare("DELETE FROM reports WHERE day < ?1").bind(cutoff).run();

  return {
    ok: true,
    day: dayKey,
    filename,
    bytes: bytes.length,
    headline: reportHeadline(report),
    prunedBefore: cutoff,
    pruned: (pruned && pruned.meta && pruned.meta.changes) || 0,
  };
}

function cutoffDay(now, days) {
  const d = new Date(`${istDayKey(now)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

/* ---------- read ---------- */
export async function listReports(env, limit = 60) {
  const rs = await env.DB.prepare(
    "SELECT day, filename, bytes, headline, generated_at FROM reports ORDER BY day DESC LIMIT ?1"
  ).bind(Math.max(1, Math.min(365, limit))).all();
  return (rs && rs.results) || [];
}
export async function getReportRow(env, day) {
  if (day === "latest") {
    return env.DB.prepare("SELECT * FROM reports ORDER BY day DESC LIMIT 1").first();
  }
  return env.DB.prepare("SELECT * FROM reports WHERE day = ?1").bind(day).first();
}

/* ---------- agent access ----------
 * A separate bearer token, not the human session cookie. An agent should not be
 * carrying a credential that can also edit the board, and a token can be
 * rotated without anyone changing their password. It is read-only: the token
 * opens the report endpoints and nothing else.
 */
export async function getApiToken(env) {
  return getSetting(env, "report_api_token");
}
export async function rotateApiToken(env) {
  const token = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
  await putSetting(env, "report_api_token", token);
  return token;
}

/* ---------- the cron ---------- */
/**
 * Runs at 13:00 UTC = 18:30 IST. Cloudflare can fire a scheduled event more
 * than once; rebuilding is idempotent, so a repeat simply refreshes the row
 * rather than doing damage. The outcome is recorded either way so the last run
 * can be inspected without digging through logs.
 */
export async function runDaily(env, now = new Date()) {
  let out;
  try {
    out = await generateAndStore(env, now);
  } catch (e) {
    out = { ok: false, day: istDayKey(now), error: String((e && e.message) || e) };
  }
  await putSetting(env, "cron_last_run", JSON.stringify({ at: new Date().toISOString(), ...out }));
  return out;
}
