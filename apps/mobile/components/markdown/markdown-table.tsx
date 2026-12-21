import React, { createContext, useCallback, useContext, useMemo, useState } from 'react';
import {
  Platform,
  StyleSheet,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type TextProps,
  type TextStyle,
} from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { ScrollView as GHScrollView } from 'react-native-gesture-handler';

import { InlineCode } from '@/components/markdown/inline-code';
import { InlineMath } from '@/components/markdown/math';
import { MarkdownText } from '@/components/markdown/markdown-text';
import { openExternalLink } from '@/lib/utils/open-link';
import type { MarkdownPalette } from '@/components/markdown/markdown-theme';
import { FONT_FAMILY } from '@/lib/utils/fonts';
import { TYPE } from '@/lib/markdown/markdown-layout';
import { withAlpha } from '@/lib/utils/theme';
import {
  TABLE_COLUMN_GAP,
  computeMobileTableLayout,
  nodeText,
  tableColumnMeta,
  tableSections,
} from '@/lib/markdown/table-layout';

export type AstNode = {
  key: string;
  type: string;
  content?: string;
  sourceInfo?: string;
  markup?: string;
  index: number;
  attributes?: Record<string, unknown>;
  children: AstNode[];
};

function noop() {}

/**
 * Android: a selectable `Text` with no press handler of its own drops taps on
 * nested link spans (KRTX-562). A no-op handler restores link taps while
 * `accessibilityRole="text"` keeps TalkBack from announcing cells as links.
 */
const ANDROID_LINK_TAPS: Partial<TextProps> =
  Platform.OS === 'android' ? { onPress: noop, accessibilityRole: 'text' as const } : {};

/** `SelectableMarkdownTextProps.surface`, for the right-edge horizontal scroll fade. */
export const MarkdownSurfaceContext = createContext<string | undefined>(undefined);

const HEADER_TEXT_STYLE: TextStyle = {
  fontSize: 14,
  lineHeight: 19,
  fontFamily: FONT_FAMILY.semibold,
  fontWeight: '600',
};

const BODY_TEXT_STYLE: TextStyle = {
  fontSize: 14.5,
  lineHeight: 20,
  fontFamily: FONT_FAMILY.regular,
  fontWeight: '400',
};

const HEADER_PAD_TOP = 6;
const HEADER_PAD_BOTTOM = 10;
const ROW_PAD_VERTICAL = 12;
const SCROLL_FADE_WIDTH = 28;
const SCROLL_END_TOLERANCE = 6;

const HAIRLINE = StyleSheet.hairlineWidth ?? 0.5;

/** Checks if a cell AST contains links, inline code, or inline math (needs native press/inline views). */
function cellHasRichInline(cell: AstNode | undefined): boolean {
  if (!cell) return false;
  const inline = cell.children ?? [];
  const nodes = inline.length === 1 && inline[0].children?.length ? inline[0].children : inline;
  for (let i = 0; i < nodes.length; i++) {
    const t = nodes[i].type;
    if (t === 'link' || t === 'code_inline' || t === 'math_inline') return true;
  }
  return false;
}

/** Inline content of a table cell: bold, italic, strike, code, math, links. */
function renderCellContent(
  cell: AstNode,
  isDark: boolean,
  palette: MarkdownPalette,
): React.ReactNode {
  const inline = cell.children ?? [];
  // Cells usually hold one wrapper node around the actual inline content.
  const nodes = inline.length === 1 && inline[0].children?.length ? inline[0].children : inline;
  if (nodes.length === 0) return nodeText(cell);

  return nodes.map((n, i) => {
    switch (n.type) {
      case 'text':
        return n.content ?? '';
      case 'softbreak':
      case 'hardbreak':
        return '\n';
      case 'strong':
        return (
          <MarkdownText key={i} style={{ fontFamily: FONT_FAMILY.semibold, fontWeight: '600', color: palette.strong }}>
            {nodeText(n)}
          </MarkdownText>
        );
      case 'em':
        return (
          <MarkdownText key={i} style={{ fontStyle: 'italic', color: palette.em }}>
            {nodeText(n)}
          </MarkdownText>
        );
      case 's':
        return (
          <MarkdownText key={i} style={{ textDecorationLine: 'line-through', color: palette.muted }}>
            {nodeText(n)}
          </MarkdownText>
        );
      case 'code_inline':
        return <InlineCode key={i} code={n.content ?? ''} isDark={isDark} line={TYPE.sm} />;
      case 'math_inline':
        return (
          <InlineMath key={i} tex={n.content ?? ''} isDark={isDark} fontSize={TYPE.sm.fontSize} color={palette.strong} />
        );
      case 'link':
        return (
          <MarkdownText
            key={i}
            accessibilityRole="link"
            style={{
              color: palette.link,
              fontFamily: FONT_FAMILY.medium,
              fontWeight: '500',
              textDecorationLine: 'underline',
              textDecorationColor: palette.linkDecoration,
            }}
            onPress={() => openExternalLink(n.attributes?.href)}
          >
            {nodeText(n)}
          </MarkdownText>
        );
      default:
        return nodeText(n);
    }
  });
}

/**
 * Native mobile borderless Markdown table:
 * - Zero outer box border, zero vertical cell dividers, zero filled header box.
 * - First column aligns flush with surrounding prose.
 * - Semibold headers over a crisp bottom hairline; airy body rows over subtle
 *   horizontal hairlines; numeric columns right-aligned with `tabular-nums`.
 * - Compact tables (2–4 cols) fit naturally inside the viewport with clean cell
 *   wrapping; genuinely wide tables scroll smoothly horizontally with a subtle
 *   right-edge fade cue instead of collapsing into stacked key-value cards.
 */
