import { web } from './markdown-layout';

/** The part of a react-native-markdown-display AST node the table reads. */
export type TableAstNode = {
  type: string;
  content?: string;
  attributes?: Record<string, unknown>;
  children?: TableAstNode[];
};


/** Roobert average advance at `text-sm`, for estimating table column widths. */
const TABLE_CHAR_WIDTH = 7.8;
const TABLE_HEADER_CHAR_WIDTH = 8.2;
export const TABLE_CELL_PADDING_X = web(4);
export const TABLE_CELL_PADDING_Y = web(2);
/** Horizontal gutter between columns in the borderless native mobile table. */
export const TABLE_COLUMN_GAP = 16;
const TABLE_MIN_COLUMN = 44;
/** Body cells wrap past this width; headers never wrap (`whitespace-nowrap`). */
const TABLE_MAX_BODY_TEXT = 240;
/** Cap per-column width in mobile tables so descriptions wrap cleanly instead of endless horizontal scrolling. */
const MOBILE_MAX_COLUMN = 220;
const MOBILE_MAX_HEADER_MIN = 140;
const MOBILE_MAX_WORD_MIN = 116;

export type TableColumnAlign = 'left' | 'center' | 'right';

/** Plain text of an AST node. */
export function nodeText(node: TableAstNode | undefined): string {
  if (!node) return '';
  if (node.content) return node.content;
  return (node.children ?? []).map(nodeText).join('');
}

export type TableSection<N extends TableAstNode = TableAstNode> = { isHeader: boolean; rows: N[][] };

/** The `thead`/`tbody` rows of a `table` node, each row reduced to its cells. */
export function tableSections<N extends TableAstNode>(table: N): TableSection<N>[] {
  const sections: TableSection<N>[] = [];
  for (const section of (table.children ?? []) as N[]) {
    const rows: N[][] = [];
    for (const row of (section.children ?? []) as N[]) {
      if (row.type === 'tr') rows.push(((row.children ?? []) as N[]).filter((c) => c.type === 'th' || c.type === 'td'));
    }
    if (rows.length > 0) sections.push({ isHeader: section.type === 'thead', rows });
  }
  return sections;
}

