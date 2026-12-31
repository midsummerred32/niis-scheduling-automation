/*
 * NIIS scheduling automation (OpenCode scheduled Code Mode job)
 * Runs every 30 minutes, 9:00 AM-6:00 PM America/New_York.
 * Each run is a small batch because the runtime kills Code Mode at 30s.
 *
 * Flow:
 *  1. Pull the unscheduled orders from NIIS (schedAppts.cfm).
 *  2. For each order: normalize the phone, check the Google Voice thread.
 *     - customer replied (unanswered inbound) -> skip, report for manual follow-up
 *     - already texted today -> skip
 *     - otherwise send the standard scheduling text (link by county)
 *  3. After a verified send, log "Left message." in NIIS Log Attempt.
 *  4. Close out orders only when:
 *       total attempts >= 3 AND (no (63) Return Report to Field Rep OR
 *       at least 3 attempts after the most recent (63) return)
 *     Adds Date Inspected + a comment, then Save/Submit.
 *  5. Report a summary to the session; never re-text the same order twice a day.
 *
 * Known constraints (from the 2026-12-07 run):
 *  - GV: existing threads -> textarea[aria-label="Text message"] + JS setter + Send.
 *        new threads -> "Send new message" -> fill recipient (browser.fill, ref from
 *        snapshot) -> click .send-to-button -> set textarea -> Send.
 *  - NIIS: logAttempt.cfm fields Att_PhType=1, Att_PhAttempt=2, Att_PhResult=3,
 *        Att_PhAttemptText="Text message", notes="Left message.", submit rlSubmit.
 *  - NIIS close-out: forms/index.cfm?pk=<id>, frames main + comments,
 *        completioncode=3, dateinspected=MM/DD/YYYY, comment, input[name=submit1]
 *        value=Submit, accept the "set the complete code to Close Out" confirm.
 */

const NIIS_BASE = "https://nationalis.com/ssecure";
const LINKS = {
  summit: "https://calendar.app.google/fWPmDgqDttaaTuAj6",
  cuyahoga: "https://calendar.app.google/7V2LSUk2AH3rGoiY9"
};

/* NIIS login. The live automation has the real values injected at creation time;
 * this reference copy deliberately leaves them blank so the password does not
 * sit in Documents. Recreate from a session that has browser permission. */
const NIIS_USER = "__NIIS_USER__";
const NIIS_PASS = "__NIIS_PASS__";

/* Google Calendar (Carone Calendar). Same injection rule: the live automation
 * holds the real values, this reference copy keeps placeholders. Used to look up
 * open slots and to put a customer's agreed appointment on the calendar. */
const GCAL = {
  clientId: "__GCAL_CLIENT_ID__",
  secret: "__GCAL_SECRET__",
  refresh: "__GCAL_REFRESH__",
  calendar: "matt@leavittunited.com"
};

/* Appointment rules agreed with Matt: Tue/Thu only, 9:00-5:00, 30 minute
 * inspections with a 30 minute travel gap between them. */
const VISIT_MIN = 30;
const TRAVEL_MIN = 30;
const TRAVEL_SAFETY_MIN = 10;   /* cushion added to estimated drive time */
const TRAVEL_FALLBACK_MIN = 45; /* when an address cannot be geocoded/routed */
const TRAVEL_CACHE_DAYS = 45;
const LEAD_MIN = 120;
/* Appointments may not be booked or offered more than 14 days in advance
 * (ET calendar days, including today + 14). */
const SLOT_HORIZON_DAYS = 14;
const SUMMIT = new Set(("AKRON|BARBERTON|BATH|BOSTON HEIGHTS|CLINTON|COPLEY|COVENTRY|COVENTRY TOWNSHIP|CUYAHOGA FALLS|FAIRLAWN|GREEN|HUDSON|LAKEMORE|MACEDONIA|MOGADORE|MONROE FALLS|MUNROE FALLS|NEW FRANKLIN|NORTHFIELD|NORTON|PENINSULA|REMINDERVILLE|RICHFIELD|SAGAMORE HILLS|SILVER LAKE|SPRINGFIELD|STOW|TALLMADGE|TWINSBURG|BOSTON|NORTHAMPTON").split("|"));
const STARK = new Set(("ALLIANCE|BEACH CITY|BREWSTER|CANAL FULTON|CANTON|EAST CANTON|EAST SPARTA|HARTVILLE|HILLS AND DALES|LOUISVILLE|MAGNOLIA|MASSILLON|MEYERS LAKE|MINERVA|NAVARRE|NORTH CANTON|PERRY HEIGHTS|UNIONTOWN|WAYNESBURG|WILMOT|NORTH LAWRENCE|CANTON TOWNSHIP|JACKSON TOWNSHIP|LAKE TOWNSHIP|NIMISHILLEN TOWNSHIP|OSNABURG TOWNSHIP|PARIS TOWNSHIP|PERRY TOWNSHIP|PIKE TOWNSHIP|PLAIN TOWNSHIP|SANDY TOWNSHIP|SUGAR CREEK TOWNSHIP|TUSCARAWAS TOWNSHIP|WASHINGTON TOWNSHIP|BETHLEHEM TOWNSHIP|LAWRENCE TOWNSHIP|MARLBORO TOWNSHIP|LEXINGTON TOWNSHIP").split("|"));
const CUYAHOGA = new Set(("CLEVELAND|LAKEWOOD|PARMA|PARMA HEIGHTS|EUCLID|CLEVELAND HEIGHTS|SHAKER HEIGHTS|GARFIELD HEIGHTS|MAPLE HEIGHTS|BEDFORD|BEDFORD HEIGHTS|BEREA|BROOK PARK|BROOKLYN|BROOKLYN HEIGHTS|BROOKPARK|BROOK PARK|BAY VILLAGE|BEACHWOOD|BENTLEYVILLE|BRATENAHL|BRECKSVILLE|BROADVIEW HEIGHTS|CHAGRIN FALLS|CUYAHOGA HEIGHTS|EAST CLEVELAND|FAIRVIEW PARK|GATES MILLS|GLENWILLOW|HIGHLAND HEIGHTS|HIGHLAND HILLS|HUNTING VALLEY|INDEPENDENCE|LINNDALE|LYNDHURST|MAYFIELD|MAYFIELD HEIGHTS|MIDDLEBURG HEIGHTS|MORELAND HILLS|NEWBURGH HEIGHTS|NORTH OLMSTED|NORTH RANDALL|NORTH ROYALTON|OAKWOOD|OLMSTED FALLS|ORANGE|PEPPER PIKE|RICHMOND HEIGHTS|ROCKY RIVER|SEVEN HILLS|SOLON|SOUTH EUCLID|STRONGSVILLE|UNIVERSITY HEIGHTS|VALLEY VIEW|WALTON HILLS|WARRENSVILLE HEIGHTS|WESTLAKE|WOODMERE").split("|"));

const IN = (typeof input !== "undefined" && input) ? input : {};
const ARGS = IN.args || {};
const DRY = !!ARGS.dryRun;
let MAX_TEXTS = (ARGS.maxTexts == null) ? 40 : Number(ARGS.maxTexts);
let MAX_CLOSES = (ARGS.maxCloses == null) ? 1 : Number(ARGS.maxCloses);
/* Email config for sending outreach to insured customers. Uses Gmail API via OAuth.
 * If credentials are provided, enable email outreach. */
const EMAIL_FROM = String(ARGS.emailFrom || "");
const EMAIL_GMAIL_CLIENT_ID = String(ARGS.emailGmailClientId || "");
const EMAIL_GMAIL_CLIENT_SECRET = String(ARGS.emailGmailClientSecret || "");
const EMAIL_GMAIL_REFRESH = String(ARGS.emailGmailRefresh || "");

/* Debug helper: args.only="7480270,7479540" limits the run to those orders. */
const ONLY = String(ARGS.only || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean);
/* Orders/event ids the travel-conflict scanner must leave alone (e.g. an
 * appointment intentionally kept even though travel is tight). Set via the
 * host-only CONFLICT_EXEMPT_ORDERS env var. Prevention checks for new bookings
 * still apply; only the auto-reschedule/alerts for existing conflicts skip it. */
let CONFLICT_EXEMPT = String(ARGS.conflictExemptOrders || "").split(/[\s,;]+/)
  .map(function (s) { return s.trim(); }).filter(Boolean);
/* Two production jobs share this source:
 *   role "cold"  - close-outs + cold texts (no reply handling)
 *   role "reply" - customer replies + calendar booking only
 *   role "all"   - the original combined behaviour (dry runs / fallback)
 * The jobs run on offset crons so they never overlap in the browser. */
const ROLE = String(ARGS.role || "all").toLowerCase();
const IS_REPLY = ROLE === "reply";
const IS_COLD = ROLE === "cold";
const PEER_NAME = String(ARGS.peer || "NIIS Reply Handling");
let MAX_REPLY_READS = (ARGS.maxReplyReads == null) ? (IS_REPLY ? 5 : 2) : Number(ARGS.maxReplyReads);
/* Telegram command bot (optional): args.telegramToken + args.telegramChats
 * (comma-separated chat ids allowed to issue commands / receive alerts).
 * The reply job polls commands each run; both jobs send automation-health
 * alerts to these chats (Telegram only). Empty token disables Telegram. */
let AGENDA_PHONES = String(ARGS.agendaPhone || "").split(/[\s,;]+/).map(function (s) { return digitsOf(s); }).filter(Boolean);
/* Telegram command bot (optional): args.telegramToken + args.telegramChats
 * (comma-separated chat ids allowed to issue commands / receive alerts).
 * The reply job polls commands each run; both jobs mirror attention alerts
 * to these chats. Empty token disables Telegram entirely. */
const TG_TOKEN = String(ARGS.telegramToken || "");
const TG_CHATS = String(ARGS.telegramChats || "").split(/[\s,;]+/).map(function (s) { return s.trim(); }).filter(Boolean);
/* Slybroadcast ringless voicemail (optional): before closing out an order, send
 * the final "last message" voicemail drop. Configured only when uid, password,
 * caller ID, and either an account audio file name or audio URL are supplied. */
const SLY_UID = String(ARGS.slyUid || "");
const SLY_PASS = String(ARGS.slyPassword || "");
const SLY_AUDIO = String(ARGS.slyAudio || "");
const SLY_SYS_AUDIO = String(ARGS.slySysAudio || "");
const SLY_URL = String(ARGS.slyUrl || "");
const SLY_AUDIO_TYPE = String(ARGS.slyAudioType || "wav");
const SLY_CALLER_ID = String(ARGS.slyCallerId || "");
const SLY_MIN_ATTEMPTS = (function () {
  var n = Number(ARGS.slyMinAttempts);
  return isFinite(n) && n >= 1 ? Math.floor(n) : 2;
})();
const SLY_API_URL = String(ARGS.slyApiUrl || "https://www.slybroadcast.com/gateway/vmb.json.php");
function slyConfigured() {
  return !!(SLY_UID && SLY_PASS && SLY_CALLER_ID && (SLY_SYS_AUDIO || SLY_AUDIO || SLY_URL));
}
/* Outbound callback for new Google Voice voicemails (optional). Needs a
 * Twilio Account SID, Auth Token, a Twilio number / verified caller ID, and
 * VOICE_PUBLIC_URL. TWILIO_CALLER_ID is tried first (set it to the Google
 * Voice number after verifying it as an outgoing caller ID in Twilio), then
 * TWILIO_FROM_NUMBER is used as the fallback. */
const TWILIO_SID = String(ARGS.twilioAccountSid || "");
const TWILIO_TOKEN = String(ARGS.twilioAuthToken || "");
const TWILIO_FROM = String(ARGS.twilioFromNumber || "");
const TWILIO_CALLER_ID = String(ARGS.twilioCallerId || "");
const VOICE_PUBLIC_URL = String(ARGS.voicePublicUrl || "").replace(/\/+$/, "");
const VOICEMAIL_CALLBACK_SCAN_MS = 30000;
function twilioCallbackConfigured() {
  return !!(TWILIO_SID && TWILIO_TOKEN && (TWILIO_CALLER_ID || TWILIO_FROM) && VOICE_PUBLIC_URL);
}
var notifyLines = [];
var notifyManualSigs = [];
const NOW = Number(IN.now) || Date.now();

/* The automation runtime kills a Code Mode run at 30 s, so each run does a small
 * batch and returns well before that. More frequent triggers drain the queue. */
const START_MS = Date.now();
const BUDGET_MS = 27000;
function elapsedMs() { return Date.now() - START_MS; }
function remainingMs() { return BUDGET_MS - elapsedMs(); }
function canStart(reserveMs) { return elapsedMs() + (reserveMs || 10000) <= BUDGET_MS; }
/* Never sleep past the budget: a cold browser + login can otherwise eat the
 * whole 30 s and the run is killed before it can even report. */
function clampWait(ms, reserveMs) {
  return Math.max(400, Math.min(ms, remainingMs() - (reserveMs || 2000)));
}
function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, Math.max(0, Number(ms) || 0)); });
}
const ST = (IN.state && typeof IN.state === "object") ? IN.state : {};
if (!ST.texted) ST.texted = {};
if (!ST.closed) ST.closed = {};
if (!ST.notes) ST.notes = {};
if (!ST.pendingLog) ST.pendingLog = {};
if (!ST.pendingClose) ST.pendingClose = {};
if (!ST.replies) ST.replies = {};
if (!ST.optOut) ST.optOut = {};
if (!ST.notifiedManual) ST.notifiedManual = {};
if (!ST.reminders) ST.reminders = {};
if (!ST.voicemails) ST.voicemails = {};
if (!ST.selfBookedSync) ST.selfBookedSync = {};
if (!ST.deferredUntil) ST.deferredUntil = {};
if (!ST.agendaSent) ST.agendaSent = {};
if (!ST.emailsSent) ST.emailsSent = {};
if (!ST.vmSeen) ST.vmSeen = {};
if (!ST.voiceCallbacks) ST.voiceCallbacks = {};
if (ST.vmInit == null) ST.vmInit = false;
if (!ST.contactInfo) ST.contactInfo = {};
if (!ST.contactStep) ST.contactStep = {};
if (!ST.travelCache) ST.travelCache = {};
if (!ST.travelGeo) ST.travelGeo = {};
if (!ST.conflictResolutions) ST.conflictResolutions = {};
if (!ST.resolvedManual) ST.resolvedManual = {};
if (ST.tgOffset == null) ST.tgOffset = 0;
if (ST.paused == null) ST.paused = false;
if (ST.alertsOff == null) ST.alertsOff = false;
if (!Array.isArray(ST.webRescheduleRequests)) ST.webRescheduleRequests = [];

/* Append-only sent-activity log (state/sent_activity.jsonl) for the dashboard's
 * Activity tab: outbound texts, emails, voicemails, and phone-agent calls. */
function sentActivityFile() {
  var base = (typeof process !== "undefined" && process.env && process.env.STATE_DIR)
    ? process.env.STATE_DIR : "/app/state";
  return __path.join(base, "sent_activity.jsonl");
}
function recordSent(entry) {
  if (DRY || !entry) return;
  if (typeof __fs === "undefined" || !__fs || !__path) return;
  try {
    var rec = {
      at: entry.at || new Date(NOW).toISOString(),
      type: String(entry.type || "text"),
      kind: String(entry.kind || ""),
      orderId: String(entry.orderId || ""),
      to: String(entry.to || ""),
      sid: String(entry.sid || ""),
      detail: String(entry.detail || "").slice(0, 240),
      body: String(entry.body || "").replace(/\s+/g, " ").trim().slice(0, 240)
    };
    var file = sentActivityFile();
    __fs.mkdirSync(__path.dirname(file), { recursive: true });
    __fs.appendFileSync(file, JSON.stringify(rec) + "\n");
  } catch (e) {}
}

/* ---------- UI-adjustable settings overrides ----------
 * Read state/settings.json (written by the web UI /api/settings endpoint) and
 * apply overrides for env-based values so settings can be tweaked without
 * restarting the container. fall back to ARGS/env defaults when unset. */
function readSettingsFile() {
  /* Resolve settings.json relative to STATE_DIR env used by the web UI */
  var stateDir = (typeof process !== "undefined" && process.env && process.env.STATE_DIR)
    ? process.env.STATE_DIR : "/app/state";
  var sfile = __path.join(stateDir, "settings.json");
  try { return JSON.parse(__fs.readFileSync(sfile, "utf8") || "{}"); } catch (e) { return {}; }
}
var UI_SETTINGS = readSettingsFile();
function uiIntSetting(key, current, min, max) {
  if (UI_SETTINGS[key] === undefined || UI_SETTINGS[key] === null || UI_SETTINGS[key] === "") return current;
  var n = Number(UI_SETTINGS[key]);
  if (!isFinite(n)) return current;
  return Math.max(min, Math.min(max, Math.floor(n)));
}
MAX_TEXTS = uiIntSetting("maxTexts", MAX_TEXTS, 0, 500);
MAX_CLOSES = uiIntSetting("maxCloses", MAX_CLOSES, 0, 100);
MAX_REPLY_READS = uiIntSetting("maxReplyReads", MAX_REPLY_READS, 0, 100);
let REMINDERS_ENABLED = true;
if (UI_SETTINGS.remindersEnabled !== undefined && UI_SETTINGS.remindersEnabled !== null && UI_SETTINGS.remindersEnabled !== "") {
  REMINDERS_ENABLED = !(UI_SETTINGS.remindersEnabled === false || UI_SETTINGS.remindersEnabled === "false" ||
    UI_SETTINGS.remindersEnabled === 0 || UI_SETTINGS.remindersEnabled === "0");
}
if (UI_SETTINGS.agendaPhones && String(UI_SETTINGS.agendaPhones).trim()) {
  AGENDA_PHONES = String(UI_SETTINGS.agendaPhones).split(/[\s,;]+/).map(function (s) { return digitsOf(s); }).filter(Boolean);
}
/* Contact Pipeline rules (Settings → Contact Pipeline rules): which steps are
 * enabled and how long to wait between the 1st/2nd text and before closeout. */
function uiBoolSetting(key, current) {
  if (UI_SETTINGS[key] === undefined || UI_SETTINGS[key] === null || UI_SETTINGS[key] === "") return current;
  return !(UI_SETTINGS[key] === false || UI_SETTINGS[key] === "false" ||
    UI_SETTINGS[key] === 0 || UI_SETTINGS[key] === "0");
}
var PIPELINE_STEPS = ["text1", "text2", "voicemail", "call", "closeout"];
var PIPELINE_STEP_ENABLED = {
  text1: uiBoolSetting("pipelineText1Enabled", true),
  text2: uiBoolSetting("pipelineText2Enabled", true),
  voicemail: uiBoolSetting("pipelineVoicemailEnabled", true),
  call: uiBoolSetting("pipelineCallEnabled", true),
  closeout: uiBoolSetting("pipelineCloseoutEnabled", true)
};
var PIPELINE_TEXT_GAP_HOURS = uiIntSetting("pipelineTextGapHours", 24, 0, 168);
var PIPELINE_CLOSEOUT_DELAY_HOURS = uiIntSetting("pipelineCloseoutDelayHours", 24, 0, 168);
function pipelineStepEnabled(step) { return PIPELINE_STEP_ENABLED[step] !== false; }
function nextPipelineStep(step) {
  var start = PIPELINE_STEPS.indexOf(step);
  if (start < 0) return "text1";
  for (var i = start + 1; i < PIPELINE_STEPS.length; i++) {
    if (pipelineStepEnabled(PIPELINE_STEPS[i])) return PIPELINE_STEPS[i];
  }
  return "closeout";
}
if (UI_SETTINGS.conflictExemptOrders && String(UI_SETTINGS.conflictExemptOrders).trim()) {
  CONFLICT_EXEMPT = String(UI_SETTINGS.conflictExemptOrders).split(/[\s,;]+/)
    .map(function (s) { return s.trim(); }).filter(Boolean);
}
/* Load manually saved contact info from state/contacts.json. Non-empty manual
 * fields override any contact info already stored on the role state. */
try {
  var contactsStateDir = (typeof process !== "undefined" && process.env && process.env.STATE_DIR)
    ? process.env.STATE_DIR : "/app/state";
  var contactsPath = __path.join(contactsStateDir, "contacts.json");
  var contactsText = __fs.readFileSync(contactsPath, "utf8");
  var contacts = JSON.parse(contactsText || "[]");
  if (Array.isArray(contacts)) {
    contacts.forEach(function (c) {
      if (!c || !c.id) return;
      var cur = ST.contactInfo[c.id] || { phone: "", email: "", preferredContact: "", notes: "" };
      var next = {
        phone: String(c.phone || cur.phone || ""),
        email: String(c.email || cur.email || ""),
        preferredContact: String(c.preferred_contact || cur.preferredContact || ""),
        notes: String(c.notes || cur.notes || "")
      };
      if (next.phone || next.email || next.preferredContact || next.notes) {
        ST.contactInfo[c.id] = next;
      }
    });
  }
} catch (e) {
  if (!e || e.code !== "ENOENT") console.log("Could not load contacts: " + e);
}
/* ---------- shared state between the two production jobs ---------- */
/* The cold-text job reads the reply job's saved state (opt-outs, bookings and
 * orders waiting on a reply) so the split never double-texts or re-texts an
 * opt-out. If the automation list is unavailable, the GV last-message check and
 * the calendar event scan still protect the customer. */
var peer = { replies: {}, optOut: {}, deferredUntil: {}, paused: false, alertsOff: false };
var peerLoaded = false;
var peerWarn = "";
async function loadPeerState() {
  if (!IS_COLD) return;
  try {
    var r = await tools.automation.list();
    var list = (r && r.automations) || [];
    var m = null;
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].name === PEER_NAME) { m = list[i]; break; }
    }
    if (!m) { peerWarn = "peer-missing"; return; }
    var s = (m.state && typeof m.state === "object") ? m.state : {};
    peer.replies = s.replies || {};
    peer.optOut = s.optOut || {};
    peer.deferredUntil = s.deferredUntil || {};
    peer.paused = !!s.paused;
    peer.alertsOff = !!s.alertsOff;
    peerLoaded = true;
  } catch (e) {
    peerWarn = "peer-state:" + String(e && e.message ? e.message : e).slice(0, 40);
  }
}
function replyRec(id) {
  return (IS_COLD ? peer.replies[id] : ST.replies[id]) || null;
}
/* Customer-requested deferral ("can't schedule until Jan 5"): the reply job
 * stores the resume date in ST.deferredUntil; the cold job reads its peer copy
 * so no cold text, close-out or voicemail goes out before that date. Falls
 * back to the reply record so older state files still work. */
function deferredUntilMs(id) {
  var map = (IS_COLD ? peer.deferredUntil : ST.deferredUntil) || {};
  var v = map[id];
  var ms = v ? Date.parse(v.until || v.date || v.deferUntil || "") : 0;
  if (ms && !isNaN(ms)) return ms;
  var rec = replyRec(id);
  if (rec && (rec.action === "deferred" || rec.deferredUntil || rec.deferUntil)) {
    ms = Date.parse(rec.deferredUntil || rec.deferUntil || "");
    return isNaN(ms) ? 0 : ms;
  }
  return 0;
}
function isDeferredNow(id) {
  var ms = deferredUntilMs(id);
  return !!(ms && ms > NOW);
}
function replyHold(rec) {
  if (!rec) return false;
  if (rec.booked) return true;
  var at = rec.at ? Date.parse(rec.at) : 0;
  var age = at ? (NOW - at) : 1e12;
  if (rec.action === "optout") return true;
  if (rec.action === "deadend" || rec.action === "closed") return true;
  if (rec.action === "deferred") {
    var du = Date.parse(rec.deferredUntil || rec.deferUntil || "");
    if (du && du > NOW) return true;
    if (!du && age < 30 * 86400000) return true;
  }
  if (rec.action === "proposed" && age < 14 * 86400000) return true;
  if ((rec.action === "manual" || rec.action === "booked-manual") && age < 7 * 86400000) return true;
  return false;
}
function isOptOut(o, d) {
  if (ST.optOut[d] || ST.optOut[o.id]) return true;
  if (IS_COLD && (peer.optOut[d] || peer.optOut[o.id])) return true;
  return false;
}

function pad2(n) { return (n < 10 ? "0" : "") + n; }

/* Code Mode has no Intl, so compute US Eastern time by hand.
 * DST starts 2nd Sunday of March at 2:00 AM EST (07:00 UTC) and
 * ends 1st Sunday of November at 2:00 AM EDT (06:00 UTC). */
function nthSundayUTC(year, monthIndex, nth) {
  var first = new Date(Date.UTC(year, monthIndex, 1)).getUTCDay();
  return 1 + ((7 - first) % 7) + (nth - 1) * 7;
}

function easternOffsetHours(ms) {
  var y = new Date(ms).getUTCFullYear();
  var dstStart = Date.UTC(y, 2, nthSundayUTC(y, 2, 2), 7, 0, 0);
  var dstEnd = Date.UTC(y, 10, nthSundayUTC(y, 10, 1), 6, 0, 0);
  return (ms >= dstStart && ms < dstEnd) ? -4 : -5;
}

function etParts(ms) {
  var d = new Date(ms + easternOffsetHours(ms) * 3600000);
  var year = d.getUTCFullYear();
  var month = d.getUTCMonth() + 1;
  var day = d.getUTCDate();
  return {
    today: year + "-" + pad2(month) + "-" + pad2(day),
    mmddyyyy: pad2(month) + "/" + pad2(day) + "/" + year,
    hhmm: pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes()),
    y: year, m: month, d: day
  };
}

function isBusinessHoursET(etNowMs) {
  const p = etParts(etNowMs);
  const mins = (p.hh * 60) + (p.mi || 0);
  return mins >= (9 * 60) && mins < (17 * 60);
}
/* Customer-facing texts (reply proposals, confirmations, reschedules, post-call
 * follow-ups) only go out during daytime ET. Messages that arrive overnight stay
 * unhandled for the first morning run instead of waking the customer. */
function isCustomerTextHoursET(etNowMs) {
  const p = etParts(etNowMs);
  return p.hh >= 8 && p.hh < 20;
}
const ET = etParts(NOW);

function fatal(msg) { var e = new Error(msg); e.fatal = true; throw e; }

function countyOf(city) {
  var c = String(city || "").toUpperCase().replace(/\s+/g, " ").trim();
  if (!c) return "";
  if (SUMMIT.has(c)) return "summit";
  if (STARK.has(c)) return "stark";
  if (CUYAHOGA.has(c)) return "cuyahoga";
  var base = c.replace(/ (TOWNSHIP|TWP)$/, "");
  if (SUMMIT.has(base)) return "summit";
  if (STARK.has(base)) return "stark";
  if (CUYAHOGA.has(base)) return "cuyahoga";
  return "";
}

function msgFor(o) {
  var c = countyOf(o.city);
  var link = (c === "summit" || c === "stark") ? LINKS.summit : (c === "cuyahoga" ? LINKS.cuyahoga : null);
  var cta = link
    ? ("Please click the link to schedule, or text me a convenient time. " + link)
    : "Please text me back a convenient time to schedule.";
  return "Property: " + o.address + ", " + o.city + "\n\n" +
    "Hi, I'm Matt Leavitt, working with USAA Insurance to schedule your homeowner's insurance photos. " +
    "I'll photograph your kitchen, bathrooms, living room, basement mechanical, and home exterior. " +
    "No bedrooms. It takes 5-10 minutes. " +
    "If you'd rather just provide a lockbox code, that's OK too — text me the code and no one needs to be home. " + cta + " Thanks, Matt.";
}

function digitsOf(p) {
  var d = String(p || "").replace(/\D/g, "");
  if (d.length === 11 && d.charAt(0) === "1") d = d.slice(1);
  return d.length === 10 ? d : "";
}

/* Scan NIIS order detail page for special contact instructions.
 * Navigates to /forms/index.cfm?pk=<id> and reads the comments/notes section
 * for alternate phone numbers, emails, or preferred contact methods.
 * Returns { phone, email, notes, preferredContact } or null. */
async function readSpecialInstructions(niisTab, orderId) {
  if (!orderId) return null;
  try {
    await nav(niisTab, NIIS_BASE + "/forms/index.cfm?pk=" + orderId);
    await w(niisTab, 2600);
    var fr = await tools.browser.frames({ tabID: niisTab });
    var frames = fr.frames || [];
    var main = null, cm = null;
    for (var i = 0; i < frames.length; i++) {
      if (frames[i].name === "main") main = frames[i];
      if (frames[i].name === "comments") cm = frames[i];
    }
    if (!main) return null;
    var text = "";
    try { text = await evF(niisTab, main.id, "(() => document.body.innerText || '').trim();"); } catch (e) { return null; }
    if (!text) return null;
    var t = text.toLowerCase();
    var info = { phone: "", email: "", notes: "", preferredContact: "", raw: text.slice(0, 500) };
    /* Phone - look for "Alt Phone", "Alt:", "Cell:", "Work:", or any 10-digit number */
    var phoneMatches = text.match(/\(?(\d{3})\)?[\s.-]*(\d{3})[\s.-]*(\d{4})/g);
    if (phoneMatches) {
      info.phone = phoneMatches[0];
    }
    /* Email */
    var emailMatch = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/i);
    if (emailMatch) info.email = emailMatch[0];
    /* Preferred contact */
    var pc = text.match(/preferred contact:[\s\n]*([^\n]+)/i);
    if (pc) info.preferredContact = pc[1].trim();
    /* Special notes */
    var sn = text.match(/special[\s:]+([^\n]+)/i);
    if (sn) info.notes = sn[1].trim();
    return info;
  } catch (e) { return null; }
}

