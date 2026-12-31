/* Password-protected web dashboard for the NIIS scheduling automation.
 * Reads state/cold.json, state/reply.json, state/runtime.json and the log tail.
 * Pulls upcoming USAA inspection appointments from Google Calendar.
 * Can pause/resume automation and toggle alerts by updating reply state.
 * Runs as its own service (see docker-compose.yml); no npm dependencies. */

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const voice = require('./voice');
const { holidayName } = require('./holidays');

const PORT = Number(process.env.WEB_PORT || 8787);
const HOST = process.env.WEB_HOST || '0.0.0.0';
const STATE_DIR = process.env.STATE_DIR || path.join(__dirname, 'state');
const LOG_DIR = process.env.LOG_DIR || path.join(__dirname, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'automation.log');
const UI_FILE = path.join(__dirname, 'web_ui.html');
const VENDOR_DIR = path.join(__dirname, 'vendor');
const WEB_USER = process.env.WEB_USER || 'admin';
const WEB_PASSWORD = process.env.WEB_PASSWORD || '';
const NIIS_USER = process.env.NIIS_USER || '';
const NIIS_PASS = process.env.NIIS_PASS || '';
const GITHUB_REPO = process.env.GITHUB_REPO || 'midsummerred32/niis-scheduling-automation';
const FEATURE_FILE = path.join(STATE_DIR, 'feature_requests.json');
const SENT_ACTIVITY_FILE = path.join(STATE_DIR, 'sent_activity.jsonl');
const TWILIO_ACCOUNT_SID = String(process.env.TWILIO_ACCOUNT_SID || '');
const TWILIO_AUTH_TOKEN = String(process.env.TWILIO_AUTH_TOKEN || '');
const TWILIO_FROM_NUMBER = String(process.env.TWILIO_FROM_NUMBER || '');
const TWILIO_CALLER_ID = String(process.env.TWILIO_CALLER_ID || '');
/* Google Voice number (Slybroadcast uses it as caller ID); never dial it. */
const GOOGLE_VOICE_NUMBER = String(process.env.SLYBROADCAST_CALLER_ID || process.env.GOOGLE_VOICE_NUMBER || '');
const VOICE_PUBLIC_URL = String(process.env.VOICE_PUBLIC_URL || '').replace(/\/+$/, '');
/* Internal noVNC websocket/static server in the niis-automation container. */
const BROWSER_VIEW_UPSTREAM = String(process.env.BROWSER_VIEW_UPSTREAM || 'http://niis-automation:6080').replace(/\/+$/, '');
let BROWSER_VIEW_HOST = 'niis-automation';
let BROWSER_VIEW_PORT = 6080;
try {
  const bu = new URL(BROWSER_VIEW_UPSTREAM);
  if (bu.hostname) BROWSER_VIEW_HOST = bu.hostname;
  if (bu.port) BROWSER_VIEW_PORT = Number(bu.port);
  else if (bu.protocol === 'https:') BROWSER_VIEW_PORT = 443;
  else if (bu.protocol === 'http:') BROWSER_VIEW_PORT = 80;
} catch (e) {}

const GCAL = {
  clientId: process.env.GCAL_CLIENT_ID || '',
  secret: process.env.GCAL_CLIENT_SECRET || '',
  refresh: process.env.GCAL_REFRESH || '',
  calendar: process.env.GCAL_CALENDAR || 'matt@leavittunited.com'
};

/* ---------- Google sign-in (optional; restricted to allowed domains) ---------- */
/* Uses a dedicated Web-application OAuth client (GOOGLE_CLIENT_ID/SECRET).
 * Deliberately no fallback to the Calendar client (GCAL_CLIENT_*): Calendar
 * clients are commonly Desktop-type and lack the dashboard redirect URI, so
 * auto-enabling sign-in with one would strand browser users on a Google
 * redirect_uri_mismatch error. Google sign-in activates only when both
 * GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are set on the host. */
const GOOGLE_CLIENT_ID = String(process.env.GOOGLE_CLIENT_ID || '').trim();
const GOOGLE_CLIENT_SECRET = String(process.env.GOOGLE_CLIENT_SECRET || '').trim();
const GOOGLE_ALLOWED_DOMAINS = String(process.env.GOOGLE_ALLOWED_DOMAIN || 'leavittunited.com')
  .split(/[\s,;]+/).map(function (s) { return s.trim().toLowerCase().replace(/^@/, '').replace(/^\*\./, ''); }).filter(Boolean);
const GOOGLE_REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI || '';
const GOOGLE_CONFIGURED = !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET && GOOGLE_ALLOWED_DOMAINS.length);
/* basic | google | both (default: both when Google is configured, else basic) */
const WEB_AUTH_MODE = String(process.env.WEB_AUTH_MODE || (GOOGLE_CONFIGURED ? 'both' : 'basic')).toLowerCase();
const BASIC_ALLOWED = WEB_AUTH_MODE !== 'google' && !!WEB_PASSWORD;
const GOOGLE_ALLOWED = WEB_AUTH_MODE !== 'basic' && GOOGLE_CONFIGURED;
/* Session signing secret. Set SESSION_SECRET on the VM (long random hex);
 * the fallback derives a stable secret from WEB_PASSWORD so restarts keep
 * existing sessions when no explicit secret is configured. */
const SESSION_SECRET = String(process.env.SESSION_SECRET || '').trim() ||
  crypto.createHash('sha256').update('niis-session:' + (WEB_PASSWORD || GOOGLE_CLIENT_SECRET || 'niis-dashboard')).digest('hex');
const SESSION_MAX_AGE_SEC = 7 * 24 * 60 * 60;

if (!WEB_PASSWORD && !GOOGLE_CONFIGURED) {
  console.error('[web] WEB_PASSWORD is required, or configure Google sign-in (GOOGLE_CLIENT_ID/SECRET)');
  process.exit(1);
}
if (!WEB_PASSWORD && GOOGLE_CONFIGURED) {
  console.warn('[web] WEB_PASSWORD not set; dashboard is Google-sign-in only (WEB_AUTH_MODE=' + WEB_AUTH_MODE + ')');
}

function readJson(file) {
  try {
    const obj = JSON.parse(fs.readFileSync(file, 'utf8') || '{}');
    return obj && typeof obj === 'object' ? obj : {};
  } catch (e) { return {}; }
}
function writeJsonAtomic(file, obj) {
  const tmp = file + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1), { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch (e) {}
  fs.renameSync(tmp, file);
}
function sentDigits(raw) {
  let d = String(raw == null ? '' : raw).replace(/\D/g, '');
  if (d.length === 11 && d.charAt(0) === '1') d = d.slice(1);
  return d;
}
function appendSentActivity(entry) {
  if (!entry) return;
  try {
    const rec = {
      at: entry.at || new Date().toISOString(),
      type: String(entry.type || 'text'),
      kind: String(entry.kind || ''),
      orderId: String(entry.orderId || ''),
      to: String(entry.to || ''),
      sid: String(entry.sid || ''),
      detail: String(entry.detail || '').slice(0, 240),
      body: String(entry.body || '').replace(/\s+/g, ' ').trim().slice(0, 240)
    };
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.appendFileSync(SENT_ACTIVITY_FILE, JSON.stringify(rec) + '\n');
  } catch (e) {}
}
function readSentActivityLog() {
  const out = [];
  try {
    const raw = fs.readFileSync(SENT_ACTIVITY_FILE, 'utf8');
    raw.split('\n').forEach(function (line) {
      if (!line.trim()) return;
      try {
        const e = JSON.parse(line);
        if (e && e.at) out.push(e);
      } catch (er) {}
    });
  } catch (e) {}
  return out;
}
/* Unified outbound sent log for the Activity tab: JSONL events written at
 * send/call time plus state-derived history for anything sent before the
 * append-only log existed (cold texts, emails, voicemails, reminders, reply
 * confirmations/offers, and outbound phone-agent calls). */
function buildSentActivity(cold, reply, allCalls) {
  const events = [];
  const seen = new Set();
  const bySid = {};
  function add(e) {
    if (!e || !e.at) return null;
    const type = String(e.type || 'text');
    const kind = String(e.kind || '');
    const orderId = String(e.orderId || '');
    const to = type === 'email' ? String(e.to || '') : (sentDigits(e.to) || String(e.to || ''));
    const sid = String(e.sid || '');
    const key = (type === 'call' && sid)
      ? ('call-sid|' + sid)
      : [type, kind, orderId, orderId ? '' : to, String(e.at)].join('|');
    if (seen.has(key)) return null;
    seen.add(key);
    const rec = {
      at: String(e.at),
      type: type,
      kind: kind,
      orderId: orderId,
      to: to,
      sid: sid,
      detail: String(e.detail || ''),
      body: String(e.body || ''),
      outcome: String(e.outcome || ''),
      status: String(e.status || ''),
      duration: String(e.duration || ''),
      direction: String(e.direction || '')
    };
    events.push(rec);
    if (type === 'call' && sid) bySid[sid] = rec;
    return rec;
  }

  /* New append-only events recorded at send/call time. */
  const loggedAgendaDates = {};
  readSentActivityLog().forEach(function (e) {
    add(e);
    if (e && e.type === 'text' && e.kind === 'agenda' && e.at) loggedAgendaDates[String(e.at).slice(0, 10)] = true;
  });

  /* Historical fallback from state maps (pre-logging sends). */
  Object.keys(cold.texted || {}).forEach(function (id) {
    const v = cold.texted[id] || {};
    add({ at: v.ts || (v.date ? v.date + 'T12:00:00.000Z' : ''), type: 'text', kind: 'cold-text', orderId: id, to: v.phone, detail: 'Cold outreach text' });
  });
  Object.keys(cold.emailsSent || {}).forEach(function (id) {
    const v = cold.emailsSent[id] || {};
    add({ at: v.ts || (v.date ? v.date + 'T12:00:00.000Z' : ''), type: 'email', kind: 'cold-email', orderId: id, to: '', detail: 'Scheduling email', body: 'NIIS Scheduling - County Booking' });
  });
  Object.keys(cold.voicemails || {}).forEach(function (id) {
    const v = cold.voicemails[id] || {};
    add({ at: v.ts || (v.date ? v.date + 'T12:00:00.000Z' : ''), type: 'voicemail', kind: 'cold-voicemail', orderId: id, to: v.phone, detail: 'Ringless voicemail (Slybroadcast)' + (v.sessionId ? ' · session ' + v.sessionId : '') });
  });
  Object.keys(reply.reminders || {}).forEach(function (eventId) {
    const v = reply.reminders[eventId] || {};
    if (!v.ts) return;
    add({ at: v.ts, type: 'text', kind: 'reminder', orderId: v.orderId || eventId, to: v.phone, detail: 'Day-of appointment reminder' + (v.time ? ' · ' + v.time : ''), body: v.summary || '' });
  });
  const agenda = reply.agendaSent;
  if (agenda && typeof agenda === 'object' && agenda.ts && !loggedAgendaDates[String(agenda.ts).slice(0, 10)]) {
    add({ at: agenda.ts, type: 'text', kind: 'agenda', detail: 'Morning agenda · ' + (Number(agenda.count) || 0) + ' appointment' + (Number(agenda.count) === 1 ? '' : 's') });
  }
  const replyKind = {
    booked: ['booking-confirm', 'Booking confirmation'],
    rescheduled: ['reschedule-confirm', 'Reschedule confirmation'],
    'reschedule-asked': ['reschedule-ask', 'Asked customer for a new time'],
    proposed: ['time-options', 'Proposed appointment times'],
    'reschedule-proposed': ['reschedule-offer', 'Reschedule time options'],
    'booked-manual': ['booking-confirm', 'Booking confirmation']
  };
  Object.keys(reply.replies || {}).forEach(function (id) {
    const r = reply.replies[id] || {};
    if (!r.textOk || r.voice || !r.at) return;
    const mk = replyKind[r.action];
    if (!mk) return;
    add({ at: r.at, type: 'text', kind: mk[0], orderId: id, to: r.contactPhone || '', detail: mk[1], body: r.text || '' });
  });

  /* Outbound phone-agent calls from voice_calls.json (merge outcomes by SID). */
  (allCalls || []).forEach(function (c) {
    if (!c || !/^outbound/i.test(String(c.direction || ''))) return;
    const sid = String(c.sid || '');
    const existing = sid ? bySid[sid] : null;
    if (existing) {
      existing.outcome = String(c.outcome || '');
      existing.status = String(c.callStatus || c.status || '');
      existing.duration = c.duration != null ? String(c.duration) : '';
      existing.direction = String(c.direction || '');
      if (c.booking && c.booking.eventId) existing.detail = (existing.detail || 'Outbound call') + ' · booked';
      return;
    }
    const isManual = String(c.direction) === 'outbound-manual';
    add({
      at: c.at || c.startedAt || c.endedAt || '',
      type: 'call',
      kind: isManual ? 'manual-call' : 'voicemail-callback',
      orderId: c.orderId || '',
      to: c.from || c.to || '',
      sid: sid,
      detail: (isManual ? 'Manual call from dashboard' : 'Callback for new Google Voice voicemail'),
      outcome: c.outcome || '',
      status: c.callStatus || c.status || '',
      duration: c.duration != null ? String(c.duration) : '',
      direction: c.direction || ''
    });
  });

  events.sort(function (a, b) {
    const ta = Date.parse(a.at) || 0;
    const tb = Date.parse(b.at) || 0;
    return tb - ta;
  });
  return events;
}
function appendLog(msg) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, '[' + new Date().toISOString() + '] ' + msg + '\n');
  } catch (e) {}
}
function tailLog(maxLines) {
  try {
    const st = fs.statSync(LOG_FILE);
    const size = Math.min(st.size, 160 * 1024);
    const fd = fs.openSync(LOG_FILE, 'r');
    const buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, st.size - size);
    fs.closeSync(fd);
    return buf.toString('utf8').split(/\r?\n/).filter(Boolean).slice(-maxLines);
  } catch (e) { return []; }
}

