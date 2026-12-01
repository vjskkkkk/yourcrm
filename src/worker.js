/**
 * yourcrm — Cloudflare Worker
 * ===========================
 * Serves the board (static assets in /public) and a tiny JSON API backed by D1.
 * Data endpoints require a valid signed session cookie, minted by POST
 * /api/login (email + password) or POST /api/signup (email + password + the
 * team invite code, which is the APP_PASSWORD secret).
 *
 * Bindings (see wrangler.toml):
 *   - ASSETS : static asset binding for ./public
 *   - DB     : D1 database
 *              - board/todos/projects: single-row JSON-blob tables
 *              - users: one row per account (PBKDF2-hashed passwords)
 *              - chat_*: relational chat (halls -> rooms -> messages). Unlike the
 *                blob tables, messages are per-row INSERTs; see schema.sql.
 * Secrets (set with `wrangler secret put ...`):
 *   - APP_PASSWORD   : the signup invite code (formerly the shared login password)
 *   - SESSION_SECRET : random string used to sign session cookies
 *   - INTEGRATION_SECRET : shared with the BOQ Maker Worker (koochie-boq); see
 *     "BOQ Maker link" below. The BOQ service binding is in wrangler.toml.
 */

import {
  runDaily, generateAndStore, buildReportPdf, listReports, getReportRow,
  getReportSettings, putReportSettings, getSetting, putSetting,
  getApiToken, rotateApiToken, base64ToBytes, RETENTION_DAYS,
} from "./reports.js";
import { pipelineSummary } from "./report.js";

const COOKIE = "ycrm_sess";
const MAX_AGE = 60 * 60 * 24 * 30; // 30 days, in seconds

// Whitelist of single-row blob tables — table names must NEVER come from input.
const BLOB_TABLES = { board: true, todos: true, projects: true };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      return handleApi(request, env, url.pathname);
    }
    // Static assets (index.html, etc.). Cloudflare usually serves these before
    // the Worker even runs; this is the fallback for any unmatched route.
    return env.ASSETS.fetch(request);
  },

  /**
   * Cron: 0 13 * * * (18:30 IST). Builds the day's report and files it. Never
   * throws — a scheduled handler that rejects is just a line in the logs nobody
   * reads, so the outcome is recorded in the settings table instead, where the
   * app and /api/reports/status can show it.
   */
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      runDaily(env, new Date(event.scheduledTime || Date.now())).catch(async (e) => {
        try {
          await putSetting(env, "cron_last_run", JSON.stringify({ at: new Date().toISOString(), error: String(e && e.message) }));
        } catch (_) {}
      })
    );
  },
};

async function handleApi(request, env, path) {
  if (path === "/api/login") return login(request, env);
  if (path === "/api/signup") return signup(request, env);
  if (path === "/api/logout") return logout();

  // Reports carry their own auth: a signed-in admin, or the read-only bearer
  // token an agent uses. Routed ahead of the session gate, or a token-only
  // client would be turned away for the crime of having no cookie.
  if (path.startsWith("/api/reports")) {
    return handleReports(request, env, await sessionUser(request, env), path);
  }

  // Called by the BOQ Maker Worker over its service binding, never by a
  // browser: carries the shared secret instead of a session cookie.
  if (path.startsWith("/api/integration/")) return handleIntegration(request, env, path);

  // Everything below requires a signed-in user.
  const user = await sessionUser(request, env);
  if (!user) return json({ error: "unauthorized" }, 401);

  if (path === "/api/me") return me(request, env, user);
  if (path === "/api/members") {
    if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
    return members(env);
  }
  const table = { "/api/leads": "board", "/api/todos": "todos", "/api/projects": "projects" }[path];
  if (table) {
    if (request.method === "GET") return getBlob(env, table);
    if (request.method === "PUT" || request.method === "POST") return putBlob(request, env, table);
    return json({ error: "method not allowed" }, 405);
  }
  if (path === "/api/chat" || path.startsWith("/api/chat/")) {
    return handleChat(request, env, user, path);
  }
  if (path === "/api/quote-status") {
    if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
    return quoteStatus(env);
  }
  return json({ error: "not found" }, 404);
}

