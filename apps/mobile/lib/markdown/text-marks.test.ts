import { describe, expect, test } from 'bun:test';
import { fadeColor, rampAlpha, revealRamp, REVEAL_FADE_MS } from './reveal-fade';
import { annotateText, findMatches, findRanges, markSpans } from './text-marks';

const node = (type: string, content = '', children: any[] = []) => ({ type, content, children });

test('annotateText joins spans, separates blocks and stamps every node', () => {
  const bold = node('strong', '', [node('text', 'two')]);
  const second = node('list_item', '', [node('textgroup', '', [node('text', 'three')])]);
  const text = annotateText([node('paragraph', '', [node('textgroup', '', [node('text', 'one '), bold])]), node('bullet_list', '', [second])]);
  expect(text).toBe('one two\nthree');
  expect((bold as any).textStart).toBe(4);
  expect((second as any).textStart).toBe(8);
  expect((second as any).textFromEnd).toBe(5);
});

test('text right before a chip knows it; text before other words or in another block does not', () => {
  const beforeCode = node('text', 'run ');
  const beforeBold = node('text', 'a ');
  const endsBlock = node('text', 'end');
  annotateText([
    node('paragraph', '', [node('textgroup', '', [beforeCode, node('code_inline', 'ls'), beforeBold, node('strong', '', [node('text', 'b')]), endsBlock])]),
    node('paragraph', '', [node('textgroup', '', [node('code_inline', 'x')])]),
  ]);
  expect([beforeCode, beforeBold, endsBlock].map((text) => (text as { chipNext?: boolean }).chipNext)).toEqual([true, undefined, undefined]);
});

describe('find', () => {
  test('ignores case and quote style, never overlaps', () => {
    expect(findMatches('Don’t DON\'T', "don't")).toEqual([{ start: 0, end: 5 }, { start: 6, end: 11 }]);
    expect(findMatches('aaaa', 'aa')).toHaveLength(2);
    expect(findMatches('abc', '  ')).toHaveLength(0);
  });
  test('a match across two spans is drawn on both', () => {
    const ranges = findRanges('one two', 'e t', 0);
    expect(markSpans('one ', 0, 7, { ranges }).map((s) => [s.text, s.match])).toEqual([['on', 'none'], ['e ', 'active']]);
    expect(markSpans('two', 4, 3, { ranges }).map((s) => [s.text, s.match])).toEqual([['t', 'active'], ['wo', 'none']]);
  });
});

describe('fade', () => {
  const steps = [{ length: 10, at: 0 }, { length: 14, at: 180 }, { length: 20, at: 300 }];
  test('the newest words are the faintest and old ones are full ink', () => {
    const ramp = revealRamp(steps, 20, 5, 300)!;
    expect(ramp.map((stop) => stop.upTo)).toEqual([6, 10, 15]);
    expect(rampAlpha(ramp, 1)).toBeLessThan(rampAlpha(ramp, 8));
    expect(rampAlpha(ramp, 8)).toBeLessThan(rampAlpha(ramp, 12));
    expect(rampAlpha(ramp, 16)).toBe(1);
    expect(revealRamp(steps, 20, 5, 300 + REVEAL_FADE_MS)).toBeNull();
  });
  test('spans keep the text whole and count from the end of the message', () => {
    const ramp = [{ upTo: 3, alpha: 0.2 }, { upTo: 6, alpha: 0.6 }];
    expect(markSpans('abcdefgh', 0, 8, { ramp })).toEqual([
      { text: 'ab', alpha: 1, match: 'none' },
      { text: 'cde', alpha: 0.6, match: 'none' },
      { text: 'fgh', alpha: 0.2, match: 'none' },
    ]);
    // Two characters of a later block follow this one.
    expect(markSpans('abcd', 0, 4, { ramp, after: 2 }).map((s) => s.text)).toEqual(['abc', 'd']);
  });
  test('fadeColor keeps the colour and scales its alpha', () => {
    expect(fadeColor('hsla(210, 5%, 12%, 0.5)', 0.5)).toBe('hsla(210, 5%, 12%, 0.25)');
    expect(fadeColor('hsl(210 5% 12%)', 0.5)).toBe('hsla(210, 5%, 12%, 0.5)');
    expect(fadeColor('#112233', 0.5)).toBe('#11223380');
    expect(fadeColor('#112233', 1)).toBe('#112233');
  });
});
