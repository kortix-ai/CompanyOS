import { expect, test } from 'bun:test';
import { compareUtf8 } from './utf8-order';

/** The order `compareUtf8` must give: the UTF-8 bytes, as `Buffer.compare` orders them. */
const byBytes = (a: string, b: string) => Math.sign(Buffer.compare(Buffer.from(a), Buffer.from(b)));

test('code point order: a character past U+FFFF sorts after U+FF5E and U+E000, which UTF-16 code units put after it', () => {
  // U+1F600 is the surrogate pair D83D DE00: by code units it sorts before U+E000 and U+FF5E.
  const astral = 'agents/\u{1F600}.md';
  const fullwidthTilde = 'agents/～.md';
  const privateUse = 'agents/.md';
  expect(astral < fullwidthTilde && astral < privateUse).toBe(true);
  expect([astral, fullwidthTilde, privateUse].sort(compareUtf8)).toEqual([privateUse, fullwidthTilde, astral]);
  expect(Math.sign(compareUtf8(astral, fullwidthTilde))).toBe(byBytes(astral, fullwidthTilde));
});

test('plain ASCII: byte order, so an upper-case letter sorts before every lower-case one, and a prefix first', () => {
  expect(['b.md', 'a.md', 'B.md', 'agents/a.md', 'agents', 'a'].sort(compareUtf8)).toEqual(['B.md', 'a', 'a.md', 'agents', 'agents/a.md', 'b.md']);
  expect(compareUtf8('agents/a.md', 'agents/a.md')).toBe(0);
});

test('a lone surrogate compares as U+FFFD, as Buffer.from encodes it', () => {
  expect(compareUtf8('\uD800', '�')).toBe(0);
  expect(Math.sign(compareUtf8('x\uD800z', 'x�a'))).toBe(1);
  expect(Math.sign(compareUtf8('x\uDC00', 'x\u{10000}'))).toBe(-1);
  expect(Math.sign(compareUtf8('x\uD83D', 'x😀'))).toBe(-1);
  expect(Math.sign(compareUtf8('x\uD83Dy', 'x😀'))).toBe(-1);
});

test('the sign Buffer.compare gives the UTF-8 bytes, for 20,000 random pairs of ASCII, BMP, astral characters and lone surrogates', () => {
  const alphabet = ['a', 'B', '/', '.', 'z', 'é', '߿', 'ࠀ', '퟿', '', '～', '�', '￿', '\u{10000}', '\u{1F600}', '\u{10FFFF}', '\uD800', '\uDBFF', '\uDC00', '\uDFFF'];
  // Park–Miller: every product stays below 2^53, so the sequence is exact.
  let seed = 42;
  const next = () => (seed = (seed * 48_271) % 2_147_483_647);
  const word = () => Array.from({ length: next() % 6 }, () => alphabet[next() % alphabet.length]).join('');
  for (let i = 0; i < 20_000; i++) {
    const a = word();
    const b = next() % 4 === 0 ? a + word() : word();
    expect([a, b, Math.sign(compareUtf8(a, b))]).toEqual([a, b, byBytes(a, b)]);
  }
});
