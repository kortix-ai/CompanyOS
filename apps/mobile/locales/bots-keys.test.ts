import { describe, expect, test } from 'bun:test';
import i18next from 'i18next';

import { SUPPORTED_LOCALES } from '@/lib/utils/locale-config';

// Kortix Bots on mobile (flag `kortix_bot`): the drawer's Bots section, the
// Bot chat open toast and the Needs you page resolve in every locale from its
// own bundle.

const NEEDS_YOU_KINDS = ['question', 'permission', 'approval', 'access', 'review', 'change_request', 'goal'];

const KEYS = [
  'bots.section',
  'bots.needsYouLabel',
  'bots.workingLabel',
  'bots.askLabel',
  'bots.openFailed',
  'bots.needsYou.title',
  'bots.needsYou.buttonLabel',
  'bots.needsYou.empty',
  'bots.needsYou.partial',
  'bots.needsYou.resolvedToday',
  'bots.needsYou.loadFailed',
  'bots.needsYou.tryAgain',
  'bots.needsYou.rowLabel',
  ...NEEDS_YOU_KINDS.map((kind) => `bots.needsYou.kind.${kind}`),
];

async function instanceFor(locale: string) {
  const i18n = i18next.createInstance();
  await i18n.init({
    resources: {
      en: { translation: require('./en.json') },
      [locale]: { translation: require(`./${locale}.json`) },
    },
    lng: locale,
    fallbackLng: false,
    compatibilityJSON: 'v4',
    interpolation: { escapeValue: false },
  });
  return i18n;
}

describe('Bots strings', () => {
  test('English reads as the drawer and the toast show it', async () => {
    const en = await instanceFor('en');
    expect(en.t('bots.section')).toBe('Bots');
    expect(en.t('bots.needsYouLabel', { name: 'Researcher', count: 1 })).toBe('Researcher, 1 item needs you');
    expect(en.t('bots.needsYouLabel', { name: 'Researcher', count: 3 })).toBe('Researcher, 3 items need you');
    expect(en.t('bots.openFailed', { name: 'Researcher' })).toBe("Couldn't open Researcher. Try again.");
  });

  test('English reads as the Needs you page shows it', async () => {
    const en = await instanceFor('en');
    expect(en.t('bots.needsYou.title')).toBe('Needs you');
    expect(en.t('bots.needsYou.buttonLabel', { count: 1 })).toBe('Needs you, 1 item');
    expect(en.t('bots.needsYou.buttonLabel', { count: 4 })).toBe('Needs you, 4 items');
    expect(en.t('bots.needsYou.partial')).toBe('Some items did not load');
    expect(en.t('bots.needsYou.kind.approval')).toBe('Approve action');
    expect(en.t('bots.needsYou.rowLabel', { kind: 'Question', title: 'Pick a date', time: '5 minutes ago' })).toBe(
      'Question, Pick a date, 5 minutes ago'
    );
  });

  for (const locale of SUPPORTED_LOCALES) {
    test(`${locale} holds every key and fills its values`, async () => {
      const i18n = await instanceFor(locale);
      for (const key of KEYS) {
        const text = i18n.t(key, { name: 'NAME', title: 'TITLE', kind: 'KIND', time: 'TIME', count: 2 });
        // No fallback (`fallbackLng: false`): a missing key comes back as the key.
        expect(text).not.toBe(key);
        expect(text).not.toContain('{{');
      }
      expect(i18n.t('bots.workingLabel', { name: 'NAME' })).toContain('NAME');
      expect(i18n.t('bots.askLabel', { title: 'TITLE' })).toContain('TITLE');
      expect(i18n.t('bots.needsYou.buttonLabel', { count: 7 })).toContain('7');
      const row = i18n.t('bots.needsYou.rowLabel', { kind: 'KIND', title: 'TITLE', time: 'TIME' });
      for (const part of ['KIND', 'TITLE', 'TIME']) expect(row).toContain(part);
    });
  }
});
