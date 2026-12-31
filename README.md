# NIIS Scheduling Automation

Standalone Docker app that handles the NIIS → Google Voice outreach and customer
scheduling replies, with a password-protected web dashboard and day-of appointment
reminder texts.

## What it does

- **Holidays off** — no automated runs on weekends or US holidays (New Year's Day,
  MLK Day, Presidents' Day, Memorial Day, Juneteenth, Independence Day, Labor Day,
  Columbus Day, Veterans Day, Thanksgiving and the day after, Christmas Eve, Christmas
  Day, New Year's Eve; fixed-date holidays observed Fri/Mon when they fall on a
  weekend). No cold texts, replies, reminders, emails, voicemails, voicemail callbacks,
  or outbound phone-agent calls are sent on those days; the dashboard shows a holiday
  banner. Manual dashboard calls are also blocked on holidays.
- **Cold texting** — every 10 minutes at `:00/:10/:20/:30/:40/:50`, 7:00 AM–6:00 PM ET,
  weekdays only. Pulls unscheduled orders from NIIS, sends the standard Google Voice
  scheduling text (per-county booking link), logs `Left message.` in NIIS, and closes
  out orders through the contact sequence: first text → second text → voicemail
  → call → closeout (closeout after 24 hours past last text). Alternate contact
  info from order notes / special instructions is used when present. Steps and
  wait times are adjustable from **Settings → Contact Pipeline rules**: enable or
  disable any step (disabled steps are skipped automatically) and change the hours
  between the 1st/2nd text (default 24h) and before closeout (default 24h).
- **Contact Pipeline card** — on the Dashboard, click any stage badge (First text,
  Second text, Voicemail, Call, Closeout) to expand the orders currently in that
  stage. Each row shows known phone/text/email/reply details, a **Choose stage**
  dropdown, a **Set step** button to apply it, and **View** to open the order in
  NIIS search. Moving an order writes `cold.json` immediately; the next automation
  run picks it up. The Human Review page rows and the Order detail card also have
  manual step controls.
- **Reply handling** — checked every 2 seconds all day on weekdays (real-time replies;
  cold texting stays 7:00 AM–6:00 PM ET; day-of reminders keep that window).
  Scans Google Voice threads, answers customer replies, proposes open
  Tuesday/Thursday slots, books a named or numbered valid slot on Google Calendar, sends
  the confirmation text, and logs the attempt. Also mirrors calendar inspection
  appointments into NIIS (`setAppt.cfm`): self-booked Google Calendar link events are
  matched to the unscheduled queue by phone or property address, and reply-booked
  automation events are synced after booking. Same-day self-booked events are skipped
  and flagged for manual NIIS entry (same-day appointments are not auto-scheduled).
  Tracks each calendar event once in `selfBookedSync`, with a 20-minute retry cooldown
  for failures. Events beyond the 14-day booking horizon are NOT mirrored into NIIS;
  they are recorded as `selfBookedSync[eventId].status = "out-of-horizon"` (start,
  orderId, checkedDate) and reported in the run report/Telegram hint. Once inside the
  14-day window they are re-evaluated normally. If a synced booking is cancelled
  out-of-horizon, the event key is marked `cancelled-out-of-horizon` and the customer
  is offered valid slots within the window.
