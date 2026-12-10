'use client';

/**
 * The properties panel: a 280px column right of the stage (a sheet over it when the editor is
 * narrow). With nothing selected it edits the slide (background, layout, name, skip, notes) and
 * the deck theme (colors and fonts, the `:root` variables every slide reads). With elements
 * selected it shows a section per concern: Text, Image, Shape, Chart, Layout, Appearance,
 * Effects, Advanced. Values come from the rendered stage (computed style, measured boxes) and
 * the inline style; every field writes through one deck op, so a change is one undo step and a
 * scrub on a label is one step too.
 */

import { cn } from '@kortix/ui';
import { Button } from '@kortix/ui/button';
import { Disclosure, DisclosureContent, DisclosureTrigger } from '@kortix/ui/disclosure';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@kortix/ui/dropdown-menu';
import Hint from '@kortix/ui/hint';
import { Input } from '@kortix/ui/input';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@kortix/ui/input-group';
import { Popover, PopoverContent, PopoverTrigger } from '@kortix/ui/popover';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@kortix/ui/select';
import { Switch } from '@kortix/ui/switch';
import { Tabs, TabsList, TabsTrigger } from '@kortix/ui/tabs';
import {
  CaretRightIcon,
  CornersOutIcon,
  MinusIcon,
  PlusIcon,
  TextAlignCenterIcon,
  TextAlignJustifyIcon,
  TextAlignLeftIcon,
  TextAlignRightIcon,
  XIcon,
} from '@phosphor-icons/react';
import {
  useContext,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { CHART_MAX_LABELS, CHART_MAX_SERIES, CHART_TYPES, parseChartSpec, setChartSpec, type ChartSpec, type ChartType } from './deck-chart';
import { DeckStageContext, useDeck, useDeckStore } from './deck-context';
import { setImageFit, setShapeProps, shapeProps } from './deck-insert';
import { useDeckInsert } from './deck-insert-bar';
import { LAYOUTS, layoutById } from './deck-layouts';
import {
  applyLayout,
  elementKind,
  ensureFontLink,
  isSafeCssValue,
  parseDecls,
  renameSlide,
  setBoxes,
  setElementAttrs,
  setElementClass,
  setElementsStyle,
  setSkip,
  setSlideStyle,
  setTheme,
  type BoxEntry,
  type Deck,
  type DeckOpResult,
  type ElementBox,
  type ElementKind,
  type StylePatch,
} from './deck-model';
import {
  blurOf,
  colorField,
  familyOf,
  fitFromCss,
  fitToCss,
  fontChoice,
  formatCorners,
  formatNumber,
  formatShadows,
  formatSides,
  GOOGLE_FONTS,
  googleFontHref,
  lineHeightRatio,
  merge,
  MIXED,
  NEW_DROP_SHADOW,
  NEW_INNER_SHADOW,
  normalizeColorInput,
  parseCorners,
  parseNumber,
  parseShadows,
  parseSides,
  pxOf,
  resizeMode,
  resizePatch,
  scrubValue,
  stepValue,
  SYSTEM_FONTS,
  withBlur,
  type Four,
  type ImageFit,
  type ResizeMode,
  type Shadow,
} from './deck-properties-model';
import {
  containingBlock,
  detachStyle,
  frameOf,
  marginOf,
  measureBox,
  needsDetach,
  stageElement,
  stageSlide,
  toLocal,
} from './deck-stage-dom';
import { readTextStyles, readThemeColors, type ThemeColor } from './deck-text-session';
import { ColorPanel, TextStylePicker } from './deck-text-toolbar';

export const PANEL_W = 280;
const SECTIONS_KEY = 'kortix.deck.props.sections';
const EASE = { duration: 0.18, ease: [0.23, 1, 0.32, 1] as const };

type Mode = 'commit' | 'step' | 'scrub';
type Op = (deck: Deck) => DeckOpResult;

// ---------------------------------------------------------------------------
// Reading the selection

interface Read {
  id: string;
  kind: ElementKind;
  model: Element;
  inline: Map<string, string>;
  el: HTMLElement | null;
  cs: CSSStyleDeclaration | null;
  slide: HTMLElement | null;
}

/** Re-renders after every stage sync, so computed values are read from the current slide. */
function useStageVersion(): number {
  const bridge = useContext(DeckStageContext);
  return useSyncExternalStore(
    (fn) => bridge?.subscribe(fn) ?? (() => {}),
    () => bridge?.version() ?? 0,
    () => 0,
  );
}

function useStageDoc(): () => Document | null {
  const bridge = useContext(DeckStageContext);
  return () => bridge?.frame()?.contentDocument ?? null;
}

const css = (r: Read, prop: string) => r.cs?.getPropertyValue(prop) ?? '';
const inl = (r: Read, prop: string) => r.inline.get(prop) ?? '';

/** Apply `op` once per id, as one result (one undo step). */
function chain(deck: Deck, ids: readonly string[], op: (src: string | Deck, id: string) => DeckOpResult): DeckOpResult {
  let src: string | Deck = deck;
  const slides = new Set<string>();
  for (const id of ids) {
    const r = op(src, id);
    if (!r.slides.length) continue;
    r.slides.forEach((s) => slides.add(s));
    src = r.html;
  }
  return slides.size && typeof src === 'string' ? { html: src, slides: [...slides] } : { html: '', slides: [] };
}

/** The writer: one deck op, one history step (a scrub: one step for the whole drag). */
function useWrite(scope: string) {
  const store = useDeckStore();
  return (op: Op, field: string, mode: Mode = 'commit', scrub = 0) => {
    const s = store.getState();
    const result = op(s.deck);
    const key = `prop:${scope}:${field}`;
    if (mode === 'scrub') s.apply(result, { select: null, coalesce: `${key}#${scrub}`, hold: true });
    else if (mode === 'step') s.apply(result, { select: null, coalesce: key });
    else s.apply(result, { select: null });
  };
}

// ---------------------------------------------------------------------------
// Panel

export function DeckProperties({ overlay }: { overlay: boolean }) {
  const t = useTranslations('artifacts.deck');
  const ids = useDeck((s) => s.selection.elements);
  const setOpen = useDeck((s) => s.setPropertiesOpen);
  const deck = useDeck((s) => s.deck);
  const kinds = ids.map((id) => {
    const el = deck.element(id);
    return el ? elementKind(el) : null;
  });
  const slideIndex = useDeck((s) => s.slides.findIndex((x) => x.id === s.currentSlideId));
  const title = !ids.length
    ? t('slideNumber', { n: slideIndex + 1 })
    : ids.length === 1 && kinds[0]
      ? t(`elementKind.${kinds[0]}`)
      : t('elementsSelected', { n: ids.length });
  return (
    <aside
      aria-label={t('props.title')}
      data-testid="deck-properties"
      className={cn(
        'bg-background flex min-h-0 shrink-0 flex-col border-l',
        overlay && 'absolute inset-y-0 right-0 z-20 shadow-lg',
      )}
      style={{ width: PANEL_W }}
    >
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 pr-1.5 pl-3">
        <h2 className="truncate text-sm font-medium" data-testid="deck-props-title">
          {title}
        </h2>
        <Hint label={t('props.close')} side="bottom">
          <Button size="icon-sm" variant="ghost" aria-label={t('props.close')} onClick={() => setOpen(false)}>
            <XIcon />
          </Button>
        </Hint>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto pb-6">
        {ids.length ? <ElementProps ids={ids} /> : <SlideProps />}
      </div>
    </aside>
  );
}

// ---------------------------------------------------------------------------
// Building blocks

function readSections(): Record<string, boolean> {
  try {
    return JSON.parse(sessionStorage.getItem(SECTIONS_KEY) ?? '{}') as Record<string, boolean>;
  } catch {
    return {};
  }
}

/** A collapsible section; its open state lasts for the browser session. */
function Section({
  id,
  title,
  defaultOpen = true,
  action,
  children,
}: {
  id: string;
  title: string;
  defaultOpen?: boolean;
  action?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(() => readSections()[id] ?? defaultOpen);
  const change = (next: boolean) => {
    setOpen(next);
    try {
      sessionStorage.setItem(SECTIONS_KEY, JSON.stringify({ ...readSections(), [id]: next }));
    } catch {
      // Storage blocked: the state lasts until the panel closes.
    }
  };
  return (
    <section className="border-t first:border-t-0" data-testid={`deck-props-section-${id}`}>
      <Disclosure open={open} onOpenChange={change} transition={EASE}>
        <div className="flex h-9 items-center justify-between pr-1.5 pl-3">
          <DisclosureTrigger>
            <button
              type="button"
              className="text-foreground flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs font-medium outline-none focus-visible:underline"
            >
              <CaretRightIcon
                aria-hidden
                weight="bold"
                className="text-muted-foreground size-3 shrink-0 transition-transform duration-normal motion-reduce:transition-none data-[open=true]:rotate-90"
                data-open={open}
              />
              {title}
            </button>
          </DisclosureTrigger>
          {action}
        </div>
        <DisclosureContent contentClassName="flex flex-col gap-2 px-3 pt-0.5 pb-3">{children}</DisclosureContent>
      </Disclosure>
    </section>
  );
}

/** A label left, the control right. */
function Row({ label, htmlFor, children }: { label: string; htmlFor?: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <label htmlFor={htmlFor} className="text-muted-foreground w-20 shrink-0 truncate text-xs">
        {label}
      </label>
      <div className="flex min-w-0 flex-1 items-center gap-1.5">{children}</div>
    </div>
  );
}

const Pair = ({ children }: { children: ReactNode }) => <div className="grid grid-cols-2 gap-2">{children}</div>;

let scrubSeq = 0;

/**
 * A numeric field: drag its label to scrub (⇧ ×10, ⌥ ×0.1), ↑/↓ step (⇧ ±10), Enter commits,
 * Esc reverts. Shows "Mixed" when the selection disagrees.
 */
function NumberField({
  label,
  name,
  value,
  unit,
  min,
  max,
  onChange,
  testId,
}: {
  /** The short label drawn in the field (X, W, a glyph). */
  label: ReactNode;
  /** The accessible name. */
  name: string;
  /** A number as text, '' (none) or MIXED. */
  value: string;
  unit?: string;
  min?: number;
  max?: number;
  onChange: (n: number, mode: Mode, scrub: number) => void;
  testId?: string;
}) {
  const t = useTranslations('artifacts.deck');
  const mixed = value === MIXED;
  const shown = mixed ? '' : value;
  // The typed text while the field is being edited; null shows the value.
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? shown;
  const setText = (v: string) => setDraft(v);
  const reset = () => setDraft(null);
  const range = { min, max };
  const current = () => parseNumber(text)?.n ?? parseNumber(shown)?.n ?? 0;
  const drag = useRef<{ x: number; start: number; seq: number; moved: boolean } | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const commit = () => {
    const p = parseNumber(text);
    if (!p || text === shown) {
      reset();
      return;
    }
    const n = Math.min(max ?? Infinity, Math.max(min ?? -Infinity, p.n));
    onChange(n, 'commit', 0);
    reset();
  };
  return (
    <InputGroup data-testid={testId}>
      <InputGroupAddon
        className="text-muted-foreground cursor-ew-resize touch-none pr-0 text-xs font-normal"
        aria-hidden
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          scrubSeq += 1;
          drag.current = { x: e.clientX, start: current(), seq: scrubSeq, moved: false };
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d) return;
          const dx = Math.round(e.clientX - d.x);
          if (!d.moved && Math.abs(dx) < 2) return;
          d.moved = true;
          const n = scrubValue(d.start, dx, { shift: e.shiftKey, alt: e.altKey }, range);
          setText(formatNumber(n));
          onChange(n, 'scrub', d.seq);
        }}
        onPointerUp={(e) => {
          const d = drag.current;
          drag.current = null;
          if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
          if (d && !d.moved) input.current?.focus();
          else reset();
        }}
        onPointerCancel={() => {
          drag.current = null;
        }}
      >
        {label}
      </InputGroupAddon>
      <InputGroupInput
        ref={input}
        value={text}
        placeholder={mixed ? t('props.mixed') : undefined}
        aria-label={name}
        inputMode="decimal"
        spellCheck={false}
        className="min-w-0 text-xs tabular-nums"
        onFocus={(e) => {
          e.currentTarget.select();
        }}
        onBlur={() => {
          commit();
          reset();
        }}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commit();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            reset();
          } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault();
            const n = stepValue(current(), e.key === 'ArrowUp' ? 1 : -1, { shift: e.shiftKey, alt: e.altKey }, range);
            onChange(n, 'step', 0);
            reset();
          }
        }}
      />
      {unit ? (
        <InputGroupAddon align="inline-end" className="text-muted-foreground pl-0 text-xs font-normal">
          {unit}
        </InputGroupAddon>
      ) : null}
    </InputGroup>
  );
}

