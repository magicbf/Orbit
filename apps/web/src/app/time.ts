const DAY_MS = 86_400_000;

/** Days between the calendar dates of `at` and `now` in local time (0 = same day, 1 = yesterday). */
function daysBetween(at: number, now: number): number {
  const a = new Date(at);
  const n = new Date(now);
  // Midnight-to-midnight in UTC terms, so a daylight-saving change does not shift the count.
  const dayA = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate());
  const dayN = Date.UTC(n.getFullYear(), n.getMonth(), n.getDate());
  return Math.round((dayN - dayA) / DAY_MS);
}

function capitalise(s: string, locale: string | undefined): string {
  return s.length === 0 ? s : s.charAt(0).toLocaleUpperCase(locale) + s.slice(1);
}

/**
 * A message time for lists and bubbles: the time of day today (or later today), "Yesterday" (in the locale's
 * words), the short weekday for the five days before that, otherwise the date (with the year when it is not this
 * year's). `locale` defaults to the browser's.
 */
export function formatTime(at: number, now: number, locale?: string): string {
  const days = daysBetween(at, now);
  if (days === 0) {
    return new Intl.DateTimeFormat(locale, { timeStyle: 'short' }).format(at);
  }
  if (days === 1) {
    return capitalise(new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(-1, 'day'), locale);
  }
  if (days > 1 && days < 7) {
    return new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(at);
  }
  const sameYear = new Date(at).getFullYear() === new Date(now).getFullYear();
  return new Intl.DateTimeFormat(locale, sameYear ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' }).format(at);
}

/** The time of day of a message, as a bubble shows it under its day's separator. */
export function formatClock(at: number, locale?: string): string {
  return new Intl.DateTimeFormat(locale, { timeStyle: 'short' }).format(at);
}

/** A day separator: "Today", "Yesterday", the weekday for the five days before, otherwise the date (year when not this year's). */
export function formatDay(at: number, now: number, locale?: string): string {
  const days = daysBetween(at, now);
  if (days === 0) return capitalise(new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(0, 'day'), locale);
  if (days === 1) return capitalise(new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(-1, 'day'), locale);
  if (days > 1 && days < 7) return new Intl.DateTimeFormat(locale, { weekday: 'long' }).format(at);
  const sameYear = new Date(at).getFullYear() === new Date(now).getFullYear();
  return new Intl.DateTimeFormat(locale, sameYear ? { day: 'numeric', month: 'long' } : { day: 'numeric', month: 'long', year: 'numeric' }).format(at);
}

/** The calendar day of `at` in local time, as a sortable key: messages with the same key share a separator. */
export function dayKey(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}
