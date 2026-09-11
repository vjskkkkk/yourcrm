/**
 * Google integration — OAuth, Gmail send, Calendar.
 * ================================================
 * Thin request helpers over Google's REST APIs. No SDK: the Workers runtime has
 * fetch and WebCrypto, and the three endpoints we touch are small enough that a
 * dependency would cost more than it saves.
 *
 * Auth model (decided with the account owner):
 *   The OAuth client lives in a Google Cloud project inside the koochieplay.com
 *   Workspace org with the consent screen set to **Internal**. That matters for
 *   two reasons: no app-verification review, and — the one that would actually
 *   have bitten us — refresh tokens do not expire after 7 days the way they do
 *   for an app left in "Testing". The Worker consents once and then runs
 *   unattended.
 *
 *   A Claude connector cannot do this job. That access lives in a chat session;
 *   the 18:30 cron runs when no session exists. Hence the Worker holding its
 *   own refresh token.
 *
 * Secrets (wrangler secret put):  GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET
 * Stored in D1 `settings`:        google_refresh_token, google_calendar_id
 */

const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const GMAIL_SEND = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";
const CAL_BASE = "https://www.googleapis.com/calendar/v3";

/** gmail.send is write-only — it cannot read the mailbox, which is the least
 *  authority that does the job. calendar is read/write because the sync has to
 *  create, update and remove events it previously made. */
export const SCOPES = ["https://www.googleapis.com/auth/gmail.send", "https://www.googleapis.com/auth/calendar"];

export function redirectUri(env) {
  const base = String(env.APP_ORIGIN || "https://yourcrm.vikramjit.workers.dev").replace(/\/+$/, "");
  return `${base}/api/google/callback`;
}

export function authUrl(env, state) {
  const p = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID || "",
    redirect_uri: redirectUri(env),
    response_type: "code",
    scope: SCOPES.join(" "),
    // offline + consent is what actually mints a refresh token. Without
    // prompt=consent Google returns none on a re-authorisation, and the job
    // then dies silently an hour later when the access token expires.
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });
  return `${AUTH_ENDPOINT}?${p}`;
}

async function tokenRequest(env, params) {
  const r = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID || "",
      client_secret: env.GOOGLE_CLIENT_SECRET || "",
      ...params,
    }),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) {
    const detail = body.error_description || body.error || `HTTP ${r.status}`;
    throw new Error(`Google token request failed: ${detail}`);
  }
  return body;
}

export async function exchangeCode(env, code) {
  return tokenRequest(env, { code, grant_type: "authorization_code", redirect_uri: redirectUri(env) });
}
export async function accessTokenFromRefresh(env, refreshToken) {
  const t = await tokenRequest(env, { refresh_token: refreshToken, grant_type: "refresh_token" });
  if (!t.access_token) throw new Error("Google returned no access token");
  return t.access_token;
}

/** Who the stored credential actually belongs to. Used to show the connected
 *  account in Settings, so nobody has to guess which mailbox will send. */
export async function whoAmI(accessToken) {
  const r = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!r.ok) return null;
  const j = await r.json().catch(() => null);
  return j && j.email ? j.email : null;
}

/* ---------- base64 ---------- */
/** String.fromCharCode(...bytes) blows the argument limit on anything bigger
 *  than ~100KB, and a PDF is comfortably past that. Chunk it. */
export function bytesToBase64(bytes) {
  let s = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(s);
}
const b64url = (s) => s.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const utf8b64 = (s) => bytesToBase64(new TextEncoder().encode(s));
/** RFC 2047, for a subject line carrying anything outside ASCII. */
const encodeHeader = (s) => (/^[\x20-\x7E]*$/.test(s) ? s : `=?UTF-8?B?${utf8b64(s)}?=`);
const wrap76 = (s) => (s.match(/.{1,76}/g) || []).join("\r\n");

/* ---------- Gmail ---------- */
/**
 * @param {string} accessToken
 * @param {object} msg  { from, to[], cc[], subject, text, html, attachments[] }
 *        attachments: [{ filename, mimeType, bytes: Uint8Array }]
 */
