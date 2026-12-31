# NIIS Scheduling Automation — Project Documentation

> NIIS = National Information Services (nationalis.com), used by Leavitt United
> Insurance / USAA for property inspection orders. This app automates outreach,
> scheduling replies, calendar booking, Twilio phone-agent handling, and a web
> dashboard for Matt Leavitt's inspection scheduling workflow.

---

## Overview

This Docker app pulls unscheduled inspection orders from NIIS, contacts insured
customers via Google Voice SMS, answers their replies, proposes real open
Tuesday/Thursday inspection slots, books those slots on Google Calendar, and
mirrors bookings back into NIIS. It runs on a production VM (Ubuntu VM 102
`niis-automation` on `tootsieroll`, `ssh niis`, 192.168.7.213) in two containers:

| Container | Role | Port |
|-----------|------|------|
| `niis-automation` | Scheduler + reply job (Playwright/Chromium; GV + NIIS + Calendar + Telegram) | none external |
| `niis-web` | Dashboard server + Twilio voice webhooks | 8787 |

State lives on disk in `state/` and is shared between containers via
`docker-compose` volume mounts. A persistent Chromium profile under `data/browser`
holds the Google Voice and NIIS login sessions.

---

## Features

### Holidays off
No automated runs on weekends or US holidays: New Year's Day, MLK Day,
Presidents' Day, Memorial Day, Juneteenth, Independence Day, Labor Day,
Columbus Day, Veterans Day, Thanksgiving and the day after, Christmas Eve,
Christmas Day, and New Year's Eve (fixed-date holidays observed Fri/Mon when
they fall on a weekend). Cold texts, replies, appointment reminders, emails,
Slybroadcast voicemails, voicemail callbacks, and outbound phone-agent calls are
all skipped; a holiday banner appears on the dashboard and manual dashboard
calls are blocked with a holiday message. Set `HOLIDAYS_DISABLED=1` only for
testing if a run must bypass the calendar.

### Cold texting
Every 10 minutes (`:00/:10/:20/:30/:40/:50`), weekdays 7:00 AM–6:00 PM ET (not on holidays):
- Pulls unscheduled orders from NIIS.
- Sends the standard scheduling text (per-county booking link) from Google Voice.
- Logs an attempt in NIIS (`Left message.`).
- Closes out orders at step 5 (after 24 hours past last text). Alternate contact info from order notes / special instructions is used when present.

### Real-time reply handling
Checked every 2 seconds, all day weekdays:
- Scans Google Voice threads for customer replies.
- Answers customer replies: proposes open Tue/Thu 9–5 slots (travel-time aware),
  books a named or numbered valid slot on Google Calendar, sends confirmation text.
- Logs each attempt.
- Mirrors calendar inspection appointments into NIIS (`setAppt.cfm`).

### Human-in-the-loop guard (manual review)
If a human sends a *different* message in a Google Voice thread after the
automation's last template message (cold text, proposal, confirmation, reminder),
the thread is treated as human-handled:

- **No** auto-reply booking or proposal over it.
- **No** cold text or voicemail piled on top.
- **No** duplicate reminder — recorded as a manual hold instead.
- The thread is recorded as human-handled and reported in the run
  report/dashboard (no Telegram alert); the operator can decide with
  `/resolve <id>`, `/close <id> [comment]`, or `/reply <id> <message>`.
- Human-message replies are not auto-flagged into hard `manual` hold state; they
  are recorded (`humanText`, `humanDetectedAt`) for operator review.

