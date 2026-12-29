/* Standalone Docker runner for the NIIS scheduling automation.
 * - Persistent Chromium profile (Google Voice + NIIS sessions) on /app/data
 * - Per-role JSON state on /app/state
 * - Weekday schedule in America/New_York matching the desktop jobs:
 *     cold  : every 10 min, minutes 0/10/20/30/40/50, hours 7-18 only
 *     reply : every tick (2 s), all hours (all day) for near-real-time replies
 * - Modes:
 *     default        scheduler loop
 *     MODE=once      run one role once (ROLE=cold|reply|all, DRY_RUN=1 optional) and exit
 *     MODE=login     open persistent browser for interactive Google Voice login (use VNC=1)
 */

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { createTools, sleep } = require('./shim');
const { holidayName } = require('./holidays');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STATE_DIR = process.env.STATE_DIR || path.join(__dirname, 'state');
process.env.STATE_DIR = STATE_DIR; /* shared with automation_source.js's voice bridge */
const LOG_DIR = process.env.LOG_DIR || path.join(__dirname, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'automation.log');
const PROFILE_DIR = path.join(DATA_DIR, 'browser');

function ensureDir(d) { fs.mkdirSync(d, { recursive: true }); }
function log(msg) {
  const line = '[' + new Date().toISOString() + '] ' + msg;
  try { console.log(line); } catch (e) {}
  try { ensureDir(LOG_DIR); fs.appendFileSync(LOG_FILE, line + '\n'); } catch (e) {}
}

function stateFile(role) { return path.join(STATE_DIR, role + '.json'); }
function readState(role) {
  try {
    const raw = fs.readFileSync(stateFile(role), 'utf8');
    const obj = JSON.parse(raw || '{}');
    return obj && typeof obj === 'object' ? obj : {};
  } catch (e) { return {}; }
}
function writeState(role, st) {
  ensureDir(STATE_DIR);
  const tmp = stateFile(role) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(st, null, 1), { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch (e) {}
  fs.renameSync(tmp, stateFile(role));
}

/* Merge map entries changed on disk (e.g. dashboard defer/resolve) while a
 * reply run was in flight, without clobbering changes the run made in memory. */
function mergeExternalMap(target, diskMap, startMap) {
  const out = (target && typeof target === 'object') ? target : {};
  const disk = (diskMap && typeof diskMap === 'object') ? diskMap : {};
  const start = (startMap && typeof startMap === 'object') ? startMap : {};
  const keys = new Set(Object.keys(disk).concat(Object.keys(start)));
  keys.forEach(function (k) {
    const dJson = JSON.stringify(disk[k]);
    const sJson = JSON.stringify(start[k]);
    if (dJson === sJson) return;
    if (Object.prototype.hasOwnProperty.call(disk, k)) out[k] = disk[k];
    else delete out[k];
  });
  return out;
}

/* Runtime metadata for the web dashboard (last run per role + latest report). */
const RUNTIME_FILE = path.join(STATE_DIR, 'runtime.json');
function readRuntime() {
  try {
    const obj = JSON.parse(fs.readFileSync(RUNTIME_FILE, 'utf8') || '{}');
    return obj && typeof obj === 'object' ? obj : {};
  } catch (e) { return {}; }
}
function writeRuntime(role, patch) {
  try {
    const rt = readRuntime();
    if (!rt.roles || typeof rt.roles !== 'object') rt.roles = {};
    rt.roles[role] = Object.assign({}, rt.roles[role] || {}, patch);
    rt.updatedAt = new Date().toISOString();
    ensureDir(STATE_DIR);
    const tmp = RUNTIME_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(rt, null, 1), { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch (e) {}
    fs.renameSync(tmp, RUNTIME_FILE);
  } catch (e) {}
}

function automationList() {
  return {
    now: new Date().toISOString(),
    automations: [
      { id: 'cold', name: 'NIIS Cold Texting', state: readState('cold') },
      { id: 'reply', name: 'NIIS Reply Handling', state: readState('reply') }
    ]
  };
}

/* Build the automation function from the shared source, replacing credential
 * placeholders with env values only in memory (never written to disk). */
function loadAutomationSource() {
  let src = fs.readFileSync(path.join(__dirname, 'automation_source.js'), 'utf8');
  function put(placeholder, value) { src = src.split(placeholder).join(String(value == null ? '' : value)); }
  put('__NIIS_USER__', process.env.NIIS_USER || '');
  put('__NIIS_PASS__', process.env.NIIS_PASS || '');
  put('__GCAL_CLIENT_ID__', process.env.GCAL_CLIENT_ID || '');
  put('__GCAL_SECRET__', process.env.GCAL_CLIENT_SECRET || '');
  put('__GCAL_REFRESH__', process.env.GCAL_REFRESH || '');
  if (process.env.GCAL_CALENDAR) {
    src = src.replace(/calendar:\s*"matt@leavittunited\.com"/, 'calendar: ' + JSON.stringify(process.env.GCAL_CALENDAR));
  }
  const budget = Number(process.env.BUDGET_MS);
  if (budget && budget >= 5000) {
    src = src.replace(/const BUDGET_MS = 27000;/, 'const BUDGET_MS = ' + Math.floor(budget) + ';');
  } else {
    src = src.replace(/const BUDGET_MS = 27000;/, 'const BUDGET_MS = 90000;');
  }
  return src;
}

let browserContext = null;
let shuttingDown = false;
async function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  log('shutdown signal ' + sig + ' - closing browser');
  try {
    if (browserContext) {
      await Promise.race([
        browserContext.close().catch(function () {}),
        new Promise(function (resolve) { setTimeout(resolve, 5000); })
      ]);
    }
  } catch (e) {}
  process.exit(0);
}
process.on('SIGTERM', function () { shutdown('SIGTERM'); });
process.on('SIGINT', function () { shutdown('SIGINT'); });

async function getContext() {
  if (browserContext) return browserContext;
  ensureDir(PROFILE_DIR);
  const headless = process.env.HEADLESS !== '0';
  const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: headless,
    viewport: { width: 1280, height: 900 },
    timezoneId: 'America/New_York',
    locale: 'en-US',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled']
  });
  ctx.on('close', function () { browserContext = null; });
  browserContext = ctx;
  return ctx;
}