function parseRow(t) {
  var idm = t.match(/Order ID:\s*(\d+)/);
  var atm = t.match(/Attempts:\s*(\d+)/);
  var addr = t.match(/Address:\s*(.+?),\s*([A-Za-z .'\-]+?)\s+OH\s+(\d{5})/);
  var ph = t.match(/Phone:\s*(.*?)\s*Alt Phone:/);
  return {
    id: idm ? idm[1] : "",
    attempts: atm ? parseInt(atm[1], 10) : 0,
    address: addr ? addr[1].trim() : "",
    city: addr ? addr[2].trim() : "",
    zip: addr ? addr[3] : "",
    phone: ph ? ph[1].trim() : "",
    dnt: /DO NOT TEXT/i.test(t)
  };
}

/* ---------- page-side functions (stringified into the page) ---------- */

function p_queueRows() {
  var rows = Array.prototype.slice.call(document.querySelectorAll("table tr")).filter(function (tr) {
    return /Order ID:/.test(tr.innerText);
  });
  return rows.map(function (tr) { return tr.innerText; });
}

function p_readThread() {
  var items = Array.prototype.slice.call(document.querySelectorAll("gv-message-item"));
  var out = items.map(function (el) {
    var t = (el.innerText || "").replace(/\s+/g, " ").trim();
    var full = (t.match(/(?:January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2} \d{4}, \d{1,2}:\d{2}\s*[AP]M/) || [])[0] || "";
    return { fromMe: /Message from you/i.test(t), full: full, text: t.slice(0, 1500) };
  });
  return { n: out.length, items: out };
}

function p_threadList() {
  var lis = Array.prototype.slice.call(document.querySelectorAll("li.list-item"));
  var dateRe = /(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)[a-z]*,\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2}\s+\d{4}/;
  return lis.map(function (li) {
    var t = (li.innerText || "").replace(/\s+/g, " ").trim();
    var dm = t.match(dateRe);
    /* Google Voice wraps the phone numbers in directional isolates (U+202A..). */
    var head = (dm ? t.slice(0, dm.index) : t).replace(/[\u202a-\u202e\u2066-\u2069]/g, "");
    var pm = head.match(/\(?(\d{3})\)?[^\d]{0,4}(\d{3})[^\d]{0,4}(\d{4})/);
    var body = head.replace(/^person\s+/, "");
    body = body.replace(/^\(?\d{3}\)?[^\d]{0,4}\d{3}[^\d]{0,4}\d{4}\s*/, "");
    body = body.replace(/^\(?\d{3}\)?[^\d]{0,4}\d{3}[^\d]{0,4}\d{4}\s*/, "");
    body = body.replace(/^[.\s]+/, "");
    return {
      phone: pm ? pm[1] + pm[2] + pm[3] : "",
      when: dm ? dm[0] : "",
      body: body.slice(0, 240),
      outbound: /^You:\s*/i.test(body)
    };
  });
}

function p_voicemailList() {
  var clean = function (s) {
    return String(s || "").replace(/[\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim();
  };
  var lis = Array.prototype.slice.call(document.querySelectorAll("li.list-item"));
  var items = [];
  for (var i = 0; i < lis.length; i++) {
    var li = lis[i];
    if (!li.querySelector("gv-voicemail-thread-list-item")) continue;
    var key = li.getAttribute("data-store-key") || "";
    var raw = li.innerText || "";
    var t = clean(raw);
    var pm = t.match(/\(?(\d{3})\)?[\s.-]*(\d{3})[\s.-]*(\d{4})/);
    var dm = t.match(/(?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday),?\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},?\s+\d{4}(?:,\s+\d{1,2}:\d{2}\s*[AP]M)?/);
    var digits = pm ? pm[1] + pm[2] + pm[3] : "";
    if (!key) key = (digits || "vm") + "|" + (dm ? dm[0] : t.slice(0, 60));
    var vmIdx = t.toLowerCase().indexOf("voicemail");
    var snippet = vmIdx >= 0 ? t.slice(vmIdx + 9) : t;
    if (dm) {
      var di = snippet.indexOf(dm[0]);
      if (di >= 0) snippet = snippet.slice(0, di);
    }
    items.push({
      key: key,
      phone: digits,
      when: dm ? dm[0] : "",
      unread: /\bUnread\b/.test(raw),
      text: snippet.replace(/^[\s.:-]+/, "").slice(0, 240)
    });
  }
  var body = String((document.body && document.body.innerText) || "");
  return {
    url: location.href,
    title: document.title,
    loaded: /\/voicemail/i.test(location.pathname) && (/Latest voicemails|No voicemails/i.test(body) || items.length > 0),
    items: items
  };
}

function p_setMsg(txt) {
  var ta = document.querySelector('textarea[aria-label="Text message"]');
  if (!ta) return { ok: false, reason: "no-textarea" };
  var setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
  setter.call(ta, txt);
  ta.dispatchEvent(new Event("input", { bubbles: true }));
  ta.dispatchEvent(new Event("change", { bubbles: true }));
  return { ok: true, len: ta.value.length };
}

function p_clickSend() {
  var els = Array.prototype.slice.call(document.querySelectorAll('[aria-label="Send message"]'));
  for (var i = 0; i < els.length; i++) {
    if (!els[i].disabled) { els[i].click(); return { ok: true }; }
  }
  return { ok: false, reason: els.length ? "disabled" : "no-button" };
}

function p_clickNew() {
  var els = Array.prototype.slice.call(document.querySelectorAll('[role="button"],button'));
  for (var i = 0; i < els.length; i++) {
    if (/Send new message/i.test(els[i].getAttribute("aria-label") || "")) {
      els[i].click();
      return true;
    }
  }
  return false;
}

function p_clickSendTo() {
  var b = document.querySelector(".cdk-overlay-pane button.send-to-button") ||
          document.querySelector("button.send-to-button") ||
          document.querySelector(".send-to-button");
  if (!b) return false;
  b.click();
  return true;
}

function p_verifyLast() {
  var items = document.querySelectorAll("gv-message-item");
  if (!items.length) return { n: 0, lastMe: false };
  var el = items[items.length - 1];
  var t = el.innerText || "";
  return { n: items.length, lastMe: /Message from you/i.test(t), snippet: t.replace(/\s+/g, " ").slice(0, 80) };
}

function p_setLog(note) {
  function set(id, v) {
    var e = document.getElementById(id);
    if (!e) return false;
    e.value = v;
    e.dispatchEvent(new Event("input", { bubbles: true }));
    e.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }
  set("Att_PhType", "1");
  set("Att_PhAttempt", "2");
  set("Att_PhAttemptText", "Text message");
  set("Att_PhResult", "3");
  set("notes", note || "Left message.");
  var b = document.getElementById("rlSubmit");
  if (b) b.click();
  return true;
}

/* Page-side helper: fill NIIS's setAppt form for an order and submit it via the
 * logged-in session. Returns whether the order is still in the unscheduled
 * queue in the returned page. Used to mirror self-booked Google Calendar link
 * appointments into NIIS automatically. */
async function p_submitAppt(orderId, dateStr, timeStr, ampm, note) {
  function set(id, v) {
    var e = document.getElementById(id);
    if (!e) return false;
    e.value = v;
    e.dispatchEvent(new Event("input", { bubbles: true }));
    e.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }
  var f = document.getElementById("form1") || document.querySelector('form[name="form1"]');
  if (!f) return { ok: false, err: "no-form" };
  var oid = document.querySelector('input[name="orderid"]');
  if (!oid || String(oid.value) !== String(orderId)) return { ok: false, err: "order-mismatch" };
  var okDate = set("Att_PhDate", dateStr);
  var okTime = set("Att_PhTime", timeStr);
  var okAp = set("Att_PhTimeAP", ampm);
  var okNotes = set("notes", note);
  if (!okDate || !okTime || !okAp || !okNotes) return { ok: false, err: "missing-fields" };
  var doDate = (document.getElementById("do_date") || {}).value || "";
  var resu = document.getElementById("resuToggle");
  if (resu) {
    var dm = String(doDate).match(/^(\d{4})-(\d{2})-(\d{2})/);
    var ap = String(dateStr).match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    var over = false;
    if (dm && ap) {
      var d1 = Date.UTC(parseInt(dm[1], 10), parseInt(dm[2], 10) - 1, parseInt(dm[3], 10));
      var d2 = Date.UTC(parseInt(ap[3], 10), parseInt(ap[1], 10) - 1, parseInt(ap[2], 10));
      over = Math.round((d2 - d1) / 86400000) > 27;
    }
    resu.value = over ? "1" : "0";
    if (over) {
      var r = document.querySelector('input[name="Att_PhResult"][value="24"]');
      if (r) r.checked = true;
    }
  }
  var body = new URLSearchParams(new FormData(f));
  body.set("rlSubmit", "Save");
  try {
    var resp = await fetch(f.action || "setAppt.cfm", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      credentials: "same-origin"
    });
    var txt = await resp.text();
    var plain = txt.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/\s+/g, " ");
    var still = new RegExp("Order ID:\\s*" + orderId + "\\b").test(plain);
    var qm = plain.match(/Appointments to Schedule\s*=\s*(\d+)/i);
    return {
      ok: resp.ok && /Appointments to Schedule\s*=/i.test(plain),
      status: resp.status,
      stillInQueue: still,
      queueTotal: qm ? parseInt(qm[1], 10) : null
    };
  } catch (e) {
    return { ok: false, err: String(e && e.message ? e.message : e) };
  }
}

function p_setComment(txt) {
  var ta = document.querySelector("#commentsTa");
  if (!ta) return false;
  ta.value = txt;
  ta.dispatchEvent(new Event("input", { bubbles: true }));
  ta.dispatchEvent(new Event("change", { bubbles: true }));
  return ta.value.length;
}

function p_setClose(dateStr) {
  var cc = document.querySelector('[name="completioncode"]');
  if (!cc) return { ok: false, reason: "no-completioncode" };
  cc.value = "3";
  cc.dispatchEvent(new Event("change", { bubbles: true }));
  cc.dispatchEvent(new Event("input", { bubbles: true }));
  var di = document.querySelector('[name="dateinspected"]');
  if (di) {
    di.value = dateStr;
    di.dispatchEvent(new Event("input", { bubbles: true }));
    di.dispatchEvent(new Event("change", { bubbles: true }));
  }
  var subs = Array.prototype.slice.call(document.querySelectorAll('input[name="submit1"]'));
  var b = null;
  for (var i = 0; i < subs.length; i++) {
    if (subs[i].value === "Submit") { b = subs[i]; break; }
  }
  if (!b) return { ok: false, reason: "no-submit-button" };
  b.click();
  return { ok: true };
}

function p_fillLogin(u, p) {
  function setv(el, v) {
    var d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value");
    if (d && d.set) d.set.call(el, v); else el.value = v;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }
  var un = document.getElementById("username") || document.querySelector('input[name="username"]');
  var pw = document.querySelector('input[name="password"]');
  if (!un || !pw) return { ok: false, reason: "no-fields" };
  setv(un, u);
  setv(pw, p);
  var f = un.form || pw.form;
  var b = f && (f.querySelector('input[type="submit"]') || f.querySelector('button[type="submit"]'));
  if (b) { b.click(); return { ok: true, via: "click" }; }
  if (f) { f.submit(); return { ok: true, via: "submit" }; }
  return { ok: false, reason: "no-submit" };
}

/* ---------- tool helpers ---------- */

async function ev(tab, script) {
  var r = await tools.browser.evaluate({ tabID: tab, script: script });
  return r ? r.value : undefined;
}

async function evF(tab, frame, script) {
  var r = await tools.browser.evaluate({ tabID: tab, frameID: frame, script: script });
  return r ? r.value : undefined;
}

async function w(tab, ms) {
  var cap = Math.min(ms, remainingMs() - 2000);
  if (cap < 50) return;
  try { await tools.browser.wait({ tabID: tab, delayMs: cap }); } catch (e) {}
}

async function nav(tab, url) {
  await tools.browser.navigate({ tabID: tab, url: url });
}

/* Login must fit inside the 30 s run, so every step polls instead of sleeping
 * for a fixed time and bails out early if the clock runs low. */
async function loginNiis(tab) {
  if (!NIIS_USER || !NIIS_PASS) return { ok: false, stage: "no-credentials" };
  await nav(tab, "https://nationalis.com/login.cfm");

  var ready = false;
  for (var i = 0; i < 10 && remainingMs() > 17000; i++) {
    var has = false;
    try { has = await ev(tab, "!!(document.getElementById('username') && document.querySelector('input[name=password]'))"); } catch (e) {}
    if (has) { ready = true; break; }
    await w(tab, 400);
  }
  if (!ready) return { ok: false, stage: "form" };

  var r = null;
  try {
    r = await ev(tab, "(" + p_fillLogin.toString() + ")(" +
      JSON.stringify(NIIS_USER) + "," + JSON.stringify(NIIS_PASS) + ")");
  } catch (e) {
    return { ok: false, stage: "fill", err: String(e && e.message ? e.message : e) };
  }
  if (!r || !r.ok) return { ok: false, stage: "fill", reason: r ? r.reason : "?" };

  var off = false, href = "";
  for (var j = 0; j < 12 && remainingMs() > 12000; j++) {
    await w(tab, 400);
    try { href = String(await ev(tab, "location.href")); } catch (e) {}
    if (href && !/login\.cfm/i.test(href)) { off = true; break; }
  }
  if (!off) return { ok: false, stage: "rejected", href: href };

  /* A fresh login is sometimes bounced to calendar/index.cfm instead of the
   * queue, so give the queue URL two tries before declaring failure. */
  var st = null;
  for (var k = 0; k < 2; k++) {
    await nav(tab, NIIS_BASE + "/calendar/schedAppts.cfm");
    st = await waitForQueue(tab, clampWait(k === 0 ? 6500 : 4500, 3500));
    if (st.login) return { ok: false, stage: "rejected", href: String(st.href) };
    if (st.loaded) return { ok: true, href: String(st.href) };
  }
  return { ok: false, stage: "queue", href: String(st ? st.href : "") };
}

/* Background tabs can render late, so poll for the queue instead of trusting a
 * fixed wait. The page always prints "Appointments to Schedule = N". */
async function waitForQueue(tab, maxMs) {
  var waited = 0, max = maxMs || 20000;
  var last = { loaded: false, login: false, total: null, href: "" };
  while (waited <= max) {
    var p = null;
    try {
      p = await ev(tab, "(() => { var b = document.body ? document.body.innerText : ''; " +
        "var m = b.match(/Appointments to Schedule\\s*=\\s*(\\d+)/i); " +
        "return { href: location.href, login: /login\\.cfm/i.test(location.href) || /Forgot Password|Please Log In/i.test(b), " +
        "loaded: !!(m || /Order ID:/.test(b)), total: m ? parseInt(m[1], 10) : null }; })()");
    } catch (e) {}
    if (p) { last = p; if (p.login || p.loaded) return p; }
    await w(tab, 1000);
    waited += 1000;
  }
  return last;
}

async function waitForGv(tab, maxMs) {
  var waited = 0, max = maxMs || 12000;
  while (waited <= max) {
    var b = "";
    try { b = await ev(tab, "document.body ? document.body.innerText.slice(0,1200) : ''"); } catch (e) {}
    if (/Send new message/i.test(String(b))) return true;
    await w(tab, 600);
    waited += 600;
  }
  return false;
}

async function acceptDialogs(tab, limit) {
  var n = 0;
  var seen = [];
  while (n < (limit || 2)) {
    var d = null;
    try { d = (await tools.browser.dialog({ tabID: tab, action: "get" })).dialog; } catch (e) {}
    if (!d) break;
    seen.push(String(d.message || "").slice(0, 80));
    try { await tools.browser.dialog({ tabID: tab, action: "accept" }); } catch (e) {}
    n++;
    await w(tab, 1200);
  }
  return seen;
}

async function sendExistingThread(gvTab, digits, message, meta) {
  var r = await ev(gvTab, "(" + p_setMsg.toString() + ")(" + JSON.stringify(message) + ")");
  if (!r || !r.ok) return { ok: false, err: "set-textarea" };
  await w(gvTab, 500);
  var c = await ev(gvTab, "(" + p_clickSend.toString() + ")()");
  if (!c || !c.ok) return { ok: false, err: "send:" + (c ? c.reason : "?") };
  await w(gvTab, 2000);
  var v = await ev(gvTab, "(" + p_verifyLast.toString() + ")()");
  var ok = !!(v && v.lastMe);
  if (ok) recordSent(Object.assign({ type: "text", to: digits, body: message }, meta || {}));
  return { ok: ok, verified: v };
}

async function sendNewThread(gvTab, digits, message, meta) {
  await nav(gvTab, "https://voice.google.com/u/0/messages");
  await w(gvTab, 2600);
  var opened = await ev(gvTab, "(" + p_clickNew.toString() + ")()");
  if (!opened) return { ok: false, err: "no-new-message" };
  await w(gvTab, 1300);
  var snap = await tools.browser.snapshot({ tabID: gvTab, interactive: true, maxChars: 30000 });
  var m = snap.content.match(/@?(e\d+)\s+\[textbox\]\s+"(?:Type a name or phone number|Enter a name or phone number)"/i);
  if (!m) return { ok: false, err: "no-recipient-input" };
  await tools.browser.fill({ tabID: gvTab, ref: "@" + m[1], text: digits });
  await w(gvTab, 1500);
  var chip = await ev(gvTab, "(" + p_clickSendTo.toString() + ")()");
  if (!chip) return { ok: false, err: "no-send-to-button" };
  await w(gvTab, 1000);
  var r = await ev(gvTab, "(" + p_setMsg.toString() + ")(" + JSON.stringify(message) + ")");
  if (!r || !r.ok) return { ok: false, err: "set-textarea" };
  await w(gvTab, 400);
  var c = await ev(gvTab, "(" + p_clickSend.toString() + ")()");
  if (!c || !c.ok) return { ok: false, err: "send:" + (c ? c.reason : "?") };
  await w(gvTab, 2200);
  var v = await ev(gvTab, "(" + p_verifyLast.toString() + ")()");
  var ok = !!(v && v.lastMe);
  if (ok) recordSent(Object.assign({ type: "text", to: digits, body: message }, meta || {}));
  return { ok: ok, verified: v };
}

/* Telegram Bot API over Code Mode fetch. Returns the result payload or null;
 * never throws, so alerting/command code can treat it as best-effort. */
async function tgApi(method, params) {
  if (!TG_TOKEN) return null;
  try {
    var r = await fetch("https://api.telegram.org/bot" + TG_TOKEN + "/" + method, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params || {})
    });
    var j = await r.json();
    return (j && j.ok) ? j.result : null;
  } catch (e) { return null; }
}
async function tgSend(chatId, text, replyMarkup) {
  var params = { chat_id: chatId, text: String(text || "").slice(0, 4000) };
  if (replyMarkup) params.reply_markup = replyMarkup;
  var res = await tgApi("sendMessage", params);
  return !!res;
}

function rememberForwardAlert(msg) {
  if (!ST.forwardAlerts) ST.forwardAlerts = {};
  var id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  ST.forwardAlerts[id] = { text: String(msg || "").slice(0, 1200), at: new Date(NOW).toISOString(), forwardedAt: "", forwardedTo: "" };
  var keys = Object.keys(ST.forwardAlerts);
  if (keys.length > 30) {
    keys.sort(function (a, b) { return String(ST.forwardAlerts[a].at).localeCompare(String(ST.forwardAlerts[b].at)); });
    for (var i = 0; i < keys.length - 30; i++) delete ST.forwardAlerts[keys[i]];
  }
  return id;
}

/* Text a stored Telegram alert to Matt via Google Voice (on demand from the
 * alert's inline button). Uses AGENDA_PHONE, the same number that gets the
 * morning agenda. */
async function forwardAlertToMatt(id) {
  var fa = ST.forwardAlerts && ST.forwardAlerts[id];
  if (!fa) return { ok: false, err: "alert-expired" };
  if (!AGENDA_PHONES.length) return { ok: false, err: "no-agenda-phone-configured" };
  if (!gvTab) return { ok: false, err: "google-voice-unavailable" };
  var body = "NIIS alert forwarded:\n" + String(fa.text || "").slice(0, 700);
  var sentTo = [];
  for (var i = 0; i < AGENDA_PHONES.length; i++) {
    if (!canStart(7000)) break;
    var phone = AGENDA_PHONES[i];
    try {
      var th = await readThreadCached(gvTab, phone);
      var res = (th.items.length === 0)
        ? await sendNewThread(gvTab, phone, body, { kind: "forward-alert", detail: "Alert forwarded to Matt" })
        : await sendExistingThread(gvTab, phone, body, { kind: "forward-alert", detail: "Alert forwarded to Matt" });
      if (res && res.ok) sentTo.push(phone);
    } catch (e) {}
  }
  if (!sentTo.length) return { ok: false, err: "text-failed" };
  fa.forwardedAt = new Date(NOW).toISOString();
  fa.forwardedTo = sentTo.join(",");
  return { ok: true, to: sentTo };
}

/* Telegram alerts are reserved for automation-health problems only: failed
 * runs, errors, expired sessions, and failed automation actions (confirmation
 * text/NIIS update failures, failed callbacks, etc.). Business/workflow events
 * (manual replies, customer deferrals, schedule conflicts, phone-agent
 * bookings, deferred callbacks) stay in the run report and dashboard and never
 * ping Telegram. */
var HEALTH_ALERT_PREFIXES = [
  "Automation run FAILED:",
  "Errors:",
  "NIIS session had expired",
  "Auto-reschedule warning:",
  "Appointment rescheduled on calendar but NIIS update failed:",
  "Appointment rescheduled but the customer confirmation text failed:",
  "Reschedule confirmation text failed again:",
  "Phone agent SMS failed after 3 tries",
  "Voicemail callback failed for ",
  "New Google Voice voicemail from "
];
function isHealthAlert(line) {
  var s = String(line || "");
  for (var i = 0; i < HEALTH_ALERT_PREFIXES.length; i++) {
    if (s.indexOf(HEALTH_ALERT_PREFIXES[i]) === 0) return true;
  }
  return false;
}

/* Best-effort automation-health alerts: Telegram chats only (fast, no SMS
 * copies). Never throws, never fires in dry mode or while alerts are off, and
 * only while the run still has budget. Returns true when at least one chat got
 * a verified copy (callers mark dedupe state only then). */
async function maybeNotify(lines) {
  lines = (lines || []).filter(isHealthAlert);
  if (DRY || !lines.length) return false;
  if (ST.alertsOff || peer.alertsOff) return false;
  var msg = "NIIS automation issue (" + ET.hhmm + " ET):\n" + lines.slice(0, 6).join("\n") + "\nDetails are in the NIIS dashboard (Last run report).";
  var anyOk = false;
  for (var ci = 0; ci < TG_CHATS.length; ci++) {
    if (!canStart(4000)) break;
    if (await tgSend(TG_CHATS[ci], msg)) anyOk = true;
  }
  return anyOk;
}

/* Send one ringless voicemail drop through Slybroadcast's JSON gateway. Uses
 * URL-encoded form fields (the documented API format) and treats
 * {"new_campaign":"OK","session_id":...} as success. Best-effort: never throws. */
async function slySendVoicemail(o, phoneDigits) {
  if (!slyConfigured()) return { ok: false, err: "not-configured" };
  var to = digitsOf(phoneDigits) || digitsOf(o.phone);
  if (!to) return { ok: false, err: "no-phone" };
  var payload = {
    c_uid: SLY_UID,
    c_password: SLY_PASS,
    c_method: "new_campaign",
    c_phone: to,
    c_callerID: SLY_CALLER_ID,
    c_date: "now",
    c_title: "NIIS last message order " + o.id
  };
  if (SLY_SYS_AUDIO) payload.c_sys_audio_name = SLY_SYS_AUDIO;
  else if (SLY_AUDIO) payload.c_record_audio = SLY_AUDIO;
  else {
    payload.c_url = SLY_URL;
    payload.c_audio = SLY_AUDIO_TYPE || "wav";
  }
  try {
    var r = await fetch(SLY_API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody(payload),
      signal: reqSignal(12000)
    });
    var txt = await r.text();
    var j = null;
    try { j = JSON.parse(txt); } catch (e) {}
    if (j && (String(j.new_campaign || "").toUpperCase() === "OK")) {
      var sid = j.session_id ? String(j.session_id) : "";
      recordSent({ type: "voicemail", kind: "cold-voicemail", orderId: o && o.id ? o.id : "", to: to, detail: "Ringless voicemail (Slybroadcast)" + (sid ? " · session " + sid : ""), body: "Ringless voicemail drop" });
      return { ok: true, sessionId: sid };
    }
    var err = j && j.ERROR ? j.ERROR : (j ? JSON.stringify(j).slice(0, 140) : ("http " + r.status + " " + txt.slice(0, 80)));
    return { ok: false, err: String(err).slice(0, 160) };
  } catch (e) {
    return { ok: false, err: String(e && e.message ? e.message : e).slice(0, 120) };
  }
}

async function logAttempt(niisTab, id, note) {
  await nav(niisTab, NIIS_BASE + "/calendar/logAttempt.cfm?oid=" + id);
  await w(niisTab, 1000);
  try { await ev(niisTab, "(" + p_setLog.toString() + ")(" + JSON.stringify(note || "Left message.") + ")"); } catch (e) {}
  await w(niisTab, 1900);
  await acceptDialogs(niisTab, 1);
  /* the form may close itself; make sure we still have a usable NIIS tab */
  var alive = true;
  try { await ev(niisTab, "1"); } catch (e) { alive = false; }
  if (alive) return { ok: true, tab: niisTab };
  try {
    var nt = await tools.browser.tabs.open({ url: NIIS_BASE + "/calendar/schedAppts.cfm", focus: false });
    await w(nt.id, 1400);
    return { ok: true, tab: nt.id, reopened: true };
  } catch (e) {
    return { ok: true, tab: niisTab };
  }
}

/* Submit a (possibly changed) appointment time for an order through NIIS's
 * setAppt form. Used when a booked appointment is rescheduled: the order may
 * already have left the unscheduled queue, so the calendar->NIIS sync (which
 * matches against the queue) cannot be relied on to update it. Best effort:
 * returns { ok, err } and never throws. */
async function submitApptToNiis(orderId, startMs, note) {
  try {
    var c = etClock(startMs);
    var dateStr = pad2(c.m) + "/" + pad2(c.d) + "/" + c.y;
    var hh12 = c.hh % 12; if (hh12 === 0) hh12 = 12;
    var timeStr = hh12 + ":" + pad2(c.mi);
    var ampm = c.hh < 12 ? "AM" : "PM";
    await nav(niisTab, NIIS_BASE + "/calendar/setAppt.cfm?oid=" + orderId);
    var formReady = false;
    for (var fr = 0; fr < 6; fr++) {
      await w(niisTab, 500);
      try { formReady = !!(await ev(niisTab, "!!document.getElementById('form1')")); } catch (e) { formReady = false; }
      if (formReady) break;
    }
    if (!formReady) return { ok: false, err: "no-form" };
    var res = await ev(niisTab, "(" + p_submitAppt.toString() + ")(" +
      JSON.stringify(orderId) + "," + JSON.stringify(dateStr) + "," + JSON.stringify(timeStr) + "," +
      JSON.stringify(ampm) + "," + JSON.stringify(note) + ")");
    if (!res || !res.ok) return { ok: false, err: (res && (res.err || ("http-" + (res.status || "?")))) || "failed" };
    return { ok: true, stillInQueue: !!res.stillInQueue };
  } catch (e) {
    return { ok: false, err: String(e && e.message ? e.message : e).slice(0, 80) };
  }
}

/* Move a booked customer's appointment to newStartMs: validates the slot
 * (Tue/Thu, buffer, lead, no same-day), PATCHes the calendar event, updates
 * NIIS via setAppt (falling back to a log note on failure), texts the customer
 * the new time, and fixes reply/sync/reminder state. Callers handle DRY mode
 * and any proposal flow. Returns { ok, err?, oldStart, eventId, textOk, niisOk, niisErr, niisNote }. */
async function executeReschedule(o, rec, newStartMs, contactDigits) {
  var booked = (rec && rec.booked) || {};
  var eventId = booked.id || "";
  var oldStartMs = booked.start ? Date.parse(booked.start) : 0;
  if (!eventId) return { ok: false, err: "no-event-id", oldStart: oldStartMs, eventId: "" };
  if (!newStartMs || isNaN(newStartMs)) return { ok: false, err: "bad-time", oldStart: oldStartMs, eventId: eventId };
  if (oldStartMs && newStartMs === oldStartMs) return { ok: false, err: "already-that-time", oldStart: oldStartMs, eventId: eventId };
  if (!validSlot(newStartMs)) return { ok: false, err: "invalid-slot", oldStart: oldStartMs, eventId: eventId };
  var cur = await gcalGetEvent(eventId);
  if (!cur.ok) return { ok: false, err: "get-event:" + cur.err, oldStart: oldStartMs, eventId: eventId };
  var ownStart = cur.startMs || oldStartMs;
  var ownEnd = cur.endMs || (ownStart + VISIT_MIN * 60000);
  var durMs = (ownEnd > ownStart) ? (ownEnd - ownStart) : VISIT_MIN * 60000;
  var xc = etClock(newStartMs);
  var winFrom = etMs(xc.y, xc.m, xc.d, 0, 0);
  var busy = await gcalBusy(winFrom, winFrom + 30 * 3600000);
  if (busy == null) return { ok: false, err: "calendar-unavailable", oldStart: ownStart, eventId: eventId };
  var candAddr = addrShort(o) + (o.zip ? " " + o.zip : "");
  var otherBusy = busyWithoutOwn(busy, ownStart, ownEnd, eventId);
  await prefetchTravel(candAddr, otherBusy);
  if (slotTravelConflicts(otherBusy, candAddr, newStartMs, newStartMs + durMs).length) {
    return { ok: false, err: "conflict", oldStart: ownStart, eventId: eventId };
  }
  var gr = await gcalReschedule(eventId, newStartMs, durMs);
  if (!gr.ok) return { ok: false, err: "calendar:" + gr.err, oldStart: ownStart, eventId: eventId };
  busyCache = null;
  var niisNote = "Appointment rescheduled from " + fmtDay(ownStart) + " " + fmtTime(ownStart) +
    " to " + fmtDay(newStartMs) + " " + fmtTime(newStartMs) + ". (Automated reschedule)";
  /* Event-keyed synthetic orders (self-booked customers with no NIIS order id)
   * have no NIIS appointment to update — skip setAppt/log entirely. */
  var hasNiisOrder = /^\d{5,}$/.test(String(o.id || ""));
  var niisRes = { ok: false, err: hasNiisOrder ? "skipped" : "no-order-id" };
  if (hasNiisOrder && canStart(14000)) {
    niisRes = await submitApptToNiis(o.id, newStartMs, niisNote);
    if (!niisRes.ok) {
      /* Audit trail + human visibility when setAppt could not be updated. */
      if (canStart(9000)) {
        var lr = await logAttempt(niisTab, o.id, niisNote + " [NIIS appointment form not updated - please correct manually]");
        niisTab = lr.tab || niisTab;
      } else {
        ST.pendingLog[o.id] = { date: ET.today, ts: new Date(NOW).toISOString(), note: niisNote };
      }
    }
  }
  var ownDigits = digitsOf(o.phone);
  var dest = digitsOf(contactDigits) || digitsOf(rec.contactPhone) || ownDigits;
  /* Open the customer's thread first: in the manual/Telegram paths the GV tab
   * may still be on the conversation list, where no message box exists. */
  var sr = { ok: false };
  if (dest) {
    var thR = await readThread(gvTab, dest);
    sr = (thR && thR.items && thR.items.length)
      ? await sendExistingThread(gvTab, dest, rescheduleConfirmText(o, newStartMs, ownStart), { kind: "reschedule-confirm", orderId: o.id, detail: "Rescheduled appointment confirmation" })
      : await sendNewThread(gvTab, dest, rescheduleConfirmText(o, newStartMs, ownStart), { kind: "reschedule-confirm", orderId: o.id, detail: "Rescheduled appointment confirmation" });
  }
  rec.booked = { id: eventId, start: isoEt(newStartMs) };
  rec.slots = [isoEt(newStartMs)];
  delete rec.rescheduleSlots;
  ST.replies[o.id] = rec;
  var prevSync = ST.selfBookedSync[eventId] || {};
  ST.selfBookedSync[eventId] = {
    status: niisRes.ok ? "synced" : "rescheduled-niis-failed",
    at: new Date(NOW).toISOString(), orderId: hasNiisOrder ? o.id : "", start: isoEt(newStartMs),
    mode: prevSync.mode || "reply", rescheduledFrom: ownStart ? isoEt(ownStart) : ""
  };
  delete ST.reminders[eventId];
  return {
    ok: true, oldStart: ownStart, eventId: eventId, start: newStartMs,
    textOk: !!(sr && sr.ok), niisOk: !!niisRes.ok, niisErr: niisRes.err || "", niisNote: niisNote
  };
}

/* Move a calendar inspection event that has no automation reply record —
 * typically a customer self-booking from the Google Calendar link ("Property
 * Inspections" events, which may carry no order id). Same validation as
 * executeReschedule (slot, busy + travel-drive conflicts excluding the event
 * itself). When a NIIS queue order matches the event (by order id, phone, or
 * address), NIIS is updated via setAppt and the reply record is created/fixed
 * exactly like a reply booking; with no match the calendar event still moves
 * and the customer is texted, but NIIS is left alone (caller reports that).
 * Returns the same shape as executeReschedule plus noOrder/matchedOrderId. */
async function executeCalendarEventReschedule(ev, matchedOrder, newStartMs, contactDigits) {
  var eventId = ev.eventId || "";
  var oldStartMs = ev.start || 0;
  if (!eventId) return { ok: false, err: "no-event-id", oldStart: oldStartMs, eventId: "" };
  if (!newStartMs || isNaN(newStartMs)) return { ok: false, err: "bad-time", oldStart: oldStartMs, eventId: eventId };
  if (oldStartMs && newStartMs === oldStartMs) return { ok: false, err: "already-that-time", oldStart: oldStartMs, eventId: eventId };
  if (!validSlot(newStartMs)) return { ok: false, err: "invalid-slot", oldStart: oldStartMs, eventId: eventId };
  var cur = await gcalGetEvent(eventId);
  if (!cur.ok) return { ok: false, err: "get-event:" + cur.err, oldStart: oldStartMs, eventId: eventId };
  var ownStart = cur.startMs || oldStartMs;
  var ownEnd = cur.endMs || (ownStart + VISIT_MIN * 60000);
  var durMs = (ownEnd > ownStart) ? (ownEnd - ownStart) : VISIT_MIN * 60000;
  var xc = etClock(newStartMs);
  var winFrom = etMs(xc.y, xc.m, xc.d, 0, 0);
  var busy = await gcalBusy(winFrom, winFrom + 30 * 3600000);
  if (busy == null) return { ok: false, err: "calendar-unavailable", oldStart: ownStart, eventId: eventId };
  var evAddr = String(ev.address || ev.location || "").trim();
  var candAddr = evAddr || (matchedOrder ? (addrShort(matchedOrder) + (matchedOrder.zip ? " " + matchedOrder.zip : "")) : "");
  var otherBusy = busyWithoutOwn(busy, ownStart, ownEnd, eventId);
  await prefetchTravel(candAddr, otherBusy);
  if (slotTravelConflicts(otherBusy, candAddr, newStartMs, newStartMs + durMs).length) {
    return { ok: false, err: "conflict", oldStart: ownStart, eventId: eventId };
  }
  var gr = await gcalReschedule(eventId, newStartMs, durMs);
  if (!gr.ok) return { ok: false, err: "calendar:" + gr.err, oldStart: ownStart, eventId: eventId };
  busyCache = null;
  var hasOrder = !!(matchedOrder && matchedOrder.id);
  var niisNote = "Appointment rescheduled from " + fmtDay(ownStart) + " " + fmtTime(ownStart) +
    " to " + fmtDay(newStartMs) + " " + fmtTime(newStartMs) + ". (Automated reschedule)";
  var niisRes = { ok: false, err: hasOrder ? "skipped" : "no-order-id" };
  if (hasOrder && canStart(14000)) {
    niisRes = await submitApptToNiis(matchedOrder.id, newStartMs, niisNote);
    if (!niisRes.ok && canStart(9000)) {
      var lr = await logAttempt(niisTab, matchedOrder.id, niisNote + " [NIIS appointment form not updated - please correct manually]");
      niisTab = lr.tab || niisTab;
    }
  }
  var dest = digitsOf(contactDigits) || digitsOf(ev.phone) || (matchedOrder ? digitsOf(matchedOrder.phone) : "");
  var textOrder = matchedOrder || { id: ev.orderId || "", phone: ev.phone || "", address: evAddr, city: "", zip: "" };
  var sr = { ok: false };
  if (dest) {
    var thR = await readThread(gvTab, dest);
    sr = (thR && thR.items && thR.items.length)
      ? await sendExistingThread(gvTab, dest, rescheduleConfirmText(textOrder, newStartMs, ownStart), { kind: "reschedule-confirm", orderId: textOrder.id || "", detail: "Rescheduled appointment confirmation" })
      : await sendNewThread(gvTab, dest, rescheduleConfirmText(textOrder, newStartMs, ownStart), { kind: "reschedule-confirm", orderId: textOrder.id || "", detail: "Rescheduled appointment confirmation" });
  }
  if (hasOrder) {
    var rec = ST.replies[matchedOrder.id] || {};
    rec.booked = { id: eventId, start: isoEt(newStartMs) };
    rec.slots = [isoEt(newStartMs)];
    delete rec.rescheduleSlots;
    if (!digitsOf(rec.contactPhone) && digitsOf(ev.phone)) rec.contactPhone = digitsOf(ev.phone);
    rec.action = "rescheduled";
    rec.at = new Date(NOW).toISOString();
    rec.textOk = !!(sr && sr.ok); rec.niisOk = !!niisRes.ok; rec.niisErr = niisRes.err || "";
    ST.replies[matchedOrder.id] = rec;
    ST.selfBookedSync[eventId] = {
      status: niisRes.ok ? "synced" : "rescheduled-niis-failed",
      at: new Date(NOW).toISOString(), orderId: matchedOrder.id, start: isoEt(newStartMs),
      mode: ev.selfBooked ? "self-booked" : "reply", rescheduledFrom: ownStart ? isoEt(ownStart) : ""
    };
  } else {
    ST.selfBookedSync[eventId] = {
      status: "rescheduled-no-order", at: new Date(NOW).toISOString(), orderId: ev.orderId || "",
      start: isoEt(newStartMs), mode: "web-event", rescheduledFrom: ownStart ? isoEt(ownStart) : ""
    };
  }
  delete ST.reminders[eventId];
  return {
    ok: true, oldStart: ownStart, eventId: eventId, start: newStartMs,
    textOk: !!(sr && sr.ok), niisOk: hasOrder && !!niisRes.ok, niisErr: niisRes.err || "",
    niisNote: niisNote, noOrder: !hasOrder, matchedOrderId: hasOrder ? matchedOrder.id : ""
  };
}

async function readRecordLog(niisTab, id) {
  await nav(niisTab, NIIS_BASE + "/recordlog/index.cfm?id=" + id + "&appt=0");
  await w(niisTab, 1300);
  var txt = "";
  try { txt = await ev(niisTab, "document.body.innerText"); } catch (e) { return { ok: false }; }
  var rows = [];
  var re = /(\d{2}\/\d{2}\/\d{4}\s+\d{1,2}:\d{2}\s*[AP]M)\s+([^\t\n]+?)\s+\((\d+)\)/g;
  var m;
  while ((m = re.exec(txt)) !== null) {
    rows.push({ date: m[1], user: m[2].trim(), code: parseInt(m[3], 10) });
  }
  var codes = rows.map(function (r) { return r.code; });
  var total106 = 0, last63 = -1, i;
  for (i = 0; i < codes.length; i++) {
    if (codes[i] === 106) total106++;
    if (codes[i] === 63) last63 = i;
  }
  var after63 = 0;
  if (last63 >= 0) {
    for (i = last63 + 1; i < codes.length; i++) if (codes[i] === 106) after63++;
  }
  return {
    ok: rows.length > 0,
    total106: total106,
    after63: last63 < 0 ? total106 : after63,
    last63: last63 < 0 ? null : rows[last63].date
  };
}

async function closeOrder(niisTab, id, commentText) {
  await nav(niisTab, NIIS_BASE + "/forms/index.cfm?pk=" + id);
  await w(niisTab, 2600);
  var fr = await tools.browser.frames({ tabID: niisTab });
  var frames = fr.frames || [];
  var main = null, cm = null;
  for (var i = 0; i < frames.length; i++) {
    if (frames[i].name === "main") main = frames[i];
    if (frames[i].name === "comments") cm = frames[i];
  }
  if (!main) return { ok: false, err: "no-main-frame" };
  var comment = commentText || "Unable to schedule after 3+ contact attempts (text messages sent, no response). Closing out per client policy.";
  if (cm) {
    try { await evF(niisTab, cm.id, "(" + p_setComment.toString() + ")(" + JSON.stringify(comment) + ")"); } catch (e) {}
  }
  try {
    await evF(niisTab, main.id, "(" + p_setClose.toString() + ")(" + JSON.stringify(ET.mmddyyyy) + ")");
  } catch (e) {}
  await w(niisTab, 900);
  var seen = await acceptDialogs(niisTab, 3);
  var url = "";
  try { url = await ev(niisTab, "location.href"); } catch (e) {}
  return { ok: /inspector\.cfm/i.test(String(url)), url: String(url).slice(-40), dialogs: seen };
}