let etFmt = null;
function etParts(now) {
  if (!etFmt) {
    etFmt = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    });
  }
  const p = {};
  etFmt.formatToParts(new Date(now)).forEach(function (x) { p[x.type] = x.value; });
  const hh = String(Number(p.hour) % 24).padStart(2, '0');
  return { today: p.year + '-' + p.month + '-' + p.day, hhmm: hh + ':' + p.minute };
}

function etDate(ms) {
  const c = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date(ms));
  const p = {};
  c.forEach(function (x) { p[x.type] = x.value; });
  return p.year + '-' + p.month + '-' + p.day;
}
function etTime(ms) {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit', hour12: true })
    .format(new Date(ms));
}

/* ---------- Google Calendar appointments ---------- */
let tokenCache = { token: '', exp: 0 };
async function gcalToken() {
  if (!GCAL.clientId || !GCAL.secret || !GCAL.refresh) return null;
  if (tokenCache.token && Date.now() < tokenCache.exp) return tokenCache.token;
  const body = new URLSearchParams({
    client_id: GCAL.clientId, client_secret: GCAL.secret,
    refresh_token: GCAL.refresh, grant_type: 'refresh_token'
  });
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body,
    signal: AbortSignal.timeout(6000)
  });
  const j = await r.json();
  if (!r.ok || !j.access_token) throw new Error('calendar auth: ' + (j.error || r.status));
  tokenCache = { token: j.access_token, exp: Date.now() + 50 * 60 * 1000 };
  return tokenCache.token;
}
async function getCalendarEvents() {
  try {
    const tok = await gcalToken();
    if (!tok) return { configured: false, items: [], error: '' };
    const timeMin = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const timeMax = new Date(Date.now() + 45 * 86400 * 1000).toISOString();
    const fields = encodeURIComponent('items(id,summary,location,description,start,end,htmlLink,status)');
    const url = 'https://www.googleapis.com/calendar/v3/calendars/' + encodeURIComponent(GCAL.calendar) +
      '/events?singleEvents=true&orderBy=startTime&maxResults=250' +
      '&fields=' + fields +
      '&timeMin=' + encodeURIComponent(timeMin) +
      '&timeMax=' + encodeURIComponent(timeMax);
    const r = await fetch(url, {
      headers: { Authorization: 'Bearer ' + tok },
      signal: AbortSignal.timeout(6000)
    });
    const j = await r.json();
    if (!r.ok) return { configured: true, items: [], error: (j.error && j.error.message) || ('http ' + r.status) };
    const items = [];
    (j.items || []).forEach(function (it) {
      if (it.status === 'cancelled') return;
      const sm = String(it.summary || '');
      if (!(/\bUSAA\b|Property Inspections?\b/i.test(sm))) return;
      const descRaw = String(it.description || '');
      const lines = descRaw.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ')
        .split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
      let phone = '';
      for (let i = 0; i < lines.length; i++) {
        const pl = lines[i].match(/\bPhone\b\s*:?\s*(?:\+?1[\s.-]?)?\(?(\d{3})\)?[\s.-]?(\d{3})[\s.-]?(\d{4})\b/i);
        if (pl) { phone = pl[1] + pl[2] + pl[3]; break; }
      }
      if (!phone) {
        for (let k = 0; k < lines.length; k++) {
          if (/@/.test(lines[k])) continue;
          const dl = lines[k].replace(/\D/g, '');
          const d10 = (dl.length === 11 && dl.charAt(0) === '1') ? dl.slice(1) : dl;
          if (d10.length === 10 && /^[+()\d\s.\-]+$/.test(lines[k]) && !/Property|address/i.test(lines[k])) {
            phone = d10; break;
          }
        }
      }
      if (!phone) {
        const gm = descRaw.replace(/<[^>]+>/g, ' ').replace(/<br\s*\/?>/gi, '\n')
          .match(/(?:^|[^\d@])(?:\+?1[\s.-]?)?\(?(\d{3})\)?[\s.-]?(\d{3})[\s.-]?(\d{4})\b/);
        if (gm) phone = gm[1] + gm[2] + gm[3];
      }
      let addr = '';
      for (let a = 0; a < lines.length; a++) {
        const am = lines[a].match(/^Property address\b\s*:?\s*(.*)$/i);
        if (am) {
          if (am[1]) addr = am[1].trim();
          else if (lines[a + 1]) addr = lines[a + 1].trim();
          break;
        }
      }
      const om = descRaw.replace(/<[^>]+>/g, ' ').match(/\bOrder\s+(\d{5,})/i);
      const start = it.start && (it.start.dateTime || it.start.date);
      if (!start) return;
      items.push({
        id: it.id,
        summary: sm,
        location: String(it.location || '').trim() || addr,
        orderId: om ? om[1] : '',
        phone: phone,
        start: start,
        description: descRaw,
        htmlLink: it.htmlLink || ''
      });
    });
    return { configured: true, items: items, error: '' };
  } catch (e) {
    return { configured: true, items: [], error: String(e && e.message ? e.message : e).slice(0, 200) };
  }
}

/* ---------- NIIS order search (direct HTTP, cookie session) ---------- */
const NIIS_BASE = 'https://nationalis.com';
let niisCookies = {};
let niisSessionAt = 0;
let niisLoginP = null;
let orderSearchCache = {};

function niisStoreCookies(res) {
  let list = [];
  try {
    if (typeof res.headers.getSetCookie === 'function') list = res.headers.getSetCookie();
  } catch (e) {}
  if (!list.length) {
    const raw = res.headers.get('set-cookie');
    if (raw) list = raw.split(/,(?=\s*[^;,=\s]+=)/);
  }
  list.forEach(function (line) {
    const m = String(line).match(/^\s*([^=;\s]+)=([^;]*)/);
    if (m) niisCookies[m[1]] = m[2];
  });
}
function niisCookieHeader() {
  return Object.keys(niisCookies).map(function (k) { return k + '=' + niisCookies[k]; }).join('; ');
}
async function niisFetchText(pathname, opts) {
  opts = opts || {};
  let url = /^https?:/i.test(pathname) ? pathname : NIIS_BASE + pathname;
  let method = opts.method || 'GET';
  let body = opts.body;
  let headers = Object.assign({
    'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) NIIS-Dashboard',
    'Accept': 'text/html,application/xhtml+xml'
  }, opts.headers || {});
  for (let hop = 0; hop < 6; hop++) {
    const ck = niisCookieHeader();
    if (ck) headers.Cookie = ck;
    const r = await fetch(url, {
      method: method, headers: headers, body: body, redirect: 'manual',
      signal: AbortSignal.timeout(8000)
    });
    niisStoreCookies(r);
    if (r.status >= 300 && r.status < 400) {
      const loc = r.headers.get('location');
      if (!loc) return { ok: false, status: r.status, url: url, text: '' };
      const next = new URL(loc, url).toString();
      if (r.status === 303 || ((r.status === 301 || r.status === 302) && method === 'POST')) {
        method = 'GET'; body = undefined; delete headers['Content-Type'];
      }
      url = next;
      continue;
    }
    const text = await r.text();
    return { ok: r.ok, status: r.status, url: url, text: text };
  }
  throw new Error('NIIS redirect loop');
}
async function niisLogin() {
  if (!NIIS_USER || !NIIS_PASS) throw new Error('NIIS credentials not configured');
  if (niisLoginP) return niisLoginP;
  niisLoginP = (async function () {
    niisCookies = {};
    niisSessionAt = 0;
    await niisFetchText('/login.cfm');
    const r = await niisFetchText('/login_action.cfm', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Referer': NIIS_BASE + '/login.cfm'
      },
      body: new URLSearchParams({ username: NIIS_USER, password: NIIS_PASS }).toString()
    });
    if (!r.ok || /name="password"|id="username"/i.test(r.text) || /login\.cfm/i.test(r.url)) {
      throw new Error('NIIS login failed');
    }
    niisSessionAt = Date.now();
  })();
  try { await niisLoginP; } finally { niisLoginP = null; }
}

function decodeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, function (_, n) { try { return String.fromCharCode(Number(n)); } catch (e) { return ' '; } })
    .replace(/&[a-z]+;/gi, ' ');
}
function plainText(s) {
  return decodeHtml(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function parseOrderSearchHtml(html) {
  const out = [];
  const totalM = html.match(/Total:\s*(?:<[^>]+>\s*)*(\d+)/i);
  const re = /<div class="([^"]*hoverRow[^"]*)"([^>]*)>([\s\S]*?)<\/div>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const cls = m[1], attrs = m[2], inner = m[3];
    const oidM = attrs.match(/data-ordid=["'](\d+)["']/i);
    if (!oidM) {
      const am = plainText(inner).match(/Appointment set for:\s*(.+)$/i);
      if (am && out.length) out[out.length - 1].appointment = am[1].trim();
      continue;
    }
    const clid = (attrs.match(/data-clid=["'](\d+)["']/i) || [])[1] || '';
    const span10 = Array.from(inner.matchAll(/<span class="[^"]*span10 onCli[^"]*"[^>]*>([\s\S]*?)<\/span>/gi)).map(function (x) { return plainText(x[1]); });
    const span5 = Array.from(inner.matchAll(/<span class="[^"]*span5 onCli[^"]*"[^>]*>([\s\S]*?)<\/span>/gi)).map(function (x) { return plainText(x[1]); });
    const name = plainText((inner.match(/<span class="[^"]*span8 onCli[^"]*"[^>]*>([\s\S]*?)<\/span>/i) || [])[1] || '');
    const address = plainText((inner.match(/<span class="[^"]*span15 onCli[^"]*"[^>]*>([\s\S]*?)<\/span>/i) || [])[1] || '');
    const repSpans = Array.from(inner.matchAll(/<span class="span5">([\s\S]*?)<\/span>/gi))
      .map(function (x) { return plainText(x[1]); }).filter(Boolean);
    const report = repSpans.length ? repSpans[repSpans.length - 1] : '';
    let status = '', statusKey = 'muted';
    if (/setRed/.test(cls)) { status = 'Overdue'; statusKey = 'bad'; }
    else if (/setFuchsia/.test(cls)) { status = 'Due in 5 days'; statusKey = 'warn'; }
    else if (/setGreen/.test(cls)) { status = 'Scheduled'; statusKey = 'good'; }
    else if (/setBlue/.test(cls)) { status = 'Unscheduled'; statusKey = 'info'; }
    else if (/setBlack/.test(cls)) { status = 'Non-appointment'; statusKey = 'muted'; }
    if (/setBold/.test(cls)) {
      status = status ? 'Priority / ' + status : 'Priority';
      statusKey = 'warn';
    }
    if (!status) status = 'Open';
    out.push({
      id: oidM[1],
      clientId: clid,
      policy: span10.length ? span10[0] : '',
      client: span5[1] || '',
      daysActive: parseInt((span5[2] || '').replace(/\D/g, ''), 10) || 0,
      dueDate: span5[3] || '',
      name: name,
      address: address,
      city: span10.length > 1 ? span10[span10.length - 1] : '',
      report: report,
      status: status,
      statusKey: statusKey,
      appointment: ''
    });
  }
  /* NIIS occasionally reports Total: 0 even when rows are returned; trust the
   * rendered result list for the count shown in the dashboard. */
  return { total: out.length, orders: out };
}

async function searchNiisOrders(query, type, fresh) {
  let q = String(query || '').trim().slice(0, 80);
  if (!q) return { ok: false, error: 'Enter an order id, name, policy, or address to search.' };
  const allowed = { orderid: true, policy: true, lastname: true, locationaddress: true };
  const t = allowed[String(type || 'orderid').toLowerCase()] ? String(type || 'orderid').toLowerCase() : 'orderid';
  if (!NIIS_USER || !NIIS_PASS) return { ok: false, error: 'NIIS credentials are not configured for the dashboard.' };
  const key = t + '|' + q.toLowerCase();
  const now = Date.now();
  if (!fresh && orderSearchCache[key] && (now - orderSearchCache[key].at) < 60000) {
    return Object.assign({}, orderSearchCache[key].data, { cached: true });
  }
  let result = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (!niisSessionAt) await niisLogin();
      const r = await niisFetchText('/ssecure/browser/inspector.cfm', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Referer': NIIS_BASE + '/ssecure/browser/inspector.cfm'
        },
        body: new URLSearchParams({
          inspectorsearchtype: t,
          inspectorsearch: q,
          inspectorgroupby: 'locationzip'
        }).toString()
      });
      if (!r.ok) throw new Error('NIIS returned HTTP ' + r.status);
      if (/name="password"|Login to NIIS|Forgot Password/i.test(r.text)) {
        if (attempt === 0) { await niisLogin(); continue; }
        throw new Error('NIIS login failed');
      }
      const parsed = parseOrderSearchHtml(r.text);
      const cold = readJson(path.join(STATE_DIR, 'cold.json')) || {};
      const reply = readJson(path.join(STATE_DIR, 'reply.json')) || {};
      const today = etParts(now).today;
      /* Build the contact/sequence state for the search rows, mirroring how the
       * automation merges manually saved contacts over cold.json contactInfo. */
      const contactInfo = Object.assign({}, cold.contactInfo || {});
      try {
        const rawContacts = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'contacts.json'), 'utf8') || '[]');
        if (Array.isArray(rawContacts)) {
          rawContacts.forEach(function (c) {
            if (!c || !c.id) return;
            const cur = contactInfo[c.id] || { phone: '', email: '', preferredContact: '', notes: '' };
            contactInfo[c.id] = {
              phone: String(c.phone || cur.phone || ''),
              email: String(c.email || cur.email || ''),
              preferredContact: String(c.preferred_contact || cur.preferredContact || ''),
              notes: String(c.notes || cur.notes || '')
            };
          });
        }
      } catch (e) { /* contacts.json optional */ }
      const ST = {
        contactStep: cold.contactStep || {},
        contactInfo: contactInfo,
        emailsSent: cold.emailsSent || {},
        voicemails: cold.voicemails || {}
      };
      parsed.orders.forEach(function (o) {
        const tx = cold.texted && cold.texted[o.id];
        const rp = reply.replies && reply.replies[o.id];
        let du = null;
        if (reply.deferredUntil && reply.deferredUntil[o.id]) du = reply.deferredUntil[o.id];
        if (cold.deferredUntil && cold.deferredUntil[o.id]) du = du || cold.deferredUntil[o.id];
        o.automation = {
          textedToday: !!(tx && tx.date === today),
          lastTextDate: tx ? (tx.date || '') : '',
          replyAction: rp ? (rp.action || '') : '',
          bookedStart: rp && rp.booked ? (rp.booked.start || '') : '',
          replyText: rp && rp.text ? String(rp.text).slice(0, 120) : '',
          deferredUntil: du ? { until: du.until || du.date || null, date: du.date || (du.until ? String(du.until).slice(0, 10) : '') } : { until: null, date: '' },
          contactStep: ST.contactStep[o.id] || 'text1',
          contactPhone: ST.contactInfo[o.id] && ST.contactInfo[o.id].phone ? ST.contactInfo[o.id].phone : (o.phone || ''),
          contactEmail: ST.contactInfo[o.id] && ST.contactInfo[o.id].email ? ST.contactInfo[o.id].email : '',
          emailsSent: !!ST.emailsSent[o.id],
          voicemails: !!ST.voicemails[o.id]
        };
      });
      result = {
        ok: true, query: q, type: t, total: parsed.total, orders: parsed.orders,
        searchedAt: new Date().toISOString(), cached: false
      };
      orderSearchCache[key] = { at: now, data: result };
      Object.keys(orderSearchCache).forEach(function (k) {
        if (now - orderSearchCache[k].at > 5 * 60000) delete orderSearchCache[k];
      });
      break;
    } catch (e) {
      niisCookies = {};
      niisSessionAt = 0;
      if (attempt === 1) {
        return { ok: false, error: String(e && e.message ? e.message : e).slice(0, 200) };
      }
    }
  }
  return result || { ok: false, error: 'NIIS search failed.' };
}

