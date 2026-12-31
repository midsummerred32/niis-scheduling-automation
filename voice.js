/* Inbound phone agent for the NIIS scheduling line.
 *
 * Google Voice forwards calls to a Twilio number. Twilio rings the human
 * (Matt) first; if nobody answers, these webhook endpoints run a small voice
 * agent using Twilio's built-in speech recognition (Gather input="speech")
 * and text-to-speech (<Say>). No extra STT/TTS vendor is required.
 *
 * The agent can book an appointment over the phone and sends all post-call
 * SMS from the Google Voice number (not the Twilio number). It talks to the
 * scheduler container (app.js / automation_source.js) through shared state
 * files on the mounted ./state volume:
 *
 *   state/voice_requests/<id>.json   open-slot lookup / booking request
 *   state/voice_responses/<id>.json  reply from the reply job
 *   state/voice_outbox/<id>.json     SMS to send from the Google Voice number
 *
 * Endpoints (served by web.js, mounted under /voice/* and exempt from the
 * dashboard's auth gate):
 *   POST /voice/incoming  - call arrives; try the human, else greet
 *   POST /voice/fallback  - human didn't answer; start the agent
 *   POST /voice/callback  - outbound callback answered (new GV voicemail)
 *   POST /voice/manual    - outbound call placed manually from the dashboard
 *   POST /voice/step      - one Gather result per turn
 *   POST /voice/status    - Twilio call status callback (logging only)
 *   POST /voice/sms       - inbound SMS to the Twilio number (logged/alerted)
 *
 * Config (all optional; without TWILIO_AUTH_TOKEN signature checks are skipped):
 *   TWILIO_AUTH_TOKEN     - validates X-Twilio-Signature (recommended)
 *   VOICE_PUBLIC_URL      - e.g. https://calls.leavittunited.com (for signatures)
 *   VOICE_HUMAN_NUMBER    - e.g. +14407240536 (ring before the agent)
 *   VOICE_TRY_HUMAN       - 1 (default) | 0
 *   VOICE_HUMAN_TIMEOUT   - seconds to ring the human (default 15)
 *   VOICE_SMS_LINK        - 0 disables post-call GV SMS (default 1 = enabled)
 *   VOICE_BRIDGE_WAIT_MS  - how long a call waits for the scheduler (default 9000)
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const querystring = require('querystring');

const STATE_DIR = process.env.STATE_DIR || path.join(__dirname, 'state');
const CALL_FILE = path.join(STATE_DIR, 'voice_calls.json');
const INBOX_FILE = path.join(STATE_DIR, 'voice_inbox.json');
const MAX_CALLS = 300;

const AUTH_TOKEN = String(process.env.TWILIO_AUTH_TOKEN || '');
const PUBLIC_URL = String(process.env.VOICE_PUBLIC_URL || '').replace(/\/+$/, '');
const HUMAN_NUMBER = String(process.env.VOICE_HUMAN_NUMBER || '');
const HUMAN_TIMEOUT = Math.max(5, Number(process.env.VOICE_HUMAN_TIMEOUT || 15) || 15);
const SEND_SMS = String(process.env.VOICE_SMS_LINK || '1') !== '0';
const SETTINGS_FILE = path.join(STATE_DIR, 'settings.json');
const BRIDGE_WAIT_MS = Math.max(3000, Number(process.env.VOICE_BRIDGE_WAIT_MS || 9000) || 9000);
const TG_TOKEN = String(process.env.TELEGRAM_TOKEN || '');
const TG_CHATS = String(process.env.TELEGRAM_CHATS || '')
  .split(/[\s,;]+/).map(function (s) { return s.trim(); }).filter(Boolean);

/* Per-call state, keyed by Twilio CallSid. Lives in memory; a restart mid-call
 * just makes the agent re-greet, which is acceptable for short calls. */
const calls = {};

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function sendXml(res, body) {
  res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
  res.end(body);
}

function say(text) {
  return '<Say voice="Polly.Joanna">' + esc(text) + '</Say>';
}

function gather(action, prompt, extra, hints) {
  const attrs = [
    'input="speech"',
    'action="' + esc(action) + '"',
    'method="POST"',
    'language="en-US"',
    'speechTimeout="auto"',
    'timeout="6"',
    'actionOnEmptyResult="true"'
  ];
  if (hints) attrs.push('hints="' + esc(hints) + '"');
  return '<Gather ' + attrs.join(' ') + '>' + say(prompt) + (extra ? say(extra) : '') + '</Gather>';
}

function readForm(req) {
  return new Promise(function (resolve) {
    let raw = '';
    req.on('data', function (c) { raw += c; });
    req.on('end', function () {
      const out = {};
      try {
        const parsed = querystring.parse(raw);
        Object.keys(parsed).forEach(function (k) {
          const v = parsed[k];
          out[k] = Array.isArray(v) ? v[v.length - 1] : v;
        });
      } catch (e) {}
      resolve(out);
    });
    req.on('error', function () { resolve({}); });
  });
}

/* Twilio request signature: HMAC-SHA1(authToken, url + sorted(key+value)).
 * Skipped when no token is configured (development) so the agent still runs. */
