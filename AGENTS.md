# AGENTS.md — NIIS Scheduling Automation

Instructions for AI coding agents working in this repo. This repo is the **Docker**
port of the NIIS scheduling automation: it drives NIIS (nationalis.com) and Google
Voice via Playwright/Chromium, texts unscheduled orders, answers customer replies,
books USAA property inspections on Google Calendar, syncs appointments back into
NIIS, sends day-of reminders, and serves a password-protected web dashboard.

## Hard rules (never violate)

- **Secrets live only on the production VM** (Proxmox VM 102 `niis-automation` on
  `tootsieroll`; `ssh niis`, 192.168.7.213) in `~/niis-automation/.env` (mode `600`).
  Never put real credentials in this repo — `automation_source.js` uses placeholders
  (`__NIIS_USER__`, etc.) that `app.js` substitutes from env at runtime. `.env.example`
  is the placeholder template; keep it secret-free.
- **Never run the desktop and Docker schedulers at the same time.** Two live
  schedulers will double-text customers. The desktop automations are intentionally
  paused while this Docker scheduler runs. Check before resuming anything desktop.
- **Do not weaken browser security** or find another way around a denied permission.
- **Do not send a test text to Matt (4407240536).** He is the backup alert recipient
  and the dedicated morning-agenda recipient — never use him for tests. Test to Trevor
  (2165092893) or a customer-approved number instead, and only with the user's OK.
- **Weekdays only** (ET). Cold texting runs 7:00 AM–6:00 PM ET; the reply role runs
  all day on weekdays; day-of reminders keep the 7 AM–6 PM ET window.

## Voicemail callback

The reply job scans GV Voicemail every 30 s (`processVoicemailCallbacks` in
`automation_source.js`). First successful scan baselines existing voicemail keys in
`ST.vmSeen`; any new key triggers an outbound Twilio call via REST
(`TWILIO_ACCOUNT_SID` + `TWILIO_AUTH_TOKEN`, caller ID `TWILIO_CALLER_ID` if
verified, else `TWILIO_FROM_NUMBER`) to `VOICE_PUBLIC_URL/voice/callback`. Answered
callbacks go straight to the agent; state is tracked in `ST.voiceCallbacks`
(max 2 attempts, paused/dry runs skip). Requires `VOICE_PUBLIC_URL`.

Manual dashboard calling: the **Phone agent** card posts a number to
`POST /api/voice/call` (`web.js`), which places a Twilio call to
`VOICE_PUBLIC_URL/voice/manual` using the same caller-ID fallback. Answered calls
connect straight to the agent with a "calling about your property inspection"
greeting and are logged in `state/voice_calls.json` (`direction: outbound-manual`).

## Architecture

One shared automation source, run in two offset roles so they never overlap in the
browser. The scheduler lives in `app.js` (`main()` → `tick()`), checking ET time
every 2 seconds:

| Role | Minutes | Window (ET, weekdays) | Job |
|---|---|---|---|
| `cold` | :00/:10/:20/:30/:40/:50 | 7:00–18:59 (hours 7–18) | Close-outs + cold texts (+ Slybroadcast voicemail at final attempt) |
| `reply` | every tick (2 s) | all day (weekdays) | Customer replies, calendar booking, calendar→NIIS sync, day-of reminders*, morning agenda†, Telegram commands |

*Reminders are dispatched from the reply job but gated to 7 AM–6 PM ET inside
`sendAppointmentReminders()` in `automation_source.js`.
†The morning agenda is dispatched from the reply job, normally on the first run at
or after 7 AM ET and only when today has inspections; see Alerts below.

The Docker scheduler is the production owner. State is per-role JSON on disk
(`state/cold.json`, `state/reply.json`); outbound sends (texts, emails, voicemails,
calls) are appended permanently to `state/sent_activity.jsonl` for the Activity tab;
`daily` / `all` is only for manual runs.

## Key files

