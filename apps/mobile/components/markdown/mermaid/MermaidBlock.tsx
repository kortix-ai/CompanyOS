/**
 * A Mermaid fence in a message: one grey card with a Preview / Code control.
 *
 * - While the fence streams, and until the diagram has rendered, the card holds
 *   the diagram's place with the loader.
 * - Pure SVG diagrams (without HTML `<foreignObject>` labels) draw natively
 *   with `SvgXml`, avoiding a WebView per diagram. Diagrams with
 *   `<foreignObject>` (or an `SvgXml` parse error) fall back to a static
 *   WebView (no script, no scrolling, no touches). The height comes from the
 *   SVG viewBox, so the card has its final height before the diagram paints.
 * - A tap on the diagram, or the full-screen button, opens it in the app's
 *   sheet with the same control: pinch to zoom the diagram, or read the code.
 *   Long press copies the source.
 * - A diagram Mermaid rejects (syntax error, unknown type, timeout) is a plain
 *   code block.
 */
import * as Clipboard from 'expo-clipboard';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, View, type LayoutChangeEvent } from 'react-native';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { SvgXml } from 'react-native-svg';
import { WebView } from 'react-native-webview';

import { KortixLoader } from '@/components/kortix/kortix-loader';
import { CopyContentButton, KortixBottomSheetModal } from '@/components/kortix/sheet';
import { SheetScrollView } from '@/components/kortix/sheet-parts';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import { log } from '@/lib/logger';

import { CodeBlock, CodeCard, ExpandButton, WrappedCode } from '../code-block';
import { CopyButton } from '../copy-button';
import { markdownPalette } from '../markdown-theme';
import {
  allowInlineDocumentLoad,
  displayHtml,
  mermaidDisplayHeight,
  type MermaidViewBox,
} from './mermaid-html';
import {
  mermaidRenderQueue,
  type MermaidDiagram,
  type MermaidOutcome,
} from './mermaid-render-queue';
import { MermaidRendererPortal } from './MermaidRendererHost';

/** The room a diagram gets before it has rendered, and the least it ever takes. */
const PREVIEW_MIN_HEIGHT = 200;
/** A tall diagram is fitted into this; full screen shows it larger. */
const PREVIEW_MAX_HEIGHT = 420;
const PREVIEW_PADDING = 16;
const ORIGIN_WHITELIST = ['*'];
const FOREIGN_OBJECT_TAG = /<foreignObject\b/i;
/**
 * `react-native-svg`'s Android `MarkerView.renderMarker` calls
 * `Double.parseDouble(mOrient)` for any value other than `"auto"`, crashing
 * with `NumberFormatException: For input string: "auto-start-reverse"` on
 * Mermaid 11 bidirectional arrowheads. Normalize SVG 2 `auto-start-reverse` to
 * `"auto"` before passing XML to `SvgXml`.
 */
const MARKER_AUTO_START_REVERSE = /\borient=(["'])auto-start-reverse\1/gi;

export function sanitizeMermaidInlineSvg(svg: string): string {
  return svg.replace(MARKER_AUTO_START_REVERSE, 'orient=$1auto$1');
}

/**
 * Pure SVG diagrams (no HTML `<foreignObject>` labels) with valid viewBox
 * dimensions render natively via `SvgXml` instead of mounting a full WebView.
 */
export function canRenderMermaidInlineSvg(svg: string, viewBox: MermaidViewBox): boolean {
  return viewBox.width > 0 && viewBox.height > 0 && !FOREIGN_OBJECT_TAG.test(svg);
}

interface MermaidBlockProps {
  chart: string;
  /** The fence language as written (`mermaid`, or empty for a detected diagram). */
  language: string;
  isDark: boolean;
  /** The fence has no closing marker yet. */
  isStreaming?: boolean;
}

/** The render outcome for `chart`: from the cache at once, otherwise after the renderer answers. */
function useMermaidOutcome(chart: string, dark: boolean, enabled: boolean): MermaidOutcome | null {
  const [state, setState] = useState<{ chart: string; dark: boolean; outcome: MermaidOutcome | null }>(() => ({
    chart,
    dark,
    outcome: enabled ? mermaidRenderQueue.peek(chart, dark) : null,
  }));

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void mermaidRenderQueue.render(chart, dark).then((outcome) => {
      if (live) setState({ chart, dark, outcome });
    });
    return () => {
      live = false;
    };
  }, [chart, dark, enabled]);

  if (!enabled) return null;
  return state.chart === chart && state.dark === dark ? state.outcome : mermaidRenderQueue.peek(chart, dark);
}

