# yourcrm — Kanban pipeline CRM

A single-user Kanban CRM (9-stage sales pipeline) you can open from **any device**
— phone, tablet, laptop — with one shared password. Data lives in a Cloudflare D1
database; the board UI and API are served from one Cloudflare Worker.

```
public/index.html   the board UI (login + Kanban + live refresh + chat)
src/worker.js        API: auth, /api/leads|todos|projects (blobs), /api/chat (relational) on D1
wrangler.toml        Cloudflare config (Worker + static assets + D1 binding)
schema.sql           D1 tables (board/todos/projects/users blobs + relational chat_* tables)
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
- **Team chat.** The **Chat** sidebar item (cloud sign-in only) holds *halls*
  (e.g. "Project Execution"), each with *rooms*. The admin (the first account to
  sign up) creates halls/rooms, marks each room open or private, and manages
  private-room membership. Messages support `@mentions`; authors can delete their
  own, the admin can delete any message or room.
- **Redeploy after UI changes:** `npx wrangler deploy`.
- **After pulling a schema change** (e.g. the chat tables), re-run
  `npm run db:init` once against the remote DB — it uses `CREATE TABLE IF NOT
  EXISTS`, so it's safe to run repeatedly and won't touch existing data.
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

## Daily report

A cron builds a Daily Business Report every evening at **18:30 IST** (`0 13 * * *`
UTC — India has no daylight saving, so the offset never shifts) and files it in
the `reports` table. Nothing is emailed; the report just exists, ready to be
fetched by a person or by another agent.

Each day is stored twice: the rendered **PDF** for a human, and the same report
as structured **JSON** for a program. An agent reasoning about the pipeline
should read the JSON — recovering numbers by parsing a rendered PDF when they
already exist in a clean shape is wasted effort. The day key is the IST calendar
day and is the primary key, so re-running a day replaces its report rather than
piling up duplicates. Rows older than 180 days are dropped on the next run.

What the report covers, all of it traced to records the CRM already holds:
headline KPIs, projects under execution and their task state (read from the
Gantt schedules), new leads, leads worked on today, design-and-quote in progress
with SLA state, priority leads in negotiation and final revision, deals decided
today, overdue / due-today / next-7-days tasks, open pipeline by stage, and what
the shared to-do list recorded. It deliberately contains **no narrative** — the
app holds no such data, and generating commentary would make the report a
liability rather than a record.

### Endpoints

Reports authenticate with **either** a signed-in admin session **or** a
read-only bearer token. The token is the one to give an agent: it opens the
report endpoints and nothing else — it cannot read the board, generate a report,
or rotate itself.

| Method | Path | Who | Returns |
|---|---|---|---|
| `GET` | `/api/reports` | admin or token | List of filed reports (newest first; `?limit=`) |
| `GET` | `/api/reports/latest` | admin or token | Newest PDF |
| `GET` | `/api/reports/latest.json` | admin or token | Newest report as JSON |
| `GET` | `/api/reports/YYYY-MM-DD` | admin or token | That day's PDF |
| `GET` | `/api/reports/YYYY-MM-DD.json` | admin or token | That day's JSON |
| `GET` | `/api/reports/preview` | admin or token | Live render, nothing stored (`?date=`) |
| `GET` | `/api/reports/status` | admin or token | Schedule, retention, latest, last cron run |
| `POST` | `/api/reports/generate` | admin | Build and file now (`{"date":"YYYY-MM-DD"}` optional) |
| `POST` | `/api/reports/token` | admin | Mint or rotate the read token (returns it once) |
| `GET`/`PUT` | `/api/reports/settings` | admin | Report `title` and `orgName` |

Add `?download=1` to any PDF route for a save prompt instead of an inline view.

### Giving an agent access

Mint a token (as a signed-in admin):

```bash
curl -X POST https://<your-worker>/api/reports/token -b cookies.txt
```

It is shown once — store it as a secret in whatever you are building. Then
either header or query string works:

```bash
curl -H "Authorization: Bearer $TOKEN" https://<your-worker>/api/reports/latest.json
curl -o today.pdf "https://<your-worker>/api/reports/latest?token=$TOKEN"
```

Rotating is the same call; the previous token stops working immediately.

### Rendering

PDFs are drawn with `pdf-lib` inside the Worker — no headless browser, so this
runs on the free plan. Two things to know if you change it:

- The standard PDF fonts are WinAnsi, which has **no rupee sign**, and `pdf-lib`
  throws on the first character it cannot encode. One pasted glyph in one lead's
  notes would otherwise take down that evening's report, so everything
  user-typed goes through the sanitiser in `src/pdf.js` (money reads `Rs`).
- The masthead is inlined by `scripts/build_logo.mjs` as a downscaled JPEG.
  `pdf-lib` passes JPEG bytes through untouched but decodes a PNG to raw
  samples; the original logo is 4792x2250, which is about 43MB decoded — more
  than a Worker will hold. Re-run that script only if the logo itself changes.

## Notes

- Auth is a signed, HttpOnly, Secure cookie (HMAC-SHA256 over an expiry, 30 days).
  Good for a single trusted user. For multiple named accounts you'd extend
  `src/worker.js`.
- Storage is the whole leads array in one D1 row — simple and atomic. If you edit on
  two devices at the exact same moment, last-write-wins; the 8s polling keeps them
  converged in practice.
