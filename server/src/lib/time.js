/**
 * Calendar-date helpers anchored to an IANA time zone.
 *
 * The container runs in UTC by default, so computing "today" with UTC methods
 * rolls the day over at 7 PM EST / 8 PM EDT and leaves sources like AdSense
 * and Search Console reporting $0 / Pending for "today" while showing today's
 * real numbers as "yesterday".
 */

/** Validate an IANA time zone name; return null if invalid or empty. */
function validTimeZone(candidate) {
  const value = String(candidate ?? '').trim();
  if (!value) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return value;
  } catch {
    return null;
  }
}

/**
 * Resolve the configured reporting time zone from the environment.
 * Precedence: TIMEZONE -> TZ -> UTC.
 */
export function resolveTimeZone(env = process.env) {
  return validTimeZone(env?.TIMEZONE) ?? validTimeZone(env?.TZ) ?? 'UTC';
}

/** Format `date` as an ISO `YYYY-MM-DD` calendar date in `timeZone`. */
export function localIsoDate(date = new Date(), timeZone = 'UTC') {
  const tz = validTimeZone(timeZone) ?? 'UTC';
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const year = parts.find((part) => part.type === 'year')?.value;
  const month = parts.find((part) => part.type === 'month')?.value;
  const day = parts.find((part) => part.type === 'day')?.value;
  return `${year}-${month}-${day}`;
}

/** Shift an ISO `YYYY-MM-DD` calendar date by `offsetDays` (DST-safe). */
export function shiftIsoDate(iso, offsetDays) {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
}

/** Inclusive trailing window of `days` calendar days ending today in `timeZone`. */
export function trailingPeriod(days, now = new Date(), timeZone = 'UTC') {
  const endDate = localIsoDate(now, timeZone);
  const startDate = shiftIsoDate(endDate, -(days - 1));
  return { startDate, endDate };
}

/** First calendar day (`YYYY-MM-01`) of `date`'s month in `timeZone`. */
export function monthStartIso(date = new Date(), timeZone = 'UTC') {
  return `${localIsoDate(date, timeZone).slice(0, 7)}-01`;
}

/**
 * Return the UTC Date corresponding to local midnight (`00:00:00.000`) of
 * `isoDate` (`YYYY-MM-DD`) in `timeZone` (DST-safe).
 */
export function localMidnightUtc(isoDate, timeZone = 'UTC') {
  const tz = validTimeZone(timeZone) ?? 'UTC';
  const [year, month, day] = isoDate.split('-').map(Number);
  const target = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  if (tz === 'UTC') return new Date(target);

  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });

  let guess = target;
  for (let i = 0; i < 2; i += 1) {
    const parts = fmt.formatToParts(new Date(guess));
    const p = (type) => Number(parts.find((part) => part.type === type)?.value);
    const asUtc = Date.UTC(p('year'), p('month') - 1, p('day'), p('hour'), p('minute'), p('second'));
    const diff = asUtc - target;
    if (diff === 0) break;
    guess -= diff;
  }
  return new Date(guess);
}

/**
 * Inclusive UTC ISO `[since, until]` bounds covering local calendar days
 * `startIsoDate` through `endIsoDate` in `timeZone`.
 */
export function localRangeUtc(startIsoDate, endIsoDate, timeZone = 'UTC') {
  const since = localMidnightUtc(startIsoDate, timeZone).toISOString();
  const nextMidnight = localMidnightUtc(shiftIsoDate(endIsoDate, 1), timeZone);
  const until = new Date(nextMidnight.getTime() - 1).toISOString();
  return { since, until };
}