- **Order removal from NIIS queue** — when an order disappears from the NIIS unscheduled queue (`schedAppts.cfm`) — booked elsewhere, cancelled, or removed — its tracking state is cleaned up at the end of each run. `contactStep`, `deferredUntil`, `pendingClose`, `contactInfo`, and `texted` entries for that order ID are deleted. `ST.closed` history and `ST.replies` state for booked orders are preserved.
- **Same-address slot clustering** — orders at the same property address are scheduled at similar times. When offering or booking slots, the automation collects already-booked appointment times for other orders at the same normalized address (`normAddrForCluster`) and prefers open slots near those anchor times (`getSameAddressAnchors`, passed as the `anchorMs` parameter of `openSlots`). `contactAddr` is stored on reply records when an appointment is booked or rescheduled so same-address bookings can be found.
- **Customer-text quiet hours (08:00–20:00 ET)** — customer-facing texts (reply
  proposals, confirmations, reschedule offers, post-call follow-ups) only go out during
  daytime ET. Messages that arrive overnight stay unhandled for the first in-hours reply
  run instead of waking the customer. Enforced in `replyScan` (returns 0 reads overnight,
  state/signatures untouched), `processVoiceOutbox` (queued post-call GV SMS wait for
  morning), `resolveScheduleConflicts` (auto-reschedule texts skipped overnight), and
  `web.js` `/api/reschedule` batch (operator-triggered customer texts wait for morning).
  Day-of reminders keep their existing 7 AM–6 PM ET window; the cold job, calendar sync,
  NIIS logging, and runtime housekeeping are not gated by quiet hours.
- **Tapback handling** — reaction-only tapback/emoji messages (`👍`, `❤️`, `😊`, …)
  are customer responses, not human handovers — skipped instead of handed off for human
  review. The handled signature is persisted so the reply job does not re-open the same
  reaction every run, but an existing appointment action or pending manual-review action
  is never clobbered (`tapbackAt` / `tapbackText` recorded on the reply record).
- **Human-in-the-loop guard** — the automation recognizes its own outbound
  templates (cold text, proposals, confirmations, reminders). If a human sends a
  different message in the Google Voice thread after the automation’s last text, the
  thread is treated as human-handled: no auto-reply booking/proposal over it, no cold
  text or voicemail piled on top, and no duplicate reminder — it is reported as a
  manual hold instead.
- **Customer-requested deferrals** — if a reply says they can't schedule until a date
  (“can't until Jan 5”, “try me after the holidays”, “don't text me until next month”),
  the automation logs a NIIS note (“Customer asked to wait until <date>…”), stores the
  resume date in `deferredUntil`, and sends **no** cold text, close-out, voicemail, or
  Telegram `/text` for that order until that date. A clear “now works / go ahead” lifts
  the hold. A dated “don't text me until <date>” is treated as a deferral, not a
  permanent opt-out (permanent words like “unsubscribe” still opt out).
  **Manual deferral:** an operator can set a defer date anytime with
  Telegram `/defer <orderId> YYYY-MM-DD` (e.g. `/defer 7480446 2026-12-25`) or via
  the web dashboard order search — click the **Defer** button next to an order and
  enter a date. Use `/undefer <orderId>` (or click **Undo**) to clear a deferral so
  normal contact resumes on the next run.
- **Dead-end replies close the order** — replies that cannot be solved by waiting
  (e.g. “I cancelled this policy”, “I won't schedule this”, “not interested”, “sold”,
  “wrong number”) permanently opt out the number and close the order out in NIIS.
  The comment is `Insured states, "<customer's message>"`. Permanent opt-out wording
  (“unsubscribe”, “stop texting”) also closes the order out.
- **Rescheduling booked appointments** — booked customers stay watched even after
  their order leaves the unscheduled queue (synthetic orders are built from their
  calendar events). If they text “move it to Thursday 11am”, give a concrete new time,
  or pick a number from offered reschedule times, the reply job validates the slot
  (Tue/Thu 9–5, travel buffer, 2-hour lead, no same-day, within 14 days), moves the Google Calendar
  event, updates NIIS via `setAppt.cfm` (with a log-note fallback + Trevor/Matt alert
  if that fails), and texts the customer “You're rescheduled for …”. Vague requests
  (“can we move it?”) get numbered alternative times first — nothing moves until the
  customer picks a concrete valid slot.
