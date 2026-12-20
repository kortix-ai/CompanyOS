import { expect, mock, test } from 'bun:test';
import { createTranslator } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';

import { locales, type Locale } from '@/i18n/config';
import { loadMessages } from '@/i18n/messages';

let locale: Locale = 'en';
mock.module('server-only', () => ({}));
const nextIntl = await import('next-intl/server');
mock.module('next-intl/server', () => ({
  ...nextIntl,
  getLocale: async () => locale,
  getTranslations: async (namespace: string) =>
    createTranslator({ locale, messages: await loadMessages(locale), namespace }),
}));

const { default: WorkingSessionPage, generateMetadata } = await import('./page');
const title = {
  en: 'Scope your first AI pilot.',
  de: 'Ihr erstes KI-Pilotprojekt.',
  es: 'Dale forma a tu primer piloto de IA.',
  fr: 'Définissons votre premier pilote IA.',
  it: 'Dai forma al tuo primo progetto pilota di IA.',
  ja: '最初のAI実証計画を立てましょう。',
  pt: 'Defina seu primeiro piloto de IA.',
  sr: 'Испланирајте први пилот-пројекат за АИ.',
  zh: '着手规划您的首个 AI 试点。',
};

for (const language of locales) {
  test(`${language} serves a localized, calendar-first page and share preview`, async () => {
    locale = language;
    const html = renderToStaticMarkup(await WorkingSessionPage());
    expect(html).toContain(`${title[language]}</h1>`);
    expect(html).toContain('href="https://cal.com/marko-kraemer/meet"');
    expect(html).not.toContain('type="email"');
    expect(html.match(/<details>/g)).toHaveLength(3);
    expect(html).toContain('Microsoft');
    const metadata = await generateMetadata();
    expect(metadata.alternates?.canonical).toBe(
      `https://kortix.com${language === 'en' ? '' : `/${language}`}/working-session`,
    );
    const description = metadata.description ?? '';
    expect(description).not.toBe('');
    expect(description.length).toBeLessThanOrEqual(155);
    expect(metadata.openGraph?.description).toBe(description);
    expect(metadata.twitter?.description).toBe(description);
    expect(metadata.title).not.toBe('Book a working session');
    if (language === 'de') {
      expect(html).toContain('Darüber sprechen wir');
      expect(html).toContain('Wer sollte teilnehmen?');
      expect(metadata.title).toBe('Ihr erstes KI-Pilotprojekt planen');
      expect(metadata.openGraph?.title).toBe(metadata.title ?? undefined);
      expect(metadata.description).toContain('Kortix-Gründer');
    }
  });
}