| File | Purpose |
|---|---|
| `automation_source.js` | The automation (both roles). Built into a function by `app.js`; placeholders substituted from env. **Source of truth for behavior.** |
| `app.js` | Docker runner: Playwright persistent context, env→`ARGS` wiring, scheduler tick loop, `MODE=once`/`MODE=login`. |
| `web.js` | Dashboard server (port **8787**, Basic Auth). `/api/summary` (includes `sentActivity` built from `state/sent_activity.jsonl` + state backfill + all `voice_calls.json`), `/api/orders` (NIIS search), `/api/pipeline` (orders by contact step), `/api/review` (+ `/resolve`, `/reopen`), `/api/settings`, `/api/control`, `/api/reschedule*`, `/api/voice/call` (manual agent call), `/vendor/*` (local Bootstrap assets), `/api/feature-request`, `/voice/*` (Twilio webhooks, not session-gated), and `/browser/*` (authenticated HTTP + WebSocket reverse proxy to the automation container's internal noVNC server; never exposes VNC directly). |
| `voice.js` | Inbound phone agent (Twilio webhooks). GV forwards to a Twilio number; rings `VOICE_HUMAN_NUMBER`, then a speech-driven agent (Gather input=speech + Polly TTS) collects the address, offers real open Tue/Thu slots, books on the calendar, and queues post-call SMS for Google Voice. `/voice/callback` connects an answered outbound voicemail callback straight to the agent (no human ring); `/voice/manual` does the same for dashboard-placed calls. Talks to the reply job via `state/voice_requests` / `state/voice_responses` / `state/voice_outbox`; logs calls to `state/voice_calls.json`. |
| `web_ui.html` | Bootstrap 5 dashboard frontend: dark/light theme toggle, automatic seasonal/holiday decorations (ET date → `html[data-season]` greeting strip, particles, corner emblem, seasonal accents: New Year's, Valentine's, St. Patrick's, Easter, spring, Memorial Day, summer, July 4th, Labor Day, fall, Halloween, Veterans Day, Thanksgiving, Christmas, winter), KPI cards, inline SVG charts (pipeline scheduled %, 14-day activity, weekly appointments, reply outcomes), Activity tab with unified all-sent messages/calls/voicemails table and All/Texts/Emails/Voicemails/Calls filters (plus all stored Phone agent calls), clickable Contact Pipeline stages (list/move orders between text1 → text2 → voicemail → call → closeout), Human Review page with pending-count nav badge and manual **Set step** modal, **Browser** tab with live noVNC view of the automation Chromium window, Contact Pipeline Set step buttons, order search, Phone agent manual-call form, reschedule, settings (incl. pipeline step switches and wait hours), auto-refresh interval, copy log. |
| `vendor/` | Locally vendored Bootstrap 5.3.3 assets (`bootstrap.min.css`, `bootstrap.bundle.min.js`); `web.js` serves them from `/vendor/*`. |
| `shim.js` | `createTools` — minimal browser tool surface used by `automation_source.js`. |
| `entrypoint.sh` | Starts Xvfb + x11vnc (localhost only) + noVNC/websockify on internal port 6080 and runs Chromium headed so the dashboard Browser tab can show it; `BROWSER_VIEW=0` falls back to headless (`HEADLESS=1`). VNC/noVNC ports stay unpublished and are proxied by `web.js` under `/browser/` behind dashboard auth. |
| `Dockerfile` | Node ≥20 + Playwright/Chromium image. |
| `docker-compose.yml` | `niis-automation` + `niis-web` services; GHCR image, `pull_policy: missing`. |
| `.env.example` | All env vars (placeholders). Mirror new vars here when you add them. |
| `.github/workflows/docker.yml` | Builds/pushes `ghcr.io/midsummerred32/niis-scheduling-automation:latest` (+ `sha-*`) on push to `main`. |
| `README.md` | Feature/setup docs. Keep in sync with behavior changes. |

## Appointment & scheduling rules

- **Tue/Thu 9–5**, 30-min visit, **30-minute minimum travel gap**, **2-hour lead**,
  **no same-day appointments**, **at most 14 days in advance** (ET calendar days:
  `SLOT_HORIZON_DAYS = 14` + `bookingHorizonEndMs()`, enforced in `validSlot()` +
  `openSlots()`, with mirrored validation in `web.js` `validateSlotEt()`).
- **Travel-time conflict avoidance:** `gcalBusy()` returns busy intervals with event
  locations; `driveNeedMin()` geocodes addresses (US Census → Nominatim, Ohio-only) and
  routes (OSRM → haversine fallback), cached in `ST.travelGeo` / `ST.travelCache`.
  Required gap = `max(TRAVEL_MIN, ceil(driveMin)+10)`, fallback 45 min for unknown
  addresses, 0 for the exact same address. `slotTravelConflicts()` blocks overlap or
  insufficient drive gap; it is used by `openSlots()`, direct reply booking,
  `executeReschedule()`, and `resolveScheduleConflicts()`. The reply job scans upcoming
  inspection events and auto-reschedules automation-booked conflicting events
  (`STATS.conflictRescheduled`), flagging self-booked conflicts for manual
  reschedule in the run report (`STATS.conflictsManual`); reschedule failures
  (confirmation text/NIIS update) are alerted. `busyWithoutOwn(..., eventId)` excludes the event
  being moved from its own conflict check. Never weaken this by trusting time gaps alone.
  `CONFLICT_EXEMPT_ORDERS` (host-only env, comma-separated order/event ids) makes the
  scanner skip those existing appointments and their alerts; it does not disable
  prevention checks for new bookings.
- When offering times, **cluster** near existing calendar appointments (closest gap
  respecting travel buffer, then busier day, then earliest).
- Self-booked Google Calendar link appointments are matched to the NIIS queue by
  phone/alternate phone/property address and mirrored into NIIS via `setAppt.cfm`
  (`syncCalendarAppointmentsToNiis`, state `ST.selfBookedSync`, max 2/run, 20-min
  retry; same-day self-booked events are skipped and flagged for manual entry).
- **Customer-requested deferrals:** a reply like "can't schedule until Jan 5" / "try me
  after the holidays" / "don't text me until next month" (`parseDeferUntil`) logs a
  NIIS note, stores `deferredUntil[orderId]`, and suppresses cold texts, close-outs,
  voicemails, and Telegram `/text` until that date. A dated "don't text me until …" is
  a deferral, **not** a permanent opt-out (permanent words still opt out). "Now works /
  go ahead" clears the hold.
- **Rescheduling:** booked orders leave the queue after NIIS sync, so Phase 0 also
  watches booked customers via synthetic orders built from `gcalSyncableEvents()`.
  A booked reply with reschedule intent / a concrete new time / a numbered pick from
  `rec.rescheduleSlots` runs `executeReschedule()`: `validSlot()` + busy check
  (excluding the order's own event), calendar PATCH preserving duration
  (`gcalReschedule`), NIIS `setAppt` update (`submitApptToNiis`, log-note fallback +
  alert on failure), customer text ("You're rescheduled for …"), and state fixes
  (`booked`, `selfBookedSync.status`, reminder cleared). Vague requests get numbered
  reschedule offers — nothing moves without a concrete valid slot.
- Special reschedule cases:
  - A reschedule request that repeats the current booking ("I have an appt Jan 12 at
    9; can we move it?") drops the echoed old time and falls through to offering fresh
    slots within the 14-day horizon (excluding the current appointment).
  - `"a week or more later"` / `"a week later"` is anchored to
    `bookedStartMs + 7 days`; beyond the 14-day horizon it falls back to the next open
    in-window slots.
- Operator paths: Telegram `/reschedule <id> <date time>`, one-off
  `MANUAL_RESCHEDULE="<id>|<ISO ET>"` on a `MODE=once` reply run (never in `.env`), and
  the dashboard (per-appointment button + batch by source date/from–to window), which
  queues kind=`ask` requests in reply state `webRescheduleRequests`: the reply job
  texts up to 3 open slots (`askRescheduleText`, registered in
  `isAutomationOutboundText`) and the move happens only when the customer replies;
  self-booked events without an order id use event-keyed reply records
  (`event:<id>`, watched by Phase 0) and calendar-only moves
  (`executeCalendarEventReschedule`).

### Customer-text quiet hours (08:00–20:00 ET)
Customer-facing texts (reply proposals, confirmations, reschedule offers,
post-call follow-ups, manual replies from `pending_send.js`) only go out during
daytime ET (`isCustomerTextHoursET()`: hour >= 8 and hour < 20). Messages that
arrive overnight stay unhandled for the first in-hours reply run instead of
waking the customer. Enforced in `replyScan` (returns 0 reads overnight, state
untouched), `processVoiceOutbox` (queued post-call GV SMS wait for morning),
`resolveScheduleConflicts` (auto-reschedule texts skipped overnight), and
`web.js` `/api/reschedule` batch (operator-triggered customer texts wait for
morning). Day-of reminders keep their existing 7 AM–6 PM ET window. The cold job,
calendar sync, NIIS logging, and runtime housekeeping are not gated by quiet
hours.

### Tapback handling
Reaction-only tapback/emoji messages (`👍`, `❤️`, `😊`, …) are customer
responses, not human handovers — skipped instead of handed off for human review.
The handled signature is persisted so the reply job does not re-open the same
reaction every run, but an existing appointment action or pending manual-review
action is never clobbered (`tapbackAt` / `tapbackText` recorded on the reply
record).

### Self-booked sync out-of-horizon handling
Calendar inspection events beyond `bookingHorizonEndMs()` are NOT mirrored into
NIIS. Recorded as `selfBookedSync[eventId].status = "out-of-horizon"` (start,
orderId, checkedDate) and reported in the run report / Telegram hint; once inside
the 14-day window they are re-evaluated normally. If a synced booking is later
cancelled out-of-horizon, the event key is marked `cancelled-out-of-horizon` and
the customer is offered valid slots within the window.

### Order removal from NIIS queue
When an order disappears from the NIIS unscheduled queue (`schedAppts.cfm`) —
because it was booked elsewhere, cancelled, or removed — its tracking state is
cleaned up at the end of each run. `contactStep`, `deferredUntil`, `pendingClose`,
`contactInfo`, and `texted` entries for that order ID are deleted. `ST.closed`
history and `ST.replies` state for booked orders (needed by the reply job to
handle customer responses) are preserved.

### Same-address slot clustering
Orders at the same property address are scheduled at similar times. When offering
or booking slots, the automation collects already-booked appointment times for
other orders at the same normalized address (`normAddrForCluster`) and prefers
open slots near those anchor times (`getSameAddressAnchors`, used as the
`anchorMs` parameter of `openSlots`). This clusters inspections at the same
property so the inspector can visit multiple orders in one trip. Addresses are
normalized (uppercase, punctuation stripped, whitespace collapsed) for matching.
`contactAddr` is stored on reply records when an appointment is booked or
rescheduled so the anchor lookup can find same-address bookings.

- **Human-in-the-loop guard:** automation recognizes its own outbound templates
  (cold text, proposals, confirmations, reminders). A different outbound GV message
  after the automation's last template message = a human handled the thread → manual
  hold, no booking/proposal over it, no cold text/voicemail for 3 days, reminder
  suppressed if a human already messaged today. See `humanOutbound()`.

## Slybroadcast (ringless voicemail)

- Gated by env, dormant until configured. Configured ⇔ UID + password + caller ID +
  (`SLYBROADCAST_SYS_AUDIO` preferred, or `SLYBROADCAST_AUDIO`, or `SLYBROADCAST_AUDIO_URL`).
- In the cold job, orders at the final attempt before close-out (`SLYBROADCAST_MIN_ATTEMPTS`,
  default 2) get a voicemail **instead of** the final SMS; NIIS note `Left message
  (Automated Slybroadcast).`; state `ST.voicemails` prevents repeats; API failure →
  falls back to the normal GV SMS. Caller ID is the GV number `2162024081` (host `.env` only).

## Alerts

- Telegram-only automation-health alerts (`@NIIS1738Bot`, chat `5376514131` via
  `TELEGRAM_*`); no SMS copies are sent to `NOTIFY_PHONE`.
- Alerts fire **only for problems that keep the automation from running correctly**:
  failed runs, errors, expired NIIS sessions, failed automation actions
  (confirmation text/NIIS update failures, phone-agent SMS failures after 3 tries,
  failed voicemail callbacks, missing Twilio callback config).
- Business/workflow events — manual replies, customer deferrals, human-handled
  threads, schedule/travel conflicts, phone-agent bookings, deferred voicemail
  callbacks, same-day self-booked manual entries — stay in the run report and
  dashboard and never ping Telegram. `maybeNotify()` filters through
  `isHealthAlert()`; add new alert lines to `HEALTH_ALERT_PREFIXES` only if they
  are automation-health problems.
- Failure alerts that mention an order include order id + property address +
  phone + the customer's exact message when relevant (`orderAlertContext()` in
  `automation_source.js`).
- Alert dedupe: fatal run failures alert at most once per hour per role/error
  signature (`ST.lastFatalNotify`); ordinary `Errors:` alerts have a 1 h cooldown
  per signature (`ST.lastErrNotify`). The repeated failing run still updates the
  dashboard report, but Telegram is not spammed every tick.
- **Morning agenda:** the reply job texts `AGENDA_PHONE` once per weekday morning
  (first run at/after 7 AM ET; retries until 10 AM) with today's inspection times,
  addresses/locations, phones, and order ids. Silent when there are no inspections;
  `ST.agendaSent` prevents duplicates.

## Developing & testing

```bash
# Syntax check (automation_source.js is a function body, wrapped here):
node --check app.js web.js
node -e 'const fs=require("fs");const s=fs.readFileSync("automation_source.js","utf8");new Function("input","tools","return (async () => {\n"+s+"\n})();");console.log("ok")'

# One dry run of a role against Docker-host code (use a temp STATE_DIR):
docker compose run --rm -e MODE=once -e ROLE=cold -e DRY_RUN=1 -e STATE_DIR=/tmp/dry-state niis-automation
# ROLE=reply for the reply side. DRY_RUN never sends texts or writes real state.
```

- **Browser profile lock:** a `MODE=once` run opens the same persistent profile
  (`data/browser/`). If two instances collide, remove stale
  `data/browser/SingletonLock`, `SingletonCookie`, `SingletonSocket` between runs,
  and never run a `once` while the scheduler container is live.
- **Dashboard:** port **8787** (never 8080). Basic Auth from `WEB_USER`/`WEB_PASSWORD`
  and/or Google sign-in (`/auth/google/login`, restricted to `GOOGLE_ALLOWED_DOMAIN`
  default `leavittunited.com`, `WEB_AUTH_MODE=basic|google|both`); see README Setup.
  NIIS order search (`/api/orders`) logs into NIIS over HTTP and parses
  `inspector.cfm` rows; `total` = rendered row count (NIIS can report `Total: 0`
  with rows present). Parser is tested against raw samples — re-verify against a
  fresh sample if NIIS markup changes.

## Deployment

Runtime state/data/logs and `.env` live **on the production VM only** (`ssh niis`,
192.168.7.213; Proxmox VM 102 on `tootsieroll`, `~/niis-automation/`); they are gitignored
here (`data/ state/ logs/`). The old generalized `docker` host copy was stopped at the
2026-12-15 migration — do not start NIIS containers there (would double-run).

1. Commit + push to `main` → GitHub Actions builds/pushes the GHCR image.
2. On the host: `cd ~/niis-automation && docker compose pull && docker compose up -d`.
3. **Gotcha:** full `docker compose pull` has stalled on the large Chromium layer on
   this host. Fast workaround — rebuild a thin layer with only the changed files:
   ```dockerfile
   FROM ghcr.io/midsummerred32/niis-scheduling-automation:latest
   COPY --chown=node:node app.js automation_source.js web.js web_ui.html voice.js ./
   COPY --chown=node:node vendor ./vendor
   ```
   Build it, tag as `...:latest`, then `docker compose up -d --no-build`. (`docker
   compose up -d` alone keeps the old image — always pull or rebuild.) Copy `vendor/`
   to `~/niis-automation/` and keep the `vendor` COPY line in `Dockerfile.thin`
   whenever dashboard assets change; `/vendor/*` otherwise 404s and the UI loses its
   Bootstrap styling.
4. Verify: `docker compose ps` (both services up), `logs/automation.log` shows
   `Scheduler starting (weekdays all day; cold 7:00-18:00 ET, reply all day; ...)`,
   and the next tick reports `ok: true` in `state/runtime.json`.

## When you change behavior

- Update `README.md` (and `../AUTOMATION.md` if present) and `.env.example` for any
  new env var. Keep the two docs consistent.
- Keep `automation_source.js` and any desktop reference copy in sync if both exist.
- Before pushing, grep the diff for secrets
  (`NIIS_PASS=`, `WEB_PASSWORD=`, `SLYBROADCAST_PASSWORD=`, `GCAL_REFRESH=`) — only
  placeholders may appear.
- After deploying, watch one tick of each role in `logs/automation.log` and confirm
  `state/runtime.json` has no `error` before calling it done.
