/* Password-protected web dashboard for the NIIS scheduling automation.
 * Reads state/cold.json, state/reply.json, state/runtime.json and the log tail.
 * Pulls upcoming USAA inspection appointments from Google Calendar.
 * Can pause/resume automation and toggle alerts by updating reply state.
 * Runs as its own service (see docker-compose.yml); no npm dependencies. */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.WEB_PORT || 8787);
const HOST = process.env.WEB_HOST || '0.0.0.0';
const STATE_DIR = process.env.STATE_DIR || path.join(__dirname, 'state');
const LOG_DIR = process.env.LOG_DIR || path.join(__dirname, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'automation.log');
const UI_FILE = path.join(__dirname, 'web_ui.html');
const WEB_USER = process.env.WEB_USER || 'admin';
const WEB_PASSWORD = process.env.WEB_PASSWORD || '';

const GCAL = {
  clientId: process.env.GCAL_CLIENT_ID || '',
  secret: process.env.GCAL_CLIENT_SECRET || '',
  refresh: process.env.GCAL_REFRESH || '',
  calendar: process.env.GCAL_CALENDAR || 'matt@leavittunited.com'
};

if (!WEB_PASSWORD) {
  console.error('[web] WEB_PASSWORD is required (set it in .env on the Docker host)');
  process.exit(1);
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

async function buildSummary() {
  const now = Date.now();
  const et = etParts(now);
  const cold = readJson(path.join(STATE_DIR, 'cold.json'));
  const reply = readJson(path.join(STATE_DIR, 'reply.json'));
  const runtime = readJson(path.join(STATE_DIR, 'runtime.json'));
  const logReports = latestReportsFromLog();

  function roleInfo(role) {
    const r = (runtime.roles && runtime.roles[role]) || {};
    const fallback = logReports[role] || {};
    const report = r.report || fallback.report || '';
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

  return {
    now: new Date(now).toISOString(),
    today: et.today,
    hhmm: et.hhmm,
    paused: !!reply.paused,
    alertsOff: !!reply.alertsOff,
    counts: {
      textedToday: textedToday.length,
      pendingLogs: pendingLogs.length,
      optOut: optOut.length,
      closedTotal: Object.keys(cold.closed || {}).length,
      replies: replies.length,
      manualReplies: replies.filter(function (r) { return r.action === 'manual' || r.action === 'error' || r.action === 'propose-failed' || r.action === 'booked-manual'; }).length,
      bookedReplies: replies.filter(function (r) { return r.action === 'booked' && r.booked; }).length,
      appointmentsUpcoming: appointments.filter(function (a) { return !a.isPast; }).length,
      appointmentsToday: appointments.filter(function (a) { return a.isToday; }).length,
      remindersToday: appointments.filter(function (a) { return a.isToday && a.reminderSent; }).length
    },
    roles: { cold: roleInfo('cold'), reply: roleInfo('reply') },
    textedToday: textedToday,
    recentClosed: recentClosed,
    replies: replies,
    pendingLogs: pendingLogs,
    optOut: optOut,
    reminders: Object.keys(reminders).map(function (k) { return Object.assign({ eventId: k }, reminders[k]); }),
    appointments: appointments,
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

/* ---------- HTTP server ---------- */
function sha(s) { return crypto.createHash('sha256').update(String(s)).digest(); }
function checkAuth(req) {
  const h = req.headers.authorization || '';
  const m = h.match(/^Basic\s+(.+)$/i);
  if (!m) return false;
  let dec = '';
  try { dec = Buffer.from(m[1], 'base64').toString('utf8'); } catch (e) { return false; }
  const i = dec.indexOf(':');
  if (i < 0) return false;
  const u = dec.slice(0, i);
  const p = dec.slice(i + 1);
  return crypto.timingSafeEqual(sha(u), sha(WEB_USER)) && crypto.timingSafeEqual(sha(p), sha(WEB_PASSWORD));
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
    if (!checkAuth(req)) {
      res.setHeader('WWW-Authenticate', 'Basic realm="NIIS Automation", charset="UTF-8"');
      return send(res, 401, 'text/plain', 'Authentication required');
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const html = fs.readFileSync(UI_FILE, 'utf8');
      return send(res, 200, 'text/html; charset=utf-8', html);
    }
    if (req.method === 'GET' && url.pathname === '/api/summary') {
      const summary = await buildSummary();
      return send(res, 200, 'application/json; charset=utf-8', JSON.stringify(summary));
    }
    if (req.method === 'POST' && url.pathname === '/api/control') {
      const body = await readBody(req);
      const result = setControl(String(body.action || ''));
      return send(res, result.ok ? 200 : 400, 'application/json', JSON.stringify(result));
    }
    return send(res, 404, 'text/plain', 'Not found');
  } catch (e) {
    console.error('[web] error:', e);
    return send(res, 500, 'application/json', JSON.stringify({ error: String(e && e.message ? e.message : e) }));
  }
});

server.listen(PORT, HOST, function () {
  console.log('[web] dashboard listening on http://' + HOST + ':' + PORT);
});
