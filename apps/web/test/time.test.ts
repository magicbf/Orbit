import { describe, expect, it } from 'vitest';
import { dayKey, formatClock, formatDay, formatTime } from '../src/app/time';

// Local times, so the tests hold in any time zone. "Now" is Thursday 10 December 2026, 15:20.
const at = (y: number, m: number, d: number, h = 0, min = 0): number => new Date(y, m - 1, d, h, min).getTime();
const NOW = at(2026, 12, 10, 15, 20);

describe('formatTime', () => {
  it('today gives the time', () => {
    expect(formatTime(at(2026, 12, 10, 9, 5), NOW, 'en-GB')).toBe('09:05');
    expect(formatTime(at(2026, 12, 10, 15, 20), NOW, 'en-GB')).toBe('15:20');
  });

  it('yesterday gives "Yesterday"', () => {
    expect(formatTime(at(2026, 12, 9, 23, 59), NOW, 'en-GB')).toBe('Yesterday');
    expect(formatTime(at(2026, 12, 9, 0, 0), NOW, 'en-GB')).toBe('Yesterday');
  });

  it('this week gives the weekday', () => {
    expect(formatTime(at(2026, 12, 8, 12), NOW, 'en-GB')).toBe('Tue');
    expect(formatTime(at(2026, 12, 4, 12), NOW, 'en-GB')).toBe('Fri');
  });

  it('older gives the date, with the year when it is not this year', () => {
    expect(formatTime(at(2026, 12, 3, 12), NOW, 'en-GB')).toBe('3 Dec');
    expect(formatTime(at(2026, 1, 15, 12), NOW, 'en-GB')).toBe('15 Jan');
    expect(formatTime(at(2025, 12, 31, 12), NOW, 'en-GB')).toBe('31 Dec 2025');
  });

  it('at midnight the day boundary is exact', () => {
    const midnight = at(2026, 12, 10, 0, 0);
    expect(formatTime(midnight, midnight, 'en-GB')).toBe('00:00');
    expect(formatTime(midnight - 60_000, midnight, 'en-GB')).toBe('Yesterday');
    expect(formatTime(at(2026, 12, 10, 0, 0), NOW, 'en-GB')).toBe('00:00');
    // A time a little in the future (clock skew) on the same day is still today.
    expect(formatTime(at(2026, 12, 10, 18, 0), NOW, 'en-GB')).toBe('18:00');
  });

  it('in another locale', () => {
    expect(formatTime(at(2026, 12, 10, 9, 5), NOW, 'de-DE')).toBe('09:05');
    expect(formatTime(at(2026, 12, 9, 9, 5), NOW, 'de-DE')).toBe('Gestern');
    expect(formatTime(at(2026, 12, 8, 9, 5), NOW, 'de-DE')).toBe('Di');
    expect(formatTime(at(2026, 12, 3, 9, 5), NOW, 'de-DE')).toBe('3. Dez.');
    // ICU may separate the day period with a narrow no-break space.
    expect(formatTime(at(2026, 12, 10, 9, 5), NOW, 'en-US').replace(/\u202f/g, ' ')).toBe('9:05 AM');
  });
});

describe('formatDay, formatClock and dayKey', () => {
  it('names today and yesterday, then the weekday, then the date', () => {
    expect(formatDay(at(2026, 12, 10, 1), NOW, 'en-GB')).toBe('Today');
    expect(formatDay(at(2026, 12, 9, 23), NOW, 'en-GB')).toBe('Yesterday');
    expect(formatDay(at(2026, 12, 7, 12), NOW, 'en-GB')).toBe('Monday');
    expect(formatDay(at(2026, 11, 2, 12), NOW, 'en-GB')).toBe('2 November');
    expect(formatDay(at(2025, 11, 2, 12), NOW, 'en-GB')).toBe('2 November 2025');
  });

  it('formats the time of day whatever the day, and keys a day by its local date', () => {
    expect(formatClock(at(2026, 12, 1, 18, 33), 'en-GB')).toBe('18:33');
    expect(dayKey(at(2026, 12, 10, 0, 1))).toBe(dayKey(at(2026, 12, 10, 23, 59)));
    expect(dayKey(at(2026, 12, 10, 23, 59))).not.toBe(dayKey(at(2026, 12, 11, 0, 1)));
  });
});
