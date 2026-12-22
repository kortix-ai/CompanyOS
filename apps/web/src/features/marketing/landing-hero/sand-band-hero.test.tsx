import { describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';

import de from '../../../../translations/de.json';
import es from '../../../../translations/es.json';
import fr from '../../../../translations/fr.json';
import it from '../../../../translations/it.json';
import ja from '../../../../translations/ja.json';
import pt from '../../../../translations/pt.json';
import sr from '../../../../translations/sr.json';
import zh from '../../../../translations/zh.json';

import { homeCatalog } from '@/i18n/home-catalog';

const { SandBandHero } = await import('./sand-band-hero');

const ENGLISH_CLAIMS = ['Open source', 'Any model, your keys', 'Kortix Cloud or self-hosted'];
const english = homeCatalog();
const otherLocales = { de, fr, es, it, pt, ja, zh, sr };

describe('SandBandHero characterization', () => {
  test('prerenders the shorter English paragraph and puts the offer below the CTAs', () => {
    const html = renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={english} timeZone="UTC">
        <SandBandHero />
      </NextIntlClientProvider>,
    );
    const document = new Window().document;
    document.body.innerHTML = html;
    expect(document.querySelector('#hero h1')?.textContent).toBe('The CompanyOS');
    expect(document.querySelector('#hero p')?.textContent).toBe(
      'The operating system for the AI-native company. Connect every data source, orchestrate agents, and share their skills, memory and connectors in one team workspace.',
    );
    expect([...document.querySelectorAll('#hero ul[role="list"] > li')].map((item) => item.textContent))
      .toEqual(ENGLISH_CLAIMS);
    expect(html.indexOf('Set up with your coding agent')).toBeLessThan(html.indexOf('Open source'));
  });

  for (const [locale, messages] of Object.entries(otherLocales)) {
    test(`renders the ${locale} paragraph and claim labels`, () => {
      const html = renderToStaticMarkup(
        <NextIntlClientProvider locale={locale} messages={messages} timeZone="UTC">
          <SandBandHero />
        </NextIntlClientProvider>,
      );
      const document = new Window().document;
      document.body.innerHTML = html;
      expect(document.querySelector('#hero p')?.textContent).toBe(messages.home.heroDescription);
      const claims = [...document.querySelectorAll('#hero ul[role="list"] > li')].map((item) => item.textContent);
      const { openSource, anyModel, hosting } = messages.home.heroClaims;
      expect(claims).toEqual([openSource, anyModel, hosting]);
    });
  }

  test('the hero keeps its CTAs and the band with the session window', () => {
    const html = renderToStaticMarkup(<SandBandHero />);
    expect(html).toContain('Book a working session');
    expect(html).toContain('type="email"');
    expect(html).toContain('Get started');
    expect(html).toContain('id="demo"');
  });

  test('the hero offers the coding-agent setup as a second way in (KRTX-5433)', () => {
    const html = renderToStaticMarkup(<SandBandHero />);
    expect(html).toContain('Set up with your coding agent');
    // The setup link follows self-serve signup.
    expect(html.indexOf('Get started')).toBeLessThan(html.indexOf('Set up with your coding agent'));
  });
});