function validSignature(req, url, params) {
  if (!AUTH_TOKEN) return true;
  const provided = String(req.headers['x-twilio-signature'] || '');
  if (!provided) return false;
  const full = (PUBLIC_URL || ('http://' + (req.headers.host || 'localhost'))) + url;
  let data = full;
  Object.keys(params).sort().forEach(function (k) { data += k + params[k]; });
  const expected = crypto.createHmac('sha1', AUTH_TOKEN).update(data, 'utf8').digest('base64');
  try {
    const a = Buffer.from(expected);
    const b = Buffer.from(provided);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (e) { return false; }
}

function readUiSettings() {
  try {
    const obj = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8') || '{}');
    return obj && typeof obj === 'object' ? obj : {};
  } catch (e) { return {}; }
}

function smsLinkEnabled() {
  const s = readUiSettings();
  if (s.voiceSmsLink !== undefined && s.voiceSmsLink !== null && s.voiceSmsLink !== '') {
    return !(s.voiceSmsLink === false || s.voiceSmsLink === 'false' || s.voiceSmsLink === 0 || s.voiceSmsLink === '0');
  }
  return SEND_SMS;
}

function normalizeDialNumber(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  const d = raw.replace(/\D/g, '');
  if (!d) return '';
  if (raw.charAt(0) === '+') return '+' + d;
  if (d.length === 10) return '+1' + d;
  if (d.length === 11 && d.charAt(0) === '1') return '+' + d;
  return '+' + d;
}

function humanRouting() {
  const s = readUiSettings();
  const configured = (s.voiceHumanNumber && String(s.voiceHumanNumber).trim()) || HUMAN_NUMBER;
  const number = normalizeDialNumber(configured);
  return {
    tryHuman: String(process.env.VOICE_TRY_HUMAN || '1') !== '0' && !!number,
    number: number,
    timeout: HUMAN_TIMEOUT
  };
}

function readCalls() {
  try {
    const raw = JSON.parse(fs.readFileSync(CALL_FILE, 'utf8'));
    return Array.isArray(raw) ? raw : (raw && Array.isArray(raw.calls) ? raw.calls : []);
  } catch (e) { return []; }
}

function writeCalls(list) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const tmp = CALL_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(list.slice(-MAX_CALLS), null, 2));
    fs.renameSync(tmp, CALL_FILE);
  } catch (e) {}
}

function upsertCall(rec) {
  const list = readCalls();
  const idx = list.findIndex(function (c) { return c.sid === rec.sid; });
  if (idx >= 0) list[idx] = Object.assign({}, list[idx], rec);
  else list.push(rec);
  writeCalls(list);
}

function atomicWriteJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1));
  fs.renameSync(tmp, file);
}

function recordInboundSms(params) {
  let list = [];
  try {
    const raw = JSON.parse(fs.readFileSync(INBOX_FILE, 'utf8'));
    list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.sms) ? raw.sms : []);
  } catch (e) {}
  const rec = {
    sid: String(params.MessageSid || params.SmsSid || ''),
    from: String(params.From || ''),
    to: String(params.To || ''),
    body: String(params.Body || '').slice(0, 1000),
    at: new Date().toISOString()
  };
  if (rec.sid && list.some(function (x) { return x.sid === rec.sid; })) return rec;
  list.push(rec);
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const tmp = INBOX_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(list.slice(-200), null, 2));
    fs.renameSync(tmp, INBOX_FILE);
  } catch (e) {}
  notify(['Text to Twilio number from ' + (rec.from || 'unknown') + ': ' + rec.body]);
  return rec;
}

function readInbox() {
  try {
    const raw = JSON.parse(fs.readFileSync(INBOX_FILE, 'utf8'));
    return Array.isArray(raw) ? raw : (raw && Array.isArray(raw.sms) ? raw.sms : []);
  } catch (e) { return []; }
}

/* Store an inbound SMS to the Twilio number (verification codes, test texts)
 * in state/voice_inbox.json and relay it to Telegram. */
async function notify(lines) {
  if (!TG_TOKEN || !TG_CHATS.length || !lines.length) return;
  const text = 'NIIS phone agent:\n' + lines.slice(0, 10).join('\n');
  for (let i = 0; i < TG_CHATS.length; i++) {
    try {
      await fetch('https://api.telegram.org/bot' + TG_TOKEN + '/sendMessage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: TG_CHATS[i], text: text.slice(0, 4000) })
      });
    } catch (e) {}
  }
}

/* ---------- Google Voice SMS outbox (sent by the reply job) ---------- */

function digitsOf(p) {
  let d = String(p || '').replace(/\D/g, '');
  if (d.length === 11 && d.charAt(0) === '1') d = d.slice(1);
  return d.length === 10 ? d : '';
}

function writeOutbox(item) {
  if (!smsLinkEnabled()) return false;
  const d = digitsOf(item.to);
  if (!d) return false;
  try {
    const dir = path.join(STATE_DIR, 'voice_outbox');
    const id = Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex');
    const file = path.join(dir, id + '.json');
    atomicWriteJson(file, Object.assign({
      id: id, to: d, createdAt: new Date().toISOString(), attempts: 0
    }, item, { to: d }));
    return true;
  } catch (e) { return false; }
}

