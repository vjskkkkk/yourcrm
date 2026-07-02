/**
 * yourcrm — Cloudflare Worker
 * ===========================
 * Serves the board (static assets in /public) and a tiny JSON API backed by D1.
 * Everything under /api/leads requires a valid signed session cookie, minted by
 * POST /api/login when the password matches the APP_PASSWORD secret.
 *
 * Bindings (see wrangler.toml):
 *   - ASSETS : static asset binding for ./public
 *   - DB     : D1 database (single-row "board" table holds the leads JSON array)
 * Secrets (set with `wrangler secret put ...`):
 *   - APP_PASSWORD   : the login password
 *   - SESSION_SECRET : random string used to sign session cookies
 */

const COOKIE = "ycrm_sess";
const MAX_AGE = 60 * 60 * 24 * 30; // 30 days, in seconds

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
  if (path === "/api/logout") return logout();
  if (path === "/api/leads") {
    if (!(await authed(request, env))) return json({ error: "unauthorized" }, 401);
    if (request.method === "GET") return getLeads(env);
    if (request.method === "PUT" || request.method === "POST") return putLeads(request, env);
    return json({ error: "method not allowed" }, 405);
  }
  if (path === "/api/todos") {
    if (!(await authed(request, env))) return json({ error: "unauthorized" }, 401);
    if (request.method === "GET") return getTodos(env);
    if (request.method === "PUT" || request.method === "POST") return putTodos(request, env);
    return json({ error: "method not allowed" }, 405);
  }
  return json({ error: "not found" }, 404);
}

/* ---------- leads ---------- */
async function getLeads(env) {
  const row = await env.DB.prepare("SELECT data FROM board WHERE id = 1").first();
  const data = row && row.data ? row.data : "[]";
  return new Response(data, {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

async function putLeads(request, env) {
  let parsed;
  try {
    parsed = await request.json();
  } catch (e) {
    return json({ error: "invalid JSON" }, 400);
  }
  if (!Array.isArray(parsed)) return json({ error: "expected a list of leads" }, 400);
  const data = JSON.stringify(parsed);
  await env.DB.prepare(
    "INSERT INTO board (id, data, updated_at) VALUES (1, ?1, ?2) " +
      "ON CONFLICT(id) DO UPDATE SET data = ?1, updated_at = ?2"
  )
    .bind(data, new Date().toISOString())
    .run();
  return json({ ok: true, count: parsed.length });
}

/* ---------- todos (shared team to-do list; same single-row blob shape as leads) ---------- */
async function getTodos(env) {
  const row = await env.DB.prepare("SELECT data FROM todos WHERE id = 1").first();
  const data = row && row.data ? row.data : "[]";
  return new Response(data, {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

async function putTodos(request, env) {
  let parsed;
  try {
    parsed = await request.json();
  } catch (e) {
    return json({ error: "invalid JSON" }, 400);
  }
  if (!Array.isArray(parsed)) return json({ error: "expected a list of todos" }, 400);
  const data = JSON.stringify(parsed);
  await env.DB.prepare(
    "INSERT INTO todos (id, data, updated_at) VALUES (1, ?1, ?2) " +
      "ON CONFLICT(id) DO UPDATE SET data = ?1, updated_at = ?2"
  )
    .bind(data, new Date().toISOString())
    .run();
  return json({ ok: true, count: parsed.length });
}

/* ---------- auth ---------- */
async function login(request, env) {
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json({ error: "bad request" }, 400);
  }
  const pw = (body && body.password) || "";
  const expected = env.APP_PASSWORD || "";
  if (!expected) return json({ error: "server not configured: set APP_PASSWORD" }, 500);
  if (!timingSafeEqual(pw, expected)) return json({ error: "unauthorized" }, 401);

  const token = await mintToken(env);
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Set-Cookie": `${COOKIE}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${MAX_AGE}`,
    },
  });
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

async function authed(request, env) {
  const cookie = request.headers.get("Cookie") || "";
  const m = cookie.match(new RegExp(COOKIE + "=([^;]+)"));
  if (!m) return false;
  const tok = m[1];
  const dot = tok.lastIndexOf(".");
  if (dot < 0) return false;
  const msg = tok.slice(0, dot);
  const sig = tok.slice(dot + 1);
  const expectedSig = await hmac(env, msg);
  if (!timingSafeEqual(sig, expectedSig)) return false;
  const exp = Number(msg);
  if (!exp || Date.now() > exp) return false;
  return true;
}

async function mintToken(env) {
  const exp = String(Date.now() + MAX_AGE * 1000);
  const sig = await hmac(env, exp);
  return `${exp}.${sig}`;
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

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