/* ---------- feature requests ---------- */
function listFeatureRequests() {
  const raw = readJson(FEATURE_FILE);
  return Array.isArray(raw) ? raw : [];
}
function saveFeatureRequest(title, details) {
  const list = listFeatureRequests().slice();
  const req = {
    id: 'fr_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex'),
    title: String(title || '').slice(0, 200),
    details: String(details || '').slice(0, 4000),
    createdAt: new Date().toISOString(),
    status: 'open'
  };
  list.push(req);
  if (list.length > 200) list.splice(0, list.length - 200);
  try { fs.mkdirSync(STATE_DIR, { recursive: true }); } catch (e) {}
  writeJsonAtomic(FEATURE_FILE, list);
  return req;
}
async function notifyFeatureRequest(req) {
  const token = process.env.TELEGRAM_TOKEN || '';
  const chats = String(process.env.TELEGRAM_CHATS || '').split(/[\s,;]+/).map(function (s) { return s.trim(); }).filter(Boolean);
  if (!token || !chats.length) return false;
  const msg = 'Feature request from NIIS dashboard:\n' + req.title +
    (req.details ? '\n' + req.details : '') + '\nID: ' + req.id;
  let anyOk = false;
  for (let i = 0; i < chats.length; i++) {
    try {
      const r = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chats[i], text: msg.slice(0, 4000) }),
        signal: AbortSignal.timeout(5000)
      });
      const j = await r.json().catch(function () { return null; });
      if (r.ok && j && j.ok) anyOk = true;
    } catch (e) {}
  }
  return anyOk;
}
function githubIssueUrl(req) {
  const title = encodeURIComponent('[Feature] ' + req.title);
  const body = encodeURIComponent((req.details || '') + '\n\n---\nRequested from the NIIS dashboard (' + req.id + ')');
  return 'https://github.com/' + GITHUB_REPO + '/issues/new?title=' + title + '&body=' + body;
}

/* ---------- summary for the dashboard ---------- */
function latestReportsFromLog() {
  const lines = tailLog(2000);
  const out = {};
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\[[^\]]+\]\s+REPORT role=(\w+)\s+\(([^)]+)\)\s*$/);
    if (!m) continue;
    const role = m[1];
    const buf = [];
    for (let k = i + 1; k < lines.length; k++) {
      if (/^\[[^\]]+\]\s/.test(lines[k])) break;
      buf.push(lines[k]);
    }
    if (buf.length) out[role] = { report: buf.join('\n'), durationSec: parseFloat(m[2]) || null };
  }
  return out;
}

function parseReports(report) {
  const res = { queueStart: null, queueNow: null };
  const m = String(report || '').match(/Queue:\s*(\d+)\s+at start(?:,\s*(\d+)\s+now)?/i);
  if (m) {
    res.queueStart = Number(m[1]);
    res.queueNow = m[2] != null ? Number(m[2]) : null;
  }
  return res;
}