export function MarkdownTable({
  node,
  palette,
  isDark,
}: {
  node: AstNode;
  palette: MarkdownPalette;
  isDark: boolean;
}) {
  const { width: windowWidth, fontScale } = useWindowDimensions();
  const surface = useContext(MarkdownSurfaceContext) ?? palette.tableBody;
  const [viewport, setViewport] = useState(0);
  const [atScrollEnd, setAtScrollEnd] = useState(false);

  const sections = useMemo(() => tableSections(node), [node]);
  const colCount = useMemo(
    () => Math.max(0, ...sections.flatMap((s) => s.rows.map((r) => r.length))),
    [sections],
  );
  const columnMeta = useMemo(() => tableColumnMeta(sections, colCount), [sections, colCount]);

  // Seed with typical transcript width (`windowWidth - 32`) before onLayout
  // reports so there is zero mount flicker or layout jump.
  const effectiveViewport = viewport > 0 ? viewport : Math.max(0, windowWidth - 32);
  const layout = useMemo(
    () => computeMobileTableLayout(sections, colCount, effectiveViewport, fontScale),
    [sections, colCount, effectiveViewport, fontScale],
  );

  const headers = sections.find((s) => s.isHeader)?.rows[0] ?? [];
  const label = (col: number) => nodeText(headers[col]).trim() || String(col + 1);

  const headerBorderColor = palette.tableHeaderBorder ?? palette.border;
  const rowBorderColor = palette.tableRowBorder ?? palette.border;

  const handleLayout = useCallback((e: LayoutChangeEvent) => {
    const next = Math.floor(e.nativeEvent.layout.width);
    setViewport((prev) => (prev === next ? prev : next));
  }, []);

  const handleScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    const ended = contentOffset.x + layoutMeasurement.width >= contentSize.width - SCROLL_END_TOLERANCE;
    setAtScrollEnd((prev) => (prev === ended ? prev : ended));
  }, []);

  const fadeColors = useMemo(
    () => [withAlpha(surface, 0), withAlpha(surface, 0.92)] as const,
    [surface],
  );

  if (colCount === 0) return <View />;

  const flatRows: Array<{ isHeader: boolean; row: AstNode[]; key: string }> = [];
  for (let sIdx = 0; sIdx < sections.length; sIdx++) {
    const section = sections[sIdx];
    for (let rIdx = 0; rIdx < section.rows.length; rIdx++) {
      flatRows.push({
        isHeader: section.isHeader,
        row: section.rows[rIdx],
        key: `${sIdx}-${rIdx}`,
      });
    }
  }

  const tableContent = (
    <View style={{ width: layout.scrollable ? layout.totalWidth : '100%' }}>
      {flatRows.map(({ isHeader, row, key }, rowIndex) => {
        const isLastRow = rowIndex === flatRows.length - 1;
        const borderBottomWidth = isHeader || !isLastRow ? HAIRLINE : 0;
        const borderBottomColor = isHeader ? headerBorderColor : rowBorderColor;
        return (
          <View
            key={key}
            style={{
              flexDirection: 'row',
              alignItems: 'flex-start',
              paddingTop: isHeader ? HEADER_PAD_TOP : ROW_PAD_VERTICAL,
              paddingBottom: isHeader ? HEADER_PAD_BOTTOM : ROW_PAD_VERTICAL,
              borderBottomWidth,
              borderBottomColor,
            }}
          >
            {Array.from({ length: colCount }, (_, col) => {
              const cell = row[col];
              const raw = nodeText(cell);
              const meta = columnMeta[col] ?? { align: 'left', numeric: false };
              const alignItems =
                meta.align === 'right'
                  ? 'flex-end'
                  : meta.align === 'center'
                    ? 'center'
                    : 'flex-start';
              const cellStyle: TextStyle = {
                ...(isHeader ? HEADER_TEXT_STYLE : BODY_TEXT_STYLE),
                color: isHeader || col === 0 ? palette.strong : palette.text,
                textAlign: meta.align,
                fontVariant: meta.numeric ? ['tabular-nums'] : undefined,
                maxWidth: '100%',
              };
              const interactive = cellHasRichInline(cell);
              return (
                <View
                  key={col}
                  style={{
                    width: layout.colWidths[col],
                    marginLeft: col > 0 ? TABLE_COLUMN_GAP : 0,
                    alignItems,
                  }}
                >
                  <MarkdownText
                    selectable
                    iosFallbackTextInput={!interactive}
                    {...ANDROID_LINK_TAPS}
                    accessibilityRole={isHeader ? 'header' : ANDROID_LINK_TAPS.accessibilityRole}
                    accessibilityLabel={
                      isHeader ? label(col) : `${label(col)}: ${raw || '—'}`
                    }
                    style={cellStyle}
                  >
                    {cell && raw ? renderCellContent(cell, isDark, palette) : '—'}
                  </MarkdownText>
                </View>
              );
            })}
          </View>
        );
      })}
    </View>
  );

  return (
    <View testID="markdown-table" onLayout={handleLayout}>
      {layout.scrollable ? (
        <View style={{ position: 'relative' }}>
          <GHScrollView
            horizontal
            nestedScrollEnabled
            showsHorizontalScrollIndicator={false}
            onScroll={handleScroll}
            scrollEventThrottle={32}
          >
            {tableContent}
          </GHScrollView>
          {!atScrollEnd ? (
            <LinearGradient
              pointerEvents="none"
              colors={fadeColors}
              start={{ x: 0, y: 0.5 }}
              end={{ x: 1, y: 0.5 }}
              style={{
                position: 'absolute',
                top: 0,
                right: 0,
                bottom: 0,
                width: SCROLL_FADE_WIDTH,
              }}
            />
          ) : null}
        </View>
      ) : (
        tableContent
      )}
    </View>
  );
}