- **Reschedule special cases** — a request that repeats the current booking ("I have an
  appt Jan 12 at 9; can we move it?") drops the echoed old time and falls through to
  offering fresh slots within the 14-day horizon (excluding the current appointment).
  `"a week or more later"` / `"a week later"` is anchored to `bookedStartMs + 7 days`;
  if that lands beyond the 14-day horizon it falls back to the next open in-window slots.
  Operators can also move a booking with the Telegram command
  `/reschedule <orderId> <date time>` (e.g. `/reschedule 7480446 2026-12-17 11:00`),
  or a one-off `MODE=once` run with
  `MANUAL_RESCHEDULE="<orderId>|<ISO ET start>"`.
- **Alternate contact numbers** — if a customer provides a different number in the
  thread (e.g. “contact my property manager at 216-555-1234”), that number is saved on
  the order and all proposals, booking confirmations, reminders, and replies from that
  thread are handled there.
- **Appointment reminders** — the reply job checks today's `USAA Inspection` and
  `Property Inspections` calendar events and sends one reminder text per appointment on
  the day of the visit (state keyed by calendar event id + date, so it never repeats).
- **Morning agenda for Matt** — on weekday mornings, the reply job sends one agenda
  text to the number(s) in `AGENDA_PHONE` listing today's inspections in time order
  (time, address/location, contact phone, and order id when known). It normally goes
  out on the first reply run at or after 7:00 AM ET, is recorded once per day in
  `agendaSent`, retries after a failed send until 10:00 AM ET, and stays silent when
  there are no inspections that day.
- **Slybroadcast ringless voicemail (optional)** — when configured via
  `SLYBROADCAST_*` env vars, orders reaching the final attempt before close-out
  (`SLYBROADCAST_MIN_ATTEMPTS`, default `2` prior attempts) get a ringless voicemail
  drop instead of the final SMS, and the NIIS attempt is logged with note
  `Left message (Automated Slybroadcast).`. If Slybroadcast fails, the run falls back
  to the normal Google Voice text; when unconfigured, cold texting is unchanged.
- **Alerts + Telegram commands** — Telegram alerts go only to Telegram chats (no
  SMS copies) and only for **automation-health problems**: failed runs, errors,
  expired NIIS sessions, and failed automation actions (confirmation text/NIIS
  update failures, failed callbacks, phone-agent SMS failures after 3 tries).
  Business/workflow events — manual replies, customer deferrals, human-handled
  threads, schedule conflicts, phone-agent bookings, deferred voicemail callbacks,
  same-day self-booked entries — stay in the run report and dashboard and do not
  ping. Fatal run failures and `Errors:` lines are deduped for 1 hour per error
  signature so repeated failing ticks keep updating the dashboard without
  spamming Telegram. `AGENDA_PHONE` still gets the morning agenda text. `/status`,
  `/text <id>`, `/reply <id> <message>`, `/defer <id> YYYY-MM-DD`,
  `/undefer <id>`, `/reschedule <id> <date time>`, `/close <id> [comment]`,
  `/resolve <id>`, `/pause`, `/resume`, `/alerts on|off` are handled by the reply
  job. Telegram polling and commands only run inside this app.
- **Web dashboard** — port **8787**, HTTP Basic auth and/or **Sign in with Google**
  (restricted to `GOOGLE_ALLOWED_DOMAIN`, default `@leavittunited.com`; see Setup).
  Each upcoming appointment has a **Reschedule** button that **asks the customer for a
  new time**: the reply job texts them up to 3 open Tue/Thu slots (same
  no-same-day, 14-day-max, and drive-time rules) and the appointment only moves when they reply with a
  pick — no date-picking for you. A **batch ask** does the same for every appointment
  starting on a chosen date within a from–to window (e.g. all of 12/16, 9–11 AM;
  preview lists each customer, results under “Reschedule requests”). Self-booked
  calendar-link appointments work too, with or without an order id.
  Shows queue/last run reports,
  today's texts, replies, offered/booked times, upcoming calendar appointments with
  addresses, reminder status, pending logs, opt-outs, and recent log lines. The UI uses
  locally vendored **Bootstrap 5** (`vendor/`, no CDN) with a **dark/light theme toggle**
  (persisted in `localStorage`, defaults to the system preference), KPI cards, and
  theme-aware **charts**: pipeline scheduled percentage (`upcoming appointments ÷
  (upcoming + queue from the latest report)`), 14-day activity (texts / close-outs /
  replies), upcoming appointments by week, and reply outcomes. Auto-refresh is
  selectable (10s / 20s / 60s / off) and the automation log has a Copy button. Buttons
  pause/resume the automation and toggle alerts. The UI automatically decorates itself
  for the season/holiday (Eastern date): New Year's Eve/Day, Valentine's, St. Patrick's,
  Easter weekend, Spring, Memorial Day, Summer, Independence Day, Labor Day, Fall,
  Halloween, Veterans Day, Thanksgiving, Christmas, and Winter — with a greeting strip,
  animated particles (snow, hearts, leaves, stars, fireworks), a corner emblem, seasonal
  nav/card accents and a subtle background glow (animations off for reduced motion).
  The **Contact Pipeline** card's stage
  badges are clickable: pick a stage to see its orders, choose a new step, and click
  **Set step** to move an order manually. Includes a live **NIIS order search** (by order
  id, last name, address, or policy; direct HTTP login session) with NIIS status,
  appointment time, and automation history. A **Human Review** page in the top navigation
  pulls customer replies needing a person (manual replies, reply errors/booked-manual
  follow-ups, and human-held threads) into one queue with **Pending / Resolved / All** and
  type filters. Its nav button shows a red **notification counter** of pending items (also
  shown as `(N)` in the browser tab title); each row has **Set step** (opens a modal to
  manually set the order's contact pipeline step), **View** (opens the order in
  Orders search), **Mark resolved**, and **Reopen**. The **Browser** tab embeds a live
  interactive noVNC view of the automation's Chromium window (served through the
  authenticated dashboard at `/browser/`; no VNC port is exposed publicly). Use it to
  watch scheduled runs or take over for a Google Voice re-verification prompt; pause the
  automation first if you need to interact without runs changing tabs. The Dashboard **Needs attention** KPI
  shows the pending count and links to the page. Reaction-only tapback messages are skipped
  rather than escalated. Order search rows carry a defer badge with **Defer** / **Undo**
  controls. The **Activity** tab has a **Messages, calls & voicemails sent** table
  (`summary.sentActivity`) listing every recorded outbound text, email, voicemail, and
  phone-agent call newest first, with **All / Texts / Emails / Voicemails / Calls**
  filters. New sends are appended at send/call time to `state/sent_activity.jsonl`
  (survives state pruning and retention limits); earlier sends are backfilled from
  `cold.json` (`texted` latest per order, `emailsSent`, `voicemails`), `reply.json`
  (`reminders`, `agendaSent`, sent reply confirmations/offers), and outbound entries in
  `voice_calls.json`. The Activity tab's **Phone agent calls** table shows all stored
  calls (no longer truncated to the latest 20).