/* ---------- BOQ Maker link ---------------------------------------------------
 * The BOQ Maker (koochie-boq Worker) prepares quotes. A lead card's "Prepare
 * quote" link opens it; on the first click it reads the lead from
 * /api/integration/leads/:id to prefill the quote. The card's red/green light
 * comes from /api/quote-status, which asks the BOQ Maker which leads have an
 * issued, complete quote.
 *
 * Neither app writes into the other. In particular the BOQ Maker never edits a
 * lead: the board is one blob saved whole by each browser (putBlob), so a
 * server-side edit would be overwritten by the next save. Instead each status
 * entry may carry `sync` (the lead's newest issued quote: title, contact,
 * phone, email, contract value excl. freight and GST), which the board in the
 * browser copies onto the lead and saves (applyQuoteSync in index.html).
 * -------------------------------------------------------------------------- */
const INTEGRATION_HEADER = "X-Integration-Secret";

async function handleIntegration(request, env, path) {
  const supplied = request.headers.get(INTEGRATION_HEADER) || "";
  if (!env.INTEGRATION_SECRET || !supplied || !timingSafeEqual(supplied, env.INTEGRATION_SECRET)) {
    return json({ error: "forbidden" }, 403);
  }
  if (request.method !== "GET") return json({ error: "not found" }, 404);
  const row = await env.DB.prepare("SELECT data FROM board WHERE id = 1").first();
  let leads = [];
  try { leads = JSON.parse((row && row.data) || "[]"); } catch (_) {}
  if (!Array.isArray(leads)) leads = [];

  // The open board, for the BOQ Maker's "link this quote to a CRM lead" picker.
  if (path === "/api/integration/leads") {
    const s = (v) => (typeof v === "string" ? v : "");
    const open = leads.filter((l) => l && l.id && !l.archived);
    return json({ leads: open.map((l) => ({ id: l.id, company: s(l.company), contact: s(l.contact), product: s(l.product), stage: Number(l.stage) || 1, outcome: s(l.outcome) })) });
  }

  // The board's pipeline value and which leads are open, for the BOQ Maker's quotes-in-the-market total.
  if (path === "/api/integration/pipeline") return json(pipelineSummary(leads));

  const m = path.match(/^\/api\/integration\/leads\/([^/]+)$/);
  if (!m) return json({ error: "not found" }, 404);
  let id;
  try { id = decodeURIComponent(m[1]); } catch (_) { return json({ error: "not found" }, 404); }
  const lead = leads.find((l) => l && l.id === id);
  if (!lead) return json({ error: "not found" }, 404);
  // Only what a quote needs; value, stage, owner and the rest stay here.
  const s = (v) => (typeof v === "string" ? v : "");
  return json({ id: lead.id, company: s(lead.company), contact: s(lead.contact), phone: s(lead.phone), email: s(lead.email), product: s(lead.product), notes: s(lead.notes) });
}