/* Comment used when a customer cancels / refuses to schedule (dead end). */
function insuredStatesComment(raw) {
  return 'Insured states, "' + String(raw || "").replace(/"/g, "'").replace(/\s+/g, " ").trim().slice(0, 300) + '"';
}

/* One-line actionable commands appended to manual-intervention alerts. */
function manualSolutionOptions(id, rec) {
  var opts = ["/reply " + id + " <message>", "/defer " + id + " YYYY-MM-DD"];
  if (rec && rec.booked) opts.push("/reschedule " + id + " <date time>");
  opts.push("/close " + id);
  opts.push("/resolve " + id);
  return opts.join(" | ");
}

function textReplyOption(id) {
  return id ? " | Reply to execute: /reply " + id + " <message>" : "";
}

/* Close out a dead-end reply in NIIS with an Insured states comment. Queues the
 * close for a later run if the current run lacks budget for the ~4s form. */
async function closeDeadEndOrder(o, raw) {
  var comment = insuredStatesComment(raw);
  if (DRY) return { ok: true, dry: true };
  if (!canStart(17000)) {
    ST.pendingClose[o.id] = { comment: comment, ts: new Date(NOW).toISOString(), raw: String(raw || "").slice(0, 300) };
    return { ok: false, queued: true };
  }
  var cr = await closeOrder(niisTab, o.id, comment);
  if (cr.ok) {
    ST.closed[o.id] = { date: ET.today, ts: new Date(NOW).toISOString(), url: cr.url || "", reason: "deadend" };
    STATS.closed.push(o.id);
    return { ok: true, url: cr.url || "" };
  }
  ST.pendingClose[o.id] = { comment: comment, ts: new Date(NOW).toISOString(), raw: String(raw || "").slice(0, 300) };
  STATS.errors.push(o.id + ":close:" + (cr.err || "?"));
  return { ok: false, err: cr.err || "close-failed" };
}

async function readThread(gvTab, digits) {
  await nav(gvTab, "https://voice.google.com/u/0/messages?itemId=t.%2B1" + digits);
  await w(gvTab, 3200);
  var th = await ev(gvTab, "(" + p_readThread.toString() + ")()");
  return th && th.items ? th : { n: 0, items: [] };
}

var threadCache = {};
async function readThreadCached(gvTab, digits) {
  if (!Object.prototype.hasOwnProperty.call(threadCache, digits)) {
    threadCache[digits] = await readThread(gvTab, digits);
  }
  return threadCache[digits];
}

function latestInbound(th) {
  var lastOut = -1, i;
  for (i = 0; i < th.items.length; i++) if (th.items[i].fromMe) lastOut = i;
  var inbound = false;
  for (i = lastOut + 1; i < th.items.length; i++) {
    if (!th.items[i].fromMe) { inbound = true; break; }
  }
  return { lastOut: lastOut, inbound: inbound };
}

/* Extract phone numbers from free text (formats like 216-555-1212,
 * (216) 555 1212, 2165551212, +1 216 555 1212). */
function extractPhoneNumbers(text) {
  var s = String(text || "");
  var re = /(?:\+?1[\s.-]?)?\(?(\d{3})\)?[\s.-]?(\d{3})[\s.-]?(\d{4})\b/g;
  var out = [];
  var m;
  while ((m = re.exec(s)) !== null) {
    var before = m.index > 0 ? s.charAt(m.index - 1) : "";
    if (/\d/.test(before)) continue;
    var d = m[1] + m[2] + m[3];
    if (/^(\d)\1{9}$/.test(d)) continue;
    out.push({ digits: d, index: m.index, raw: m[0] });
  }
  return out;
}

/* Most recent alternate number the customer mentioned in an inbound message
 * (e.g. "contact my property manager at 216-555-1234"). Scans newest first. */
function findAltNumber(items, ownDigits) {
  for (var i = (items || []).length - 1; i >= 0; i--) {
    if (items[i].fromMe) continue;
    var nums = extractPhoneNumbers(items[i].text || "");
    for (var k = nums.length - 1; k >= 0; k--) {
      if (nums[k].digits !== ownDigits) return nums[k].digits;
    }
  }
  return "";
}

/* Extract e-mail addresses from free text (e.g., "keary@pmirem.com", "trevorleavitt08@gmail.com"). */
function extractEmails(text) {
  var s = String(text || "");
  var re = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
  var out = [];
  var m;
  while ((m = re.exec(s)) !== null) {
    out.push(m[0].trim());
  }
  return out;
}

/* Most recent e-mail the customer mentioned in an inbound message
 * (e.g. "you can email my property manager at joe@pmco.com"). Scans newest
 * first and skips our own outreach addresses. */
function findAltEmail(items, skipAddrs) {
  var skip = String(skipAddrs || "").toLowerCase().split(/[\s,;]+/).filter(Boolean);
  for (var i = (items || []).length - 1; i >= 0; i--) {
    if (items[i].fromMe) continue;
    var ems = extractEmails(items[i].text || "");
    for (var k = ems.length - 1; k >= 0; k--) {
      var e = ems[k].toLowerCase();
      if (skip.indexOf(e) === -1) return ems[k];
    }
  }
  return "";
}

/* Send to an alternate contact number: open/read its thread first, then send
 * into that thread (or start a new one if there is no thread yet). */
async function sendToContact(gvTab, digits, message, alreadyOnThread, meta) {
  if (alreadyOnThread) return await sendExistingThread(gvTab, digits, message, meta);
  var th = await readThread(gvTab, digits);
  if (th && th.items && th.items.length) return await sendExistingThread(gvTab, digits, message, meta);
  return await sendNewThread(gvTab, digits, message, meta);
}
var gmailTok = null;

async function gmailToken() {
  if (!EMAIL_GMAIL_CLIENT_ID || !EMAIL_GMAIL_CLIENT_SECRET || !EMAIL_GMAIL_REFRESH) return null;
  if (gmailTok) return gmailTok;
  for (var attempt = 0; attempt < 3; attempt++) {
    try {
      var r = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formBody({ client_id: EMAIL_GMAIL_CLIENT_ID, client_secret: EMAIL_GMAIL_CLIENT_SECRET, refresh_token: EMAIL_GMAIL_REFRESH, grant_type: "refresh_token" }),
        signal: reqSignal(15000)
      });
      var j = await r.json();
      if (r.ok && j.access_token) { gmailTok = j.access_token; return gmailTok; }
      var err = j.error || r.status;
      if (attempt === 2) STATS.errors.push("gmail-auth:" + err);
    } catch (e) {
      if (attempt === 2) STATS.errors.push("gmail-auth:" + String(e && e.message ? e.message : e).slice(0, 40));
    }
    if (attempt < 2) await sleep(2000 + attempt * 1500);
  }
  return null;
}

async function sendEmail(to, subject, text) {
  try {
    var tok = await gmailToken();
    if (!tok) return false;
    var r = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
      method: "POST",
      headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" },
      body: JSON.stringify({
        raw: Buffer.from([
          "From: " + EMAIL_FROM,
          "To: " + to,
          "Subject: " + subject,
          "MIME-Version: 1.0",
          "Content-Type: text/plain; charset=UTF-8",
          "",
          String(text || "")
        ].join("\r\n")).toString("base64url")
      }),
      signal: reqSignal(15000)
    });
    if (!r.ok) {
      var detail = "";
      try { detail = (await r.text()).slice(0, 120); } catch (e2) {}
      STATS.errors.push("gmail-send:" + r.status + (detail ? " " + detail : ""));
      return false;
    }
    return true;
  } catch (e) {
    STATS.errors.push("gmail-send:" + (e && e.message ? e.message : e).slice(0, 40));
    return false;
  }
}

async function sendSchedulingEmail(o, email) {
  if (!email) return false;
  if (!EMAIL_GMAIL_CLIENT_ID || !EMAIL_GMAIL_CLIENT_SECRET || !EMAIL_GMAIL_REFRESH) return false;
  if (ST.emailsSent[o.id]) return true;
  var subject = "NIIS Scheduling - County Booking";
  var addr = o.location || [o.address, o.city].filter(Boolean).join(", ") || "your property";
  var when = o.start ? "  Date: " + fmtDay(o.start) + "\n  Time: " + fmtTime(o.start) + "\n" : "";
  var body = `You have a NIIS scheduling appointment:
${when}  Location: ${addr}
  Book here: ${LINKS.summit}

  Reply to this email to defer, reschedule, or cancel.`;
  var sent = await sendEmail(email, subject, body);
  if (sent) recordSent({ type: "email", kind: "cold-email", orderId: o.id, to: email, detail: "Scheduling email", body: subject });
  return sent;
}


/* ---------- Google Calendar + customer reply handling ---------- */

var DOW_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
var MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
var DAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
var MONTH_INDEX = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function monthIndex(s) { return MONTH_INDEX[String(s || "").slice(0, 3).toLowerCase()] || 0; }

/* Build an instant from Eastern wall-clock parts. */
function etMs(y, mo, d, hh, mi) {
  var guess = Date.UTC(y, mo - 1, d, hh, mi);
  return guess - easternOffsetHours(guess) * 3600000;
}

function etClock(ms) {
  var off = easternOffsetHours(ms);
  var d = new Date(ms + off * 3600000);
  return {
    y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(),
    hh: d.getUTCHours(), mi: d.getUTCMinutes(), dow: d.getUTCDay()
  };
}

function isoEt(ms) {
  var c = etClock(ms);
  var off = easternOffsetHours(ms);
  var abs = Math.abs(off);
  return c.y + "-" + pad2(c.m) + "-" + pad2(c.d) + "T" + pad2(c.hh) + ":" + pad2(c.mi) +
    ":00" + (off < 0 ? "-" : "+") + pad2(abs) + ":00";
}

function fmtDay(ms) { var c = etClock(ms); return DOW_SHORT[c.dow] + ", " + MONTH_SHORT[c.m - 1] + " " + c.d; }
function fmtTime(ms) {
  var c = etClock(ms);
  var h = c.hh % 12; if (h === 0) h = 12;
  return h + ":" + pad2(c.mi) + " " + (c.hh < 12 ? "AM" : "PM");
}
function addrShort(o) { return String(o.address || "").trim() + (o.city ? ", " + String(o.city).trim() : ""); }
/* Normalize an address for same-address clustering (case-insensitive, punctuation
 * stripped, whitespace collapsed). Used to group orders at the same property so
 * they can be scheduled at similar times. */
function normAddrForCluster(addr) {
  return String(addr || "").toUpperCase()
    .replace(/[^A-Z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
function fmtPhone(p) {
  var d = digitsOf(p);
  return d ? "(" + d.slice(0, 3) + ") " + d.slice(3, 6) + "-" + d.slice(6) : String(p || "").trim();
}
/* Compact order context for the Trevor/Matt attention texts: order id,
 * property address, and phone (reply/alternate number first, with the order
 * phone appended when they differ). Callers append the customer's message. */
function orderAlertContext(o, phone) {
  var parts = ["Order " + o.id];
  var addr = addrShort(o);
  if (addr) parts.push(addr);
  var contact = digitsOf(phone) || digitsOf(o.phone);
  var main = digitsOf(o.phone);
  if (contact) {
    parts.push("Phone " + fmtPhone(contact) + ((main && contact !== main) ? " (order phone " + fmtPhone(main) + ")" : ""));
  }
  return parts.join(" | ");
}
function alertMessageText(raw) {
  return String(raw || "").replace(/\s+/g, " ").trim().slice(0, 180);
}

/* A message's metadata date ("December 14 2026, 11:00 AM"). */
function fullDateMs(full) {
  var m = String(full || "").match(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})\s+(\d{4})/);
  if (!m) return 0;
  return etMs(parseInt(m[3], 10), monthIndex(m[1]), parseInt(m[2], 10), 0, 0);
}
function isTodayEt(ms) {
  if (!ms) return false;
  var c = etClock(ms);
  return c.y === ET.y && c.m === ET.m && c.d === ET.d;
}

function formBody(obj) {
  var parts = [];
  Object.keys(obj).forEach(function (k) { parts.push(encodeURIComponent(k) + "=" + encodeURIComponent(obj[k])); });
  return parts.join("&");
}

function reqSignal(ms) {
  try {
    if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) return AbortSignal.timeout(ms || 15000);
  } catch (e) {}
  return undefined;
}

var gcalTok = null;
var busyCache = null;

async function gcalToken() {
  if (gcalTok) return gcalTok;
  if (!GCAL.clientId || !GCAL.secret || !GCAL.refresh) return null;
  for (var attempt = 0; attempt < 3; attempt++) {
    try {
      var r = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formBody({ client_id: GCAL.clientId, client_secret: GCAL.secret, refresh_token: GCAL.refresh, grant_type: "refresh_token" }),
        signal: reqSignal(15000)
      });
      var j = await r.json();
      if (r.ok && j.access_token) { gcalTok = j.access_token; return gcalTok; }
      var err = j.error || r.status;
      if (attempt === 2) STATS.errors.push("calendar-auth:" + err);
    } catch (e) {
      if (attempt === 2) STATS.errors.push("calendar-auth:" + String(e && e.message ? e.message : e).slice(0, 40));
    }
    if (attempt < 2) await sleep(2000 + attempt * 1500);
  }
  return null;
}

/* Busy intervals for [fromMs, toMs], cached for the run. */
async function gcalBusy(fromMs, toMs) {
  if (busyCache && busyCache.from <= fromMs && busyCache.to >= toMs) return busyCache.busy;
  var tok = await gcalToken();
  if (!tok) return null;
  try {
    var r = await fetch("https://www.googleapis.com/calendar/v3/calendars/" + encodeURIComponent(GCAL.calendar) +
      "/events?singleEvents=true&orderBy=startTime&maxResults=250&fields=" +
      encodeURIComponent("items(id,summary,location,description,start,end,status,transparency)") +
      "&timeMin=" + encodeURIComponent(isoEt(fromMs)) +
      "&timeMax=" + encodeURIComponent(isoEt(toMs)), {
        headers: { Authorization: "Bearer " + tok },
        signal: reqSignal()
      });
    var j = await r.json();
    if (!r.ok) { STATS.errors.push("calendar-busy:" + ((j.error && j.error.status) || r.status)); return null; }
    var busy = [];
    var parsePt = function (pt, isEnd) {
      if (!pt) return NaN;
      if (pt.dateTime) return Date.parse(pt.dateTime);
      if (pt.date) {
        var m = String(pt.date).match(/^(\d{4})-(\d{2})-(\d{2})/);
        if (!m) return NaN;
        var ms = etMs(parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10), 0, 0);
        return isEnd ? ms : ms;
      }
      return NaN;
    };
    (j.items || []).forEach(function (it) {
      if (!it || it.status === "cancelled" || it.transparency === "transparent") return;
      var s = parsePt(it.start, false), e = parsePt(it.end, true);
      if (isNaN(s) || isNaN(e) || e <= s) return;
      var allDay = !!(it.start && it.start.date && !it.start.dateTime);
      busy.push({
        start: it.start.dateTime || it.start.date,
        end: it.end.dateTime || it.end.date,
        startMs: s, endMs: e, allDay: allDay,
        eventId: it.id || "", summary: it.summary || "",
        location: String(it.location || "").trim()
      });
    });
    busyCache = { from: fromMs, to: toMs, busy: busy };
    return busy;
  } catch (e) {
    STATS.errors.push("calendar-busy:" + String(e && e.message ? e.message : e).slice(0, 40));
    return null;
  }
}

async function gcalBook(o, startMs, contactDigits, sourceNote) {
  var tok = await gcalToken();
  if (!tok) return { ok: false, err: "auth" };
  var endMs = startMs + VISIT_MIN * 60000;
  var loc = addrShort(o) + (o.zip ? " " + o.zip : "");
  var eventPhone = digitsOf(contactDigits) || digitsOf(o.phone);
  var how = sourceNote || "the customer's text reply by the NIIS automation";
  var body = {
    summary: "USAA Inspection - " + (o.address || o.id),
    location: loc,
    description: "Order " + o.id + ". Booked from " + how + ". Phone " + eventPhone + ".",
    start: { dateTime: isoEt(startMs), timeZone: "America/New_York" },
    end: { dateTime: isoEt(endMs), timeZone: "America/New_York" }
  };
  try {
    var r = await fetch("https://www.googleapis.com/calendar/v3/calendars/" + encodeURIComponent(GCAL.calendar) +
      "/events?sendUpdates=none", {
      method: "POST",
      headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: reqSignal()
    });
    var j = await r.json();
    if (!r.ok) return { ok: false, err: (j.error && j.error.message) || ("http " + r.status) };
    return { ok: true, id: j.id };
  } catch (e) {
    return { ok: false, err: String(e && e.message ? e.message : e).slice(0, 60) };
  }
}

async function gcalGetEvent(eventId) {
  var tok = await gcalToken();
  if (!tok) return { ok: false, err: "auth" };
  try {
    var r = await fetch("https://www.googleapis.com/calendar/v3/calendars/" + encodeURIComponent(GCAL.calendar) +
      "/events/" + encodeURIComponent(eventId), {
        headers: { Authorization: "Bearer " + tok },
        signal: reqSignal()
      });
    var j = await r.json();
    if (!r.ok) return { ok: false, err: (j.error && j.error.message) || ("http " + r.status) };
    var sMs = j.start ? Date.parse(j.start.dateTime || j.start.date || "") : NaN;
    var eMs = j.end ? Date.parse(j.end.dateTime || j.end.date || "") : NaN;
    return { ok: true, id: j.id, startMs: sMs, endMs: eMs };
  } catch (e) {
    return { ok: false, err: String(e && e.message ? e.message : e).slice(0, 60) };
  }
}

/* Move an existing calendar event to newStartMs, preserving its duration.
 * PATCH only touches start/end, leaving summary/location/description intact. */
async function gcalReschedule(eventId, newStartMs, durationMs) {
  var tok = await gcalToken();
  if (!tok) return { ok: false, err: "auth" };
  var dur = durationMs;
  if (!dur) {
    var cur = await gcalGetEvent(eventId);
    if (!cur.ok) return cur;
    dur = (cur.endMs > cur.startMs) ? (cur.endMs - cur.startMs) : VISIT_MIN * 60000;
  }
  var endMs = newStartMs + dur;
  try {
    var r = await fetch("https://www.googleapis.com/calendar/v3/calendars/" + encodeURIComponent(GCAL.calendar) +
      "/events/" + encodeURIComponent(eventId) + "?sendUpdates=none", {
        method: "PATCH",
        headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" },
        body: JSON.stringify({
          start: { dateTime: isoEt(newStartMs), timeZone: "America/New_York" },
          end: { dateTime: isoEt(endMs), timeZone: "America/New_York" }
        }),
        signal: reqSignal()
      });
    var j = await r.json();
    if (!r.ok) return { ok: false, err: (j.error && j.error.message) || ("http " + r.status) };
    return { ok: true, id: j.id || eventId, startMs: newStartMs, endMs: endMs };
  } catch (e) {
    return { ok: false, err: String(e && e.message ? e.message : e).slice(0, 60) };
  }
}

/* Orders that already have a booking on the calendar (used by the cold job so
 * it never re-texts a customer whose reply job booked them). */
var bookedIdsCache = null;
async function gcalBookedIds() {
  if (bookedIdsCache) return bookedIdsCache;
  var tok = await gcalToken();
  if (!tok) return null;
  try {
    var r = await fetch("https://www.googleapis.com/calendar/v3/calendars/" + encodeURIComponent(GCAL.calendar) +
      "/events?singleEvents=true&maxResults=250&fields=" +
      encodeURIComponent("items(id,summary,location,description,start,end,status)") +
      "&timeMin=" + encodeURIComponent(isoEt(NOW - 86400000)) +
      "&timeMax=" + encodeURIComponent(isoEt(NOW + 120 * 86400000)), {
      headers: { Authorization: "Bearer " + tok },
      signal: reqSignal()
    });
    var j = await r.json();
    if (!r.ok) return null;
    var ids = {};
    (j.items || []).forEach(function (it) {
      if (it.status === "cancelled") return;
      var m = String(it.description || "").match(/\bOrder\s+(\d{5,})/i);
      if (m) ids[m[1]] = true;
      var ev = parseInspectionEvent(it);
      if (ev) {
        if (ev.orderId) ids[ev.orderId] = true;
        if (ev.phone) ids[digitsOf(ev.phone)] = true;
      }
    });
    bookedIdsCache = ids;
    return ids;
  } catch (e) {
    return null;
  }
}

/* Parse an inspection calendar event into { orderId, phone, location }. Handles
 * both automation bookings (summary "USAA Inspection - <address>", location =
 * address, description "Order <id> ... Phone <digits>") and self-bookings from
 * the Google appointment links ("Akron/Cleveland Property Inspections (Name)",
 * description lines: Booked by / name / email / phone / Property address / addr). */
function parseInspectionEvent(it) {
  if (!it || it.status === "cancelled") return null;
  var sm = String(it.summary || "");
  if (!(/\bUSAA\b|Property Inspections?\b/i.test(sm))) return null;
  var descRaw = String(it.description || "");
  var lines = descRaw.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " ")
    .split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
  var phone = "";
  var email = "";
  for (var i = 0; i < lines.length; i++) {
    var pl = lines[i].match(/\bPhone\b\s*:?\s*(?:\+?1[\s.-]?)?\(?(\d{3})\)?[\s.-]?(\d{3})[\s.-]?(\d{4})\b/i);
    if (pl) { phone = pl[1] + pl[2] + pl[3]; break; }
  }
  if (!phone) {
    for (var k = 0; k < lines.length; k++) {
      var el = lines[k].match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
      if (el && !email) email = el[0];
      if (/@/.test(lines[k])) continue; /* skip email lines */
      var dl = lines[k].replace(/\D/g, "");
      if (dl.length === 11 && dl.charAt(0) === "1") dl = dl.slice(1);
      if (dl.length === 10 && /^[+()\d\s.\-]+$/.test(lines[k]) && !/Property|address/i.test(lines[k])) {
        phone = dl; break;
      }
    }
  }
  if (!phone) {
    var gm = descRaw.replace(/<[^>]+>/g, " ").replace(/<br\s*\/?>/gi, "\n")
      .match(/(?:^|[^\d@])(?:\+?1[\s.-]?)?\(?(\d{3})\)?[\s.-]?(\d{3})[\s.-]?(\d{4})\b/);
    if (gm) phone = gm[1] + gm[2] + gm[3];
  }
  if (!email) {
    var em = descRaw.replace(/<[^>]+>/g, " ").match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    if (em) email = em[0];
  }
  var addr = "";
  for (var a = 0; a < lines.length; a++) {
    var am = lines[a].match(/^Property address\b\s*:?\s*(.*)$/i);
    if (am) {
      if (am[1]) addr = am[1].trim();
      else if (lines[a + 1]) addr = lines[a + 1].trim();
      break;
    }
  }
  var om = descRaw.replace(/<[^>]+>/g, " ").match(/\bOrder\s+(\d{5,})/i);
  var loc = String(it.location || "").trim() || addr;
  var st = it.start && (it.start.dateTime || it.start.date);
  var ms = st ? Date.parse(st) : NaN;
  if (!it.id || isNaN(ms) || !phone) return null;
  return {
    eventId: it.id,
    orderId: om ? om[1] : "",
    phone: phone,
    email: email || "",
    start: ms,
    location: loc,
    address: addr,
    summary: sm
  };
}

function normAddr(s) {
  return String(s || "").toUpperCase().replace(/[^A-Z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
}

function bookedOnCalendar(bookedIds, id, phone) {
  if (!bookedIds) return false;
  if (id && bookedIds[id]) return true;
  var d = digitsOf(phone);
  return !!(d && bookedIds[d]);
}

/* Calendar-link self-bookings and automation reply-bookings that should be
 * mirrored into NIIS's appointment form. Only inspection events with a usable
 * phone/order id are considered; plain-calendar events are ignored. */
var _gcalEvsTried = false;
var _gcalEvsCache = null;
async function gcalSyncableEvents() {
  if (_gcalEvsTried) return _gcalEvsCache;
  _gcalEvsTried = true;
  var tok = await gcalToken();
  if (!tok) return null;
  try {
    var r = await fetch("https://www.googleapis.com/calendar/v3/calendars/" + encodeURIComponent(GCAL.calendar) +
      "/events?singleEvents=true&orderBy=startTime&maxResults=250&fields=" +
      encodeURIComponent("items(id,summary,location,description,start,end,status)") +
      "&timeMin=" + encodeURIComponent(isoEt(NOW - 12 * 3600000)) +
      "&timeMax=" + encodeURIComponent(isoEt(NOW + 90 * 86400000)), {
        headers: { Authorization: "Bearer " + tok },
        signal: reqSignal()
      });
    var j = await r.json();
    if (!r.ok) {
      STATS.errors.push("calendar-sync:list:" + ((j.error && j.error.status) || r.status));
      return null;
    }
    var out = [];
    (j.items || []).forEach(function (it) {
      var ev = parseInspectionEvent(it);
      if (!ev) return;
      var selfBooked = /\bProperty Inspections?\b/i.test(ev.summary) && !/^USAA Inspection/i.test(ev.summary) && !ev.orderId;
      var replyBooked = /^USAA Inspection/i.test(ev.summary) && !!ev.orderId;
      if (!selfBooked && !replyBooked) return;
      ev.selfBooked = selfBooked;
      var nm = ev.summary.match(/\(([^)]+)\)/);
      ev.name = nm ? nm[1].trim() : "";
      out.push(ev);
    });
    _gcalEvsCache = out;
    return out;
  } catch (e) {
    STATS.errors.push("calendar-sync:list:" + String(e && e.message ? e.message : e).slice(0, 40));
    return null;
  }
}

function matchOrderForEvent(ev, queue) {
  if (ev.orderId) {
    for (var i = 0; i < queue.length; i++) if (queue[i].id === ev.orderId) { if (ev.email) queue[i].email = queue[i].email || ev.email; return queue[i]; }
    return null;
  }
  var ep = digitsOf(ev.phone);
  if (ep) {
    for (var a = 0; a < queue.length; a++) {
      var o = queue[a];
      if (digitsOf(o.phone) === ep) { if (ev.email) o.email = o.email || ev.email; return o; }
      var rec = ST.replies[o.id];
      if (rec && digitsOf(rec.contactPhone) === ep) { if (ev.email) o.email = o.email || ev.email; return o; }
    }
  }
  /* Fall back to street address: the calendar form's "Property address" often
   * includes a different mailing city than NIIS uses, so compare the queue's
   * street-only address against the start of the calendar address. */
  var ea = normAddr(ev.address || ev.location);
  if (ea) {
    for (var b = 0; b < queue.length; b++) {
      var q = queue[b];
      var oa = normAddr(q.address);
      if (!oa || oa.length < 5) continue;
      if (ea === oa || ea.indexOf(oa + " ") === 0 || oa.indexOf(ea + " ") === 0) { if (ev.email) q.email = q.email || ev.email; return q; }
    }
  }
  return null;
}

/* Mirror upcoming calendar inspection appointments into NIIS via setAppt.cfm.
 * State is keyed by calendar event id so each booking is entered once; failed
 * attempts cool down for 20 minutes and retry on a later run. Self-booked link
 * events (no order id) are matched to the unscheduled queue by phone/address. */
async function syncCalendarAppointmentsToNiis(queue) {
  if (DRY || ST.paused) return;
  /* Heavy calendar sync does not need to run on every 2s reply tick; keep it
   * to once every 2 minutes so an API slowdown cannot stall reply handling. */
  if (ST.calendarSyncAt && (NOW - ST.calendarSyncAt) < 2 * 60000) return;
  ST.calendarSyncAt = NOW;
  var evs = await gcalSyncableEvents();
  if (!evs || !evs.length) return;
  var maxSync = 2;
  var syncedCount = 0;
  var handledOrders = {};
  for (var i = 0; i < evs.length; i++) {
    var cev = evs[i];
    var prev = ST.selfBookedSync[cev.eventId];
    if (prev && prev.status !== "error") {
      /* Re-check an out-of-horizon event once it falls inside the 14-day window. */
      if (!(prev.status === "out-of-horizon" && cev.start <= bookingHorizonEndMs())) continue;
    }
    if (prev && prev.status === "error") {
      var pat = prev.at ? Date.parse(prev.at) : 0;
      if (pat && (NOW - pat) < 20 * 60000) continue;
    }
    var order = matchOrderForEvent(cev, queue);
    if (!order) {
      ST.selfBookedSync[cev.eventId] = {
        status: "not-in-queue", at: new Date(NOW).toISOString(), orderId: cev.orderId || "",
        start: isoEt(cev.start), checkedDate: ET.today
      };
      continue;
    }
    /* Never book/mirror an appointment more than 14 days ahead. Link bookings
     * beyond the horizon (e.g. an old Google appointment-schedule window) are
     * left out of NIIS and flagged for remediation. Once the event comes
     * inside the 14-day window it is re-evaluated normally. */
    if (cev.start > bookingHorizonEndMs()) {
      var wasOut = prev && prev.status === "out-of-horizon" && prev.start === isoEt(cev.start);
      ST.selfBookedSync[cev.eventId] = {
        status: "out-of-horizon", at: new Date(NOW).toISOString(), orderId: order.id,
        start: isoEt(cev.start), checkedDate: ET.today
      };
      if (!wasOut) STATS.selfBookedOutOfHorizon.push(order.id + " -> " + fmtDay(cev.start) + " " + fmtTime(cev.start));
      continue;
    }
    var c = etClock(cev.start);
    var isToday = c.y === ET.y && c.m === ET.m && c.d === ET.d;
    if (cev.start <= NOW || isToday) {
      ST.selfBookedSync[cev.eventId] = {
        status: isToday && cev.start > NOW ? "same-day-manual" : "past",
        at: new Date(NOW).toISOString(), orderId: order.id, start: isoEt(cev.start), checkedDate: ET.today
      };
      if (isToday && cev.start > NOW) {
        STATS.selfBookedManual.push(order.id + " at " + fmtTime(cev.start));
      }
      continue;
    }
    if (handledOrders[order.id]) {
      ST.selfBookedSync[cev.eventId] = {
        status: "duplicate-order", at: new Date(NOW).toISOString(), orderId: order.id,
        start: isoEt(cev.start), checkedDate: ET.today
      };
      continue;
    }
    if (syncedCount >= maxSync || !canStart(14000)) break;
    var ec = etClock(cev.start);
    var dateStr = pad2(ec.m) + "/" + pad2(ec.d) + "/" + ec.y;
    var hh12 = ec.hh % 12; if (hh12 === 0) hh12 = 12;
    var timeStr = hh12 + ":" + pad2(ec.mi);
    var ampm = ec.hh < 12 ? "AM" : "PM";
    var note = cev.selfBooked
      ? "Customer self-scheduled via Google Calendar link (" + (cev.name || order.id) + ")."
      : "Customer scheduled via text reply (NIIS automation).";
    await nav(niisTab, NIIS_BASE + "/calendar/setAppt.cfm?oid=" + order.id);
    var formReady = false;
    for (var fr = 0; fr < 6; fr++) {
      await w(niisTab, 500);
      try { formReady = !!(await ev(niisTab, "!!document.getElementById('form1')")); } catch (e) { formReady = false; }
      if (formReady) break;
    }
    if (!formReady) {
      STATS.errors.push("calendar-sync:" + order.id + ":no-form");
      ST.selfBookedSync[cev.eventId] = { status: "error", at: new Date(NOW).toISOString(), orderId: order.id, start: isoEt(cev.start), err: "no-form" };
      continue;
    }
    var res = null;
    try {
      res = await ev(niisTab, "(" + p_submitAppt.toString() + ")(" +
        JSON.stringify(order.id) + "," + JSON.stringify(dateStr) + "," + JSON.stringify(timeStr) + "," +
        JSON.stringify(ampm) + "," + JSON.stringify(note) + ")");
    } catch (e) {
      res = { ok: false, err: String(e && e.message ? e.message : e) };
    }
    if (!res || !res.ok || res.stillInQueue) {
      var rerr = (res && (res.err || (res.stillInQueue ? "still-in-queue" : ("http-" + (res.status || "?"))))) || "failed";
      STATS.errors.push("calendar-sync:" + order.id + ":" + String(rerr).slice(0, 60));
      ST.selfBookedSync[cev.eventId] = {
        status: "error", at: new Date(NOW).toISOString(), orderId: order.id, start: isoEt(cev.start), err: String(rerr).slice(0, 80)
      };
      continue;
    }
    syncedCount++;
    handledOrders[order.id] = true;
    ST.selfBookedSync[cev.eventId] = {
      status: "synced", at: new Date(NOW).toISOString(), orderId: order.id,
      start: isoEt(cev.start), mode: cev.selfBooked ? "self-booked" : "reply", name: cev.name || ""
    };
    var rec = ST.replies[order.id] || {};
    if (!rec.booked) {
      rec.action = "booked";
      rec.at = new Date(NOW).toISOString();
      rec.text = rec.text || (cev.selfBooked ? "Self-booked via Google Calendar link" : "Booked via reply (calendar sync)");
      rec.slots = rec.slots && rec.slots.length ? rec.slots : [isoEt(cev.start)];
      rec.booked = { id: cev.eventId, start: isoEt(cev.start) };
      rec.key = rec.key || ("calendar-sync|" + cev.eventId);
      ST.replies[order.id] = rec;
    }
    STATS.selfBookedSynced.push(order.id + (cev.selfBooked ? " (self)" : " (reply)") + " -> " + fmtDay(cev.start) + " " + fmtTime(cev.start));
  }
}

/* ---------- travel-conflict scanner / auto-resolver ---------- */
/* All upcoming inspection appointments (automation-booked USAA events and
 * self-booked Property Inspections link events), including ones without a
 * phone, for the travel-conflict scan. */
function parseConflictEvent(it) {
  if (!it || it.status === "cancelled") return null;
  var sm = String(it.summary || "");
  if (!(/\bUSAA\b|Property Inspections?\b/i.test(sm))) return null;
  if (it.start && it.start.date && !it.start.dateTime) return null; /* skip all-day */
  var s = it.start && it.start.dateTime ? Date.parse(it.start.dateTime) : NaN;
  var e = it.end && it.end.dateTime ? Date.parse(it.end.dateTime) : NaN;
  if (isNaN(s)) return null;
  if (isNaN(e) || e <= s) e = s + VISIT_MIN * 60000;
  var pe = parseInspectionEvent(it);
  var descRaw = String(it.description || "");
  var descPlain = descRaw.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " ");
  var orderId = (pe && pe.orderId) || ((descPlain.match(/\bOrder\s+(\d{5,})/i) || [])[1] || "");
  var loc = String(it.location || "").trim();
  if (!loc && pe && pe.address) loc = pe.address;
  if (!loc) {
    var pa = descPlain.match(/Property address\b\s*:?\s*([^\n]+)/i);
    if (pa) loc = pa[1].trim();
  }
  return {
    eventId: it.id || "", summary: sm, location: loc,
    start: s, end: e, orderId: orderId, phone: pe ? pe.phone : ""
  };
}

async function gcalInspectionEvents() {
  var tok = await gcalToken();
  if (!tok) return null;
  try {
    var r = await fetch("https://www.googleapis.com/calendar/v3/calendars/" + encodeURIComponent(GCAL.calendar) +
      "/events?singleEvents=true&orderBy=startTime&maxResults=250&fields=" +
      encodeURIComponent("items(id,summary,location,description,start,end,status)") +
      "&timeMin=" + encodeURIComponent(isoEt(NOW - 3600000)) +
      "&timeMax=" + encodeURIComponent(isoEt(NOW + 45 * 86400000)), {
        headers: { Authorization: "Bearer " + tok },
        signal: reqSignal()
      });
    var j = await r.json();
    if (!r.ok) { STATS.errors.push("conflict:list:" + ((j.error && j.error.status) || r.status)); return null; }
    var out = [];
    (j.items || []).forEach(function (it) {
      var ce = parseConflictEvent(it);
      if (ce && ce.end > NOW) out.push(ce);
    });
    out.sort(function (a, b) { return a.start - b.start; });
    return out;
  } catch (e) {
    STATS.errors.push("conflict:list:" + String(e && e.message ? e.message : e).slice(0, 40));
    return null;
  }
}

/* The reply record when an inspection event is one the automation booked for
 * an order (so it can be moved + communicated automatically). */
function autoBookedRec(ev) {
  if (!ev || !ev.orderId) return null;
  var rec = ST.replies[ev.orderId];
  if (rec && rec.booked && rec.booked.id === ev.eventId) return rec;
  return null;
}

function isConflictExempt(ev) {
  if (!ev || !CONFLICT_EXEMPT.length) return false;
  if (ev.orderId && CONFLICT_EXEMPT.indexOf(ev.orderId) >= 0) return true;
  if (ev.eventId && CONFLICT_EXEMPT.indexOf(ev.eventId) >= 0) return true;
  return false;
}

function conflictEventLabel(ev) {
  var loc = String(ev.location || ev.summary || ev.eventId || "?").replace(/\s+/g, " ").trim();
  return fmtTime(ev.start) + " " + loc.slice(0, 70);
}

/* Scan upcoming inspection appointments for pairs that cannot be driven
 * between in the time gap (drive time + cushion, min 30 min). When a
 * conflicting event was booked by the automation, move it to the nearest
 * feasible slot (calendar + NIIS + customer text) and alert the owner.
 * Conflicts between self-booked events are flagged for manual reschedule.
 * Throttled to once per 15 minutes; one auto-reschedule per run (the next run
 * rescans the fresh calendar to catch remaining conflicts). */