- **Inbound phone agent** — optional. Forward the Google Voice number to a Twilio
  number; Twilio rings a human first, and if nobody answers, `voice.js` (mounted at
  `/voice/*` on the dashboard server) runs a speech-driven agent using Twilio's built-in
  speech recognition and Polly TTS. It collects the property address and availability,
  looks up real open Tuesday/Thursday slots from the reply job (same calendar +
  travel-time rules as text replies), books the appointment on Google Calendar (the
  reply job mirrors it into NIIS on the next tick), and sends the confirmation SMS
  from the **Google Voice number** (queued in `state/voice_outbox`, sent by the reply
  job), falling back to a GV text with time options if the calendar can't be reached.
  Calls are logged in `state/voice_calls.json`, shown on the dashboard, and summarized
  to Telegram. Dormant until `TWILIO_AUTH_TOKEN` (and optionally `VOICE_HUMAN_NUMBER`)
  is set. The dashboard's **Phone agent** card also has a **Call with agent** field:
  type a number and Twilio calls it immediately, connecting the answered call to the
  same agent (no human ring) via `/voice/manual`. Requires the outbound callback config
  below. Calls are logged to `state/voice_calls.json` and summarized to Telegram.
- **Voicemail callback** — the reply job also scans Google Voice → Voicemail every
  30 seconds. The first scan records existing voicemails as a baseline, so old ones
  are not called back. When a **new** voicemail appears, it places an outbound Twilio
  call to that caller and, when they answer, connects them straight to the phone
  agent (no human ring; the agent opens with “returning your call about the
  voicemail you left”). Requires `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`,
  `VOICE_PUBLIC_URL`, and a caller ID: set `TWILIO_CALLER_ID` to the Google Voice
  number after adding it under Twilio **Verified Caller IDs** to show the GV number
  on the callback; otherwise `TWILIO_FROM_NUMBER` is used (and automatically used
  as fallback if the caller ID is rejected). Callbacks are attempted twice at most,
  logged in state `voiceCallbacks` / per-run reports, and the agent's call outcome
  is summarized to Telegram. Paused or dry runs never place callbacks.