function queueGvSms(to, body) {
  return writeOutbox({ kind: 'sms', to: to, body: String(body || '').slice(0, 800) });
}

function queueAutoPropose(to, address) {
  return writeOutbox({ kind: 'auto-propose', to: to, address: String(address || '').slice(0, 200) });
}

/* ---------- scheduler bridge (open slots / book) ---------- */

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

async function askBridge(payload, timeoutMs) {
  const id = Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex');
  const reqDir = path.join(STATE_DIR, 'voice_requests');
  const resDir = path.join(STATE_DIR, 'voice_responses');
  const reqFile = path.join(reqDir, id + '.json');
  const resFile = path.join(resDir, id + '.json');
  try {
    atomicWriteJson(reqFile, Object.assign({ id: id, createdAt: Date.now() }, payload));
  } catch (e) {
    return { ok: false, reason: 'bridge-write' };
  }
  const start = Date.now();
  const limit = timeoutMs || BRIDGE_WAIT_MS;
  while (Date.now() - start < limit) {
    try {
      const r = JSON.parse(fs.readFileSync(resFile, 'utf8'));
      if (r && r.id === id) {
        try { fs.unlinkSync(resFile); } catch (e) {}
        return r;
      }
    } catch (e) {}
    await sleep(150);
  }
  try { fs.unlinkSync(reqFile); } catch (e) {}
  /* If the reply landed in the same instant as the timeout, clean it up too. */
  try { fs.unlinkSync(resFile); } catch (e) {}
  return { ok: false, reason: 'timeout' };
}

/* ---------- Eastern time + speech parsing ---------- */

const ET_TZ = 'America/New_York';
const DOW_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTH_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];
const MONTH_IDX = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12
};

function etParts(ms) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: ET_TZ, year: 'numeric', month: 'numeric', day: 'numeric',
    weekday: 'short', hour: 'numeric', minute: 'numeric', hourCycle: 'h23'
  });
  const p = {};
  dtf.formatToParts(new Date(ms)).forEach(function (x) { p[x.type] = x.value; });
  const dows = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return {
    y: Number(p.year), m: Number(p.month), d: Number(p.day),
    dow: dows.indexOf(p.weekday), hh: Number(p.hour) % 24, mi: Number(p.minute)
  };
}

function etOffsetAt(ms) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: ET_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  });
  const p = {};
  dtf.formatToParts(new Date(ms)).forEach(function (x) { p[x.type] = x.value; });
  const asUTC = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day),
    Number(p.hour) % 24, Number(p.minute), Number(p.second));
  return asUTC - Math.floor(ms / 1000) * 1000;
}

function etToMs(y, m, d, hh, mi) {
  const guess = Date.UTC(y, m - 1, d, hh || 0, mi || 0);
  let off = etOffsetAt(guess);
  let ms = guess - off;
  off = etOffsetAt(ms);
  ms = guess - off;
  return ms;
}

