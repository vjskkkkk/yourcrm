/**
 * Daily Business Review — orchestration.
 * =====================================
 * Everything between "it is 18:30" and "the report is in Roben's inbox":
 * reading the CRM tables, building the report, rendering the PDF, composing the
 * mail, and pushing the Gantt tasks into the shared calendar.
 *
 * The two jobs are deliberately independent. A calendar outage must not stop
 * the report going out, and a malformed lead that breaks the PDF must not stop
 * the calendar syncing, so the cron runs them separately and reports both
 * outcomes.
 */
import { buildReport, reportHeadline, fmtINR, fmtDayKey, istDayKey, scheduleLeaves, isLiveSchedule } from "./report.js";
import { renderReportPDF } from "./pdf.js";
import {
  accessTokenFromRefresh, gmailSend, listManagedEvents, upsertEvent, deleteEvent,
  eventIdFor, exclusiveEnd, YCRM_TAG,
} from "./google.js";

/* ---------- settings (D1 key/value) ---------- */
export const DEFAULT_SETTINGS = {
  enabled: false,
  to: [],
  cc: [],
  subject: "Daily Business Report - {{date}}",
  greeting: "Dear Roben,",
  body:
    "I trust you are well. Please find attached the Daily Business Review report for {{date}} " +
    "for the Koochie Sports and Infrastructure Division.",
  signoff: "",
  title: "Daily Business Report",
  orgName: "Koochie Sports & Infrastructure Division",
  calendarEnabled: false,
};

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
export async function delSetting(env, key) {
  await env.DB.prepare("DELETE FROM settings WHERE key = ?1").bind(key).run();
}