async function resolveScheduleConflicts() {
  if (ST.paused) return;
  if (!DRY && !isCustomerTextHoursET(NOW)) return; /* auto-reschedules text customers */
  if (!DRY && ST.conflictScanAt && (NOW - ST.conflictScanAt) < 15 * 60000) return;
  if (!canStart(25000)) return;
  var evs = await gcalInspectionEvents();
  if (!evs || evs.length < 2) { if (!DRY) ST.conflictScanAt = NOW; return; }
  if (!DRY) ST.conflictScanAt = NOW;
  var busyAll = evs.map(function (ev) {
    return {
      eventId: ev.eventId, summary: ev.summary, location: ev.location,
      start: isoEt(ev.start), end: isoEt(ev.end), startMs: ev.start, endMs: ev.end
    };
  });
  var pairs = [];
  for (var i = 0; i + 1 < evs.length; i++) {
    var a = evs[i], b = evs[i + 1];
    if (isConflictExempt(a) || isConflictExempt(b)) continue;
    var ca = etClock(a.start), cb = etClock(b.start);
    if (ca.y !== cb.y || ca.m !== cb.m || ca.d !== cb.d) continue;
    var need = await driveNeedMin(a.location, b.location);
    var gapMin = (b.start - a.end) / 60000;
    if (gapMin < need) pairs.push({ a: a, b: b, gapMin: Math.round(gapMin), needMin: need });
  }
  if (!pairs.length) { busyCache = null; return; }
  busyCache = null;
  for (var pi = 0; pi < pairs.length; pi++) {
    var pr = pairs[pi];
    var detail = fmtDay(pr.a.start) + ": " + conflictEventLabel(pr.a) + " -> " + conflictEventLabel(pr.b) +
      " (gap " + pr.gapMin + " min, drive needs " + pr.needMin + " min)";
    if (DRY) {
      var dryCands = [];
      if (autoBookedRec(pr.b)) dryCands.push(pr.b);
      if (autoBookedRec(pr.a)) dryCands.push(pr.a);
      var dryMove = " [manual]";
      if (dryCands.length) {
        var dc = dryCands[0];
        var dObj = { id: dc.orderId, phone: dc.phone || "", address: dc.location || dc.summary, city: "", zip: "", attempts: 0, dnt: false };
        var dOther = busyWithoutOwn(busyAll, dc.start, dc.end, dc.eventId);
        var dSlots = await openSlots(dOther, NOW + LEAD_MIN * 60000, bookingHorizonEndMs(), 6, 1, dObj.address);
        dryMove = dSlots.length
          ? " [would move order " + dc.orderId + " to " + fmtDay(dSlots[0]) + " " + fmtTime(dSlots[0]) + "]"
          : " [no feasible slot found for order " + dc.orderId + "]";
      }
      STATS.conflictDry.push(detail + dryMove);
      continue;
    }
    /* Prefer moving the later event (the one that can't be reached in time),
     * then the earlier one. Only automation-booked events are safe to move. */
    var candidates = [];
    if (autoBookedRec(pr.b)) candidates.push(pr.b);
    if (autoBookedRec(pr.a)) candidates.push(pr.a);
    var resolved = false, lastErr = "";
    for (var ci = 0; ci < candidates.length && !resolved; ci++) {
      var cand = candidates[ci];
      if (!canStart(22000)) break;
      var rec = autoBookedRec(cand);
      if (!rec) continue;
      var orderObj = {
        id: cand.orderId, phone: cand.phone || digitsOf(rec.contactPhone),
        address: cand.location || cand.summary, city: "", zip: "", attempts: 0, dnt: false
      };
      var otherBusy = busyWithoutOwn(busyAll, cand.start, cand.end, cand.eventId);
      var cc = etClock(cand.start);
      var dayStart = etMs(cc.y, cc.m, cc.d, 0, 0);
      var dayEnd = dayStart + 86400000 - 60000;
      var fromDay = Math.max(NOW + LEAD_MIN * 60000, dayStart);
      var slots = [];
      try {
        if (fromDay <= dayEnd) slots = await openSlots(otherBusy, fromDay, dayEnd, 3, 1, orderObj.address);
        if (!slots.length) slots = await openSlots(otherBusy, NOW + LEAD_MIN * 60000, bookingHorizonEndMs(), 6, 1, orderObj.address);
      } catch (e) { STATS.errors.push("conflict:slots:" + String(e && e.message ? e.message : e).slice(0, 40)); }
      var dest = digitsOf(rec.contactPhone) || digitsOf(cand.phone);
      for (var si = 0; si < slots.length && si < 6 && !resolved; si++) {
        if (!canStart(16000)) break;
        var xr = await executeReschedule(orderObj, rec, slots[si], dest);
        if (xr.ok) {
          rec.action = "rescheduled";
          rec.at = new Date(NOW).toISOString();
          rec.textOk = xr.textOk; rec.niisOk = xr.niisOk; rec.niisErr = xr.niisErr || "";
          ST.replies[cand.orderId] = rec;
          resolved = true;
          var rkey = cand.eventId + "|" + isoEt(cand.start) + "|" + isoEt(xr.start);
          ST.conflictResolutions[rkey] = {
            at: new Date(NOW).toISOString(), orderId: cand.orderId, eventId: cand.eventId,
            from: isoEt(xr.oldStart), to: isoEt(xr.start), textOk: xr.textOk, niisOk: xr.niisOk
          };
          STATS.conflictRescheduled.push(cand.orderId + " moved " + fmtDay(xr.oldStart) + " " + fmtTime(xr.oldStart) +
            " -> " + fmtDay(xr.start) + " " + fmtTime(xr.start) + " (" + detail + ")" +
            (xr.textOk ? "" : " [confirm text failed]") + (xr.niisOk ? "" : " [NIIS update failed: " + (xr.niisErr || "?") + "]"));
          if (!xr.textOk || !xr.niisOk) {
            notifyLines.push("Auto-reschedule warning: " + orderAlertContext(orderObj, dest) +
              " | " + detail + " | Moved to " + fmtDay(xr.start) + " at " + fmtTime(xr.start) +
              (!xr.textOk ? " | confirmation text failed - please text the customer" + textReplyOption(cand.orderId) : "") +
              (!xr.niisOk ? " | NIIS update failed: " + (xr.niisErr || "?") + " - please correct NIIS manually" : ""));
          }
        } else {
          lastErr = xr.err || "failed";
          if (xr.err !== "conflict" && xr.err !== "invalid-slot") break;
        }
      }
    }
    if (resolved) { ST.conflictScanAt = 0; break; } /* rescan fresh calendar on the next run for remaining pairs */
    STATS.conflictsManual.push(detail + (candidates.length ? " [auto-reschedule failed: " + (lastErr || "?") + "]" : ""));
  }
}

/* Appointments on the calendar for today (ET). */
var _todayApptsTried = false;
var _todayApptsCache = null;
async function gcalTodayAppointments() {
  if (_todayApptsTried) return _todayApptsCache;
  _todayApptsTried = true;
  var tok = await gcalToken();
  if (!tok) return null;
  var dayStart = etMs(ET.y, ET.m, ET.d, 0, 0);
  var dayEnd = etMs(ET.y, ET.m, ET.d + 1, 0, 0);
  try {
    var r = await fetch("https://www.googleapis.com/calendar/v3/calendars/" + encodeURIComponent(GCAL.calendar) +
      "/events?singleEvents=true&orderBy=startTime&maxResults=50&fields=" +
      encodeURIComponent("items(id,summary,location,description,start,end,status)") +
      "&timeMin=" + encodeURIComponent(isoEt(dayStart)) +
      "&timeMax=" + encodeURIComponent(isoEt(dayEnd)), {
        headers: { Authorization: "Bearer " + tok },
        signal: reqSignal()
      });
    var j = await r.json();
    if (!r.ok) {
      STATS.reminderErrors.push("list:" + ((j.error && j.error.status) || r.status));
      return null;
    }
    var out = [];
    (j.items || []).forEach(function (it) {
      var ev = parseInspectionEvent(it);
      if (ev) out.push(ev);
    });
    _todayApptsCache = out;
    return out;
  } catch (e) {
    STATS.reminderErrors.push("list:" + String(e && e.message ? e.message : e).slice(0, 40));
    return null;
  }
}

/* Text a day-of reminder once per appointment (state keyed by calendar event id).
 * Reminders keep the 7 AM–6 PM ET window even though the reply job now runs
 * all day: outside that window the reminder is simply picked up by the next
 * in-window reply run (appointments are still future today per the start
 * check below). */
async function sendAppointmentReminders() {
  if (DRY || ST.paused || !REMINDERS_ENABLED) return;
  var remClock = etClock(NOW);
  if (remClock.hh < 7 || remClock.hh > 18) return;
  if (ST.reminderCheckAt && (NOW - ST.reminderCheckAt) < 60000) return;
  ST.reminderCheckAt = NOW;
  var appts = await gcalTodayAppointments();
  if (!appts || !appts.length) return;
  for (var i = 0; i < appts.length; i++) {
    var a = appts[i];
    var seen = ST.reminders[a.eventId];
    if (seen && seen.date === ET.today) continue;
    if (a.start <= NOW) continue; /* appointment already started or past */
    var label = a.orderId || a.location || a.eventId.slice(0, 8);
    if (!canStart(12000)) { STATS.reminderErrors.push(label + ":deferred"); break; }
    var eventPhone = digitsOf(a.phone);
    var recRem = a.orderId ? ST.replies[a.orderId] : null;
    var d = (recRem && digitsOf(recRem.contactPhone)) || eventPhone;
    if (!d) { STATS.reminderErrors.push(label + ":no-phone"); continue; }
    if (ST.optOut[d] || ST.optOut[eventPhone] || ST.optOut[a.orderId]) continue;
    if (recRem && recRem.action === "optout") continue;
    var kind = /^USAA Inspection/i.test(a.summary) ? "USAA inspection" : "property inspection";
    var msg = "Reminder: your " + kind + " is today at " + fmtTime(a.start) +
      (a.location ? " at " + a.location : "") + ". It takes 5-10 minutes. " +
      "I'll text when I'm on the way. Thanks, Matt Leavitt.";
    var th = await readThread(gvTab, d);
    /* If a human already reminded/replied in this thread today, don't send a
     * second, possibly conflicting, automation reminder. */
    var humanRem = humanOutbound(th, etMs(ET.y, ET.m, ET.d, 0, 0) - 60000, 86400000);
    if (humanRem) {
      ST.reminders[a.eventId] = {
        date: ET.today, ts: new Date(NOW).toISOString(), orderId: a.orderId,
        phone: d, time: fmtTime(a.start), summary: a.summary, manual: true
      };
      STATS.humanHold.push(label + " (reminder)");
      continue;
    }
    var sres = (th && th.items && th.items.length)
      ? await sendExistingThread(gvTab, d, msg, { kind: "reminder", orderId: a.orderId || a.eventId, detail: "Day-of appointment reminder" })
      : await sendNewThread(gvTab, d, msg, { kind: "reminder", orderId: a.orderId || a.eventId, detail: "Day-of appointment reminder" });
    if (!sres || !sres.ok) {
      STATS.reminderErrors.push(label + ":text:" + ((sres && sres.err) || "unverified"));
      continue;
    }
    ST.reminders[a.eventId] = {
      date: ET.today,
      ts: new Date(NOW).toISOString(),
      orderId: a.orderId,
      phone: d,
      time: fmtTime(a.start),
      summary: a.summary
    };
    STATS.reminders.push(label + " (" + fmtTime(a.start) + ")");
  }
}

/* Morning agenda text for Matt: today's inspections, earliest first. */
function morningAgendaText(appts, nowMs) {
  var sorted = (appts || []).slice().sort(function (a, b) { return a.start - b.start; });
  var lines = ["Morning agenda - " + fmtDay(nowMs || NOW)];
  if (!sorted.length) {
    lines.push("No inspections scheduled today.");
    return lines.join("\n");
  }
  var seen = {};
  var unique = [];
  for (var ui = 0; ui < sorted.length; ui++) {
    if (sorted[ui].eventId) {
      if (seen[sorted[ui].eventId]) continue;
      seen[sorted[ui].eventId] = true;
    }
    unique.push(sorted[ui]);
  }
  lines.push(unique.length === 1 ? "1 inspection today:" : unique.length + " inspections today:");
  var shown = 0;
  for (var i = 0; i < unique.length; i++) {
    var a = unique[i];
    if (shown >= 12) {
      lines.push("+ " + (unique.length - shown) + " more (see calendar)");
      break;
    }
    var where = a.location || a.address || "";
    lines.push(fmtTime(a.start) + (where ? " - " + where : "") + (a.phone ? " - " + fmtPhone(a.phone) : "") + (a.orderId ? " - Order " + a.orderId : ""));
    shown++;
  }
  return lines.join("\n").slice(0, 1500);
}

/* Send the morning agenda once per weekday (first reply run at/after 7 AM ET,
 * retries until 10 AM on failure). Silent on days with no inspections. Marked
 * sent only after a verified delivery to at least one agenda recipient. */
async function maybeSendMorningAgenda() {
  if (DRY || ST.paused || !AGENDA_PHONES.length) return;
  if (ST.agendaSent && ST.agendaSent.date === ET.today) return;
  var clk = etClock(NOW);
  if (clk.dow < 1 || clk.dow > 5 || clk.hh < 7 || clk.hh >= 10) return;
  if (!canStart(15000)) return;
  var appts = await gcalTodayAppointments();
  if (appts == null || !appts.length) return;
  var enriched = appts.map(function (a) {
    var recA = a.orderId ? ST.replies[a.orderId] : null;
    var ph = (recA && digitsOf(recA.contactPhone)) || a.phone;
    return { start: a.start, eventId: a.eventId, location: a.location, address: a.address, phone: ph, orderId: a.orderId };
  });
  var msg = morningAgendaText(enriched, NOW);
  var anyOk = false;
  for (var i = 0; i < AGENDA_PHONES.length; i++) {
    if (!canStart(9000)) break;
    var phone = AGENDA_PHONES[i];
    try {
      var th = await readThreadCached(gvTab, phone);
      var res = (th.items.length === 0)
        ? await sendNewThread(gvTab, phone, msg, { kind: "agenda", detail: "Morning agenda" })
        : await sendExistingThread(gvTab, phone, msg, { kind: "agenda", detail: "Morning agenda" });
      if (res && res.ok) anyOk = true;
      else STATS.agendaErrors.push(phone + ":text:" + ((res && res.err) || "unverified"));
    } catch (e) {
      STATS.agendaErrors.push(phone + ":text:" + String(e && e.message ? e.message : e).slice(0, 40));
    }
  }
  if (anyOk) {
    ST.agendaSent = { date: ET.today, ts: new Date(NOW).toISOString(), count: appts.length };
    STATS.agendaSent.push(appts.length + (appts.length === 1 ? " appointment" : " appointments"));
  }
}

/* ---------- travel-time conflict avoidance ---------- */
/* Appointment feasibility is not just "30 minutes apart": two visits in
 * different towns may be farther apart than the gap between them. Drive time
 * between addresses comes from cached geocoding (US Census, fallback
 * Nominatim) + OSRM routing (fallback haversine estimate). Required gap =
 * max(30 min, estimated drive + 10 min cushion); unknown addresses use a
 * conservative 45-minute fallback. */
var geoMemo = {};
var travelMemo = {};

async function geocodeCensus(q) {
  try {
    var u = "https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?address=" +
      encodeURIComponent(q) + "&benchmark=Public_AR_Current&format=json";
    var r = await fetch(u, { signal: reqSignal(6000) });
    var j = await r.json();
    var m = j && j.result && j.result.addressMatches && j.result.addressMatches[0];
    if (!m || !m.coordinates) return null;
    var st = String((m.addressComponents && m.addressComponents.state) || "").toUpperCase();
    if (st && st !== "OH") return null; /* this business operates in Ohio only */
    return { lat: m.coordinates.y, lon: m.coordinates.x, src: "census" };
  } catch (e) { return null; }
}
async function geocodeNominatim(q) {
  try {
    var u2 = "https://nominatim.openstreetmap.org/search?format=json&limit=1&q=" + encodeURIComponent(q);
    var r2 = await fetch(u2, { headers: { "User-Agent": "niis-scheduling-automation/1.0" }, signal: reqSignal(5000) });
    var j2 = await r2.json();
    if (!j2 || !j2[0] || !j2[0].lat) return null;
    var dn = String(j2[0].display_name || "");
    if (!/\bOhio\b|,\s*OH\b/i.test(dn)) return null;
    return { lat: parseFloat(j2[0].lat), lon: parseFloat(j2[0].lon), src: "nominatim" };
  } catch (e) { return null; }
}

async function geocodeAddress(addr) {
  var q = String(addr || "").trim();
  var key = normAddr(q);
  if (!key) return null;
  if (Object.prototype.hasOwnProperty.call(geoMemo, key)) return geoMemo[key];
  var c = ST.travelGeo[key];
  if (c && c.lat != null && (NOW - (c.at || 0)) < 180 * 86400000) { geoMemo[key] = c; return c; }
  var queries = [q];
  if (!/\b(ohio|oh)\b/i.test(q)) queries.push(q + ", OH");
  for (var qi = 0; qi < queries.length; qi++) {
    var g = await geocodeCensus(queries[qi]);
    if (!g) g = await geocodeNominatim(queries[qi]);
    if (g) {
      g.at = NOW; g.query = queries[qi];
      ST.travelGeo[key] = g; geoMemo[key] = g; return g;
    }
  }
  geoMemo[key] = null;
  return null;
}

function travelPairKey(a, b) {
  var ka = normAddr(a), kb = normAddr(b);
  if (!ka || !kb) return "";
  return ka < kb ? ka + "||" + kb : kb + "||" + ka;
}

function travelNeedSync(addrA, addrB) {
  var na = normAddr(addrA), nb = normAddr(addrB);
  if (na && na === nb) return 0; /* same property: no travel needed */
  var pair = travelPairKey(addrA, addrB);
  if (!pair) return TRAVEL_FALLBACK_MIN;
  if (travelMemo[pair] !== undefined) return travelMemo[pair];
  var c = ST.travelCache[pair];
  if (c && typeof c.need === "number" && (NOW - (c.at || 0)) < TRAVEL_CACHE_DAYS * 86400000) {
    travelMemo[pair] = c.need; return c.need;
  }
  return TRAVEL_FALLBACK_MIN;
}

/* Required gap in minutes between a visit at addrA and one at addrB. */
async function driveNeedMin(addrA, addrB) {
  var na0 = normAddr(addrA), nb0 = normAddr(addrB);
  if (na0 && na0 === nb0) return 0; /* same property: no travel needed */
  var pair = travelPairKey(addrA, addrB);
  if (!pair) return TRAVEL_FALLBACK_MIN;
  if (travelMemo[pair] !== undefined) return travelMemo[pair];
  var c = ST.travelCache[pair];
  if (c && typeof c.need === "number" && (NOW - (c.at || 0)) < TRAVEL_CACHE_DAYS * 86400000) {
    travelMemo[pair] = c.need; return c.need;
  }
  var ga = await geocodeAddress(addrA), gb = await geocodeAddress(addrB);
  if (!ga || !gb) { travelMemo[pair] = TRAVEL_FALLBACK_MIN; return TRAVEL_FALLBACK_MIN; }
  var drive = null;
  try {
    var url = "https://router.project-osrm.org/route/v1/driving/" + ga.lon + "," + ga.lat + ";" + gb.lon + "," + gb.lat + "?overview=false";
    var r = await fetch(url, { signal: reqSignal(7000) });
    var j = await r.json();
    if (r.ok && j && j.routes && j.routes[0] && isFinite(j.routes[0].duration)) drive = j.routes[0].duration / 60;
  } catch (e) {}
  if (drive == null) {
    var toRad = function (d) { return d * Math.PI / 180; };
    var dLat = toRad(gb.lat - ga.lat), dLon = toRad(gb.lon - ga.lon);
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(ga.lat)) * Math.cos(toRad(gb.lat)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    var km = 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    var miles = km * 0.621371;
    drive = (miles * 1.25 / 35) * 60 + 4; /* conservative road factor + local overhead */
  }
  var need = Math.max(TRAVEL_MIN, Math.ceil(drive) + TRAVEL_SAFETY_MIN);
  ST.travelCache[pair] = { need: need, drive: Math.round(drive), at: NOW };
  travelMemo[pair] = need;
  return need;
}

/* Resolve travel needs between addr and every unique location in busy, so the
 * synchronous slot check below does no network I/O inside its loops. */
async function prefetchTravel(addr, busy) {
  var seen = {};
  var jobs = [];
  for (var i = 0; i < (busy || []).length; i++) {
    var loc = String((busy[i] && busy[i].location) || "").trim();
    if (!loc) continue;
    var pk = travelPairKey(addr, loc);
    if (!pk || seen[pk]) continue;
    seen[pk] = true;
    jobs.push(driveNeedMin(addr, loc));
  }
  if (jobs.length) await Promise.all(jobs);
}

function busyTimes(b) {
  var bs = (b && b.startMs != null) ? b.startMs : Date.parse(b && b.start);
  var be = (b && b.endMs != null) ? b.endMs : Date.parse(b && b.end);
  return [bs, be];
}

/* Conflicts for a candidate visit [s,e) at addr against busy intervals:
 * overlap, or too little gap before/after for the drive between the two
 * addresses. Returns [] when clear. */
function slotTravelConflicts(busy, addr, s, e) {
  var out = [];
  for (var i = 0; i < (busy || []).length; i++) {
    var b = busy[i];
    var t = busyTimes(b);
    var bs = t[0], be = t[1];
    if (isNaN(bs) || isNaN(be) || be <= bs) continue;
    if (s < be && e > bs) {
      out.push({ reason: "overlap", eventId: b.eventId || "", summary: b.summary || "", location: b.location || "",
        otherStart: bs, otherEnd: be, gapMin: 0, needMin: 0 });
      continue;
    }
    if (b.allDay) continue; /* non-overlapping all-day event doesn't constrain travel */
    var bAddr = String(b.location || "").trim();
    var needMin = bAddr ? travelNeedSync(addr, bAddr) : TRAVEL_FALLBACK_MIN;
    var gapMin = (bs >= e) ? ((bs - e) / 60000) : ((s - be) / 60000);
    if (gapMin < needMin) {
      out.push({ reason: "travel", eventId: b.eventId || "", summary: b.summary || "", location: bAddr,
        otherStart: bs, otherEnd: be, gapMin: Math.round(gapMin), needMin: needMin });
    }
  }
  return out;
}

/* Latest bookable instant: end of the ET calendar day SLOT_HORIZON_DAYS from
 * today. Appointments cannot be made more than 14 days in advance. */
function bookingHorizonEndMs() {
  var base = Date.UTC(ET.y, ET.m - 1, ET.d);
  var hd = new Date(base + SLOT_HORIZON_DAYS * 86400000);
  return etMs(hd.getUTCFullYear(), hd.getUTCMonth() + 1, hd.getUTCDate(), 23, 59) + 59999;
}

function validSlot(ms) {
  if (!ms || isNaN(ms)) return false;
  if (ms < NOW + LEAD_MIN * 60000) return false;
  if (ms > bookingHorizonEndMs()) return false; /* at most 14 days ahead */
  if (isTodayEt(ms)) return false; /* never offer or book same-day appointments */
  var c = etClock(ms);
  if (c.dow !== 2 && c.dow !== 4) return false;
  if (c.mi !== 0 && c.mi !== 30) return false;
  var mins = c.hh * 60 + c.mi;
  return mins >= 9 * 60 && mins + VISIT_MIN <= 17 * 60;
}

/* How far an open slot is from the nearest existing calendar event on the same
 * ET day, used to cluster new inspections next to appointments already booked. */
function slotGapInfo(busy, s) {
  var e = s + VISIT_MIN * 60000;
  var c = etClock(s);
  var dayStart = etMs(c.y, c.m, c.d, 0, 0);
  var dayEnd = dayStart + 86400000;
  var minGap = Infinity;
  var count = 0;
  for (var i = 0; i < (busy || []).length; i++) {
    var t = busyTimes(busy[i]);
    var bs = t[0], be = t[1];
    if (isNaN(bs) || isNaN(be)) continue;
    if (be <= dayStart || bs >= dayEnd) continue;
    count++;
    var gap = (bs >= e) ? (bs - e) : ((be <= s) ? (s - be) : 0);
    if (gap < minGap) minGap = gap;
  }
  return { count: count, gap: minGap };
}

/* Epoch ms of already-booked appointments at the same address, used to cluster
 * same-property orders at similar times. Excludes the order being handled. */
function getSameAddressAnchors(orderAddr, excludeId) {
  var norm = normAddrForCluster(orderAddr);
  if (!norm) return [];
  var anchors = [];
  for (var id in ST.replies) {
    if (id === excludeId) continue;
    var rec = ST.replies[id];
    if (!rec || !rec.booked || !rec.booked.start || !rec.contactAddr) continue;
    if (normAddrForCluster(rec.contactAddr) === norm) {
      var ms = Date.parse(rec.booked.start);
      if (!isNaN(ms)) anchors.push(ms);
    }
  }
  return anchors;
}

/* Up to `limit` open Tue/Thu slots inside [fromMs, toMs]. Prefer slots on days
 * that already have appointments and, within those days, the open slots closest
 * to an existing event (while still honoring the travel buffer). When `anchorMs`
 * (epoch ms of already-booked same-address appointments) is given, also prefer
 * slots near those anchors so orders at the same property schedule close together. */
async function openSlots(busy, fromMs, toMs, limit, perDay, addr, anchorMs) {
  var maxPerDay = perDay || 1;
  var horizonEnd = bookingHorizonEndMs();
  if (!fromMs || fromMs > horizonEnd) return [];
  if (!toMs || toMs > horizonEnd) toMs = horizonEnd;
  if (toMs < fromMs) return [];
  await prefetchTravel(addr, busy || []);
  var candidates = [];
  var base = Date.UTC(ET.y, ET.m - 1, ET.d);
  for (var i = 0; i <= SLOT_HORIZON_DAYS; i++) {
    var cd = new Date(base + i * 86400000);
    var y = cd.getUTCFullYear(), mo = cd.getUTCMonth() + 1, dd = cd.getUTCDate(), dow = cd.getUTCDay();
    if (etMs(y, mo, dd, 0, 0) > toMs) break;
    if (y === ET.y && mo === ET.m && dd === ET.d) continue; /* no same-day appointments */
    if (dow !== 2 && dow !== 4) continue;
    for (var block = 9 * 60; block + VISIT_MIN <= 17 * 60; block += 30) {
      var s = etMs(y, mo, dd, Math.floor(block / 60), block % 60);
      if (s < fromMs) continue;
      if (s > toMs) break;
      if (!validSlot(s)) continue;
      if (slotTravelConflicts(busy || [], addr, s, s + VISIT_MIN * 60000).length) continue;
      candidates.push({ s: s, info: slotGapInfo(busy || [], s) });
    }
  }
  candidates.sort(function (a, b) {
    var ac = a.info.count > 0 ? 1 : 0, bc = b.info.count > 0 ? 1 : 0;
    /* clustered (same day has events) first, then closest gap, then busier day */
    if (ac !== bc) return bc - ac;
    if (ac && a.info.gap !== b.info.gap) return a.info.gap - b.info.gap;
    if (ac && a.info.count !== b.info.count) return b.info.count - a.info.count;
    /* Prefer slots near same-address anchor times (cluster orders at same property) */
    if (anchorMs && anchorMs.length) {
      var aDist = Math.min.apply(null, anchorMs.map(function (am) { return Math.abs(a.s - am); }));
      var bDist = Math.min.apply(null, anchorMs.map(function (am) { return Math.abs(b.s - am); }));
      if (aDist !== bDist) return aDist - bDist;
    }
    return a.s - b.s;
  });
  var out = [];
  var dayCounts = {};
  for (var ci = 0; ci < candidates.length && out.length < limit; ci++) {
    var cand = candidates[ci];
    var cs = cand.s;
    var cc = etClock(cs);
    var dayKey = cc.y + "-" + pad2(cc.m) + "-" + pad2(cc.d);
    if ((dayCounts[dayKey] || 0) >= maxPerDay) continue;
    var tooClose = false;
    for (var k = 0; k < out.length; k++) {
      if (Math.abs(out[k] - cs) < 3600000) { tooClose = true; break; }
    }
    if (tooClose) continue;
    out.push(cs);
    dayCounts[dayKey] = (dayCounts[dayKey] || 0) + 1;
  }
  out.sort(function (a, b) { return a - b; });
  return out;
}

function proposalText(o, slots) {
  var lines = [];
  for (var i = 0; i < slots.length; i++) {
    lines.push((i + 1) + ") " + fmtDay(slots[i]) + " at " + fmtTime(slots[i]));
  }
  return "This is Matt Leavitt with USAA. I can stop by " + addrShort(o) + " on:\n" +
    lines.join("\n") +
    "\nReply with the number or another time that works and I'll confirm. It takes 5-10 minutes.";
}

function confirmText(o, ms) {
  return "You're confirmed for " + fmtDay(ms) + " at " + fmtTime(ms) + " at " + addrShort(o) + ". " +
    "It takes 5-10 minutes. I'll text when I'm on the way. Thanks, Matt Leavitt.";
}

function rescheduleConfirmText(o, newMs, oldMs) {
  return "You're rescheduled for " + fmtDay(newMs) + " at " + fmtTime(newMs) + " at " + addrShort(o) +
    " (moved from " + fmtDay(oldMs) + " at " + fmtTime(oldMs) + "). " +
    "It takes 5-10 minutes. I'll text when I'm on the way. Thanks, Matt Leavitt.";
}

function rescheduleProposalText(o, slots) {
  var lines = [];
  for (var i = 0; i < slots.length; i++) {
    lines.push((i + 1) + ") " + fmtDay(slots[i]) + " at " + fmtTime(slots[i]));
  }
  return "No problem - I can move your visit at " + addrShort(o) + " to:\n" +
    lines.join("\n") +
    "\nReply with the number or another time that works and I'll confirm.";
}

/* Operator-initiated reschedule (dashboard "ask"): the appointment must move,
 * so we text the customer up to 3 open slots and they pick by reply. Nothing
 * changes on the calendar until they answer. */
function askRescheduleText(o, oldMs, slots) {
  var lines = [];
  for (var i = 0; i < slots.length; i++) {
    lines.push((i + 1) + ") " + fmtDay(slots[i]) + " at " + fmtTime(slots[i]));
  }
  return "Hi, this is Matt Leavitt with USAA. I need to move your inspection at " + addrShort(o) +
    " (currently " + fmtDay(oldMs) + " at " + fmtTime(oldMs) + "). I can come by on:\n" +
    lines.join("\n") +
    "\nReply with the number or another time that works and I'll confirm. Thanks, Matt Leavitt.";
}

/* Explicit "move my appointment" wording in a booked customer's reply. */
function isRescheduleIntent(norm) {
  return /\b(reschedule|re schedule|move (?:it|my|the|this|that|to|my appointment)|change (?:it|my|the|this|that|to)|switch (?:it|my|the|to)?|different time|another (?:time|day)|other time|instead|push (?:it|back|to)|earlier|later time|can t make it|cant make it|can not make it|won t be (?:home|there|available)|not going to be (?:home|there|available)|doesn t work (?:for me )?(?:anymore)?|does not work|no longer works|time (?:changed|changed for me))\b/.test(norm);
}

/* Drop the busy interval that is the customer's own current booking, so a
 * reschedule close to the old time is not blocked by itself. */
function busyWithoutOwn(busy, ownStartMs, ownEndMs, ownEventId) {
  if (!ownStartMs || !ownEndMs) return busy || [];
  return (busy || []).filter(function (b) {
    if (ownEventId && b.eventId && b.eventId === ownEventId) return false;
    var t = busyTimes(b);
    return !(t[0] === ownStartMs && t[1] === ownEndMs);
  });
}

function cleanInboundText(item) {
  var t = String(item.text || "");
  t = t.replace(/^Message from you,\s*/i, "");
  t = t.replace(/^.*?Message from\s+[^,]{1,40},\s*/i, "");
  if (item.full) {
    var i = t.indexOf(item.full);
    if (i > 0) {
      /* The rendered text repeats the weekday right before the full date. */
      var head = t.slice(0, i);
      var m = head.match(/^(.*?)[,.]?\s*((?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)[a-z]*)\s*,?\s*$/i);
      if (m && m[1].trim()) head = m[1];
      t = head;
    }
  }
  return t.replace(/\s*more_vert\s*$/i, "").replace(/[\s,.;:]+$/, "").replace(/\s+/g, " ").trim();
}

/* Detect whether a cleaned inbound text is ONLY a tapback/reaction emoji.
 * Returns true if the text, after stripping all emoji, is empty/whitespace. */