function addDaysToDate(dateStr, days) {
  const p = String(dateStr || '').split('-').map(Number);
  const d = new Date(Date.UTC(p[0] || 1970, (p[1] || 1) - 1, p[2] || 1));
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function mondayOfDate(dateStr) {
  const p = String(dateStr || '').split('-').map(Number);
  const d = new Date(Date.UTC(p[0] || 1970, (p[1] || 1) - 1, p[2] || 1));
  const dow = d.getUTCDay();
  d.setUTCDate(d.getUTCDate() - ((dow + 6) % 7));
  return d.toISOString().slice(0, 10);
}
function boolFromSetting(v, fallback) {
  if (v === undefined || v === null || v === '') return fallback;
  return !(v === false || v === 'false' || v === 0 || v === '0');
}
const PIPELINE_STEPS = ['text1', 'text2', 'voicemail', 'call', 'closeout'];
function pipelineRulesFromSettings() {
  const settings = readJson(path.join(STATE_DIR, 'settings.json')) || {};
  function intSetting(key, def, min, max) {
    const v = settings[key];
    if (v === undefined || v === null || v === '') return def;
    const n = Number(v);
    if (!isFinite(n)) return def;
    return Math.max(min, Math.min(max, Math.floor(n)));
  }
  return {
    text1Enabled: boolFromSetting(settings.pipelineText1Enabled, true),
    text2Enabled: boolFromSetting(settings.pipelineText2Enabled, true),
    voicemailEnabled: boolFromSetting(settings.pipelineVoicemailEnabled, true),
    callEnabled: boolFromSetting(settings.pipelineCallEnabled, true),
    closeoutEnabled: boolFromSetting(settings.pipelineCloseoutEnabled, true),
    textGapHours: intSetting('pipelineTextGapHours', 24, 0, 168),
    closeoutDelayHours: intSetting('pipelineCloseoutDelayHours', 24, 0, 168)
  };
}
/* Build the Human Review queue from reply.json. Items are pending until their
 * id is present in reply.resolvedManual (set by the dashboard Mark resolved
 * buttons, /api/human-issues/resolve, /api/customer-replies/resolve, or the
 * Telegram /resolve command). */
const REVIEW_CATEGORY_LABELS = {
  human: 'Human intervention',
  manual: 'Customer reply',
  automation: 'Reply issue'
};
function collectHumanReview(reply, cold) {
  reply = reply || {};
  const coldSteps = (cold && cold.contactStep) || {};
  const resolvedManual = reply.resolvedManual || {};
  const items = [];
  const seen = {};
  function add(it) {
    const key = it.category + '|' + it.id;
    if (seen[key]) return;
    seen[key] = true;
    const resolvedAt = resolvedManual[it.id] ? String(resolvedManual[it.id]) : '';
    it.resolved = !!resolvedAt;
    it.resolvedAt = resolvedAt;
    const cstep = coldSteps[it.orderId];
    it.contactStep = PIPELINE_STEPS.indexOf(cstep) >= 0 ? cstep : '';
    it.categoryLabel = REVIEW_CATEGORY_LABELS[it.category] || it.category || 'Review';
    items.push(it);
  }
  Object.keys(reply.humanHold || {}).forEach(function (key) {
    const raw = reply.humanHold[key];
    const parts = String(key).split('|');
    let detail = '';
    let at = '';
    if (raw && typeof raw === 'object') {
      detail = raw.text ? String(raw.text) : '';
      at = raw.at || raw.ts || '';
    } else if (typeof raw === 'string') {
      detail = raw;
    }
    add({
      id: key,
      orderId: parts[0] || 'unknown',
      category: 'human',
      text: parts.slice(1).join('|') || detail,
      at: at
    });
  });
  Object.keys(reply.replies || {}).forEach(function (id) {
    const r = reply.replies[id] || {};
    const action = r.action || '';
    if (action === 'manual') {
      if (r.human) return; /* a human already replied in this thread */
      add({
        id: id,
        orderId: id,
        category: 'manual',
        text: r.text || '',
        at: r.at || ''
      });
    } else if (action === 'error' || action === 'propose-failed' || action === 'booked-manual') {
      add({
        id: id,
        orderId: id,
        category: 'automation',
        text: r.text || '',
        detail: r.note || r.err || '',
        at: r.at || ''
      });
    }
  });
  const pending = items.filter(function (x) { return !x.resolved; });
  const resolved = items.filter(function (x) { return x.resolved; });
  pending.sort(function (a, b) {
    const ta = Date.parse(a.at || '') || 0;
    const tb = Date.parse(b.at || '') || 0;
    if (tb !== ta) return tb - ta;
    return String(b.id).localeCompare(String(a.id));
  });
  resolved.sort(function (a, b) {
    const ta = Date.parse(a.resolvedAt || '') || 0;
    const tb = Date.parse(b.resolvedAt || '') || 0;
    if (tb !== ta) return tb - ta;
    return String(b.id).localeCompare(String(a.id));
  });
  const counts = { human: 0, manual: 0, automation: 0 };
  pending.forEach(function (x) {
    if (counts[x.category] != null) counts[x.category]++;
  });
  return {
    pending: pending.length,
    resolved: resolved.length,
    total: items.length,
    counts: counts,
    pendingItems: pending.slice(0, 200),
    resolvedItems: resolved.slice(0, 100)
  };
}
function currentUiSettings() {
  const settings = readJson(path.join(STATE_DIR, 'settings.json')) || {};
  const reply = readJson(path.join(STATE_DIR, 'reply.json')) || {};
  const pipeline = pipelineRulesFromSettings();
  return {
    paused: !!reply.paused,
    alertsOff: !!reply.alertsOff,
    agendaPhones: settings.agendaPhones || process.env.AGENDA_PHONE || '',
    voiceHumanNumber: settings.voiceHumanNumber || process.env.VOICE_HUMAN_NUMBER || '',
    voiceSmsLink: settings.voiceSmsLink !== undefined
      ? !!settings.voiceSmsLink
      : (String(process.env.VOICE_SMS_LINK === undefined ? '1' : process.env.VOICE_SMS_LINK) !== '0'),
    conflictExemptOrders: settings.conflictExemptOrders || process.env.CONFLICT_EXEMPT_ORDERS || '',
    maxTexts: settings.maxTexts !== undefined && settings.maxTexts !== '' && isFinite(Number(settings.maxTexts)) ? Number(settings.maxTexts) : 40,
    maxCloses: settings.maxCloses !== undefined && settings.maxCloses !== '' && isFinite(Number(settings.maxCloses)) ? Number(settings.maxCloses) : 1,
    maxReplyReads: settings.maxReplyReads !== undefined && settings.maxReplyReads !== '' && isFinite(Number(settings.maxReplyReads)) ? Number(settings.maxReplyReads) : 5,
    remindersEnabled: boolFromSetting(settings.remindersEnabled, true),
    pipelineText1Enabled: pipeline.text1Enabled,
    pipelineText2Enabled: pipeline.text2Enabled,
    pipelineVoicemailEnabled: pipeline.voicemailEnabled,
    pipelineCallEnabled: pipeline.callEnabled,
    pipelineCloseoutEnabled: pipeline.closeoutEnabled,
    pipelineTextGapHours: pipeline.textGapHours,
    pipelineCloseoutDelayHours: pipeline.closeoutDelayHours
  };
}

/* ---------- manual phone-agent call (dashboard) ---------- */
function voiceDigits(raw) {
  var d = String(raw || '').replace(/\D/g, '');
  if (d.length === 11 && d.charAt(0) === '1') d = d.slice(1);
  return d.length === 10 ? d : '';
}
function voiceE164(raw) {
  var d = voiceDigits(raw);
  return d ? '+1' + d : '';
}
function voiceFormatPhone(raw) {
  var d = voiceDigits(raw);
  if (!d) return String(raw || '');
  return '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6);
}
function voiceCallConfigured() {
  return !!(TWILIO_ACCOUNT_SID && TWILIO_AUTH_TOKEN &&
    (TWILIO_CALLER_ID || TWILIO_FROM_NUMBER) && VOICE_PUBLIC_URL);
}
async function createVoiceAgentCall(toDigits, fromRaw) {
  var from = voiceE164(fromRaw);
  if (!from) return { ok: false, err: 'invalid-from-number' };
  var api = 'https://api.twilio.com/2010-04-01/Accounts/' + encodeURIComponent(TWILIO_ACCOUNT_SID) + '/Calls.json';
  var body = new URLSearchParams();
  body.set('To', '+1' + toDigits);
  body.set('From', from);
  body.set('Url', VOICE_PUBLIC_URL + '/voice/manual');
  body.set('StatusCallback', VOICE_PUBLIC_URL + '/voice/status');
  body.append('StatusCallbackEvent', 'answered');
  body.append('StatusCallbackEvent', 'completed');
  body.set('Timeout', '25');
  try {
    var res = await fetch(api, {
      method: 'POST',
      headers: {
        'Authorization': 'Basic ' + Buffer.from(TWILIO_ACCOUNT_SID + ':' + TWILIO_AUTH_TOKEN).toString('base64'),
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: body.toString(),
      signal: AbortSignal.timeout(10000)
    });
    var j = null;
    try { j = await res.json(); } catch (e) {}
    if (!res.ok) {
      var msg = j && j.message ? String(j.message) : ('HTTP ' + res.status);
      if (j && j.code) msg = j.code + ' ' + msg;
      return { ok: false, status: res.status, err: msg.slice(0, 180) };
    }
    return { ok: true, callSid: (j && j.sid) || '', status: (j && j.status) || 'queued', from: from };
  } catch (e) {
    return { ok: false, err: 'network:' + String(e && e.message ? e.message : e).slice(0, 120) };
  }
}
function webIsBusinessHoursET(now) {
  const t = etParts(now == null ? Date.now() : now);
  const hh = Number(t.hhmm.slice(0, 2));
  const mm = Number(t.hhmm.slice(3, 5));
  const mins = hh * 60 + mm;
  return mins >= (9 * 60) && mins < (17 * 60);
}

async function placeVoiceAgentCall(toDigits) {
  const now = Date.now();
  const holiday = holidayName(etParts(now).today);
  if (holiday) {
    return { ok: false, err: 'Today is ' + holiday + ' - outbound calls are paused for the holiday.' };
  }
  if (!webIsBusinessHoursET(now)) {
    return { ok: false, err: 'Outbound calls are only placed during business hours (9 AM - 5 PM ET).' };
  }
  var callerId = voiceE164(TWILIO_CALLER_ID);
  var fallback = voiceE164(TWILIO_FROM_NUMBER);
  if (callerId) {
    var r = await createVoiceAgentCall(toDigits, callerId);
    if (r.ok) return r;
    if (fallback && fallback !== callerId) {
      var r2 = await createVoiceAgentCall(toDigits, fallback);
      if (r2.ok) return Object.assign({}, r2, { warning: 'caller-id-failed:' + String(r.err || '').slice(0, 80) });
      return r2;
    }
    return r;
  }
  return await createVoiceAgentCall(toDigits, fallback);
}

async function buildSummary(user) {
  const now = Date.now();
  const et = etParts(now);
  const cold = readJson(path.join(STATE_DIR, 'cold.json'));
  const reply = readJson(path.join(STATE_DIR, 'reply.json'));
  const runtime = readJson(path.join(STATE_DIR, 'runtime.json'));
  const logReports = latestReportsFromLog();

  function roleInfo(role) {
    const r = (runtime.roles && runtime.roles[role]) || {};
    const fallback = logReports[role] || {};
    const hasRuntime = !!r.lastRunAt;
    const report = hasRuntime ? (r.report || '') : (fallback.report || '');
    const parsed = parseReports(report);
    return {
      lastRunAt: r.lastRunAt || null,
      endedAt: r.endedAt || null,
      durationSec: r.durationSec != null ? r.durationSec : (fallback.durationSec != null ? fallback.durationSec : null),
      ok: r.ok !== false,
      error: r.error || '',
      report: report,
      reportAt: r.reportAt || null,
      queueStart: parsed.queueStart,
      queueNow: parsed.queueNow
    };
  }

  const textedToday = Object.keys(cold.texted || {}).map(function (id) {
    const v = cold.texted[id] || {};
    return { id: id, date: v.date || '', phone: v.phone || '', ts: v.ts || '' };
  }).filter(function (x) { return x.date === et.today; })
    .sort(function (a, b) { return String(b.ts).localeCompare(String(a.ts)); });

  const recentClosed = Object.keys(cold.closed || {}).map(function (id) {
    const v = cold.closed[id] || {};
    return { id: id, date: v.date || '', ts: v.ts || '', url: v.url || '' };
  }).sort(function (a, b) { return String(b.ts).localeCompare(String(a.ts)); }).slice(0, 20);

  const voicemails = Object.keys(cold.voicemails || {}).map(function (id) {
    const v = cold.voicemails[id] || {};
    return { id: id, date: v.date || '', ts: v.ts || '', phone: v.phone || '', sessionId: v.sessionId || '' };
  }).sort(function (a, b) { return String(b.ts).localeCompare(String(a.ts)); });

  const replies = Object.keys(reply.replies || {}).map(function (id) {
    const r = reply.replies[id] || {};
    return {
      id: id,
      action: r.action || '',
      at: r.at || '',
      text: r.text || '',
      slots: Array.isArray(r.slots) ? r.slots : [],
      booked: r.booked || null,
      textOk: r.textOk,
      contactPhone: r.contactPhone || '',
      err: r.err || ''
    };
  }).sort(function (a, b) { return String(b.at).localeCompare(String(a.at)); });

  const pendingLogs = [];
  Object.keys(cold.pendingLog || {}).forEach(function (id) {
    const v = cold.pendingLog[id] || {};
    pendingLogs.push({ role: 'cold', id: id, date: v.date || '', ts: v.ts || '' });
  });
  Object.keys(reply.pendingLog || {}).forEach(function (id) {
    const v = reply.pendingLog[id] || {};
    pendingLogs.push({ role: 'reply', id: id, date: v.date || '', ts: v.ts || '' });
  });

  const optOut = Object.keys(reply.optOut || {}).map(function (k) {
    const v = reply.optOut[k] || {};
    return { key: k, date: v.date || '', ts: v.ts || '' };
  });

  const reminders = reply.reminders || {};
  const cal = await getCalendarEvents();
  const appointments = cal.items.map(function (it) {
    const ms = Date.parse(it.start);
    let sentRec = reminders[it.id] || null;
    if (!sentRec && it.orderId) {
      const k = Object.keys(reminders).find(function (rid) {
        const v = reminders[rid];
        return v && v.orderId === it.orderId && v.date === et.today;
      });
      if (k) sentRec = reminders[k];
    }
    const today = !isNaN(ms) && etDate(ms) === et.today;
    return {
      id: it.id,
      summary: it.summary,
      location: it.location,
      orderId: it.orderId,
      phone: it.phone,
      htmlLink: it.htmlLink,
      start: it.start,
      startMs: isNaN(ms) ? 0 : ms,
      etDate: isNaN(ms) ? '' : etDate(ms),
      etTime: isNaN(ms) ? '' : etTime(ms),
      isToday: today,
      isPast: !isNaN(ms) && ms + 30 * 60000 < now,
      reminderSent: !!(sentRec && sentRec.date === et.today),
      reminderAt: sentRec ? (sentRec.ts || '') : ''
    };
  }).sort(function (a, b) { return a.startMs - b.startMs; });

  const allVoiceCalls = voice.readCalls();
  const voiceCalls = allVoiceCalls.slice().reverse();
  const sentActivity = buildSentActivity(cold, reply, allVoiceCalls);

  const coldInfo = roleInfo('cold');
  const replyInfo = roleInfo('reply');
  const queueCandidates = [coldInfo.queueNow, coldInfo.queueStart, replyInfo.queueNow, replyInfo.queueStart]
    .filter(function (v) { return typeof v === 'number' && isFinite(v); });
  const queueCount = queueCandidates.length ? queueCandidates[0] : null;
  const upcomingAppointments = appointments.filter(function (a) { return !a.isPast; });
  const activeTotal = upcomingAppointments.length + (queueCount || 0);
  const scheduledRate = (queueCount != null && activeTotal > 0)
    ? Math.round((upcomingAppointments.length / activeTotal) * 1000) / 10
    : null;

  const apptWeekCounts = {};
  upcomingAppointments.forEach(function (a) {
    if (!a.etDate) return;
    const wk = mondayOfDate(a.etDate);
    apptWeekCounts[wk] = (apptWeekCounts[wk] || 0) + 1;
  });
  const appointmentsByWeek = [];
  const firstWeek = mondayOfDate(et.today);
  for (let i = 0; i < 6; i++) {
    const ws = addDaysToDate(firstWeek, i * 7);
    appointmentsByWeek.push({ weekStart: ws, count: apptWeekCounts[ws] || 0 });
  }

  const textsByDate = {};
  const closedByDate = {};
  const repliesByDate = {};
  Object.keys(cold.texted || {}).forEach(function (id) {
    const v = cold.texted[id] || {};
    if (v.date) textsByDate[v.date] = (textsByDate[v.date] || 0) + 1;
  });
  Object.keys(cold.closed || {}).forEach(function (id) {
    const v = cold.closed[id] || {};
    if (v.date) closedByDate[v.date] = (closedByDate[v.date] || 0) + 1;
  });
  Object.keys(reply.replies || {}).forEach(function (id) {
    const v = reply.replies[id] || {};
    const ms = Date.parse(v.at || '');
    if (!isNaN(ms)) {
      const ds = etDate(ms);
      repliesByDate[ds] = (repliesByDate[ds] || 0) + 1;
    }
  });
  const activityDaily = [];
  for (let i = 13; i >= 0; i--) {
    const ds = addDaysToDate(et.today, -i);
    activityDaily.push({
      date: ds,
      texts: textsByDate[ds] || 0,
      closed: closedByDate[ds] || 0,
      replies: repliesByDate[ds] || 0
    });
  }

  const replyActions = {};
  replies.forEach(function (r) {
    const a = r.action || 'unknown';
    replyActions[a] = (replyActions[a] || 0) + 1;
  });
  let contactsCount = 0;
  let contactsList = [];
  try {
    const cs = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'contacts.json'), 'utf8') || '[]');
    contactsCount = Array.isArray(cs) ? cs.length : 0;
    contactsList = Array.isArray(cs) ? cs : [];
  } catch (e) {}

  // contact pipeline step counts
  const contactSteps = {text1: 0, text2: 0, voicemail: 0, call: 0, closeout: 0};
  Object.keys(cold.contactStep || {}).forEach(function (id) {
    const step = cold.contactStep[id];
    if (contactSteps.hasOwnProperty(step)) contactSteps[step]++;
  });
  const humanReview = collectHumanReview(reply, cold);

  return {
    now: new Date(now).toISOString(),
    today: et.today,
    hhmm: et.hhmm,
    user: user || null,
    auth: { googleConfigured: GOOGLE_CONFIGURED, mode: WEB_AUTH_MODE },
    paused: !!reply.paused,
    alertsOff: !!reply.alertsOff,
    holiday: holidayName(et.today) || '',
    pipeline: pipelineRulesFromSettings(),
    review: humanReview,
    counts: {
      textedToday: textedToday.length,
      pendingLogs: pendingLogs.length,
      optOut: optOut.length,
      closedTotal: Object.keys(cold.closed || {}).length,
      replies: replies.length,
      manualReplies: replies.filter(function (r) { return r.action === 'manual' || r.action === 'error' || r.action === 'propose-failed' || r.action === 'booked-manual'; }).length,
      reviewPending: humanReview.pending,
      bookedReplies: replies.filter(function (r) { return r.action === 'booked' && r.booked; }).length,
      appointmentsUpcoming: upcomingAppointments.length,
      appointmentsToday: appointments.filter(function (a) { return a.isToday; }).length,
      appointmentsTotal: appointments.length,
      scheduledCount: upcomingAppointments.length,
      scheduledRate: scheduledRate,
      activeTotal: activeTotal,
      queue: queueCount,
      textedTotal: Object.keys(cold.texted || {}).length,
      contactsCount: contactsCount,
      contactSteps: {text1: 0, text2: 0, voicemail: 0, call: 0, closeout: 0},
      remindersToday: appointments.filter(function (a) { return a.isToday && a.reminderSent; }).length,
      voicemailsToday: voicemails.filter(function (v) { return v.date === et.today; }).length,
      voiceCallsToday: voiceCalls.filter(function (c) { var ms = Date.parse(c.at || c.startedAt || ''); return !isNaN(ms) && etDate(ms) === et.today; }).length,
      voiceCallsTotal: voiceCalls.length
    },
    roles: { cold: coldInfo, reply: replyInfo },
    queue: queueCount,
    scheduled: {
      rate: scheduledRate,
      booked: upcomingAppointments.length,
      queue: queueCount,
      activeTotal: activeTotal
    },
    appointmentsByWeek: appointmentsByWeek,
    activityDaily: activityDaily,
    replyActions: replyActions,
    contactSteps: contactSteps,
    contacts: contactsList,
    textedToday: textedToday,
    voicemails: voicemails.slice(0, 10),
    recentClosed: recentClosed,
    featureRequests: listFeatureRequests().slice(-5).reverse(),
    replies: replies,
    pendingLogs: pendingLogs,
    optOut: optOut,
    reminders: Object.keys(reminders).map(function (k) { return Object.assign({ eventId: k }, reminders[k]); }),
    voiceCalls: voiceCalls,
    sentActivity: sentActivity,
    voiceCall: {
      configured: voiceCallConfigured(),
      callerId: TWILIO_CALLER_ID || TWILIO_FROM_NUMBER || ''
    },
    appointments: appointments,
    rescheduleRequests: (Array.isArray(reply.webRescheduleRequests) ? reply.webRescheduleRequests : [])
      .map(function (r) {
        return {
          id: r.id || '', orderId: r.orderId || '', eventId: r.eventId || '',
          kind: r.kind || 'ask', phone: r.phone || '', location: r.location || '',
          startIso: r.startIso || '', offeredSlots: Array.isArray(r.offeredSlots) ? r.offeredSlots : [],
          requestedAt: r.requestedAt || '', finishedAt: r.finishedAt || '',
          status: r.status || '', message: r.message || '',
          source: r.source || 'single', by: r.by || ''
        };
      }).slice(-12).reverse(),
    humanIssues: (function () {
      var reply = readJson(path.join(STATE_DIR, 'reply.json'));
      var humanHold = reply.humanHold || {};
      var resolvedManual = reply.resolvedManual || {};
      var out = [];
      Object.keys(humanHold).forEach(function (key) {
        var parts = key.split('|');
        out.push({
          id: key,
          orderId: parts[0] || 'unknown',
          text: parts.slice(1).join('|') || '',
          resolved: !!resolvedManual[key],
          raisedAt: typeof humanHold[key] === 'object' && humanHold[key] ? humanHold[key] : ''
        });
      });
      out.sort(function (a, b) { return (a.id < b.id ? 1 : (a.id > b.id ? -1 : 0)); });
      return out;
    })(),
    customerReplies: (function () {
      const reply = readJson(path.join(STATE_DIR, 'reply.json'));
      const resolvedManual = reply.resolvedManual || {};
      const needsHuman = [];
      Object.keys(reply.replies || {}).forEach(function (key) {
        const r = reply.replies[key] || {};
        if (r.action === 'manual' && !r.human) {
          needsHuman.push({
            id: key,
            orderId: key,
            text: r.text || '',
            status: 'Needs handling',
            resolved: !!resolvedManual[key]
          });
        }
      });
      needsHuman.sort(function (a, b) { return (a.id < b.id ? 1 : (a.id > b.id ? -1 : 0)); });
      return needsHuman;
    })(),
    calendar: { configured: cal.configured, error: cal.error },
    logs: tailLog(120)
  };
}