## Appointment rules

Tuesday/Thursday only, 9:00 AM–5:00 PM ET, 30-minute visit, 30-minute minimum gap,
2-hour lead time, **no same-day appointments**, and **at most 14 days in advance**
(offers, bookings, reschedules, phone-agent bookings, and dashboard reschedules all
enforce the 14-day horizon). Open slots prefer days that already
have calendar appointments and, within those days, the slots closest to an existing event
while still respecting the travel buffer. The booking calendar event includes the order
address as its location, order id and phone in the description.

**Travel-time conflict avoidance:** the gap between two appointments must be long enough
to actually drive between their addresses. The automation geocodes property addresses
(US Census, fallback Nominatim) and estimates drive time (OSRM, fallback haversine);
required gap = max(30 min, drive time + 10 min cushion), with a conservative 45-minute
fallback when an address cannot be resolved (cached in state `travelCache`/`travelGeo`).
Offered times, customer bookings, reschedules, and Telegram `/reschedule` all reject
slots that would violate this. A reply-job scan (throttled to 15 minutes) also checks
upcoming inspection appointments: if an automation-booked appointment conflicts with the
next one, it is automatically moved to the nearest feasible slot (calendar + NIIS +
customer text); conflicts between self-booked/immovable appointments are
flagged to Trevor/Matt for manual rescheduling. Orders/event ids listed in the host-only
`CONFLICT_EXEMPT_ORDERS` env var (comma-separated, e.g. an appointment intentionally kept
despite a tight drive) are skipped by the scanner/alerts; prevention checks for new
bookings still apply.

## Settings (web UI)

The dashboard has a **Settings** card (at the bottom, below "Recent automation log") for adjusting
runtime settings without editing `.env` or restarting containers:

| Setting | Purpose |
|---------|---------|
| **Automation paused** | Pause / resume the automation (also via pause/resume buttons) |
| **Alerts** | Turn Telegram alerts on or off |
| **Appointment reminders** | Enable / disable day-of reminder texts (`remindersEnabled`, default on) |
| **Max texts per run** | Cap cold texts per run (default 40; clear the field to reset to the default) |
| **Max close-outs per run** | Cap cold close-outs per run (default 1) |
| **Max replies per run** | Cap reply reads per run (default 5) |
| **Agenda phones** | Comma-separated GV numbers for the morning agenda (overrides `AGENDA_PHONE`) |
| **Voice human number** | Number to ring first before the voice agent (overrides `VOICE_HUMAN_NUMBER`) |
| **Post-call GV SMS** | Enable / disable Google Voice SMS after agent calls (overrides `VOICE_SMS_LINK`) |
| **Conflict exempt orders** | Comma-separated order/event IDs skipped by the conflict scanner (overrides `CONFLICT_EXEMPT_ORDERS`) |
| **Contact Pipeline steps** | Switches for 1st text, 2nd text, Voicemail, Call, Closeout (`pipelineText1Enabled`, `pipelineText2Enabled`, `pipelineVoicemailEnabled`, `pipelineCallEnabled`, `pipelineCloseoutEnabled`; all default on). Disabled steps are skipped to the next enabled step. |
| **Hours between 1st and 2nd text** | Minimum wait before the second text (`pipelineTextGapHours`, default 24, range 0–168) |
| **Hours after last text before closeout** | Wait before closing out after the last text (`pipelineCloseoutDelayHours`, default 24, range 0–168) |