/** A free CSS value: Enter or leaving the field commits; a value that is not one CSS value is refused. */
function TextField({
  name,
  value,
  placeholder,
  onCommit,
  testId,
}: {
  name: string;
  value: string;
  placeholder?: string;
  onCommit: (value: string) => void;
  testId?: string;
}) {
  const t = useTranslations('artifacts.deck');
  const mixed = value === MIXED;
  const shown = mixed ? '' : value;
  // The typed text while the field is being edited; null shows the value.
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? shown;
  const setText = (v: string) => setDraft(v);
  const [invalid, setInvalid] = useState(false);
  const reset = () => {
    setDraft(null);
    setInvalid(false);
  };
  const commit = () => {
    if (text !== shown) {
      if (text.trim() && !isSafeCssValue(text.trim())) {
        setInvalid(true);
        return;
      }
      onCommit(text.trim());
    }
    reset();
  };
  return (
    <Input
      value={text}
      aria-label={name}
      aria-invalid={invalid}
      placeholder={mixed ? t('props.mixed') : placeholder}
      spellCheck={false}
      className="min-w-0 font-mono text-xs"
      data-testid={testId}
      onBlur={() => {
        commit();
        reset();
      }}
      onChange={(e) => {
        setText(e.target.value);
        setInvalid(false);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commit();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          reset();
          setInvalid(false);
        }
      }}
    />
  );
}

/**
 * A color: a swatch that opens the shared color panel (theme swatches, recent, hex, Default or
 * None) and a field for hex, `--var`, `rgb()` or a name.
 */
function ColorField({
  name,
  value,
  display,
  theme,
  onChange,
  noneLabel,
  placeholder,
  testId,
}: {
  name: string;
  /** CSS as written, or MIXED. */
  value: string;
  /** What the swatch paints (the computed color). */
  display?: string;
  theme: () => ThemeColor[];
  onChange: (value: string | null) => void;
  noneLabel?: string;
  placeholder?: string;
  testId?: string;
}) {
  const t = useTranslations('artifacts.deck');
  const store = useDeckStore();
  const [open, setOpen] = useState(false);
  const [colors, setColors] = useState<ThemeColor[]>([]);
  const mixed = value === MIXED;
  const shown = mixed ? '' : value;
  // The typed text while the field is being edited; null shows the value.
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? shown;
  const setText = (v: string) => setDraft(v);
  const [invalid, setInvalid] = useState(false);
  const reset = () => {
    setDraft(null);
    setInvalid(false);
  };
  const commit = () => {
    if (text !== shown) {
      const v = text.trim() ? normalizeColorInput(text) : null;
      if (text.trim() && !v) {
        setInvalid(true);
        return;
      }
      onChange(v);
    }
    reset();
  };
  const stageDoc = useStageDoc();
  // A theme variable paints as the stage resolves it: the panel's own page has no deck theme.
  const resolve = (v: string) => {
    const name = /^var\(\s*(--[\w-]+)/.exec(v)?.[1];
    if (!name) return v;
    const root = stageDoc()?.documentElement;
    return (root && root.ownerDocument.defaultView?.getComputedStyle(root).getPropertyValue(name).trim()) || undefined;
  };
  const paint = mixed ? undefined : resolve(display || shown) || undefined;
  const none = !mixed && (shown === '' || shown === 'none' || shown === 'transparent');
  return (
    <InputGroup data-testid={testId} aria-invalid={invalid}>
      <InputGroupAddon className="pr-0">
        <Popover
          modal={false}
          open={open}
          onOpenChange={(next) => {
            setOpen(next);
            if (next) setColors(theme());
          }}
        >
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label={t('props.pickColor', { name })}
              className={cn(
                'size-4.5 shrink-0 rounded-sm border outline-none focus-visible:ring-2 focus-visible:ring-ring',
                (mixed || none) && 'bg-[linear-gradient(135deg,transparent_45%,var(--border)_45%,var(--border)_55%,transparent_55%)]',
              )}
              style={paint && !none ? { background: paint } : undefined}
            />
          </PopoverTrigger>
          <PopoverContent side="left" align="start" className="w-64" aria-label={name}>
            <ColorPanel
              store={store}
              theme={colors}
              current={mixed ? null : shown}
              noneLabel={noneLabel}
              onPick={(v) => {
                setOpen(false);
                onChange(v === null && noneLabel ? 'none' : v);
              }}
            />
          </PopoverContent>
        </Popover>
      </InputGroupAddon>
      <InputGroupInput
        value={text}
        aria-label={name}
        aria-invalid={invalid}
        placeholder={mixed ? t('props.mixed') : placeholder}
        spellCheck={false}
        className="min-w-0 font-mono text-xs"
        onBlur={() => {
          commit();
          reset();
        }}
        onChange={(e) => {
          setText(e.target.value);
          setInvalid(false);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commit();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            reset();
            setInvalid(false);
          }
        }}
      />
    </InputGroup>
  );
}

