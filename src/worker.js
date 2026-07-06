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
 * Secrets (set with `wrangler secret put ...`):
 *   - APP_PASSWORD   : the signup invite code (formerly the shared login password)
 *   - SESSION_SECRET : random string used to sign session cookies
 */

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

/* ---------- helpers ---------- */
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