Settings are stored in `state/settings.json` and take effect on the next automation run (no container restart needed). The voice settings (`voiceHumanNumber`, `voiceSmsLink`) are read live by the phone webhook, so they apply immediately; the human number is normalized to E.164 when dialed. Env variables provide defaults when a setting is empty. Numeric fields (`maxTexts`, `maxCloses`, `maxReplyReads`, `pipelineTextGapHours`, `pipelineCloseoutDelayHours`) sent as an empty string reset that stored override to its default. Web UI changes made while a reply or cold run is in flight (pause/alerts, deferrals, resolved items, reschedule requests, pipeline step moves) are merged back into state rather than overwritten. API: `GET /api/settings` (read) and `POST /api/settings` (write with JSON `{ paused?, alertsOff?, agendaPhones?, voiceHumanNumber?, voiceSmsLink?, conflictExemptOrders?, maxTexts?, maxCloses?, maxReplyReads?, remindersEnabled?, pipelineText1Enabled?, pipelineText2Enabled?, pipelineVoicemailEnabled?, pipelineCallEnabled?, pipelineCloseoutEnabled?, pipelineTextGapHours?, pipelineCloseoutDelayHours? }`). Pipeline card data: `GET /api/pipeline?step=text1|text2|voicemail|call|closeout`. Human review: `GET /api/review`, `POST /api/review/resolve { issueId }`, `POST /api/review/reopen { issueId }`.