/** One of a few choices, as a segmented control. */
function Segments<T extends string>({
  name,
  value,
  options,
  onChange,
  testId,
}: {
  name: string;
  value: T | typeof MIXED | '';
  options: { value: T; label: string; icon?: ReactNode }[];
  onChange: (value: T) => void;
  testId?: string;
}) {
  return (
    <Tabs value={value === MIXED ? '' : value} onValueChange={(v) => onChange(v as T)}>
      <TabsList aria-label={name} className="w-full" data-testid={testId}>
        {options.map((o) => (
          <TabsTrigger
            key={o.value}
            value={o.value}
            aria-label={o.icon ? o.label : undefined}
            title={o.icon ? o.label : undefined}
            className="min-w-0 flex-1 px-1 text-xs"
          >
            {o.icon ?? o.label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}

function SelectField({
  name,
  value,
  placeholder,
  onChange,
  children,
  testId,
}: {
  name: string;
  value: string;
  placeholder?: string;
  onChange: (value: string) => void;
  children: ReactNode;
  testId?: string;
}) {
  const t = useTranslations('artifacts.deck');
  return (
    <Select value={value === MIXED || value === '' ? undefined : value} onValueChange={onChange}>
      <SelectTrigger aria-label={name} className="w-full min-w-0 text-xs" data-testid={testId}>
        <SelectValue placeholder={value === MIXED ? t('props.mixed') : placeholder} />
      </SelectTrigger>
      <SelectContent>{children}</SelectContent>
    </Select>
  );
}

/** Four sides (or corners) behind one "all" field, with a button that shows each. */
function FourField({
  name,
  value,
  labels,
  split,
  onSplit,
  onChange,
  min,
  testId,
}: {
  name: string;
  /** Each side as px text or MIXED. */
  value: [string, string, string, string];
  labels: [string, string, string, string];
  split: boolean;
  onSplit: (split: boolean) => void;
  onChange: (sides: (number | null)[], mode: Mode, scrub: number) => void;
  min?: number;
  testId?: string;
}) {
  const t = useTranslations('artifacts.deck');
  const all = value.every((v) => v === value[0]) ? value[0] : MIXED;
  return (
    <div className="flex flex-col gap-2" data-testid={testId}>
      <div className="flex items-center gap-1.5">
        <div className="min-w-0 flex-1">
          <NumberField
            label={<CornersOutIcon aria-hidden />}
            name={name}
            value={all}
            unit="px"
            min={min}
            onChange={(n, mode, scrub) => onChange([n, n, n, n], mode, scrub)}
          />
        </div>
        <Hint label={t('props.eachSide')} side="bottom">
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t('props.eachSide')}
            aria-pressed={split}
            className="aria-pressed:bg-accent"
            onClick={() => onSplit(!split)}
          >
            <PlusIcon className={cn('duration-normal transition-transform motion-reduce:transition-none', split && 'rotate-45')} />
          </Button>
        </Hint>
      </div>
      {split ? (
        <Pair>
          {value.map((v, i) => (
            <NumberField
              key={labels[i]}
              label={labels[i].slice(0, 1)}
              name={`${name}: ${labels[i]}`}
              value={v}
              unit="px"
              min={min}
              onChange={(n, mode, scrub) => onChange(value.map((_, j) => (j === i ? n : null)), mode, scrub)}
            />
          ))}
        </Pair>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Element sections

const SHAPE_KINDS = new Set<ElementKind>(['shape']);
const TEXTISH = new Set<ElementKind>(['text', 'table']);

function ElementProps({ ids }: { ids: string[] }) {
  const t = useTranslations('artifacts.deck');
  const version = useStageVersion();
  const stageDoc = useStageDoc();
  const deck = useDeck((s) => s.deck);
  const current = useDeck((s) => s.currentSlideId);
  const reads = useMemo<Read[]>(() => {
    const doc = stageDoc();
    const slide = doc ? stageSlide(doc, current) : null;
    return ids.flatMap((id) => {
      const model = deck.element(id);
      if (!model) return [];
      const el = slide ? stageElement(slide, id) : null;
      const view = el?.ownerDocument.defaultView;
      return [
        {
          id,
          kind: elementKind(model),
          model,
          inline: parseDecls(model.getAttribute('style') ?? ''),
          el,
          cs: el && view ? view.getComputedStyle(el) : null,
          slide,
        },
      ];
    });
    // `version`: the stage synced, computed values changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids, deck, current, version]);
  const scope = ids.join(',');
  const write = useWrite(scope);
  const theme = () => readThemeColors(stageDoc(), deck.theme().vars);
  if (!reads.length) return null;
  const kinds = new Set(reads.map((r) => r.kind));
  const only = kinds.size === 1 ? [...kinds][0] : null;
  const style = (patch: StylePatch): Op => (d) => setElementsStyle(d, ids, patch);
  const ctx: SectionCtx = { reads, ids, write, style, theme };
  return (
    <>
      {[...kinds].every((k) => TEXTISH.has(k)) ? <TextSection {...ctx} /> : null}
      {only === 'image' ? <ImageSection {...ctx} /> : null}
      {only && SHAPE_KINDS.has(only) && reads.every((r) => shapeProps(r.model)) ? <ShapeSection {...ctx} /> : null}
      {only === 'chart' && reads.length === 1 ? <ChartSection read={reads[0]} write={write} /> : null}
      <LayoutSection {...ctx} />
      <AppearanceSection {...ctx} />
      <EffectsSection {...ctx} />
      <AdvancedSection {...ctx} />
      <p className="sr-only" aria-live="polite">
        {t('props.editing', { n: reads.length })}
      </p>
    </>
  );
}

interface SectionCtx {
  reads: Read[];
  ids: string[];
  write: ReturnType<typeof useWrite>;
  style: (patch: StylePatch) => Op;
  theme: () => ThemeColor[];
}

const px = (v: string) => {
  const n = pxOf(v);
  return n === null ? '' : formatNumber(n);
};

function TextSection({ reads, ids, write, style, theme }: SectionCtx) {
  const t = useTranslations('artifacts.deck');
  const deck = useDeck((s) => s.deck);
  const current = useDeck((s) => s.currentSlideId);
  const stageDoc = useStageDoc();
  const names = deck.theme().textStyles.map((s) => s.name);
  const textStyle = merge(reads.map((r) => [...r.model.classList].find((c) => c.startsWith('ts-'))?.slice(3) ?? ''));
  const family = merge(
    reads.map((r) => {
      const v = inl(r, 'font-family');
      if (v === 'var(--font-display)') return 'theme:display';
      if (v === 'var(--font-body)') return 'theme:body';
      const choice = fontChoice(v || css(r, 'font-family'));
      return choice ? `font:${choice.family}` : `other:${familyOf(css(r, 'font-family'))}`;
    }),
  );
  const weight = merge(reads.map((r) => css(r, 'font-weight')));
  const size = merge(reads.map((r) => px(css(r, 'font-size'))));
  const lh = merge(
    reads.map((r) => formatNumber(lineHeightRatio(inl(r, 'line-height') || css(r, 'line-height'), pxOf(css(r, 'font-size')) ?? 0))),
  );
  const ls = merge(reads.map((r) => px(css(r, 'letter-spacing') === 'normal' ? '0px' : css(r, 'letter-spacing'))));
  const color = merge(reads.map((r) => colorField(inl(r, 'color'), css(r, 'color'))));
  const align = merge(
    reads.map((r) => {
      const a = css(r, 'text-align');
      return a === 'center' || a === 'justify' ? a : a === 'right' || a === 'end' ? 'right' : 'left';
    }),
  );
  const resize = merge(
    reads.map((r) => resizeMode({ fit: r.model.getAttribute('data-fit') === 'shrink', height: inl(r, 'height') })),
  ) as ResizeMode | typeof MIXED;

  const setFont = (value: string) => {
    if (value.startsWith('other:')) return;
    const stack = value === 'theme:display' ? 'var(--font-display)' : value === 'theme:body' ? 'var(--font-body)' : null;
    const choice = stack ? null : [...SYSTEM_FONTS, ...GOOGLE_FONTS].find((f) => `font:${f.family}` === value);
    write((d) => {
      const base = choice?.google ? ensureFontLink(d, googleFontHref(choice.family)) : null;
      const src = base?.slides.length ? base.html : d;
      const r = setElementsStyle(src, ids, { 'font-family': stack ?? choice?.stack ?? null });
      return r.slides.length || !base?.slides.length ? r : base;
    }, 'font-family');
  };

  const setResize = (mode: ResizeMode) =>
    write(
      (d) =>
        chain(d, ids, (src, id) => {
          const r = reads.find((x) => x.id === id);
          const h = r?.el && r.slide ? measureBox(r.el, r.slide).h : 0;
          const patch = resizePatch(mode, h);
          const model = (typeof src === 'string' ? null : src)?.element(id) ?? r?.model;
          const base = model?.getAttribute('data-fit-base');
          const wasFit = model?.getAttribute('data-fit') === 'shrink';
          const extra: StylePatch = wasFit && !patch.fit ? { 'font-size': base || null } : {};
          const styled = setElementsStyle(src, [id], { ...patch.style, ...extra });
          return setElementAttrs(
            styled.slides.length ? styled.html : src,
            id,
            patch.fit
              ? { 'data-fit': 'shrink' }
              : { 'data-fit': null, 'data-fit-size': null, 'data-fit-base': null },
          );
        }),
      'resize',
    );

  return (
    <Section id="text" title={t('props.text')}>
      <TextStylePicker
        field
        mixed={textStyle === MIXED}
        current={textStyle === MIXED ? null : textStyle || null}
        read={() => readTextStyles(stageDoc(), current, names)}
        onPick={(name) =>
          write(
            (d) =>
              chain(d, ids, (src, id) => {
                const model = (typeof src === 'string' ? null : src)?.element(id) ?? deck.element(id);
                const old = model ? [...model.classList].filter((c) => c.startsWith('ts-')) : [];
                const add = name ? [`ts-${name}`] : [];
                return setElementClass(src, id, add, old.filter((c) => !add.includes(c)));
              }),
            'text-style',
          )
        }
      />
      <SelectField name={t('props.font')} value={family} onChange={setFont} testId="deck-props-font">
        <SelectGroup>
          <SelectLabel>{t('props.fontsTheme')}</SelectLabel>
          <SelectItem value="theme:display">{t('props.fontDisplay')}</SelectItem>
          <SelectItem value="theme:body">{t('props.fontBody')}</SelectItem>
        </SelectGroup>
        {fontItems(t)}
        {family.startsWith('other:') ? <SelectItem value={family}>{family.slice(6)}</SelectItem> : null}
      </SelectField>
      <Pair>
        <SelectField
          name={t('props.weight')}
          value={weight}
          onChange={(v) => write(style({ 'font-weight': v }), 'font-weight')}
          testId="deck-props-weight"
        >
          {['300', '400', '500', '600', '700', '800'].map((w) => (
            <SelectItem key={w} value={w}>
              {t(`props.weights.w${w}`)}
            </SelectItem>
          ))}
          {weight !== MIXED && weight && !['300', '400', '500', '600', '700', '800'].includes(weight) ? (
            <SelectItem value={weight}>{weight}</SelectItem>
          ) : null}
        </SelectField>
        <NumberField
          label={t('props.sizeShort')}
          name={t('props.size')}
          value={size}
          unit="px"
          min={1}
          max={2000}
          testId="deck-props-font-size"
          onChange={(n, mode, seq) => write(style({ 'font-size': `${formatNumber(n)}px` }), 'font-size', mode, seq)}
        />
        <NumberField
          label={t('props.lineHeightShort')}
          name={t('props.lineHeight')}
          value={lh}
          min={0.5}
          max={10}
          testId="deck-props-line-height"
          onChange={(n, mode, seq) => write(style({ 'line-height': formatNumber(n) }), 'line-height', mode, seq)}
        />
        <NumberField
          label={t('props.letterSpacingShort')}
          name={t('props.letterSpacing')}
          value={ls}
          unit="px"
          testId="deck-props-letter-spacing"
          onChange={(n, mode, seq) =>
            write(style({ 'letter-spacing': `${formatNumber(n)}px` }), 'letter-spacing', mode, seq)
          }
        />
      </Pair>
      <ColorField
        name={t('props.color')}
        value={color}
        theme={theme}
        testId="deck-props-color"
        onChange={(v) => write(style({ color: v }), 'color')}
      />
      <Segments
        name={t('props.align')}
        value={align as 'left' | 'center' | 'right' | 'justify' | typeof MIXED}
        testId="deck-props-align"
        onChange={(v) => write(style({ 'text-align': v }), 'text-align')}
        options={[
          { value: 'left', label: t('text.alignLeft'), icon: <TextAlignLeftIcon aria-hidden /> },
          { value: 'center', label: t('text.alignCenter'), icon: <TextAlignCenterIcon aria-hidden /> },
          { value: 'right', label: t('text.alignRight'), icon: <TextAlignRightIcon aria-hidden /> },
          { value: 'justify', label: t('text.alignJustify'), icon: <TextAlignJustifyIcon aria-hidden /> },
        ]}
      />
      {reads.every((r) => r.kind === 'text') ? (
        <Segments
          name={t('props.resize')}
          value={resize}
          testId="deck-props-resize"
          onChange={setResize}
          options={[
            { value: 'fixed', label: t('props.resizeFixed') },
            { value: 'auto', label: t('props.resizeAuto') },
            { value: 'shrink', label: t('props.resizeShrink') },
          ]}
        />
      ) : null}
    </Section>
  );
}

/** The font choices, as plain elements: the select reads labels from its JSX tree. */
function fontItems(t: (key: string) => string) {
  return (
    <>
      <SelectGroup>
        <SelectLabel>{t('props.fontsSystem')}</SelectLabel>
        {SYSTEM_FONTS.map((f) => (
          <SelectItem key={f.family} value={`font:${f.family}`}>
            <span style={{ fontFamily: f.stack }}>{f.family}</span>
          </SelectItem>
        ))}
      </SelectGroup>
      <SelectGroup>
        <SelectLabel>{t('props.fontsWeb')}</SelectLabel>
        {GOOGLE_FONTS.map((f) => (
          <SelectItem key={f.family} value={`font:${f.family}`}>
            {f.family}
          </SelectItem>
        ))}
      </SelectGroup>
    </>
  );
}

function ImageSection({ reads, ids, write }: SectionCtx) {
  const t = useTranslations('artifacts.deck');
  const fit = merge(
    reads.map((r) => {
      const img = r.el?.localName === 'img' ? r.el : r.el?.querySelector('img');
      const view = img?.ownerDocument.defaultView;
      return fitFromCss(img && view ? view.getComputedStyle(img).objectFit : 'fill');
    }),
  ) as ImageFit | typeof MIXED;
  return (
    <Section id="image" title={t('props.image')}>
      <Segments
        name={t('props.fit')}
        value={fit}
        testId="deck-props-fit"
        onChange={(v) => write((d) => chain(d, ids, (src, id) => setImageFit(src, id, fitToCss(v))), 'object-fit')}
        options={[
          { value: 'fill', label: t('props.fitFill') },
          { value: 'fit', label: t('props.fitFit') },
          { value: 'crop', label: t('props.fitCrop') },
        ]}
      />
    </Section>
  );
}

function ShapeSection({ reads, ids, write, theme }: SectionCtx) {
  const t = useTranslations('artifacts.deck');
  const props = reads.map((r) => shapeProps(r.model)!);
  const fill = merge(props.map((p) => p.fill ?? 'none'));
  const stroke = merge(props.map((p) => p.stroke ?? 'none'));
  const width = merge(props.map((p) => (p.strokeWidth === null ? '0' : formatNumber(p.strokeWidth))));
  const rects = reads.every((r) => r.model.getAttribute('data-shape') === 'rect');
  const radius = merge(props.map((p) => formatNumber(p.radius ?? 0)));
  const lines = reads.every((r) => ['line', 'arrow'].includes(r.model.getAttribute('data-shape') ?? ''));
  const set = (p: Parameters<typeof setShapeProps>[2], field: string, mode: Mode = 'commit', seq = 0) =>
    write((d) => chain(d, ids, (src, id) => setShapeProps(src, id, p)), field, mode, seq);
  return (
    <Section id="shape" title={t('props.shape')}>
      {lines ? null : (
        <Row label={t('props.fill')}>
          <ColorField
            name={t('props.fill')}
            value={fill}
            theme={theme}
            noneLabel={t('props.none')}
            testId="deck-props-shape-fill"
            onChange={(v) => set({ fill: v ?? 'none' }, 'shape-fill')}
          />
        </Row>
      )}
      <Row label={t('props.stroke')}>
        <ColorField
          name={t('props.stroke')}
          value={stroke}
          theme={theme}
          noneLabel={t('props.none')}
          testId="deck-props-shape-stroke"
          onChange={(v) => set({ stroke: v ?? 'none' }, 'shape-stroke')}
        />
      </Row>
      <Pair>
        <NumberField
          label={t('props.strokeWidthShort')}
          name={t('props.strokeWidth')}
          value={width}
          unit="px"
          min={0}
          max={200}
          testId="deck-props-shape-width"
          onChange={(n, mode, seq) => set({ strokeWidth: n }, 'shape-width', mode, seq)}
        />
        {rects ? (
          <NumberField
            label={t('props.radiusShort')}
            name={t('props.radius')}
            value={radius}
            unit="px"
            min={0}
            max={1000}
            testId="deck-props-shape-radius"
            onChange={(n, mode, seq) => set({ radius: n }, 'shape-radius', mode, seq)}
          />
        ) : null}
      </Pair>
    </Section>
  );
}

function ChartSection({ read, write }: { read: Read; write: ReturnType<typeof useWrite> }) {
  const t = useTranslations('artifacts.deck');
  const spec = parseChartSpec(read.model.getAttribute('data-chart'));
  if (!spec) return null;
  const commit = (next: ChartSpec, field: string) => write((d) => setChartSpec(d, read.id, next), field);
  const pie = spec.type === 'pie' || spec.type === 'donut';
  return (
    <Section id="chart" title={t('props.chart')}>
      <SelectField
        name={t('props.chartType')}
        value={spec.type}
        testId="deck-props-chart-type"
        onChange={(v) => commit({ ...spec, type: v as ChartType }, 'chart-type')}
      >
        {CHART_TYPES.map((type) => (
          <SelectItem key={type} value={type}>
            {t(`insert.chartType.${type}`)}
          </SelectItem>
        ))}
      </SelectField>
      <ChartGrid spec={spec} pie={pie} onCommit={(next) => commit(next, 'chart-data')} />
    </Section>
  );
}

/** The chart's data: a labels column and one column per series. */
function ChartGrid({ spec, pie, onCommit }: { spec: ChartSpec; pie: boolean; onCommit: (spec: ChartSpec) => void }) {
  const t = useTranslations('artifacts.deck');
  const rows = spec.labels.length;
  const setLabel = (i: number, v: string) => onCommit({ ...spec, labels: spec.labels.map((l, j) => (j === i ? v : l)) });
  const setName = (k: number, v: string) =>
    onCommit({ ...spec, series: spec.series.map((s, j) => (j === k ? { ...s, name: v } : s)) });
  const setValue = (k: number, i: number, v: number) =>
    onCommit({
      ...spec,
      series: spec.series.map((s, j) => {
        if (j !== k) return s;
        const values = Array.from({ length: rows }, (_, r) => s.values[r] ?? 0);
        values[i] = v;
        return { ...s, values };
      }),
    });
  const addRow = () =>
    onCommit({
      ...spec,
      labels: [...spec.labels, t('props.chartNewLabel', { n: rows + 1 })],
      series: spec.series.map((s) => ({ ...s, values: [...Array.from({ length: rows }, (_, r) => s.values[r] ?? 0), 0] })),
    });
  const removeRow = (i: number) =>
    onCommit({
      ...spec,
      labels: spec.labels.filter((_, j) => j !== i),
      series: spec.series.map((s) => ({ ...s, values: s.values.filter((_, j) => j !== i) })),
    });
  const addSeries = () =>
    onCommit({
      ...spec,
      series: [...spec.series, { name: t('insert.chartSeries', { n: spec.series.length + 1 }), values: spec.labels.map(() => 0) }],
    });
  const removeSeries = (k: number) => onCommit({ ...spec, series: spec.series.filter((_, j) => j !== k) });
  const canAddSeries = !pie && spec.series.length < CHART_MAX_SERIES;
  return (
    <div className="flex flex-col gap-1.5" data-testid="deck-props-chart-grid">
      <div className="-mx-3 overflow-x-auto px-3">
        <table className="border-separate border-spacing-1 text-xs">
          <thead>
            <tr>
              <th scope="col" className="text-muted-foreground px-1 text-left font-normal">
                {t('props.chartLabel')}
              </th>
              {spec.series.map((s, k) => (
                <th key={k} scope="col" className="min-w-24 font-normal">
                  <div className="flex items-center gap-0.5">
                    <CellInput value={s.name} name={t('props.seriesName', { n: k + 1 })} onCommit={(v) => setName(k, v)} />
                    {spec.series.length > 1 ? (
                      <Hint label={t('props.removeSeries', { name: s.name })} side="bottom">
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          aria-label={t('props.removeSeries', { name: s.name })}
                          onClick={() => removeSeries(k)}
                        >
                          <MinusIcon />
                        </Button>
                      </Hint>
                    ) : null}
                  </div>
                </th>
              ))}
              <th />
            </tr>
          </thead>
          <tbody>
            {spec.labels.map((label, i) => (
              <tr key={i}>
                <td className="min-w-20">
                  <CellInput value={label} name={t('props.rowLabel', { n: i + 1 })} onCommit={(v) => setLabel(i, v)} />
                </td>
                {spec.series.map((s, k) => (
                  <td key={k}>
                    <CellInput
                      numeric
                      value={formatNumber(s.values[i] ?? 0)}
                      name={t('props.cellValue', { series: s.name, label })}
                      onCommit={(v) => setValue(k, i, Number(v))}
                    />
                  </td>
                ))}
                <td>
                  {rows > 1 ? (
                    <Hint label={t('props.removeRow', { label })} side="bottom">
                      <Button size="icon-xs" variant="ghost" aria-label={t('props.removeRow', { label })} onClick={() => removeRow(i)}>
                        <MinusIcon />
                      </Button>
                    </Hint>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex items-center gap-1">
        <Button size="xs" variant="ghost" disabled={rows >= CHART_MAX_LABELS} onClick={addRow} data-testid="deck-props-chart-add-row">
          <PlusIcon aria-hidden />
          {t('props.addRow')}
        </Button>
        {pie ? null : (
          <Button size="xs" variant="ghost" disabled={!canAddSeries} onClick={addSeries} data-testid="deck-props-chart-add-series">
            <PlusIcon aria-hidden />
            {t('props.addSeries')}
          </Button>
        )}
      </div>
    </div>
  );
}

/** A grid cell: commits on Enter or blur; a value cell takes numbers only. */
function CellInput({
  value,
  name,
  numeric = false,
  onCommit,
}: {
  value: string;
  name: string;
  numeric?: boolean;
  onCommit: (value: string) => void;
}) {
  // The typed text while the field is being edited; null shows the value.
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? value;
  const setText = (v: string) => setDraft(v);
  const reset = () => setDraft(null);
  const commit = () => {
    if (text !== value) {
      const n = Number(text.replace(/[\s,]/g, ''));
      if (!numeric) onCommit(text.slice(0, 80));
      else if (text.trim() && Number.isFinite(n)) onCommit(String(n));
    }
    reset();
  };
  return (
    <input
      value={text}
      aria-label={name}
      inputMode={numeric ? 'decimal' : undefined}
      spellCheck={false}
      className={cn(
        'hover:bg-foreground/5 focus:bg-background focus:ring-ring/30 h-7 w-full min-w-0 rounded-sm bg-transparent px-1.5 text-xs outline-none focus:ring-2',
        numeric && 'text-right tabular-nums',
      )}
      onFocus={(e) => {
        e.currentTarget.select();
      }}
      onBlur={() => {
        commit();
        reset();
      }}
      onChange={(e) => setText(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commit();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          reset();
        }
      }}
    />
  );
}

function LayoutSection({ reads, ids, write }: SectionCtx) {
  const t = useTranslations('artifacts.deck');
  const [padSplit, setPadSplit] = useState(false);
  const [marginSplit, setMarginSplit] = useState(false);
  const boxes = reads.map((r) => (r.el && r.slide ? measureBox(r.el, r.slide) : null));
  const boxField = (k: keyof ElementBox) =>
    merge(boxes.map((b) => (b ? formatNumber(k === 'rotate' ? b.rotate : b[k]) : '')));
  const setBox = (k: keyof ElementBox, n: number, mode: Mode, seq: number) =>
    write(
      (d) => {
        const entries: BoxEntry[] = [];
        reads.forEach((r, i) => {
          const start = boxes[i];
          if (!r.el || !r.slide || !start) return;
          const next = { ...start, [k]: k === 'w' || k === 'h' ? Math.max(1, n) : n };
          const detach = needsDetach(r.el);
          const margin = detach ? { x: 0, y: 0 } : marginOf(r.el);
          const local = toLocal(next, frameOf(containingBlock(r.el, r.slide), r.slide));
          const round = (v: number) => Math.round(v * 100) / 100;
          entries.push({
            id: r.id,
            box: {
              x: round(local.x - margin.x),
              y: round(local.y - margin.y),
              w: round(local.w),
              h: round(local.h),
              rotate: round(local.rotate),
            },
            style: detach ? detachStyle(r.el) : undefined,
          });
        });
        return setBoxes(d, entries);
      },
      `box-${k}`,
      mode,
      seq,
    );
  const sides = (prop: 'padding' | 'margin'): [string, string, string, string] => {
    const per = reads.map((r) => parseSides(inl(r, prop) || [`${prop}-top`, `${prop}-right`, `${prop}-bottom`, `${prop}-left`].map((p) => css(r, p)).join(' ')));
    return [0, 1, 2, 3].map((i) => merge(per.map((s) => px(s[i])))) as [string, string, string, string];
  };
  const setSides = (prop: 'padding' | 'margin', next: (number | null)[], mode: Mode, seq: number) =>
    write(
      (d) =>
        chain(d, ids, (src, id) => {
          const r = reads.find((x) => x.id === id)!;
          const cur = parseSides(
            inl(r, prop) || [`${prop}-top`, `${prop}-right`, `${prop}-bottom`, `${prop}-left`].map((p) => css(r, p)).join(' '),
          );
          const four = cur.map((v, i) => (next[i] === null ? v : `${formatNumber(next[i]!)}px`)) as Four;
          return setElementsStyle(src, [id], {
            [prop]: formatSides(four),
            [`${prop}-top`]: null,
            [`${prop}-right`]: null,
            [`${prop}-bottom`]: null,
            [`${prop}-left`]: null,
          });
        }),
      prop,
      mode,
      seq,
    );
  const sideLabels: [string, string, string, string] = [t('props.top'), t('props.right'), t('props.bottom'), t('props.left')];
  const margin = sides('margin');
  return (
    <Section id="layout" title={t('props.layout')}>
      <Pair>
        <NumberField label="X" name="X" value={boxField('x')} unit="px" testId="deck-props-x" onChange={(n, m, s) => setBox('x', n, m, s)} />
        <NumberField label="Y" name="Y" value={boxField('y')} unit="px" testId="deck-props-y" onChange={(n, m, s) => setBox('y', n, m, s)} />
        <NumberField label="W" name={t('props.width')} value={boxField('w')} unit="px" min={1} testId="deck-props-w" onChange={(n, m, s) => setBox('w', n, m, s)} />
        <NumberField label="H" name={t('props.height')} value={boxField('h')} unit="px" min={1} testId="deck-props-h" onChange={(n, m, s) => setBox('h', n, m, s)} />
        <NumberField
          label="°"
          name={t('props.rotation')}
          value={boxField('rotate')}
          unit="deg"
          min={-360}
          max={360}
          testId="deck-props-rotation"
          onChange={(n, m, s) => setBox('rotate', n, m, s)}
        />
      </Pair>
      <Row label={t('props.padding')}>
        <div className="min-w-0 flex-1">
          <FourField
            name={t('props.padding')}
            value={sides('padding')}
            labels={sideLabels}
            split={padSplit}
            onSplit={setPadSplit}
            min={0}
            testId="deck-props-padding"
            onChange={(next, mode, seq) => setSides('padding', next, mode, seq)}
          />
        </div>
      </Row>
      <Row label={t('props.margin')}>
        <div className="min-w-0 flex-1">
          <FourField
            name={t('props.margin')}
            value={margin}
            labels={sideLabels}
            split={marginSplit}
            onSplit={setMarginSplit}
            testId="deck-props-margin"
            onChange={(next, mode, seq) => setSides('margin', next, mode, seq)}
          />
        </div>
      </Row>
    </Section>
  );
}

function AppearanceSection({ reads, ids, write, style, theme }: SectionCtx) {
  const t = useTranslations('artifacts.deck');
  const [cornerSplit, setCornerSplit] = useState(false);
  const fill = merge(
    reads.map((r) => {
      const v = colorField(inl(r, 'background-color') || inl(r, 'background'), css(r, 'background-color'));
      return v === 'transparent' ? '' : v;
    }),
  );
  const opacity = merge(reads.map((r) => formatNumber((Number(css(r, 'opacity') || '1') || 0) * 100)));
  const perCorners = reads.map((r) =>
    parseCorners(
      inl(r, 'border-radius') ||
        ['border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius']
          .map((p) => css(r, p).split(' ')[0])
          .join(' '),
    ),
  );
  const corners = [0, 1, 2, 3].map((i) => merge(perCorners.map((c) => px(c[i])))) as [string, string, string, string];
  const bw = merge(reads.map((r) => px(css(r, 'border-top-width'))));
  const bs = merge(reads.map((r) => css(r, 'border-top-style')));
  const bc = merge(reads.map((r) => colorField(inl(r, 'border-color'), css(r, 'border-top-color'))));
  const setCorners = (next: (number | null)[], mode: Mode, seq: number) =>
    write(
      (d) =>
        chain(d, ids, (src, id) => {
          const cur = perCorners[ids.indexOf(id)] ?? (['0px', '0px', '0px', '0px'] as Four);
          const four = cur.map((v, k) => (next[k] === null ? v : `${formatNumber(next[k]!)}px`)) as Four;
          return setElementsStyle(src, [id], { 'border-radius': formatCorners(four) });
        }),
      'border-radius',
      mode,
      seq,
    );
  const cornerLabels: [string, string, string, string] = [
    t('props.topLeft'),
    t('props.topRight'),
    t('props.bottomRight'),
    t('props.bottomLeft'),
  ];
  return (
    <Section id="appearance" title={t('props.appearance')}>
      <Row label={t('props.fill')}>
        <ColorField
          name={t('props.fill')}
          value={fill}
          theme={theme}
          noneLabel={t('props.none')}
          placeholder={t('props.none')}
          testId="deck-props-fill"
          onChange={(v) =>
            write(style({ background: null, 'background-color': v === 'none' ? 'transparent' : v }), 'background-color')
          }
        />
      </Row>
      <Row label={t('props.opacity')}>
        <NumberField
          label="%"
          name={t('props.opacity')}
          value={opacity}
          unit="%"
          min={0}
          max={100}
          testId="deck-props-opacity"
          onChange={(n, mode, seq) => write(style({ opacity: n >= 100 ? null : formatNumber(n / 100) }), 'opacity', mode, seq)}
        />
      </Row>
      <Row label={t('props.radius')}>
        <div className="min-w-0 flex-1">
          <FourField
            name={t('props.radius')}
            value={corners}
            labels={cornerLabels}
            split={cornerSplit}
            onSplit={setCornerSplit}
            min={0}
            testId="deck-props-radius"
            onChange={setCorners}
          />
        </div>
      </Row>
      <Row label={t('props.border')}>
        <NumberField
          label="W"
          name={t('props.borderWidth')}
          value={bw}
          unit="px"
          min={0}
          max={200}
          testId="deck-props-border-width"
          onChange={(n, mode, seq) =>
            write(
              style(
                n > 0 && (bs === 'none' || bs === MIXED || !bs)
                  ? { 'border-width': `${formatNumber(n)}px`, 'border-style': 'solid' }
                  : { 'border-width': n > 0 ? `${formatNumber(n)}px` : null },
              ),
              'border-width',
              mode,
              seq,
            )
          }
        />
      </Row>
      <Row label={t('props.borderStyle')}>
        <SelectField
          name={t('props.borderStyle')}
          value={bs === MIXED ? MIXED : ['solid', 'dashed', 'dotted'].includes(bs) ? bs : 'none'}
          testId="deck-props-border-style"
          onChange={(v) => write(style({ 'border-style': v === 'none' ? null : v }), 'border-style')}
        >
          {(['none', 'solid', 'dashed', 'dotted'] as const).map((v) => (
            <SelectItem key={v} value={v}>
              {t(`props.border_${v}`)}
            </SelectItem>
          ))}
        </SelectField>
      </Row>
      <Row label={t('props.borderColor')}>
        <ColorField
          name={t('props.borderColor')}
          value={bc}
          theme={theme}
          testId="deck-props-border-color"
          onChange={(v) => write(style({ 'border-color': v }), 'border-color')}
        />
      </Row>
    </Section>
  );
}

type EffectKind = 'drop' | 'inner' | 'layer' | 'backdrop';

function EffectsSection({ reads, write, style, theme }: SectionCtx) {
  const t = useTranslations('artifacts.deck');
  const shadowText = merge(reads.map((r) => inl(r, 'box-shadow') || (css(r, 'box-shadow') === 'none' ? '' : css(r, 'box-shadow'))));
  const filterText = merge(reads.map((r) => inl(r, 'filter')));
  const backdropText = merge(reads.map((r) => inl(r, 'backdrop-filter')));
  const mixed = shadowText === MIXED || filterText === MIXED || backdropText === MIXED;
  const shadows = mixed ? [] : parseShadows(shadowText);
  const layer = mixed ? null : blurOf(filterText);
  const backdrop = mixed ? null : blurOf(backdropText);
  const writeShadows = (list: Shadow[], field: string, mode: Mode = 'commit', seq = 0) =>
    write(style({ 'box-shadow': list.length ? formatShadows(list) : null }), field, mode, seq);
  const add = (kind: EffectKind) => {
    if (kind === 'drop') writeShadows([...shadows, NEW_DROP_SHADOW], 'effects');
    if (kind === 'inner') writeShadows([...shadows, NEW_INNER_SHADOW], 'effects');
    if (kind === 'layer') write(style({ filter: withBlur(filterText, 4) || null }), 'effects');
    if (kind === 'backdrop') write(style({ 'backdrop-filter': withBlur(backdropText, 12) || null }), 'effects');
  };
  const kinds: { kind: EffectKind; label: string }[] = [
    { kind: 'drop', label: t('props.dropShadow') },
    { kind: 'inner', label: t('props.innerShadow') },
    { kind: 'layer', label: t('props.layerBlur') },
    { kind: 'backdrop', label: t('props.backgroundBlur') },
  ];
  const action = (
    <DropdownMenu modal={false}>
      <Hint label={t('props.addEffect')} side="bottom">
        <DropdownMenuTrigger asChild>
          <Button size="icon-sm" variant="ghost" aria-label={t('props.addEffect')} data-testid="deck-props-add-effect">
            <PlusIcon />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="end">
        {kinds.map((k) => (
          <DropdownMenuItem
            key={k.kind}
            disabled={(k.kind === 'layer' && layer !== null) || (k.kind === 'backdrop' && backdrop !== null)}
            onSelect={() => add(k.kind)}
          >
            {k.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const remove = (label: string, onClick: () => void, testId: string) => (
    <Hint label={t('props.removeEffect', { effect: label })} side="bottom">
      <Button size="icon-sm" variant="ghost" aria-label={t('props.removeEffect', { effect: label })} onClick={onClick} data-testid={testId}>
        <MinusIcon />
      </Button>
    </Hint>
  );
  return (
    <Section id="effects" title={t('props.effects')} action={action}>
      {mixed ? (
        <div className="flex items-center justify-between gap-2">
          <span className="text-muted-foreground text-xs">{t('props.effectsMixed')}</span>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => write(style({ 'box-shadow': null, filter: null, 'backdrop-filter': null }), 'effects')}
          >
            {t('props.clear')}
          </Button>
        </div>
      ) : null}
      {shadows.map((s, i) => {
        const label = s.inset ? t('props.innerShadow') : t('props.dropShadow');
        const put = (patch: Partial<Shadow>, mode: Mode = 'commit', seq = 0) =>
          writeShadows(shadows.map((x, j) => (j === i ? { ...x, ...patch } : x)), `shadow-${i}`, mode, seq);
        return (
          <div key={i} className="flex flex-col gap-2" data-testid={`deck-props-shadow-${i}`}>
            <div className="flex items-center justify-between">
              <span className="text-xs">{label}</span>
              {remove(label, () => writeShadows(shadows.filter((_, j) => j !== i), 'effects'), `deck-props-shadow-remove-${i}`)}
            </div>
            <Pair>
              <NumberField label="X" name={`${label}: ${t('props.offsetX')}`} value={formatNumber(s.x)} unit="px" onChange={(n, m, q) => put({ x: n }, m, q)} />
              <NumberField label="Y" name={`${label}: ${t('props.offsetY')}`} value={formatNumber(s.y)} unit="px" onChange={(n, m, q) => put({ y: n }, m, q)} />
              <NumberField label="B" name={`${label}: ${t('props.blur')}`} value={formatNumber(s.blur)} unit="px" min={0} onChange={(n, m, q) => put({ blur: n }, m, q)} />
              <NumberField label="S" name={`${label}: ${t('props.spread')}`} value={formatNumber(s.spread)} unit="px" onChange={(n, m, q) => put({ spread: n }, m, q)} />
            </Pair>
            <ColorField name={`${label}: ${t('props.color')}`} value={s.color} theme={theme} onChange={(v) => v && put({ color: v })} />
          </div>
        );
      })}
      {layer !== null ? (
        <div className="flex items-center gap-1.5" data-testid="deck-props-layer-blur">
          <div className="min-w-0 flex-1">
            <NumberField
              label={t('props.blurShort')}
              name={t('props.layerBlur')}
              value={formatNumber(layer)}
              unit="px"
              min={0}
              max={200}
              onChange={(n, m, q) => write(style({ filter: withBlur(filterText as string, n) }), 'filter-blur', m, q)}
            />
          </div>
          <span className="text-muted-foreground w-20 truncate text-xs">{t('props.layerBlur')}</span>
          {remove(t('props.layerBlur'), () => write(style({ filter: withBlur(filterText as string, null) || null }), 'effects'), 'deck-props-layer-remove')}
        </div>
      ) : null}
      {backdrop !== null ? (
        <div className="flex items-center gap-1.5" data-testid="deck-props-backdrop-blur">
          <div className="min-w-0 flex-1">
            <NumberField
              label={t('props.blurShort')}
              name={t('props.backgroundBlur')}
              value={formatNumber(backdrop)}
              unit="px"
              min={0}
              max={200}
              onChange={(n, m, q) => write(style({ 'backdrop-filter': withBlur(backdropText as string, n) }), 'backdrop-blur', m, q)}
            />
          </div>
          <span className="text-muted-foreground w-20 truncate text-xs">{t('props.backgroundBlur')}</span>
          {remove(
            t('props.backgroundBlur'),
            () => write(style({ 'backdrop-filter': withBlur(backdropText as string, null) || null }), 'effects'),
            'deck-props-backdrop-remove',
          )}
        </div>
      ) : null}
      {!mixed && !shadows.length && layer === null && backdrop === null ? (
        <p className="text-muted-foreground text-xs">{t('props.noEffects')}</p>
      ) : null}
    </Section>
  );
}

const BLEND = ['normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten', 'difference', 'luminosity'] as const;

function AdvancedSection({ reads, write, style }: SectionCtx) {
  const t = useTranslations('artifacts.deck');
  const num = (prop: string) => merge(reads.map((r) => formatNumber(Number(css(r, prop)) || 0)));
  const raw = (prop: string) => merge(reads.map((r) => inl(r, prop)));
  const tabular = merge(reads.map((r) => (css(r, 'font-variant-numeric').includes('tabular-nums') ? 'on' : 'off')));
  const blend = merge(reads.map((r) => css(r, 'mix-blend-mode') || 'normal'));
  const free = (prop: string, label: string, placeholder?: string) => (
    <Row label={label}>
      <TextField
        name={label}
        value={raw(prop)}
        placeholder={placeholder}
        testId={`deck-props-${prop}`}
        onCommit={(v) => write(style({ [prop]: v || null }), prop)}
      />
    </Row>
  );
  return (
    <Section id="advanced" title={t('props.advanced')} defaultOpen={false}>
      <Pair>
        <NumberField
          label={t('props.growShort')}
          name={t('props.flexGrow')}
          value={num('flex-grow')}
          min={0}
          onChange={(n, m, q) => write(style({ 'flex-grow': formatNumber(n) }), 'flex-grow', m, q)}
        />
        <NumberField
          label={t('props.shrinkShort')}
          name={t('props.flexShrink')}
          value={num('flex-shrink')}
          min={0}
          onChange={(n, m, q) => write(style({ 'flex-shrink': formatNumber(n) }), 'flex-shrink', m, q)}
        />
      </Pair>
      {free('flex-basis', t('props.flexBasis'), 'auto')}
      {free('aspect-ratio', t('props.aspectRatio'), '16 / 9')}
      <Row label={t('props.tabularNums')}>
        <Switch
          checked={tabular === 'on'}
          aria-label={t('props.tabularNums')}
          data-testid="deck-props-tabular"
          onCheckedChange={(on) => write(style({ 'font-variant-numeric': on ? 'tabular-nums' : null }), 'tabular')}
        />
      </Row>
      {free('-webkit-text-stroke', t('props.textStroke'), '2px #000')}
      {free('filter', t('props.filter'), 'none')}
      {free('backdrop-filter', t('props.backdropFilter'), 'none')}
      {free('transform', t('props.transform'), 'none')}
      <Row label={t('props.blendMode')}>
        <SelectField
          name={t('props.blendMode')}
          value={blend}
          testId="deck-props-blend"
          onChange={(v) => write(style({ 'mix-blend-mode': v === 'normal' ? null : v }), 'blend')}
        >
          {BLEND.map((b) => (
            <SelectItem key={b} value={b}>
              {t(`props.blend.${b}`)}
            </SelectItem>
          ))}
        </SelectField>
      </Row>
    </Section>
  );
}

// ---------------------------------------------------------------------------
// Slide and deck theme

function SlideProps() {
  const t = useTranslations('artifacts.deck');
  const version = useStageVersion();
  const stageDoc = useStageDoc();
  const deck = useDeck((s) => s.deck);
  const slides = useDeck((s) => s.slides);
  const current = useDeck((s) => s.currentSlideId);
  const focusNotes = useDeck((s) => s.focusNotes);
  const write = useWrite(`slide:${current}`);
  const { stageFile } = useDeckInsert();
  const file = useRef<HTMLInputElement>(null);
  const nameId = useId();
  const info = slides.find((s) => s.id === current);
  const model = current ? deck.slide(current) : null;
  const inline = parseDecls(model?.getAttribute('style') ?? '');
  const computedBg = useMemo(() => {
    const doc = stageDoc();
    const slide = doc ? stageSlide(doc, current) : null;
    return slide ? (doc!.defaultView?.getComputedStyle(slide).backgroundColor ?? '') : '';
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, deck, version]);
  if (!current || !info) return null;
  const bg = colorField(inline.get('background-color') ?? '', computedBg);
  const bgImage = (inline.get('background-image') ?? '').match(/url\(\s*['"]?([^'")]+)['"]?\s*\)/)?.[1] ?? null;
  const theme = () => readThemeColors(stageDoc(), deck.theme().vars);
  const slideStyle = (patch: StylePatch): Op => (d) => setSlideStyle(d, current, patch);
  return (
    <>
      <Section id="slide" title={t('props.format')}>
        <Row label={t('props.background')}>
          <ColorField
            name={t('props.background')}
            value={bg}
            theme={theme}
            testId="deck-props-slide-bg"
            onChange={(v) => write(slideStyle({ background: null, 'background-color': v }), 'slide-bg')}
          />
        </Row>
        <Row label={t('props.backgroundImage')}>
          {bgImage ? (
            <div className="flex min-w-0 flex-1 items-center gap-1">
              <span className="text-muted-foreground min-w-0 flex-1 truncate font-mono text-xs" title={bgImage}>
                {bgImage.split('/').pop()}
              </span>
              <Hint label={t('props.removeImage')} side="bottom">
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t('props.removeImage')}
                  data-testid="deck-props-slide-image-remove"
                  onClick={() =>
                    write(
                      slideStyle({ 'background-image': null, 'background-size': null, 'background-position': null }),
                      'slide-image',
                    )
                  }
                >
                  <MinusIcon />
                </Button>
              </Hint>
            </div>
          ) : (
            <Button
              size="xs"
              variant="outline"
              className="w-full"
              data-testid="deck-props-slide-image"
              onClick={() => file.current?.click()}
            >
              {t('props.addImage')}
            </Button>
          )}
          <input
            ref={file}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml"
            className="hidden"
            data-testid="deck-props-slide-image-file"
            onChange={async (e) => {
              const picked = e.target.files?.[0];
              e.target.value = '';
              if (!picked) return;
              const asset = await stageFile(picked, 'image');
              if (!asset) return;
              asset.release();
              write(
                slideStyle({
                  'background-image': `url(${asset.path})`,
                  'background-size': 'cover',
                  'background-position': 'center',
                }),
                'slide-image',
              );
            }}
          />
        </Row>
        <Row label={t('props.slideLayout')}>
          <SelectField
            name={t('props.slideLayout')}
            value={info.layout ?? ''}
            placeholder={t('props.layoutNone')}
            testId="deck-props-slide-layout"
            onChange={(id) => {
              const layout = layoutById(id);
              if (layout) write((d) => applyLayout(d, current, layout.html()), 'slide-layout');
            }}
          >
            {LAYOUTS.map((l) => (
              <SelectItem key={l.id} value={l.id}>
                {t(`layouts.${l.id}`)}
              </SelectItem>
            ))}
          </SelectField>
        </Row>
        <Row label={t('props.name')} htmlFor={nameId}>
          <SlideName
            id={nameId}
            value={info.name ?? ''}
            placeholder={t('slideNumber', { n: info.index + 1 })}
            onCommit={(v) => write((d) => renameSlide(d, current, v), 'slide-name')}
          />
        </Row>
        <Row label={t('props.skip')}>
          <Switch
            checked={info.skip}
            aria-label={t('props.skip')}
            data-testid="deck-props-slide-skip"
            onCheckedChange={(on) => write((d) => setSkip(d, current, on), 'slide-skip')}
          />
        </Row>
        <Row label={t('props.notes')}>
          <Button
            size="xs"
            variant="link"
            className="-ml-2"
            data-testid="deck-props-notes"
            onClick={focusNotes}
          >
            {info.notes.trim() ? t('props.editNotes') : t('props.addNotes')}
          </Button>
        </Row>
      </Section>
      <ThemeSection />
    </>
  );
}

function SlideName({
  id,
  value,
  placeholder,
  onCommit,
}: {
  id: string;
  value: string;
  placeholder: string;
  onCommit: (value: string) => void;
}) {
  // The typed text while the field is being edited; null shows the value.
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? value;
  const setText = (v: string) => setDraft(v);
  const reset = () => setDraft(null);
  const commit = () => {
    if (text.trim() !== value) onCommit(text);
    reset();
  };
  return (
    <Input
      id={id}
      value={text}
      placeholder={placeholder}
      className="min-w-0 text-xs"
      data-testid="deck-props-slide-name"
      onBlur={() => {
        commit();
        reset();
      }}
      onChange={(e) => setText(e.target.value.slice(0, 120))}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commit();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          reset();
        }
      }}
    />
  );
}

/** The deck's `:root` colors and fonts: every slide and thumbnail reads them. */
function ThemeSection() {
  const t = useTranslations('artifacts.deck');
  const deck = useDeck((s) => s.deck);
  const write = useWrite('theme');
  const vars = deck.theme().vars;
  const color = (name: string) => colorField(vars[name] ?? '', '');
  const font = (name: string) => {
    const v = vars[name] ?? '';
    const choice = fontChoice(v);
    return choice ? `font:${choice.family}` : v ? `other:${familyOf(v)}` : '';
  };
  const setVar = (name: string, value: string | null) => write((d) => setTheme(d, { [name]: value }), name);
  const setFont = (name: string, value: string) => {
    const choice = [...SYSTEM_FONTS, ...GOOGLE_FONTS].find((f) => `font:${f.family}` === value);
    if (!choice) return;
    write((d) => {
      const base = choice.google ? ensureFontLink(d, googleFontHref(choice.family)) : null;
      const r = setTheme(base?.slides.length ? base.html : d, { [name]: choice.stack });
      return r.slides.length ? r : (base ?? r);
    }, name);
  };
  // A theme color picks from no theme swatch: a variable that reads itself is a cycle.
  const none = () => [];
  const fontField = (name: string, label: string) => {
    const value = font(name);
    return (
      <Row label={label}>
        <SelectField name={label} value={value} onChange={(v) => setFont(name, v)} testId={`deck-props-theme-${name.slice(2)}`}>
          {fontItems(t)}
          {value.startsWith('other:') ? <SelectItem value={value}>{value.slice(6)}</SelectItem> : null}
        </SelectField>
      </Row>
    );
  };
  return (
    <Section id="theme" title={t('props.theme')}>
      {(
        [
          ['--accent', t('props.accent')],
          ['--bg', t('props.background')],
          ['--ink', t('props.ink')],
        ] as const
      ).map(([name, label]) => (
        <Row key={name} label={label}>
          <ColorField
            name={label}
            value={color(name)}
            display={vars[name]}
            theme={none}
            testId={`deck-props-theme-${name.slice(2)}`}
            onChange={(v) => v && v !== 'none' && setVar(name, v)}
          />
        </Row>
      ))}
      {fontField('--font-display', t('props.displayFont'))}
      {fontField('--font-body', t('props.bodyFont'))}
    </Section>
  );
}