let busy = false;

function holidaysDisabled() { return String(process.env.HOLIDAYS_DISABLED || '') === '1'; }

async function runRole(role, options) {
  options = options || {};
  /* No automated texts, emails, voicemails, or outbound calls on holidays. */
  if (!holidaysDisabled()) {
    const ht = etNow();
    const hname = holidayName(ht.today);
    if (hname) {
      log('skip role=' + role + ' on holiday ' + hname + ' (' + ht.today + ') - no texts or calls');
      return;
    }
  }
  if (busy) { log('skip role=' + role + ' (another run is active)'); return; }
  busy = true;
  const started = Date.now();
  const startedIso = new Date(started).toISOString();
  try {
    const ctx = await getContext();
    const tools = createTools(ctx, { automation: { list: automationList } });
    const state = readState(role);
    const startPaused = !!state.paused;
    const startAlertsOff = !!state.alertsOff;
    const startDeferred = JSON.parse(JSON.stringify(state.deferredUntil || {}));
    const startResolved = JSON.parse(JSON.stringify(state.resolvedManual || {}));
    const startColdMaps = role === 'cold' ? {
      contactStep: JSON.parse(JSON.stringify(state.contactStep || {})),
      texted: JSON.parse(JSON.stringify(state.texted || {})),
      voicemails: JSON.parse(JSON.stringify(state.voicemails || {})),
      closed: JSON.parse(JSON.stringify(state.closed || {}))
    } : null;
    const args = {
      role: role,
      agendaPhone: process.env.AGENDA_PHONE || '',
      telegramToken: process.env.TELEGRAM_TOKEN || '',
      telegramChats: process.env.TELEGRAM_CHATS || '',
      slyUid: process.env.SLYBROADCAST_UID || '',
      slyPassword: process.env.SLYBROADCAST_PASSWORD || '',
      slyAudio: process.env.SLYBROADCAST_AUDIO || '',
      slySysAudio: process.env.SLYBROADCAST_SYS_AUDIO || '',
      slyUrl: process.env.SLYBROADCAST_AUDIO_URL || '',
      slyAudioType: process.env.SLYBROADCAST_AUDIO_TYPE || 'wav',
      slyCallerId: process.env.SLYBROADCAST_CALLER_ID || '',
      slyMinAttempts: process.env.SLYBROADCAST_MIN_ATTEMPTS || '',
      slyApiUrl: process.env.SLYBROADCAST_API_URL || '',
      manualReschedule: process.env.MANUAL_RESCHEDULE || '',
      conflictExemptOrders: process.env.CONFLICT_EXEMPT_ORDERS || '',
      emailFrom: process.env.EMAIL_FROM || '',
      emailGmailClientId: process.env.GMAIL_CLIENT_ID || '',
      emailGmailClientSecret: process.env.GMAIL_CLIENT_SECRET || '',
      emailGmailRefresh: process.env.GMAIL_REFRESH || '',
      twilioAccountSid: process.env.TWILIO_ACCOUNT_SID || '',
      twilioAuthToken: process.env.TWILIO_AUTH_TOKEN || '',
      twilioFromNumber: process.env.TWILIO_FROM_NUMBER || '',
      twilioCallerId: process.env.TWILIO_CALLER_ID || '',
      voicePublicUrl: process.env.VOICE_PUBLIC_URL || ''
    };
    if (options.dry) args.dryRun = true;
    if (process.env.ONLY) args.only = process.env.ONLY;
    const input = { state: state, now: Date.now(), runs: state.__runs || 0, args: args };
    const source = loadAutomationSource();
    const factory = new Function('input', 'tools', '__fs', '__path', 'return (async () => {\n' + source + '\n})();');
    const res = await factory(input, tools, require('fs'), require('path'));
    if (res && res.state && typeof res.state === 'object') {
      res.state.__runs = (res.state.__runs || 0) + 1;
      if (role === 'reply') {
        /* The web dashboard may edit reply.json while this run is in flight
         * (pause/alerts, deferrals, resolved issues, reschedule requests).
         * Merge those disk-only changes back in so they are not lost; entries
         * this run changed in memory stay intact unless the same field changed
         * on disk relative to the run's starting snapshot. */
        try {
          const disk = readState('reply');
          if (!!disk.paused !== startPaused) res.state.paused = !!disk.paused;
          if (!!disk.alertsOff !== startAlertsOff) res.state.alertsOff = !!disk.alertsOff;
          res.state.deferredUntil = mergeExternalMap(res.state.deferredUntil, disk.deferredUntil, startDeferred);
          res.state.resolvedManual = mergeExternalMap(res.state.resolvedManual, disk.resolvedManual, startResolved);
          const diskReqs = Array.isArray(disk.webRescheduleRequests) ? disk.webRescheduleRequests : [];
          if (diskReqs.length) {
            const mem = Array.isArray(res.state.webRescheduleRequests) ? res.state.webRescheduleRequests : [];
            const seen = new Set(mem.map(r => r && r.id));
            diskReqs.forEach(r => { if (r && r.id && !seen.has(r.id)) mem.push(r); });
            res.state.webRescheduleRequests = mem;
          }
        } catch (e) {}
      }
      if (role === 'cold' && startColdMaps) {
        /* The web dashboard can move orders / reset pipeline steps on cold.json
         * while a cold run is in flight. Preserve those dashboard edits. */
        try {
          const disk = readState('cold');
          res.state.contactStep = mergeExternalMap(res.state.contactStep, disk.contactStep, startColdMaps.contactStep);
          res.state.texted = mergeExternalMap(res.state.texted, disk.texted, startColdMaps.texted);
          res.state.voicemails = mergeExternalMap(res.state.voicemails, disk.voicemails, startColdMaps.voicemails);
          res.state.closed = mergeExternalMap(res.state.closed, disk.closed, startColdMaps.closed);
        } catch (e) {}
      }
      writeState(role, res.state);
    }
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    const report = res && res.send && res.send.prompt ? String(res.send.prompt) : '';
    if (report) {
      log('REPORT role=' + role + ' (' + secs + 's)\n' + report);
    } else {
      log('run done role=' + role + ' (' + secs + 's)');
    }
    const failedReport = /^NIIS automation FAILED/i.test(report);
    const rtPatch = {
      lastRunAt: startedIso,
      endedAt: new Date().toISOString(),
      durationSec: Number(secs),
      ok: !failedReport,
      error: ''
    };
    if (report) {
      rtPatch.report = report;
      rtPatch.reportAt = new Date().toISOString();
    } else {
      /* A successful run with nothing to report should not leave an old
       * failure report on the dashboard as if it were current. */
      const prev = (readRuntime().roles || {})[role] || {};
      if (/^NIIS automation FAILED/i.test(String(prev.report || ''))) {
        rtPatch.report = '';
        rtPatch.reportAt = '';
      }
    }
    writeRuntime(role, rtPatch);
  } catch (e) {
    log('run ERROR role=' + role + ': ' + (e && e.stack ? e.stack : e));
    writeRuntime(role, {
      lastRunAt: startedIso,
      endedAt: new Date().toISOString(),
      durationSec: Number(((Date.now() - started) / 1000).toFixed(1)),
      ok: false,
      error: String(e && e.message ? e.message : e).slice(0, 500)
    });
  } finally {
    busy = false;
  }
}