type DiagramView = 'preview' | 'code';

export const MermaidBlock = memo(function MermaidBlock({
  chart,
  language,
  isDark,
  isStreaming = false,
}: MermaidBlockProps) {
  const outcome = useMermaidOutcome(chart, isDark, !isStreaming);
  const [view, setView] = useState<DiagramView>('preview');
  const [fullscreen, setFullscreen] = useState(false);
  const open = useCallback(() => {
    haptics.tap();
    setFullscreen(true);
  }, []);
  const palette = markdownPalette(isDark);
  const failed = outcome !== null && !outcome.ok;
  const toggle = <DiagramToggle view={view} onChange={setView} />;

  return (
    <>
      {/* Keeps the shared renderer WebView mounted while this block can ask it for a render. */}
      {isStreaming ? null : <MermaidRendererPortal />}
      {failed ? (
        <CodeBlock code={chart} language={language} isDark={isDark} />
      ) : view === 'code' ? (
        <CodeBlock
          code={chart}
          language={language || 'mermaid'}
          isDark={isDark}
          isStreaming={isStreaming}
          caption={toggle}
          onExpand={outcome?.ok ? open : undefined}
        />
      ) : (
        <CodeCard
          isDark={isDark}
          caption={toggle}
          actions={
            <>
              <CopyButton code={chart} color={palette.strong} />
              {outcome?.ok ? (
                <ExpandButton color={palette.strong} onPress={open} label="Open diagram full screen" />
              ) : null}
            </>
          }>
          {outcome?.ok ? (
            <DiagramPreview chart={chart} diagram={outcome.diagram} onOpen={open} />
          ) : (
            <View
              accessibilityRole="progressbar"
              accessibilityLabel="Drawing the diagram"
              style={{ height: PREVIEW_MIN_HEIGHT, alignItems: 'center', justifyContent: 'center' }}>
              <KortixLoader size="small" />
            </View>
          )}
        </CodeCard>
      )}
      {fullscreen && outcome?.ok ? (
        <DiagramSheet
          chart={chart}
          language={language || 'mermaid'}
          svg={outcome.diagram.svg}
          isDark={isDark}
          initialView={view}
          onDismiss={() => setFullscreen(false)}
        />
      ) : null}
    </>
  );
});

/** Preview / Code, the same control in the message and full screen. */
function DiagramToggle({ view, onChange }: { view: DiagramView; onChange: (view: DiagramView) => void }) {
  return (
    <Tabs
      value={view}
      onValueChange={(next) => {
        haptics.selection();
        onChange(next as DiagramView);
      }}>
      <TabsList className="-ml-2 h-8 p-0.5">
        <TabsTrigger value="preview" className="px-3 py-0" hitSlop={TOGGLE_HIT_SLOP}>
          <Text className="text-[13px]">Preview</Text>
        </TabsTrigger>
        <TabsTrigger value="code" className="px-3 py-0" hitSlop={TOGGLE_HIT_SLOP}>
          <Text className="text-[13px]">Code</Text>
        </TabsTrigger>
      </TabsList>
    </Tabs>
  );
}
const TOGGLE_HIT_SLOP = { top: 8, bottom: 8 };

async function copySource(chart: string): Promise<void> {
  try {
    await Clipboard.setStringAsync(chart);
    haptics.success();
  } catch (error) {
    log.error('Failed to copy diagram source:', error);
  }
}

