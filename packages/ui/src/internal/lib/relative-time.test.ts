import { expect, test } from 'bun:test';
import { formatDistance, formatDistanceStrict } from 'date-fns';
import { agoLocale, relativeTime } from './relative-time';
const now = Date.UTC(2026, 0, 15, 12);
test('relative-time adapters preserve narrow, long, zero and invalid labels', () => {
  expect(relativeTime(now - 120000, 'en', now)).toBe('2m ago');
  expect(relativeTime(now - 120000, 'en', now, { style: 'long', zero: 'minute' })).toBe(
    '2 minutes ago',
  );
  expect(relativeTime(now - 1000, 'en', now)).toBe('just now');
  expect(relativeTime(now - 1000, 'en', now, { zero: 'minute' })).toBe('this minute');
  expect(relativeTime('invalid', 'en', now)).toBe('');
  expect(relativeTime('invalid', 'en', now, { empty: '—' })).toBe('—');
  expect(relativeTime(now + 1000, 'en', now, { zero: 'minute' })).toBe('in 1m');
});

test('relative-time adapters preserve future countdown direction and style', () => {
  expect(relativeTime(now + 300000, 'en', now)).toBe('in 5m');
  expect(relativeTime(now + 86400000, 'en', now)).toBe('in 1d');
  expect(relativeTime(now + 300000, 'en', now, { style: 'long' })).toBe('in 5 minutes');
});

test('agoLocale puts the same date-fns age into another language', () => {
  const SECOND = 1_000, MINUTE = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
  const strict = (age: number, locale: string) =>
    formatDistanceStrict(now - age, now, { addSuffix: true, locale: agoLocale(locale) });
  expect([0, 45 * SECOND, MINUTE, 23 * HOUR, DAY, 40 * DAY, 800 * DAY].map((age) => strict(age, 'de'))).toEqual([
    'jetzt', 'vor 45 Sekunden', 'vor 1 Minute', 'vor 23 Stunden', 'vor 1 Tag', 'vor 1 Monat', 'vor 2 Jahren',
  ]);
  expect(strict(-5 * MINUTE, 'de')).toBe('in 5 Minuten');
  expect(strict(40 * DAY, 'fr')).toBe('il y a 1 mois');
  expect(strict(40 * DAY, 'en-GB')).toBe('1 month ago');

  const loose = (age: number, locale: string) =>
    formatDistance(now - age, now, { addSuffix: true, locale: agoLocale(locale) });
  expect(loose(10 * SECOND, 'de')).toBe('jetzt');
  expect(loose(2 * HOUR, 'de')).toBe('vor 2 Stunden');
  expect(loose(500 * DAY, 'de')).toBe('vor 1 Jahr');
  expect(loose(2 * HOUR, 'en')).toBe('about 2 hours ago');
});