### Customer-requested deferrals
"Can't until Jan 5", "try me after the holidays", "don't text me until next month":
- Logs a NIIS note; stores `deferredUntil[orderId]`.
- Sends **no** cold text, close-out, voicemail, or Telegram `/text` until that date.
- "Now works / go ahead" clears the hold. Permanent words ("unsubscribe", "stop
  texting") opt out instead.
- Operator: `/defer <id> YYYY-MM-DD` or `/undefer <id>` via Telegram, or Defer /
  Undo buttons in the dashboard order search.

### Dead-end reply closeout
Replies like "I cancelled", "won't schedule", "not interested", "sold", "wrong
number" permanently opt out the number and close the order out in NIIS with
comment `Insured states, "<customer message>"`.

### Contact sequence
Per order, tracked in `ST.contactStep[id]`: **text1 → text2 → voicemail → call →
closeout**.

- Email is involved at step 1 when an email address is known (from order details or
  the customer's thread).
- **Special instructions scanning** (`readSpecialInstructions`): reads the NIIS order
  detail page (`/forms/index.cfm?pk=<id>`) for alt phone, email, or preferred
  contact method. Better contact info found there overrides defaults.
- Orders with no phone / no contact info are closed out with a **"no contact info"**
  comment so they are not re-queued endlessly.
- **Pipeline rules (web UI):** each of the five steps can be toggled off in
  Settings (`pipelineText1Enabled` … `pipelineCloseoutEnabled`; all default on).
  A disabled step is skipped automatically to the next enabled step (if closeout
  is disabled, orders stay at closeout and are not closed). The wait between the
  first and second text (`pipelineTextGapHours`, default 24, 0–168) and the wait
  after the last text before closeout (`pipelineCloseoutDelayHours`, default 24,
  0–168) are also editable in Settings and apply on the next run without a restart.

### Activity tab — all sent messages, calls & voicemails (Dashboard web UI)
The **Activity** tab's **Messages, calls & voicemails sent** card lists every recorded
outbound action newest first: texts (cold outreach, replies/confirmations, reminders,
morning agenda/alert forwards, manual `/text` and `/reply`, phone-agent follow-ups),
scheduling emails, Slybroadcast ringless voicemails, and outbound phone-agent calls
(voicemail callbacks, pipeline calls, dashboard manual calls). Filter buttons switch
between **All / Texts / Emails / Voicemails / Calls** and show the visible count; row
details include recipient, order id, description, message subject/text, and call
outcome/duration when known.

`/api/summary` includes `sentActivity` built by `buildSentActivity()` in `web.js`:
- **Permanent log:** sends append one JSON line `{ at, type, kind, orderId, to, sid,
  detail, body }` to `state/sent_activity.jsonl` at send/call time.
  `automation_source.js` writes via `recordSent()` (Google Voice texts, scheduling
  emails, Slybroadcast voicemails, Twilio callbacks/pipeline calls); `web.js` writes
  dashboard manual calls via `appendSentActivity()`. Calls merge with
  `voice_calls.json` by Twilio SID for outcome/duration.
- **Legacy backfill:** entries sent before the JSONL log existed are recovered from
  `cold.json` (`texted`, `emailsSent`, `voicemails` — latest per order only),
  `reply.json` (`reminders`, `agendaSent` latest day, reply confirmations/offers with
  `textOk`), and outbound rows in `voice_calls.json`. Backfilled entries are deduped
  against logged events at identical send timestamps.
- **Calls list:** the separate **Phone agent calls** card returns all calls from
  `voice_calls.json` (previously limited to the latest 20). Inbound calls are shown
  there but not in the outbound sent card.

### Human Review page (Dashboard web UI)
The **Human Review** page (nav button with a red pending-count badge) lists items that
need a person: unresolved manual customer replies (`action: "manual"` without `human`),
automation reply failures (`error`, `propose-failed`, `booked-manual`), and human-held
threads (`reply.humanHold`). `GET /api/review` and `summary.review` return
`{ pending, resolved, counts: { human, manual, automation }, pendingItems, resolvedItems }`.
Tabs filter **Pending / Resolved / All** and by type; **Mark resolved** posts
`/api/review/resolve` and **Reopen** posts `/api/review/reopen` (both update
`reply.json → resolvedManual`). Each row's **Set step** button opens the shared
**Set contact step** modal (prefilled with the order's current `contactStep`) and
posts `/api/orders/{id}/step` to manually set the pipeline stage. The nav badge, page
counts, and the browser-tab `(N)` title prefix update on every auto-refresh; the Dashboard
**Needs attention** KPI shows the same pending count and opens the page.

### Contact Pipeline card (Dashboard web UI)
The Dashboard's **Contact Pipeline** card shows clickable stage badges with order
counts (First text, Second text, Voicemail, Call, Closeout). Clicking a stage expands
`GET /api/pipeline?step=<step>`, listing the orders currently at that step with known
phone, last text/voicemail/email times, reply info, notes, and whether the order is
closed. Each row has a **Choose stage** dropdown, a **Set step** button that calls
`POST /api/orders/{id}/step` (`{ "step": "text1|text2|voicemail|call|closeout" }`),
and a **View** button that opens the order search on the Orders page. The Human
Review page **Set step** button and Order detail **Step →** buttons use the same
endpoint. Moving an order writes `state/cold.json` directly (`contactStep`); moving
back to 1st text
also clears its `texted`/`voicemails`/`closed` entries, and moving out of closeout
clears `closed`. Dashboard edits made during an in-flight cold run are merged back
in `app.js` so they are not overwritten. Disabled steps show an `off` marker on the
badge.

### Rescheduling booked appointments
Booked customers stay watched after their order leaves the queue. Concrete new time
requests ("move it to Thursday 11am") are validated (Tue/Thu 9–5, travel buffer,
2-hour lead, no same-day, within 14 days) and the Google Calendar event is moved; NIIS is updated
(`setAppt.cfm`); the customer is texted "You're rescheduled for …". Vague requests
get numbered alternative slots first — nothing moves until the customer picks.

Operator paths: Telegram `/reschedule <orderId> <date time>`, one-off
`MODE=once` run with `MANUAL_RESCHEDULE="<id>|<ISO ET>"`, and the dashboard
**Reschedule** button per appointment plus batch asks (date + from–to window).

### Travel-time conflict avoidance
- Addresses geocoded (US Census → Nominatim fallback); drive time estimated
  (OSRM → haversine fallback), cached in `ST.travelCache` / `ST.travelGeo`.
- Required gap = max(30 min, drive time + 10 min cushion); 45 min conservative
  fallback for unresolved addresses; 0 for exact same address.
- New bookings, replies, reschedules, and Telegram `/reschedule` all reject
  conflicting slots.
- A reply-job scan watches upcoming automation-booked appointments: conflicts are
  auto-moved to the nearest feasible slot (calendar + NIIS + customer text).
  Self-booked / immovable conflicts are flagged in the run report for Trevor/Matt.
- `CONFLICT_EXEMPT_ORDERS` (host-only env, comma-separated order/event ids) skips
  those events from the scanner/alerts only; prevention checks for new bookings
  still apply.

### Customer-text quiet hours (08:00–20:00 ET)
Customer-facing texts (reply proposals, confirmations, reschedule offers,
post-call follow-ups, manual replies from `pending_send.js`) only go out during
daytime ET (`isCustomerTextHoursET()`: hour >= 8 and hour < 20). Messages that
arrive overnight stay unhandled for the first in-hours reply run instead of
waking the customer. Enforced in:
- `replyScan` — returns 0 reads overnight (state/signatures untouched).
- `processVoiceOutbox` — queued post-call GV SMS wait for morning.
- `resolveScheduleConflicts` — auto-reschedule texts skipped overnight.
- `web.js` `/api/reschedule` batch — operator-triggered customer texts wait for
  morning (`break` when out of hours).
Day-of reminders keep their existing 7 AM–6 PM ET window. The cold job,
calendar sync, NIIS logging, and runtime housekeeping are not gated by quiet
hours.

### Tapback handling
Reaction-only tapback/emoji messages (`👍`, `❤️`, `😊`, …) are customer
responses, not human handovers — they are skipped instead of being handed off for
human review. The handled signature is persisted so the reply job does not
re-open the same reaction every run, but an existing appointment action or a
pending manual-review action is never clobbered (`tapbackAt` / `tapbackText`
recorded on the reply record).

### Rescheduling a booking
A booked reply with reschedule intent validates the slot (`validSlot()` + busy
check excluding the order's own event), moves the Google Calendar event
(`gcalReschedule`), updates NIIS (`submitApptToNiis` with log-note fallback +
alert on failure), texts the customer ("You're rescheduled for …"), and fixes
state (`booked`, `selfBookedSync.status`, reminder cleared). Vague requests get
numbered reschedule offers — nothing moves without a concrete valid slot.

Special cases:
- A reschedule request that repeats the current booking ("I have an appt Jan 12
  at 9; can we move it?") is not a dead end: the echoed old time is dropped and
  the flow falls through to offering fresh slots within the 14-day horizon
  (excluding the current appointment).
- `"a week or more later"` / `"a week later"` is anchored to
  `bookedStartMs + 7 days`; if that lands beyond the 14-day horizon it falls
  back to the next open slots inside the window.
- Operator paths: Telegram `/reschedule <orderId> <date time>`, one-off
  `MODE=once` run with `MANUAL_RESCHEDULE="<id>|<ISO ET>"`, and the dashboard
  (per-appointment button + batch ask by date/window).

### Self-booked sync out-of-horizon handling
Calendar inspection events beyond `bookingHorizonEndMs()` are NOT mirrored into
NIIS. They are recorded as `selfBookedSync[eventId].status = "out-of-horizon"`
(start, orderId, checkedDate) and reported in the run report / Telegram hint.
Once the event comes inside the 14-day window it is re-evaluated normally. If a
synced booking is later cancelled out-of-horizon, the event key is marked
`cancelled-out-of-horizon` and the customer is offered valid slots within the
window.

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

### Slybroadcast ringless voicemail (optional)
When `SLYBROADCAST_*` is configured, orders at the final attempt before close-out
get a ringless voicemail drop instead of the final SMS, logged with note
`Left message (Automated Slybroadcast).`. Falls back to normal GV text on failure.
Caller ID is the GV number (host `.env` only).

### Alerts & Telegram
- Alerts go to **Telegram only** (`@NIIS1738Bot`, chat `5376514131`); no SMS copies.
- Alerts are limited to **automation-health problems**: failed runs, errors,
  expired NIIS sessions, and failed automation actions (confirmation text/NIIS
  update failures, phone-agent SMS failures after 3 tries, failed voicemail
  callbacks, missing Twilio callback config).
- Business/workflow events (manual replies, customer deferrals, human-handled
  threads, schedule conflicts, phone-agent bookings, deferred voicemail callbacks,
  same-day self-booked entries) stay in the run report/dashboard and do not alert.
- Fatal run failures use a 1 h cooldown per role and error signature
  (`ST.lastFatalNotify`); ordinary `Errors:` alerts use a 1 h cooldown per
  signature (`ST.lastErrNotify`), so a sustained outage keeps updating the
  dashboard report without sending an alert every tick.
- Telegram commands: `/status`, `/text <id>`, `/reply <id> <message>`,
  `/defer <id> YYYY-MM-DD`, `/undefer <id>`, `/reschedule <id> <date time>`,
  `/close <id> [comment]`, `/resolve <id>`, `/pause`, `/resume`,
  `/alerts on|off`.

### Morning agenda
Weekday mornings (first reply run at/after 7 AM ET), sends `AGENDA_PHONE` one text
listing today's inspections in time order (time, address/location, phone, order id
when known). Retries until 10 AM; silent when no inspections that day.

### Inbound phone agent (optional, Twilio)
The Google Voice number forwards to a Twilio number. Twilio rings `VOICE_HUMAN_NUMBER`
first; if nobody answers, `voice.js` (`/voice/*`) runs a speech-driven agent (Twilio
speech recognition + Polly TTS):

- Greeting: **"Leavitt United Property Inspections scheduling line"** (returning call,
  calling about inspection, or general).
- Collects property address and availability from the caller.
- Offers real open Tue/Thu slots (same calendar + travel-time rules as text replies).
- Books the appointment on Google Calendar; the reply job mirrors it into NIIS next tick.
- Sends confirmation SMS **from the Google Voice number** (queued in
  `state/voice_outbox/<id>.json`, sent by the reply job; not Twilio SMS).
- Calls logged in `state/voice_calls.json`, shown on dashboard, summarized to Telegram.
- Dormant until `TWILIO_AUTH_TOKEN` (and optionally `VOICE_HUMAN_NUMBER`) is set.

### Voicemail callback (optional, Twilio)
The reply job scans Google Voice → Voicemail every 30 seconds.
- First scan records existing voicemails as a baseline (`ST.vmSeen` / `ST.vmInit`).
- New keys place an outbound Twilio call to the caller.
- Answered callbacks connect straight to the phone agent (no human ring), opening
  with "returning your call about the voicemail you left."
- Caller ID: `TWILIO_CALLER_ID` (GV number, after verifying it as a Twilio verified
  caller ID) falls back to `TWILIO_FROM_NUMBER`.
- Max 2 attempts, throttled 30 s. Business hours gate (9 AM–5 PM ET) applied.
- Requires `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `VOICE_PUBLIC_URL`.
- Paused or dry runs never place callbacks.

### Dashboard manual calling ("Call with agent")
The web dashboard (port 8787) has a **Phone agent** card with a **Call with agent**
field: type a number and Twilio calls it immediately via `POST /api/voice/call` →
`/voice/manual`, connecting the answered call to the agent (no human ring) with the
greeting "calling about your property inspection." Logged in `voice_calls.json`
(`direction: outbound-manual`). Business hours gate applies to manual calls too.

### Email outreach (optional)
When configured (`GMAIL_CLIENT_ID/SECRET/REFRESH`), an email is sent at step 1 if an
address is available (Gmail API via OAuth).

---

## File reference

| File | Purpose |
|------|---------|
| `app.js` | Docker runner: Playwright persistent context, `.env` → `ARGS` wiring, scheduler tick loop (cold on `:00/:10/…`, reply every 2 s; weekends and US holidays off), `MODE=once`/`MODE=login`. Writes `state/runtime.json`. |
| `holidays.js` | Shared US holiday/office-closure calendar used by the scheduler and web dashboard (`HOLIDAYS_DISABLED=1` bypass for testing). |
| `automation_source.js` | Shared automation source (both roles). Credential placeholders (`__NIIS_USER__` etc.) substituted from env at runtime by `app.js`. **Source of truth for behavior.** |
| `shim.js` | `createTools` — minimal browser tool surface (`tools.browser.*`) used by `automation_source.js`. |
| `web.js` | Dashboard server (port **8787**), HTTP Basic Auth + optional Sign-in with Google (`/auth/google/login`, default domain `leavittunited.com`, `WEB_AUTH_MODE=basic|google|both`). Endpoints: `/api/summary`, `/api/orders`, `/api/pipeline`, `/api/review`, `/api/review/resolve`, `/api/review/reopen`, `/api/voice/call`, `/api/settings`, `/api/control`, `/api/reschedule*`, `/api/feature-request`, `/vendor/*` (local Bootstrap assets), `/browser/*` (authenticated HTTP + WebSocket proxy to internal noVNC in the automation container), plus Twilio webhooks at `/voice/*`. Basic-auth sessions also set a signed `niis_session` cookie so WebSocket handshakes authenticate. |
| `web_ui.html` | Bootstrap 5 dashboard UI: dark/light theme, KPI cards, inline SVG charts (pipeline scheduled %, 14-day activity, appointments by week, reply outcomes), clickable Contact Pipeline stages with per-order stage moves, Activity tab with unified all-sent messages/calls/voicemails table + filters (All/Texts/Emails/Voicemails/Calls), Human Review page with pending-count nav notification badge (filters, mark resolved/reopen, open order), **Browser** tab with live interactive noVNC view of the automation Chromium window, order search, Phone agent manual-call form, reschedule controls, defer badges, settings incl. pipeline rules, all stored calls, queue reports. |
| `vendor/` | Locally vendored Bootstrap 5.3.3 (`bootstrap.min.css`, `bootstrap.bundle.min.js`) served from `/vendor/*` — no CDN dependency. |
| `voice.js` | Inbound phone agent + Twilio webhooks (`/voice/incoming`, `/voice/fallback`, `/voice/callback`, `/voice/manual`, `/voice/step`, `/voice/status`, `/voice/sms`). Talks to reply job via `state/voice_requests` / `state/voice_responses` / `state/voice_outbox`. |
| `.env.example` | Placeholder config template (never real secrets). Real `.env` lives only on the production VM, mode `600`. |
| `.github/workflows/docker.yml` | Builds/pushes image to GHCR (`ghcr.io/midsummerred32/niis-scheduling-automation:latest` + `sha-*`) on push to `main`. |
| `Dockerfile` / `Dockerfile.thin` | Chromium + Playwright image; thin layer for fast deploys of changed JS/HTML/vendor files only. |
| `docker-compose.yml` | `niis-automation` + `niis-web` services. |
| `entrypoint.sh` | Starts Xvfb + x11vnc (localhost only) + noVNC/websockify on internal port 6080 and runs Chromium headed for the dashboard Browser tab; `BROWSER_VIEW=0` falls back to headless. Ports 6080/5900 are not published; `web.js` proxies `/browser/*` behind dashboard auth. |
| `logs/` | `automation.log` — scheduler logs. |
| `state/` | `cold.json`, `reply.json`, `runtime.json`, `sent_activity.jsonl`, `voice_calls.json`, `voice_inbox.json`, `voice_outbox/`, `voice_requests/`, `voice_responses/`. |
| `data/` | `browser/` — persistent Chromium profile (GV + NIIS sessions). |

---

## Configuration (`.env`)

| Variable | Required? | Purpose |
|----------|-----------|---------|
| `NIIS_USER`, `NIIS_PASS` | Yes | NIIS login |
| `GCAL_CLIENT_ID`, `GCAL_CLIENT_SECRET`, `GCAL_REFRESH`, `GCAL_CALENDAR` | Yes | Google Calendar |
| `AGENDA_PHONE` | No | Comma-separated GV numbers for morning agenda + Forward-to-Matt destination |
| `TELEGRAM_TOKEN`, `TELEGRAM_CHATS` | No | Telegram alerts/commands |
| `WEB_USER`, `WEB_PASSWORD` | No | Dashboard Basic Auth (required unless Google-only mode) |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_ALLOWED_DOMAIN`, `SESSION_SECRET`, `WEB_AUTH_MODE` | No | Dashboard Google sign-in |
| `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH`, `EMAIL_FROM` | No | Email outreach via Gmail API |
| `SLYBROADCAST_*` | No | Ringless voicemail (optional) |
| `TWILIO_AUTH_TOKEN`, `TWILIO_ACCOUNT_SID`, `TWILIO_FROM_NUMBER`, `TWILIO_CALLER_ID` | No | Twilio for outbound callback / voice agent |
| `VOICE_PUBLIC_URL` | No | Public base URL Twilio calls webhook against (e.g. `https://calls.leavittunited.com`) |
| `VOICE_HUMAN_NUMBER` | No | Human number Twilio rings first |
| `VOICE_TRY_HUMAN`, `VOICE_HUMAN_TIMEOUT`, `VOICE_SMS_LINK`, `VOICE_BRIDGE_WAIT_MS` | No | Phone-agent tuning |
| `CONFLICT_EXEMPT_ORDERS` | No | Host-only: comma-separated order/event ids exempt from conflict scanner/alerts |
| `BUDGET_MS` | No | Per-run time budget |
| `MODE` | No | `run`, `once`, `login` |

Twilio console config required for phone agent:
- Voice webhook (`A call comes in`, HTTP POST): `https://calls.leavittunited.com/voice/incoming`
- Messaging webhook: `https://calls.leavittunited.com/voice/sms`
- Forward Google Voice number to the Twilio number.
- Add GV number under **Verified Caller IDs** to set `TWILIO_CALLER_ID`.

---

## Appointment rules

- Days: Tuesday/Thursday only.
- Hours: 9:00 AM–5:00 PM ET.
- Visit length: 30 minutes.
- Minimum gap between appointments: 30 minutes (or drive time + 10 min cushion, whichever is greater; 45 min conservative fallback).
- Lead time: 2 hours minimum before a slot.
- No same-day appointments.
- At most 14 days in advance (ET calendar days): offers, bookings, reschedules, Telegram
  `/reschedule`, phone-agent bookings, and dashboard reschedules all reject slots past
  the 14-day horizon (`SLOT_HORIZON_DAYS = 14`, `bookingHorizonEndMs()`).
- Calendar event includes address as location; order id and phone in description.
- Outbound calls (voicemail callback + manual dashboard calls) only 9 AM–5 PM ET.

---

## Deployment

### Production VM setup
1. Copy project to `~/niis-automation` on `niis` (migrated 2026-12-15 from the old `docker` host; stop that old copy).
2. Create `.env` from `.env.example` with real values; `chmod 600 .env`.
3. Pull and start:
   ```bash
   docker compose pull
   docker compose up -d
   ```
   Verify both services up (`docker compose ps`) and `logs/automation.log` shows `ok: true` in `state/runtime.json`.

### First-time Google Voice login
```bash
docker compose stop niis-automation
rm -f data/browser/SingletonLock data/browser/SingletonCookie data/browser/SingletonSocket
docker run --rm --name niis-login --env-file .env -e VNC=1 -e MODE=login -e HEADLESS=0 \
  -p 127.0.0.1:6080:6080 \
  -v $PWD/data:/app/data -v $PWD/state:/app/state -v $PWD/logs:/app/logs \
  niis-automation-niis-automation
# Forward port 6080: ssh -L 6080:localhost:6080 niis
# Open http://localhost:6080/vnc.html, Connect, sign in to Google Voice (+ NIIS if prompted).
# Stop niis-login, clear Singleton*, docker compose up -d.
```

### Applying code changes (GitHub → VM)
```bash
# 1. Push to main; CI builds ghcr.io/...:latest (+ sha-*)
git add -A && git commit -m "message" && git push origin main
# 1a. gh run list -L 1  # confirm CI success before pulling
# 2. On VM:
ssh niis "cd ~/niis-automation && docker compose pull && docker compose up -d"
# 3. Verify: docker compose ps && docker logs --tail 50 niis-automation
```

### Fast deploy workaround (thin layer, avoids stalled Chromium layer pull)
```dockerfile
FROM ghcr.io/midsummerred32/niis-scheduling-automation:latest
COPY --chown=node:node app.js automation_source.js web.js web_ui.html voice.js ./
COPY --chown=node:node vendor ./vendor
```
```bash
scp -r vendor niis:~/niis-automation/
ssh niis "cd ~/niis-automation && \
  docker build -t ghcr.io/midsummerred32/niis-scheduling-automation:latest -f Dockerfile.thin . && \
  docker compose up -d --no-build"
```
(`docker compose up -d` alone keeps the old image — always pull or rebuild. Copy
`vendor/` to the VM and include it in `Dockerfile.thin` whenever dashboard assets change.)

### Dry run (no texts/logs, throwaway state)
```bash
docker compose run --rm -e MODE=once -e ROLE=cold -e DRY_RUN=1 -e STATE_DIR=/tmp/dry-state niis-automation
docker compose run --rm -e MODE=once -e ROLE=reply -e DRY_RUN=1 -e STATE_DIR=/tmp/dry-state niis-automation
```

---

## Operations

```bash
cd ~/niis-automation
docker compose ps
docker logs --tail 50 niis-automation
docker logs --tail 50 niis-web
docker compose restart niis-automation   # after changing .env or code
docker compose stop                      # pause everything
docker compose up -d                     # start everything
```

> Never run a second scheduler against the same state or browser profile — that will
> double-text customers.

### Updating docs
Keep `README.md` and `AGENTS.md` in sync with behavior changes. Grep diffs for secrets
(`NIIS_PASS=`, `WEB_PASSWORD=`, `SLYBROADCAST_PASSWORD=`, `GCAL_REFRESH=`) before
pushing — only placeholders may appear in the repo.

---

## Dashboard UI

The dashboard (`web_ui.html`, served by `web.js`) is built on **Bootstrap 5.3**, vendored
locally under `vendor/` and served at `/vendor/bootstrap.min.css` and
`/vendor/bootstrap.bundle.min.js` (no external CDN).

- **Theme:** dark (default) or light via the navbar toggle, persisted in
  `localStorage` (`niis-theme`) and initialized from `prefers-color-scheme`. All charts use
  CSS variables so they recolor with the theme.
- **KPI cards:** pipeline scheduled %, queue, upcoming appointments, texts today, needs
  attention, booked via replies, reminders today, calls today, pending logs, opt-outs.
- **Pipeline scheduled %** = `upcoming appointments ÷ (upcoming appointments + queue)` from
  the latest automation report (`scheduled.rate` in `/api/summary`, `0–100`, one decimal).
  The queue is the unscheduled NIIS order count parsed from the reply report; the card and
  donut show booked, in-queue, and active totals so the percentage has a clear denominator.
- **Charts (inline SVG, no chart library):**
  - Pipeline scheduled donut (scheduled vs queue).
  - Activity — last 14 days: daily cold texts, close-outs, and replies from state
    (`activityDaily`).
  - Upcoming appointments by week (next 6 weeks, Monday starts; `appointmentsByWeek`).
  - Reply outcomes: counts by reply action (`replyActions`).
- **Activity tab:** the **Messages, calls & voicemails sent** table shows all recorded
  outbound sends (`summary.sentActivity`) with All/Texts/Emails/Voicemails/Calls
  filters; the **Phone agent calls** card shows all calls from `voice_calls.json`.
- **Seasonal / holiday decorations:** client-side `seasonForDate(dateStr)` in
  `web_ui.html` maps the ET date (`summary.today` / `etTodayStr()`) to a theme and sets
  `html[data-season]`: `newyear` (Dec 31–Jan 1), `valentines` (Feb 7–15), `stpatricks`
  (Mar 14–17), `easter` (Good Friday–Easter Monday, computed by the Gregorian Easter
  algorithm), `memorial` (Memorial Day weekend), `july4` (Jul 1–5), `laborday` (Labor
  Day weekend), `halloween` (Oct 24–31), `veterans` (Nov 10–12), `thanksgiving`
  (Thanksgiving week), `christmas` (Dec 1–26), and seasonal fallbacks `spring` (Mar–May),
  `summer` (Jun–Aug), `autumn` (Sep–Nov), `winter` (Dec–Feb). Each theme sets CSS color
  variables for the nav top border/brand badge/card top borders/background glow and fills
  the full-width `#seasonStrip` greeting bar with animated particles (snow, hearts,
  leaves, stars, fireworks, etc.) plus a fixed `#seasonCorner` emblem. Re-evaluated on
  each refresh; `prefers-reduced-motion` disables animations and mobile hides the corner
  emblem.
- **Controls:** auto-refresh interval (10s / 20s / 60s / off, persisted in
  `localStorage` as `niis-refresh`), Refresh, Pause/Resume, Alerts on/off, Copy log,
  Sign out, and the existing Settings, reschedule, order search, Phone agent, and Manual
  Contact Info cards. Wide tables scroll inside their cards (`.table-responsive`) rather
  than widening the page.

## Settings (web UI)

The dashboard has a **Settings** card (at the bottom, below "Recent automation log") where you can
adjust runtime settings without editing `.env` or restarting containers.

Settings are stored in `state/settings.json` and take effect on the next
automation run (no container restart needed). The voice settings
(`voiceHumanNumber`, `voiceSmsLink`) are read live by the phone webhook, so they
apply immediately; the human number is normalized to E.164 when dialed. Web UI
changes made while a reply run is in flight (pause/alerts, deferrals, resolved
items, reschedule requests) are merged back into state rather than overwritten.
Env variables provide defaults when a setting is empty. Numeric fields sent as an empty
string reset that stored override to the default.

| Setting | Purpose |
|---------|---------|
| Automation paused | Pause / resume the automation (also via pause/resume buttons) |
| Alerts | Turn Telegram alerts on or off |
| Appointment reminders | Enable / disable day-of reminder texts (`remindersEnabled`, default on) |
| Max texts per run | Cap cold texts per run (`maxTexts`, default 40) |
| Max close-outs per run | Cap cold close-outs per run (`maxCloses`, default 1) |
| Max replies per run | Cap reply reads per run (`maxReplyReads`, default 5) |
| Agenda phones | Comma-separated GV numbers for the morning agenda (overrides AGENDA_PHONE) |
| Voice human number | Number to ring first before the voice agent (overrides VOICE_HUMAN_NUMBER) |
| Post-call GV SMS | Enable / disable Google Voice SMS after agent calls (overrides VOICE_SMS_LINK) |
| Conflict exempt orders | Comma-separated order/event IDs skipped by the conflict scanner (overrides CONFLICT_EXEMPT_ORDERS) |
| Contact Pipeline steps | Switches for 1st text, 2nd text, Voicemail, Call, Closeout (`pipelineText1Enabled`, `pipelineText2Enabled`, `pipelineVoicemailEnabled`, `pipelineCallEnabled`, `pipelineCloseoutEnabled`; default on). Disabled steps are skipped automatically. |
| Hours between 1st and 2nd text | `pipelineTextGapHours` (default 24, range 0–168; empty resets to default) |
| Hours after last text before closeout | `pipelineCloseoutDelayHours` (default 24, range 0–168; empty resets to default) |

API endpoints:
- GET /api/settings — returns current settings (defaults filled from env; `voiceSmsLink`, `remindersEnabled`, pipeline step switches returned as booleans, numeric caps/waits as numbers)
- POST /api/settings — accepts JSON: { paused?, alertsOff?, agendaPhones?, voiceHumanNumber?, voiceSmsLink?, conflictExemptOrders?, maxTexts?, maxCloses?, maxReplyReads?, remindersEnabled?, pipelineText1Enabled?, pipelineText2Enabled?, pipelineVoicemailEnabled?, pipelineCallEnabled?, pipelineCloseoutEnabled?, pipelineTextGapHours?, pipelineCloseoutDelayHours? } and writes state/settings.json plus reply.json for pause/alerts flags
- GET /api/pipeline?step=<text1|text2|voicemail|call|closeout> — counts, pipeline rules, and orders at the requested stage (from cold.json/reply.json)
- GET /api/review — human review queue (pending/resolved counts and items from reply.json)
- POST /api/review/resolve — marks a review item resolved (`{ issueId }`, writes reply.json resolvedManual)
- POST /api/review/reopen — reopens a resolved review item (`{ issueId }`)

### Human message detection
When a human sends a different message in a GV thread after the automation's last
template message, the thread is recorded as human-handled (humanText + humanDetectedAt
on the reply record) and reported in the run report/dashboard (no Telegram alert).
The order is not auto-flagged into hard manual hold state; you decide via
/resolve <id>, /close <id> [comment], or /reply <id> <message>.

---

## Manual Contact Info (web UI)

The dashboard has a **Manual Contact Info** card (below "NIIS order search") where you can override contact details for a specific order:

| Field | Purpose |
|-------|---------|
| **Order ID** | NIIS order ID to target (required) |
| **Alt phone** | Alternative phone number for texts/calls |
| **Email** | Email address for scheduling outreach |
| **Preferred contact** | e.g., "call", "text", "email" |
| **Notes** | Property manager / tenant info (free text) |

When you save, the data is written to `state/contacts.json`. The automation reads this file at startup and uses any manually provided contact info as a fallback before scraping NIIS special instructions. This is useful for adding property manager or tenant details that aren't in NIIS.

API endpoint: `POST /api/orders/{id}/contact` with JSON body `{phone, email, preferred_contact, notes}`.

---

## Security

- Secrets live **only** on the production VM in `~/niis-automation/.env` (mode `600`).
- The repo contains placeholders only; never commit real credentials.
- Dashboard: HTTP Basic Auth (`WEB_USER`/`WEB_PASSWORD`) and/or Sign-in with Google
  (restricted to `@leavittunited.com`). Google sessions are HMAC-signed HttpOnly
  cookies lasting 7 days.
- Alerts are Telegram-only and limited to automation-health problems; no SMS copies are sent.
- Never send a test text to Matt (4407240536) — he is the backup alert recipient and
  dedicated morning-agenda recipient. Test to Trevor (2165092893) or a customer-approved
  number only, with the user's OK.
