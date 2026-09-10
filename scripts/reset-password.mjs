#!/usr/bin/env node
/**
 * reset-password.mjs — generate a password hash + D1 UPDATE for yourcrm.
 *
 * Mirrors hashPassword() in src/worker.js exactly (PBKDF2-SHA256, 100k iters,
 * self-describing "pbkdf2$sha256$<iters>$<salt>$<hash>" format).
 *
 * Usage:
 *   node scripts/reset-password.mjs <email> <new-password>
 *
 * It prints a ready-to-run `wrangler d1 execute` command that sets the hash.
 */

const PBKDF2_ITERS = 100000;
const subtle = globalThis.crypto.subtle;

function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return Buffer.from(s, "binary").toString("base64")
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function deriveHash(password, salt, iterations) {
  const key = await subtle.importKey(
    "raw", new TextEncoder().encode(password), { name: "PBKDF2" }, false, ["deriveBits"]
  );
  const bits = await subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256
  );
  return new Uint8Array(bits);
}

async function hashPassword(password) {
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const hash = await deriveHash(password, salt, PBKDF2_ITERS);
  return `pbkdf2$sha256$${PBKDF2_ITERS}$${b64url(salt)}$${b64url(hash)}`;
}

const [email, password] = process.argv.slice(2);
if (!email || !password) {
  console.error("Usage: node scripts/reset-password.mjs <email> <new-password>");
  process.exit(1);
}
if (password.length < 8) {
  console.error("Password must be at least 8 characters.");
  process.exit(1);
}

const pass = await hashPassword(password);
const emailLc = email.trim().toLowerCase();
// Single-quotes are safe here: neither the hash nor a lowercased email contains one.
const sql = `UPDATE users SET pass = '${pass}' WHERE email = '${emailLc}';\n`;

// IMPORTANT: write the SQL to a FILE and run it with `wrangler --file`. The hash
// contains `$sha256`, `$100000`, etc.; passing it inline in a double-quoted
// --command lets PowerShell/bash expand those as variables and corrupt the hash.
// A file is read by wrangler directly, so the shell never touches the `$`.
const { writeFileSync } = await import("node:fs");
const { fileURLToPath } = await import("node:url");
const { dirname, join } = await import("node:path");
const outPath = join(dirname(fileURLToPath(import.meta.url)), "reset.sql");
writeFileSync(outPath, sql, "utf8");

console.log("\nGenerated hash:\n  " + pass);
console.log("\nWrote SQL to:\n  " + outPath);
console.log("\nApply it to your remote D1 (Cloudflare) with:\n");
console.log(`  npx wrangler d1 execute yourcrm --remote --file "${outPath}"\n`);
console.log("Do NOT paste the hash into a --command string; the shell will corrupt the $ parts.\n");
