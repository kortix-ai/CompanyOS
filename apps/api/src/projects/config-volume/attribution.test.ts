import { describe, expect, test } from 'bun:test';
import { ATTRIBUTION_LIMITS, configAttribution, queryAttribution } from './attribution';

const cp = (...points: number[]) => String.fromCodePoint(...points);
const RLO = cp(0x202e);
const LRI = cp(0x2066);
const PDI = cp(0x2069);
const ZWSP = cp(0x200b);
const BOM = cp(0xfeff);
const LINE_SEPARATOR = cp(0x2028);
const BIDI_OR_SEPARATOR = new RegExp(`[${cp(0x202a)}-${cp(0x202e)}${cp(0x2066)}-${cp(0x2069)}${cp(0x2028)}${cp(0x2029)}]|\\p{Cc}`, 'u');
const points = (s: string) => [...s].length;

describe('config attribution', () => {
  test('a name of only invisible characters falls back to the id', () => {
    const said = configAttribution({ kind: 'person', id: 'user-1', label: `${ZWSP}${BOM} ${cp(0x00a0)}${RLO}` }, 'Save');
    expect(said.on_behalf_of).toEqual({ kind: 'person', id: 'user-1', label: 'user-1' });
  });

  test('a name with a bidi override keeps its visible text and loses the controls', () => {
    const said = configAttribution({ kind: 'agent', id: 'session-1', label: `Example ${RLO}Agent${PDI} ${LRI}two${LINE_SEPARATOR}` }, 'Save');
    expect(said.on_behalf_of.label).toBe('Example Agent two');
    expect(BIDI_OR_SEPARATOR.test(said.on_behalf_of.label)).toBe(false);
  });

  test('a 300-character name is cut to 200 code points', () => {
    const label = `${'a'.repeat(150)}${cp(0x1f600).repeat(150)}`;
    const said = configAttribution({ kind: 'person', id: 'user-1', label }, 'Save');
    expect(points(said.on_behalf_of.label)).toBe(ATTRIBUTION_LIMITS.label);
    expect(said.on_behalf_of.label.endsWith(cp(0x1f600))).toBe(true);
    // No surrogate half is left at the cut.
    expect(/[\uD800-\uDBFF]$/.test(said.on_behalf_of.label)).toBe(false);
  });

  test('a 5,000-character message is cut to 2,000 code points and keeps its lines', () => {
    const message = `line one\nline two\t${'x'.repeat(4_990)}`;
    const said = configAttribution({ kind: 'person', id: 'user-1', label: 'Example User' }, message);
    expect(points(said.message!)).toBe(ATTRIBUTION_LIMITS.message);
    expect(said.message!.startsWith('line one\nline two\t')).toBe(true);
  });

  test('a message with no visible character is not sent; control characters are dropped', () => {
    expect(configAttribution({ kind: 'person', id: 'user-1', label: 'A' }, ` ${ZWSP}\n\t`).message).toBeUndefined();
    expect(configAttribution({ kind: 'person', id: 'user-1', label: 'A' }, '').message).toBeUndefined();
    expect(configAttribution({ kind: 'person', id: 'user-1', label: 'A' }, `a\rb${cp(0x7f)}c\nd`).message).toBe('abc\nd');
  });

  test('a system author with no id is named by its kind; long ids and kinds are capped', () => {
    expect(configAttribution({ kind: 'system', id: null, label: '' }, 'Import').on_behalf_of).toEqual({ kind: 'system', id: 'system', label: 'system' });
    const said = configAttribution({ kind: 'agent', id: 'i'.repeat(400), label: 'Agent' }, 'Save');
    expect(points(said.on_behalf_of.id)).toBe(ATTRIBUTION_LIMITS.id);
  });

  test('a message in a query is cut until its encoding fits', () => {
    const said = configAttribution({ kind: 'person', id: 'user-1', label: 'A' }, cp(0x6f22).repeat(2_000));
    const cut = queryAttribution(said);
    expect(encodeURIComponent(cut.message!).length).toBeLessThanOrEqual(6_000);
    expect(cut.message!.length).toBeGreaterThan(500);
    expect(queryAttribution({ on_behalf_of: said.on_behalf_of, message: 'short' }).message).toBe('short');
  });
});
