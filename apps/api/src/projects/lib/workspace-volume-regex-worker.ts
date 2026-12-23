/** Isolated, killable regular-expression scan for `findWorkspaceFiles`. */
import { RE2JS } from 're2js';
import type { ScannedLineMatch } from './workspace-volume-regex-scanner';

declare const self: Worker;

const MAX_LINE_SUBMATCHES = 20;
const MAX_LINE_MATCHES = 50;
let compiledPattern: string | undefined;
let compiled: RE2JS | undefined;

interface Request {
  id: number;
  pattern: string;
  text: string;
  maxLines: number;
  maxSubmatches: number;
}

self.addEventListener('message', (event: MessageEvent<Request>) => {
  const { id, pattern, text, maxLines, maxSubmatches } = event.data;
  try {
    if (pattern !== compiledPattern) {
      compiled = RE2JS.compile(pattern);
      compiledPattern = pattern;
    }
    const regex = compiled!;
    const matches: ScannedLineMatch[] = [];
    let submatchesUsed = 0;
    let offset = 0;
    for (const [index, line] of text.split('\n').entries()) {
      if (matches.length >= maxLines || submatchesUsed >= maxSubmatches) break;
      const matcher = regex.matcher(line);
      const submatches: ScannedLineMatch['submatches'] = [];
      let previousEnd = 0;
      let previousByte = 0;
      const lineLimit = Math.min(MAX_LINE_SUBMATCHES, maxSubmatches - submatchesUsed);
      while (submatches.length < lineLimit && matcher.find()) {
        const start = previousByte + Buffer.byteLength(line.slice(previousEnd, matcher.start()));
        previousEnd = matcher.end();
        previousByte = start + Buffer.byteLength(line.slice(matcher.start(), previousEnd));
        submatches.push({ start, end: previousByte });
      }
      if (submatches.length) {
        matches.push({ lines: line, line_number: index + 1, absolute_offset: offset, submatches });
        submatchesUsed += submatches.length;
        if (matches.length >= MAX_LINE_MATCHES) break;
      }
      offset += Buffer.byteLength(line) + 1;
    }
    self.postMessage({ id, matches, submatchesUsed });
  } catch (error) {
    self.postMessage({ id, invalidPattern: true, error: error instanceof Error ? error.message : String(error) });
  }
});