function setControl(action) {
  const file = path.join(STATE_DIR, 'reply.json');
  const st = readJson(file);
  if (action === 'pause') st.paused = true;
  else if (action === 'resume') st.paused = false;
  else if (action === 'alerts-off') st.alertsOff = true;
  else if (action === 'alerts-on') st.alertsOff = false;
  else return { ok: false, error: 'unknown action' };
  writeJsonAtomic(file, st);
  appendLog('WEB UI: ' + action + ' requested');
  return { ok: true, paused: !!st.paused, alertsOff: !!st.alertsOff };
}

/* ---------- web reschedule queue (consumed by the reply job) ----------
 * Requests are queued in reply state (webRescheduleRequests) like the
 * pause/alerts flags; the reply automation drains pending entries through
 * executeReschedule() on its next tick (weekdays, every 10 min) and stamps
 * status done/error + message, which the dashboard summary surfaces. */
function etOffsetMs(ms) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date(ms));
  const p = {};
  parts.forEach(function (x) { p[x.type] = x.value; });
  const wallAsUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day),
    Number(p.hour) % 24, Number(p.minute), Number(p.second));
  return wallAsUtc - Math.floor(ms / 1000) * 1000;
}
function etWallToMs(y, mo, d, hh, mi) {
  const guess = Date.UTC(y, mo - 1, d, hh, mi);
  let ms = guess - etOffsetMs(guess);
  const off2 = etOffsetMs(ms);
  if (guess - off2 !== ms) ms = guess - off2;
  return ms;
}
function etDateStrOf(ms) {
  const wall = new Date(ms + etOffsetMs(ms));
  const p2 = function (n) { return String(n).padStart(2, '0'); };
  return wall.getUTCFullYear() + '-' + p2(wall.getUTCMonth() + 1) + '-' + p2(wall.getUTCDate());
}
function etIsoOf(ms) {
  const offH = etOffsetMs(ms) / 3600000;
  const wall = new Date(ms + etOffsetMs(ms));
  const p2 = function (n) { return String(n).padStart(2, '0'); };
  return wall.getUTCFullYear() + '-' + p2(wall.getUTCMonth() + 1) + '-' + p2(wall.getUTCDate()) +
    'T' + p2(wall.getUTCHours()) + ':' + p2(wall.getUTCMinutes()) + ':00' +
    (offH < 0 ? '-' : '+') + p2(Math.abs(Math.round(offH))) + ':00';
}
function etDatePlusDays(ms, days) {
  const s = etDateStrOf(ms).split('-').map(Number);
  const d = new Date(Date.UTC(s[0], s[1] - 1, s[2] + days));
  const p2 = function (n) { return String(n).padStart(2, '0'); };
  return d.getUTCFullYear() + '-' + p2(d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate());
}
/* Mirror of automation validSlot(): returns '' when bookable, else a
 * user-facing reason. The automation re-validates (incl. calendar busy +
 * travel-drive conflicts) at execution time. */
function validateSlotEt(ms) {
  const now = Date.now();
  if (!ms || isNaN(ms)) return 'Invalid date/time.';
  if (ms < now + 2 * 3600000) return 'Pick a time at least 2 hours ahead.';
  if (etDateStrOf(ms) === etDateStrOf(now)) return 'Same-day appointments are not allowed - pick a future Tuesday or Thursday.';
  if (etDateStrOf(ms) > etDatePlusDays(now, 14)) return 'Appointments cannot be made more than 14 days in advance.';
  const wall = new Date(ms + etOffsetMs(ms));
  const dow = wall.getUTCDay();
  const mins = wall.getUTCHours() * 60 + wall.getUTCMinutes();
  if (dow !== 2 && dow !== 4) return 'Appointments are Tuesday/Thursday only.';
  if (wall.getUTCMinutes() !== 0 && wall.getUTCMinutes() !== 30) return 'Pick a time on the hour or half hour.';
  if (mins < 540 || mins + 30 > 1020) return 'Appointments run 9:00 AM-5:00 PM (30-minute visit).';
  return '';
}
function parseWallDate(s) {
  const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return { y: y, mo: mo, d: d };
}
function parseWallTime(s) {
  const m = String(s || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const hh = Number(m[1]), mi = Number(m[2]);
  if (hh < 0 || hh > 23 || mi < 0 || mi > 59) return null;
  return { hh: hh, mi: mi, mins: hh * 60 + mi };
}
/* Queue one reschedule request. kind "ask" (dashboard default): the reply
 * job texts the customer open slots to pick from. kind "move": move straight
 * to startMs. Target is an order id and/or a calendar event id (self-booked
 * link events may have no order id). A pending request for the same event /
 * order is updated in place instead of duplicated. */
function queueReschedule(target, startMs, meta) {
  const file = path.join(STATE_DIR, 'reply.json');
  const st = readJson(file);
  const list = Array.isArray(st.webRescheduleRequests) ? st.webRescheduleRequests : [];
  const orderId = String((target && target.orderId) || '').trim();
  const eventId = String((target && target.eventId) || '').trim();
  const kind = meta && meta.kind === 'move' ? 'move' : 'ask';
  const sameTarget = function (r) {
    if (!r || r.status !== 'pending') return false;
    if (eventId && r.eventId === eventId) return true;
    return !!(orderId && r.orderId === orderId);
  };
  const pending = list.filter(function (r) { return r && r.status === 'pending'; });
  if (pending.length >= 24 && !pending.some(sameTarget)) {
    return { ok: false, error: 'Too many pending reschedule requests - wait for them to run (next reply check, within ~10 min).' };
  }
  const entry = {
    id: 'wr_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex'),
    kind: kind,
    orderId: orderId,
    eventId: eventId,
    phone: String((target && target.phone) || ''),
    location: String((target && target.location) || ''),
    summary: String((target && target.summary) || ''),
    startMs: startMs || 0,
    startIso: startMs ? etIsoOf(startMs) : '',
    requestedAt: new Date().toISOString(),
    status: 'pending',
    source: (meta && meta.source) || 'single',
    batchId: (meta && meta.batchId) || '',
    by: (meta && meta.by) || ''
  };
  const existingIdx = list.findIndex(sameTarget);
  let stored = entry;
  if (existingIdx >= 0) {
    stored = list[existingIdx];
    stored.kind = entry.kind;
    stored.orderId = orderId || stored.orderId || '';
    stored.eventId = eventId || stored.eventId || '';
    stored.phone = entry.phone || stored.phone || '';
    stored.location = entry.location || stored.location || '';
    stored.summary = entry.summary || stored.summary || '';
    stored.startMs = entry.startMs;
    stored.startIso = entry.startIso;
    stored.requestedAt = entry.requestedAt;
    stored.source = entry.source;
    stored.batchId = entry.batchId;
    stored.by = entry.by;
  } else {
    list.push(entry);
  }
  st.webRescheduleRequests = list.slice(-40);
  writeJsonAtomic(file, st);
  appendLog('WEB UI: reschedule queued (' + kind + ') order ' + (orderId || '-') + ' event ' + (eventId || '-') +
    (startMs ? ' -> ' + entry.startIso : '') + ' (' + entry.source + ')');
  return { ok: true, request: stored };
}
function handleReschedule(body, user) {
  const orderId = String(body.orderId || '').trim();
  const eventId = String(body.eventId || '').trim();
  if (orderId && !/^\d{5,}$/.test(orderId)) return { ok: false, error: 'Invalid order id.' };
  if (eventId && !/^[A-Za-z0-9_-]{5,}$/.test(eventId)) return { ok: false, error: 'Invalid calendar event id.' };
  if (!orderId && !eventId) return { ok: false, error: 'Pick an appointment to reschedule.' };
  const by = user && user.type === 'google' ? user.email : (user && user.username) || 'web';
  /* With an explicit start this is an exact "move"; without one (the
   * dashboard flow) it asks the customer to pick a new time. */
  const wall = String(body.start || '').match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})/);
  if (body.start && !wall) return { ok: false, error: 'Pick a date and time.' };
  if (wall) {
    const ms = etWallToMs(Number(wall[1]), Number(wall[2]), Number(wall[3]), Number(wall[4]), Number(wall[5]));
    const err = validateSlotEt(ms);
    if (err) return { ok: false, error: err };
    return queueReschedule({ orderId: orderId, eventId: eventId }, ms, { kind: 'move', source: 'single', by: by });
  }
  return queueReschedule(
    { orderId: orderId, eventId: eventId, phone: String(body.phone || ''), location: String(body.location || '') },
    0,
    { kind: 'ask', source: 'single', by: by }
  );
}
async function handleRescheduleBatch(body, user) {
  const date = parseWallDate(body.date);
  const fromT = parseWallTime(body.from);
  const toT = parseWallTime(body.to);
  const newDate = parseWallDate(body.newDate);
  const newTime = parseWallTime(body.newTime);
  /* With a destination date/time this is an exact batch "move" (every match
   * shifts by the same offset); without one (the dashboard flow) each matched
   * customer is asked to pick a new time. */
  const kind = (newDate && newTime) ? 'move' : 'ask';
  if (!date || !fromT || !toT) {
    return { ok: false, error: 'Pick a source date and from/to times.' };
  }
  if (kind === 'move' && (!newDate || !newTime)) {
    return { ok: false, error: 'Pick a destination date/time, or leave it blank to ask the customers.' };
  }
  if (fromT.mins >= toT.mins) return { ok: false, error: '"From" must be before "To".' };
  if (fromT.mins < 540 || toT.mins > 1020) return { ok: false, error: 'The window must be within 9:00 AM-5:00 PM.' };
  let deltaMs = 0;
  if (kind === 'move') {
    const srcAnchorMs = etWallToMs(date.y, date.mo, date.d, fromT.hh, fromT.mi);
    const dstAnchorMs = etWallToMs(newDate.y, newDate.mo, newDate.d, newTime.hh, newTime.mi);
    deltaMs = dstAnchorMs - srcAnchorMs;
    if (!deltaMs) return { ok: false, error: 'Destination is the same time - pick a different date/time.' };
    const anchorErr = validateSlotEt(dstAnchorMs);
    if (anchorErr) return { ok: false, error: 'Destination: ' + anchorErr };
  }
  const srcDateStr = String(body.date);
  const cal = await getCalendarEvents();
  const now = Date.now();
  const matches = [];
  (cal.items || []).forEach(function (it) {
    if (!it.id) return;
    const startMs = Date.parse(it.start || '');
    if (isNaN(startMs) || startMs <= now) return;
    if (etDateStrOf(startMs) !== srcDateStr) return;
    const wall = new Date(startMs + etOffsetMs(startMs));
    const mins = wall.getUTCHours() * 60 + wall.getUTCMinutes();
    if (mins < fromT.mins || mins >= toT.mins) return;
    matches.push({
      orderId: it.orderId || '', eventId: it.id || '',
      phone: it.phone || '', location: it.location || '', summary: it.summary || '',
      fromMs: startMs, toMs: kind === 'move' ? startMs + deltaMs : 0
    });
  });
  matches.sort(function (a, b) { return a.fromMs - b.fromMs; });
  if (!matches.length) {
    return { ok: false, error: 'No upcoming appointments on ' + srcDateStr + ' in that time window.' };
  }
  if (matches.length > 16) {
    return { ok: false, error: 'That matches ' + matches.length + ' appointments - narrow the window (max 16 at a time).' };
  }
  if (kind === 'move') {
    for (let i = 0; i < matches.length; i++) {
      const err = validateSlotEt(matches[i].toMs);
      if (err) {
        const label = matches[i].orderId ? ('order ' + matches[i].orderId) : (matches[i].location || matches[i].summary || 'an appointment');
        return { ok: false, error: 'Destination for ' + label + ' (' + etIsoOf(matches[i].toMs) + '): ' + err };
      }
    }
  }
  const preview = matches.map(function (m) {
    return {
      orderId: m.orderId, eventId: m.eventId, phone: m.phone,
      location: m.location, summary: m.summary,
      fromIso: etIsoOf(m.fromMs), toIso: m.toMs ? etIsoOf(m.toMs) : '',
      fromMs: m.fromMs, toMs: m.toMs
    };
  });
  if (body.preview) return { ok: true, preview: true, kind: kind, count: preview.length, matches: preview };
  const by = user && user.type === 'google' ? user.email : (user && user.username) || 'web';
  const batchId = 'wb_' + Date.now().toString(36) + '_' + crypto.randomBytes(2).toString('hex');
  const queued = [];
  for (let i = 0; i < matches.length; i++) {
    const r = queueReschedule(
      { orderId: matches[i].orderId, eventId: matches[i].eventId, phone: matches[i].phone, location: matches[i].location, summary: matches[i].summary },
      matches[i].toMs,
      { kind: kind, source: 'batch', batchId: batchId, by: by }
    );
    if (!r.ok) return { ok: false, error: r.error, queued: queued };
    queued.push({
      orderId: matches[i].orderId, eventId: matches[i].eventId,
      fromIso: etIsoOf(matches[i].fromMs), toIso: matches[i].toMs ? etIsoOf(matches[i].toMs) : ''
    });
  }
  appendLog('WEB UI: batch reschedule (' + kind + ') queued ' + queued.length + ' appointment(s) ' + batchId);
  return { ok: true, kind: kind, count: queued.length, batchId: batchId, queued: queued };
}

