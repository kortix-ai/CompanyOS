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
