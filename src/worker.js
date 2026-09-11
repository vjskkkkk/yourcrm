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
 */

import { authUrl, exchangeCode, accessTokenFromRefresh, whoAmI, createCalendar, shareCalendar, redirectUri } from "./google.js";
import {
  runDaily, sendDailyReport, syncCalendar, buildReportPdf,
  getReportSettings, putReportSettings, getSetting, putSetting, delSetting,
} from "./dbr.js";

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
   * Cron: 0 13 * * * (18:30 IST). Sends the Daily Business Review and syncs the
   * execution calendar. Never throws — a scheduled handler that rejects is just
   * a line in the logs nobody reads, so both outcomes are recorded in the
   * settings table and surfaced in the app instead.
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
  if (path.startsWith("/api/google/") || path.startsWith("/api/report/") || path.startsWith("/api/calendar/")) {
    return handleAutomation(request, env, user, path);
  }
  return json({ error: "not found" }, 404);
}

/* ---------- daily report + Google automation ---------------------------------
 * Everything here is admin-only. These endpoints mint credentials, mail people
 * outside the company and write to a shared calendar. That is not authority an
 * ordinary member should hold.
 * -------------------------------------------------------------------------- */
/** Signed, short-lived and bound to the user who started the flow, so a
 *  callback cannot be replayed or fired by a different account. */
async function makeOAuthState(env, user) {
  const payload = b64url(new TextEncoder().encode(JSON.stringify({ e: user.email, t: Date.now() })));
  return payload + "." + (await hmac(env, payload));
}
async function readOAuthState(env, state) {
  const dot = String(state || "").lastIndexOf(".");
  if (dot < 0) return null;
  const payload = state.slice(0, dot);
  if (!timingSafeEqual(state.slice(dot + 1), await hmac(env, payload))) return null;
  try {
    const o = JSON.parse(new TextDecoder().decode(b64urlDecode(payload)));
    if (!o || !o.e || !o.t || Date.now() - o.t > 10 * 60 * 1000) return null;
    return o;
  } catch (e) {
    return null;
  }
}

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** The OAuth callback lands in a browser tab, not in the app's fetch layer, so
 *  it has to answer with a readable page rather than JSON. */
function htmlPage(body) {
  const css =
    "body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;background:#f6f7f8;color:#1c2126;" +
    "display:grid;place-items:center;min-height:100vh;margin:0;padding:24px}" +
    "main{background:#fff;border:1px solid #e2e5e8;border-radius:14px;padding:28px 30px;max-width:34rem}" +
    "h1{font-size:18px;margin:0 0 10px}p{line-height:1.55;margin:0 0 12px;color:#4b5563}" +
    "a{color:#c2620a;font-weight:600}code{background:#f1f3f5;padding:1px 5px;border-radius:4px;font-size:13px}";
  return new Response(
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      "<title>Koochie CRM</title><style>" + css + "</style><main>" + body + "</main>",
    { headers: { "Content-Type": "text/html; charset=utf-8" } }
  );
}