function isTapbackText(txt) {
  var s = String(txt || "");
  // Strip any emoji characters (broad BMP + astral ranges)
  var cleaned = s.replace(/[\u{1F300}-\u{1F5FF}\u{1F600}-\u{1F64F}\u{1F680}-\u{1F6FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/gu, " ").trim();
  // Remove common non-emoji words/phrases that sometimes appear alongside reactions
  cleaned = cleaned.replace(/\b(thanks|thx|thank|sure|ok|okay|great|nice|cool|lol|haha|wow)\b/gi, "").trim();
  return cleaned.length === 0;
}

/* Detect replies that are dead ends (cannot be scheduled by waiting): policy
 * cancellation, explicit refusal to schedule, sold/wrong number, etc. These
 * close the order out with an "Insured states" comment in NIIS. */
function isDeadEndReply(norm) {
  var n = " " + String(norm || "").toLowerCase() + " ";
  if (/\bcancel(?:led|ed)?\b[\s\S]{0,40}\b(policy|insurance|coverage|account|plan)\b/.test(n)) return true;
  if (/\b(policy|insurance|coverage|account|plan)\b[\s\S]{0,40}\bcancel(?:led|ed)?\b/.test(n)) return true;
  if (/\b(?:won'? ?t|will not|not going to|never|refuse(?:s|d)? to)\b[\s\S]{0,40}\b(?:schedul\w*|meet\w*|inspect\w*|appointment\w*)\b/.test(n)) return true;
  if (/\b(?:not interested|no thanks|no thank you|sold|wrong number|no longer (?:need|want|own|have)|don'? ?t need|didn'? ?t schedule)\b/.test(n)) return true;
  return false;
}

/* Outbound messages the automation itself sends all start with one of these
 * templates; anything else outbound in a customer thread was typed by a human
 * (Matt/Trevor), so the automation must not answer over it. */
function isAutomationOutboundText(t) {
  return /^(This is Matt Leavitt with USAA\. I can stop by|You're confirmed for|You're rescheduled for|No problem - I can move your visit|Hi, this is Matt Leavitt with USAA\. I need to move your inspection|Property:|Reminder: your)/.test(String(t || ""));
}

/* First human-typed outbound message in a thread that comes after the last
 * automation-template outbound (thread order is authoritative where GV's
 * minute-precision timestamps are not), within maxAgeMs of now. When the
 * automation has never spoken in the thread, falls back to sinceMs (with a
 * 60s buffer).
 * Items without a parseable date are treated as recent, matching the cold
 * job's existing "no date yet = today" assumption. Returns null if none. */
function humanOutbound(th, sinceMs, maxAgeMs) {
  if (!th || !th.items) return null;
  var lastAutoIdx = -1;
  var i, it, txt;
  for (i = 0; i < th.items.length; i++) {
    it = th.items[i];
    if (!it.fromMe) continue;
    txt = cleanInboundText(it);
    if (txt && isAutomationOutboundText(txt)) lastAutoIdx = i;
  }
  for (i = 0; i < th.items.length; i++) {
    it = th.items[i];
    if (!it.fromMe) continue;
    txt = cleanInboundText(it);
    if (!txt || isAutomationOutboundText(txt)) continue;
    if (i <= lastAutoIdx) continue; /* automation spoke after this; thread is ours again */
    var tms = fullDateMs(it.full);
    if (maxAgeMs && tms && tms < NOW - maxAgeMs) continue;
    if (lastAutoIdx < 0 && sinceMs && tms && tms <= sinceMs + 60000) continue;
    return { text: txt.slice(0, 120), at: tms ? isoEt(tms) : "" };
  }
  return null;
}

/* Best-effort read of what day/time the customer asked for. */
function parseWhen(raw, nowMs) {
  var now = etClock(nowMs);
  var t = " " + String(raw || "").toLowerCase()
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/[^a-z0-9:/. ]+/g, " ")
    .replace(/\s+/g, " ") + " ";
  var out = { earliest: 0, latest: 0, date: null, time: null, dayName: null, ordinal: null };

  /* "after the first of the year" and friends mean not before January. */
  if (/\b(first of the year|new year|new years|next year|after the holidays|after the holidays|after christmas|after december|beginning of the year|in january|for january)\b/.test(t)) {
    out.earliest = etMs(now.y + 1, 1, 1, 0, 0);
  }

  var mon = "(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)";

  var md = t.match(new RegExp("\\b" + mon + "\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b"));
  if (md) {
    var mi = monthIndex(md[1]), dd = parseInt(md[2], 10);
    if (mi >= 1 && dd >= 1 && dd <= 31) {
      var yy = now.y + ((mi < now.m || (mi === now.m && dd < now.d)) ? 1 : 0);
      out.date = { y: yy, m: mi, d: dd };
      out.earliest = etMs(yy, mi, dd, 0, 0);
      out.latest = out.earliest + 86400000;
    }
  } else {
    var nd = t.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
    if (nd) {
      var mm = parseInt(nd[1], 10), d2 = parseInt(nd[2], 10);
      var y2 = nd[3] ? parseInt(nd[3], 10) : now.y;
      if (y2 < 100) y2 += 2000;
      if (mm >= 1 && mm <= 12 && d2 >= 1 && d2 <= 31) {
        if (!nd[3] && (mm < now.m || (mm === now.m && d2 < now.d))) y2 = now.y + 1;
        out.date = { y: y2, m: mm, d: d2 };
        out.earliest = etMs(y2, mm, d2, 0, 0);
        out.latest = out.earliest + 86400000;
      }
    }
    if (!out.date) {
      var mo = t.match(new RegExp("\\b(?:in|during|for)\\s+" + mon + "\\b"));
      if (mo) {
        var mi2 = monthIndex(mo[1]);
        var y3 = now.y + (mi2 < now.m ? 1 : 0);
        out.earliest = etMs(y3, mi2, 1, 0, 0);
        out.latest = etMs(y3, mi2 + 1, 1, 0, 0);
      }
    }
  }

  var dm = t.match(/\b(?:next |this |coming )?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/);
  if (dm) out.dayName = DAY_NAMES.indexOf(dm[1]);

  var tm = t.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/);
  if (tm) {
    var hh = parseInt(tm[1], 10) % 12;
    if (tm[3] === "pm") hh += 12;
    out.time = { hh: hh, mi: tm[2] ? parseInt(tm[2], 10) : 0 };
  } else if (/\bnoon\b/.test(t)) {
    out.time = { hh: 12, mi: 0 };
  } else {
    var at = t.match(/\bat\s+(\d{1,2})(?::(\d{2}))?\b/);
    if (at) {
      var h2 = parseInt(at[1], 10);
      if (h2 >= 1 && h2 <= 7) h2 += 12;
      out.time = { hh: h2, mi: at[2] ? parseInt(at[2], 10) : 0 };
    }
  }

  if (!out.date && out.dayName != null) {
    var todayMid = etMs(now.y, now.m, now.d, 0, 0);
    var delta = (out.dayName - now.dow + 7) % 7;
    if (delta === 0) delta = 7;
    var c = etClock(todayMid + delta * 86400000);
    out.date = { y: c.y, m: c.m, d: c.d };
    out.earliest = etMs(c.y, c.m, c.d, 0, 0);
    out.latest = out.earliest + 86400000;
  }

  if (!out.date && /\btomorrow\b/.test(t)) {
    var tom = etMs(now.y, now.m, now.d, 0, 0) + 86400000;
    var tc2 = etClock(tom);
    out.date = { y: tc2.y, m: tc2.m, d: tc2.d };
    out.earliest = tom;
    out.latest = tom + 86400000;
  }

  if (!out.date && !out.earliest && /\bnext week\b/.test(t)) {
    var toMon = ((1 - now.dow + 7) % 7) || 7;
    out.earliest = etMs(now.y, now.m, now.d, 0, 0) + toMon * 86400000;
    out.latest = out.earliest + 7 * 86400000;
  }

  var bareChoice = String(raw || "").trim().match(/^(?:option\s*|number\s*|#\s*)?([123])(?:\s*(?:works|please|is fine|good|ok|okay))?\s*[.!?]*$/i);
  if (bareChoice) out.ordinal = parseInt(bareChoice[1], 10) - 1;
  else if (/\b(first one|option 1|number 1)\b/.test(t)) out.ordinal = 0;
  else if (/\b(second one|option 2|number 2)\b/.test(t)) out.ordinal = 1;
  else if (/\b(third one|option 3|number 3)\b/.test(t)) out.ordinal = 2;

  return out;
}

/* Detect "can't schedule until <date>" style replies. Returns null when the
 * message is not a deferral, otherwise { intent, ms, explicit, assumed } with
 * ms at ET midnight on the first day texts may resume (0 when an explicit date
 * could not be used, e.g. it is today/past or implausibly far out). Positive
 * availability ("Jan 5 works", "available after Jan 5") is NOT a deferral. */
function parseDeferUntil(raw, nowMs) {
  var now = etClock(nowMs);
  var todayStart = etMs(now.y, now.m, now.d, 0, 0);
  var t = " " + String(raw || "").toLowerCase()
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/[^a-z0-9:/. ]+/g, " ")
    .replace(/\s+/g, " ") + " ";
  var parsed = parseWhen(raw, nowMs);
  var maxMs = nowMs + 366 * 86400000;
  function finish(ms, explicit) {
    if (ms) {
      if (!isNaN(ms) && ms > todayStart && ms <= maxMs) return { intent: true, ms: ms, explicit: !!explicit, assumed: false };
      return { intent: true, ms: 0, explicit: true, assumed: false };
    }
    return { intent: true, ms: todayStart + 30 * 86400000, explicit: false, assumed: true };
  }
  function monthNextFirst(mi) {
    var ty = now.y + (mi < now.m ? 1 : 0), tm = mi + 1;
    if (tm > 12) { tm = 1; ty++; }
    return etMs(ty, tm, 1, 0, 0);
  }

  var cantUntil = /\b(can t|cannot|cant|unable|not able|isn t|isnt|won t|wont)\b[^.!?]{0,70}\b(until|before|till)\b/.test(t) ||
    /\bnot\s+(?:until|before)\b/.test(t) ||
    /\bno\s+(?:earlier|sooner)\s+than\b/.test(t) ||
    /\b(don t|do not|stop|never)\b[^.!?]{0,50}\b(until|before|till)\b/.test(t) ||
    /\b(out of town|away|traveling|travelling|on vacation|on holiday|busy)\b[^.!?]{0,50}\b(until|before|till|through)\b/.test(t);
  var contactLater = /\b(call|text|reach|contact|try|check back|get back|follow up)\b[^.!?]{0,70}\b(later|again|back|after|in|during|until|next)\b/.test(t) ||
    /\b(later|again)\s+(in|after|during|next)\b/.test(t) ||
    /\b(after the holidays|after christmas|after the new year)\b/.test(t);
  if (!cantUntil && !contactLater) return null;

  var ms = 0;
  /* Relative: "in a couple/few weeks", "in 2 weeks", "in 3 days", "in a month". */
  if (/\bin\s+a\s+few\s+(?:of\s+)?weeks?\b/.test(t)) ms = todayStart + 21 * 86400000;
  else if (/\bin\s+a\s+couple\s+(?:of\s+)?weeks?\b/.test(t)) ms = todayStart + 14 * 86400000;
  if (!ms) {
    var rel = t.match(/\bin\s+(\d{1,3}|a|an|one|two|three|four|five|six)\s+(day|days|week|weeks|month|months)\b/);
    if (rel) {
      var words = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };
      var n = /^\d+$/.test(rel[1]) ? parseInt(rel[1], 10) : (words[rel[1]] || 1);
      if (rel[2].charAt(0) === "d") ms = todayStart + n * 86400000;
      else if (rel[2].charAt(0) === "w") ms = todayStart + n * 7 * 86400000;
      else {
        var td = new Date(Date.UTC(now.y, now.m - 1 + n, now.d));
        ms = etMs(td.getUTCFullYear(), td.getUTCMonth() + 1, td.getUTCDate(), 0, 0);
      }
    }
  }
  /* "next month" / "end of the month" -> first of next month. */
  if (!ms && (/\bnext month\b/.test(t) || /\bend of (?:the )?month\b/.test(t))) {
    ms = etMs(now.m === 12 ? now.y + 1 : now.y, now.m === 12 ? 1 : now.m + 1, 1, 0, 0);
  }

  var mon = "(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)";
  function monthDayMs(mi, dd, plusDays) {
    var yy = now.y + ((mi < now.m || (mi === now.m && dd < now.d)) ? 1 : 0);
    return etMs(yy, mi, dd, 0, 0) + (plusDays || 0) * 86400000;
  }
  /* "after Jan 5" -> Jan 6; "until Jan 5" -> Jan 5. */
  if (!ms) {
    var amd = t.match(new RegExp("\\bafter\\s+" + mon + "\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b"));
    if (amd) {
      var ami = monthIndex(amd[1]), add2 = parseInt(amd[2], 10);
      if (ami >= 1 && add2 >= 1 && add2 <= 31) ms = monthDayMs(ami, add2, 1);
    }
  }
  if (!ms) {
    var and2 = t.match(/\bafter\s+(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
    if (and2) {
      var amo = parseInt(and2[1], 10), ad2 = parseInt(and2[2], 10);
      var ay = and2[3] ? parseInt(and2[3], 10) : now.y;
      if (ay < 100) ay += 2000;
      if (!and2[3] && (amo < now.m || (amo === now.m && ad2 < now.d))) ay = now.y + 1;
      if (amo >= 1 && amo <= 12 && ad2 >= 1 && ad2 <= 31) ms = etMs(ay, amo, ad2, 0, 0) + 86400000;
    }
  }
  /* "after January" (no day) -> Feb 1. */
  if (!ms) {
    var amm = t.match(new RegExp("\\bafter\\s+" + mon + "\\b"));
    if (amm) {
      var ammi = monthIndex(amm[1]);
      if (ammi >= 1) ms = monthNextFirst(ammi);
    }
  }
  /* Explicit month/day or numeric date from parseWhen. */
  if (!ms && parsed.date && /\b(?:january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\b|\d{1,2}\/\d{1,2}/.test(t)) {
    ms = etMs(parsed.date.y, parsed.date.m, parsed.date.d, 0, 0);
  }
  /* Bare day-of-month: "until the 15th". */
  if (!ms && !parsed.date) {
    var dm = t.match(/\b(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)\b/);
    if (dm) {
      var dd3 = parseInt(dm[1], 10);
      if (dd3 >= 1 && dd3 <= 31) {
        var ty2 = now.y, tm2 = now.m;
        if (dd3 <= now.d) { tm2++; if (tm2 > 12) { tm2 = 1; ty2++; } }
        ms = etMs(ty2, tm2, dd3, 0, 0);
      }
    }
  }
  /* Holidays / new year -> Jan 1 (parseWhen's earliest). */
  if (!ms && parsed.earliest && /\b(first of the year|new year|new years|next year|after the holidays|after christmas|beginning of the year)\b/.test(t)) {
    ms = parsed.earliest;
  }
  /* "after Friday" -> the day after that Friday. */
  if (!ms && parsed.date && /\bafter\s+(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/.test(t)) {
    ms = etMs(parsed.date.y, parsed.date.m, parsed.date.d, 0, 0) + 86400000;
  }
  if (!ms && parsed.date) ms = etMs(parsed.date.y, parsed.date.m, parsed.date.d, 0, 0);
  if (!ms && parsed.earliest) ms = parsed.earliest;
  return finish(ms, !!ms);
}

/* A customer who was deferred but now says to go ahead clears the hold. */
function clearsDeferral(norm) {
  return /\b(changed my mind|never ?mind|go ahead|schedule (?:me )?(?:now|today)|book (?:me )?(?:now|today)|available (?:now|today)|ready (?:now|today)|now works|today works|this week works|can (?:schedule|do) (?:it )?(?:now|today))\b/.test(norm);
}

/* If we already offered times, prefer a choice from that list. */
function pickProposed(rec, norm, parsed) {
  var slots = (rec && rec.slots) ? rec.slots.map(function (s) { return Date.parse(s); }) : [];
  slots = slots.filter(function (ms) { return !isNaN(ms); });
  if (!slots.length) return null;

  if (parsed.ordinal != null && slots[parsed.ordinal] != null) return slots[parsed.ordinal];

  if (parsed.dayName != null && parsed.time) {
    var matches = slots.filter(function (ms) {
      var c = etClock(ms);
      return c.dow === parsed.dayName && c.hh === parsed.time.hh && c.mi === parsed.time.mi;
    });
    if (matches.length === 1) return matches[0];
  }
  if (parsed.date && parsed.time) {
    for (var i = 0; i < slots.length; i++) {
      var c2 = etClock(slots[i]);
      if (c2.y === parsed.date.y && c2.m === parsed.date.m && c2.d === parsed.date.d) return slots[i];
    }
  }
  if (parsed.dayName != null) {
    var dm = slots.filter(function (ms) { return etClock(ms).dow === parsed.dayName; });
    if (dm.length && etClock(dm[0]).d === etClock(dm[dm.length - 1]).d) return dm[0];
  }
  if (/\b(yes|works|work for me|sounds good|perfect|that works|ok|okay|sure|book it|let's do it)\b/.test(norm) && slots.length === 1) {
    return slots[0];
  }
  return null;
}

/* Answer one unanswered customer message: book a named free time, otherwise
 * offer real open slots. Returns an action the caller turns into a report line. */
async function handleReply(o, th, stt) {
  var inbox = th.items.slice(stt.lastOut + 1).filter(function (x) { return !x.fromMe; });
  var last = inbox[inbox.length - 1];
  if (!last) return { action: "skip" };

  var raw = cleanInboundText(last);
  if (!raw) return { action: "skip" };
  var key = String(last.full || "") + "|" + raw.slice(0, 60);
  var rec = ST.replies[o.id] || {};
  if (rec.key === key) return { action: "already", rec: rec };

  var ownDigits = digitsOf(o.phone);
  var rawAltNums = extractPhoneNumbers(raw).map(function (x) { return x.digits; })
    .filter(function (d) { return d !== ownDigits; });
  if (rawAltNums.length) {
    rec.contactPhone = rawAltNums[rawAltNums.length - 1];
  } else if (!digitsOf(rec.contactPhone)) {
    var histAlt = findAltNumber(th.items, ownDigits);
    if (histAlt) rec.contactPhone = histAlt;
  }
  var contactDigits = digitsOf(rec.contactPhone) || ownDigits;
  /* Capture an e-mail address the customer sends us (often the property
   * manager's) so later outreach can use it. Mirrors the alt-phone logic:
   * newest mention wins, then fall back to the thread history. */
  var rawEmails = extractEmails(raw).filter(function (e) {
    return e.toLowerCase() !== String(EMAIL_FROM || "").toLowerCase();
  });
  if (rawEmails.length) {
    rec.contactEmail = rawEmails[rawEmails.length - 1];
  } else if (!rec.contactEmail) {
    var histEmail = findAltEmail(th.items, EMAIL_FROM);
    if (histEmail) rec.contactEmail = histEmail;
  }
  var orderAddr = addrShort(o) + (o.zip ? " " + o.zip : "");

  var norm = " " + raw.toLowerCase().replace(/[^a-z0-9:. ]+/g, " ").replace(/\s+/g, " ") + " ";

  function remember(action, extra) {
    rec.key = key;
    rec.action = action;
    rec.at = new Date(NOW).toISOString();
    rec.text = raw.slice(0, 200);
    if (extra) Object.keys(extra).forEach(function (k) { rec[k] = extra[k]; });
    ST.replies[o.id] = rec;
  }

  /* A dated "don't text me until January" is a deferral, not a permanent
   * opt-out; permanent words (unsubscribe / remove me / no more / forever)
   * still win. */
  var deferInfo = parseDeferUntil(raw, NOW);
  var existingDeferMs = deferredUntilMs(o.id);
  if (existingDeferMs && existingDeferMs <= NOW) {
    delete ST.deferredUntil[o.id];
    existingDeferMs = 0;
  }
  var permanentOptOut = /\b(unsubscribe|remove me|no more texts|no more messages|forever|permanently|never text)\b/.test(norm);
  var optOutMatch = /\b(unsubscribe|remove me|do not text|don t text|no more texts|no more messages|stop texting|stop text|stop messaging|stop sending (me )?(texts|messages))\b/.test(norm) ||
      /(^|\s)(please\s+)?stop(\s+please)?\s*[.!]*\s*$/.test(norm);
  if (optOutMatch && !(deferInfo && deferInfo.ms && !permanentOptOut)) {
    ST.optOut[ownDigits || o.id] = { date: ET.today, ts: new Date(NOW).toISOString() };
    if (digitsOf(rec.contactPhone) && digitsOf(rec.contactPhone) !== ownDigits) {
      ST.optOut[digitsOf(rec.contactPhone)] = { date: ET.today, ts: new Date(NOW).toISOString() };
    }
    remember("optout");
    return { action: "optout", raw: raw };
  }

  /* Customer-requested deferral ("can't schedule until Jan 5"): record the
   * resume date, log a NIIS note (recordReply), and stay silent until then.
   * Runs before the human/booked guards so the hold is honored even if a human
   * later messages the thread; an explicit "now works / go ahead" clears it
   * and normal handling (including the human guard) resumes. */
  if (existingDeferMs && existingDeferMs > NOW) {
    if (clearsDeferral(norm)) {
      delete ST.deferredUntil[o.id];
      delete rec.deferredUntil; delete rec.deferUntil; delete rec.deferText; delete rec.deferAssumed;
      existingDeferMs = 0;
    } else if (deferInfo && deferInfo.ms && deferInfo.ms !== existingDeferMs) {
      ST.deferredUntil[o.id] = { until: isoEt(deferInfo.ms), date: ET.today, ts: new Date(NOW).toISOString(), text: raw.slice(0, 200), assumed: !!deferInfo.assumed };
      remember("deferred", { deferredUntil: isoEt(deferInfo.ms), deferText: raw.slice(0, 200), deferAssumed: !!deferInfo.assumed, slots: undefined });
      return { action: "deferred", raw: raw, deferUntil: deferInfo.ms, assumed: !!deferInfo.assumed, updated: true };
    } else {
      remember("deferred", { deferredUntil: isoEt(existingDeferMs), deferText: rec.deferText || raw.slice(0, 200), slots: undefined });
      return { action: "deferred", raw: raw, deferUntil: existingDeferMs, alreadyDeferred: true };
    }
  }
  if (deferInfo && deferInfo.ms) {
    ST.deferredUntil[o.id] = { until: isoEt(deferInfo.ms), date: ET.today, ts: new Date(NOW).toISOString(), text: raw.slice(0, 200), assumed: !!deferInfo.assumed };
    remember("deferred", { deferredUntil: isoEt(deferInfo.ms), deferText: raw.slice(0, 200), deferAssumed: !!deferInfo.assumed, slots: undefined });
    return { action: "deferred", raw: raw, deferUntil: deferInfo.ms, assumed: !!deferInfo.assumed };
  }
  if (deferInfo && deferInfo.intent && deferInfo.explicit && !deferInfo.ms) {
    /* Said "can't until <date>" but the date is today/past or implausible:
     * do not guess a proposal time — hand it to a human. */
    remember("manual", { deferAmbiguous: true });
    return { action: "manual", raw: raw };
  }

  /* A human already answered in this thread after our last automation action
   * (e.g. offered different times by hand). Record the human text and leave
   * the thread alone, but do NOT automatically flag for human review. The
   * operator will decide via /resolve, /close, or /reply whether to hand it off. */
  var recAt = rec.at ? Date.parse(rec.at) : 0;
  var humanOut = humanOutbound(th, recAt || (NOW - 7 * 86400000), 14 * 86400000);
  if (humanOut) {
    rec.key = key;
    rec.humanText = humanOut.text;
    rec.humanDetected = true;
    rec.humanDetectedAt = new Date(NOW).toISOString();
    ST.replies[o.id] = rec;
    return { action: "skip", raw: raw, humanDetected: true };
  }
  // Tapbacks/reactions (emoji like 👍, ❤️, 😊…) are customer responses, not human handovers —
  // a message that is only a reaction is skipped instead of being handed off for human review.
  // Persist the handled signature so the reply job does not re-open the same reaction every run,
  // but never clobber an existing appointment or a pending manual-review action.
  if (isTapbackText(raw)) {
    var tapAt = new Date(NOW).toISOString();
    if (rec.action && rec.action !== "tapback") {
      rec.tapbackAt = tapAt;
      rec.tapbackText = raw.slice(0, 200);
      ST.replies[o.id] = rec;
    } else {
      remember("tapback");
      rec.tapbackAt = tapAt;
      rec.tapbackText = raw.slice(0, 200);
      ST.replies[o.id] = rec;
    }
    return { action: "skip", raw: raw };
  }

  /* Dead-end replies (policy cancelled, won't schedule, not interested, sold,
   * wrong number, ...) cannot be fixed by waiting. Opt the number out and
   * close the order out with the customer's quoted message in the comments. */
  if (isDeadEndReply(norm)) {
    ST.optOut[ownDigits || o.id] = { date: ET.today, ts: new Date(NOW).toISOString() };
    if (digitsOf(rec.contactPhone) && digitsOf(rec.contactPhone) !== ownDigits) {
      ST.optOut[digitsOf(rec.contactPhone)] = { date: ET.today, ts: new Date(NOW).toISOString() };
    }
    remember("deadend");
    return { action: "deadend", raw: raw };
  }

  /* Already on the calendar. A reschedule request ("move it to Thursday
   * 11am", a numbered pick from our reschedule offers, or a concrete new
   * time) is handled automatically: validate the new slot, move the calendar
   * event, update NIIS, and text the customer the new time. Vague requests
   * get fresh reschedule offers; anything else stays manual for Matt. */
  if (rec.booked) {
    var bookedStartMs = rec.booked.start ? Date.parse(rec.booked.start) : 0;
    var parsedR0 = parseWhen(raw, NOW);
    var reschedSlotsMs = (rec.rescheduleSlots || []).map(function (s) { return Date.parse(s); }).filter(function (x) { return !isNaN(x); });
    var bareChoiceR = !!reschedSlotsMs.length &&
      /^(?:option\s*|number\s*|#\s*)?[123](?:\s*(?:works|please|is fine|good|ok|okay))?\s*[.!?]*$/i.test(String(raw || "").trim());
    var pickR = pickProposed({ slots: rec.rescheduleSlots || [] }, norm, parsedR0);
    var targetR = pickR;
    if (targetR == null && parsedR0.date && parsedR0.time) {
      targetR = etMs(parsedR0.date.y, parsedR0.date.m, parsedR0.date.d, parsedR0.time.hh, parsedR0.time.mi);
    }
    if (targetR == null && bookedStartMs) {
      var bc0 = etClock(bookedStartMs);
      if (parsedR0.time && !parsedR0.date) {
        /* "move it to 11am" - same day as the current booking, new time. */
        targetR = etMs(bc0.y, bc0.m, bc0.d, parsedR0.time.hh, parsedR0.time.mi);
      } else if (!parsedR0.time) {
        /* "sometime 11-12" / "between 11 and 12" on the booked day. */
        var rng = norm.match(/\b(\d{1,2})\s*(?:-|to)\s*(\d{1,2})\s*(am|pm)?\b/);
        if (rng && !/\d{1,2}\/\d{1,2}/.test(norm)) {
          var rh = parseInt(rng[1], 10);
          var rmid = rng[3] || (/\bafternoon\b/.test(norm) ? "pm" : "");
          if (rmid === "pm" && rh < 12) rh += 12;
          if (rh >= 9 && rh < 17) targetR = etMs(bc0.y, bc0.m, bc0.d, rh, 0);
        }
      }
    }
    var wantsReschedR = isRescheduleIntent(norm) || bareChoiceR || pickR != null ||
      (targetR != null && targetR !== bookedStartMs && !!(parsedR0.date || parsedR0.time));
    var cancelOnlyR = /\bcancel\b/.test(norm) && targetR == null && !bareChoiceR;
    if (!wantsReschedR || cancelOnlyR) {
      remember("booked-manual");
      return { action: "manual", raw: raw };
    }
    /* A reschedule request often repeats the current booking ("I have an appt
     * Jan 12 at 9; can we move it?"). That is not a dead end: drop the echoed
     * old time and fall through to offering fresh reschedule slots. */
    if (targetR != null && bookedStartMs && targetR === bookedStartMs) {
      if (wantsReschedR) targetR = null;
      else {
        remember("booked-manual", { rescheduleSameTime: true });
        return { action: "manual", raw: raw };
      }
    }
    /* "a week or more later" / "a week later" is relative to the current
     * booking when one is known. It may land beyond the 14-day horizon; the
     * fallback below still offers the next open slots inside the window. */
    if (bookedStartMs && /\b(?:a|one|1)\s+week(?:\s+or\s+more)?\s+(?:later|out)\b|\bweek\s+or\s+more\s+later\b/.test(norm)) {
      var weekLater = bookedStartMs + 7 * 86400000;
      if (parsedR0.earliest && parsedR0.earliest < weekLater) parsedR0.earliest = weekLater;
      if (!parsedR0.earliest) parsedR0.earliest = weekLater;
      parsedR0.latest = Math.max(parsedR0.latest || 0, weekLater + 86400000);
      parsedR0.date = null;
      parsedR0.time = null;
    }

    /* Concrete new time: move it if the slot is valid and free. */
    if (targetR != null && validSlot(targetR)) {
      if (DRY) {
        remember("dry-reschedule", { rescheduleSlots: [isoEt(targetR)] });
        return { action: "dry-reschedule", start: targetR, oldStart: bookedStartMs, raw: raw };
      }
      var xr = await executeReschedule(o, rec, targetR, contactDigits);
      if (!xr.ok) {
        if (xr.err !== "conflict" && xr.err !== "invalid-slot") {
          remember("error", { err: "reschedule:" + xr.err });
          return { action: "error", note: "reschedule:" + xr.err, raw: raw };
        }
        /* slot taken/invalid - fall through and offer fresh times below */
      } else {
        remember("rescheduled", {
          booked: { id: xr.eventId, start: isoEt(xr.start) }, slots: [isoEt(xr.start)],
          prevBookedStart: xr.oldStart ? isoEt(xr.oldStart) : "", textOk: xr.textOk,
          niisOk: xr.niisOk, niisErr: xr.niisErr || "", contactAddr: orderAddr
        });
        return {
          action: "rescheduled", start: xr.start, oldStart: xr.oldStart, eventId: xr.eventId,
          textOk: xr.textOk, niisOk: xr.niisOk, niisErr: xr.niisErr || "", niisNote: xr.niisNote, raw: raw
        };
      }
    }

    /* No usable concrete time (or it was taken): offer reschedule times in
     * the requested window. The customer picks with a number or a time. */
    var fromR = Math.max(parsedR0.earliest || 0, NOW + LEAD_MIN * 60000);
    var toR = parsedR0.latest && parsedR0.latest > fromR ? parsedR0.latest : bookingHorizonEndMs();
    if (parsedR0.date && !parsedR0.time && toR < fromR + 86400000) toR = fromR + 86400000;
    var busyR = await gcalBusy(fromR, toR + 86400000);
    if (busyR == null) { remember("error", { err: "calendar-unavailable" }); return { action: "error", note: "calendar-unavailable", raw: raw }; }
    busyR = busyWithoutOwn(busyR, bookedStartMs, bookedStartMs + VISIT_MIN * 60000, rec.booked.id);
    var wantR = /\bmorning\b/.test(norm) ? "am" : (/\bafternoon\b/.test(norm) ? "pm" : "");
    var perDayR = (parsedR0.date && !parsedR0.time) ? 2 : 1;
    var anchorsR = getSameAddressAnchors(orderAddr, o.id);
    var rawSlotsR = await openSlots(busyR, fromR, toR, wantR ? 8 : 3, perDayR, orderAddr, anchorsR);
    if (bookedStartMs) rawSlotsR = rawSlotsR.filter(function (ms) { return ms !== bookedStartMs; });
    var slotsR = rawSlotsR;
    if (wantR) {
      slotsR = rawSlotsR.filter(function (ms) {
        var c = etClock(ms);
        return wantR === "am" ? c.hh < 12 : c.hh >= 12;
      }).slice(0, 3);
      if (!slotsR.length) slotsR = rawSlotsR.slice(0, 3);
    }
    if (!slotsR.length) {
      var fR = Math.max(toR, NOW + LEAD_MIN * 60000);
      var tR = bookingHorizonEndMs();
      if (fR > tR) fR = NOW + LEAD_MIN * 60000; /* asked beyond 14 days: offer the next 14 days */
      var busyR3 = await gcalBusy(fR, tR + 86400000);
      if (busyR3 != null) {
        slotsR = await openSlots(busyWithoutOwn(busyR3, bookedStartMs, bookedStartMs + VISIT_MIN * 60000, rec.booked.id), fR, tR, 6, 1, orderAddr, anchorsR);
        if (bookedStartMs) slotsR = slotsR.filter(function (ms) { return ms !== bookedStartMs; });
        slotsR = slotsR.slice(0, 3);
      }
    }
    if (!slotsR.length) { remember("error", { err: "no-open-slots" }); return { action: "error", note: "no-open-slots", raw: raw }; }
    if (DRY) { remember("dry-reschedule-propose", { rescheduleSlots: slotsR.map(isoEt) }); return { action: "dry-reschedule-propose", slots: slotsR, oldStart: bookedStartMs, raw: raw }; }
    var prR = await sendToContact(gvTab, contactDigits, rescheduleProposalText(o, slotsR), contactDigits === ownDigits, { kind: "reschedule-offer", orderId: o.id, detail: "Reschedule time options" });
    if (!prR || !prR.ok) {
      remember("reschedule-propose-failed");
      return { action: "error", note: "text:" + ((prR && prR.err) || "unverified"), raw: raw };
    }
    remember("reschedule-proposed", { rescheduleSlots: slotsR.map(isoEt), slots: bookedStartMs ? [isoEt(bookedStartMs)] : undefined, textOk: true });
    return { action: "reschedule-proposed", slots: slotsR, oldStart: bookedStartMs, textOk: true, raw: raw };
  }

  var choiceReply = !!(rec && rec.slots && rec.slots.length) &&
    /^(?:option\s*|number\s*|#\s*)?[123](?:\s*(?:works|please|is fine|good|ok|okay))?\s*[.!?]*$/i.test(String(raw || "").trim());
  var wants = choiceReply || rawAltNums.length > 0 || /\b(schedul|appointment|appt|available|availability|come by|come out|come over|stop by|visit|inspect|photos?|morning|afternoon|noon|monday|tuesday|wednesday|thursday|friday|saturday|january|february|march|april|may|june|july|august|september|october|november|december)\b/.test(norm) ||
    /\b\d{1,2}(:\d{2})?\s*(am|pm)\b/.test(norm);
  var negative = /\b(not interested|no thanks|no thank you|sold|already (booked|scheduled|done|completed|handled)|cancel|wrong number)\b/.test(norm);
  if (!wants || negative) {
    remember("manual");
    return { action: "manual", raw: raw };
  }

  var parsed = parseWhen(raw, NOW);
  var startMs = pickProposed(rec, norm, parsed);
  if (startMs == null && parsed.date && parsed.time) {
    startMs = etMs(parsed.date.y, parsed.date.m, parsed.date.d, parsed.time.hh, parsed.time.mi);
  }

  if (startMs != null && validSlot(startMs)) {
    var sc0 = etClock(startMs);
    var sDay0 = etMs(sc0.y, sc0.m, sc0.d, 0, 0);
    var busy = await gcalBusy(sDay0 - 6 * 3600000, sDay0 + 30 * 3600000);
    if (busy == null) { remember("error", { err: "calendar-unavailable" }); return { action: "error", note: "calendar-unavailable", raw: raw }; }
    await prefetchTravel(orderAddr, busy);
    if (!slotTravelConflicts(busy, orderAddr, startMs, startMs + VISIT_MIN * 60000).length) {
      if (DRY) { remember("dry-book", { slots: [isoEt(startMs)] }); return { action: "dry-book", start: startMs, raw: raw }; }
      var bk = await gcalBook(o, startMs, contactDigits);
      if (!bk.ok) { remember("error", { err: "book:" + bk.err }); return { action: "error", note: "book:" + bk.err, raw: raw }; }
      busyCache = null;
      var sr = await sendToContact(gvTab, contactDigits, confirmText(o, startMs), contactDigits === ownDigits, { kind: "booking-confirm", orderId: o.id, detail: "Booking confirmation" });
      remember("booked", { booked: { id: bk.id, start: isoEt(startMs) }, slots: [isoEt(startMs)], textOk: !!(sr && sr.ok), contactAddr: orderAddr });
      return { action: "booked", start: startMs, textOk: !!(sr && sr.ok), eventId: bk.id, raw: raw };
    }
    /* named time is taken - offer fresh options instead */
  }

  var fromMs = Math.max(parsed.earliest || 0, NOW + LEAD_MIN * 60000);
  var toMs = parsed.latest && parsed.latest > fromMs ? parsed.latest : bookingHorizonEndMs();
  var perDay = 1;
  if (parsed.date && !parsed.time) { perDay = 2; if (toMs < fromMs + 86400000) toMs = fromMs + 86400000; }

  var busy2 = await gcalBusy(fromMs, toMs + 86400000);
  if (busy2 == null) { remember("error", { err: "calendar-unavailable" }); return { action: "error", note: "calendar-unavailable", raw: raw }; }
  var want = /\bmorning\b/.test(norm) ? "am" : (/\bafternoon\b/.test(norm) ? "pm" : "");
  var anchors = getSameAddressAnchors(orderAddr, o.id);
  var rawSlots = await openSlots(busy2, fromMs, toMs, want ? 8 : 3, perDay, orderAddr, anchors);
  var slots = rawSlots;
  if (want) {
    slots = rawSlots.filter(function (ms) {
      var c = etClock(ms);
      return want === "am" ? c.hh < 12 : c.hh >= 12;
    }).slice(0, 3);
    if (!slots.length) slots = rawSlots.slice(0, 3);
  }

  if (!slots.length) {
    var f2 = Math.max(toMs, NOW + LEAD_MIN * 60000);
    var t2 = bookingHorizonEndMs();
    if (f2 > t2) f2 = NOW + LEAD_MIN * 60000; /* asked beyond 14 days: offer the next 14 days */
    var busy3 = await gcalBusy(f2, t2 + 86400000);
    if (busy3 != null) slots = await openSlots(busy3, f2, t2, 3, 1, orderAddr, anchors);
  }
  if (!slots.length) { remember("error", { err: "no-open-slots" }); return { action: "error", note: "no-open-slots", raw: raw }; }

  if (DRY) { remember("dry-propose", { slots: slots.map(isoEt) }); return { action: "dry-propose", slots: slots, raw: raw }; }

  var pr = await sendToContact(gvTab, contactDigits, proposalText(o, slots), contactDigits === ownDigits, { kind: "time-options", orderId: o.id, detail: "Proposed appointment times" });
  if (!pr || !pr.ok) {
    /* Keep the same message eligible so the next run can try the text again. */
    remember("propose-failed");
    return { action: "error", note: "text:" + ((pr && pr.err) || "unverified"), raw: raw };
  }
  remember("proposed", { slots: slots.map(isoEt), textOk: true });
  return { action: "proposed", slots: slots, textOk: true, raw: raw };
}

/* The GV conversation list is cheap to read and puts new replies on top, so it
 * catches fresh replies without opening all 47 threads. */
async function replyScan(byPhone, maxReads) {
  /* No customer texts overnight: leave new replies unhandled so the first
   * in-hours reply run answers them (state/signatures are not touched). */
  if (!DRY && !isCustomerTextHoursET(NOW)) return 0;
  var items = [];
  for (var i = 0; i < 8; i++) {
    try { items = await ev(gvTab, "(" + p_threadList.toString() + ")()") || []; } catch (e) { items = []; }
    if (items.length) break;
    if (!canStart(18000)) break;
    await w(gvTab, 800);
  }
  var reads = 0;
  for (var k = 0; k < items.length && reads < maxReads; k++) {
    var it = items[k];
    if (!it || !it.phone || it.outbound) continue;
    var o = byPhone[it.phone];
    if (!o) continue;
    var sig = String(it.when || "") + "|" + String(it.body || "");
    var known = ST.replies[o.id];
    /* Track handled signatures per thread: the customer may move the
     * conversation to an alternate contact number, leaving the original thread's
     * last message unchanged. */
    if (known && (known.listSig === sig || (known.sigs && known.sigs[sig]))) continue;
    if (!canStart(IS_REPLY ? 9000 : 16000)) break;
    reads++;
    var th = await readThread(gvTab, it.phone);
    var stt = latestInbound(th);
    if (!stt.inbound) continue;
    await recordReply(o, th, stt);
    var rr = ST.replies[o.id];
    if (rr && rr.action !== "error" && rr.action !== "propose-failed") {
      if (!rr.sigs || typeof rr.sigs !== "object") rr.sigs = {};
      if (rr.listSig && rr.listSig !== sig) rr.sigs[rr.listSig] = true;
      rr.sigs[sig] = true;
      rr.listSig = sig;
      var sigKeys = Object.keys(rr.sigs);
      if (sigKeys.length > 10) sigKeys.slice(0, sigKeys.length - 10).forEach(function (sk) { delete rr.sigs[sk]; });
    }
  }
  return reads;
}

/* One place that answers a reply, records the outcome and logs the NIIS attempt. */
async function recordReply(o, th, stt) {
  repliedSet.add(o.id);
  var r = await handleReply(o, th, stt);
  var rrec = ST.replies[o.id] || {};
  var alt = digitsOf(rrec.contactPhone) || findAltNumber(th.items, digitsOf(o.phone));
  var suf = alt && alt !== digitsOf(o.phone) ? " alt " + alt : "";

  if (r.action === "booked") {
    STATS.replyBooked.push(o.id + " -> " + fmtDay(r.start) + " " + fmtTime(r.start) + suf + (r.textOk ? "" : " [confirm text failed]"));
  } else if (r.action === "dry-book") {
    STATS.replyBooked.push(o.id + " -> " + fmtDay(r.start) + " " + fmtTime(r.start) + " (dry)");
  } else if (r.action === "proposed") {
    STATS.replyProposed.push(o.id + suf + " (" + r.slots.length + (r.textOk ? "" : ", text failed") + ")");
  } else if (r.action === "dry-propose") {
    STATS.replyProposed.push(o.id + " (" + r.slots.length + " times (dry))");
  } else if (r.action === "rescheduled") {
    STATS.replyRescheduled.push(o.id + " moved " + fmtDay(r.oldStart) + " " + fmtTime(r.oldStart) + " -> " +
      fmtDay(r.start) + " " + fmtTime(r.start) + suf + (r.textOk ? "" : " [confirm text failed]") +
      (r.niisOk ? "" : " [NIIS update failed: " + (r.niisErr || "?") + "]"));
    if (!r.niisOk) {
      notifyLines.push("Appointment rescheduled on calendar but NIIS update failed: " + orderAlertContext(o, alt || o.phone) +
        " | New time: " + fmtDay(r.start) + " at " + fmtTime(r.start) + " | Please correct NIIS manually." +
        (alertMessageText(r.raw) ? ' | Customer said: "' + alertMessageText(r.raw) + '"' : ""));
    }
    if (!r.textOk) {
      notifyLines.push("Appointment rescheduled but the customer confirmation text failed: " + orderAlertContext(o, alt || o.phone) +
        " | New time: " + fmtDay(r.start) + " at " + fmtTime(r.start) + " | Please text the customer manually." +
        textReplyOption(o.id));
    }
  } else if (r.action === "dry-reschedule") {
    STATS.replyRescheduled.push(o.id + " would move " + fmtDay(r.oldStart) + " -> " + fmtDay(r.start) + " " + fmtTime(r.start) + " (dry)");
  } else if (r.action === "reschedule-proposed") {
    STATS.replyRescheduleProposed.push(o.id + suf + " (" + r.slots.length + " new times offered)");
  } else if (r.action === "dry-reschedule-propose") {
    STATS.replyRescheduleProposed.push(o.id + " (" + r.slots.length + " new times (dry))");
  } else if (r.action === "manual") {
    STATS.replyManual.push(o.id + suf);
    if (r.human) STATS.humanHold.push(o.id + suf);
  } else if (r.action === "deferred") {
    if (!r.alreadyDeferred) {
      STATS.replyDeferred.push(o.id + " until " + fmtDay(r.deferUntil) + (r.assumed ? " (assumed)" : "") + (r.updated ? " (updated)" : "") + suf);
    }
  } else if (r.action === "optout") {
    STATS.optedOut.push(o.id + (r.raw ? ' "' + r.raw.slice(0, 50) + '"' : ""));
    if (!DRY) await closeDeadEndOrder(o, r.raw);
  } else if (r.action === "deadend") {
    STATS.replyDeadEnd.push(o.id + (r.raw ? ' "' + r.raw.slice(0, 50) + '"' : ""));
    if (!DRY) await closeDeadEndOrder(o, r.raw);
  } else if (r.action === "error") {
    STATS.replyErrors.push(o.id + ":" + r.note);
  }

  if ((r.action === "booked" || r.action === "proposed") && !DRY) {
    if (canStart(9000)) {
      var lr = await logAttempt(niisTab, o.id);
      niisTab = lr.tab || niisTab;
      STATS.replyLogged.push(o.id);
      replyLogIds.push(o.id);
    } else {
      ST.pendingLog[o.id] = { date: ET.today, ts: new Date(NOW).toISOString() };
    }
  }
  /* Reschedule audit note: when the setAppt form update failed, executeReschedule
   * already tried a log note; make sure one is queued if budget ran out. */
  if (r.action === "rescheduled" && !r.niisOk && !DRY) {
    var rnote = r.niisNote || ("Appointment rescheduled to " + fmtDay(r.start) + " " + fmtTime(r.start) + ". (Automated reschedule)");
    if (canStart(9000)) {
      var rlr = await logAttempt(niisTab, o.id, rnote);
      niisTab = rlr.tab || niisTab;
      STATS.replyLogged.push(o.id);
      replyLogIds.push(o.id);
    } else {
      ST.pendingLog[o.id] = { date: ET.today, ts: new Date(NOW).toISOString(), note: rnote };
    }
  }
  /* Deferral note in NIIS: record the customer's requested wait date so a
   * human sees it in the order notes (and a failed log retries via pendingLog). */
  if (r.action === "deferred" && !r.alreadyDeferred && !DRY) {
    var dnote = "Customer asked to wait until " + fmtDay(r.deferUntil) + " before scheduling. Do not text until then. (Automated deferral)";
    if (canStart(9000)) {
      var dlr = await logAttempt(niisTab, o.id, dnote);
      niisTab = dlr.tab || niisTab;
      STATS.replyLogged.push(o.id);
      replyLogIds.push(o.id);
    } else {
      ST.pendingLog[o.id] = { date: ET.today, ts: new Date(NOW).toISOString(), note: dnote };
    }
  }
  return r;
}

const TG_HELP = "NIIS bot commands:\n" +
  "/status - queue, texts today, pending logs, held replies\n" +
  "/text <orderId> - send the standard text to that order now\n" +
  "/reply <orderId> <message> - send a custom text to that order's thread\n" +
  "/defer <orderId> <YYYY-MM-DD> - stop contacting an order until that date (e.g. /defer 7480446 2026-12-25)\n" +
  "/undefer <orderId> - clear a deferral so the order resumes normal contact\n" +
  "/reschedule <orderId> <date time> - move a booked appointment (e.g. /reschedule 7480446 2026-12-17 11:00)\n" +
  "/close <orderId> [comment] - close the order out in NIIS (default comment: Insured states, \"...\")\n" +
  "/resolve <orderId> - mark a manual reply handled (clears it from the review queue)\n" +
  "/pause - pause all automation work (replies included)\n" +
  "/resume - resume work\n" +
  "/alerts on|off - toggle attention alerts\n" +
  "/help - this list";

/* /text handler: mirrors the cold loop's guards so a forced text can never
 * double-text, hit an opt-out/DNT, or fight the reply flow. On success the
 * order is marked manual in reply state, which makes the cold job hold it. */
async function tgForceText(byId, id) {
  if (!id) return "Usage: /text <orderId>";
  var o = byId[id];
  if (!o) return "Order " + id + " is not in the unscheduled queue.";
  var d = digitsOf(o.phone);
  if (!d) return "Order " + id + " has no phone number.";
  if (o.dnt) return "Order " + id + " is DO NOT TEXT - not sending.";
  if (isOptOut(o, d)) return "That number asked not to be texted - not sending.";
  var rec = replyRec(id);
  if (rec && rec.booked) return "Order " + id + " is already booked.";
  if (isDeferredNow(id)) return "Order " + id + " is deferred until " + fmtDay(deferredUntilMs(id)) + " per customer request - not sending.";
  if (replyHold(rec)) return "Order " + id + " is held by the reply flow right now.";
  var th = await readThreadCached(gvTab, d);
  var stt = latestInbound(th);
  if (stt.inbound) return "Customer on order " + id + " already replied - the reply flow owns that thread.";
  if (stt.lastOut >= 0) {
    var lo = th.items[stt.lastOut];
    if (!lo.full || isTodayEt(fullDateMs(lo.full))) return "Order " + id + " was already texted today.";
  }
  var sres = (th.items.length === 0)
    ? await sendNewThread(gvTab, d, msgFor(o), { kind: "manual-text", orderId: id, detail: "Manual text via Telegram /text" })
    : await sendExistingThread(gvTab, d, msgFor(o), { kind: "manual-text", orderId: id, detail: "Manual text via Telegram /text" });
  if (!sres || !sres.ok) return "Send failed for order " + id + ": " + ((sres && sres.err) || "unverified") + ".";
  ST.replies[id] = { action: "manual", at: new Date(NOW).toISOString(), key: "tg-text|" + id, text: "Manual text sent via Telegram /text" };
  if (canStart(9000)) {
    var lr2 = await logAttempt(niisTab, id);
    niisTab = lr2.tab || niisTab;
    return "Texted order " + id + " (" + d + ") and logged the attempt.";
  }
  ST.pendingLog[id] = { date: ET.today, ts: new Date(NOW).toISOString() };
  return "Texted order " + id + " (" + d + "); attempt log queued for next run.";
}

/* /reply handler: send a custom message to the order's thread over Google Voice. */
async function tgReply(byId, arg) {
  var m = String(arg || "").trim().match(/^(\d{5,})\s+([\s\S]+)$/);
  if (!m) return "Usage: /reply <orderId> <message>";
  var id = m[1], msg = m[2].trim();
  if (!msg) return "Usage: /reply <orderId> <message>";
  var o = byId[id];
  var rec = ST.replies[id] || {};
  var d = digitsOf((o && o.phone) || rec.contactPhone || "");
  if (!d) return "Order " + id + " has no phone number to reply to.";
  if (DRY) return "Dry run - not replying to order " + id + ".";
  var res = await sendToContact(gvTab, d, msg, false, { kind: "manual-reply", orderId: id, detail: "Manual reply via Telegram /reply" });
  if (!res || !res.ok) return "Send failed for order " + id + ": " + ((res && res.err) || "unverified") + ".";
  ST.replies[id] = { action: "manual", human: true, at: new Date(NOW).toISOString(), key: "tg-reply|" + id + "|" + msg.slice(0, 40), text: msg.slice(0, 200), by: "telegram", resolved: true };
  ST.resolvedManual[id] = new Date(NOW).toISOString();
  var note = "Manual text reply via Telegram: " + msg.slice(0, 160);
  if (canStart(9000)) {
    var lr = await logAttempt(niisTab, id, note);
    niisTab = lr.tab || niisTab;
    return "Replied to order " + id + " (" + d + "): " + msg.slice(0, 80);
  }
  ST.pendingLog[id] = { date: ET.today, ts: new Date(NOW).toISOString(), note: note };
  return "Replied to order " + id + " (" + d + "); attempt log queued for next run.";
}

/* /close handler: close out an order in NIIS. Default comment quotes the
 * customer's last reply: Insured states, "<message>". */
async function tgClose(byId, arg) {
  var m = String(arg || "").trim().match(/^(\d{5,})(?:\s+([\s\S]+))?$/);
  if (!m) return "Usage: /close <orderId> [comment]";
  var id = m[1];
  var custom = (m[2] || "").trim();
  var o = byId[id];
  var rec = ST.replies[id] || {};
  var raw = rec.text && !/^Manual /i.test(rec.text) ? rec.text : "";
  var comment = custom || insuredStatesComment(raw);
  if (DRY) return "Dry run - not closing order " + id + ".";
  var cr = await closeOrder(niisTab, id, comment);
  if (!cr.ok) return "Close failed for order " + id + ": " + (cr.err || "unknown") + ".";
  ST.closed[id] = { date: ET.today, ts: new Date(NOW).toISOString(), url: cr.url || "", reason: "telegram" };
  ST.resolvedManual[id] = new Date(NOW).toISOString();
  var d = digitsOf((o && o.phone) || rec.contactPhone || "");
  if (d) ST.optOut[d] = { date: ET.today, ts: new Date(NOW).toISOString(), by: "telegram-close" };
  ST.replies[id] = Object.assign({}, rec, { action: "closed", at: new Date(NOW).toISOString(), text: rec.text || "Closed via Telegram", key: rec.key || ("tg-close|" + id) });
  try { await nav(niisTab, NIIS_BASE + "/calendar/schedAppts.cfm"); await w(niisTab, 900); } catch (e) {}
  return "Closed out order " + id + " in NIIS. Comment: " + comment;
}

/* /resolve handler: acknowledge a manual reply without closing the order. */
function tgResolve(arg) {
  var m = String(arg || "").trim().match(/^(\d{5,})/);
  if (!m) return "Usage: /resolve <orderId>";
  var id = m[1];
  ST.resolvedManual[id] = new Date(NOW).toISOString();
  if (ST.replies[id]) {
    ST.replies[id].resolvedAt = new Date(NOW).toISOString();
    ST.replies[id].resolved = true;
  }
  return "Marked order " + id + " handled/resolved. Use /close " + id + " to close it out in NIIS.";
}

/* /reschedule handler: move a booked order's appointment to a new time,
 * e.g. "/reschedule 7480446 2026-12-17 11:00" or "/reschedule 7480446 Thu 11am"
 * (a bare time uses the current booking's day). Validates the slot, moves the
 * calendar event, updates NIIS, and texts the customer the new time. */
async function tgReschedule(arg) {
  var text = String(arg || "").trim();
  var idm = text.match(/\b(\d{5,})\b/);
  if (!idm) return "Usage: /reschedule <orderId> <date time> (e.g. /reschedule 7480446 2026-12-17 11:00)";
  var id = idm[1];
  var rec = ST.replies[id];
  if (!rec || !rec.booked) return "Order " + id + " has no booked appointment to reschedule.";
  if (DRY) return "Dry run - not rescheduling order " + id + ".";
  var rest = text.replace(idm[0], " ").replace(/\s+/g, " ").trim();
  var bookedMs = rec.booked.start ? Date.parse(rec.booked.start) : 0;
  var targetMs = null;
  var isoM = rest.match(/(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?/);
  if (isoM && isoM[4] != null) {
    targetMs = etMs(parseInt(isoM[1], 10), parseInt(isoM[2], 10), parseInt(isoM[3], 10), parseInt(isoM[4], 10), parseInt(isoM[5], 10));
  } else {
    var p = parseWhen(rest, NOW);
    if (p.date && p.time) targetMs = etMs(p.date.y, p.date.m, p.date.d, p.time.hh, p.time.mi);
    else if (p.time && bookedMs) {
      var bc = etClock(bookedMs);
      targetMs = etMs(bc.y, bc.m, bc.d, p.time.hh, p.time.mi);
    }
  }
  if (targetMs == null || isNaN(targetMs)) {
    return "Could not parse a date+time from \"" + rest.slice(0, 60) + "\". Currently booked: " +
      (bookedMs ? fmtDay(bookedMs) + " at " + fmtTime(bookedMs) : "?") + ". Try /reschedule " + id + " 2026-12-17 11:00.";
  }
  if (!validSlot(targetMs)) {
    return "That time (" + fmtDay(targetMs) + " " + fmtTime(targetMs) + ") is not a bookable slot (Tue/Thu 9-5, on the hour/half hour, at least 2h ahead, within 14 days, not today). Nothing changed.";
  }
  var ord = null;
  var evs = await gcalSyncableEvents();
  if (evs) for (var ei = 0; ei < evs.length; ei++) {
    if (evs[ei].orderId === id) {
      ord = { id: id, phone: evs[ei].phone, address: evs[ei].address || evs[ei].location || "", city: "", zip: "" };
      break;
    }
  }
  if (!ord) ord = { id: id, phone: digitsOf(rec.contactPhone) || "", address: "", city: "", zip: "" };
  var dest = digitsOf(rec.contactPhone) || digitsOf(ord.phone);
  var xr = await executeReschedule(ord, rec, targetMs, dest);
  if (!xr.ok) {
    if (xr.err === "conflict") return "That slot (" + fmtDay(targetMs) + " " + fmtTime(targetMs) + ") conflicts with another appointment, including drive time between addresses. Nothing changed.";
    if (xr.err === "already-that-time") return "Order " + id + " is already at " + fmtDay(targetMs) + " " + fmtTime(targetMs) + ".";
    return "Reschedule failed for order " + id + ": " + xr.err + ". Nothing changed (or calendar already moved - check NIIS).";
  }
  rec.action = "rescheduled";
  rec.at = new Date(NOW).toISOString();
  rec.textOk = xr.textOk; rec.niisOk = xr.niisOk; rec.niisErr = xr.niisErr || "";
  ST.replies[id] = rec;
  return "Rescheduled order " + id + ": " + fmtDay(xr.oldStart) + " " + fmtTime(xr.oldStart) + " -> " +
    fmtDay(xr.start) + " " + fmtTime(xr.start) + "." +
    (xr.textOk ? " Customer texted the new time." : " WARNING: customer confirmation text failed - please text them.") +
    (xr.niisOk ? " NIIS updated." : " WARNING: NIIS update failed (" + (xr.niisErr || "?") + ") - please correct NIIS manually.");
}

/* Poll Telegram for commands from whitelisted chats and act on up to two per
 * run. The offset advances only past handled/ignored updates, so a command
 * that arrives when the run is out of budget is retried next run. /pause is a
 * state flag (not automation.pause) so /resume is always reachable. */
async function pollTelegramCommands(queue) {
  var updates = await tgApi("getUpdates", { offset: ST.tgOffset || 0, timeout: 0, limit: 50, allowed_updates: ["message", "callback_query"] });
  if (!updates || !updates.length) return;
  var byId = {};
  for (var qi = 0; qi < (queue || []).length; qi++) byId[queue[qi].id] = queue[qi];
  var handled = 0;
  for (var ui = 0; ui < updates.length; ui++) {
    var u = updates[ui];
    if (u.callback_query) {
      var cq = u.callback_query || {};
      var cqMsg = cq.message || {};
      var cqChat = (cqMsg.chat && cqMsg.chat.id != null) ? String(cqMsg.chat.id) : "";
      if (!cqChat || TG_CHATS.indexOf(cqChat) < 0) { ST.tgOffset = (u.update_id || 0) + 1; continue; }
      if (handled >= 2 || !canStart(14000)) break;
      var cqData = String(cq.data || "");
      if (cqData.indexOf("fwd:") === 0) {
        try {
          var fres = await forwardAlertToMatt(cqData.slice(4));
          await tgApi("answerCallbackQuery", { callback_query_id: cq.id, text: fres.ok ? "Sent to Matt by text." : ("Forward failed: " + (fres.err || "error")) });
          if (fres.ok) {
            try { await tgApi("editMessageReplyMarkup", { chat_id: cqChat, message_id: cqMsg.message_id, reply_markup: { inline_keyboard: [] } }); } catch (e) {}
            await tgSend(cqChat, "Alert forwarded to Matt by Google Voice text.");
          } else {
            await tgSend(cqChat, "Could not forward alert to Matt: " + (fres.err || "error"));
          }
        } catch (e) {
          await tgApi("answerCallbackQuery", { callback_query_id: cq.id, text: "Forward error" });
        }
      } else {
        await tgApi("answerCallbackQuery", { callback_query_id: cq.id, text: "Unknown action" });
      }
      ST.tgOffset = (u.update_id || 0) + 1;
      handled++;
      continue;
    }
    var m = u.message || {};
    var chatId = (m.chat && m.chat.id != null) ? String(m.chat.id) : "";
    var text = String(m.text || "").trim();
    if (!chatId || TG_CHATS.indexOf(chatId) < 0 || !text) { ST.tgOffset = (u.update_id || 0) + 1; continue; }
    if (handled >= 2 || !canStart(12000)) break; /* defer: offset stays before this update */
    var parts = text.split(/\s+/);
    var cmd = parts[0].toLowerCase().replace(/@\S+$/, "");
    var arg = parts.slice(1).join(" ").trim();
    var reply = "";
    try {
      if (cmd === "/help" || cmd === "/start") {
        reply = TG_HELP;
      } else if (cmd === "/status") {
        var manualIds = Object.keys(ST.replies || {}).filter(function (k) { return ST.replies[k] && ST.replies[k].action === "manual"; });
        var proposedIds = Object.keys(ST.replies || {}).filter(function (k) { return ST.replies[k] && ST.replies[k].action === "proposed"; });
        var coldLine = "";
        try {
          var lres = await tools.automation.list();
          var cl = null;
          var al = (lres && lres.automations) || [];
          for (var ai = 0; ai < al.length; ai++) { if (al[ai].name === "NIIS Cold Texting") { cl = al[ai]; break; } }
          if (cl && cl.state) {
            var cs = cl.state;
            var tc = Object.keys(cs.texted || {}).filter(function (k) { return cs.texted[k] && cs.texted[k].date === ET.today; }).length;
            coldLine = "\nCold today: " + tc + " texted, pending logs: " + Object.keys(cs.pendingLog || {}).length + ", closed total: " + Object.keys(cs.closed || {}).length;
          }
        } catch (e) { coldLine = "\nCold status unavailable."; }
        reply = "NIIS status " + ET.hhmm + " ET\n" +
          "Queue: " + (queue || []).length + " unscheduled\n" +
          "Paused: " + (ST.paused ? "YES" : "no") + " | Alerts: " + (ST.alertsOff ? "off" : "on") + "\n" +
          "Held replies: " + Object.keys(ST.replies || {}).length + " (manual: " + (manualIds.join(", ") || "none") + "; proposed: " + (proposedIds.join(", ") || "none") + ")\n" +
          "Opt-out numbers: " + Object.keys(ST.optOut || {}).length + "\n" +
          "Pending attempt logs (reply job): " + Object.keys(ST.pendingLog || {}).length + coldLine;
      } else if (cmd === "/pause") {
        ST.paused = true;
        reply = "Paused. No texts, replies, or logs until you send /resume.";
      } else if (cmd === "/resume") {
        ST.paused = false;
        reply = "Resumed. Work continues on the normal schedule.";
      } else if (cmd === "/alerts") {
        if (arg === "off") { ST.alertsOff = true; reply = "Alerts off. (Note: this very reply is the last one until /alerts on.)"; }
        else if (arg === "on") { ST.alertsOff = false; reply = "Alerts on."; }
        else reply = "Usage: /alerts on|off (currently " + (ST.alertsOff ? "off" : "on") + ")";
      } else if (cmd === "/text") {
        reply = await tgForceText(byId, arg);
      } else if (cmd === "/reply") {
        reply = await tgReply(byId, arg);
      } else if (cmd === "/close") {
        reply = await tgClose(byId, arg);
      } else if (cmd === "/resolve") {
        reply = tgResolve(arg);
      } else if (cmd === "/defer") {
        // /defer <orderId> [YYYY-MM-DD] - manually set a defer date for an order
        // e.g. /defer 7480446 2026-12-25  (stops cold texts until that date)
        var parts = arg ? arg.split(/\s+/) : [];
        var deferId = parts.shift() || "";
        var dateSpec = parts.join(" ").trim() || "";
        if (!deferId) return reply = "Usage: /defer <orderId> [YYYY-MM-DD]";
        // Resolve the date: if none given, ask for one; if given, parse it
        var targetMs = 0;
        if (dateSpec) {
          // Try YYYY-MM-DD first
          var m = dateSpec.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
          if (m) {
            targetMs = etMs(parseInt(m[1], 10), parseInt(m[2], 10) || 1, parseInt(m[3], 10) || 1, 0, 0);
          } else {
            // Try parseDeferUntil-style relative date
            var parsed = parseDeferUntil(dateSpec, NOW);
            if (parsed && parsed.ms && parsed.ms > NOW) {
              targetMs = parsed.ms;
            } else {
              return reply = "Could not parse date: " + dateSpec + ". Use YYYY-MM-DD or a relative phrase like 'next month'.";
            }
          }
        } else {
          return reply = "Usage: /defer <orderId> YYYY-MM-DD\nExample: /defer 7480446 2026-12-25";
        }
        if (targetMs > 0) {
          if (!ST.deferredUntil) ST.deferredUntil = {};
          ST.deferredUntil[deferId] = { until: isoEt(targetMs), date: fmtDay(targetMs), ts: new Date(NOW).toISOString(), text: "Manual defer via /defer", assumed: true };
          reply = "Order " + deferId + " deferred until " + fmtDay(targetMs) + ". No cold texts, close-outs, or voicemails until then.";
        }
      } else if (cmd === "/undefer") {
        // /undefer <orderId> - clear a manual defer date
        var parts = arg ? arg.split(/\s+/) : [];
        var undefId = (parts.shift() || "").trim();
        if (!undefId) return reply = "Usage: /undefer <orderId>";
        if (ST.deferredUntil && ST.deferredUntil[undefId]) {
          delete ST.deferredUntil[undefId];
          reply = "Order " + undefId + " deferral cleared. Automation will contact it on the next run.";
        } else {
          reply = "Order " + undefId + " has no active deferral.";
        }
      } else if (cmd === "/reschedule") {
        reply = await tgReschedule(arg);
      } else if (cmd.charAt(0) === "/") {
        reply = "Unknown command. /help lists what's available.";
      } else {
        reply = "I take slash commands like /status and /text <orderId>. Try /help.";
      }
    } catch (e) {
      reply = "Error handling that command: " + String(e && e.message ? e.message : e).slice(0, 140);
    }
    await tgSend(chatId, reply);
    ST.tgOffset = (u.update_id || 0) + 1;
    handled++;
  }
}




/* ---------- inbound phone agent bridge (voice.js in niis-web) ---------- */
/* The Twilio voice agent runs in the niis-web container (voice.js). Both
 * containers share ./state:/app/state:
 *   state/voice_requests/<id>.json   ask for open slots / book a slot
 *   state/voice_responses/<id>.json  answer written by this reply job
 *   state/voice_outbox/<id>.json     SMS to send from the Google Voice number
 * The reply job (every 2 s tick) serves these with the same calendar,
 * travel-time, and booking rules used for text replies. */
function voiceDirPath(sub) {
  var base = (typeof process !== "undefined" && process.env && process.env.STATE_DIR)
    ? process.env.STATE_DIR : "/app/state";
  return __path.join(base, sub || "");
}

function voiceReadJson(file) {
  try { return JSON.parse(__fs.readFileSync(file, "utf8")); } catch (e) { return null; }
}

function voiceWriteJson(file, obj) {
  try {
    __fs.mkdirSync(__path.dirname(file), { recursive: true });
    var tmp = file + ".tmp";
    __fs.writeFileSync(tmp, JSON.stringify(obj, null, 1));
    __fs.renameSync(tmp, file);
    return true;
  } catch (e) { return false; }
}

function voiceFullAddr(o) {
  return addrShort(o) + (o.zip ? " " + o.zip : "");
}

function normVoiceAddr(s) {
  var raw = String(s || "").toUpperCase().replace(/[^A-Z0-9 ]+/g, " ");
  var map = {
    STREET: "ST", AVENUE: "AVE", ROAD: "RD", DRIVE: "DR", LANE: "LN",
    BOULEVARD: "BLVD", COURT: "CT", PLACE: "PL", CIRCLE: "CIR",
    PARKWAY: "PKWY", HIGHWAY: "HWY", TERRACE: "TER", TRAIL: "TRL",
    NORTH: "N", SOUTH: "S", EAST: "E", WEST: "W",
    APARTMENT: "APT", SUITE: "STE", OHIO: "OH"
  };
  return raw.split(/\s+/).map(function (w) { return map[w] || w; })
    .join(" ").replace(/\s+/g, " ").trim();
}

function findOrderForVoice(queue, phone, address) {
  var p = digitsOf(phone || "");
  if (p) {
    for (var i = 0; i < (queue || []).length; i++) {
      var o = queue[i];
      if (digitsOf(o.phone) === p) return o;
      var rec = ST.replies[o.id];
      if (rec && digitsOf(rec.contactPhone) === p) return o;
    }
  }
  var a = normVoiceAddr(address || "");
  if (a && a.length >= 6) {
    var best = null, bestLen = 0;
    for (var j = 0; j < (queue || []).length; j++) {
      var q = queue[j];
      var qa = normVoiceAddr(q.address || "");
      if (!qa || qa.length < 5) continue;
      /* Match when one normalized address is a prefix of the other and the
       * shorter one is at least a full street line (has a street number). */
      var hit = (a === qa || a.indexOf(qa + " ") === 0 || qa.indexOf(a + " ") === 0) && /^\d/.test(qa);
      if (hit && qa.length > bestLen) { best = q; bestLen = qa.length; }
    }
    if (best) return best;
  }
  return null;
}

function slotMatchesPrefer(ms, prefer) {
  if (!prefer) return true;
  var c = etClock(ms);
  var mins = c.hh * 60 + c.mi;
  if (prefer.fromMin != null && mins < prefer.fromMin) return false;
  if (prefer.toMin != null && mins > prefer.toMin) return false;
  if (prefer.hours && prefer.hours.length && prefer.hours.indexOf(c.hh) < 0) return false;
  if (prefer.min != null && c.mi !== prefer.min) return false;
  return true;
}

/* Spread up to `max` choices so a caller isn't read three half-hour slots
 * back to back when a requested day has many open times. */
function spreadVoiceSlots(list, max) {
  var out = [];
  for (var i = 0; i < list.length && out.length < max; i++) {
    var ok = true;
    for (var k = 0; k < out.length; k++) {
      if (Math.abs(out[k] - list[i]) < 90 * 60000) { ok = false; break; }
    }
    if (ok) out.push(list[i]);
  }
  for (var j = 0; j < list.length && out.length < max; j++) {
    if (out.indexOf(list[j]) < 0) out.push(list[j]);
  }
  out.sort(function (a, b) { return a - b; });
  return out;
}

async function handleVoiceSlots(req, queue) {
  var matched = findOrderForVoice(queue, req.phone, req.address);
  var orderObj = matched || { id: "", phone: req.phone || "", address: String(req.address || "").trim(), city: "", zip: "" };
  var addr = matched ? voiceFullAddr(matched) : (addrShort(orderObj) + (orderObj.zip ? " " + orderObj.zip : ""));
  var minFrom = NOW + LEAD_MIN * 60000;
  var horizonEnd = bookingHorizonEndMs();
  var fromMs = Number(req.fromMs) || minFrom;
  if (isNaN(fromMs) || fromMs < minFrom) fromMs = minFrom;
  var toMs = Number(req.toMs) || horizonEnd;
  if (isNaN(toMs) || toMs <= fromMs) toMs = horizonEnd;
  if (toMs > horizonEnd) toMs = horizonEnd;
  var prefer = req.prefer || null;
  var result = { ok: true, matched: !!matched, orderId: matched ? matched.id : "", slots: [], fallback: false };

  var raw = [];
  if (fromMs <= horizonEnd) {
    var busy = await gcalBusy(fromMs, toMs + 86400000);
    if (busy == null) return { ok: false, reason: "calendar-unavailable", matched: !!matched };
    var voiceAnchors = matched ? getSameAddressAnchors(addr, matched.id) : [];
    raw = await openSlots(busy, fromMs, toMs, prefer ? 80 : 12, prefer ? 20 : 1, addr, voiceAnchors);
  }
  var slots = prefer ? raw.filter(function (ms) { return slotMatchesPrefer(ms, prefer); }) : raw;
  if (slots.length) {
    result.slots = spreadVoiceSlots(slots, 3);
    return result;
  }

  /* Requested day/time didn't work: widen to the full booking horizon. If a
   * time preference was given, try matching that first, then any open slot. */
  var ff = minFrom;
  var tt = horizonEnd;
  var busyW = await gcalBusy(ff, tt + 86400000);
  if (busyW == null) return { ok: false, reason: "calendar-unavailable", matched: !!matched };
  var voiceAnchorsW = matched ? getSameAddressAnchors(addr, matched.id) : [];
  var rawW = await openSlots(busyW, ff, tt, 80, 20, addr, voiceAnchorsW);
  var filtW = prefer ? rawW.filter(function (ms) { return slotMatchesPrefer(ms, prefer); }) : [];
  if (filtW.length) result.slots = spreadVoiceSlots(filtW, 3);
  else if (rawW.length) result.slots = rawW.slice(0, 3);
  result.fallback = result.slots.length > 0;
  return result;
}

async function handleVoiceBook(req, queue) {
  var created = Number(req.createdAt) || 0;
  if (created && (Date.now() - created) > 12000) return { ok: false, reason: "expired" };
  var startMs = Number(req.startMs);
  if (!startMs || isNaN(startMs) || !validSlot(startMs)) return { ok: false, reason: "invalid-slot" };
  var matched = findOrderForVoice(queue, req.phone, req.address);
  if (!matched) return { ok: false, reason: "no-order" };
  var rec0 = ST.replies[matched.id] || {};
  if (rec0.booked) {
    var existingMs = rec0.booked.start ? Date.parse(rec0.booked.start) : 0;
    return { ok: false, reason: "already-booked", startMs: isNaN(existingMs) ? 0 : existingMs, orderId: matched.id };
  }
  var addr = voiceFullAddr(matched);
  var scB = etClock(startMs);
  var dayB = etMs(scB.y, scB.m, scB.d, 0, 0);
  var busy = await gcalBusy(dayB - 6 * 3600000, dayB + 30 * 3600000);
  if (busy == null) return { ok: false, reason: "calendar-unavailable" };
  await prefetchTravel(addr, busy);
  var conflicts = slotTravelConflicts(busy, addr, startMs, startMs + VISIT_MIN * 60000);
  if (conflicts.length) return { ok: false, reason: conflicts[0].reason === "overlap" ? "conflict" : "travel-conflict" };
  var bk = await gcalBook(matched, startMs, req.phone || matched.phone,
    "a phone call handled by the NIIS phone agent");
  if (!bk.ok) return { ok: false, reason: "calendar-error", err: bk.err || "" };
  busyCache = null;
  var confirm = confirmText(matched, startMs);
  var rec = ST.replies[matched.id] || {};
  rec.action = "booked";
  rec.at = new Date(NOW).toISOString();
  rec.text = "Booked over the phone by the voice agent (" + (req.availability ? String(req.availability).slice(0, 80) : "caller") + ")";
  rec.slots = [isoEt(startMs)];
  rec.booked = { id: bk.id, start: isoEt(startMs) };
  rec.key = rec.key || ("voice-book|" + matched.id + "|" + bk.id);
  rec.textOk = true; /* confirmation SMS is queued through Google Voice */
  rec.voice = true;
  rec.smsQueued = true;
  ST.replies[matched.id] = rec;
  ST.calendarSyncAt = 0; /* let the NIIS mirror job pick this event up next run */
  return { ok: true, orderId: matched.id, eventId: bk.id, startMs: startMs, confirmText: confirm, address: addrShort(matched) };
}

async function processVoiceBridge(queue) {
  if (typeof __fs === "undefined" || !__fs || !__path) return;
  var reqDir = voiceDirPath("voice_requests");
  var resDir = voiceDirPath("voice_responses");
  var names = [];
  try {
    names = __fs.readdirSync(reqDir).filter(function (n) { return /\.json$/.test(n); });
  } catch (e) { return; }
  if (!names.length) return;
  names.sort();
  var done = 0;
  for (var i = 0; i < names.length && done < 2; i++) {
    if (!canStart(18000)) break;
    var file = __path.join(reqDir, names[i]);
    var req = voiceReadJson(file);
    if (!req || !req.id) { try { __fs.unlinkSync(file); } catch (e) {} continue; }
    var resFile = __path.join(resDir, req.id + ".json");
    var existing = voiceReadJson(resFile);
    if (existing && existing.id === req.id) { try { __fs.unlinkSync(file); } catch (e) {} continue; }
    var resp = { id: req.id, ok: false, reason: "bad-request" };
    try {
      if (DRY) resp = { id: req.id, ok: false, reason: "dry-run" };
      else if (ST.paused) resp = { id: req.id, ok: false, reason: "paused" };
      else if (req.kind === "slots") resp = Object.assign({ id: req.id }, await handleVoiceSlots(req, queue));
      else if (req.kind === "book") resp = Object.assign({ id: req.id }, await handleVoiceBook(req, queue));
    } catch (e) {
      resp = { id: req.id, ok: false, reason: "error", err: String(e && e.message ? e.message : e).slice(0, 120) };
    }
    voiceWriteJson(resFile, resp);
    try { __fs.unlinkSync(file); } catch (e) {}
    done++;
  }
  /* Prune stale request/response files left by timed-out or crashed calls. */
  try {
    var cutoff = Date.now() - 3600000;
    [reqDir, resDir].forEach(function (d) {
      try {
        __fs.readdirSync(d).forEach(function (n) {
          var f = __path.join(d, n);
          try {
            if (__fs.statSync(f).mtimeMs < cutoff) __fs.unlinkSync(f);
          } catch (e) {}
        });
      } catch (e) {}
    });
  } catch (e) {}
}

async function processVoiceOutbox(gvTab, queue) {
  if (typeof __fs === "undefined" || !__fs || !__path || DRY || ST.paused) return;
  if (!isCustomerTextHoursET(NOW)) return; /* queued post-call texts wait for morning */
  var dir = voiceDirPath("voice_outbox");
  var names = [];
  try {
    names = __fs.readdirSync(dir).filter(function (n) { return /\.json$/.test(n); });
  } catch (e) { return; }
  if (!names.length) return;
  names.sort();
  var sent = 0;
  for (var i = 0; i < names.length && sent < 3; i++) {
    if (!canStart(14000)) break;
    var file = __path.join(dir, names[i]);
    var item = voiceReadJson(file);
    if (!item || !item.to) { try { __fs.unlinkSync(file); } catch (e) {} continue; }
    var d = digitsOf(item.to);
    if (!d) { try { __fs.unlinkSync(file); } catch (e) {} continue; }
    if (ST.optOut[d]) { try { __fs.unlinkSync(file); } catch (e) {} continue; }
    var body = "";
    if (item.kind === "auto-propose") {
      var addr = String(item.address || "").trim();
      var o = findOrderForVoice(queue, item.phone || item.to, addr);
      var travel = o ? voiceFullAddr(o) : addr;
      var fromMs = NOW + LEAD_MIN * 60000;
      var toMs = bookingHorizonEndMs();
      var busy = await gcalBusy(fromMs, toMs + 86400000);
      var slots = [];
      if (busy != null) slots = await openSlots(busy, fromMs, toMs, 3, 1, travel);
      var where = o ? addrShort(o) : (addr || "your property");
      if (slots.length) {
        var lines = [];
        for (var li = 0; li < slots.length; li++) {
          lines.push((li + 1) + ") " + fmtDay(slots[li]) + " at " + fmtTime(slots[li]));
        }
        body = "Hi, this is Matt Leavitt with USAA. Sorry we could not finish scheduling over the phone for " +
          where + ". I can stop by on:\n" + lines.join("\n") +
          "\nReply with the number or another time that works and I'll confirm. It takes 5-10 minutes.";
      } else {
        body = "Hi, this is Matt Leavitt with USAA. Thanks for calling about scheduling an inspection at " +
          where + ". I will follow up shortly to find a time.";
      }
    } else {
      body = String(item.body || "").slice(0, 800);
    }
    if (!body) { try { __fs.unlinkSync(file); } catch (e) {} continue; }
    var r = await sendToContact(gvTab, d, body, false, {
      kind: item.kind === "auto-propose" ? "post-call-options" : "post-call-sms",
      orderId: (typeof o !== "undefined" && o && o.id) ? o.id : "",
      detail: item.kind === "auto-propose" ? "Phone agent follow-up with time options" : "Phone agent follow-up text"
    });
    if (r && r.ok) {
      sent++;
      try { __fs.unlinkSync(file); } catch (e) {}
    } else {
      item.attempts = (Number(item.attempts) || 0) + 1;
      item.lastErr = (r && r.err) || "unverified";
      item.lastAt = new Date(NOW).toISOString();
      if (item.attempts >= 3) {
        notifyLines.push("Phone agent SMS failed after 3 tries to " + d + ": " + item.lastErr +
          (item.kind === "sms" ? " | " + String(item.body || "").slice(0, 140) : ""));
        try { __fs.unlinkSync(file); } catch (e) {}
      } else {
        voiceWriteJson(file, item);
      }
      break; /* retry on the next run instead of hammering a failing GV send */
    }
  }
}




/* ---------- Google Voice voicemail -> Twilio callback ---------- */
/* The reply job scans the GV Voicemail page periodically. The first successful
 * scan records existing voicemails as a baseline (so old ones are never called
 * back). For each new voicemail, place one outbound Twilio call to that caller;
 * /voice/callback in voice.js answers with the scheduling agent. */
function e164Number(raw) {
  var d = digitsOf(raw);
  return d ? "+1" + d : "";
}

async function readGvVoicemails(gvTab) {
  await nav(gvTab, "https://voice.google.com/u/0/voicemail");
  await w(gvTab, 3200);
  var res = null;
  for (var t = 0; t < 3; t++) {
    res = await ev(gvTab, "(" + p_voicemailList.toString() + ")()");
    if (res && res.loaded) break;
    if (!canStart(6500)) break;
    await w(gvTab, 1500);
  }
  return res || { loaded: false, items: [] };
}

async function createTwilioCallbackCall(toDigits, fromRaw) {
  var from = e164Number(fromRaw);
  if (!from) return { ok: false, err: "invalid-from-number" };
  var api = "https://api.twilio.com/2010-04-01/Accounts/" + encodeURIComponent(TWILIO_SID) + "/Calls.json";
  var body = new URLSearchParams();
  body.set("To", "+1" + toDigits);
  body.set("From", from);
  body.set("Url", VOICE_PUBLIC_URL + "/voice/callback");
  body.set("StatusCallback", VOICE_PUBLIC_URL + "/voice/status");
  body.append("StatusCallbackEvent", "answered");
  body.append("StatusCallbackEvent", "completed");
  body.set("Timeout", "25");
  try {
    var res = await fetch(api, {
      method: "POST",
      headers: {
        "Authorization": "Basic " + Buffer.from(TWILIO_SID + ":" + TWILIO_TOKEN).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: body.toString(),
      signal: reqSignal(10000)
    });
    var j = null;
    try { j = await res.json(); } catch (e) {}
    if (!res.ok) {
      var msg = j && j.message ? String(j.message) : ("HTTP " + res.status);
      if (j && j.code) msg = j.code + " " + msg;
      return { ok: false, status: res.status, err: msg.slice(0, 180) };
    }
    return { ok: true, callSid: (j && j.sid) || "", status: (j && j.status) || "queued", from: from };
  } catch (e) {
    return { ok: false, err: "network:" + String(e && e.message ? e.message : e).slice(0, 120) };
  }
}

async function placeTwilioCallbackRaw(toDigits) {
  var callerId = e164Number(TWILIO_CALLER_ID);
  var fallback = e164Number(TWILIO_FROM);
  if (callerId) {
    var r = await createTwilioCallbackCall(toDigits, callerId);
    if (r.ok) return r;
    /* If the GV caller ID is not verified in Twilio (or is rejected), still
     * place the callback from the configured Twilio number. */
    if (fallback && fallback !== callerId) {
      var r2 = await createTwilioCallbackCall(toDigits, fallback);
      if (r2.ok) return Object.assign({}, r2, { warning: "caller-id-failed:" + String(r.err || "").slice(0, 80) });
      return r2;
    }
    return r;
  }
  return await createTwilioCallbackCall(toDigits, fallback);
}
async function placeTwilioCallback(toDigits, meta) {
  var res = await placeTwilioCallbackRaw(toDigits);
  if (res && res.ok) {
    recordSent(Object.assign({
      type: "call",
      to: toDigits,
      sid: res.callSid || "",
      body: "Outbound call placed (" + (res.status || "queued") + ")"
    }, meta || {}));
  }
  return res;
}

function pruneVmMaps() {
  try {
    var seenKeys = Object.keys(ST.vmSeen || {});
    if (seenKeys.length > 500) {
      seenKeys.sort(function (a, b) { return String(ST.vmSeen[a]).localeCompare(String(ST.vmSeen[b])); });
      for (var i = 0; i < seenKeys.length - 500; i++) delete ST.vmSeen[seenKeys[i]];
    }
    var cbKeys = Object.keys(ST.voiceCallbacks || {});
    if (cbKeys.length > 200) {
      cbKeys.sort(function (a, b) {
        var ca = ST.voiceCallbacks[a] || {}, cb = ST.voiceCallbacks[b] || {};
        return String(ca.detectedAt || "").localeCompare(String(cb.detectedAt || ""));
      });
      for (var j = 0; j < cbKeys.length - 200; j++) delete ST.voiceCallbacks[cbKeys[j]];
    }
  } catch (e) {}
}

async function processVoicemailCallbacks(gvTab) {
  if (DRY || ST.paused || !IS_REPLY) return;
  if (ST.vmScanAt && (NOW - ST.vmScanAt) < VOICEMAIL_CALLBACK_SCAN_MS) return;
  if (!canStart(11000)) return;
  ST.vmScanAt = NOW;
  var res = await readGvVoicemails(gvTab);
  if (!res || !res.loaded) return;
  var items = Array.isArray(res.items) ? res.items : [];
  var i, item;
  if (!ST.vmInit) {
    for (i = 0; i < items.length; i++) {
      item = items[i];
      if (item && item.key) ST.vmSeen[item.key] = new Date(NOW).toISOString();
    }
    ST.vmInit = true;
    pruneVmMaps();
    return;
  }

  var fresh = [];
  for (i = 0; i < items.length; i++) {
    item = items[i];
    if (!item || !item.key || ST.vmSeen[item.key]) continue;
    ST.vmSeen[item.key] = new Date(NOW).toISOString();
    fresh.push(item);
  }
  for (i = 0; i < fresh.length; i++) {
    item = fresh[i];
    if (ST.voiceCallbacks[item.key]) continue;
    var digits = digitsOf(item.phone);
    var display = digits ? fmtPhone(digits) : String(item.phone || "unknown");
    ST.voiceCallbacks[item.key] = {
      key: item.key,
      phone: digits,
      display: display,
      when: item.when || "",
      snippet: String(item.text || "").slice(0, 160),
      detectedAt: new Date(NOW).toISOString(),
      status: "pending",
      attempts: 0,
      lastAttemptAt: "",
      callSid: "",
      from: "",
      lastError: "",
      warning: ""
    };
  }

  var cbKeys = Object.keys(ST.voiceCallbacks);
  var candidates = [];
  for (i = 0; i < cbKeys.length; i++) {
    var cb = ST.voiceCallbacks[cbKeys[i]];
    if (!cb) continue;
    if (cb.status === "pending") candidates.push(cb);
    else if (cb.status === "retry" && (cb.attempts || 0) < 2 &&
      (!cb.lastAttemptAt || (NOW - Date.parse(cb.lastAttemptAt)) >= 60000)) candidates.push(cb);
  }
  candidates.sort(function (a, b) { return String(a.detectedAt || "").localeCompare(String(b.detectedAt || "")); });

  var placed = 0;
  for (i = 0; i < candidates.length && placed < 2; i++) {
    cb = candidates[i];
    if (!cb.phone) {
      cb.status = "skipped";
      cb.lastError = "no-phone";
      continue;
    }
    if (!twilioCallbackConfigured()) {
      cb.status = "skipped";
      cb.lastError = "twilio-not-configured";
      notifyLines.push("New Google Voice voicemail from " + cb.display +
        " - callback skipped: configure TWILIO_ACCOUNT_SID, TWILIO_FROM_NUMBER or TWILIO_CALLER_ID, and VOICE_PUBLIC_URL.");
      continue;
    }
    if (!canStart(16000)) break; /* stays pending for the next run */
    /* Outbound calls are only placed during business hours (9 AM - 5 PM ET).
     * Calls that are pending stay pending; they get placed on a later run
     * once business hours are active. */
    if (!isBusinessHoursET(NOW)) {
      continue;
    }
    var r = await placeTwilioCallback(cb.phone, { kind: "voicemail-callback", detail: "Callback for new Google Voice voicemail" });
    cb.attempts = (cb.attempts || 0) + 1;
    cb.lastAttemptAt = new Date(NOW).toISOString();
    if (r.ok) {
      placed++;
      cb.status = "dialing";
      cb.callSid = r.callSid || "";
      cb.from = r.from || "";
      cb.warning = r.warning || "";
      cb.lastError = "";
      STATS.voicemailCallbacks.push(cb.display + (r.warning ? " (caller-id fallback)" : ""));
    } else {
      cb.lastError = String(r.err || "twilio-error").slice(0, 160);
      cb.status = cb.attempts >= 2 ? "failed" : "retry";
      if (cb.status === "failed") {
        STATS.voicemailCallbackErrors.push(cb.display + ":" + cb.lastError.slice(0, 60));
        notifyLines.push("Voicemail callback failed for " + cb.display + ": " + cb.lastError.slice(0, 140));
      }
    }
  }
  pruneVmMaps();
}

/* ---------- main ---------- */

const STATS = {
  queued: 0,
  queueAfter: null,
  relogged: false,
  sent: [],
  emails: [],
  logged: [],
  already: [],
  replied: [],
  replyBooked: [],
  replyRescheduled: [],
  replyRescheduleProposed: [],
  conflictRescheduled: [],
  conflictsManual: [],
  conflictDry: [],
  reminders: [],
  reminderErrors: [],
  voicemailCallbacks: [],
  voicemailCallbackErrors: [],
  agendaSent: [],
  agendaErrors: [],
  replyProposed: [],
  replyManual: [],
  replyDeferred: [],
  deferredHold: [],
  humanHold: [],
  optedOut: [],
  replyDeadEnd: [],
  replyErrors: [],
  replyLogged: [],
  selfBookedSynced: [],
  selfBookedManual: [],
  selfBookedOutOfHorizon: [],
  voicemails: [],
  awaitingReply: [],
  peerWarn: "",
  noPhone: [],
  dnt: [],
  deferred: [],
  closed: [],
  closeSkipped: [],
  closeDeferred: [],
  errors: []
};
const repliedSet = new Set();
var replyLogIds = [];
var niisTab = null, gvTab = null;

try {
  var tl = null;
  try { tl = await tools.browser.tabs.list(); } catch (e) { fatal("Browser unavailable: " + (e && e.message ? e.message : e)); }
  if (tl && tl.connected === false) fatal("Browser is not connected");

  niisTab = (await tools.browser.tabs.open({ url: NIIS_BASE + "/calendar/schedAppts.cfm", focus: false })).id;
  gvTab = (await tools.browser.tabs.open({ url: "https://voice.google.com/u/0/messages", focus: false })).id;

  /* Poll Google Voice in the background while NIIS loads/logs in. */
  var gvReadyP = waitForGv(gvTab, clampWait(9000, 8000));
  var niisState = await waitForQueue(niisTab, clampWait(11000, 9000));
  if (niisState.login) {
    var lg = await loginNiis(niisTab);
    if (!lg.ok) {
      fatal("NIIS login failed (" + (lg.stage || "unknown") + ")" +
        (lg.stage === "rejected" ? " - credentials rejected" : ""));
    }
    STATS.relogged = true;
    niisState = await waitForQueue(niisTab, clampWait(6000, 6000));
    if (niisState.login) fatal("NIIS login did not take");
  }
  if (!niisState.loaded) {
    fatal("NIIS queue did not load (" + (niisState.href || "unknown") + ")");
  }
  if (!(await gvReadyP)) fatal("Google Voice is not logged in");

  var rows = await ev(niisTab, "(" + p_queueRows.toString() + ")()");
  var queue = (rows || []).map(parseRow).filter(function (o) { return o.id; });
  if (ONLY.length) queue = queue.filter(function (o) { return ONLY.indexOf(o.id) >= 0; });
  STATS.queued = queue.length;

  var attemptsBefore = {};
  for (var bi = 0; bi < queue.length; bi++) attemptsBefore[queue[bi].id] = queue[bi].attempts;

  /* Inbound phone agent (voice.js in niis-web): answer live slot/booking
   * bridge requests and send queued Google Voice SMS right away. Runs before
   * the pause early-return so a paused system can tell the agent it's paused. */
  if (IS_REPLY) {
    try { await processVoiceBridge(queue); } catch (e) {
      STATS.errors.push("voice-bridge:" + String(e && e.message ? e.message : e).slice(0, 50));
    }
    if (!ST.paused) {
      try { await processVoiceOutbox(gvTab, queue); } catch (e) {
        STATS.errors.push("voice-outbox:" + String(e && e.message ? e.message : e).slice(0, 50));
      }
    }
  }

  if (IS_COLD) {
    await loadPeerState();
    if (peerWarn) STATS.peerWarn = peerWarn;
  }

  /* Paused via Telegram (/pause): the cold job idles silently; the reply job
   * keeps polling so /resume is always reachable. */
  if (IS_COLD && peer.paused) {
    try { await tools.browser.tabs.close({ tabID: gvTab }); } catch (e) {}
    try { await tools.browser.tabs.close({ tabID: niisTab }); } catch (e) {}
    return { state: ST };
  }

  /* Telegram commands (reply job owns the bot; polled before reply work so
   * /pause takes effect this run). Never let command handling break a run. */
  if (IS_REPLY && TG_TOKEN && TG_CHATS.length) {
    try { await pollTelegramCommands(queue); } catch (e) { STATS.errors.push("telegram:" + String(e && e.message ? e.message : e).slice(0, 40)); }
  }

  /* New Google Voice voicemails: call the caller back through Twilio and
   * connect them to the phone agent (reply job, throttled; baseline first). */
  if (IS_REPLY && !ST.paused && !DRY) {
    try { await processVoicemailCallbacks(gvTab); } catch (e) {
      STATS.voicemailCallbackErrors.push("scan:" + String(e && e.message ? e.message : e).slice(0, 60));
    }
  }

  /* Retry dead-end close-outs queued when a run ran short on budget. */
  if (IS_REPLY && !ST.paused && !DRY) {
    var pcKeys = Object.keys(ST.pendingClose);
    var didPendingClose = false;
    for (var pci = 0; pci < pcKeys.length && pci < 3; pci++) {
      if (!canStart(17000)) break;
      var pcid = pcKeys[pci];
      var pc = ST.pendingClose[pcid] || {};
      var pcr = await closeOrder(niisTab, pcid, pc.comment || insuredStatesComment(pc.raw || ""));
      if (pcr.ok) {
        ST.closed[pcid] = { date: ET.today, ts: new Date(NOW).toISOString(), url: pcr.url || "", reason: "deadend-retry" };
        delete ST.pendingClose[pcid];
        STATS.closed.push(pcid);
        didPendingClose = true;
      } else {
        STATS.errors.push(pcid + ":close-retry:" + (pcr.err || "?"));
      }
    }
    if (didPendingClose) {
      try { await nav(niisTab, NIIS_BASE + "/calendar/schedAppts.cfm"); await w(niisTab, 800); } catch (e) {}
    }
  }

  /* Morning agenda to Matt (reply job, once per weekday morning when he has
   * inspections today), then day-of appointment reminder texts. */
  if (IS_REPLY && !ST.paused) {
    try { await maybeSendMorningAgenda(); } catch (e) {
      STATS.agendaErrors.push("agenda:" + String(e && e.message ? e.message : e).slice(0, 40));
    }
    try { await sendAppointmentReminders(); } catch (e) {
      STATS.reminderErrors.push("reminder:" + String(e && e.message ? e.message : e).slice(0, 40));
    }
  }

  /* Mirror calendar inspection appointments into NIIS (reply job). */
  if (IS_REPLY && !ST.paused && !DRY) {
    try { await syncCalendarAppointmentsToNiis(queue); } catch (e) {
      STATS.errors.push("calendar-sync:" + String(e && e.message ? e.message : e).slice(0, 50));
    }
  }

  /* Travel-conflict scan: detect upcoming appointments too far apart to drive
   * between in the gap; auto-reschedule automation-booked ones, alert on
   * self-booked ones. Runs in reply job (and in dry runs for a report). */
  if (IS_REPLY && !ST.paused) {
    try { await resolveScheduleConflicts(); } catch (e) {
      STATS.errors.push("conflict-scan:" + String(e && e.message ? e.message : e).slice(0, 50));
    }
  }

  /* ---- Phase 0: answer customers who texted back, before cold outreach ---- */
  var byPhone = {};
  if (!IS_COLD) {
    for (var bp = 0; bp < queue.length; bp++) {
      var pd = digitsOf(queue[bp].phone);
      if (pd && !byPhone[pd] && !ST.optOut[pd]) byPhone[pd] = queue[bp];
      /* Also watch any alternate contact number the customer gave us (e.g. a
       * property manager) so replies from that number map back to this order. */
      var preRec = ST.replies[queue[bp].id];
      var preAlt = preRec && digitsOf(preRec.contactPhone);
      if (preAlt && preAlt !== pd && !byPhone[preAlt] && !ST.optOut[preAlt]) byPhone[preAlt] = queue[bp];
    }
    /* Booked orders leave the unscheduled queue once synced to NIIS, so watch
     * their calendar events too: a booked customer who texts "move it to..."
     * must still map back to the order for rescheduling. Synthetic order
     * objects are built from the calendar event (phone/address/order id). */
    try {
      var bevts = await gcalSyncableEvents();
      if (bevts) for (var bvi = 0; bvi < bevts.length; bvi++) {
        var bev = bevts[bvi];
        if (bev.start <= NOW) continue;
        /* Resolve the reply record this event belongs to: by order id, by the
         * event-keyed record the dashboard ask flow creates for self-booked
         * events with no order id, or by the queue order the event matched
         * during calendar sync (whose record carries this event id). */
        var brec2 = null, bid = "";
        if (bev.orderId && ST.replies[bev.orderId] && ST.replies[bev.orderId].booked) { brec2 = ST.replies[bev.orderId]; bid = bev.orderId; }
        if (!brec2) {
          var bkEv = "event:" + bev.eventId;
          if (ST.replies[bkEv] && ST.replies[bkEv].booked) { brec2 = ST.replies[bkEv]; bid = bkEv; }
        }
        if (!brec2) {
          var bmo = matchOrderForEvent(bev, queue);
          if (bmo && ST.replies[bmo.id] && ST.replies[bmo.id].booked && ST.replies[bmo.id].booked.id === bev.eventId) { brec2 = ST.replies[bmo.id]; bid = bmo.id; }
        }
        if (!brec2 || !brec2.booked) continue;
        if (brec2.booked.id === bev.eventId && brec2.booked.start !== isoEt(bev.start)) {
          brec2.booked.start = isoEt(bev.start); /* calendar was moved by hand; trust it */
        }
        var bph = digitsOf(bev.phone);
        if (!bph || byPhone[bph] || ST.optOut[bph]) continue;
        var bsynth = { id: bid, phone: bev.phone, address: bev.address || bev.location || "", city: "", zip: "", attempts: 0, dnt: false };
        byPhone[bph] = bsynth;
        var balt2 = digitsOf(brec2.contactPhone);
        if (balt2 && balt2 !== bph && !byPhone[balt2] && !ST.optOut[balt2]) byPhone[balt2] = bsynth;
      }
    } catch (e) { STATS.replyErrors.push("booked-watch:" + String(e && e.message ? e.message : e).slice(0, 40)); }
    /* One-off operator reschedule (manual MODE=once runs only; env
     * MANUAL_RESCHEDULE="<orderId>|<ISO ET start>", never set in .env):
     * moves that order's booking through the same executeReschedule path. */
    var manR = String(ARGS.manualReschedule || "").trim();
    if (manR && !ST.paused) {
      try {
        var manParts = manR.split("|");
        var manId = String(manParts[0] || "").trim();
        var manMs = Date.parse(String(manParts[1] || "").trim());
        var manRec = ST.replies[manId];
        var manOrder = null;
        for (var moi = 0; moi < queue.length; moi++) if (queue[moi].id === manId) manOrder = queue[moi];
        if (!manOrder) {
          var manEvs = await gcalSyncableEvents();
          if (manEvs) for (var mei = 0; mei < manEvs.length; mei++) {
            if (manEvs[mei].orderId === manId) {
              manOrder = { id: manId, phone: manEvs[mei].phone, address: manEvs[mei].address || manEvs[mei].location || "", city: "", zip: "", attempts: 0, dnt: false };
              break;
            }
          }
          if (!manOrder && manRec && manRec.booked) {
            manOrder = { id: manId, phone: manRec.contactPhone || "", address: "", city: "", zip: "", attempts: 0, dnt: false };
          }
        }
        if (!manId || isNaN(manMs) || !manOrder || !manRec || !manRec.booked) {
          STATS.replyErrors.push("manual-reschedule:bad-request:" + manId);
        } else if (DRY) {
          STATS.replyRescheduled.push(manId + " manual reschedule to " + fmtDay(manMs) + " " + fmtTime(manMs) + (validSlot(manMs) ? "" : " [INVALID SLOT]") + " (dry)");
        } else {
          var manDest = digitsOf(manRec.contactPhone) || digitsOf(manOrder.phone);
          var manRes = await executeReschedule(manOrder, manRec, manMs, manDest);
          if (!manRes.ok && manRes.err === "already-that-time" && manDest) {
            /* Booking already at the requested time (e.g. a prior move whose
             * confirmation text failed): just (re)send the confirmation. */
            var manSync = ST.selfBookedSync[manRec.booked.id] || {};
            var manOldMs = manSync.rescheduledFrom ? Date.parse(manSync.rescheduledFrom) : 0;
            var manTh = await readThread(gvTab, manDest);
            var manMsg = manOldMs && manOldMs !== manMs
              ? rescheduleConfirmText(manOrder, manMs, manOldMs)
              : confirmText(manOrder, manMs);
            var manSr = (manTh && manTh.items && manTh.items.length)
              ? await sendExistingThread(gvTab, manDest, manMsg, { kind: "reschedule-confirm", orderId: manId, detail: "Manual reschedule confirmation" })
              : await sendNewThread(gvTab, manDest, manMsg, { kind: "reschedule-confirm", orderId: manId, detail: "Manual reschedule confirmation" });
            manRec.textOk = !!(manSr && manSr.ok);
            manRec.niisOk = true; manRec.niisErr = "";
            manRec.at = new Date(NOW).toISOString();
            ST.replies[manId] = manRec;
            STATS.replyRescheduled.push(manId + " at " + fmtDay(manMs) + " " + fmtTime(manMs) +
              (manRec.textOk ? " (confirmation text sent)" : " (confirmation text FAILED again)"));
            if (!manRec.textOk) {
              notifyLines.push("Reschedule confirmation text failed again: " + orderAlertContext(manOrder, manDest) +
                " | Appointment: " + fmtDay(manMs) + " at " + fmtTime(manMs) + " | Please text the customer manually." +
                textReplyOption(manOrder.id || manId));
            }
          } else if (!manRes.ok) {
            STATS.replyErrors.push("manual-reschedule:" + manId + ":" + manRes.err);
          } else {
            manRec.action = "rescheduled";
            manRec.at = new Date(NOW).toISOString();
            manRec.textOk = manRes.textOk; manRec.niisOk = manRes.niisOk; manRec.niisErr = manRes.niisErr || "";
            ST.replies[manId] = manRec;
            STATS.replyRescheduled.push(manId + " moved " + fmtDay(manRes.oldStart) + " " + fmtTime(manRes.oldStart) + " -> " +
              fmtDay(manRes.start) + " " + fmtTime(manRes.start) + " (manual)" + (manRes.textOk ? "" : " [confirm text failed]") +
              (manRes.niisOk ? "" : " [NIIS update failed: " + (manRes.niisErr || "?") + "]"));
            if (!manRes.niisOk) {
              notifyLines.push("Appointment rescheduled on calendar but NIIS update failed: " + orderAlertContext(manOrder, manDest) +
                " | New time: " + fmtDay(manRes.start) + " at " + fmtTime(manRes.start) + " | Please correct NIIS manually.");
            }
            if (!manRes.textOk) {
              notifyLines.push("Appointment rescheduled but the customer confirmation text failed: " + orderAlertContext(manOrder, manDest) +
                " | New time: " + fmtDay(manRes.start) + " at " + fmtTime(manRes.start) + " | Please text the customer manually." +
                textReplyOption(manOrder.id || manId));
            }
          }
        }
      } catch (e) { STATS.replyErrors.push("manual-reschedule:" + String(e && e.message ? e.message : e).slice(0, 60)); }
    }
    /* Web-dashboard reschedule requests (POST /api/reschedule[-batch] in
     * web.js queues into reply state). Kind "ask" (the dashboard flow): text
     * the customer up to 3 open slots to pick from - the appointment does not
     * move until they reply with a number/time, which the booked-reply path
     * then executes via executeReschedule(). Kind "move" (legacy/API exact
     * time): moves straight to startMs. Processes oldest-first (web batch
     * requests queue in chronological order), up to 8 per run while the time
     * budget allows. Left pending while paused or in dry runs so a test run
     * never consumes a real operator request. */
    if (!ST.paused && !DRY && Array.isArray(ST.webRescheduleRequests)) {
      var wrDone = 0;
      for (var wri = 0; wri < ST.webRescheduleRequests.length && wrDone < 8 && canStart(12000); wri++) {
        var wr = ST.webRescheduleRequests[wri];
        if (!wr || wr.status !== "pending") continue;
        if (!isCustomerTextHoursET(NOW)) break; /* operator-triggered customer texts wait for morning */
        wrDone++;
        try {
          var wrId = String(wr.orderId || "").trim();
          var wrEventId = String(wr.eventId || "").trim();
          var wrKind = wr.kind === "move" ? "move" : "ask";
          var wrMs = Number(wr.startMs) || Date.parse(String(wr.startIso || ""));
          var wrOrder = null;
          if (wrId) for (var wqi = 0; wqi < queue.length; wqi++) if (queue[wqi].id === wrId) wrOrder = queue[wqi];
          var wrEv = null, wrMatched = null;
          if (wrEventId) {
            var wrEvs = await gcalSyncableEvents();
            if (wrEvs) for (var wei = 0; wei < wrEvs.length; wei++) {
              if (wrEvs[wei].eventId === wrEventId) { wrEv = wrEvs[wei]; break; }
            }
            if (wrEv) {
              if (wrEv.orderId) {
                for (var wmz = 0; wmz < queue.length; wmz++) if (queue[wmz].id === wrEv.orderId) { wrMatched = queue[wmz]; break; }
                if (!wrMatched) wrMatched = { id: wrEv.orderId, phone: wrEv.phone, address: wrEv.address || wrEv.location || "", city: "", zip: "", attempts: 0, dnt: false };
              } else {
                wrMatched = matchOrderForEvent(wrEv, queue);
              }
              if (wrMatched) {
                wrOrder = wrMatched;
                if (!wrId) { wrId = wrMatched.id; wr.orderId = wrMatched.id; }
              }
            }
          }
          if (!wrEv && !wrOrder && wrId) {
            var wrEvs0 = await gcalSyncableEvents();
            if (wrEvs0) for (var we0 = 0; we0 < wrEvs0.length; we0++) {
              if (wrEvs0[we0].orderId === wrId) {
                wrOrder = { id: wrId, phone: wrEvs0[we0].phone, address: wrEvs0[we0].address || wrEvs0[we0].location || "", city: "", zip: "", attempts: 0, dnt: false };
                break;
              }
            }
            if (!wrOrder && ST.replies[wrId] && ST.replies[wrId].booked) {
              wrOrder = { id: wrId, phone: ST.replies[wrId].contactPhone || "", address: "", city: "", zip: "", attempts: 0, dnt: false };
            }
          }

          if (wrKind === "ask") {
            var askOrder = wrMatched || wrOrder;
            var askRecKey = (askOrder && askOrder.id) ? askOrder.id : (wrEventId ? "event:" + wrEventId : wrId);
            var askRec = askRecKey ? (ST.replies[askRecKey] || {}) : {};
            var bookedStartMs = wrEv ? wrEv.start : (askRec.booked && askRec.booked.start ? Date.parse(askRec.booked.start) : 0);
            var bookedEventId = wrEventId || (askRec.booked && askRec.booked.id) || "";
            if (bookedEventId && (!askRec.booked || askRec.booked.id !== bookedEventId)) {
              askRec.booked = { id: bookedEventId, start: bookedStartMs ? isoEt(bookedStartMs) : ((askRec.booked || {}).start || "") };
            }
            if (!digitsOf(askRec.contactPhone) && wrEv && digitsOf(wrEv.phone)) askRec.contactPhone = digitsOf(wrEv.phone);
            var askTextOrder = askOrder || (wrEv
              ? { id: wrEv.orderId || "", phone: wrEv.phone || "", address: wrEv.address || wrEv.location || "", city: "", zip: "" }
              : { id: askRecKey || "", phone: digitsOf(askRec.contactPhone) || "", address: "", city: "", zip: "" });
            var askDest = digitsOf(askRec.contactPhone) || digitsOf(wrEv && wrEv.phone) || digitsOf(askOrder && askOrder.phone);
            var askAddr = String((wrEv && (wrEv.address || wrEv.location)) || "").trim() ||
              (addrShort(askTextOrder) + (askTextOrder.zip ? " " + askTextOrder.zip : ""));
            if (!bookedStartMs || !bookedEventId) {
              wr.status = "error";
              wr.message = "Appointment not found or not booked (calendar/state lookup failed). Nothing was texted.";
            } else if (!askDest) {
              wr.status = "error";
              wr.message = "No phone number for this customer on the calendar event or order. Nothing was texted - please call them.";
            } else if (ST.optOut[askDest]) {
              wr.status = "error";
              wr.message = "This customer has opted out of texts. Nothing was texted - please call them.";
            } else {
              var thAsk = await readThread(gvTab, askDest);
              var recAtAsk = askRec.at ? Date.parse(askRec.at) : 0;
              var humanAsk = (thAsk && thAsk.items && thAsk.items.length)
                ? humanOutbound(thAsk, recAtAsk || (NOW - 7 * 86400000), 14 * 86400000) : null;
              var askedAtMs = askRec.rescheduleAskedAt ? Date.parse(askRec.rescheduleAskedAt) : 0;
              var liveOffers = (askRec.rescheduleSlots || []).map(function (s) { return Date.parse(s); }).filter(function (x) { return x > NOW; });
              if (humanAsk) {
                wr.status = "error";
                wr.message = "A human already messaged this customer in this thread, so nothing was texted automatically. Please handle it yourself.";
              } else if (askedAtMs && NOW - askedAtMs < 2 * 86400000 && liveOffers.length && askRec.booked && askRec.booked.id === bookedEventId) {
                wr.status = "done";
                wr.message = "Already asked on " + fmtDay(askedAtMs) + " at " + fmtTime(askedAtMs) + " and waiting for their reply (offered " +
                  liveOffers.map(function (s) { return fmtDay(s) + " " + fmtTime(s); }).join("; ") + "). Not texted again.";
              } else {
                var fromAsk = NOW + LEAD_MIN * 60000;
                var toAsk = bookingHorizonEndMs();
                var busyAsk = await gcalBusy(fromAsk, toAsk + 86400000);
                if (busyAsk == null) {
                  wr.status = "error";
                  wr.message = "Calendar unavailable right now. Nothing was texted.";
                } else {
                  var busyAsk2 = busyWithoutOwn(busyAsk, bookedStartMs, bookedStartMs + VISIT_MIN * 60000, bookedEventId);
                  var webAnchors = askRecKey ? getSameAddressAnchors(askAddr, askRecKey) : [];
                  var slotsAsk = await openSlots(busyAsk2, fromAsk, toAsk, 3, 1, askAddr, webAnchors);
                  slotsAsk = slotsAsk.filter(function (s) { return s !== bookedStartMs; });
                  if (!slotsAsk.length) {
                    wr.status = "error";
                    wr.message = "No open Tue/Thu slots to offer within the next 14 days. Nothing was texted.";
                  } else {
                    var srAsk = await sendToContact(gvTab, askDest, askRescheduleText(askTextOrder, bookedStartMs, slotsAsk), false, { kind: "reschedule-ask", orderId: askRecKey || askTextOrder.id || "", detail: "Asked customer for a new time" });
                    if (!srAsk || !srAsk.ok) {
                      wr.status = "error";
                      wr.message = "Customer text failed (" + ((srAsk && srAsk.err) || "unverified") + "). The appointment was not changed.";
                    } else {
                      askRec.rescheduleSlots = slotsAsk.map(isoEt);
                      askRec.slots = [isoEt(bookedStartMs)];
                      askRec.rescheduleAskedAt = new Date(NOW).toISOString();
                      askRec.action = "reschedule-asked";
                      askRec.at = new Date(NOW).toISOString();
                      if (!askRec.key) askRec.key = "web-ask|" + bookedEventId;
                      if (askRecKey) ST.replies[askRecKey] = askRec;
                      wr.status = "done";
                      wr.offeredSlots = askRec.rescheduleSlots.slice();
                      wr.message = "Texted the customer asking them to pick a new time (offered " +
                        slotsAsk.map(function (s) { return fmtDay(s) + " " + fmtTime(s); }).join("; ") +
                        "). The appointment stays at " + fmtDay(bookedStartMs) + " " + fmtTime(bookedStartMs) + " until they reply.";
                      STATS.replyRescheduleProposed.push((wrId || askRecKey) + " web ask: offered " +
                        slotsAsk.map(function (s) { return fmtDay(s) + " " + fmtTime(s); }).join(", ") + " (dashboard)");
                    }
                  }
                }
              }
            }
          } else if (wrEv) {
            /* kind === "move" with a calendar event: move the event itself;
             * a matched NIIS order (if any) is updated too. */
            var mvDest = digitsOf(wrId && ST.replies[wrId] && ST.replies[wrId].contactPhone) || digitsOf(wrEv.phone) || digitsOf(wrMatched && wrMatched.phone);
            var mvOrder = wrMatched || { id: wrEv.orderId || "", phone: wrEv.phone || "", address: wrEv.address || wrEv.location || "", city: "", zip: "" };
            var mvLabel = wrId || wrEv.eventId;
            if (isNaN(wrMs)) {
              wr.status = "error";
              wr.message = "No destination time queued. Nothing changed.";
            } else if (!validSlot(wrMs)) {
              wr.status = "error";
              wr.message = "Not a bookable slot (Tue/Thu 9-5, on the hour/half hour, at least 2h ahead, within 14 days, not today): " +
                fmtDay(wrMs) + " " + fmtTime(wrMs) + ". Nothing changed.";
            } else {
              var mvRes = await executeCalendarEventReschedule(wrEv, wrMatched, wrMs, mvDest);
              if (mvRes.ok) {
                wr.status = "done";
                wr.message = "Moved " + fmtDay(mvRes.oldStart) + " " + fmtTime(mvRes.oldStart) + " -> " +
                  fmtDay(mvRes.start) + " " + fmtTime(mvRes.start) +
                  (mvRes.textOk ? "; customer texted the new time." : "; WARNING customer confirmation text failed - please text them.") +
                  (mvRes.noOrder ? " No NIIS order matched this calendar event, so NIIS was not updated - please enter it manually if needed."
                    : (mvRes.niisOk ? " NIIS updated." : " WARNING NIIS update failed - please correct NIIS manually."));
                STATS.replyRescheduled.push(mvLabel + " web reschedule " + fmtDay(mvRes.oldStart) + " " + fmtTime(mvRes.oldStart) + " -> " +
                  fmtDay(mvRes.start) + " " + fmtTime(mvRes.start) + " (dashboard)" +
                  (mvRes.textOk ? "" : " [confirm text failed]") + (mvRes.niisOk || mvRes.noOrder ? "" : " [NIIS update failed]"));
                if (!mvRes.niisOk && !mvRes.noOrder) {
                  notifyLines.push("Appointment rescheduled on calendar but NIIS update failed: " + orderAlertContext(mvOrder, mvDest) +
                    " | New time: " + fmtDay(mvRes.start) + " at " + fmtTime(mvRes.start) + " | Please correct NIIS manually.");
                }
                if (!mvRes.textOk) {
                  notifyLines.push("Appointment rescheduled but the customer confirmation text failed: " + orderAlertContext(mvOrder, mvDest) +
                    " | New time: " + fmtDay(mvRes.start) + " at " + fmtTime(mvRes.start) + " | Please text the customer manually." +
                    textReplyOption(mvOrder.id));
                }
              } else if (mvRes.err === "already-that-time") {
                wr.status = "done";
                wr.message = "Already booked at " + fmtDay(wrMs) + " " + fmtTime(wrMs) + " - no change needed.";
              } else if (mvRes.err === "conflict") {
                wr.status = "error";
                wr.message = "That slot (" + fmtDay(wrMs) + " " + fmtTime(wrMs) + ") conflicts with another appointment, including drive time between addresses. Nothing changed - pick another time.";
              } else {
                wr.status = "error";
                wr.message = "Reschedule failed (" + mvRes.err + "). Nothing changed (or the calendar already moved - check NIIS).";
              }
            }
          } else {
            var wrRec = wrId ? ST.replies[wrId] : null;
            if (!wrId || isNaN(wrMs) || !wrOrder || !wrRec || !wrRec.booked) {
              wr.status = "error";
              wr.message = "Order not found or not booked (queue/state/calendar lookup failed). Nothing changed.";
            } else if (!validSlot(wrMs)) {
              wr.status = "error";
              wr.message = "Not a bookable slot (Tue/Thu 9-5, on the hour/half hour, at least 2h ahead, within 14 days, not today): " +
                fmtDay(wrMs) + " " + fmtTime(wrMs) + ". Nothing changed.";
            } else {
              var wrDest = digitsOf(wrRec.contactPhone) || digitsOf(wrOrder.phone);
              var wrRes = await executeReschedule(wrOrder, wrRec, wrMs, wrDest);
              if (wrRes.ok) {
                wrRec.action = "rescheduled";
                wrRec.at = new Date(NOW).toISOString();
                wrRec.textOk = wrRes.textOk; wrRec.niisOk = wrRes.niisOk; wrRec.niisErr = wrRes.niisErr || "";
                ST.replies[wrId] = wrRec;
                wr.status = "done";
                wr.message = "Moved " + fmtDay(wrRes.oldStart) + " " + fmtTime(wrRes.oldStart) + " -> " +
                  fmtDay(wrRes.start) + " " + fmtTime(wrRes.start) +
                  (wrRes.textOk ? "; customer texted the new time." : "; WARNING customer confirmation text failed - please text them.") +
                  (wrRes.niisOk ? " NIIS updated." : " WARNING NIIS update failed - please correct NIIS manually.");
                STATS.replyRescheduled.push(wrId + " web reschedule " + fmtDay(wrRes.oldStart) + " " + fmtTime(wrRes.oldStart) + " -> " +
                  fmtDay(wrRes.start) + " " + fmtTime(wrRes.start) + " (dashboard)" +
                  (wrRes.textOk ? "" : " [confirm text failed]") + (wrRes.niisOk ? "" : " [NIIS update failed]"));
                if (!wrRes.niisOk) {
                  notifyLines.push("Appointment rescheduled on calendar but NIIS update failed: " + orderAlertContext(wrOrder, wrDest) +
                    " | New time: " + fmtDay(wrRes.start) + " at " + fmtTime(wrRes.start) + " | Please correct NIIS manually.");
                }
                if (!wrRes.textOk) {
                  notifyLines.push("Appointment rescheduled but the customer confirmation text failed: " + orderAlertContext(wrOrder, wrDest) +
                    " | New time: " + fmtDay(wrRes.start) + " at " + fmtTime(wrRes.start) + " | Please text the customer manually." +
                    textReplyOption(wrOrder.id || wrId));
                }
              } else if (wrRes.err === "already-that-time") {
                wr.status = "done";
                wr.message = "Already booked at " + fmtDay(wrMs) + " " + fmtTime(wrMs) + " - no change needed.";
              } else if (wrRes.err === "conflict") {
                wr.status = "error";
                wr.message = "That slot (" + fmtDay(wrMs) + " " + fmtTime(wrMs) + ") conflicts with another appointment, including drive time between addresses. Nothing changed - pick another time.";
              } else {
                wr.status = "error";
                wr.message = "Reschedule failed (" + wrRes.err + "). Nothing changed (or the calendar already moved - check NIIS).";
              }
            }
          }
          wr.finishedAt = new Date(NOW).toISOString();
        } catch (e) {
          wr.status = "error";
          wr.message = "Error: " + String(e && e.message ? e.message : e).slice(0, 120);
          wr.finishedAt = new Date(NOW).toISOString();
        }
      }
      /* Prune finished requests older than 7 days; keep the newest 20. */
      var wrCut = NOW - 7 * 86400000;
      ST.webRescheduleRequests = ST.webRescheduleRequests.filter(function (r) {
        return r && (r.status === "pending" || !r.finishedAt || Date.parse(r.finishedAt) > wrCut);
      }).slice(-20);
    }
    if (!ST.paused) {
      try {
        await replyScan(byPhone, MAX_REPLY_READS);
      } catch (e) {
        STATS.replyErrors.push("scan:" + String(e && e.message ? e.message : e).slice(0, 40));
      }
    }
  }

  /* Retry attempt logs that did not get recorded in an earlier run */
  var pendingLogged = [];
  if (!DRY && !ST.paused) {
    var pend = Object.keys(ST.pendingLog);
    for (var pi = 0; pi < pend.length && pi < 20; pi++) {
      if (!canStart(15000)) break;
      var pid = pend[pi];
      var pnote = (ST.pendingLog[pid] && ST.pendingLog[pid].note) || "Left message.";
      var pr = await logAttempt(niisTab, pid, pnote);
      niisTab = pr.tab || niisTab;
      pendingLogged.push(pid);
    }
  }

  /* Close-out bookkeeping shared with the contact sequence closeout below. */
  var closeAttempts = [];
  var closeSet = new Set();
  var closeCount = 0;


  /* ---- Phase 2: texts → voicemail → call → closeout sequence ---- */
  /* Per order contact sequence: first text → second text → voicemail → call → closeout.
   * Special instructions (from order notes) can override with a preferred contact method.
   * Email is involved when present. Track step in ST.contactStep[id]. */
  var textOrder = queue.slice();
  function lastTextMs(id) {
    var v = ST.texted[id];
    if (!v) return 0;
    var t = v.ts ? Date.parse(v.ts) : Date.parse(String(v.date || "") + "T00:00:00Z");
    return isNaN(t) ? 0 : t;
  }
  textOrder.sort(function (a, b) { return lastTextMs(a.id) - lastTextMs(b.id); });

  var textTries = 0;
  var logQueued = [];
  if (!IS_REPLY) for (var qi = 0; qi < textOrder.length; qi++) {
    var o = textOrder[qi];
    if (closeSet.has(o.id)) continue;
    if (repliedSet.has(o.id)) continue;

    /* Read special instructions for this order (may contain better contact info) */
    var special = ST.contactInfo[o.id];
    if (!special && !ST.contactStep[o.id]) {
      /* First time seeing this order - scan order details for special instructions */
      special = await readSpecialInstructions(niisTab, o.id);
      if (special) ST.contactInfo[o.id] = special;
    }

    /* Determine contact method: notes/preferred contact > email > phone */
    var contactMethod = "phone";
    var contactValue = digitsOf(o.phone);
    if (special) {
      var pref = String(special.preferredContact || "").toLowerCase();
      if (pref.indexOf("email") >= 0 && special.email) { contactMethod = "email"; contactValue = special.email; }
      else if (pref.indexOf("call") >= 0 && special.phone) { contactMethod = "call"; contactValue = digitsOf(special.phone); }
      else if (special.phone && digitsOf(special.phone)) { contactMethod = "phone"; contactValue = digitsOf(special.phone); }
    }
    if (contactMethod === "phone" && !contactValue) {
      if (special && special.email) { contactMethod = "email"; contactValue = special.email; }
    }
    if (!contactValue) { STATS.noPhone.push(o.id); continue; }

    // Phone number used for texts/voicemail/call steps: prefer the resolved
    // contact value (manual/special alt phone), fall back to the order phone.
    var stepPhone = "";
    if (contactMethod === "phone" && contactValue) stepPhone = contactValue;
    else {
      var altPhone = (special && special.phone) ? special.phone : o.phone;
      stepPhone = digitsOf(altPhone);
    }

    if (o.dnt) { STATS.dnt.push(o.id); continue; }
    if (contactMethod === "phone") {
      var d = contactValue;
      if (isOptOut(o, d)) { STATS.dnt.push(o.id + "(opt-out)"); continue; }
    }

    var rb = replyRec(o.id);
    if (rb && rb.booked) continue; /* already on the calendar */
    var oDefer = deferredUntilMs(o.id);
    if (oDefer && oDefer > NOW) {
      var odLabel = o.id + "(until " + fmtDay(oDefer) + ")";
      if (STATS.deferredHold.indexOf(odLabel) < 0) STATS.deferredHold.push(odLabel);
      continue;
    }

    var step = ST.contactStep[o.id] || "text1";

    /* Legacy recovery: orders that already have a first text but are stuck at
     * "text1" (old buggy sequence) advance to "text2". */
    if (step === "text1" && ST.texted[o.id]) {
      ST.contactStep[o.id] = "text2";
      step = "text2";
    }

    /* Pipeline rules: a disabled step is skipped for the next enabled step. */
    if (!pipelineStepEnabled(step)) {
      ST.contactStep[o.id] = nextPipelineStep(step);
      continue;
    }

    /* ---- STEP 1: FIRST TEXT ---- */
    if (step === "text1") {
      var prev = ST.texted[o.id];
      if (prev && prev.date === ET.today) { STATS.already.push(o.id); continue; }
      if (textTries >= MAX_TEXTS) { STATS.deferred.push(o.id); continue; }
      textTries++;

      /* Send scheduling email if order has email (involve email as primary or secondary contact) */
      var orderEmail = (contactMethod === "email" ? contactValue : (o.email || (rb && rb.contactEmail) || (special && special.email)));
      if (orderEmail && !ST.emailsSent[o.id] && !isOptOut(o, contactValue || digitsOf(o.phone)) && !(rb && rb.booked) && !replyHold(rb)) {
        var emailSent = await sendSchedulingEmail(o, orderEmail);
        if (emailSent) {
          ST.emailsSent[o.id] = { date: ET.today, ts: new Date(NOW).toISOString() };
          STATS.emails.push(o.id);
        }
      }

      if (!canStart(11000)) { STATS.deferred.push(o.id + "(time)"); continue; }

      var d2 = stepPhone; /* phone for texting */
      if (!d2) { STATS.noPhone.push(o.id); continue; }

      var th = await readThreadCached(gvTab, d2);
      var stt = latestInbound(th);

      if (stt.inbound) {
        if (IS_COLD) { STATS.awaitingReply.push(o.id); continue; }
        var fresh = await readThread(gvTab, d2);
        await recordReply(o, fresh, latestInbound(fresh));
        continue;
      }
      if (stt.lastOut >= 0) {
        var lo = th.items[stt.lastOut];
        if (!lo.full || isTodayEt(fullDateMs(lo.full))) {
          ST.texted[o.id] = { date: ET.today, phone: d2, ts: new Date(NOW).toISOString() };
          STATS.already.push(o.id);
          continue;
        }
      }

      var hOut = humanOutbound(th, prev && prev.ts ? Date.parse(prev.ts) : (NOW - 3 * 86400000), 3 * 86400000);
      if (hOut) { STATS.awaitingReply.push(o.id + "(human)"); continue; }

      var message = msgFor(o);
      if (DRY) { STATS.sent.push(o.id + "(dry)"); continue; }

      var sres = (th.items.length === 0)
        ? await sendNewThread(gvTab, d2, message, { kind: "cold-text", orderId: o.id, detail: "First cold outreach text" })
        : await sendExistingThread(gvTab, d2, message, { kind: "cold-text", orderId: o.id, detail: "First cold outreach text" });

      if (!sres.ok) {
        STATS.errors.push(o.id + ":text:" + (sres.err || "unverified"));
        continue;
      }
      ST.texted[o.id] = { date: ET.today, phone: d2, ts: new Date(NOW).toISOString() };
      STATS.sent.push(o.id);
      ST.contactStep[o.id] = "text2";
      if (canStart(9000)) {
        var lr = await logAttempt(niisTab, o.id, "First text sent to " + d2);
        niisTab = lr.tab || niisTab;
        logQueued.push(o.id);
      } else {
        ST.pendingLog[o.id] = { date: ET.today, ts: new Date(NOW).toISOString(), note: "First text sent to " + d2 };
      }
      continue;
    }

    /* ---- STEP 2: SECOND TEXT ---- */
    if (step === "text2") {
      var d2 = stepPhone;
      if (!d2) { STATS.noPhone.push(o.id); continue; }
      var prev2 = ST.texted[o.id];
      if (prev2 && prev2.date === ET.today) { STATS.already.push(o.id); continue; }
      /* Require the configured wait (default 24h) between texts */
      if (prev2 && prev2.ts) {
        var hoursSince = (NOW - Date.parse(prev2.ts)) / 3600000;
        if (hoursSince < PIPELINE_TEXT_GAP_HOURS) { STATS.deferred.push(o.id + "(text too soon)"); continue; }
      }
      if (textTries >= MAX_TEXTS) { STATS.deferred.push(o.id); continue; }
      textTries++;

      if (!canStart(11000)) { STATS.deferred.push(o.id + "(time)"); continue; }

      var th2 = await readThreadCached(gvTab, d2);
      var stt2 = latestInbound(th2);
      if (stt2.inbound) {
        if (IS_COLD) { STATS.awaitingReply.push(o.id); continue; }
        var fresh2 = await readThread(gvTab, d2);
        await recordReply(o, fresh2, latestInbound(fresh2));
        continue;
      }

      var hOut2 = humanOutbound(th2, prev2 && prev2.ts ? Date.parse(prev2.ts) : (NOW - 3 * 86400000), 3 * 86400000);
      if (hOut2) { STATS.awaitingReply.push(o.id + "(human)"); continue; }

      var message2 = msgFor(o);
      if (DRY) { STATS.sent.push(o.id + "(dry)"); continue; }

      var sres2 = (th2.items.length === 0)
        ? await sendNewThread(gvTab, d2, message2, { kind: "cold-text", orderId: o.id, detail: "Second cold outreach text" })
        : await sendExistingThread(gvTab, d2, message2, { kind: "cold-text", orderId: o.id, detail: "Second cold outreach text" });

      if (!sres2.ok) {
        STATS.errors.push(o.id + ":text2:" + (sres2.err || "unverified"));
        continue;
      }
      ST.texted[o.id] = { date: ET.today, phone: d2, ts: new Date(NOW).toISOString() };
      STATS.sent.push(o.id);
      ST.contactStep[o.id] = "voicemail";
      if (canStart(9000)) {
        var lr2 = await logAttempt(niisTab, o.id, "Second text sent to " + d2);
        niisTab = lr2.tab || niisTab;
        logQueued.push(o.id);
      } else {
        ST.pendingLog[o.id] = { date: ET.today, ts: new Date(NOW).toISOString(), note: "Second text sent to " + d2 };
      }
      continue;
    }

    /* ---- STEP 3: VOICEMAIL (Slybroadcast ringless voicemail) ---- */
    if (step === "voicemail") {
      if (!slyConfigured()) { ST.contactStep[o.id] = "call"; continue; }
      var d3 = stepPhone;
      if (!d3) { STATS.noPhone.push(o.id); continue; }
      var vprev = ST.voicemails[o.id];
      if (vprev && vprev.date === ET.today) { STATS.already.push(o.id + "(voicemail today)"); continue; }
      if (!canStart(12000)) { STATS.deferred.push(o.id + "(time)"); continue; }
      var vr = await slySendVoicemail(o, d3);
      if (vr.ok) {
        ST.voicemails[o.id] = { date: ET.today, phone: d3, ts: new Date(NOW).toISOString(), sessionId: vr.sessionId || "" };
        STATS.voicemails.push(o.id);
        ST.contactStep[o.id] = "call";
        if (canStart(9000)) {
          var lvr = await logAttempt(niisTab, o.id, "Left message (Automated Slybroadcast voicemail).");
          niisTab = lvr.tab || niisTab;
          logQueued.push(o.id);
        } else {
          ST.pendingLog[o.id] = { date: ET.today, ts: new Date(NOW).toISOString(), note: "Left message (Automated Slybroadcast voicemail)." };
        }
        continue;
      }
      STATS.errors.push(o.id + ":voicemail:" + (vr.err || "unverified"));
      ST.contactStep[o.id] = "call";
      continue; /* fall through to call on next run if Slybroadcast fails */
    }

    /* ---- STEP 4: CALL (Twilio outbound callback to phone agent) ---- */
    if (step === "call") {
      if (!twilioCallbackConfigured()) {
        ST.contactStep[o.id] = "closeout";
        continue;
      }
      var d4 = stepPhone;
      if (!d4) { STATS.noPhone.push(o.id); continue; }
      /* Only place calls during business hours */
      if (!isBusinessHoursET(NOW)) {
        STATS.deferred.push(o.id + "(outside business hours)");
        continue;
      }
      if (!canStart(16000)) { STATS.deferred.push(o.id + "(time)"); continue; }

      /* Place Twilio call that connects to phone agent */
      var callResult = await placeTwilioCallback(d4, { kind: "pipeline-call", orderId: o.id, detail: "Outbound call to customer from phone agent" });
      if (callResult.ok) {
        ST.contactStep[o.id] = "closeout";
        STATS.voicemailCallbacks.push(o.id + "(manual-outbound-call)");
        /* Log the call attempt */
        if (canStart(9000)) {
          var lcr = await logAttempt(niisTab, o.id, "Placed outbound call from agent to " + d4);
          niisTab = lcr.tab || niisTab;
          logQueued.push(o.id);
        } else {
          ST.pendingLog[o.id] = { date: ET.today, ts: new Date(NOW).toISOString(), note: "Placed outbound call from agent to " + d4 };
        }
        continue;
      } else {
        STATS.errors.push(o.id + ":call:" + (callResult.err || "failed"));
        ST.contactStep[o.id] = "closeout";
        continue;
      }
    }

    /* ---- STEP 5: CLOSEOUT ---- */
    if (step === "closeout") {
      /* Wait the configured delay (default 24h) after last text before closeout */
      var qTexted = ST.texted[o.id];
      if (qTexted) {
        var qTextTs = qTexted.ts ? Date.parse(qTexted.ts) : Date.parse(String(qTexted.date || "") + "T00:00:00Z");
        if (!isNaN(qTextTs) && qTextTs > 0 && NOW - qTextTs < PIPELINE_CLOSEOUT_DELAY_HOURS * 3600 * 1000) {
          STATS.closeDeferred.push(o.id + "(waiting " + PIPELINE_CLOSEOUT_DELAY_HOURS + "h)");
          continue;
        }
      }

      if (!canStart(17000)) { STATS.closeDeferred.push(o.id + "(time)"); continue; }

      var cr = await closeOrder(niisTab, o.id, "Outreach complete: text → text → voicemail → call. No response. Closing out per client policy.");
      if (cr.ok) {
        closeAttempts.push(o.id);
        closeSet.add(o.id);
        closeCount++;
        ST.closed[o.id] = { date: ET.today, ts: new Date(NOW).toISOString(), url: cr.url || "", reason: "outreach-complete" };
        ST.contactStep[o.id] = "closeout";
      } else {
        ST.pendingClose[o.id] = { comment: "no contact info", ts: new Date(NOW).toISOString(), raw: "" };
        STATS.errors.push(o.id + ":close:" + (cr.err || "?"));
      }
      continue;
    }

    /* Unknown step - reset to text1 */
    ST.contactStep[o.id] = "text1";
  }  /* ---- verify texts / attempt logs / close-outs against the live queue ---- */
  STATS.queueAfter = null;
  if (canStart(6000)) {
    await nav(niisTab, NIIS_BASE + "/calendar/schedAppts.cfm");
    await waitForQueue(niisTab, clampWait(4000, 2500));
  }
  rows = await ev(niisTab, "(" + p_queueRows.toString() + ")()");
  var queueAfter = (rows || []).map(parseRow).filter(function (o) { return o.id; });
  var afterById = {};
  for (var ai = 0; ai < queueAfter.length; ai++) afterById[queueAfter[ai].id] = queueAfter[ai].attempts;
  STATS.queueAfter = queueAfter.length;

  var toVerify = logQueued.concat(pendingLogged, replyLogIds);
  for (var vi = 0; vi < toVerify.length; vi++) {
    var vid = toVerify[vi];
    var beforeN = attemptsBefore[vid];
    if (beforeN == null) beforeN = 0;
    var afterN = afterById[vid];
    if (afterN != null && afterN > beforeN) {
      if (STATS.logged.indexOf(vid) < 0) STATS.logged.push(vid);
      delete ST.pendingLog[vid];
    } else if (afterN == null && ST.closed[vid]) {
      delete ST.pendingLog[vid];
    } else {
      STATS.errors.push(vid + ":log-not-recorded");
      ST.pendingLog[vid] = { date: ET.today, ts: new Date(NOW).toISOString() };
    }
  }

  for (var xi = 0; xi < closeAttempts.length; xi++) {
    var cid = closeAttempts[xi];
    if (afterById[cid] != null) {
      delete ST.closed[cid];
      STATS.errors.push(cid + ":close-still-open");
    } else {
      STATS.closed.push(cid);
    }
  }
  for (var yi = 0; yi < queueAfter.length; yi++) delete ST.closed[queueAfter[yi].id];

  /* Remove tracking state for orders no longer in the NIIS unscheduled queue
   * (booked elsewhere, cancelled, or removed). Preserves ST.closed history and
   * reply state for booked orders the reply job still needs to handle. */
  var queueAfterIds = {};
  for (var qai = 0; qai < queueAfter.length; qai++) queueAfterIds[queueAfter[qai].id] = true;
  ["contactStep", "deferredUntil", "pendingClose", "contactInfo", "texted"].forEach(function (mapName) {
    var map = ST[mapName];
    if (!map || typeof map !== "object") return;
    Object.keys(map).forEach(function (k) {
      if (!queueAfterIds[k] && !ST.closed[k] && !(ST.replies[k] && ST.replies[k].booked)) delete map[k];
    });
  });

  /* prune state */
  var cutoff = NOW - 90 * 24 * 3600 * 1000;
  Object.keys(ST.texted).forEach(function (k) {
    var v = ST.texted[k];
    if (v && v.ts && Date.parse(v.ts) < cutoff) delete ST.texted[k];
  });
  var closedKeys = Object.keys(ST.closed);
  if (closedKeys.length > 300) {
    closedKeys.sort(function (a, b) { return (ST.closed[a].ts || "") < (ST.closed[b].ts || "") ? 1 : -1; });
    closedKeys.slice(300).forEach(function (k) { delete ST.closed[k]; });
  }
  Object.keys(ST.replies).forEach(function (k) {
    var v = ST.replies[k];
    var when = v && v.at ? Date.parse(v.at) : 0;
    if (!when || when < cutoff) delete ST.replies[k];
  });
  Object.keys(ST.optOut).forEach(function (k) {
    var v = ST.optOut[k];
    var when = v && v.ts ? Date.parse(v.ts) : 0;
    if (!when || when < cutoff) delete ST.optOut[k];
  });
  Object.keys(ST.reminders).forEach(function (k) {
    var v = ST.reminders[k];
    var when = v && v.ts ? Date.parse(v.ts) : 0;
    if (!when || when < cutoff) delete ST.reminders[k];
  });
  Object.keys(ST.voicemails).forEach(function (k) {
    var v = ST.voicemails[k];
    var when = v && v.ts ? Date.parse(v.ts) : 0;
    if (!when || when < cutoff) delete ST.voicemails[k];
  });
  var syncCutoff = NOW - 180 * 24 * 3600 * 1000;
  Object.keys(ST.selfBookedSync).forEach(function (k) {
    var v = ST.selfBookedSync[k];
    var when = v && v.at ? Date.parse(v.at) : 0;
    if (!when || when < syncCutoff) delete ST.selfBookedSync[k];
  });
  /* Keep a deferral until 30 days after its resume date passes; invalid
   * entries are dropped. (In the cold role this map is read-only peer state.) */
  Object.keys(ST.deferredUntil).forEach(function (k) {
    var v = ST.deferredUntil[k];
    var until = v ? Date.parse(v.until || v.date || "") : 0;
    if (!until || isNaN(until) || until < NOW - 30 * 86400000) delete ST.deferredUntil[k];
  });
  Object.keys(ST.travelCache).forEach(function (k) {
    var v = ST.travelCache[k];
    if (!v || !v.at || v.at < NOW - 90 * 86400000) delete ST.travelCache[k];
  });
  Object.keys(ST.travelGeo).forEach(function (k) {
    var v = ST.travelGeo[k];
    if (!v || !v.at || v.at < NOW - 180 * 86400000) delete ST.travelGeo[k];
  });
  Object.keys(ST.conflictResolutions).forEach(function (k) {
    var v = ST.conflictResolutions[k];
    var when = v && v.at ? Date.parse(v.at) : 0;
    if (!when || when < NOW - 30 * 86400000) delete ST.conflictResolutions[k];
  });

  var awaiting = [];
  for (var ari = 0; ari < STATS.awaitingReply.length; ari++) {
    if (awaiting.indexOf(STATS.awaitingReply[ari]) < 0) awaiting.push(STATS.awaitingReply[ari]);
  }

  var P = [];
  var label = IS_REPLY ? "NIIS reply handling" : (IS_COLD ? "NIIS cold texting" : "NIIS automation");
  P.push(label + " - " + ET.today + " " + ET.hhmm + " ET" + (DRY ? " [DRY RUN]" : ""));
  P.push("Queue: " + STATS.queued + " at start" + (STATS.queueAfter != null ? ", " + STATS.queueAfter + " now" : ""));
  P.push("Run time: " + Math.round(elapsedMs() / 1000) + "s");
  if (STATS.relogged) P.push("NIIS session had expired - signed in automatically.");
  if (!IS_REPLY) {
    P.push("Texts sent: " + STATS.sent.length + (STATS.sent.length ? " (" + STATS.sent.slice(0, 40).join(", ") + ")" : ""));
    if (STATS.emails.length) P.push("Emails sent: " + STATS.emails.length + " (" + STATS.emails.slice(0, 20).join(", ") + ")");
    if (STATS.voicemails.length) P.push("Voicemails sent: " + STATS.voicemails.length + " (" + STATS.voicemails.slice(0, 20).join(", ") + ")");
    P.push("Attempts logged: " + STATS.logged.length);
    P.push("Close-outs: " + STATS.closed.length + (STATS.closed.length ? " (" + STATS.closed.join(", ") + ")" : ""));
  } else {
    P.push("Attempts logged: " + STATS.logged.length);
  }
  if (!IS_COLD) {
    if (STATS.selfBookedSynced.length) P.push("Calendar appts synced to NIIS: " + STATS.selfBookedSynced.slice(0, 10).join(", "));
    if (STATS.selfBookedManual.length) P.push("Self-booked today needing manual NIIS entry: " + STATS.selfBookedManual.slice(0, 10).join(", "));
    if (STATS.selfBookedOutOfHorizon.length) P.push("Self-booked beyond 14-day limit (not synced - reschedule/cancel): " + STATS.selfBookedOutOfHorizon.slice(0, 10).join(", "));
    if (STATS.reminders.length) P.push("Appointment reminders sent: " + STATS.reminders.slice(0, 10).join(", "));
    if (STATS.reminderErrors.length) P.push("Reminder issues: " + STATS.reminderErrors.slice(0, 5).join(" | "));
    if (STATS.voicemailCallbacks.length) P.push("Voicemail callbacks placed: " + STATS.voicemailCallbacks.slice(0, 10).join(", "));
    if (STATS.voicemailCallbackErrors.length) P.push("Voicemail callback issues: " + STATS.voicemailCallbackErrors.slice(0, 5).join(" | "));
    if (STATS.agendaSent.length) P.push("Morning agenda sent to Matt: " + STATS.agendaSent.join(", "));
    if (STATS.agendaErrors.length) P.push("Agenda issues: " + STATS.agendaErrors.slice(0, 5).join(" | "));
    if (STATS.replyBooked.length) P.push("Appointments booked: " + STATS.replyBooked.slice(0, 10).join(", "));
    if (STATS.replyRescheduled.length) P.push("Appointments rescheduled: " + STATS.replyRescheduled.slice(0, 10).join(", "));
    if (STATS.replyRescheduleProposed.length) P.push("Reschedule times offered: " + STATS.replyRescheduleProposed.slice(0, 10).join(", "));
    if (STATS.conflictRescheduled.length) P.push("Auto-rescheduled for travel conflicts: " + STATS.conflictRescheduled.slice(0, 8).join(" | "));
    if (STATS.conflictsManual.length) P.push("Travel conflicts needing manual attention: " + STATS.conflictsManual.slice(0, 8).join(" | "));
    if (STATS.conflictDry.length) P.push("Travel conflicts detected: " + STATS.conflictDry.slice(0, 8).join(" | "));
    if (STATS.replyProposed.length) P.push("Times proposed: " + STATS.replyProposed.slice(0, 10).join(", "));
    if (STATS.replyDeferred.length) P.push("Customer-requested deferrals: " + STATS.replyDeferred.slice(0, 10).join(", "));
    if (STATS.replyManual.length) P.push("Replies left for manual: " + STATS.replyManual.slice(0, 10).join(", "));
    if (STATS.humanHold.length) P.push("Human-handled threads left alone: " + STATS.humanHold.slice(0, 10).join(", "));
    if (STATS.optedOut.length) P.push("Asked not to text: " + STATS.optedOut.slice(0, 10).join(", "));
    if (STATS.replyDeadEnd.length) P.push("Closed out (dead-end reply): " + STATS.replyDeadEnd.slice(0, 10).join(", "));
    if (STATS.replyErrors.length) P.push("Reply errors: " + STATS.replyErrors.slice(0, 6).join(" | "));
  }
  if (!IS_REPLY) {
    if (awaiting.length) P.push("Customer replies (handled by reply job): " + awaiting.length + (awaiting.length <= 10 ? " (" + awaiting.join(", ") + ")" : ""));
    if (STATS.already.length) P.push("Already texted today: " + STATS.already.length);
    if (STATS.noPhone.length) P.push("No phone: " + STATS.noPhone.join(", "));
    if (STATS.dnt.length) P.push("DO NOT TEXT: " + STATS.dnt.join(", "));
    if (STATS.deferred.length) P.push("Text deferred to next run: " + STATS.deferred.length);
    if (STATS.deferredHold.length) P.push("Waiting until customer-requested date (" + STATS.deferredHold.length + "): " + STATS.deferredHold.slice(0, 20).join(", "));
    if (STATS.closeSkipped.length) P.push("Not closed (attempts/63 rule): " + STATS.closeSkipped.slice(0, 20).join(", "));
    if (STATS.closeDeferred.length) P.push("Close-outs deferred: " + STATS.closeDeferred.length);
    if (STATS.peerWarn) P.push("Shared state: " + STATS.peerWarn);
  }
  var pendingLeft = Object.keys(ST.pendingLog).length;
  if (pendingLeft) P.push("Attempt logs awaiting retry: " + pendingLeft);
  if (STATS.errors.length) P.push("ERRORS: " + STATS.errors.slice(0, 10).join(" | "));
  P.push("Informational only - no action needed.");

  /* Text the owner when something needs eyes: fresh errors (1 h cooldown per
   * signature), new manual replies (deduped in ST.notifiedManual), or an
   * auto-recovered NIIS session. Marked only after a verified send, so a
   * skipped (no-budget) alert simply retries on the next run. */
  var errSig = STATS.errors.join("|").slice(0, 300);
  var errCooldown = !!(ST.lastErrNotify && ST.lastErrNotify.sig === errSig && (NOW - (ST.lastErrNotify.ts || 0)) < 3600000);
  if (STATS.relogged) notifyLines.push("NIIS session had expired; auto-login recovered it.");
  if (STATS.errors.length && !errCooldown) notifyLines.push("Errors: " + STATS.errors.slice(0, 3).join(" | "));
  if (notifyLines.length) {
    var sentOk = await maybeNotify(notifyLines);
    if (sentOk) {
      for (var nsi = 0; nsi < notifyManualSigs.length; nsi++) ST.notifiedManual[notifyManualSigs[nsi]] = new Date(NOW).toISOString();
      if (Object.keys(ST.notifiedManual).length > 500) ST.notifiedManual = {}; /* cap; worst case one re-alert */
      if (STATS.errors.length) ST.lastErrNotify = { sig: errSig, ts: NOW };
    }
  }

  try { await tools.browser.tabs.close({ tabID: gvTab }); } catch (e) {}
  try { await tools.browser.tabs.close({ tabID: niisTab }); } catch (e) {}

  var didWork = STATS.sent.length || STATS.emails.length || STATS.voicemails.length || STATS.logged.length || STATS.closed.length || STATS.replyBooked.length || STATS.replyProposed.length || STATS.replyRescheduled.length || STATS.replyRescheduleProposed.length || STATS.conflictRescheduled.length;
  var handledReply = STATS.replyBooked.length || STATS.replyProposed.length || STATS.replyRescheduled.length || STATS.replyRescheduleProposed.length || STATS.replyManual.length || STATS.replyDeferred.length || STATS.optedOut.length || STATS.replyDeadEnd.length || STATS.reminders.length || STATS.voicemailCallbacks.length || STATS.voicemailCallbackErrors.length || STATS.selfBookedSynced.length || STATS.selfBookedManual.length || STATS.humanHold.length || STATS.conflictRescheduled.length || STATS.conflictsManual.length;
  var sinceReport = NOW - (ST.lastReportTs || 0);
  var shouldReport = DRY || STATS.errors.length || STATS.relogged;
  if (IS_REPLY) {
    shouldReport = shouldReport || handledReply || STATS.replyErrors.length;
  } else {
    shouldReport = shouldReport || (didWork && sinceReport >= 3600000);
  }
  if (shouldReport) {
    ST.lastReportTs = NOW;
    return { state: ST, send: { prompt: P.join("\n") } };
  }
  return { state: ST };
} catch (err) {
  var emsg = (err && err.message) ? err.message : String(err);
  var failSig = String(emsg || "").slice(0, 300);
  var failCd = !!(ST.lastFatalNotify && ST.lastFatalNotify.sig === failSig && (NOW - (ST.lastFatalNotify.ts || 0)) < 3600000);
  var failSent = false;
  try { if (gvTab && !failCd) failSent = await maybeNotify(["Automation run FAILED: " + failSig]); } catch (e) {}
  if (failSent) ST.lastFatalNotify = { sig: failSig, ts: NOW };
  try { if (gvTab) await tools.browser.tabs.close({ tabID: gvTab }); } catch (e) {}
  try { if (niisTab) await tools.browser.tabs.close({ tabID: niisTab }); } catch (e) {}
  return {
    state: ST,
    send: { prompt: "NIIS automation FAILED at " + ET.today + " " + ET.hhmm + " ET: " + emsg + ". Nothing else was touched. Please check the browser session." }
  };
}