async function quoteStatus(env) {
  if (!env.BOQ || !env.INTEGRATION_SECRET) return json({ leads: {}, unavailable: true, reason: "not configured" });
  try {
    const res = await env.BOQ.fetch("https://boq/api/integration/crm/status", { headers: { [INTEGRATION_HEADER]: env.INTEGRATION_SECRET } });
    if (!res.ok) return json({ leads: {}, unavailable: true, reason: `BOQ Maker answered ${res.status}` });
    const body = await res.json();
    return new Response(JSON.stringify({ leads: body.leads || {} }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
  } catch (e) {
    return json({ leads: {}, unavailable: true, reason: String(e && e.message) });
  }
}

/* ---------- stored daily reports -------------------------------------------
 * The cron files a report every evening; these endpoints hand it back. Two
 * shapes per day: the PDF for a person, and the report's structured JSON for an
 * agent. An agent asked to reason about the pipeline should read the JSON —
 * parsing numbers back out of a rendered PDF when we already had them in a
 * clean shape would be daft.
 *
 * Auth is either a signed-in admin, or the read-only bearer token. The token
 * exists so an agent is not carrying a credential that can also edit the board,
 * and so it can be rotated without anyone changing a password.
 * -------------------------------------------------------------------------- */
async function reportsAuth(request, env, user, url) {
  if (user && (await isAdmin(env, user.email))) return "admin";
  const stored = await getApiToken(env);
  if (!stored) return null;
  const header = request.headers.get("Authorization") || "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const supplied = bearer || url.searchParams.get("token") || "";
  return supplied && timingSafeEqual(supplied, stored) ? "token" : null;
}

async function handleReports(request, env, user, path) {
  const url = new URL(request.url);
  const method = request.method;

  // Minting and rotating the token, and editing settings, are admin-only:
  // a read token must never be able to widen its own access.
  const adminOnly = async () => (user && (await isAdmin(env, user.email)));

  if (path === "/api/reports/token" && method === "POST") {
    if (!(await adminOnly())) return json({ error: "admin only" }, 403);
    return json({ token: await rotateApiToken(env) });
  }

  if (path === "/api/reports/settings") {
    if (!(await adminOnly())) return json({ error: "admin only" }, 403);
    if (method === "GET") return json(await getReportSettings(env));
    if (method === "PUT" || method === "POST") {
      let body;
      try { body = await request.json(); } catch (e) { return json({ error: "invalid JSON" }, 400); }
      const clean = {};
      for (const k of ["title", "orgName"]) if (k in body) clean[k] = String(body[k] == null ? "" : body[k]).slice(0, 120);
      return json(await putReportSettings(env, clean));
    }
    return json({ error: "method not allowed" }, 405);
  }

  // Build now, out of schedule. Idempotent: re-running a day replaces its row,
  // so this is also how you get a corrected report after fixing a lead.
  if (path === "/api/reports/generate" && method === "POST") {
    if (!(await adminOnly())) return json({ error: "admin only" }, 403);
    let body = {};
    try { body = await request.json(); } catch (e) {}
    const d = body && body.date;
    const now = d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? new Date(d + "T13:00:00Z") : new Date();
    try { return json(await generateAndStore(env, now)); }
    catch (e) { return json({ error: e.message }, 500); }
  }

  const who = await reportsAuth(request, env, user, url);
  if (!who) return json({ error: "unauthorized" }, 401);

  if (path === "/api/reports/status" && method === "GET") {
    const raw = await getSetting(env, "cron_last_run");
    let lastRun = null;
    try { lastRun = raw ? JSON.parse(raw) : null; } catch (e) {}
    const rows = await listReports(env, 1);
    return json({
      schedule: "0 13 * * * UTC (18:30 IST daily)",
      retentionDays: RETENTION_DAYS,
      tokenConfigured: !!(await getApiToken(env)),
      latest: rows[0] || null,
      lastRun,
    });
  }

  // Live render, nothing stored. For checking a layout change before the
  // evening run bakes it into the record.
  if (path === "/api/reports/preview" && method === "GET") {
    const d = url.searchParams.get("date");
    const now = d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? new Date(d + "T13:00:00Z") : new Date();
    try {
      const { bytes, filename } = await buildReportPdf(env, now);
      return pdfResponse(bytes, filename, url);
    } catch (e) {
      return json({ error: e.message }, 500);
    }
  }

  if (path === "/api/reports" && method === "GET") {
    return json({ reports: await listReports(env, Number(url.searchParams.get("limit")) || 60) });
  }

  // /api/reports/<day|latest>[.json|.pdf]
  const m = path.match(/^\/api\/reports\/([0-9]{4}-[0-9]{2}-[0-9]{2}|latest)(\.json|\.pdf)?$/);
  if (m && method === "GET") {
    const row = await getReportRow(env, m[1]);
    if (!row) return json({ error: "no report for that day" }, 404);
    if (m[2] === ".json" || url.searchParams.get("format") === "json") {
      // Stored as text and returned verbatim: re-parsing only to re-serialise
      // would burn CPU to produce the identical bytes.
      return new Response(row.data_json || "{}", {
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
    return pdfResponse(base64ToBytes(row.pdf_base64 || ""), row.filename || `report-${row.day}.pdf`, url);
  }

  return json({ error: "not found" }, 404);
}

function pdfResponse(bytes, filename, url) {
  // ?download=1 for a save prompt; inline otherwise, so a browser preview and an
  // agent fetch both do the sensible thing.
  const disp = url.searchParams.get("download") ? "attachment" : "inline";
  return new Response(bytes, {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `${disp}; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });
}


/* ---------- blob tables (leads / todos / projects share one shape) ---------- */
async function getBlob(env, table) {
  if (!BLOB_TABLES[table]) return json({ error: "not found" }, 404);
  const row = await env.DB.prepare(`SELECT data FROM ${table} WHERE id = 1`).first();
  const data = row && row.data ? row.data : "[]";
  return new Response(data, {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

async function putBlob(request, env, table) {
  if (!BLOB_TABLES[table]) return json({ error: "not found" }, 404);
  let parsed;
  try {
    parsed = await request.json();
  } catch (e) {
    return json({ error: "invalid JSON" }, 400);
  }
  if (!Array.isArray(parsed)) return json({ error: "expected a list" }, 400);
  const data = JSON.stringify(parsed);
  await env.DB.prepare(
    `INSERT INTO ${table} (id, data, updated_at) VALUES (1, ?1, ?2) ` +
      "ON CONFLICT(id) DO UPDATE SET data = ?1, updated_at = ?2"
  )
    .bind(data, new Date().toISOString())
    .run();
  return json({ ok: true, count: parsed.length });
}

/* ---------- accounts ---------- */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function signup(request, env) {
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json({ error: "bad request" }, 400);
  }
  const email = String((body && body.email) || "").trim().toLowerCase();
  const name = String((body && body.name) || "").trim();
  const password = String((body && body.password) || "");
  const invite = String((body && body.invite) || "");

  const expected = env.APP_PASSWORD || "";
  if (!expected) return json({ error: "server not configured: set APP_PASSWORD" }, 500);
  if (!timingSafeEqual(invite, expected)) return json({ error: "wrong invite code" }, 403);

  if (!EMAIL_RE.test(email)) return json({ error: "enter a valid email address" }, 400);
  if (!name) return json({ error: "enter your name" }, 400);
  if (password.length < 8) return json({ error: "password must be at least 8 characters" }, 400);

  const existing = await env.DB.prepare("SELECT email FROM users WHERE email = ?1").bind(email).first();
  if (existing) return json({ error: "an account with this email already exists" }, 409);

  // First account gets the (display-only) admin role.
  const countRow = await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first();
  const role = countRow && countRow.n === 0 ? "admin" : "member";

  const pass = await hashPassword(password);
  const createdAt = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO users (email, name, pass, role, created_at) VALUES (?1, ?2, ?3, ?4, ?5)"
  )
    .bind(email, name, pass, role, createdAt)
    .run();

  return sessionResponse(env, { email, name, role });
}

async function login(request, env) {
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json({ error: "bad request" }, 400);
  }
  const email = String((body && body.email) || "").trim().toLowerCase();
  const password = String((body && body.password) || "");
  // Old shared-password flow ({password} only) lands here with no email → generic 401.
  if (!email || !password) return json({ error: "invalid email or password" }, 401);

  const row = await env.DB.prepare(
    "SELECT email, name, pass, role FROM users WHERE email = ?1"
  ).bind(email).first();
  // Same generic message for unknown email and wrong password.
  if (!row || !(await verifyPassword(password, row.pass))) {
    return json({ error: "invalid email or password" }, 401);
  }
  return sessionResponse(env, { email: row.email, name: row.name, role: row.role });
}

function logout() {
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Set-Cookie": `${COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`,
    },
  });
}

async function me(request, env, user) {
  if (request.method === "GET") {
    const row = await env.DB.prepare(
      "SELECT email, name, role, created_at FROM users WHERE email = ?1"
    ).bind(user.email).first();
    if (!row) return json({ error: "unauthorized" }, 401); // account deleted
    return json(row);
  }
  if (request.method === "PUT") {
    let body;
    try {
      body = await request.json();
    } catch (e) {
      return json({ error: "bad request" }, 400);
    }
    const name = String((body && body.name) || "").trim();
    if (!name) return json({ error: "enter a name" }, 400);
    await env.DB.prepare("UPDATE users SET name = ?1 WHERE email = ?2").bind(name, user.email).run();
    const row = await env.DB.prepare(
      "SELECT email, name, role, created_at FROM users WHERE email = ?1"
    ).bind(user.email).first();
    if (!row) return json({ error: "unauthorized" }, 401);
    return json(row);
  }
  return json({ error: "method not allowed" }, 405);
}

async function members(env) {
  // Never expose the pass column.
  const rs = await env.DB.prepare(
    "SELECT email, name, role, created_at FROM users ORDER BY created_at"
  ).all();
  return json((rs && rs.results) || []);
}

/* ---------- passwords (PBKDF2-SHA256 via WebCrypto) ---------- */
// Cloudflare Workers caps crypto.subtle PBKDF2 at 100,000 iterations (higher
// throws). Below OWASP's current ideal, but acceptable for an invite-gated
// internal tool; the stored format is self-describing so it can be raised.
const PBKDF2_ITERS = 100000;

async function deriveHash(password, salt, iterations) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    256
  );
  return new Uint8Array(bits);
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await deriveHash(password, salt, PBKDF2_ITERS);
  return `pbkdf2$sha256$${PBKDF2_ITERS}$${b64url(salt)}$${b64url(hash)}`;
}

async function verifyPassword(password, stored) {
  try {
    const parts = String(stored).split("$");
    if (parts.length !== 5 || parts[0] !== "pbkdf2" || parts[1] !== "sha256") return false;
    const iterations = Number(parts[2]);
    if (!iterations || iterations > 100000) return false;
    const salt = b64urlDecode(parts[3]);
    const expected = parts[4];
    const hash = await deriveHash(password, salt, iterations);
    return timingSafeEqual(b64url(hash), expected);
  } catch (e) {
    return false;
  }
}

/* ---------- sessions ---------- */
async function sessionResponse(env, user) {
  const token = await mintToken(env, user.email);
  return new Response(JSON.stringify({ ok: true, user }), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Set-Cookie": `${COOKIE}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${MAX_AGE}`,
    },
  });
}

async function sessionUser(request, env) {
  const cookie = request.headers.get("Cookie") || "";
  const m = cookie.match(new RegExp(COOKIE + "=([^;]+)"));
  if (!m) return null;
  const tok = m[1];
  const dot = tok.lastIndexOf(".");
  if (dot < 0) return null;
  const payload = tok.slice(0, dot);
  const sig = tok.slice(dot + 1);
  const expectedSig = await hmac(env, payload);
  if (!timingSafeEqual(sig, expectedSig)) return null;
  // Old-format tokens (numeric payload) fail the JSON parse and land in catch.
  try {
    const obj = JSON.parse(new TextDecoder().decode(b64urlDecode(payload)));
    if (!obj || !obj.e || !obj.x || Date.now() > obj.x) return null;
    return { email: String(obj.e) };
  } catch (e) {
    return null;
  }
}

async function mintToken(env, email) {
  const payload = b64url(
    new TextEncoder().encode(JSON.stringify({ e: email, x: Date.now() + MAX_AGE * 1000 }))
  );
  const sig = await hmac(env, payload);
  return `${payload}.${sig}`;
}

async function hmac(env, msg) {
  const secret = env.SESSION_SECRET || env.APP_PASSWORD || "insecure-fallback";
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
  return b64url(new Uint8Array(sig));
}

/* ---------- chat (halls -> rooms -> messages) ---------- */
// Relational, per-message INSERTs (see schema.sql). All ids are opaque strings;
// timestamps are ISO strings that sort lexicographically, so unread uses `>`.

async function handleChat(request, env, user, path) {
  const method = request.method;
  if (path === "/api/chat") {
    if (method !== "GET") return json({ error: "method not allowed" }, 405);
    return chatOverview(env, user);
  }
  const seg = path.slice("/api/chat/".length).split("/").filter(Boolean);

  if (seg[0] === "halls") {
    if (seg.length === 1 && method === "POST") return chatCreateHall(request, env, user);
    if (seg.length === 2 && method === "PATCH") return chatUpdateHall(request, env, user, seg[1]);
    if (seg.length === 2 && method === "DELETE") return chatDeleteHall(env, user, seg[1]);
    return json({ error: "method not allowed" }, 405);
  }
  if (seg[0] === "messages" && seg.length === 2) {
    if (method === "DELETE") return chatDeleteMessage(env, user, seg[1]);
    return json({ error: "method not allowed" }, 405);
  }
  if (seg[0] === "rooms") {
    if (seg.length === 1 && method === "POST") return chatCreateRoom(request, env, user);
    if (seg.length === 2 && method === "PATCH") return chatUpdateRoom(request, env, user, seg[1]);
    if (seg.length === 2 && method === "DELETE") return chatDeleteRoom(env, user, seg[1]);
    if (seg.length === 3 && seg[2] === "messages" && method === "GET") return chatListMessages(request, env, user, seg[1]);
    if (seg.length === 3 && seg[2] === "messages" && method === "POST") return chatPostMessage(request, env, user, seg[1]);
    if (seg.length === 3 && seg[2] === "read" && method === "POST") return chatMarkRead(request, env, user, seg[1]);
    return json({ error: "method not allowed" }, 405);
  }
  return json({ error: "not found" }, 404);
}

async function isAdmin(env, email) {
  const row = await env.DB.prepare("SELECT role FROM users WHERE email = ?1").bind(email).first();
  return !!row && row.role === "admin";
}
async function getRoom(env, id) {
  return env.DB.prepare("SELECT * FROM chat_rooms WHERE id = ?1").bind(id).first();
}
async function canAccessRoom(env, user, room) {
  if (!room) return false;
  if (!room.is_private) return true;
  if (await isAdmin(env, user.email)) return true;
  const m = await env.DB.prepare(
    "SELECT 1 FROM chat_room_members WHERE room_id = ?1 AND email = ?2"
  ).bind(room.id, user.email).first();
  return !!m;
}

async function chatOverview(env, user) {
  const admin = await isAdmin(env, user.email);
  const hallsRs = await env.DB.prepare(
    "SELECT id, name, position, created_at AS createdAt FROM chat_halls ORDER BY position, created_at, name"
  ).all();
  // Visible rooms (admin sees all) with unread count + last-message timestamp.
  const roomsRs = await env.DB.prepare(
    `SELECT r.id, r.hall_id AS hallId, r.name, r.is_private AS isPrivate,
            r.linked_type AS linkedType, r.linked_id AS linkedId,
            (SELECT COUNT(*) FROM chat_messages m
               WHERE m.room_id = r.id
                 AND m.created_at > COALESCE((SELECT last_read_at FROM chat_reads
                                              WHERE email = ?1 AND room_id = r.id), '')) AS unread,
            (SELECT MAX(created_at) FROM chat_messages m2 WHERE m2.room_id = r.id) AS lastAt
     FROM chat_rooms r
     WHERE ?2 = 1 OR r.is_private = 0
        OR r.id IN (SELECT room_id FROM chat_room_members WHERE email = ?1)
     ORDER BY r.position, r.created_at, r.name`
  ).bind(user.email, admin ? 1 : 0).all();
  const rooms = (roomsRs.results || []).map((r) => ({
    id: r.id, hallId: r.hallId, name: r.name, isPrivate: !!r.isPrivate,
    linkedType: r.linkedType || null, linkedId: r.linkedId || null,
    unread: Number(r.unread) || 0, lastAt: r.lastAt || null,
  }));
  // Admin also gets each private room's member list, to prefill room settings.
  const members = {};
  if (admin) {
    const mem = (await env.DB.prepare("SELECT room_id, email FROM chat_room_members").all()).results || [];
    mem.forEach((x) => { (members[x.room_id] = members[x.room_id] || []).push(x.email); });
  }
  return json({ isAdmin: admin, halls: hallsRs.results || [], rooms, members });
}

async function chatCreateHall(request, env, user) {
  if (!(await isAdmin(env, user.email))) return json({ error: "admin only" }, 403);
  const body = await readJson(request);
  const name = String((body && body.name) || "").trim();
  if (!name) return json({ error: "enter a hall name" }, 400);
  const id = uid(), now = new Date().toISOString();
  const posRow = await env.DB.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS p FROM chat_halls").first();
  const position = (posRow && posRow.p) || 0;
  await env.DB.prepare(
    "INSERT INTO chat_halls (id, name, position, created_at, created_by) VALUES (?1, ?2, ?3, ?4, ?5)"
  ).bind(id, name, position, now, user.email).run();
  return json({ id, name, position, createdAt: now });
}
async function chatUpdateHall(request, env, user, id) {
  if (!(await isAdmin(env, user.email))) return json({ error: "admin only" }, 403);
  const body = await readJson(request);
  const name = String((body && body.name) || "").trim();
  if (!name) return json({ error: "enter a hall name" }, 400);
  await env.DB.prepare("UPDATE chat_halls SET name = ?1 WHERE id = ?2").bind(name, id).run();
  return json({ ok: true });
}
async function chatDeleteHall(env, user, id) {
  if (!(await isAdmin(env, user.email))) return json({ error: "admin only" }, 403);
  const rooms = (await env.DB.prepare("SELECT id FROM chat_rooms WHERE hall_id = ?1").bind(id).all()).results || [];
  for (const r of rooms) await cascadeDeleteRoom(env, r.id);
  await env.DB.prepare("DELETE FROM chat_halls WHERE id = ?1").bind(id).run();
  return json({ ok: true });
}

async function chatCreateRoom(request, env, user) {
  if (!(await isAdmin(env, user.email))) return json({ error: "admin only" }, 403);
  const body = await readJson(request);
  const hallId = String((body && body.hallId) || "");
  const name = String((body && body.name) || "").trim();
  if (!name) return json({ error: "enter a room name" }, 400);
  const hall = await env.DB.prepare("SELECT id FROM chat_halls WHERE id = ?1").bind(hallId).first();
  if (!hall) return json({ error: "hall not found" }, 400);
  const isPrivate = !!(body && body.isPrivate);
  const linkedType = body && body.linkedType ? String(body.linkedType) : null;
  const linkedId = body && body.linkedId ? String(body.linkedId) : null;
  const id = uid(), now = new Date().toISOString();
  const posRow = await env.DB.prepare(
    "SELECT COALESCE(MAX(position), -1) + 1 AS p FROM chat_rooms WHERE hall_id = ?1"
  ).bind(hallId).first();
  const position = (posRow && posRow.p) || 0;
  await env.DB.prepare(
    "INSERT INTO chat_rooms (id, hall_id, name, is_private, linked_type, linked_id, position, created_at, created_by) " +
      "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)"
  ).bind(id, hallId, name, isPrivate ? 1 : 0, linkedType, linkedId, position, now, user.email).run();
  if (isPrivate) await setRoomMembers(env, id, (body && body.members) || []);
  return json({ id, hallId, name, isPrivate, linkedType, linkedId });
}
async function chatUpdateRoom(request, env, user, id) {
  if (!(await isAdmin(env, user.email))) return json({ error: "admin only" }, 403);
  const room = await getRoom(env, id);
  if (!room) return json({ error: "room not found" }, 404);
  const body = await readJson(request);
  const name = body && body.name != null ? String(body.name).trim() : room.name;
  if (!name) return json({ error: "enter a room name" }, 400);
  const isPrivate = body && body.isPrivate != null ? !!body.isPrivate : !!room.is_private;
  const linkedType = body && "linkedType" in body ? (body.linkedType || null) : room.linked_type;
  const linkedId = body && "linkedId" in body ? (body.linkedId || null) : room.linked_id;
  await env.DB.prepare(
    "UPDATE chat_rooms SET name = ?1, is_private = ?2, linked_type = ?3, linked_id = ?4 WHERE id = ?5"
  ).bind(name, isPrivate ? 1 : 0, linkedType, linkedId, id).run();
  if (!isPrivate) await env.DB.prepare("DELETE FROM chat_room_members WHERE room_id = ?1").bind(id).run();
  else if (body && Array.isArray(body.members)) await setRoomMembers(env, id, body.members);
  return json({ ok: true });
}
async function chatDeleteRoom(env, user, id) {
  if (!(await isAdmin(env, user.email))) return json({ error: "admin only" }, 403);
  await cascadeDeleteRoom(env, id);
  return json({ ok: true });
}
async function setRoomMembers(env, roomId, emails) {
  const clean = [...new Set((emails || []).map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
  await env.DB.prepare("DELETE FROM chat_room_members WHERE room_id = ?1").bind(roomId).run();
  if (!clean.length) return;
  await env.DB.batch(
    clean.map((e) =>
      env.DB.prepare("INSERT OR IGNORE INTO chat_room_members (room_id, email) VALUES (?1, ?2)").bind(roomId, e)
    )
  );
}
async function cascadeDeleteRoom(env, roomId) {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM chat_messages WHERE room_id = ?1").bind(roomId),
    env.DB.prepare("DELETE FROM chat_reads WHERE room_id = ?1").bind(roomId),
    env.DB.prepare("DELETE FROM chat_room_members WHERE room_id = ?1").bind(roomId),
    env.DB.prepare("DELETE FROM chat_rooms WHERE id = ?1").bind(roomId),
  ]);
}

async function chatListMessages(request, env, user, roomId) {
  const room = await getRoom(env, roomId);
  if (!(await canAccessRoom(env, user, room))) return json({ error: "forbidden" }, 403);
  const params = new URL(request.url).searchParams;
  const after = params.get("after"), before = params.get("before");
  let limit = Number(params.get("limit")) || 50;
  if (limit > 200) limit = 200;
  if (after) {
    // Incremental poll: strictly newer than `after`, ascending.
    const rs = await env.DB.prepare(
      "SELECT * FROM chat_messages WHERE room_id = ?1 AND created_at > ?2 ORDER BY created_at ASC LIMIT ?3"
    ).bind(roomId, after, limit).all();
    return json({ messages: (rs.results || []).map(mapMsg), hasMore: false });
  }
  // Newest page (optionally older than `before`); fetch one extra to detect more.
  const rs = before
    ? await env.DB.prepare(
        "SELECT * FROM chat_messages WHERE room_id = ?1 AND created_at < ?2 ORDER BY created_at DESC LIMIT ?3"
      ).bind(roomId, before, limit + 1).all()
    : await env.DB.prepare(
        "SELECT * FROM chat_messages WHERE room_id = ?1 ORDER BY created_at DESC LIMIT ?2"
      ).bind(roomId, limit + 1).all();
  let rows = rs.results || [];
  const hasMore = rows.length > limit;
  if (hasMore) rows = rows.slice(0, limit);
  rows.reverse(); // return ascending for direct render
  return json({ messages: rows.map(mapMsg), hasMore });
}
async function chatPostMessage(request, env, user, roomId) {
  const room = await getRoom(env, roomId);
  if (!(await canAccessRoom(env, user, room))) return json({ error: "forbidden" }, 403);
  const body = await readJson(request);
  const text = String((body && body.body) || "").trim();
  if (!text) return json({ error: "empty message" }, 400);
  if (text.length > 5000) return json({ error: "message too long" }, 400);
  const mentions = Array.isArray(body && body.mentions) ? body.mentions.map(String).slice(0, 30) : [];
  const urow = await env.DB.prepare("SELECT name FROM users WHERE email = ?1").bind(user.email).first();
  const authorName = (urow && urow.name) || null;
  const id = uid(), now = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO chat_messages (id, room_id, author_email, author_name, body, created_at, mentions) " +
      "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)"
  ).bind(id, roomId, user.email, authorName, text, now, mentions.length ? JSON.stringify(mentions) : null).run();
  await markRead(env, user.email, roomId, now); // sender is caught up
  return json({ message: { id, roomId, authorEmail: user.email, authorName, body: text, createdAt: now, mentions } });
}
async function chatDeleteMessage(env, user, id) {
  const m = await env.DB.prepare("SELECT author_email FROM chat_messages WHERE id = ?1").bind(id).first();
  if (!m) return json({ error: "not found" }, 404);
  if (m.author_email !== user.email && !(await isAdmin(env, user.email))) return json({ error: "forbidden" }, 403);
  await env.DB.prepare("DELETE FROM chat_messages WHERE id = ?1").bind(id).run();
  return json({ ok: true });
}
async function chatMarkRead(request, env, user, roomId) {
  const room = await getRoom(env, roomId);
  if (!(await canAccessRoom(env, user, room))) return json({ error: "forbidden" }, 403);
  const body = await readJson(request).catch(() => null);
  const at = (body && body.at && String(body.at)) || new Date().toISOString();
  await markRead(env, user.email, roomId, at);
  return json({ ok: true });
}
async function markRead(env, email, roomId, at) {
  // Never move the marker backwards (older `at` than stored is a no-op).
  await env.DB.prepare(
    "INSERT INTO chat_reads (email, room_id, last_read_at) VALUES (?1, ?2, ?3) " +
      "ON CONFLICT(email, room_id) DO UPDATE SET last_read_at = MAX(last_read_at, ?3)"
  ).bind(email, roomId, at).run();
}
function mapMsg(m) {
  return {
    id: m.id, roomId: m.room_id, authorEmail: m.author_email, authorName: m.author_name,
    body: m.body, createdAt: m.created_at, mentions: m.mentions ? safeParse(m.mentions, []) : [],
  };
}

/* ---------- helpers ---------- */
async function readJson(request) {
  try { return await request.json(); } catch (e) { return null; }
}
function safeParse(s, fallback) {
  try { return JSON.parse(s); } catch (e) { return fallback; }
}
function uid() {
  return (crypto.randomUUID && crypto.randomUUID()) ||
    Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}
function timingSafeEqual(a, b) {
  a = String(a);
  b = String(b);
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(s) {
  s = String(s).replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