const NUMERIC_CELL_PATTERN =
  /^(?:[+\-−±~≈<>≤≥]?\s*(?:[$€£¥₹#])?\s*\d[\d,._]*\s*(?:%|x|×|k|m|b|t|ms|s|min|hr|h|d|kb|mb|gb|tb|kb\/s|mb\/s|gb\/s|b\/s|px|pt|rem|em)?\s*|—|-|–|n\/a)$/i;

/**
 * True when a table body cell holds a numeric/metric/ID value (`42`, `−85%`,
 * `#13410`, `$1,240`, `2 Mb/s`, `12 ms`) that benefits from right alignment and
 * `tabular-nums`.
 */
export function isNumericTableValue(raw: string): boolean {
  const text = raw.trim();
  if (!text) return true;
  if (text.length > 22) return false;
  return NUMERIC_CELL_PATTERN.test(text);
}

function explicitCellAlign(cell: TableAstNode | undefined): TableColumnAlign | null {
  const style = typeof cell?.attributes?.style === 'string' ? cell.attributes.style.toLowerCase() : '';
  if (style.includes('text-align:right')) return 'right';
  if (style.includes('text-align:center')) return 'center';
  if (style.includes('text-align:left')) return 'left';
  return null;
}

export interface TableColumnMeta {
  align: TableColumnAlign;
  numeric: boolean;
}

/**
 * Resolves per-column alignment and `tabular-nums` eligibility: honours explicit
 * GFM `:---:` / `---:` alignment first, then auto-right-aligns numeric/metric
 * columns (column index > 0) for crisp vertical scanning.
 */
export function tableColumnMeta(sections: TableSection[], colCount: number): TableColumnMeta[] {
  const bodyRows = sections.filter((s) => !s.isHeader).flatMap((s) => s.rows);
  const headerRow = sections.find((s) => s.isHeader)?.rows[0] ?? [];
  const meta: TableColumnMeta[] = [];

  for (let col = 0; col < colCount; col++) {
    let explicit = explicitCellAlign(headerRow[col]);
    let nonEmpty = 0;
    let allNumeric = true;
    for (let r = 0; r < bodyRows.length; r++) {
      const cell = bodyRows[r][col];
      if (!explicit) explicit = explicitCellAlign(cell);
      const text = nodeText(cell).trim();
      if (!text || text === '—' || text === '-') continue;
      nonEmpty += 1;
      if (!isNumericTableValue(text)) {
        allNumeric = false;
      }
    }
    const numeric = nonEmpty > 0 && allNumeric;
    const align: TableColumnAlign = explicit ?? (col > 0 && numeric ? 'right' : 'left');
    meta.push({ align, numeric });
  }
  return meta;
}

export interface MobileTableLayout {
  scrollable: boolean;
  colWidths: number[];
  totalWidth: number;
}

function longestWordLength(text: string): number {
  let max = 0;
  let run = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    // Space, tab, newline, slash, hyphen break naturally on mobile.
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 47 || ch === 45) {
      if (run > max) max = run;
      run = 0;
    } else {
      run += 1;
    }
  }
  return run > max ? run : max;
}

/**
 * Computes mobile-native borderless table column widths:
 * - Compact tables (up to 4 columns whose comfortable minimums fit inside the
 *   viewport) fill the viewport width with clean multi-line wrapping and zero
 *   horizontal scrolling.
 * - Wide tables (5+ columns or narrow viewports / large Dynamic Type) scroll
 *   horizontally with capped column widths so descriptions stay scannable.
 */
export function computeMobileTableLayout(
  sections: TableSection[],
  colCount: number,
  viewportWidth: number,
  fontScale = 1,
): MobileTableLayout {
  if (colCount <= 0) return { scrollable: false, colWidths: [], totalWidth: 0 };
  const scale = Math.max(0.85, fontScale);
  const totalGutter = Math.max(0, colCount - 1) * TABLE_COLUMN_GAP;

  const mins: number[] = [];
  const ideals: number[] = [];

  for (let col = 0; col < colCount; col++) {
    let headerLen = 0;
    let maxBodyLen = 0;
    let maxWordLen = 0;
    for (let s = 0; s < sections.length; s++) {
      const section = sections[s];
      for (let r = 0; r < section.rows.length; r++) {
        const text = nodeText(section.rows[r][col]).trim();
        if (!text) continue;
        const word = longestWordLength(text);
        if (word > maxWordLen) maxWordLen = word;
        if (section.isHeader) {
          if (text.length > headerLen) headerLen = text.length;
        } else if (text.length > maxBodyLen) {
          maxBodyLen = text.length;
        }
      }
    }

    const headerW = Math.min(MOBILE_MAX_HEADER_MIN * scale, Math.ceil(headerLen * TABLE_HEADER_CHAR_WIDTH * scale));
    const wordW = Math.min(MOBILE_MAX_WORD_MIN * scale, Math.ceil(maxWordLen * TABLE_CHAR_WIDTH * scale));
    const bodyW = Math.min(MOBILE_MAX_COLUMN * scale, Math.ceil(maxBodyLen * TABLE_CHAR_WIDTH * scale));

    const minW = Math.max(Math.ceil(48 * scale), Math.min(Math.ceil(132 * scale), Math.max(headerW, wordW)));
    const idealW = Math.max(minW, Math.min(Math.ceil(MOBILE_MAX_COLUMN * scale), Math.max(headerW, bodyW)));
    mins.push(minW);
    ideals.push(idealW);
  }

  const target = Math.floor(viewportWidth);
  const sumMin = mins.reduce((a, b) => a + b, 0);
  const available = target - totalGutter;

  if (target > 0 && colCount <= 4 && sumMin <= available) {
    const sumIdeal = ideals.reduce((a, b) => a + b, 0);
    let colWidths: number[];
    if (sumIdeal <= available) {
      // Every column already fits unwrapped: share spare width proportionally
      // so the table aligns flush from left margin to right margin.
      const extra = available - sumIdeal;
      const weightSum = ideals.reduce((a, b) => a + b, 0) || 1;
      colWidths = ideals.map((w) => w + Math.floor((extra * w) / weightSum));
    } else {
      // Fit within viewport: give each column its minimum first, then share
      // remaining space in proportion to how much extra text each column holds.
      const extra = available - sumMin;
      const slacks = ideals.map((ideal, i) => Math.max(1, ideal - mins[i]));
      const slackSum = slacks.reduce((a, b) => a + b, 0) || 1;
      colWidths = mins.map((minW, i) => minW + Math.floor((extra * slacks[i]) / slackSum));
    }
    const diff = available - colWidths.reduce((a, b) => a + b, 0);
    colWidths[colWidths.length - 1] += diff;
    return { scrollable: false, colWidths, totalWidth: target };
  }

  // Wide table: horizontal scroll with generous readable column widths.
  const scrollWidths = ideals.map((w) => Math.max(Math.ceil(68 * scale), Math.ceil(w)));
  const totalWidth = scrollWidths.reduce((a, b) => a + b, 0) + totalGutter;
  return {
    scrollable: target <= 0 ? colCount > 3 : totalWidth > target,
    colWidths: scrollWidths,
    totalWidth,
  };
}

/** One width per column, shared by every row, header included. */
export function tableColumnWidths(sections: TableSection[], colCount: number): number[] {
  const colWidths: number[] = [];
  for (let col = 0; col < colCount; col++) {
    let header = 0;
    let body = 0;
    for (const section of sections) {
      for (const row of section.rows) {
        const width = nodeText(row[col]).length * 7.7;
        if (section.isHeader) header = Math.max(header, width);
        else body = Math.max(body, Math.min(width, TABLE_MAX_BODY_TEXT));
      }
    }
    colWidths.push(Math.max(Math.max(header, body) + 2 * TABLE_CELL_PADDING_X, TABLE_MIN_COLUMN));
  }
  return colWidths;
}

/**
 * Whole-point column widths that fill the viewport. Extra room is shared in
 * proportion and the last column takes the rounding remainder. Every row uses
 * these exact widths, so each column divider is one straight line.
 */
export function fitColumnWidths(widths: number[], viewport: number): number[] {
  const natural = widths.map((w) => Math.ceil(w));
  const total = natural.reduce((sum, w) => sum + w, 0);
  const target = Math.floor(viewport);
  if (total === 0 || total >= target) return natural;
  const fitted = natural.map((w) => Math.floor((w * target) / total));
  fitted[fitted.length - 1] += target - fitted.reduce((sum, w) => sum + w, 0);
  return fitted;
}