export async function gmailSend(accessToken, msg) {
  const to = (msg.to || []).filter(Boolean);
  if (!to.length) throw new Error("no recipients");
  const mixed = `mx_${crypto.randomUUID().replace(/-/g, "")}`;
  const alt = `alt_${crypto.randomUUID().replace(/-/g, "")}`;
  const L = [];

  if (msg.from) L.push(`From: ${msg.from}`);
  L.push(`To: ${to.join(", ")}`);
  if (msg.cc && msg.cc.length) L.push(`Cc: ${msg.cc.join(", ")}`);
  L.push(`Subject: ${encodeHeader(msg.subject || "")}`);
  L.push("MIME-Version: 1.0");
  L.push(`Content-Type: multipart/mixed; boundary="${mixed}"`, "");

  // text + html alternative, both base64 so long lines and UTF-8 are safe
  L.push(`--${mixed}`);
  L.push(`Content-Type: multipart/alternative; boundary="${alt}"`, "");
  L.push(`--${alt}`);
  L.push('Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: base64", "");
  L.push(wrap76(utf8b64(msg.text || "")), "");
  if (msg.html) {
    L.push(`--${alt}`);
    L.push('Content-Type: text/html; charset="UTF-8"', "Content-Transfer-Encoding: base64", "");
    L.push(wrap76(utf8b64(msg.html)), "");
  }
  L.push(`--${alt}--`, "");

  for (const a of msg.attachments || []) {
    L.push(`--${mixed}`);
    L.push(`Content-Type: ${a.mimeType || "application/octet-stream"}; name="${a.filename}"`);
    L.push(`Content-Disposition: attachment; filename="${a.filename}"`);
    L.push("Content-Transfer-Encoding: base64", "");
    L.push(wrap76(bytesToBase64(a.bytes)), "");
  }
  L.push(`--${mixed}--`, "");

  const r = await fetch(GMAIL_SEND, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ raw: b64url(bytesToBase64(new TextEncoder().encode(L.join("\r\n")))) }),
  });
  if (!r.ok) {
    const t = await r.text().catch(() => "");
    throw new Error(`Gmail send failed (HTTP ${r.status}): ${t.slice(0, 400)}`);
  }
  return r.json();
}

/* ---------- Calendar ---------- */
async function cal(accessToken, path, init = {}) {
  const r = await fetch(`${CAL_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers || {}),
    },
  });
  if (r.status === 204) return null;
  const body = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(`Calendar ${init.method || "GET"} ${path} failed (HTTP ${r.status}): ${(body.error && body.error.message) || ""}`);
    e.status = r.status;
    throw e;
  }
  return body;
}

export async function createCalendar(accessToken, summary, timeZone = "Asia/Kolkata") {
  return cal(accessToken, "/calendars", {
    method: "POST",
    body: JSON.stringify({ summary, timeZone, description: "Execution tasks published from the Koochie CRM. Edits here are overwritten by the next sync." }),
  });
}

/** Give one person read access. sendNotifications mails them the invitation,
 *  which is the point — it is how the calendar shows up in their list. */
export async function shareCalendar(accessToken, calendarId, email, role = "reader") {
  return cal(accessToken, `/calendars/${encodeURIComponent(calendarId)}/acl?sendNotifications=true`, {
    method: "POST",
    body: JSON.stringify({ role, scope: { type: "user", value: email } }),
  });
}

/** Every event we create is tagged, so the sync can find exactly its own events
 *  and never touch anything a human added to the same calendar. */
export const YCRM_TAG = "ycrm";

export async function listManagedEvents(accessToken, calendarId) {
  const out = [];
  let pageToken;
  do {
    const p = new URLSearchParams({
      privateExtendedProperty: `${YCRM_TAG}=1`,
      maxResults: "2500",
      showDeleted: "false",
      singleEvents: "true",
    });
    if (pageToken) p.set("pageToken", pageToken);
    const body = await cal(accessToken, `/calendars/${encodeURIComponent(calendarId)}/events?${p}`);
    for (const e of body.items || []) out.push(e);
    pageToken = body.nextPageToken;
  } while (pageToken);
  return out;
}

/**
 * Idempotent write. Google accepts a client-supplied event id, so the id is
 * derived from the task and the same task always lands on the same event —
 * a re-run updates in place instead of duplicating. PATCH first because the
 * steady state is "already there"; fall back to insert the first time.
 */
export async function upsertEvent(accessToken, calendarId, event) {
  const enc = encodeURIComponent(calendarId);
  try {
    return await cal(accessToken, `/calendars/${enc}/events/${event.id}`, { method: "PATCH", body: JSON.stringify(event) });
  } catch (e) {
    if (e.status !== 404 && e.status !== 410) throw e;
    return cal(accessToken, `/calendars/${enc}/events`, { method: "POST", body: JSON.stringify(event) });
  }
}

export async function deleteEvent(accessToken, calendarId, eventId) {
  try {
    await cal(accessToken, `/calendars/${encodeURIComponent(calendarId)}/events/${eventId}`, { method: "DELETE" });
  } catch (e) {
    // Already gone is the outcome we wanted.
    if (e.status !== 404 && e.status !== 410) throw e;
  }
}

/** Calendar ids must be base32hex (0-9 a-v). A hex digest already is, so the
 *  SHA-256 of the stable task key can be used directly. */
export async function eventIdFor(leadId, taskId) {
  const data = new TextEncoder().encode(`ycrm:${leadId}:${taskId}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `ycrm${hex.slice(0, 40)}`;
}

/** All-day events end on an EXCLUSIVE date, so a task finishing on the 14th
 *  must be written as ending on the 15th or the calendar drops the last day. */
export function exclusiveEnd(dayKey) {
  const d = new Date(`${dayKey}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
