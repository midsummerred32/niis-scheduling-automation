/* Inbound phone agent for the NIIS scheduling line.
 *
 * Google Voice forwards calls to a Twilio number. Twilio rings the human
 * (Matt) first; if nobody answers, these webhook endpoints run a small voice
 * agent using Twilio's built-in speech recognition (Gather input="speech")
 * and text-to-speech (<Say>). No extra STT/TTS vendor is required.
 *
 * Endpoints (served by web.js, mounted under /voice/* and exempt from the
 * dashboard's auth gate):
 *   POST /voice/incoming  - call arrives; try the human, else greet
 *   POST /voice/fallback  - human didn't answer; start the agent
 *   POST /voice/step      - one Gather result per turn
 *   POST /voice/status    - Twilio call status callback (logging only)
 *
 * Config (all optional; feature disables itself when unset):
 *   TWILIO_AUTH_TOKEN     - validates X-Twilio-Signature (recommended)
 *   TWILIO_ACCOUNT_SID    - only needed for the follow-up SMS
 *   VOICE_PUBLIC_URL      - e.g. https://calls.leavittunited.com (for signatures)
 *   VOICE_HUMAN_NUMBER    - e.g. +14407240536 (ring before the agent)
 *   VOICE_TRY_HUMAN       - 1 (default) | 0
 *   VOICE_HUMAN_TIMEOUT   - seconds to ring the human (default 15)
 *   VOICE_SMS_LINK        - 1 to text the caller a booking link after the call
 *   VOICE_TWILIO_NUMBER   - E.164 number the SMS is sent from
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const querystring = require('querystring');

const STATE_DIR = process.env.STATE_DIR || path.join(__dirname, 'state');
const CALL_FILE = path.join(STATE_DIR, 'voice_calls.json');
const MAX_CALLS = 300;

const AUTH_TOKEN = String(process.env.TWILIO_AUTH_TOKEN || '');
const ACCOUNT_SID = String(process.env.TWILIO_ACCOUNT_SID || '');
const PUBLIC_URL = String(process.env.VOICE_PUBLIC_URL || '').replace(/\/+$/, '');
const HUMAN_NUMBER = String(process.env.VOICE_HUMAN_NUMBER || '');
const TRY_HUMAN = String(process.env.VOICE_TRY_HUMAN || '1') !== '0' && !!HUMAN_NUMBER;
const HUMAN_TIMEOUT = Math.max(5, Number(process.env.VOICE_HUMAN_TIMEOUT || 15) || 15);
const SMS_LINK = String(process.env.VOICE_SMS_LINK || '0') === '1';
const TWILIO_NUMBER = String(process.env.VOICE_TWILIO_NUMBER || '');
const TG_TOKEN = String(process.env.TELEGRAM_TOKEN || '');
const TG_CHATS = String(process.env.TELEGRAM_CHATS || '')
  .split(/[\s,;]+/).map(function (s) { return s.trim(); }).filter(Boolean);

const LINKS = {
  summit: String(process.env.VOICE_LINK_SUMMIT || 'https://calendar.app.google/fWPmDgqDttaaTuAj6'),
  cuyahoga: String(process.env.VOICE_LINK_CUYAHOGA || 'https://calendar.app.google/7V2LSUk2AH3rGoiY9')
};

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

function gather(action, prompt, extra) {
  const attrs = [
    'input="speech"',
    'action="' + esc(action) + '"',
    'method="POST"',
    'language="en-US"',
    'speechTimeout="auto"',
    'timeout="6"',
    'actionOnEmptyResult="true"'
  ].join(' ');
  return '<Gather ' + attrs + '>' + say(prompt) + (extra ? say(extra) : '') + '</Gather>';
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

async function notify(lines) {
  if (!TG_TOKEN || !TG_CHATS.length || !lines.length) return;
  const text = 'NIIS phone agent:\n' + lines.slice(0, 8).join('\n');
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

async function sendSms(to, body) {
  if (!SMS_LINK || !ACCOUNT_SID || !AUTH_TOKEN || !TWILIO_NUMBER || !to) return false;
  try {
    const auth = Buffer.from(ACCOUNT_SID + ':' + AUTH_TOKEN).toString('base64');
    const form = new URLSearchParams({ To: to, From: TWILIO_NUMBER, Body: String(body).slice(0, 600) });
    const r = await fetch('https://api.twilio.com/2010-04-01/Accounts/' + encodeURIComponent(ACCOUNT_SID) + '/Messages.json', {
      method: 'POST',
      headers: { Authorization: 'Basic ' + auth, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: AbortSignal.timeout(10000)
    });
    return r.ok;
  } catch (e) { return false; }
}

function newCall(sid, from) {
  calls[sid] = {
    sid: sid, from: from || '', stage: 'greet', attempts: 0, turn: 0,
    transcript: [], intent: '', address: '', availability: '', startedAt: new Date().toISOString()
  };
  return calls[sid];
}

function greeting() {
  return '<Response>' + gather('/voice/step',
    'Hi, you have reached the National Inspection scheduling line. Matt is not available right now, but I can help schedule your property inspection.',
    'Is now a good time to talk? Please say yes or no.') + '</Response>';
}

function finish(res, state, text, extra) {
  const resp = '<Response>' + say(text) + '<Hangup/></Response>';
  sendXml(res, resp);
  if (state) finalize(state, extra || {});
}

function finalize(state, extra) {
  if (!state || state.finalized) return;
  state.finalized = true;
  const rec = Object.assign({
    sid: state.sid,
    from: state.from,
    at: state.startedAt,
    endedAt: new Date().toISOString(),
    stage: state.stage,
    intent: state.intent,
    address: state.address,
    availability: state.availability,
    transcript: state.transcript,
    smsSent: false
  }, extra || {});
  upsertCall(rec);
  const lines = ['Call from ' + (state.from || 'unknown')];
  if (state.intent) lines.push('Intent: ' + state.intent);
  if (state.address) lines.push('Address: ' + state.address);
  if (state.availability) lines.push('Availability: ' + state.availability);
  if (state.transcript.length) {
    const last = state.transcript[state.transcript.length - 1];
    lines.push('Last answer: ' + String(last.said || '').slice(0, 160));
  }
  lines.push('Call SID: ' + state.sid);
  notify(lines);
  delete calls[state.sid];
}

/* Very small keyword intent layer. Free-form speech is noisy, so treat these
 * as hints rather than hard routing. */
