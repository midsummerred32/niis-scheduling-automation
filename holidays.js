/* US holiday calendar for the NIIS automation.
 *
 * Returns a descriptive name when the Eastern-time calendar date is a holiday
 * or office-closure day, otherwise an empty string. The scheduler and the web
 * dashboard both use this so no automated texts, emails, voicemails, or
 * outbound calls go out on these days.
 *
 * Includes the 11 US federal holidays (with weekend observance on Fri/Mon) plus
 * common office closures: Christmas Eve, New Year's Eve, and the day after
 * Thanksgiving. Weekends are already skipped by the scheduler.
 */
function pad2(n) { return n < 10 ? '0' + n : String(n); }

function ymd(dt) {
  return dt.getUTCFullYear() + '-' + pad2(dt.getUTCMonth() + 1) + '-' + pad2(dt.getUTCDate());
}

function fixedObserved(year, month, day) {
  const dt = new Date(Date.UTC(year, month - 1, day));
  const dow = dt.getUTCDay();
  if (dow === 6) dt.setUTCDate(dt.getUTCDate() - 1);      /* Saturday -> Friday */
  else if (dow === 0) dt.setUTCDate(dt.getUTCDate() + 1); /* Sunday -> Monday */
  return ymd(dt);
}

function nthWeekday(year, month, weekday, n) {
  /* weekday: 0=Sun ... 6=Sat; n: 1-based occurrence */
  const first = new Date(Date.UTC(year, month - 1, 1));
  const delta = (weekday - first.getUTCDay() + 7) % 7;
  return new Date(Date.UTC(year, month - 1, 1 + delta + (n - 1) * 7));
}

function lastWeekday(year, month, weekday) {
  const last = new Date(Date.UTC(year, month, 0));
  const delta = (last.getUTCDay() - weekday + 7) % 7;
  last.setUTCDate(last.getUTCDate() - delta);
  return last;
}

function holidayName(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || '').trim());
  if (!m) return '';
  const y = Number(m[1]);
  const key = m[0];

  /* New Year's Day (current year + Dec 31 observation of next year's Jan 1) */
  if (key === fixedObserved(y, 1, 1)) return "New Year's Day";
  if (key === fixedObserved(y + 1, 1, 1)) return "New Year's Day (observed)";

  /* Floating federal holidays */
  if (key === ymd(nthWeekday(y, 1, 1, 3))) return 'Martin Luther King Jr. Day';
  if (key === ymd(nthWeekday(y, 2, 1, 3))) return "Presidents' Day";
  if (key === ymd(lastWeekday(y, 5, 1))) return 'Memorial Day';
  if (key === fixedObserved(y, 6, 19)) return 'Juneteenth';
  if (key === fixedObserved(y, 7, 4)) return 'Independence Day';
  if (key === ymd(nthWeekday(y, 9, 1, 1))) return 'Labor Day';
  if (key === ymd(nthWeekday(y, 10, 1, 2))) return 'Columbus Day';
  if (key === fixedObserved(y, 11, 11)) return 'Veterans Day';

  /* Thanksgiving + day after */
  const thanks = nthWeekday(y, 11, 4, 4);
  if (key === ymd(thanks)) return 'Thanksgiving Day';
  if (key === ymd(new Date(thanks.getTime() + 86400000))) return 'Day after Thanksgiving';

  /* Christmas (observed first, so a Fri Dec 24 observed Christmas reads right) */
  if (key === fixedObserved(y, 12, 25)) return 'Christmas Day';
  if (key === y + '-12-24') return 'Christmas Eve';

  /* New Year's Eve */
  if (key === y + '-12-31') return "New Year's Eve";

  return '';
}

module.exports = { holidayName };