function etNow() {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  });
  const p = {};
  fmt.formatToParts(new Date()).forEach(function (x) { p[x.type] = x.value; });
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const hh = Number(p.hour) % 24;
  const mm = Number(p.minute);
  return {
    dow: days.indexOf(p.weekday), hh: hh, mm: mm,
    today: p.year + '-' + p.month + '-' + p.day,
    hhmm: String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0')
  };
}

async function loginMode() {
  const ctx = await getContext();
  const page = await ctx.newPage();
  try { await page.goto('https://voice.google.com/u/0/messages', { waitUntil: 'domcontentloaded', timeout: 30000 }); } catch (e) {}
  try {
    const p2 = await ctx.newPage();
    await p2.goto('https://nationalis.com/login.cfm', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(function () {});
  } catch (e) {}
  log('LOGIN MODE: browser open. Connect via noVNC on port 6080 and sign into Google Voice (and NIIS if needed). Leave this running.');
  setInterval(function () {}, 3600000);
}

async function main() {
  const mode = String(process.env.MODE || 'run').toLowerCase();
  const argCmd = (process.argv[2] || '').toLowerCase();
  if (mode === 'login' || argCmd === 'login') {
    await loginMode();
    return;
  }
  if (mode === 'once' || argCmd === 'once') {
    const role = String(process.env.ROLE || 'cold').toLowerCase();
    log('once mode role=' + role + (process.env.DRY_RUN === '1' ? ' DRY_RUN' : ''));
    await runRole(role, { dry: process.env.DRY_RUN === '1' });
    try { if (browserContext) await browserContext.close(); } catch (e) {}
    process.exit(0);
  }

  log('Scheduler starting (weekdays all day; cold 7:00-18:00 ET, reply every 2s all day; US holidays off)');
  let lastFired = { cold: '', reply: '' };
  let tickSeq = 0;
  let lastHolidayLog = '';
  async function tick() {
    const t = etNow();
    if (t.dow < 1 || t.dow > 5) return;
    if (!holidaysDisabled()) {
      const hname = holidayName(t.today);
      if (hname) {
        if (lastHolidayLog !== t.today) {
          lastHolidayLog = t.today;
          log('holiday: ' + hname + ' (' + t.today + ') - automation paused; no texts or calls');
        }
        return;
      }
    }
    lastHolidayLog = '';
    tickSeq++;
    const slots = [];
    /* Cold is time-windowed (:00/:10/.../:50, 7:00-18:00 ET), so give it priority over reply. */
    if (t.mm % 10 === 0 && t.hh >= 7 && t.hh <= 18) slots.push('cold');
    slots.push('reply');
    for (const role of slots) {
      const key = role === 'reply'
        ? t.today + '|' + t.hhmm + '|' + tickSeq + '|reply'
        : t.today + '|' + t.hhmm + '|' + role;
      if (lastFired[role] === key) continue;
      if (busy) continue;
      lastFired[role] = key;
      log('tick ' + role + ' at ' + t.hhmm + ' ET');
      runRole(role, {}).catch(function (e) { log('tick error ' + role + ': ' + e); });
    }
  }
  setInterval(function () { tick().catch(function (e) { log('tick loop error: ' + e); }); }, 2000);
  tick().catch(function (e) { log('initial tick error: ' + e); });
  setInterval(function () {}, 3600000);
}

main().catch(function (e) {
  log('FATAL ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