function intentOf(said) {
  const s = ' ' + String(said || '').toLowerCase() + ' ';
  if (/\bcancel/.test(s)) return 'cancel';
  if (/\breschedul|change (the )?(time|date|appointment)/.test(s)) return 'reschedule';
  if (/\bconfirm|already (scheduled|booked)|on the calendar/.test(s)) return 'confirm';
  if (/\b(speak|talk) (to|with) (a|the) (person|human|someone|matt)|call me back|callback/.test(s)) return 'callback';
  if (/\b(email|e-mail)\b/.test(s)) return 'email';
  return '';
}

function isYes(said) {
  return /\b(yes|yeah|yep|sure|okay|ok|correct|right|please do|go ahead|that works|fine)\b/i.test(String(said || ''));
}
function isNo(said) {
  return /\b(no|nope|not now|not really|can't|cannot|busy|bad time|later|not a good time)\b/i.test(String(said || ''));
}

function record(state, stage, said) {
  state.transcript.push({ stage: stage, said: String(said || '').slice(0, 300), at: new Date().toISOString() });
  state.turn += 1;
}

function handleStep(res, state, params) {
  const said = String(params.SpeechResult || '').trim();
  const confidence = Number(params.Confidence || 0);
  record(state, state.stage, said);

  if (!said) {
    state.attempts += 1;
    if (state.attempts >= 2) {
      return finish(res, state, 'Sorry, I did not catch that. We will send you a text with a booking link. Goodbye.',
        { outcome: 'no-input' });
    }
    if (state.stage === 'greet') return sendXml(res, '<Response>' + gather('/voice/step',
      'Sorry, I did not catch that. Is now a good time to talk? Please say yes or no.') + '</Response>');
    if (state.stage === 'address') return sendXml(res, '<Response>' + gather('/voice/step',
      'Sorry, I did not catch that. What is the property address, including the city?') + '</Response>');
    if (state.stage === 'when') return sendXml(res, '<Response>' + gather('/voice/step',
      'Sorry, I did not catch that. What day and time works best for you?') + '</Response>');
    return finish(res, state, 'Sorry, I did not catch that. We will follow up by text. Goodbye.', { outcome: 'no-input' });
  }

  const intent = intentOf(said);
  if (intent) state.intent = intent;

  if (state.stage === 'greet') {
    if (intent === 'cancel') {
      return finish(res, state, 'I am sorry to hear that. We will note that you want to cancel and someone will follow up. Goodbye.', { outcome: 'cancel' });
    }
    if (intent === 'confirm') {
      return finish(res, state, 'Great, your appointment is already on the calendar. We will text you a reminder. Goodbye.', { outcome: 'confirmed' });
    }
    if (isNo(said)) {
      return finish(res, state, 'No problem. We will send you a text so you can pick a time later. Goodbye.', { outcome: 'deferred' });
    }
    state.stage = 'address';
    return sendXml(res, '<Response>' + gather('/voice/step',
      'Great. What is the property address, including the city?') + '</Response>');
  }

  if (state.stage === 'address') {
    if (intent === 'callback') {
      return finish(res, state, 'No problem. We will have someone call you back. Goodbye.', { outcome: 'callback' });
    }
    state.address = said.slice(0, 200);
    state.stage = 'when';
    return sendXml(res, '<Response>' + gather('/voice/step',
      'Thank you. What day and time works best for you? Inspections are on Tuesdays and Thursdays, between nine and five.') + '</Response>');
  }

  if (state.stage === 'when') {
    state.availability = said.slice(0, 200);
    state.stage = 'text-ok';
    return sendXml(res, '<Response>' + gather('/voice/step',
      'Perfect. Can we text a booking link to this number? Please say yes or no.') + '</Response>');
  }

  if (state.stage === 'text-ok') {
    if (isNo(said)) {
      return finish(res, state, 'Okay. Someone will follow up with you. Thanks for calling. Goodbye.', { outcome: 'no-text' });
    }
    const body = 'Thanks for calling the National Inspection scheduling line. Pick a time here: ' +
      'Summit County: ' + LINKS.summit + ' | Cuyahoga County: ' + LINKS.cuyahoga +
      ' Reply to this text if you need help.';
    sendSms(state.from, body).then(function (ok) {
      upsertCall({ sid: state.sid, smsSent: !!ok });
    });
    return finish(res, state, 'Perfect. We are sending you a text with a booking link now. Thanks for calling. Goodbye.',
      { outcome: 'texted', confidence: confidence });
  }

  return finish(res, state, 'Thanks for calling. Goodbye.', { outcome: 'done' });
}

async function handle(req, res, url) {
  const route = url.pathname;
  if (route !== '/voice/incoming' && route !== '/voice/fallback' &&
      route !== '/voice/step' && route !== '/voice/status') {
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

  if (route === '/voice/status') {
    if (sid) upsertCall({ sid: sid, from: from, status: String(params.CallStatus || ''), duration: String(params.CallDuration || '') });
    res.writeHead(204);
    res.end();
    return;
  }

  if (route === '/voice/incoming') {
    upsertCall({ sid: sid, from: from, at: new Date().toISOString(), status: 'incoming' });
    if (TRY_HUMAN) {
      sendXml(res, '<Response><Dial timeout="' + HUMAN_TIMEOUT + '" action="/voice/fallback" method="POST">' +
        esc(HUMAN_NUMBER) + '</Dial></Response>');
      return;
    }
    newCall(sid, from);
    return sendXml(res, greeting());
  }

  if (route === '/voice/fallback') {
    const dialStatus = String(params.DialCallStatus || '');
    if (dialStatus === 'completed' || dialStatus === 'answered') {
      sendXml(res, '<Response><Hangup/></Response>');
      return;
    }
    newCall(sid, from);
    return sendXml(res, greeting());
  }

  /* /voice/step */
  let state = calls[sid];
  if (!state) state = newCall(sid, from);
  return handleStep(res, state, params);
}

module.exports = { handle: handle, readCalls: readCalls, CALL_FILE: CALL_FILE };