function addDaysYmd(y, m, d, delta) {
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

function pad2(n) { return String(n).padStart(2, '0'); }

function ordinalSuffix(n) {
  const t = n % 100;
  if (t >= 11 && t <= 13) return n + 'th';
  if (n % 10 === 1) return n + 'st';
  if (n % 10 === 2) return n + 'nd';
  if (n % 10 === 3) return n + 'rd';
  return n + 'th';
}

function spokenTime(ms) {
  const c = etParts(ms);
  const h12 = c.hh % 12 === 0 ? 12 : c.hh % 12;
  return h12 + (c.mi ? ':' + pad2(c.mi) : '') + ' ' + (c.hh < 12 ? 'AM' : 'PM');
}

function spokenDay(ms) {
  const c = etParts(ms);
  const now = etParts(Date.now());
  return DOW_LONG[c.dow] + ', ' + MONTH_LONG[c.m - 1] + ' ' + ordinalSuffix(c.d) +
    (c.y !== now.y ? ', ' + c.y : '');
}

function spokenSlot(ms) {
  return spokenDay(ms) + ' at ' + spokenTime(ms);
}

function joinList(parts) {
  if (!parts.length) return '';
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return parts[0] + ', or ' + parts[1];
  return parts.slice(0, -1).join(', ') + ', or ' + parts[parts.length - 1];
}

function spokenList(slots) {
  return joinList((slots || []).map(spokenSlot));
}

/* Parse a caller's availability utterance into a calendar window + time
 * preference that the reply job uses with the real Tue/Thu + travel rules. */
function parseWhen(said, nowMs) {
  const now = etParts(nowMs);
  const s = ' ' + String(said || '').toLowerCase().replace(/[.,!?;]/g, ' ') + ' ';
  let day = null;
  let hasDay = false;
  let rangeStart = null, rangeEnd = null;

  if (/\btoday\b|\btonight\b/.test(s)) {
    day = { y: now.y, m: now.m, d: now.d }; hasDay = true;
  }
  if (!day && /\btomorrow\b/.test(s)) {
    day = addDaysYmd(now.y, now.m, now.d, 1); hasDay = true;
  }
  if (!day) {
    const dw = s.match(/\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/);
    if (dw) {
      const target = DOW_LONG.indexOf(dw[1].charAt(0).toUpperCase() + dw[1].slice(1));
      let delta = (target - now.dow + 7) % 7;
      if (delta === 0) delta = 7;
      day = addDaysYmd(now.y, now.m, now.d, delta);
      hasDay = true;
    }
  }
  if (!day) {
    const md = s.match(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?\b/);
    if (md) {
      const mm = MONTH_IDX[md[1]] || 0, dd = parseInt(md[2], 10);
      if (mm >= 1 && dd >= 1 && dd <= 31) {
        let yy = now.y;
        const cand = etToMs(yy, mm, dd, 12, 0);
        if (cand < nowMs - 12 * 3600000) yy++;
        day = { y: yy, m: mm, d: dd }; hasDay = true;
      }
    }
  }
  if (!day) {
    const numd = s.match(/\b(\d{1,2})[\/-](\d{1,2})(?:[\/-](\d{2,4}))?\b/);
    if (numd) {
      const nm = parseInt(numd[1], 10), nd = parseInt(numd[2], 10);
      if (nm >= 1 && nm <= 12 && nd >= 1 && nd <= 31) {
        let ny = numd[3] ? parseInt(numd[3], 10) : now.y;
        if (ny < 100) ny += 2000;
        const nc = etToMs(ny, nm, nd, 12, 0);
        if (!numd[3] && nc < nowMs - 12 * 3600000) ny++;
        day = { y: ny, m: nm, d: nd }; hasDay = true;
      }
    }
  }
  if (!day) {
    const dom = s.match(/\b(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)\b/);
    if (dom) {
      const dnum = parseInt(dom[1], 10);
      if (dnum >= 1 && dnum <= 31) {
        let y2 = now.y, m2 = now.m;
        if (dnum < now.d) { m2++; if (m2 > 12) { m2 = 1; y2++; } }
        day = { y: y2, m: m2, d: dnum }; hasDay = true;
      }
    }
  }
  if (!day && /\bnext week\b/.test(s)) {
    let toMon = ((1 - now.dow) + 7) % 7;
    if (toMon === 0) toMon = 7;
    rangeStart = addDaysYmd(now.y, now.m, now.d, toMon);
    rangeEnd = addDaysYmd(rangeStart.y, rangeStart.m, rangeStart.d, 6);
    hasDay = true;
  }

  let timeWindow = null;
  if (/\bmorning\b/.test(s)) timeWindow = { fromMin: 9 * 60, toMin: 12 * 60 - 1 };
  else if (/\bafternoon\b/.test(s)) timeWindow = { fromMin: 12 * 60, toMin: 17 * 60 - 1 };
  else if (/\b(noon|midday)\b/.test(s)) timeWindow = { fromMin: 12 * 60, toMin: 12 * 60 + 59 };
  else if (/\b(end of (the )?day|late afternoon|evening)\b/.test(s)) timeWindow = { fromMin: 15 * 60, toMin: 17 * 60 - 1 };

  let clock = null;
  const t1 = s.match(/\b(\d{1,2})(?::(\d{2}))?\s*(a\.?\s?m\.?|p\.?\s?m\.?)\b/);
  if (t1) {
    const h1 = parseInt(t1[1], 10) % 12;
    clock = { hours: [h1 + (/^p/i.test(t1[3]) ? 12 : 0)], mi: t1[2] ? parseInt(t1[2], 10) : 0 };
  }
  if (!clock) {
    const t2 = s.match(/\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?:\s+(thirty|fifteen|forty[ -]?five))?\s*(a\.?\s?m\.?|p\.?\s?m\.?)\b/);
    if (t2) {
      const wmap = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
      const h2 = wmap[t2[1]] % 12;
      const m2v = t2[2] === 'thirty' ? 30 : t2[2] === 'fifteen' ? 15 : t2[2] === 'forty-five' || t2[2] === 'forty five' ? 45 : 0;
      clock = { hours: [h2 + (/^p/i.test(t2[3]) ? 12 : 0)], mi: m2v };
    }
  }
  if (!clock) {
    const t4 = s.match(/\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?::(\d{2}))?(?:\s+(thirty|fifteen|forty[ -]?five))?\s+(?:in the\s+)?(morning|afternoon|evening)\b/);
    if (t4) {
      const words = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
      let h4 = /^\d+$/.test(t4[1]) ? parseInt(t4[1], 10) : (words[t4[1]] || 0);
      const part = t4[4];
      let mi4 = t4[2] ? parseInt(t4[2], 10) : 0;
      if (t4[3]) mi4 = t4[3] === 'thirty' ? 30 : t4[3] === 'fifteen' ? 15 : 45;
      if (part === 'morning') h4 = h4 % 12;
      else if (h4 < 12) h4 += 12;
      clock = { hours: [h4], mi: mi4 };
    }
  }
  if (!clock) {
    const t3 = s.match(/\bat\s+(\d{1,2})(?::(\d{2}))?\s*(o'?clock)?\b/);
    if (t3) {
      const h3 = parseInt(t3[1], 10);
      const mi3 = t3[2] ? parseInt(t3[2], 10) : 0;
      const hrs = (h3 >= 8 && h3 <= 11) ? [h3] : (h3 >= 1 && h3 <= 7 ? [h3 + 12, h3] : [h3]);
      clock = { hours: hrs, mi: mi3 };
    }
  }

  let prefer = null;
  if (clock) prefer = { hours: clock.hours, min: clock.mi };
  else if (timeWindow) prefer = { fromMin: timeWindow.fromMin, toMin: timeWindow.toMin };

  let fromMs, toMs;
  if (day) {
    fromMs = etToMs(day.y, day.m, day.d, 0, 0);
    toMs = etToMs(day.y, day.m, day.d, 23, 59);
  } else if (rangeStart) {
    fromMs = etToMs(rangeStart.y, rangeStart.m, rangeStart.d, 0, 0);
    toMs = etToMs(rangeEnd.y, rangeEnd.m, rangeEnd.d, 23, 59);
  } else {
    fromMs = nowMs;
    toMs = nowMs + 14 * 86400000; /* appointments at most 14 days ahead */
  }
  const exactTime = (clock && clock.hours && clock.hours.length === 1)
    ? { hh: clock.hours[0], mi: clock.mi || 0 } : null;
  return {
    fromMs: fromMs, toMs: toMs, prefer: prefer,
    day: hasDay && day ? day : null,
    rangeStart: rangeStart, rangeEnd: rangeEnd,
    exactTime: (hasDay && exactTime) ? exactTime : null,
    hasSignal: !!(hasDay || prefer)
  };
}

/* Pick one of the offered slots from what the caller said. Also recognizes a
 * specific valid day+time the caller names instead of the offered list. */
function parsePick(said, slots, nowMs) {
  const s = ' ' + String(said || '').toLowerCase().replace(/[.,!?;]/g, ' ') + ' ';
  const n = (slots || []).length;
  if (!n) return { index: -1 };
  let idx = -1;
  if (/\b(first|1st|number\s*1|option\s*1|number one|option one)\b/.test(s) || /^\s*(one|1)\s*$/.test(s)) idx = 0;
  else if (/\b(second|2nd|number\s*2|option\s*2|number two|option two)\b/.test(s) || /^\s*(two|2)\s*$/.test(s)) idx = Math.min(1, n - 1);
  else if (/\b(third|3rd|number\s*3|option\s*3|number three|option three)\b/.test(s) || /^\s*(three|3)\s*$/.test(s)) idx = Math.min(2, n - 1);
  else if (/\b(last one|the last|last option)\b/.test(s)) idx = n - 1;

  const when = parseWhen(said, nowMs);
  if (idx >= 0) return { index: idx, when: when };

  function slotMatch(slot, w) {
    const c = etParts(slot);
    if (w.day) {
      if (c.y !== w.day.y || c.m !== w.day.m || c.d !== w.day.d) return false;
    }
    if (w.exactTime) {
      if (c.hh !== w.exactTime.hh || c.mi !== w.exactTime.mi) return false;
    }
    if (!w.exactTime && w.prefer) {
      const mins = c.hh * 60 + c.mi;
      if (w.prefer.fromMin != null && mins < w.prefer.fromMin) return false;
      if (w.prefer.toMin != null && mins > w.prefer.toMin) return false;
      if (w.prefer.hours && w.prefer.hours.indexOf(c.hh) < 0) return false;
    }
    return true;
  }
  if (when.hasSignal) {
    const matched = [];
    for (let i = 0; i < n; i++) if (slotMatch(slots[i], when)) matched.push(i);
    if (matched.length === 1) return { index: matched[0], when: when };
    if (matched.length > 1 && when.day) return { index: matched[0], when: when };
    const directMs = (when.day && when.exactTime)
      ? etToMs(when.day.y, when.day.m, when.day.d, when.exactTime.hh, when.exactTime.mi) : 0;
    if (directMs) return { index: -1, when: when, directMs: directMs };
    if (matched.length > 1) return { index: -1, when: when, ambiguous: true };
  }

  const tm = s.match(/\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?\b/);
  if (tm) {
    const h = parseInt(tm[1], 10);
    const mi = tm[2] ? parseInt(tm[2], 10) : 0;
    const ampm = tm[3] ? (/^p/i.test(tm[3]) ? 'pm' : 'am') : '';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    for (let j = 0; j < n; j++) {
      const cc = etParts(slots[j]);
      const ch12 = cc.hh % 12 === 0 ? 12 : cc.hh % 12;
      if (ch12 === h12 && cc.mi === mi) {
        if (!ampm || (ampm === 'pm' ? cc.hh >= 12 : cc.hh < 12)) return { index: j, when: when };
      }
    }
  }
  return { index: -1, when: when, directMs: 0 };
}

/* ---------- conversation ---------- */

function newCall(sid, from, extra) {
  calls[sid] = Object.assign({
    sid: sid, from: from || '', direction: '', to: '', stage: 'address', attempts: 0, turn: 0,
    transcript: [], intent: '', address: '', availability: '',
    slots: [], chosenMs: 0, booking: null, smsQueued: false,
    startedAt: new Date().toISOString()
  }, extra || {});
  return calls[sid];
}

function greeting(kind) {
  let prompt;
  if (kind === 'callback') {
    prompt = 'Hi, this is the Leavitt United Property Inspections scheduling line returning your call about the voicemail you left. Matt is not available right now, but I can schedule your property inspection.';
  } else if (kind === 'manual') {
    prompt = 'Hi, this is the Leavitt United Property Inspections scheduling line calling about your property inspection. I can help schedule it right now.';
  } else {
    prompt = 'Hi, you have reached the Leavitt United Property Inspections scheduling line. Matt is not available right now, but I can schedule your property inspection.';
  }
  return '<Response>' + gather('/voice/step',
    prompt,
    'What is the property address, including the city?',
    'street, road, avenue, drive, lane, court, Ohio, Akron, Cleveland') + '</Response>';
}

function record(state, stage, said) {
  state.transcript.push({ stage: stage, said: String(said || '').slice(0, 300), at: new Date().toISOString() });
  state.turn += 1;
}

function finish(res, state, text, extra) {
  sendXml(res, '<Response>' + say(text) + '<Hangup/></Response>');
  finalize(state, extra || {});
}

function finalize(state, extra) {
  if (!state || state.finalized) return;
  state.finalized = true;
  const rec = Object.assign({
    sid: state.sid,
    from: state.from,
    direction: state.direction || '',
    to: state.to || '',
    at: state.startedAt,
    endedAt: new Date().toISOString(),
    stage: state.stage,
    intent: state.intent,
    address: state.address,
    availability: state.availability,
    transcript: state.transcript,
    slots: state.slots || [],
    chosenMs: state.chosenMs || 0,
    booking: state.booking || null,
    orderId: state.booking ? state.booking.orderId : '',
    eventId: state.booking ? state.booking.eventId : '',
    smsQueued: !!state.smsQueued,
    smsSent: !!state.smsQueued
  }, extra || {});
  upsertCall(rec);
  const lines = [rec.direction === 'outbound-callback'
    ? 'Outbound callback to ' + (state.from || rec.to || 'unknown')
    : rec.direction === 'outbound-manual'
      ? 'Outbound call to ' + (state.from || rec.to || 'unknown')
      : 'Call from ' + (state.from || 'unknown')];
  if (rec.outcome) lines.push('Outcome: ' + rec.outcome);
  if (state.intent) lines.push('Intent: ' + state.intent);
  if (state.address) lines.push('Address: ' + state.address);
  if (state.availability) lines.push('Availability: ' + state.availability);
  if (rec.booking && rec.booking.startMs) {
    lines.push('Booked: ' + spokenSlot(rec.booking.startMs) + (rec.orderId ? ' (order ' + rec.orderId + ')' : ''));
  }
  if (rec.smsQueued) lines.push('SMS queued from Google Voice.');
  lines.push('Call SID: ' + state.sid);
  notify(lines);
  delete calls[state.sid];
}

/* Very small keyword intent layer. Free-form speech is noisy, so treat these
 * as hints rather than hard routing. */
function intentOf(said) {
  const s = ' ' + String(said || '').toLowerCase() + ' ';
  if (/\bcancel/.test(s)) return 'cancel';
  if (/\breschedul|change (the )?(time|date|appointment)|move (my|the) appointment/.test(s)) return 'reschedule';
  if (/\bconfirm|already (scheduled|booked)|on the calendar/.test(s)) return 'confirm';
  if (/\b(speak|talk) (to|with) (a|the) (person|human|someone|matt)|call me back|callback/.test(s)) return 'callback';
  if (/\b(email|e-mail)\b/.test(s)) return 'email';
  return '';
}

function reask(res, state) {
  let p = 'Sorry, I did not catch that. Which of those times works best?';
  let hints = '';
  if (state.stage === 'address') {
    p = 'Sorry, I did not catch that. What is the property address, including the city?';
    hints = 'street, road, avenue, drive, lane, court, Ohio, Akron, Cleveland';
  } else if (state.stage === 'when') {
    p = 'Sorry, I did not catch that. What day and time works best for you? Inspections are on Tuesdays and Thursdays, between nine and five.';
    hints = 'Tuesday, Thursday, morning, afternoon, next week';
  }
  return sendXml(res, '<Response>' + gather('/voice/step', p, null, hints) + '</Response>');
}

async function fallbackPropose(res, state, reason) {
  const queued = smsLinkEnabled() ? queueAutoPropose(state.from, state.address) : false;
  state.smsQueued = queued;
  const msg = queued
    ? 'I am having trouble with the calendar right now. I will send you a text with a few times to choose from. Thanks for calling.'
    : 'I am having trouble with the calendar right now. Matt will follow up with you. Thanks for calling.';
  return finish(res, state, msg, { outcome: 'fallback-sms', reason: reason || '' });
}

async function handleStep(res, state, params) {
  const said = String(params.SpeechResult || '').trim();
  const confidence = Number(params.Confidence || 0);
  record(state, state.stage, said);

  if (!said) {
    state.attempts += 1;
    if (state.attempts >= 3) return await fallbackPropose(res, state, 'no-input');
    return reask(res, state);
  }

  const intent = intentOf(said);
  if (intent && intent !== 'email') {
    if (intent === 'cancel') {
      state.intent = intent;
      return finish(res, state, 'I am sorry to hear that. I will let Matt know you want to cancel and he will follow up. Goodbye.', { outcome: 'cancel' });
    }
    if (intent === 'reschedule') {
      state.intent = intent;
      return finish(res, state, 'To move an existing appointment, I will have Matt follow up with you. You can also reply to our text message. Goodbye.', { outcome: 'reschedule' });
    }
    if (intent === 'callback') {
      state.intent = intent;
      return finish(res, state, 'No problem. Matt will call you back. Goodbye.', { outcome: 'callback' });
    }
    if (intent === 'confirm' && state.stage !== 'pick') {
      state.intent = intent;
      return finish(res, state, 'Great, your appointment is on the calendar. We will text you a reminder before the visit. Goodbye.', { outcome: 'confirmed' });
    }
  }

  if (state.stage === 'address') {
    state.address = said.slice(0, 200);
    state.stage = 'when';
    state.attempts = 0;
    return sendXml(res, '<Response>' + gather('/voice/step',
      'Got it. What day and time works best for you? Inspections are on Tuesdays and Thursdays, between nine and five.',
      null, 'Tuesday, Thursday, morning, afternoon, next week') + '</Response>');
  }

  if (state.stage === 'when') {
    state.availability = said.slice(0, 200);
    const when = parseWhen(said, Date.now());
    const resp = await askBridge({
      kind: 'slots',
      phone: state.from,
      address: state.address,
      fromMs: when.fromMs,
      toMs: when.toMs,
      prefer: when.prefer,
      availability: said.slice(0, 200)
    }, BRIDGE_WAIT_MS);
    if (!resp || !resp.ok) return await fallbackPropose(res, state, (resp && resp.reason) || 'bridge-error');
    if (resp.matched === false) {
      const queued = smsLinkEnabled() ? queueGvSms(state.from,
        'Thanks for calling the Leavitt United Property Inspections scheduling line about ' + (state.address || 'your property') +
        '. Matt will follow up shortly to help schedule your inspection.') : false;
      state.smsQueued = queued;
      return finish(res, state, 'I could not find a scheduling order for that address, so Matt will follow up with you. Thanks for calling.', { outcome: 'no-order' });
    }
    const slots = Array.isArray(resp.slots) ? resp.slots.map(Number).filter(function (x) { return x > 0; }) : [];
    if (!slots.length) return await fallbackPropose(res, state, 'no-slots');
    state.slots = slots.slice(0, 3);
    state.stage = 'pick';
    state.attempts = 0;
    const intro = resp.fallback
      ? 'That exact time is not open, but I can do '
      : 'I can do ';
    return sendXml(res, '<Response>' + gather('/voice/step',
      intro + spokenList(state.slots) + '. Which one works best? You can say the day and time, or say one, two, or three.') + '</Response>');
  }

  if (state.stage === 'pick') {
    const pick = parsePick(said, state.slots, Date.now());
    let chosenMs = 0;
    if (pick.index >= 0) chosenMs = state.slots[pick.index];
    else if (pick.directMs) chosenMs = pick.directMs;
    if (!chosenMs) {
      state.attempts += 1;
      if (state.attempts >= 3) return await fallbackPropose(res, state, 'bad-pick');
      const prompt = pick.ambiguous
        ? 'I have more than one option at that time. Please say the day as well, or say one, two, or three.'
        : 'Sorry, I did not catch which one. I have ' + spokenList(state.slots) + '. Which works best?';
      return sendXml(res, '<Response>' + gather('/voice/step', prompt) + '</Response>');
    }
    state.chosenMs = chosenMs;
    const bk = await askBridge({
      kind: 'book',
      phone: state.from,
      address: state.address,
      startMs: chosenMs,
      availability: state.availability || ''
    }, BRIDGE_WAIT_MS);
    if (bk && bk.ok) {
      const bookedMs = Number(bk.startMs) || chosenMs;
      state.booking = { orderId: bk.orderId || '', eventId: bk.eventId || '', startMs: bookedMs, confirmText: bk.confirmText || '' };
      const queued = (smsLinkEnabled() && bk.confirmText && state.from) ? queueGvSms(state.from, bk.confirmText) : false;
      state.smsQueued = queued;
      return finish(res, state,
        'You are all set for ' + spokenSlot(bookedMs) + ' at ' + (bk.address || state.address) + '. ' +
        (queued ? 'I am sending your confirmation text now. ' : '') + 'Thanks for calling!',
        { outcome: 'booked', booking: state.booking, orderId: state.booking.orderId, eventId: state.booking.eventId, confidence: confidence });
    }
    const reason = (bk && bk.reason) || 'error';
    if (reason === 'no-order') {
      const queued = smsLinkEnabled() ? queueGvSms(state.from,
        'Thanks for calling the Leavitt United Property Inspections scheduling line about ' + (state.address || 'your property') +
        '. Matt will follow up shortly to help schedule your inspection.') : false;
      state.smsQueued = queued;
      return finish(res, state, 'I could not find your scheduling order, so Matt will follow up with you. Thanks for calling.', { outcome: 'no-order' });
    }
    if (reason === 'already-booked') {
      const existingMs = Number(bk.startMs) || 0;
      return finish(res, state,
        'It looks like you already have an appointment' + (existingMs ? ' for ' + spokenSlot(existingMs) : '') +
        ' on the calendar. To change it, reply to our text message or Matt will follow up. Goodbye.',
        { outcome: 'already-booked' });
    }
    if (reason === 'paused' || reason === 'expired' || reason === 'calendar-unavailable' || reason === 'error' || reason === 'timeout') {
      return await fallbackPropose(res, state, reason);
    }
    /* Slot conflict / invalid time / travel conflict: ask for another time. */
    state.stage = 'when';
    state.slots = [];
    state.attempts += 1;
    if (state.attempts >= 4) return await fallbackPropose(res, state, 'rebook-failed');
    return sendXml(res, '<Response>' + gather('/voice/step',
      'Sorry, that time just became unavailable. What other day or time works best for you? Inspections are on Tuesdays and Thursdays, between nine and five.',
      null, 'Tuesday, Thursday, morning, afternoon') + '</Response>');
  }

  return finish(res, state, 'Thanks for calling. Goodbye.', { outcome: 'done' });
}

async function handle(req, res, url) {
  const route = url.pathname;
  if (route !== '/voice/incoming' && route !== '/voice/fallback' &&
      route !== '/voice/callback' && route !== '/voice/manual' &&
      route !== '/voice/step' && route !== '/voice/status' &&
      route !== '/voice/sms') {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
    return;
  }
  const params = await readForm(req);
  if (!validSignature(req, req.url, params)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Invalid signature');
    return;
  }

  const sid = String(params.CallSid || '');
  const from = String(params.From || '');
  const to = String(params.To || '');

  if (route === '/voice/sms') {
    recordInboundSms(params);
    res.writeHead(204);
    res.end();
    return;
  }

  if (route === '/voice/status') {
    /* Status callbacks only annotate an answered call record. Answered inbound
     * calls are created by /voice/incoming (or /voice/fallback) and answered
     * outbound calls by /voice/callback or /voice/manual, so unknown SIDs
     * (busy / no-answer / canceled before answer) are ignored rather than
     * showing up as phantom calls on the dashboard. */
    if (sid) {
      const existing = readCalls().some(function (c) { return c.sid === sid; });
      if (existing) {
        upsertCall({ sid: sid, callStatus: String(params.CallStatus || ''), duration: String(params.CallDuration || '') });
      }
    }
    res.writeHead(204);
    res.end();
    return;
  }

  if (route === '/voice/incoming') {
    upsertCall({ sid: sid, from: from, to: to, direction: 'inbound', at: new Date().toISOString(), status: 'incoming' });
    const hr = humanRouting();
    if (hr.tryHuman) {
      sendXml(res, '<Response><Dial timeout="' + hr.timeout + '" action="/voice/fallback" method="POST">' +
        esc(hr.number) + '</Dial></Response>');
      return;
    }
    newCall(sid, from, { to: to, direction: 'inbound' });
    return sendXml(res, greeting());
  }

  if (route === '/voice/fallback') {
    const dialStatus = String(params.DialCallStatus || '');
    if (dialStatus === 'completed' || dialStatus === 'answered') {
      sendXml(res, '<Response><Hangup/></Response>');
      return;
    }
    newCall(sid, from, { to: to, direction: 'inbound' });
    return sendXml(res, greeting());
  }

  if (route === '/voice/callback') {
    /* Outbound callback placed by the reply job for a new Google Voice
     * voicemail: when the customer answers, connect them straight to the
     * agent (no human ring). For outbound calls Twilio's To is the customer. */
    const caller = to || from;
    const state = newCall(sid, caller, { to: caller, direction: 'outbound-callback' });
    upsertCall({ sid: sid, from: caller, to: caller, direction: 'outbound-callback', at: state.startedAt, status: 'outbound-callback' });
    return sendXml(res, greeting('callback'));
  }

  if (route === '/voice/manual') {
    /* Outbound call placed manually from the dashboard: when the person
     * answers, connect them straight to the agent (no human ring). */
    const caller = to || from;
    const state = newCall(sid, caller, { to: caller, direction: 'outbound-manual' });
    upsertCall({ sid: sid, from: caller, to: caller, direction: 'outbound-manual', at: state.startedAt, status: 'outbound-manual' });
    return sendXml(res, greeting('manual'));
  }

  /* /voice/step */
  let state = calls[sid];
  if (!state) state = newCall(sid, from);
  return await handleStep(res, state, params);
}

module.exports = {
  handle: handle, readCalls: readCalls, readInbox: readInbox, CALL_FILE: CALL_FILE, INBOX_FILE: INBOX_FILE,
  _test: {
    parseWhen: parseWhen, parsePick: parsePick, spokenSlot: spokenSlot,
    etParts: etParts, etToMs: etToMs, parseDirs: { requests: 'voice_requests', responses: 'voice_responses', outbox: 'voice_outbox' }
  }
};