function DiagramPreview({ chart, diagram, onOpen }: { chart: string; diagram: MermaidDiagram; onOpen: () => void }) {
  const [width, setWidth] = useState(0);
  const [svgError, setSvgError] = useState(false);

  useEffect(() => {
    setSvgError(false);
  }, [diagram.svg]);

  const onLayout = useCallback((event: LayoutChangeEvent) => {
    setWidth(Math.round(event.nativeEvent.layout.width));
  }, []);
  const onSvgError = useCallback(() => {
    setSvgError(true);
  }, []);

  const height = width > 0 ? Math.min(PREVIEW_MAX_HEIGHT, mermaidDisplayHeight(diagram.viewBox, width)) : 0;
  const useInlineSvg = !svgError && canRenderMermaidInlineSvg(diagram.svg, diagram.viewBox);

  return (
    // Pressable, not Button: the whole diagram is the tap and long-press
    // target, and it must not dim or scale like a button.
    <Pressable
      onPress={onOpen}
      onLongPress={() => void copySource(chart)}
      accessibilityRole="imagebutton"
      accessibilityLabel="Diagram"
      accessibilityHint="Opens the diagram full screen. Long press copies its source."
      style={{
        minHeight: PREVIEW_MIN_HEIGHT,
        justifyContent: 'center',
        paddingHorizontal: PREVIEW_PADDING,
        paddingTop: 4,
        paddingBottom: PREVIEW_PADDING,
      }}>
      <View onLayout={onLayout} pointerEvents="none" style={{ height }}>
        {width > 0 && height > 0 ? (
          useInlineSvg ? (
            <SvgXml xml={sanitizeMermaidInlineSvg(diagram.svg)} width="100%" height={height} onError={onSvgError} />
          ) : (
            <WebView
              source={{ html: displayHtml(diagram.svg, { maxHeight: height }) }}
              originWhitelist={ORIGIN_WHITELIST}
              onShouldStartLoadWithRequest={allowInlineDocumentLoad}
              javaScriptEnabled={false}
              scrollEnabled={false}
              bounces={false}
              overScrollMode="never"
              showsVerticalScrollIndicator={false}
              showsHorizontalScrollIndicator={false}
              automaticallyAdjustContentInsets={false}
              contentInsetAdjustmentBehavior="never"
              // Android scales page text with the system font size; the height
              // above assumes the SVG's own metrics.
              textZoom={100}
              cacheEnabled={false}
              style={{ backgroundColor: 'transparent' }}
            />
          )
        ) : null}
      </View>
    </Pressable>
  );
}

/** Gorhom wants a stable array. */
const FULL_SCREEN = ['100%'];

/** Full screen: the diagram fitted to the screen with pinch zoom, or its source. Swipe the top down to close. */
function DiagramSheet({ chart, language, svg, isDark, initialView, onDismiss }: {
  chart: string;
  language: string;
  svg: string;
  isDark: boolean;
  initialView: DiagramView;
  onDismiss: () => void;
}) {
  const sheetRef = useRef<BottomSheetModal>(null);
  const insets = useSafeAreaInsets();
  const [view, setView] = useState(initialView);
  useEffect(() => {
    sheetRef.current?.present();
  }, []);
  return (
    <KortixBottomSheetModal
      ref={sheetRef}
      title="Diagram"
      titleTrailing={<CopyContentButton text={chart} label="Copy code" />}
      snapPoints={FULL_SCREEN}
      enableDynamicSizing={false}
      enablePanDownToClose
      enableContentPanningGesture={false}
      onDismiss={onDismiss}>
      <View className="items-center pb-3">
        <DiagramToggle view={view} onChange={setView} />
      </View>
      {view === 'code' ? (
        <SheetScrollView contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 16 }}>
          <WrappedCode code={chart} language={language} isDark={isDark} />
        </SheetScrollView>
      ) : (
        <WebView
          source={{ html: displayHtml(svg, { zoomable: true }) }}
          originWhitelist={ORIGIN_WHITELIST}
          onShouldStartLoadWithRequest={allowInlineDocumentLoad}
          javaScriptEnabled={false}
          scalesPageToFit
          setBuiltInZoomControls
          setDisplayZoomControls={false}
          textZoom={100}
          bounces={false}
          automaticallyAdjustContentInsets={false}
          contentInsetAdjustmentBehavior="never"
          cacheEnabled={false}
          style={{ flex: 1, marginHorizontal: 16, marginBottom: Math.max(insets.bottom, 16), backgroundColor: 'transparent' }}
        />
      )}
    </KortixBottomSheetModal>
  );
}
