# Fintech Deal Radar

A monitoring agent that watches news wires and fintech press, and sends you a
Telegram alert when a **US or Canadian fintech** announces **funding** or an
**acquisition**. Everything else — product launches, partnerships, earnings,
hires, market reports — is filtered out.

It runs on Vercel's free Hobby plan, MongoDB Atlas' free M0 tier, and Google
Gemini's free tier. Running cost is zero.

---

## How it works

An external scheduler calls one protected API route every minute. Each call runs
exactly one poll cycle and exits — there is no long-running process and no
`setInterval`, because serverless functions do not stay alive between requests.

```
scheduler (every 60s)
   │
   ▼
GET /api/cron/poll  ──► returns 202 in ~10ms
   │                     (work continues in Next.js after())
   ▼
 ┌─ acquire lease ──────────── another cycle running? exit immediately
 ├─ fetch due sources ──────── parallel, conditional GET, 2 per host
 ├─ dedupe + bootstrap ─────── unique indexes on URL hash and title hash
 ├─ keyword prefilter ──────── ~16% of items survive
 ├─ classify (Gemini) ──────── one batched request, hard deadline
 ├─ alert (Telegram) ───────── atomic claim, so never twice
 └─ record cost ────────────── wall + CPU, projected against Hobby limits
```

Each stage is deadline-aware. Running out of time means "less done this minute",
never a half-written state — anything unfinished stays `pending` and is picked up
next cycle, oldest first.

### Why conditional GET matters