/* ---------- HTTP server ---------- */
function sha(s) { return crypto.createHash('sha256').update(String(s)).digest(); }
function checkBasic(req) {
  if (!BASIC_ALLOWED) return null;
  const h = req.headers.authorization || '';
  const m = h.match(/^Basic\s+(.+)$/i);
  if (!m) return null;
  let dec = '';
  try { dec = Buffer.from(m[1], 'base64').toString('utf8'); } catch (e) { return null; }
  const i = dec.indexOf(':');
  if (i < 0) return null;
  const u = dec.slice(0, i);
  const p = dec.slice(i + 1);
  if (crypto.timingSafeEqual(sha(u), sha(WEB_USER)) && crypto.timingSafeEqual(sha(p), sha(WEB_PASSWORD))) {
    return { type: 'basic', username: u };
  }
  return null;
}
function parseCookies(req) {
  const out = {};
  String(req.headers.cookie || '').split(';').forEach(function (part) {
    const i = part.indexOf('=');
    if (i < 0) return;
    const k = part.slice(0, i).trim();
    if (!k) return;
    let v = part.slice(i + 1).trim();
    try { v = decodeURIComponent(v); } catch (e) {}
    out[k] = v;
  });
  return out;
}
function b64urlEncode(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(str) {
  let s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64');
}
function signSession(payload) {
  const body = b64urlEncode(Buffer.from(JSON.stringify(payload), 'utf8'));
  const sig = b64urlEncode(crypto.createHmac('sha256', SESSION_SECRET).update(body).digest());
  return body + '.' + sig;
}
function verifySession(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const expected = b64urlEncode(crypto.createHmac('sha256', SESSION_SECRET).update(parts[0]).digest());
  const a = Buffer.from(expected);
  const b = Buffer.from(parts[1]);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload = null;
  try { payload = JSON.parse(b64urlDecode(parts[0]).toString('utf8')); } catch (e) { return null; }
  if (!payload || !payload.exp || Number(payload.exp) < Date.now()) return null;
  if (payload.type === 'basic') {
    if (!payload.username) return null;
    return { type: 'basic', username: String(payload.username) };
  }
  if (!payload.email) return null;
  return { type: 'google', email: String(payload.email), name: String(payload.name || payload.email) };
}
function getSessionUser(req) {
  const cookies = parseCookies(req);
  const sess = verifySession(cookies.niis_session || '');
  if (!sess) return null;
  if (sess.type === 'basic') return BASIC_ALLOWED ? sess : null;
  return GOOGLE_ALLOWED ? sess : null;
}
function getAuthUser(req) {
  return getSessionUser(req) || checkBasic(req);
}
function basicSessionCookieIfNeeded(req, res, user) {
  /* Browser WebSocket handshakes reliably carry cookies even when Basic auth
   * headers are not cached; mirror a Basic-authenticated dashboard session
   * into the signed cookie so the embedded browser view can connect. */
  if (!user || user.type !== 'basic') return;
  const current = verifySession(parseCookies(req).niis_session || '');
  if (current && current.type === 'basic') return;
  const payload = { type: 'basic', username: user.username, exp: Date.now() + SESSION_MAX_AGE_SEC * 1000 };
  res.setHeader('Set-Cookie', sessionCookie(req, signSession(payload), SESSION_MAX_AGE_SEC));
}
function proxyBrowserHttp(req, res, url) {
  const upstreamPath = url.pathname.slice('/browser'.length) + (url.search || '');
  const headers = Object.assign({}, req.headers);
  delete headers.authorization;
  delete headers.cookie;
  headers.host = BROWSER_VIEW_HOST + ':' + BROWSER_VIEW_PORT;
  const up = http.request({
    host: BROWSER_VIEW_HOST,
    port: BROWSER_VIEW_PORT,
    method: req.method,
    path: upstreamPath || '/',
    headers: headers
  }, function (ur) {
    const h = Object.assign({}, ur.headers);
    delete h['x-frame-options'];
    res.writeHead(ur.statusCode || 502, h);
    ur.pipe(res);
  });
  up.on('error', function () {
    if (!res.headersSent) return send(res, 502, 'text/plain; charset=utf-8', 'Browser view unavailable');
    try { res.end(); } catch (e) {}
  });
  req.on('error', function () { try { up.destroy(); } catch (e) {} });
  req.pipe(up);
}
function reqProto(req) {
  const xf = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (xf === 'https' || xf === 'http') return xf;
  return req.socket && req.socket.encrypted ? 'https' : 'http';
}
function reqHost(req) {
  const xf = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  return xf || String(req.headers.host || '').trim() || ('localhost:' + PORT);
}
function googleRedirectUri(req) {
  if (GOOGLE_REDIRECT_URI) return GOOGLE_REDIRECT_URI;
  return reqProto(req) + '://' + reqHost(req) + '/auth/google/callback';
}
function sessionCookie(req, value, maxAgeSec) {
  const parts = [
    'niis_session=' + encodeURIComponent(value),
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=' + Math.max(0, Math.floor(maxAgeSec))
  ];
  if (reqProto(req) === 'https') parts.push('Secure');
  return parts.join('; ');
}
function stateCookie(req, value, maxAgeSec) {
  const parts = [
    'niis_oauth_state=' + encodeURIComponent(value),
    'Path=/auth/google',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=' + Math.max(0, Math.floor(maxAgeSec))
  ];
  if (reqProto(req) === 'https') parts.push('Secure');
  return parts.join('; ');
}
function emailDomainAllowed(email, hd) {
  const em = String(email || '').trim().toLowerCase();
  const at = em.lastIndexOf('@');
  if (at < 0) return false;
  const domain = em.slice(at + 1);
  if (GOOGLE_ALLOWED_DOMAINS.indexOf(domain) < 0) return false;
  const hdNorm = String(hd || '').trim().toLowerCase();
  if (hdNorm && GOOGLE_ALLOWED_DOMAINS.indexOf(hdNorm) < 0) return false;
  return true;
}
function redirect(res, location) {
  res.writeHead(302, {
    Location: location,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer'
  });
  res.end();
}
function handleGoogleLogin(req, res) {
  if (!GOOGLE_CONFIGURED) {
    return send(res, 503, 'text/plain', 'Google sign-in is not configured. Set GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET (see .env.example) or use Basic Auth.');
  }
  if (!GOOGLE_ALLOWED) {
    return send(res, 503, 'text/plain', 'Google sign-in is disabled (WEB_AUTH_MODE=' + WEB_AUTH_MODE + ').');
  }
  const state = crypto.randomBytes(24).toString('hex');
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: googleRedirectUri(req),
    response_type: 'code',
    scope: 'openid email profile',
    state: state,
    hd: GOOGLE_ALLOWED_DOMAINS[0],
    prompt: 'select_account'
  });
  res.setHeader('Set-Cookie', stateCookie(req, state, 600));
  return redirect(res, 'https://accounts.google.com/o/oauth2/v2/auth?' + params.toString());
}
async function handleGoogleCallback(req, res, url) {
  function fail(code, msg) {
    const body = '<!doctype html><meta charset="utf-8"><title>Sign-in failed</title>' +
      '<body style="font-family:sans-serif;background:#0f1419;color:#e7edf4;padding:32px">' +
      '<h1>Sign-in failed</h1><p>' + msg + '</p>' +
      '<p><a style="color:#4da3ff" href="/auth/google/login">Try again with Google</a></p></body>';
    return send(res, code, 'text/html; charset=utf-8', body);
  }
  if (!GOOGLE_CONFIGURED || !GOOGLE_ALLOWED) return fail(503, 'Google sign-in is not configured.');
  const code = String(url.searchParams.get('code') || '');
  const state = String(url.searchParams.get('state') || '');
  const expectedState = parseCookies(req).niis_oauth_state || '';
  if (!code) return fail(400, 'Missing authorization code.');
  if (!state || !expectedState) return fail(400, 'Missing OAuth state. Please start sign-in again.');
  const sa = sha(state);
  const sb = sha(expectedState);
  if (!crypto.timingSafeEqual(sa, sb)) return fail(400, 'Invalid OAuth state. Please start sign-in again.');
  let tokenJson = null;
  try {
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: code,
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: googleRedirectUri(req),
        grant_type: 'authorization_code'
      }).toString(),
      signal: AbortSignal.timeout(10000)
    });
    tokenJson = await r.json().catch(function () { return null; });
    if (!r.ok || !tokenJson || !tokenJson.access_token) {
      return fail(502, 'Google token exchange failed (' + (tokenJson && tokenJson.error ? tokenJson.error : 'http ' + r.status) + ').');
    }
  } catch (e) {
    return fail(502, 'Google token exchange failed: ' + String(e && e.message ? e.message : e).slice(0, 160));
  }
  let info = null;
  try {
    const r = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: 'Bearer ' + tokenJson.access_token },
      signal: AbortSignal.timeout(10000)
    });
    info = await r.json().catch(function () { return null; });
    if (!r.ok || !info) return fail(502, 'Could not read your Google profile (http ' + r.status + ').');
  } catch (e) {
    return fail(502, 'Could not read your Google profile: ' + String(e && e.message ? e.message : e).slice(0, 160));
  }
  const email = String(info.email || '').trim().toLowerCase();
  if (info.email_verified !== true) return fail(403, 'Your Google email is not verified.');
  if (!emailDomainAllowed(email, info.hd)) {
    return fail(403, 'Only @' + GOOGLE_ALLOWED_DOMAINS.join(', @') + ' accounts can sign in to this dashboard' +
      (email ? ' (you signed in as ' + email.replace(/&/g, '&amp;').replace(/</g, '&lt;') + ')' : '') + '.');
  }
  const payload = {
    email: email,
    name: String(info.name || email),
    exp: Date.now() + SESSION_MAX_AGE_SEC * 1000
  };
  appendLog('WEB UI: Google sign-in ' + email);
  res.setHeader('Set-Cookie', [
    sessionCookie(req, signSession(payload), SESSION_MAX_AGE_SEC),
    stateCookie(req, '', 0)
  ]);
  return redirect(res, '/');
}
function handleLogout(req, res) {
  res.setHeader('Set-Cookie', [
    sessionCookie(req, '', 0),
    stateCookie(req, '', 0)
  ]);
  if (GOOGLE_CONFIGURED && GOOGLE_ALLOWED) return redirect(res, '/auth/google/login');
  return redirect(res, '/');
}
function readBody(req) {
  return new Promise(function (resolve) {
    let b = '';
    req.on('data', function (c) {
      b += c;
      if (b.length > 10000) req.destroy();
    });
    req.on('end', function () {
      try { resolve(b ? JSON.parse(b) : {}); } catch (e) { resolve({}); }
    });
    req.on('error', function () { resolve({}); });
  });
}
function send(res, code, type, body) {
  res.writeHead(code, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer'
  });
  res.end(body);
}

