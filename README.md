# yourcrm — Kanban pipeline CRM

A single-user Kanban CRM (12-stage sales pipeline) you can open from **any device**
— phone, tablet, laptop — with one shared password. Data lives in a Cloudflare D1
database; the board UI and API are served from one Cloudflare Worker.

```
public/index.html   the board UI (login + Kanban + live refresh)
src/worker.js        API: /api/login, /api/logout, /api/leads (GET/PUT) on D1
wrangler.toml        Cloudflare config (Worker + static assets + D1 binding)
schema.sql           D1 table
server.py            optional: run the board locally with no auth (python server.py)
```

## One-time setup & deploy

You need a free [Cloudflare account](https://dash.cloudflare.com/sign-up). All
commands run from this folder (`D:\dev\yourcrm`). `npx` downloads wrangler on first use.

**1. Sign in to Cloudflare** (opens a browser):

```
npx wrangler login
```

**2. Create the D1 database:**

```
npx wrangler d1 create yourcrm
```

Copy the `database_id` it prints and paste it into `wrangler.toml`, replacing
`REPLACE_WITH_DATABASE_ID`.

**3. Create the table (remote DB):**

```
npx wrangler d1 execute yourcrm --remote --file=./schema.sql
```

**4. Set your password and a session-signing secret.** Run each and paste a value
when prompted (the session secret can be any long random string):

```
npx wrangler secret put APP_PASSWORD - tigbagd
npx wrangler secret put SESSION_SECRET - 31NQwYYQBJ8SU2S0CImHfyR5SnIFTnuO
```

**5. Deploy:**

```
npx wrangler deploy
```

Wrangler prints a URL like `https://yourcrm.<your-subdomain>.workers.dev`. Open it
on any device, enter your password, and you're in. Add it to your phone's home
screen for an app-like icon.

## Day-to-day

- **Edit anywhere.** Changes save to the cloud instantly; other open devices pick
  them up within ~8 seconds (or hit **Reload**).
- **Redeploy after UI changes:** `npx wrangler deploy`.
- **Change your password later:** `npx wrangler secret put APP_PASSWORD` (existing
  sessions stay valid until they expire; rotate `SESSION_SECRET` to force re-login).
- **Back up your data:** `npm run db:dump` prints the full leads JSON. The board's
  **Export** button also downloads CSV/JSON.

## Local development (optional)

- **Full stack locally:** `npx wrangler dev` (uses a local D1; set local secrets in
  a `.dev.vars` file: `APP_PASSWORD=...` and `SESSION_SECRET=...`, then
  `npm run db:init:local` once).
- **Just the board, no login:** `python server.py` — serves `public/index.html` and
  stores leads in a local `pipeline.json`. Handy for offline tinkering.

## Notes

- Auth is a signed, HttpOnly, Secure cookie (HMAC-SHA256 over an expiry, 30 days).
  Good for a single trusted user. For multiple named accounts you'd extend
  `src/worker.js`.
- Storage is the whole leads array in one D1 row — simple and atomic. If you edit on
  two devices at the exact same moment, last-write-wins; the 8s polling keeps them
  converged in practice.