Also note: when a human message is detected in a Google Voice thread (after the automation's last template message), the thread is recorded as human-handled and reported in the run report/dashboard (no Telegram alert) — the order is **not** auto-flagged into hard manual hold state; you decide via `/resolve`, `/close`, or `/reply`.

## Files

- `app.js` — standalone scheduler/runner (cold on `:00/:10/:20/:30/:40/:50`, 7–18 ET
  weekdays; reply checked every 2 s all day weekdays; US holidays off; modes `run`,
  `once`, `login`). Writes `state/runtime.json` for the dashboard.
- `holidays.js` — shared US holiday calendar used by the scheduler and dashboard.
- `automation_source.js` — shared automation source with credential placeholders; `app.js`
  substitutes `.env` values in memory only.
- `shim.js` — Playwright-backed implementation of the `tools.browser.*` API used by the
  automation source.
- `web.js` + `web_ui.html` + `voice.js` + `vendor/` — password-protected dashboard server
  and Bootstrap 5 UI (summary metrics/charts, controls, settings, NIIS order search,
  all stored phone-agent calls, Activity tab with unified sent-message/call/voicemail
  log and type filters; Bootstrap CSS/JS is served locally from `/vendor/*`)
  plus Twilio voice webhooks at `/voice/*` for the inbound phone agent.
- `.github/workflows/docker.yml` — builds and publishes the image to GitHub Container
  Registry (`ghcr.io/midsummerred32/niis-scheduling-automation:latest` + `sha-*`).
- `entrypoint.sh`, `Dockerfile`, `docker-compose.yml` — Chromium + Playwright image,
  optional Xvfb/x11vnc/noVNC for first-time Google Voice login.
- `.env.example` — placeholders only. The real `.env` lives only on the production VM
  (Ubuntu VM 102 `niis-automation` on `tootsieroll`; `ssh niis`, 192.168.7.213).

## Setup

1. On the production VM (`ssh niis` — Ubuntu VM 102 on `tootsieroll`), copy this project
   to `~/niis-automation`. (Migrated 2026-12-15 from the generalized `docker` host; the
   old copy there is stopped and must not be started.)
2. Create `.env` from `.env.example` with real values and `chmod 600 .env`:

   - `NIIS_USER`, `NIIS_PASS`
   - `GCAL_CLIENT_ID`, `GCAL_CLIENT_SECRET`, `GCAL_REFRESH`, `GCAL_CALENDAR`
   - `AGENDA_PHONE` (comma-separated morning-agenda recipients; e.g. Matt only)
   - `TELEGRAM_TOKEN`, `TELEGRAM_CHATS` (optional)
   - `WEB_USER`, `WEB_PASSWORD` (Basic Auth; required unless Google-only mode below)
   - `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (optional dedicated **Web** OAuth
     client for dashboard sign-in; sign-in activates only when both are set —
     no fallback to the Calendar client), `GOOGLE_ALLOWED_DOMAIN`
     (default `leavittunited.com`), `SESSION_SECRET` (long random hex), and
     `WEB_AUTH_MODE=basic|google|both` (default `both` when Google is configured,
     else `basic`). Authorized redirect URIs for the OAuth client:
     `https://calls.leavittunited.com/auth/google/callback` and
     `http://192.168.7.213:8787/auth/google/callback` (LAN).
   - `SLYBROADCAST_UID`, `SLYBROADCAST_PASSWORD`, `SLYBROADCAST_CALLER_ID`, and
     `SLYBROADCAST_AUDIO` (account audio file name) **or** `SLYBROADCAST_AUDIO_URL`
     + `SLYBROADCAST_AUDIO_TYPE` (optional; leave blank to disable)
   - `GITHUB_REPO` (optional, defaults to `midsummerred32/niis-scheduling-automation`)
   - **Inbound phone agent** (optional, leave blank to disable): `TWILIO_AUTH_TOKEN`,
     `VOICE_PUBLIC_URL` (`https://calls.leavittunited.com`), `VOICE_HUMAN_NUMBER`
     (rings first), `VOICE_TRY_HUMAN`, `VOICE_HUMAN_TIMEOUT`, `VOICE_SMS_LINK`
     (0 disables post-call GV texts), `VOICE_BRIDGE_WAIT_MS`. For **voicemail
     callback** also set `TWILIO_ACCOUNT_SID`, `TWILIO_FROM_NUMBER` (a Twilio
     number), and optionally `TWILIO_CALLER_ID` (the Google Voice number, after
     verifying it in Twilio as an outgoing caller ID; rejected caller ID falls back
     to `TWILIO_FROM_NUMBER`). In Twilio, point the
     phone number's **A call comes in** webhook (HTTP POST) at
     `https://calls.leavittunited.com/voice/incoming`. Forward the Google Voice
     number to the Twilio number. The same Twilio config enables the dashboard's
     **Call with agent** button (`POST /api/voice/call` → `/voice/manual`), which
     dials a typed number and connects the answer directly to the agent. The agent can book an appointment over the phone:
     `voice.js` (niis-web) exchanges slot/booking requests with the reply job through
     `state/voice_requests` → `state/voice_responses`, and queues all post-call SMS
     (confirmation, fallback options) in `state/voice_outbox`, sent from the Google
     Voice number by the reply job. Calls are logged to `state/voice_calls.json`,
     shown on the dashboard, and summarized to Telegram.

3. Pull the published image (built by GitHub Actions) and start:

   ```bash
   docker compose pull
   docker compose up -d
   ```

   Or build locally instead: `docker compose up -d --build`.

4. **Google Voice login / re-verification** (persistent Chromium profile in `./data/browser`;
   repeat if Google's session expires, typically every ~14 days): the easiest path is the
   dashboard's **Browser** tab — pause the automation, sign in interactively, then resume.
   The one-off VNC flow below is also still supported:

   ```bash
   docker compose stop niis-automation
   rm -f data/browser/SingletonLock data/browser/SingletonCookie data/browser/SingletonSocket
   docker run --rm --name niis-login --env-file .env -e VNC=1 -e MODE=login -e HEADLESS=0 \
     -p 127.0.0.1:6080:6080 \
     -v $PWD/data:/app/data -v $PWD/state:/app/state -v $PWD/logs:/app/logs \
     niis-automation-niis-automation
   ```

   Forward port 6080 (`ssh -L 6080:localhost:6080 niis`), open
   `http://localhost:6080/vnc.html`, click **Connect** (no password), sign in to Google
   Voice (and NIIS if prompted), then stop `niis-login`, clear `Singleton*`, and
   `docker compose up -d`.

5. Open the dashboard at `http://192.168.7.213:8787` (production VM) or
   `https://calls.leavittunited.com/` and sign in with `WEB_USER` / `WEB_PASSWORD`
   (Basic Auth), or **Sign in with Google** using an `@leavittunited.com` account
   when Google sign-in is configured (`/auth/google/login`; sign out via
   `/auth/logout`). Google sessions last 7 days in an HMAC-signed HttpOnly cookie.

## Operations

```bash
cd ~/niis-automation
docker compose ps
docker logs --tail 50 niis-automation
docker logs --tail 50 niis-web
docker compose restart niis-automation   # after changing .env or code (or up -d --build)
docker compose stop                      # pause everything
docker compose up -d                     # start everything
```

### Updating the production VM from GitHub

The Docker scheduler is built/pushed by GitHub Actions on every push to `main`.  
To apply new code to the production VM (Proxmox VM 102 `niis-automation` on `tootsieroll`, `ssh niis`, 192.168.7.213):

```bash
# 1. Push your changes (CI builds ghcr.io/midsummerred32/niis-scheduling-automation:latest)
git add -A && git commit -m "Your message" && git push origin main

# 1a. Wait for the GitHub Actions build to finish before pulling (it takes ~1-2 min):
gh run list -L 1          # confirm the run is completed / success
#    (pulling before CI finishes grabs the OLD image because pull_policy is `missing`)

# 2. On the production VM: pull the fresh image and restart
ssh niis "cd ~/niis-automation && docker compose pull && docker compose up -d"

# 3. Verify both services are up and the scheduler is ticking
ssh niis "cd ~/niis-automation && docker compose ps"
ssh niis "docker logs --tail 50 niis-automation"
```

> **Gotcha:** `docker compose pull` sometimes stalls on the large Chromium layer on this host.  
> Fast workaround — rebuild a thin layer that only copies the changed files (include
> `vendor/` on the VM whenever the dashboard assets change):
>
> ```dockerfile
> FROM ghcr.io/midsummerred32/niis-scheduling-automation:latest
> COPY --chown=node:node app.js automation_source.js web.js web_ui.html voice.js ./
> COPY --chown=node:node vendor ./vendor
> ```
> ```bash
> scp -r vendor niis:~/niis-automation/
> ssh niis "cd ~/niis-automation && docker build -t ghcr.io/midsummerred32/niis-scheduling-automation:latest -f Dockerfile.thin . && docker compose up -d --no-build"
> ```
> (`docker compose up -d` alone keeps the old image — always pull or rebuild.)

Dry run (no texts/logs, throwaway state):

```bash
docker compose run --rm -e MODE=once -e ROLE=cold -e DRY_RUN=1 -e STATE_DIR=/tmp/dry-state niis-automation
docker compose run --rm -e MODE=once -e ROLE=reply -e DRY_RUN=1 -e STATE_DIR=/tmp/dry-state niis-automation
```

State is in `state/cold.json` and `state/reply.json` (plus `state/runtime.json`);
outbound sent activity is logged permanently in `state/sent_activity.jsonl` and phone
agent calls in `state/voice_calls.json`; logs are in `logs/automation.log`. Never run a
second scheduler against the same state or browser profile — that would double-text
customers.
