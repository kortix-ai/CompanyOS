import { describe, expect, test } from 'bun:test';

import { buildHomeSuggestions, MAX_HOME_SUGGESTIONS } from './home-suggestions';

const gmail = { slug: 'gmail', name: 'Gmail', status: 'active', iconUrl: 'https://example.test/gmail.svg' };
const calendar = { slug: 'googlecalendar', name: 'Google Calendar', status: 'active', iconUrl: null };

describe('buildHomeSuggestions', () => {
  test('no connectors and no clipboard image: four general prompts', () => {
    const rows = buildHomeSuggestions({ connectors: [], clipboardHasImage: false });
    expect(rows).toHaveLength(MAX_HOME_SUGGESTIONS);
    expect(rows.every((r) => r.kind === 'prompt')).toBe(true);
  });

  test('clipboard image comes first, then connectors, then general prompts', () => {
    const rows = buildHomeSuggestions({ connectors: [gmail, calendar], clipboardHasImage: true });
    expect(rows.map((r) => r.kind)).toEqual(['clipboard-image', 'connector', 'connector', 'prompt']);
    const first = rows[1];
    expect(first.kind === 'connector' && first.iconUrl).toBe('https://example.test/gmail.svg');
    expect(first.title).toBe('Summarize my unread emails');
  });

  test('skips inactive connectors, unknown connectors and duplicate templates', () => {
    const rows = buildHomeSuggestions({
      connectors: [
        { ...gmail, status: 'needs_auth' },
        { slug: 'acme-internal', name: 'Acme Internal', status: 'active' },
        calendar,
        { slug: 'calendar-2', name: 'Team calendar', status: 'active' },
      ],
      clipboardHasImage: false,
    });
    expect(rows.filter((r) => r.kind === 'connector').map((r) => r.id)).toEqual(['connector:googlecalendar']);
    expect(rows).toHaveLength(MAX_HOME_SUGGESTIONS);
  });

  test('never more than the maximum', () => {
    const many = ['gmail', 'slack', 'github', 'linear', 'notion', 'figma'].map((slug) => ({
      slug,
      name: slug,
      status: 'active',
    }));
    const rows = buildHomeSuggestions({ connectors: many, clipboardHasImage: true });
    expect(rows).toHaveLength(MAX_HOME_SUGGESTIONS);
  });
});

describe('buildHomeSuggestions with a seed', () => {
  const many = ['gmail', 'slack', 'github', 'linear', 'notion', 'figma'].map((slug) => ({
    slug,
    name: slug,
    status: 'active',
  }));
  const ids = (seed: number, connectors = many, clipboardHasImage = false) =>
    buildHomeSuggestions({ connectors, clipboardHasImage, seed }).map((r) => r.id);

  test('the same seed gives the same rows', () => {
    expect(ids(7)).toEqual(ids(7));
    expect(ids(7, [])).toEqual(ids(7, []));
  });

  test('different seeds give different connector and general rows', () => {
    const connectorSets = new Set(Array.from({ length: 20 }, (_, seed) => ids(seed).join(',')));
    expect(connectorSets.size).toBeGreaterThan(1);
    const generalSets = new Set(Array.from({ length: 20 }, (_, seed) => ids(seed, []).join(',')));
    expect(generalSets.size).toBeGreaterThan(1);
  });

  test('every seed: at most the maximum, no duplicates, connectors before prompts, clipboard first', () => {
    for (let seed = 0; seed < 200; seed += 1) {
      const rows = buildHomeSuggestions({ connectors: [gmail, calendar], clipboardHasImage: true, seed });
      expect(rows).toHaveLength(MAX_HOME_SUGGESTIONS);
      expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
      expect(rows[0].kind).toBe('clipboard-image');
      expect(rows.slice(1, 3).every((r) => r.kind === 'connector')).toBe(true);
      expect(rows[3].kind).toBe('prompt');
    }
  });

  test('inactive and unknown connectors never appear, whatever the seed', () => {
    for (let seed = 0; seed < 50; seed += 1) {
      const rows = buildHomeSuggestions({
        connectors: [{ ...gmail, status: 'needs_auth' }, { slug: 'acme-internal', name: 'Acme', status: 'active' }],
        clipboardHasImage: false,
        seed,
      });
      expect(rows.some((r) => r.kind === 'connector')).toBe(false);
    }
  });
});