async function handleAutomation(request, env, user, path) {
  if (!(await isAdmin(env, user.email))) return json({ error: "admin only" }, 403);
  const method = request.method;

  /* --- OAuth --- */
  if (path === "/api/google/connect" && method === "GET") {
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
      return json({ error: "GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are not set on the Worker" }, 500);
    }
    return Response.redirect(authUrl(env, await makeOAuthState(env, user)), 302);
  }

  if (path === "/api/google/callback" && method === "GET") {
    const url = new URL(request.url);
    const err = url.searchParams.get("error");
    if (err) {
      return htmlPage("<h1>Google did not grant access</h1><p>It returned <code>" + esc(err) +
        "</code>. Nothing was saved.</p><p><a href=\"/\">Back to the app</a></p>");
    }
    const st = await readOAuthState(env, url.searchParams.get("state"));
    if (!st || st.e !== user.email) {
      return htmlPage("<h1>That sign-in link expired</h1><p>Start again from Settings. The link is valid for ten " +
        "minutes and only for the account that opened it.</p><p><a href=\"/\">Back to the app</a></p>");
    }
    try {
      const tok = await exchangeCode(env, url.searchParams.get("code") || "");
      if (!tok.refresh_token) {
        // Google withholds it when a previous grant is still live. Revoking at
        // myaccount.google.com/permissions makes the next consent mint one.
        return htmlPage("<h1>Google sent no refresh token</h1><p>That happens when the app is already authorised. " +
          "Remove it under <a href=\"https://myaccount.google.com/permissions\">Google account permissions</a> and " +
          "connect again.</p><p><a href=\"/\">Back to the app</a></p>");
      }
      await putSetting(env, "google_refresh_token", tok.refresh_token);
      const account = tok.access_token ? await whoAmI(tok.access_token) : null;
      if (account) await putSetting(env, "google_account", account);
      return htmlPage("<h1>Google account connected</h1><p>The Worker will send the Daily Business Report as <b>" +
        esc(account || "the authorised account") + "</b>.</p><p><a href=\"/\">Back to the app</a></p>");
    } catch (e) {
      return htmlPage("<h1>Could not complete the connection</h1><p>" + esc(e.message) +
        "</p><p><a href=\"/\">Back to the app</a></p>");
    }
  }

  if (path === "/api/google/status" && method === "GET") {
    const [refresh, account, calendarId, calendarSummary, lastSync, lastCron, settings] = await Promise.all([
      getSetting(env, "google_refresh_token"),
      getSetting(env, "google_account"),
      getSetting(env, "google_calendar_id"),
      getSetting(env, "google_calendar_summary"),
      getSetting(env, "calendar_last_sync"),
      getSetting(env, "cron_last_run"),
      getReportSettings(env),
    ]);
    const parse = (v) => { try { return v ? JSON.parse(v) : null; } catch (e) { return null; } };
    return json({
      configured: !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
      connected: !!refresh,
      account: account || null,
      calendarId: calendarId || null,
      calendarSummary: calendarSummary || null,
      redirectUri: redirectUri(env),
      lastSync: parse(lastSync),
      lastCron: parse(lastCron),
      settings,
    });
  }

  if (path === "/api/google/disconnect" && method === "POST") {
    await Promise.all([delSetting(env, "google_refresh_token"), delSetting(env, "google_account")]);
    return json({ ok: true });
  }

  /* --- report --- */
  if (path === "/api/report/settings") {
    if (method === "GET") return json(await getReportSettings(env));
    if (method === "PUT" || method === "POST") {
      let body;
      try { body = await request.json(); } catch (e) { return json({ error: "invalid JSON" }, 400); }
      const clean = {};
      for (const k of ["enabled", "calendarEnabled"]) if (k in body) clean[k] = !!body[k];
      for (const k of ["subject", "greeting", "body", "signoff", "title", "orgName"]) {
        if (k in body) clean[k] = String(body[k] == null ? "" : body[k]);
      }
      for (const k of ["to", "cc"]) {
        if (!(k in body)) continue;
        const list = Array.isArray(body[k]) ? body[k] : String(body[k] || "").split(/[,;\s]+/);
        clean[k] = list.map((x) => String(x).trim().toLowerCase()).filter((x) => EMAIL_RE.test(x));
      }
      return json(await putReportSettings(env, clean));
    }
    return json({ error: "method not allowed" }, 405);
  }

  // The PDF on demand, with no mail involved — the safe way to review a change.
  if (path === "/api/report/preview" && method === "GET") {
    const d = new URL(request.url).searchParams.get("date");
    const now = d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? new Date(d + "T13:00:00Z") : new Date();
    try {
      const { bytes, filename } = await buildReportPdf(env, now);
      return new Response(bytes, {
        headers: {
          "Content-Type": "application/pdf",
          "Content-Disposition": 'inline; filename="' + filename + '"',
          "Cache-Control": "no-store",
        },
      });
    } catch (e) {
      return json({ error: e.message }, 500);
    }
  }

  if (path === "/api/report/test" && method === "POST") {
    let body = {};
    try { body = await request.json(); } catch (e) {}
    const to = String((body && body.to) || user.email).trim().toLowerCase();
    if (!EMAIL_RE.test(to)) return json({ error: "enter a valid email address" }, 400);
    try {
      return json(await sendDailyReport(env, {
        to: [to],
        testNote: "TEST RUN - sent to you only. This did not go to the report's recipients.",
      }));
    } catch (e) {
      return json({ error: e.message }, 500);
    }
  }

  // Sends the real thing to the real list, now. Deliberately a separate route
  // from the test send, so "mail it to me" is never one typo away from "mail it
  // to management".
  if (path === "/api/report/send-now" && method === "POST") {
    try {
      const r = await sendDailyReport(env, {});
      await putSetting(env, "report_last_sent_day", r.dayKey);
      return json(r);
    } catch (e) {
      return json({ error: e.message }, 500);
    }
  }

  /* --- calendar --- */
  if (path === "/api/calendar/create" && method === "POST") {
    let body = {};
    try { body = await request.json(); } catch (e) {}
    const refresh = await getSetting(env, "google_refresh_token");
    if (!refresh) return json({ error: "connect the Google account first" }, 400);
    try {
      const accessToken = await accessTokenFromRefresh(env, refresh);
      const summary = String((body && body.summary) || "Koochie Execution Schedule").trim();
      const cal = await createCalendar(accessToken, summary);
      await putSetting(env, "google_calendar_id", cal.id);
      await putSetting(env, "google_calendar_summary", cal.summary || summary);

      // Sharing is opt-in per request, because it mails real people.
      const shared = [], failed = [];
      if (body && body.shareWithTeam) {
        const rs = await env.DB.prepare("SELECT email FROM users").all();
        for (const row of (rs && rs.results) || []) {
          try { await shareCalendar(accessToken, cal.id, row.email, "reader"); shared.push(row.email); }
          catch (e) { failed.push(row.email + ": " + e.message); }
        }
      }
      return json({ ok: true, calendarId: cal.id, summary: cal.summary || summary, shared, failed });
    } catch (e) {
      return json({ error: e.message }, 500);
    }
  }

  if (path === "/api/calendar/sync" && method === "POST") {
    try { return json(await syncCalendar(env)); }
    catch (e) { return json({ error: e.message }, 500); }
  }

  return json({ error: "not found" }, 404);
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