const server = http.createServer(async function (req, res) {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/healthz') {
      return send(res, 200, 'application/json', JSON.stringify({ ok: true }));
    }
    /* Twilio voice webhooks: authenticated by X-Twilio-Signature inside voice.js,
     * not by the dashboard session, so they must run before the auth gate. */
    if (url.pathname.indexOf('/voice/') === 0) {
      return voice.handle(req, res, url);
    }
    if (url.pathname === '/auth/google/login') {
      return handleGoogleLogin(req, res);
    }
    if (req.method === 'GET' && url.pathname === '/auth/google/callback') {
      return handleGoogleCallback(req, res, url);
    }
    if (url.pathname === '/auth/logout') {
      return handleLogout(req, res);
    }
    if (req.method === 'GET' && url.pathname === '/favicon.ico') {
      try {
        return send(res, 200, 'image/x-icon', fs.readFileSync(path.join(VENDOR_DIR, 'favicon.ico')));
      } catch (e) {
        return send(res, 404, 'text/plain', 'Not found');
      }
    }
    const user = getAuthUser(req);
    if (!user) {
      const wantsHtml = String(req.headers.accept || '').indexOf('text/html') >= 0;
      if (GOOGLE_ALLOWED && req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html') && wantsHtml) {
        return redirect(res, '/auth/google/login');
      }
      if (GOOGLE_ALLOWED && url.pathname.indexOf('/api/') === 0) {
        return send(res, 401, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'unauthenticated', loginUrl: '/auth/google/login' }));
      }
      if (BASIC_ALLOWED) {
        res.setHeader('WWW-Authenticate', 'Basic realm="NIIS Automation", charset="UTF-8"');
        return send(res, 401, 'text/plain', 'Authentication required');
      }
      // Google-only mode with a non-browser/non-API request: still offer Google.
      if (GOOGLE_ALLOWED && wantsHtml) return redirect(res, '/auth/google/login');
      return send(res, 401, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'unauthenticated', loginUrl: '/auth/google/login' }));
    }
    basicSessionCookieIfNeeded(req, res, user);
    if (req.method === 'GET' && (url.pathname === '/browser' || url.pathname === '/browser/')) {
      res.writeHead(302, {
        Location: '/browser/vnc.html?autoconnect=true&resize=scale&path=browser/websockify',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer'
      });
      return res.end();
    }
    if (url.pathname.indexOf('/browser/') === 0) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'text/plain', 'Method not allowed');
      return proxyBrowserHttp(req, res, url);
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const html = fs.readFileSync(UI_FILE, 'utf8');
      return send(res, 200, 'text/html; charset=utf-8', html);
    }
    if (req.method === 'GET' && url.pathname.indexOf('/vendor/') === 0) {
      const allowed = {
        '/vendor/bootstrap.min.css': ['bootstrap.min.css', 'text/css; charset=utf-8'],
        '/vendor/bootstrap.bundle.min.js': ['bootstrap.bundle.min.js', 'text/javascript; charset=utf-8'],
        '/vendor/favicon.ico': ['favicon.ico', 'image/x-icon']
      };
      const hit = allowed[url.pathname];
      if (!hit) return send(res, 404, 'text/plain', 'Not found');
      try {
        return send(res, 200, hit[1], fs.readFileSync(path.join(VENDOR_DIR, hit[0])));
      } catch (e) {
        return send(res, 404, 'text/plain', 'Not found');
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/summary') {
      const summary = await buildSummary(user);
      return send(res, 200, 'application/json; charset=utf-8', JSON.stringify(summary));
    }
    if (req.method === 'POST' && url.pathname === '/api/control') {
      const body = await readBody(req);
      const result = setControl(String(body.action || ''));
      return send(res, result.ok ? 200 : 400, 'application/json', JSON.stringify(result));
    }
    if (req.method === 'POST' && url.pathname === '/api/reschedule') {
      const body = await readBody(req);
      const result = handleReschedule(body, user);
      return send(res, result.ok ? 200 : 400, 'application/json', JSON.stringify(result));
    }
    if (req.method === 'POST' && url.pathname === '/api/reschedule-batch') {
      const body = await readBody(req);
      const result = await handleRescheduleBatch(body, user);
      return send(res, result.ok ? 200 : 400, 'application/json', JSON.stringify(result));
    }
    if (req.method === 'GET' && url.pathname === '/api/pipeline') {
      const cold = readJson(path.join(STATE_DIR, 'cold.json')) || {};
      const reply = readJson(path.join(STATE_DIR, 'reply.json')) || {};
      const rules = pipelineRulesFromSettings();
      const rawSteps = cold.contactStep || {};
      const stepOf = function (id) {
        const st = rawSteps[id];
        return PIPELINE_STEPS.indexOf(st) >= 0 ? st : 'text1';
      };
      const counts = { text1: 0, text2: 0, voicemail: 0, call: 0, closeout: 0 };
      const ids = Object.keys(rawSteps);
      ids.forEach(function (id) { counts[stepOf(id)]++; });
      const reqStep = String(url.searchParams.get('step') || '').trim();
      if (reqStep && PIPELINE_STEPS.indexOf(reqStep) < 0) {
        return send(res, 400, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'Invalid pipeline step.' }));
      }
      let orders = [];
      if (reqStep) {
        const info = cold.contactInfo || {};
        const texted = cold.texted || {};
        const voicemails = cold.voicemails || {};
        const emailsSent = cold.emailsSent || {};
        const closed = cold.closed || {};
        const replies = reply.replies || {};
        orders = ids.filter(function (id) { return stepOf(id) === reqStep; }).map(function (id) {
          const ci = info[id] || {};
          const tx = texted[id] || null;
          const vm = voicemails[id] || null;
          const em = emailsSent[id] || null;
          const rp = replies[id] || null;
          const cl = closed[id] || null;
          return {
            id: id,
            step: reqStep,
            phone: String(ci.phone || (tx && tx.phone) || ''),
            email: String(ci.email || ''),
            preferredContact: String(ci.preferredContact || ''),
            notes: String(ci.notes || ''),
            lastTextAt: tx ? String(tx.ts || tx.date || '') : '',
            lastTextDate: tx ? String(tx.date || '') : '',
            voicemailAt: vm ? String(vm.ts || vm.date || '') : '',
            emailSentAt: em ? String(em.ts || em.date || '') : '',
            replyAction: rp ? String(rp.action || '') : '',
            replyText: rp && rp.text ? String(rp.text).slice(0, 160) : '',
            closedDate: cl ? String(cl.date || '') : ''
          };
        });
        orders.sort(function (a, b) {
          return String(b.lastTextAt || b.id).localeCompare(String(a.lastTextAt || a.id));
        });
      }
      return send(res, 200, 'application/json; charset=utf-8', JSON.stringify({
        ok: true, step: reqStep || null, counts: counts, rules: rules, orders: orders
      }));
    }
    if (req.method === 'GET' && url.pathname === '/api/orders') {
      const result = await searchNiisOrders(
        url.searchParams.get('q') || '',
        url.searchParams.get('type') || 'orderid',
        url.searchParams.get('fresh') === '1' || url.searchParams.get('fresh') === 'true'
      );
      return send(res, result.ok ? 200 : 400, 'application/json; charset=utf-8', JSON.stringify(result));
    }
    if (req.method === 'POST' && url.pathname === '/api/voice/call') {
      const body = await readBody(req);
      const digits = voiceDigits(body.phone || '');
      if (!digits || !/^[2-9]\d{2}[2-9]\d{6}$/.test(digits)) {
        return send(res, 400, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'Enter a valid 10-digit US phone number.' }));
      }
      if (!voiceCallConfigured()) {
        return send(res, 400, 'application/json; charset=utf-8', JSON.stringify({
          ok: false,
          error: 'Phone agent calling is not configured. Add TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER (or TWILIO_CALLER_ID), and VOICE_PUBLIC_URL.'
        }));
      }
      const ownNumbers = [TWILIO_FROM_NUMBER, TWILIO_CALLER_ID, GOOGLE_VOICE_NUMBER].map(voiceDigits).filter(Boolean);
      if (ownNumbers.indexOf(digits) >= 0) {
        return send(res, 400, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'That is the phone agent\'s own number. Enter a different number.' }));
      }
      const result = await placeVoiceAgentCall(digits);
      if (!result.ok) {
        appendLog('WEB UI: manual phone agent call to +1' + digits + ' FAILED: ' + (result.err || 'error'));
        return send(res, 502, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: result.err || 'Twilio call failed.' }));
      }
      appendLog('WEB UI: manual phone agent call to +1' + digits + ' placed from ' + result.from + (result.callSid ? ' (' + result.callSid + ')' : '') + (result.warning ? ' [caller-id fallback]' : ''));
      appendSentActivity({
        at: new Date().toISOString(),
        type: 'call',
        kind: 'manual-call',
        orderId: '',
        to: digits,
        sid: result.callSid || '',
        detail: 'Manual call from dashboard',
        body: 'Outbound call placed (' + (result.status || 'queued') + ')'
      });
      return send(res, 200, 'application/json; charset=utf-8', JSON.stringify({
        ok: true,
        callSid: result.callSid || '',
        status: result.status || 'queued',
        to: '+1' + digits,
        display: voiceFormatPhone(digits),
        callerId: result.from || '',
        callerIdFallback: !!result.warning,
        warning: result.warning || ''
      }));
    }
    if (req.method === 'POST' && url.pathname === '/api/feature-request') {
      const body = await readBody(req);
      const title = String(body.title || '').trim().slice(0, 200);
      const details = String(body.details || '').trim().slice(0, 4000);
      if (!title && !details) {
        return send(res, 400, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'Please enter a feature title or description.' }));
      }
      const rq = saveFeatureRequest(title || details.slice(0, 80), details);
      appendLog('WEB UI: feature request ' + rq.id + ' saved');
      let notified = false;
      try { notified = await notifyFeatureRequest(rq); } catch (e) {}
      return send(res, 200, 'application/json; charset=utf-8', JSON.stringify({
        ok: true, request: rq, notified: notified, githubIssueUrl: githubIssueUrl(rq)
      }));
    }
    if (req.method === 'GET' && url.pathname === '/api/human-issues') {
      const reply = readJson(path.join(STATE_DIR, 'reply.json'));
      const humanHold = reply.humanHold || {};
      const resolvedManual = reply.resolvedManual || {};
      const issues = [];
      Object.keys(humanHold).forEach(function (key) {
        const parts = key.split('|');
        const oid = parts[0] || 'unknown';
        const raw = parts.slice(1).join('|') || '';
        issues.push({
          id: key,
          orderId: oid,
          text: raw,
          resolved: !!resolvedManual[key]
        });
      });
      issues.sort(function (a, b) { return (a.id < b.id ? 1 : (a.id > b.id ? -1 : 0)); });
      return send(res, 200, 'application/json; charset=utf-8', JSON.stringify({ ok: true, issues: issues }));
    }
    if (req.method === 'GET' && url.pathname === '/api/review') {
      const reply = readJson(path.join(STATE_DIR, 'reply.json'));
      const cold = readJson(path.join(STATE_DIR, 'cold.json'));
      return send(res, 200, 'application/json; charset=utf-8', JSON.stringify({ ok: true, review: collectHumanReview(reply, cold) }));
    }
    if (req.method === 'POST' && url.pathname === '/api/review/resolve') {
      const body = await readBody(req);
      const issueId = String(body.issueId || '').trim();
      if (!issueId) return send(res, 400, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'Missing issue id.' }));
      const reply = readJson(path.join(STATE_DIR, 'reply.json'));
      if (!reply.resolvedManual) reply.resolvedManual = {};
      reply.resolvedManual[issueId] = new Date().toISOString();
      writeJsonAtomic(path.join(STATE_DIR, 'reply.json'), reply);
      appendLog('WEB UI: human review item ' + issueId + ' resolved');
      return send(res, 200, 'application/json; charset=utf-8', JSON.stringify({ ok: true, resolvedAt: reply.resolvedManual[issueId] }));
    }
    if (req.method === 'POST' && url.pathname === '/api/review/reopen') {
      const body = await readBody(req);
      const issueId = String(body.issueId || '').trim();
      if (!issueId) return send(res, 400, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'Missing issue id.' }));
      const reply = readJson(path.join(STATE_DIR, 'reply.json'));
      let reopened = false;
      if (reply.resolvedManual && reply.resolvedManual[issueId]) {
        delete reply.resolvedManual[issueId];
        writeJsonAtomic(path.join(STATE_DIR, 'reply.json'), reply);
        appendLog('WEB UI: human review item ' + issueId + ' reopened');
        reopened = true;
      }
      return send(res, 200, 'application/json; charset=utf-8', JSON.stringify({ ok: true, reopened: reopened }));
    }
    if (req.method === 'GET' && url.pathname === '/api/customer-replies') {
      const reply = readJson(path.join(STATE_DIR, 'reply.json'));
      const resolvedManual = reply.resolvedManual || {};
      // Items that need a human to step in: manual actions where the automation did NOT mark `human`.
      const needsHuman = [];
      Object.keys(reply.replies || {}).forEach(function (key) {
        const r = reply.replies[key] || {};
        if (r.action === 'manual' && !r.human) {
          needsHuman.push({
            id: key,
            orderId: key,
            text: r.text || '',
            status: 'Needs handling',
            resolved: !!resolvedManual[key]
          });
        }
      });
      needsHuman.sort(function (a, b) { return (a.id < b.id ? 1 : (a.id > b.id ? -1 : 0)); });
      return send(res, 200, 'application/json; charset=utf-8', JSON.stringify({ ok: true, customerReplies: needsHuman }));
    }
    if (req.method === 'POST' && url.pathname === '/api/defer') {
      const body = await readBody(req);
      const orderId = String(body.orderId || '').trim();
      const dateStr = String(body.date || '').trim();
      if (!orderId) return send(res, 400, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'Missing orderId.' }));
      if (!dateStr) return send(res, 400, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'Missing date (YYYY-MM-DD).' }));
      // Validate YYYY-MM-DD format
      var m = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (!m) return send(res, 400, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'Invalid date format. Use YYYY-MM-DD.' }));
      var y = parseInt(m[1], 10), mo = parseInt(m[2], 10), d = parseInt(m[3], 10);
      if (mo < 1 || mo > 12 || d < 1 || d > 31) return send(res, 400, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'Invalid date values.' }));
      var targetMs = etWallToMs(y, mo, d, 0, 0);
      const reply2 = readJson(path.join(STATE_DIR, 'reply.json'));
      if (!reply2.deferredUntil) reply2.deferredUntil = {};
      reply2.deferredUntil[orderId] = { until: targetMs, date: dateStr, ts: new Date().toISOString(), text: 'Manual defer via web UI', assumed: true };
      writeJsonAtomic(path.join(STATE_DIR, 'reply.json'), reply2);
      appendLog('WEB UI: order ' + orderId + ' deferred until ' + dateStr);
      return send(res, 200, 'application/json; charset=utf-8', JSON.stringify({ ok: true }));
    }
    if (req.method === 'POST' && url.pathname === '/api/undefer') {
      const body = await readBody(req);
      const orderId = String(body.orderId || '').trim();
      if (!orderId) return send(res, 400, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'Missing orderId.' }));
      const reply3 = readJson(path.join(STATE_DIR, 'reply.json'));
      if (reply3.deferredUntil && reply3.deferredUntil[orderId]) {
        delete reply3.deferredUntil[orderId];
        writeJsonAtomic(path.join(STATE_DIR, 'reply.json'), reply3);
        appendLog('WEB UI: order ' + orderId + ' deferral cleared');
        return send(res, 200, 'application/json; charset=utf-8', JSON.stringify({ ok: true }));
      }
      return send(res, 404, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'Order has no active deferral.' }));
    }
    if (req.method === 'POST' && url.pathname === '/api/customer-replies/resolve') {
      const body = await readBody(req);
      const issueId = String(body.issueId || '').trim();
      if (!issueId) return send(res, 400, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'Missing issue id.' }));
      const reply = readJson(path.join(STATE_DIR, 'reply.json'));
      if (!reply.resolvedManual) reply.resolvedManual = {};
      reply.resolvedManual[issueId] = new Date().toISOString();
      writeJsonAtomic(path.join(STATE_DIR, 'reply.json'), reply);
      appendLog('WEB UI: customer reply ' + issueId + ' resolved');
      return send(res, 200, 'application/json; charset=utf-8', JSON.stringify({ ok: true }));
    }

    if (req.method === 'POST' && url.pathname.indexOf('/api/orders/') === 0) {
      const segs = url.pathname.split('/');
      const orderId = decodeURIComponent(segs[3] || '');
      if (orderId && url.pathname.indexOf('/step') === url.pathname.length - 5) {
        try {
          const body = await readBody(req);
          const step = String(body.step || '').trim();
          const allowedSteps = ['text1', 'text2', 'voicemail', 'call', 'closeout'];
          if (allowedSteps.indexOf(step) < 0) throw new Error('Invalid step.');
          const coldFile = path.join(STATE_DIR, 'cold.json');
          const cold = readJson(coldFile) || {};
          if (!cold.contactStep) cold.contactStep = {};
          cold.contactStep[orderId] = step;
          if (step === 'text1') {
            if (cold.texted) delete cold.texted[orderId];
            if (cold.voicemails) delete cold.voicemails[orderId];
          }
          if (step !== 'closeout' && cold.closed) delete cold.closed[orderId];
          writeJsonAtomic(coldFile, cold);
          appendLog('WEB UI: set contact step for order ' + orderId + ' to ' + step);
          return send(res, 200, 'application/json; charset=utf-8', JSON.stringify({ ok: true, step: step }));
        } catch (e) {
          return send(res, 400, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: String(e.message || e) }));
        }
      }
      if (orderId && url.pathname.indexOf('/reset') === url.pathname.length - 6) {
        try {
          const coldFile = path.join(STATE_DIR, 'cold.json');
          const cold = readJson(coldFile) || {};
          if (!cold.contactStep) cold.contactStep = {};
          cold.contactStep[orderId] = 'text1';
          if (cold.texted) delete cold.texted[orderId];
          if (cold.voicemails) delete cold.voicemails[orderId];
          if (cold.closed) delete cold.closed[orderId];
          writeJsonAtomic(coldFile, cold);
          appendLog('WEB UI: reset order ' + orderId + ' back to text1');
          return send(res, 200, 'application/json; charset=utf-8', JSON.stringify({ ok: true }));
        } catch (e) {
          return send(res, 400, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: String(e.message || e) }));
        }
      }
    }
    if (req.method === 'POST' && url.pathname.indexOf('/api/orders/') === 0 && url.pathname.indexOf('/contact') === url.pathname.length - 8) {
      const segments = url.pathname.split('/');
      const orderId = decodeURIComponent(segments[3] || '');
      try {
        if (!orderId) throw new Error('Missing order id.');
        const body = await readBody(req);
        const contactsFile = path.join(STATE_DIR, 'contacts.json');
        let contacts = [];
        try {
          const existing = fs.readFileSync(contactsFile, 'utf8');
          contacts = JSON.parse(existing || '[]');
          if (!Array.isArray(contacts)) contacts = [];
        } catch (e) { contacts = []; }

        let entry = contacts.find(function (c) { return c.id === orderId; });
        if (!entry) {
          entry = { id: orderId, phone: '', email: '', preferred_contact: '', notes: '' };
          contacts.push(entry);
        }
        if (body.phone !== undefined) entry.phone = String(body.phone || '').trim();
        if (body.email !== undefined) entry.email = String(body.email || '').trim();
        if (body.preferred_contact !== undefined) entry.preferred_contact = String(body.preferred_contact || '').trim();
        if (body.notes !== undefined) entry.notes = String(body.notes || '').trim();

        writeJsonAtomic(contactsFile, contacts);
        appendLog('WEB UI: saved manual contact info for order ' + orderId);
        return send(res, 200, 'application/json; charset=utf-8', JSON.stringify({ ok: true }));
      } catch (e) {
        return send(res, 400, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: String(e.message || e) }));
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/human-issues/resolve') {
      const body = await readBody(req);
      const issueId = String(body.issueId || '').trim();
      if (!issueId) return send(res, 400, 'application/json; charset=utf-8', JSON.stringify({ ok: false, error: 'Missing issue id.' }));
      const reply = readJson(path.join(STATE_DIR, 'reply.json'));
      if (!reply.resolvedManual) reply.resolvedManual = {};
      reply.resolvedManual[issueId] = new Date().toISOString();
      writeJsonAtomic(path.join(STATE_DIR, 'reply.json'), reply);
      appendLog('WEB UI: human issue ' + issueId + ' resolved');
      return send(res, 200, 'application/json; charset=utf-8', JSON.stringify({ ok: true }));
    }

    /* ---------- Settings (UI-adjustable overrides) ----------
     * Stored in state/settings.json so the automation can read overrides
     * without a container restart. Read first, then reply.json for
     * pause/alerts flags that are already used there. */
    if (req.method === 'GET' && url.pathname === '/api/settings') {
      return send(res, 200, 'application/json', JSON.stringify({ ok: true, settings: currentUiSettings() }));
    }

    if (req.method === 'POST' && url.pathname === '/api/settings') {
      const body = await readBody(req);
      const settings = readJson(path.join(STATE_DIR, 'settings.json')) || {};
      const reply = readJson(path.join(STATE_DIR, 'reply.json')) || {};

      if (body.paused !== undefined) {
        reply.paused = body.paused === true || body.paused === 'true';
      }
      if (body.alertsOff !== undefined) {
        reply.alertsOff = body.alertsOff === true || body.alertsOff === 'true';
      }
      if (body.agendaPhones !== undefined) {
        settings.agendaPhones = String(body.agendaPhones).trim();
      }
      if (body.voiceHumanNumber !== undefined) {
        settings.voiceHumanNumber = String(body.voiceHumanNumber).trim();
      }
      if (body.voiceSmsLink !== undefined) {
        settings.voiceSmsLink = body.voiceSmsLink === true || body.voiceSmsLink === 'true' || body.voiceSmsLink === 1 || body.voiceSmsLink === '1';
      }
      if (body.conflictExemptOrders !== undefined) {
        settings.conflictExemptOrders = String(body.conflictExemptOrders).trim();
      }
      for (const [field, label, min, max] of [
        ['maxTexts', 'Max texts per run', 0, 500],
        ['maxCloses', 'Max close-outs per run', 0, 100],
        ['maxReplyReads', 'Max replies per run', 0, 100],
        ['pipelineTextGapHours', 'Hours between 1st and 2nd text', 0, 168],
        ['pipelineCloseoutDelayHours', 'Hours after last text before closeout', 0, 168]
      ]) {
        if (body[field] === undefined) continue;
        if (body[field] === '' || body[field] === null) {
          delete settings[field];
          continue;
        }
        const n = Number(body[field]);
        if (!isFinite(n) || n < min || n > max) {
          return send(res, 400, 'application/json', JSON.stringify({ ok: false, error: label + ' must be a number between ' + min + ' and ' + max + '.' }));
        }
        settings[field] = Math.floor(n);
      }
      if (body.remindersEnabled !== undefined) {
        settings.remindersEnabled = body.remindersEnabled === true || body.remindersEnabled === 'true';
      }
      for (const field of ['pipelineText1Enabled', 'pipelineText2Enabled', 'pipelineVoicemailEnabled', 'pipelineCallEnabled', 'pipelineCloseoutEnabled']) {
        if (body[field] === undefined) continue;
        settings[field] = body[field] === true || body[field] === 'true' || body[field] === 1 || body[field] === '1';
      }

      writeJsonAtomic(path.join(STATE_DIR, 'settings.json'), settings);
      writeJsonAtomic(path.join(STATE_DIR, 'reply.json'), reply);

      const changed = [];
      if (body.paused !== undefined) changed.push('paused=' + reply.paused);
      if (body.alertsOff !== undefined) changed.push('alertsOff=' + reply.alertsOff);
      if (body.agendaPhones !== undefined) changed.push('agendaPhones=' + settings.agendaPhones);
      if (body.voiceHumanNumber !== undefined) changed.push('voiceHumanNumber=' + settings.voiceHumanNumber);
      if (body.voiceSmsLink !== undefined) changed.push('voiceSmsLink=' + settings.voiceSmsLink);
      if (body.conflictExemptOrders !== undefined) changed.push('conflictExemptOrders=' + settings.conflictExemptOrders);
      if (body.maxTexts !== undefined) changed.push('maxTexts=' + (settings.maxTexts !== undefined ? settings.maxTexts : 'default'));
      if (body.maxCloses !== undefined) changed.push('maxCloses=' + (settings.maxCloses !== undefined ? settings.maxCloses : 'default'));
      if (body.maxReplyReads !== undefined) changed.push('maxReplyReads=' + (settings.maxReplyReads !== undefined ? settings.maxReplyReads : 'default'));
      if (body.remindersEnabled !== undefined) changed.push('remindersEnabled=' + settings.remindersEnabled);
      if (body.pipelineTextGapHours !== undefined) changed.push('pipelineTextGapHours=' + (settings.pipelineTextGapHours !== undefined ? settings.pipelineTextGapHours : 'default'));
      if (body.pipelineCloseoutDelayHours !== undefined) changed.push('pipelineCloseoutDelayHours=' + (settings.pipelineCloseoutDelayHours !== undefined ? settings.pipelineCloseoutDelayHours : 'default'));
      for (const field of ['pipelineText1Enabled', 'pipelineText2Enabled', 'pipelineVoicemailEnabled', 'pipelineCallEnabled', 'pipelineCloseoutEnabled']) {
        if (body[field] !== undefined) changed.push(field + '=' + settings[field]);
      }
      appendLog('WEB UI: settings updated (' + changed.join(', ') + ')');
      return send(res, 200, 'application/json', JSON.stringify({ ok: true, settings: currentUiSettings() }));
    }

    return send(res, 404, 'text/plain', 'Not found');
  } catch (e) {
    console.error('[web] error:', e);
    return send(res, 500, 'application/json', JSON.stringify({ error: String(e && e.message ? e.message : e) }));
  }
});

