/**
 * Byte order of the UTF-8 encodings of two strings, without encoding them:
 * the order git lists a tree in and Platinum lists a volume in. UTF-8 byte
 * order is code point order, so the strings are compared by code point. A
 * plain `<` compares UTF-16 code units instead and puts a character past
 * U+FFFF (a surrogate pair, D800–DBFF then DC00–DFFF) before U+E000–U+FFFF.
 * A lone surrogate compares as U+FFFD, the character `Buffer.from` encodes it
 * as. It allocates nothing and reads each string at most once up to the first
 * difference, where `Buffer.compare(Buffer.from(a), Buffer.from(b))` encodes
 * both strings whole on every comparison.
 */
export function compareUtf8(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n) {
    const x = a.charCodeAt(i);
    // One code unit that is no high surrogate is a whole character on both sides.
    if (x === b.charCodeAt(i) && (x < 0xd800 || x > 0xdbff)) {
      i++;
      continue;
    }
    const p = codePointAt(a, i);
    const q = codePointAt(b, i);
    if (p !== q) return p - q;
    // Equal characters span as many code units on both sides.
    i += p > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

/** The code point at `i`: a surrogate pair as one, a lone surrogate as U+FFFD. */
function codePointAt(s: string, i: number): number {
  const c = s.charCodeAt(i);
  if (c < 0xd800 || c > 0xdfff) return c;
  if (c <= 0xdbff) {
    const d = s.charCodeAt(i + 1);
    if (d >= 0xdc00 && d <= 0xdfff) return 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
  }
  return 0xfffd;
}
