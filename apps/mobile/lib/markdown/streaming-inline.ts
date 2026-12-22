/**
 * Closes the inline markdown a stream has opened but not finished, so
 * `**bold` is bold from its first word instead of showing its asterisks until
 * the closing pair lands. Only the paragraph, item or cell still being written
 * is read; everything before it is complete.
 *
 * Text that must not be shown half-written is held back: a link target, an
 * HTML tag, a formula. It appears with the word that completes it.
 */

const BLOCK_START = /^[ \t]*(?:[*+-][ \t]|\d{1,9}[.)][ \t]|#{1,6}[ \t]|>|\|)/;
const LINE_MARKER = /^[ \t]*(?:(?:>[ \t]?)*(?:[*+-]|\d{1,9}[.)])[ \t]+|#{1,6}[ \t]+|(?:>[ \t]?)+)/;
const PAIRED_TAG = /^<(\/?)(u|ins|mark|b|strong|i|em|s|del|strike|code|kbd|sub|sup)>/i;
const PARTIAL_TAG = /<\/?[a-z]{0,6}$/i;

const isSpace = (char: string | undefined) => char === undefined || char === ' ' || char === '\n' || char === '\t';
const isWord = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}]/u.test(char);

/** Where the construct still being written starts. */
function openSegmentStart(text: string): number {
  let start = text.lastIndexOf('\n') + 1;
  while (start > 0) {
    const lineEnd = text.indexOf('\n', start);
    const line = text.slice(start, lineEnd < 0 ? text.length : lineEnd);
    if (BLOCK_START.test(line)) return start;
    const previous = text.lastIndexOf('\n', start - 2) + 1;
    if (text.slice(previous, start - 1).trim() === '') return start;
    start = previous;
  }
  return 0;
}

export function closeStreamingInline(text: string): string {
  const start = openSegmentStart(text);
  const head = text.slice(0, start);
  let line = text.slice(start);
  const marker = LINE_MARKER.exec(line)?.[0].length ?? 0;

  line = line.replace(PARTIAL_TAG, '');
  const open: { mark: string; close: string; at: number }[] = [];
  let i = marker;
  while (i < line.length) {
    const char = line[i];
    if (char === '\\') {
      // `\(` and `\[` open a formula: hold it until it closes.
      if (line[i + 1] === '(' || line[i + 1] === '[') {
        const end = line.indexOf(line[i + 1] === '(' ? '\\)' : '\\]', i + 2);
        if (end < 0) {
          line = line.slice(0, i);
          break;
        }
        i = end + 2;
        continue;
      }
      i += 2;
      continue;
    }
    if (char === '`') {
      let run = i;
      while (line[run] === '`') run++;
      const ticks = line.slice(i, run);
      const end = line.indexOf(ticks, run);
      if (end >= 0) {
        i = end + ticks.length;
        continue;
      }
      if (line.slice(run).trim() === '') line = line.slice(0, i);
      else open.push({ mark: ticks, close: ticks, at: i });
      break;
    }
    if (char === '$') {
      const run = line[i + 1] === '$' ? 2 : 1;
      const end = line.indexOf('$'.repeat(run), i + run);
      if (end >= 0) {
        i = end + run;
        continue;
      }
      // A price is text; TeX has a command, a subscript or a power in it.
      if (/^\$+[^\s\d][^$]*[\\^_{]/.test(line.slice(i))) {
        line = line.slice(0, i);
        break;
      }
      i += run;
      continue;
    }
    if (char === '<') {
      const tag = PAIRED_TAG.exec(line.slice(i));
      if (tag) {
        const name = tag[2].toLowerCase();
        if (tag[1]) {
          const at = open.findLastIndex((item) => item.mark === name);
          if (at >= 0) open.splice(at, 1);
        } else {
          open.push({ mark: name, close: `</${tag[2]}>`, at: i });
        }
        i += tag[0].length;
        continue;
      }
    }
    if (char === '[') {
      const link = /^\[((?:[^\]\\]|\\.)*)(?:\](?:\(([^)]*)(\))?)?)?/.exec(line.slice(i))!;
      const closed = line[i + 1 + link[1].length] === ']';
      const image = line[i - 1] === '!';
      if (!closed || (link[2] !== undefined && !link[3])) {
        // `[label` and `[label](https://…`: the label alone, the link when it is whole.
        line = line.slice(0, image ? i - 1 : i) + (image || /^\^|^[ xX]?$/.test(link[1]) ? '' : link[1]);
        // The label may itself hold an open mark: read on from here.
        continue;
      }
      i += link[2] === undefined ? 1 : link[0].length;
      continue;
    }
    if (char === '*' || char === '_' || char === '~' || char === '=') {
      let run = i;
      while (line[run] === char) run++;
      let left = run - i;
      const canOpen = !isSpace(line[run]) && (char !== '_' || !isWord(line[i - 1]));
      const canClose = !isSpace(line[i - 1]) && (char !== '_' || !isWord(line[run]));
      const sizes = char === '~' || char === '=' ? [2] : [2, 1];
      while (left > 0) {
        const last = open[open.length - 1];
        const size = sizes.find((n) => n <= left);
        if (!size) break;
        const at = canClose ? open.findLastIndex((item) => item.mark[0] === char && item.mark.length <= left) : -1;
        if (at >= 0) {
          left -= open[at].mark.length;
          open.splice(at, 1);
        } else if (canOpen && last?.mark !== char.repeat(size)) {
          open.push({ mark: char.repeat(size), close: char.repeat(size), at: run - left });
          left -= size;
        } else if (run === line.length && !canClose) {
          // Marks with nothing after them yet.
          line = line.slice(0, i);
          break;
        } else break;
      }
      i = Math.max(run, i + 1);
      continue;
    }
    i += 1;
  }

  if (open.length === 0) return head + line;
  const body = line.trimEnd();
  const tail = line.slice(body.length);
  return head + body + open.reverse().map((item) => item.close).join('') + tail;
}