server.on('upgrade', function (req, socket, head) {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.indexOf('/browser/websockify') !== 0) { socket.destroy(); return; }
    if (!getAuthUser(req)) {
      try {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\nAuthentication required');
      } catch (e) {}
      socket.destroy();
      return;
    }
    const upstreamPath = url.pathname.slice('/browser'.length) + (url.search || '');
    const up = net.connect(BROWSER_VIEW_PORT, BROWSER_VIEW_HOST, function () {
      const headers = Object.assign({}, req.headers);
      delete headers.authorization;
      delete headers.cookie;
      headers.host = BROWSER_VIEW_HOST + ':' + BROWSER_VIEW_PORT;
      let raw = (req.method || 'GET') + ' ' + upstreamPath + ' HTTP/' + (req.httpVersion || '1.1') + '\r\n';
      Object.keys(headers).forEach(function (k) {
        const v = headers[k];
        if (Array.isArray(v)) v.forEach(function (x) { raw += k + ': ' + x + '\r\n'; });
        else if (v !== undefined) raw += k + ': ' + v + '\r\n';
      });
      raw += '\r\n';
      up.write(raw);
      if (head && head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on('error', function () { try { socket.destroy(); } catch (e) {} });
    up.on('close', function () { try { socket.destroy(); } catch (e) {} });
    socket.on('error', function () { try { up.destroy(); } catch (e) {} });
    socket.on('close', function () { try { up.destroy(); } catch (e) {} });
  } catch (e) {
    try { socket.destroy(); } catch (er) {}
  }
});

server.listen(PORT, HOST, function () {
  console.log('[web] dashboard listening on http://' + HOST + ':' + PORT +
    ' (auth mode=' + WEB_AUTH_MODE + ', basic=' + (BASIC_ALLOWED ? 'on' : 'off') +
    ', google=' + (GOOGLE_ALLOWED ? 'on (@' + GOOGLE_ALLOWED_DOMAINS.join(', @') + ')' : 'off') + ')');
});