The poll route runs about **43,000 times a month**. Most cycles have no new news.
Every source stores its `ETag` / `Last-Modified`, so a cycle usually asks "changed
since last time?" and gets a 304 with an empty body, skipping parsing entirely.
Sources that ignore validators (SEC's CGI endpoints, Financial Post) fall back to
hashing the response body — we pay for the bytes but still skip parsing.

Measured: parsing **every** feed on **every** cycle would use 1.55 of the 4
available CPU-hours. Realistically only a few feeds change per cycle, which puts
it nearer 6%.

---

## Deploy guide

Follow these in order. Roughly 30 minutes.

### 1. MongoDB Atlas (free M0)

1. Create an account at [mongodb.com/atlas](https://www.mongodb.com/atlas).
2. Create a cluster: **M0 free tier**, provider **AWS**, region **us-east-1
   (N. Virginia)**.

   > **Why us-east-1.** Vercel functions will run in `iad1`, which is the same
   > physical region. Every cycle makes a handful of database round trips; at
   > same-region latency those cost a few milliseconds, while cross-continent
   > they cost hundreds. Vercel bills memory by wall-clock time, so database
   > latency is a direct cost, not just a delay.

3. **Database Access** → Add a user with a strong generated password. Save it.
4. **Network Access** → Add IP `0.0.0.0/0` (allow from anywhere).

   > **Why open it to the world.** Vercel functions do not have stable outbound
   > IPs on Hobby, so there is no range to allowlist. The cluster is still
   > protected by the username and password in your connection string — which is
   > exactly why that password must be strong and must never be committed.

5. **Connect → Drivers** → copy the connection string.

### 2. Telegram bot

1. Message [@BotFather](https://t.me/BotFather), send `/newbot`, follow the
   prompts. Save the token it gives you.
2. Get your chat ID: message [@userinfobot](https://t.me/userinfobot); it replies
   with your numeric ID.
3. Send your new bot any message (it cannot message you first).

### 3. Gemini API key

Create one at [aistudio.google.com/apikey](https://aistudio.google.com/apikey).
The default model, `gemini-3.5-flash-lite`, has the most generous free tier.

### 4. Generate secrets

```bash
openssl rand -hex 32   # CRON_SECRET
openssl rand -hex 32   # TELEGRAM_WEBHOOK_SECRET
openssl rand -base64 18 # DASHBOARD_PASSWORD
```

### 5. Push to GitHub

```bash
git init
git add .
git commit -m "Fintech Deal Radar"
git branch -M main
git remote add origin git@github.com:YOU/fintech-deal-radar.git
git push -u origin main
```

`.env.local` is gitignored. Confirm with `git status` before pushing — if it
appears, stop and fix `.gitignore`.

### 6. Import into Vercel

1. [vercel.com/new](https://vercel.com/new) → import the repository.
2. Add every variable from `.env.example` under **Settings → Environment
   Variables**, for Production, Preview and Development.
3. Set `APP_URL` to your deployment URL (e.g.
   `https://fintech-deal-radar.vercel.app`), no trailing slash.
4. **Settings → Functions → Region**: `Washington, D.C. (iad1)`.

   `vercel.json` already pins `"regions": ["iad1"]`. Hobby allows exactly one
   region, which is all we need; multi-region is a Pro feature and irrelevant
   here.

5. Deploy.

### 7. Initialise the database

From your machine, with `.env.local` filled in and pointing at the same cluster:

```bash
npm run db:init
```

Creates all collections, indexes and TTLs. Safe to re-run; it reports what
already exists.

```bash
npm run db:reset-metrics
```

> **Do not skip this.** Local development writes cycle metrics into the same
> database production uses. Laptop cycles are slow and failure-prone, and they
> drag the Vercel projection into nonsense — during development this project's
> own numbers projected 142% of the CPU limit purely from local test runs. This
> clears the counters. Seen items, candidates and deals are untouched, so
> nothing is re-alerted.

### 8. Register the Telegram webhook

```bash
npm run telegram:set-webhook
```

Reads `APP_URL`, registers the webhook with its secret, and installs the command
menu. It refuses a non-HTTPS URL, because Telegram will not deliver to one.

Then message your bot `/help`. If it replies, the webhook works.

### 9. Verify the deployment can read the feeds

```bash
curl -H "Authorization: Bearer $CRON_SECRET" \
  https://YOUR-APP.vercel.app/api/admin/check-sources | jq
```

> **Why check from the deployment and not just locally.** A feed that works from
> your laptop can still block Vercel's IP ranges or be served differently by a
> CDN. The only way to know the deployed app can read a source is to ask the
> deployed app. Run this after every deploy.

Expect `"failed": 0`. The route returns **207** if any source failed, so a
monitor can alert on it.

### 10. Schedule the poll

Vercel Hobby crons run **once per day only** — sub-daily expressions fail at
deploy time. So the one-minute poll comes from outside.

1. Sign up at [cron-job.org](https://cron-job.org) (free).
2. Create a job:
   - **URL**: `https://YOUR-APP.vercel.app/api/cron/poll`
   - **Schedule**: every minute
   - **Header**: `Authorization: Bearer YOUR_CRON_SECRET`
   - **Notifications**: enable failure emails
   - **Timeout**: 30s is fine — the route answers in ~10ms

> **Turn the failure emails on.** If cycles stop entirely, the bot cannot tell
> you, because the bot is what stopped. cron-job.org emailing you is the backstop.

The daily summary is already registered in `vercel.json` and needs no setup.

### 11. Confirm it is running

Message the bot `/status`. After 30 minutes you should see regular cycles and a
usage projection well inside every limit.

---

## Publishing to a public channel

By default alerts go to your DM. To publish them to a channel instead:

1. In Telegram, create a channel (public or private).
2. Add `@your_bot` as an **administrator** with **Post Messages** permission.
   Without admin rights the bot cannot post and alerts fail silently.
3. Get the channel id. For a public channel use `@channelname`. For a private
   one, forward any channel message to [@userinfobot](https://t.me/userinfobot),
   which reports the numeric id (it starts with `-100`).
4. Set `TELEGRAM_CHANNEL_ID` in Vercel and redeploy.

Verify the bot really can post before relying on it:

```bash
curl "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/getChatMember?chat_id=$TELEGRAM_CHANNEL_ID&user_id=$BOT_USER_ID"
# expect: "status":"administrator","can_post_messages":true
```

**What goes where.** Deal alerts go to the channel. Health warnings, the daily
summary and every bot reply stay in your private DM — subscribers should not see
that a feed is down, and must not be able to run `/pause`.

Two deliberate behaviours:

- Once a channel is set, your DM stops receiving alert copies. That DM is where
  operational messages live, and duplicating a busy feed into it buries them.
  Set `ALSO_DM_ALERTS=true` if you want both.
- **Unverified alerts are never published.** When the AI is offline the agent
  falls back to keyword-only matches labelled "⚠️ UNVERIFIED". Publishing a
  guess to an audience is worse than publishing nothing, so those go to your DM
  only.

## Event types

The radar reports six event types, configured in `src/config/events.ts`:

| Event | Confidence floor | Repeat window |
|---|---|---|
| 💰 funding | 0.70 | 72h |
| 🤝 acquisition | 0.70 | 72h |
| 🚀 launch | 0.75 | 168h |
| 🌐 expansion | 0.75 | 168h |
| 🏷️ rebrand | 0.75 | 168h |
| 🔗 partnership | 0.80 | 168h |

Each carries its own confidence floor because the categories differ in volume
and value: a false positive on a partnership is noise, while a missed funding
round is a real loss. Launches and partnerships also get a longer repeat window,
because the same announcement is recycled through trade press for days.

Turning a category off is a one-line `enabled: false` in that file. It is
removed from the prefilter, the prompt and the classifier's allowed values in
one go, so its items stop reaching the model rather than being classified and
then discarded.

Widening scope from deals to all six events raised the prefilter pass rate from
**16% to 46%** of items on live feeds. Most of that extra volume is absorbed by
the classifier rather than reaching you — AI cost is roughly 10-16 requests a
day against a 900 limit — but it is the number to watch if alerts get noisy.

## Bot commands

| Command | What it shows |
|---|---|
| `/status` | Last cycle, source health, AI usage, projected Vercel usage |
| `/last` | The last 5 alerts |
| `/stats` | Published→alerted latency, p50 and p95 over 7 days |
| `/sources` | Every feed and when it last succeeded |
| `/pause` | Stop alerting (cycles keep deduping) |
| `/resume` | Start alerting again |
| `/test` | Send a sample alert |
| `/help` | All commands |

`/help` and `/test` work even when the database is down, because those are the
commands you reach for when something is already broken.

---

## Local development

```bash
cp .env.example .env.local   # then fill it in
npm install
npm run db:init

npm run dev                  # http://localhost:3000
npm run check-sources        # fetch every feed, print status and item age
npm run dry-run              # full cycle, prints what WOULD alert, sends nothing
npm run test                 # everything, including one live Gemini call
npm run test:fast            # skips the live AI test (saves quota)
npm run lint
npm run build
```

`npm run dry-run` is the honest end-to-end check. It fetches real feeds,
classifies with the real model, and renders alerts exactly as they would appear —
without sending anything or writing to the database.

If you are running these from a slow or distant connection, raise
`MONGODB_SERVER_SELECTION_TIMEOUT_MS` in `.env.local`. The 8s production default
assumes the function sits next to the cluster.

---

## Staying inside the free tiers

### Vercel Hobby

Three limits matter, and they are billed differently:

| Meter | Limit | What counts |
|---|---|---|
| Active CPU | 4 hours/month | Real processor time. Waiting on the network does **not** count. |
| Provisioned Memory | 360 GB-hours/month | Memory × **wall-clock** time, including every millisecond spent waiting. |
| Invocations | 1,000,000/month | 43,200 used by the poll route. |

Provisioned Memory is the binding constraint, because a cycle that waits 20
seconds on Gemini is billed for 20 seconds at 2GB.

`/status` and the daily summary both show the projection. A Telegram warning
fires automatically once either meter is projected past 70%, at most once a day.

**Reading your actual usage**: Vercel dashboard → your project → **Usage** tab.

**Reading the logs**: Vercel dashboard → **Logs**. Every line is JSON with an
`evt` field, so you can filter to one event type. Useful ones: `cycle.done`,
`cycle.source_failed`, `alert.sent`, `classifier.failed`.

**If usage runs high**, slow the schedule to every 90 seconds in cron-job.org.
That cuts all three meters by a third. Alert latency rises by about 30 seconds.

**If you upgrade to Pro**, you can drop cron-job.org and let Vercel run the poll.
Add this to `vercel.json` and remove the external job:

```json
{
  "crons": [
    { "path": "/api/cron/daily", "schedule": "0 13 * * *" },
    { "path": "/api/cron/poll",  "schedule": "* * * * *" }
  ]
}
```

Vercel Cron sends its own `Authorization: Bearer ${CRON_SECRET}` header, so the
route needs no changes.

> Vercel Hobby is for **personal, non-commercial use**. Running this for a
> business requires a Pro plan.

### Gemini free tier

Requests are counted per model per UTC day in Mongo. Above 80% of
`GEMINI_DAILY_LIMIT` the agent classifies every other cycle so more items batch
into each request. At the limit it switches to `GEMINI_FALLBACK_MODEL`, which has
its own separate free allowance. If both are exhausted, strongly-matching items
are sent as clearly labelled **⚠️ Unverified** alerts rather than being dropped.

### Atlas M0

512MB. TTL indexes reap seen items after 30 days, rejected candidates after 30
days, and Telegram update records after 1 day. Real usage is a few MB.

---

## Sources

43 active feeds, all official RSS/Atom. No HTML scraping, no paywall circumvention.
Each was fetched and verified before being added, and its conditional-GET
support was measured — several publishers advertise an ETag but never answer
304, and those are marked `body-hash` rather than trusted.

**Newswires (60s)** — PR Newswire ×4.

CNW (PR Newswire Canada) is configured but disabled: its feed works from Europe
yet returns 404 from Vercel's US region every time, and its other list paths
are days stale from the US.

Also configured but disabled, because they block the bot with HTTP 403:
GlobeNewswire ×3 (Akamai bot protection), Finextra (blocks Vercel's IP
ranges), MaRS (Cloudflare bot challenge), Tech Funding News (403 since December
2026) and AdvisorHub (blocks Vercel's IP ranges). Re-test any of them with
`/api/admin/check-sources?only=<id>` before re-enabling.

**Regulatory (180s)** — SEC EDGAR 8-K, SEC EDGAR Form D

**Fintech and deals press (3-5 min)** — TechCrunch Fintech, Crunchbase News,
Pulse 2.0, The Fintech Times, deBanked, AlleyWatch, GeekWire, PYMNTS, Crowdfund Insider, Banking Dive, Payments Dive, Tearsheet,
PE Hub, Fintech Futures, Global Fintech Series, American Banker, National
Mortgage News, Coverager

**Canada (3-10 min)** — BetaKit, Financial Post, Fintech.ca, The Logic,
CFOtech Canada, Globe and Mail Business, Insurance Business Canada

**Broad coverage (10 min)** — Fortune, Bloomberg Technology, Sifted, Insurance
Journal, Digital Insurance, Insurance Business US, InvestmentNews,
WealthManagement.com, CoinDesk, The Block, Fintech Business Weekly, Product Hunt.
Axios is also broad but polled every 3 minutes: it answers 304 when nothing
changed, so frequent checks are cheap, and its CDN refreshes every 180s anyway.

**Markets (3 min)** — Benzinga, Seeking Alpha, MarketWatch, Cointelegraph.

**Real estate and mortgage (3-5 min)** — HousingWire, Mortgage Professional
America, Commercial Observer, Bisnow, Propmodo.

**Insurance, wealth and accounting (5 min)** — Carrier Management, Artemis,
Reinsurance News, Financial Advisor, RIABiz, Accounting Today,
CPA Practice Advisor, CFO Dive.

**Low volume (10 min)** — Journal of Accountancy, HR Dive, October Research.

These adjacent beats are polled for the fintech stories they carry; the
classifier drops the rest, so they add AI requests but not noise in the channel.

Generalist and high-volume sources are polled every 10 minutes because a
relevant story is rare there and every source adds fetch work to every cycle.

**Paywalled publishers** (American Banker, The Logic, Fortune, Bloomberg, Globe
and Mail) set `fetchArticle: false`: only the headline and summary the publisher
puts in its own feed are used, and the article page is never requested.

### Sources that were researched and rejected

Recorded in `REJECTED_SOURCES` in `src/config/sources.ts` with the reason for
each, so nobody re-adds a dead feed later. In short:

- **Block a descriptive User-Agent (403):** Business Wire, FinSMEs, ACCESSWIRE,
  The Financial Brand, Auto Finance News, Bank Automation News, ThinkAdvisor,
  PitchBook. Reading them would mean pretending to be a browser.
- **No public feed:** Forbes (section feeds 404), Reuters (discontinued), FT
  (paywalled), The Paypers, The Future Nexus, This Week in Fintech, Newsfile.
- **Stale:** the WSJ feed's newest item is about 20 months old.
- **Not news, would need scraping:** Y Combinator Launches/Companies,
  Wellfound, Techstars portfolio.
- **Rate limited at test time:** VentureBeat (429) — worth re-testing.
- **Paid newsletter:** Axios Pro Rata (Axios's free top-stories feed is enabled).

### Why SEC is polled every 180s, not 60s

EDGAR's `browse-edgar` CGI intermittently applies a **~10 second server-side
delay**. Measured from Vercel, repeated samples returned in 10,070-10,128ms —
far too consistent to be network latency — interleaved with sub-second
responses. Roughly three calls in five are throttled. The same behaviour appears
from a laptop, so it is the endpoint, not Vercel's IP ranges.

Feeds are fetched in parallel, so one 10s response makes the entire cycle 10s of
wall time, and Vercel bills Provisioned Memory by wall time:

| SEC interval | Avg cycle | Projected | Share of 360 GB-h |
|---|---|---|---|
| 60s | 6.12s | 147 GB-h | 41% |
| **180s** | **2.24s** | **54 GB-h** | **15%** |
| 300s | 1.46s | 35 GB-h | 10% |

Two sources were going to consume 41% of the monthly allowance. At 180s they
cost 15%. The price is up to two extra minutes of latency on SEC filings, which
is acceptable — an 8-K is the legal disclosure of a deal the wires have usually
already reported, and the wires are still polled every 60s.

If SEC latency matters more to you than budget headroom, `SEC_INTERVAL` in
`src/config/sources.ts` is a one-line change. A better long-term fix is
`efts.sec.gov/LATEST/search-index`, SEC's full-text search API, which returned in
2.5s and supports filtering by form type — but it is a JSON search API rather
than an Atom feed, so it needs its own adapter.

### SEC Form D

Form D entries carry only a company name — no amount, industry or location.
Sending all of them to the model would burn the daily quota producing
`region: unknown` for hundreds of filings. They are instead filtered by name:
fintech-sounding names pass, and the investment vehicles that dominate the form
(funds, SPVs, series LLCs) are vetoed. On a live sample, 0 of 40 Form D entries
warranted an AI call.

---

## Environment variables

Every variable is documented inline in [`.env.example`](.env.example).

Secrets never appear in logs. The Telegram token lives in the request URL, so the
API helper is written never to echo a failing URL — there is a test asserting
this.

---

## Project layout

```
src/
  config/
    sources.ts        every feed, with verified conditional-GET support
    keywords.ts       prefilter terms and SEC rules
  lib/
    feeds/            fetch (conditional GET), parse (RSS/Atom/SEC)
    dedupe/           URL and title normalization, seen-items store
    prefilter/        the cheap filter in front of the AI
    classifier/       Gemini provider, prompt, resilient JSON parsing
    alerter/          channel interface, Telegram DM, message formatting
    store/            Mongo client, schema, indexes, lock, candidates, deals
    budget/           CPU and wall metering, Hobby projection
    pipeline/         the cycle itself, health warnings
    telegram/         bot commands, daily summary
  app/
    api/cron/poll     one cycle per call
    api/cron/daily    daily digest
    api/telegram/     webhook
    api/admin/        source health from the deployment
    deals/            the dashboard
scripts/              db:init, check-sources, dry-run, set-webhook, reset-metrics
tests/                209 tests, fixtures with 10 ground-truth headlines
```

The core is plain TypeScript under `src/lib/` with no Next.js imports, so it runs
identically from a route or a local script.

---

## Troubleshooting

**No alerts at all.** Check `/status`. If "Last cycle" is minutes old, the
scheduler has stopped — check cron-job.org. If cycles are running but sources are
unhealthy, run the admin check-sources endpoint.

**"That command failed."** The database was unreachable. Check Atlas is running
and that Network Access still allows `0.0.0.0/0`.

**Alerts stopped but cycles are running.** You may have `/pause`d. `/status` says
so explicitly. Otherwise check AI usage — you may have hit the daily limit.

**A source shows as unhealthy.** Often temporary. If it persists, run
`npm run check-sources` locally: if it works there but not from Vercel, the site
is blocking Vercel's IPs, and the source should be disabled in
`src/config/sources.ts`.

**Duplicate alerts.** Should be impossible — a unique index makes double-sending
structurally unavailable. If it happens, the same deal was reported under two
different company spellings. Check `dealKey` normalization in
`src/lib/dedupe/normalize.ts`.