export async function getReportSettings(env) {
  const raw = await getSetting(env, "report_settings");
  let parsed = {};
  try { parsed = raw ? JSON.parse(raw) : {}; } catch (e) { parsed = {}; }
  const s = { ...DEFAULT_SETTINGS, ...parsed };
  s.to = Array.isArray(s.to) ? s.to.filter(Boolean) : [];
  s.cc = Array.isArray(s.cc) ? s.cc.filter(Boolean) : [];
  return s;
}
export async function putReportSettings(env, patch) {
  const cur = await getReportSettings(env);
  const next = { ...cur, ...patch };
  await putSetting(env, "report_settings", JSON.stringify(next));
  return next;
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

/* ---------- the PDF ---------- */
export async function buildReportPdf(env, now = new Date()) {
  const data = await loadCrmData(env);
  const settings = await getReportSettings(env);
  const report = buildReport({ ...data, now });
  const bytes = await renderReportPDF(report, { title: settings.title, orgName: settings.orgName });
  return { report, bytes, settings, filename: `Daily-Business-Report-${report.dayKey}.pdf` };
}

/* ---------- the mail ---------- */
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const fill = (tpl, report) =>
  String(tpl || "")
    .replaceAll("{{date}}", report.dateLabel)
    .replaceAll("{{headline}}", reportHeadline(report))
    .replaceAll("{{pipeline}}", fmtINR(report.headline.pipelineValue));

export function composeEmail(report, settings, { testNote = "" } = {}) {
  const subject = (testNote ? "[TEST] " : "") + fill(settings.subject, report);
  const paras = [fill(settings.greeting, report), fill(settings.body, report)].filter(Boolean);
  if (settings.signoff) paras.push(fill(settings.signoff, report));

  // A short factual line under the message, so the mail is useful on a phone
  // without opening the attachment. Numbers only — nothing interpretive.
  const summary = [
    `New leads today: ${report.newLeads.length}`,
    `Closed today: ${report.closedToday.won.length} won, ${report.closedToday.lost.length} lost`,
    `Execution tasks: ${report.tasks.today.length} due today, ${report.tasks.overdue.length} overdue`,
    `Open pipeline: ${fmtINR(report.headline.pipelineValue)} across ${report.headline.openDeals} deals`,
  ];

  const text = [
    testNote,
    ...paras,
    "",
    "At a glance",
    ...summary.map((s) => `  - ${s}`),
    "",
    "Generated automatically from the Koochie CRM.",
  ].filter((x) => x !== null && x !== undefined).join("\n\n");

  const html =
    `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.55;color:#1c2126">` +
    (testNote ? `<p style="background:#fff4e5;border-left:3px solid #e8730c;padding:10px 12px;margin:0 0 16px"><b>${esc(testNote)}</b></p>` : "") +
    paras.map((p) => `<p>${esc(p)}</p>`).join("") +
    `<table cellpadding="0" cellspacing="0" style="margin:18px 0;border-collapse:collapse">` +
    `<tr><td style="padding:0 0 6px;font-size:11px;letter-spacing:.06em;color:#6b7280"><b>AT A GLANCE</b></td></tr>` +
    summary.map((s) => `<tr><td style="padding:2px 0;color:#374151">${esc(s)}</td></tr>`).join("") +
    `</table>` +
    `<p style="font-size:12px;color:#9ca3af;margin-top:22px">Generated automatically from the Koochie CRM.</p></div>`;

  return { subject, text, html };
}

/**
 * Build and send today's report.
 * @param {object} opts
 *   now        the moment the report is for
 *   to         override recipients (a test send to yourself)
 *   testNote   banner text; its presence also marks the subject [TEST]
 *   force      skip the once-a-day guard
 */
export async function sendDailyReport(env, opts = {}) {
  const now = opts.now || new Date();
  const refresh = await getSetting(env, "google_refresh_token");
  if (!refresh) throw new Error("Google account is not connected. Open Settings and connect it first.");

  const { report, bytes, settings, filename } = await buildReportPdf(env, now);
  const to = (opts.to && opts.to.length ? opts.to : settings.to).filter(Boolean);
  if (!to.length) throw new Error("No recipients configured.");

  const { subject, text, html } = composeEmail(report, settings, { testNote: opts.testNote || "" });
  const accessToken = await accessTokenFromRefresh(env, refresh);
  const sender = (await getSetting(env, "google_account")) || "";

  await gmailSend(accessToken, {
    from: sender ? `${settings.orgName} <${sender}>` : undefined,
    to,
    cc: opts.to && opts.to.length ? [] : settings.cc,
    subject,
    text,
    html,
    attachments: [{ filename, mimeType: "application/pdf", bytes }],
  });

  return { ok: true, to, subject, dayKey: report.dayKey, bytes: bytes.length, headline: reportHeadline(report) };
}

/* ---------- the calendar ---------- */
/** One event per leaf task on a live schedule. Mirrors exactly what the report
 *  counts, because both sit on isLiveSchedule — a lost deal leaves no orphans. */
export function desiredEvents(leads) {
  const out = [];
  for (const lead of leads.filter(isLiveSchedule)) {
    for (const t of scheduleLeaves(lead)) {
      const text = String(t.text || "").trim();
      if (!text || !/^\d{4}-\d{2}-\d{2}$/.test(t.start || "")) continue;
      const end = /^\d{4}-\d{2}-\d{2}$/.test(t.end || "") && t.end >= t.start ? t.end : t.start;
      const label = t.parent ? `${t.parent} - ${text}` : text;
      out.push({
        leadId: String(lead.id),
        taskId: String(t.id),
        summary: `${t.done ? "[Done] " : ""}${lead.company || "Project"} - ${label}`,
        start: t.start,
        end,
        done: !!t.done,
        description: [
          `Project: ${lead.company || "(unnamed)"}`,
          lead.responsible ? `Owner: ${lead.responsible}` : null,
          lead.product ? `Product: ${lead.product}` : null,
          t.parent ? `Task group: ${t.parent}` : null,
          `Status: ${t.done ? "complete" : "outstanding"}`,
          "",
          "Published from the Koochie CRM execution schedule. Changes made here are replaced by the next sync; edit the Gantt chart in the app instead.",
        ].filter(Boolean).join("\n"),
      });
    }
  }
  return out;
}

/**
 * Make the calendar match the Gantt charts. Creates what is missing, updates
 * what moved, removes what no longer exists.
 *
 * Reminders are explicitly off. A first sync can create dozens of events at
 * once, and default reminders would fire a notification for every one of them
 * at every member at the same moment.
 */
export async function syncCalendar(env, opts = {}) {
  const refresh = await getSetting(env, "google_refresh_token");
  if (!refresh) throw new Error("Google account is not connected.");
  const calendarId = await getSetting(env, "google_calendar_id");
  if (!calendarId) throw new Error("No shared calendar yet. Create one from Settings first.");

  const accessToken = await accessTokenFromRefresh(env, refresh);
  const { leads } = await loadCrmData(env);
  const wanted = desiredEvents(leads);

  const byId = new Map();
  for (const w of wanted) byId.set(await eventIdFor(w.leadId, w.taskId), w);

  const existing = await listManagedEvents(accessToken, calendarId);
  const existingIds = new Set(existing.map((e) => e.id));

  let created = 0, updated = 0, removed = 0;
  const errors = [];

  for (const [id, w] of byId) {
    const event = {
      id,
      summary: w.summary,
      description: w.description,
      start: { date: w.start },
      end: { date: exclusiveEnd(w.end) },
      transparency: "transparent", // an all-day task should not read as "busy"
      reminders: { useDefault: false },
      extendedProperties: { private: { [YCRM_TAG]: "1", ycrmLead: w.leadId, ycrmTask: w.taskId } },
    };
    try {
      await upsertEvent(accessToken, calendarId, event);
      if (existingIds.has(id)) updated++; else created++;
    } catch (e) {
      errors.push(`${w.summary}: ${e.message}`);
    }
  }
  for (const e of existing) {
    if (byId.has(e.id)) continue;
    try {
      await deleteEvent(accessToken, calendarId, e.id);
      removed++;
    } catch (err) {
      errors.push(`delete ${e.summary || e.id}: ${err.message}`);
    }
  }

  const result = { ok: errors.length === 0, calendarId, created, updated, removed, total: byId.size, errors };
  await putSetting(env, "calendar_last_sync", JSON.stringify({ at: new Date().toISOString(), ...result }));
  return result;
}

/* ---------- the cron ---------- */
/**
 * Runs at 13:00 UTC = 18:30 IST. Cloudflare can fire a scheduled event more
 * than once, so the day already sent is recorded and a repeat is skipped —
 * management should never get the same report twice.
 */
export async function runDaily(env, now = new Date()) {
  const today = istDayKey(now);
  const settings = await getReportSettings(env);
  const out = { day: today, report: null, calendar: null };

  if (settings.enabled) {
    const last = await getSetting(env, "report_last_sent_day");
    if (last === today) {
      out.report = { skipped: "already sent today" };
    } else {
      try {
        out.report = await sendDailyReport(env, { now });
        await putSetting(env, "report_last_sent_day", today);
      } catch (e) {
        out.report = { error: e.message };
      }
    }
  } else {
    out.report = { skipped: "disabled in settings" };
  }

  if (settings.calendarEnabled) {
    try {
      out.calendar = await syncCalendar(env, { now });
    } catch (e) {
      out.calendar = { error: e.message };
    }
  } else {
    out.calendar = { skipped: "disabled in settings" };
  }

  await putSetting(env, "cron_last_run", JSON.stringify({ at: new Date().toISOString(), ...out }));
  return out;
}

export { fmtDayKey };
