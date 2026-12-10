import { describe, expect, test } from 'bun:test';
import i18next from 'i18next';

import { SUPPORTED_LOCALES } from '@/lib/utils/locale-config';

// Kortix Bots on mobile (flag `kortix_bot`): the drawer's Bots section and the
// Bot chat open toast resolve in every locale from its own bundle.

const KEYS = ['bots.section', 'bots.needsYouLabel', 'bots.workingLabel', 'bots.askLabel', 'bots.openFailed'];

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

  for (const locale of SUPPORTED_LOCALES) {
    test(`${locale} holds every key and fills its values`, async () => {
      const i18n = await instanceFor(locale);
      for (const key of KEYS) {
        const text = i18n.t(key, { name: 'NAME', title: 'TITLE', count: 2 });
        // No fallback (`fallbackLng: false`): a missing key comes back as the key.
        expect(text).not.toBe(key);
        expect(text).not.toContain('{{');
      }
      expect(i18n.t('bots.workingLabel', { name: 'NAME' })).toContain('NAME');
      expect(i18n.t('bots.askLabel', { title: 'TITLE' })).toContain('TITLE');
    });
  }
});
