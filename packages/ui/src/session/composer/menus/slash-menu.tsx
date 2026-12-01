'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import { Kbd } from '../../../primitives/kbd';
import { getFileIcon } from '../../../files/project/components/file-icon';
import { cn } from '../../../lib/utils';
import {
  ArrowsClockwiseIcon,
  BrainIcon,
  PaperclipIcon,
  PlugsConnectedIcon,
  PuzzlePieceIcon,
  RobotIcon,
  SlidersHorizontalIcon,
  StackIcon,
  TerminalWindowIcon,
} from '@phosphor-icons/react';

import { ProgressRing } from '../../../primitives/progress-ring';
import { useTranslations } from '../../../i18n';

import { ContextRing } from '../context-ring';
import { ContextUsageCard } from '../token-progress';

import { MenuCard, MenuRow, MenuSectionHeading } from './menu-shell';
import type { SlashRow, SlashSection } from './slash-items';

/**
 * Per-row glyph. Commands are grouped by `Command.source` upstream
 * (`slash-items.ts`'s `groupCommandsBySource`), but the row itself doesn't
 * carry the source, so the heading it was filed under is what selects the
 * icon — the same fact, read from the only place the view can see it.
 */
/**
 * Returns the rendered element, not the component type.
 *
 * The obvious shape — `const Glyph = LOOKUP[id]; return <Glyph/>` — trips the
 * React Compiler's `react-hooks/static-components` rule: it sees a capitalized
 * binding assigned during render and cannot prove the lookup table is a frozen
 * module constant, so it reports a component type that changes identity every
 * render (which would remount the subtree if it were true). Returning elements
 * from a switch keeps every element type statically resolvable, so the rule is
 * satisfied by construction rather than suppressed.
 */
function SlashRowIcon({
  row,
  heading,
  className,
}: {
  row: SlashRow;
  heading: string;
  className?: string;
}) {
  // Per-extension, not one generic file glyph: the palette's file rows are the
  // same files the Outputs and Context cards draw, and those cards use this
  // exact helper (`outputs-card.tsx`, `mention-menu.tsx`). A `.pdf` that looks
  // like a `.pdf` in one surface and a blank page in another reads as two
  // different files. `getFileIcon` returns an ELEMENT, which is also what
  // keeps this switch free of the `static-components` problem below.
  if (row.type === 'file' && row.file) return getFileIcon(row.file.path, { className });
  if (row.type === 'action' && row.action) {
    switch (row.action.id) {
      case 'switch-model':
        return <ArrowsClockwiseIcon className={className} />;
      case 'switch-agent':
        return <RobotIcon className={className} />;
      case 'set-reasoning-effort':
        return <BrainIcon className={className} />;
      case 'attach-file':
        return <PaperclipIcon className={className} />;
      // The stack glyph is the compaction mark everywhere else (the
      // transcript's CompactionDivider and card) — the row must read as the
      // same feature.
      case 'compact-session':
        return <StackIcon className={className} />;
      // The SAME component as the underbar's context meter (`context-ring.tsx`),
      // live reading and status tone included: the row opens the surface that
      // ring opens, so it must BE that control, not a lookalike. The host fills
      // `action.context` (composer.tsx); a host with no transcript omits it and
      // gets the static muted fallback.
      case 'show-context':
        return row.action.context ? (
          <ContextRing
            percent={row.action.context.percent}
            tone={row.action.context.tone}
            className={className}
          />
        ) : (
          <ProgressRing value={66} className={className} />
        );
      default:
        return <SlidersHorizontalIcon className={className} />;
    }
  }
  if (heading === 'Skills') return <PuzzlePieceIcon className={className} />;
  if (heading === 'MCP') return <PlugsConnectedIcon className={className} />;
  return <TerminalWindowIcon className={className} />;
}

/** Space kept between the menu's bottom edge and the viewport's bottom edge. */
const VIEWPORT_GAP_PX = 8;
/** The menu never shrinks below this: a few rows stay usable on a short window. */
const MIN_FIT_PX = 120;

/**
 * The height left between the card's top edge and the viewport bottom, so a
 * menu docked BELOW the composer (workspace home) never runs past the window.
 * At 1440×900 the home menu ended at y 906. A menu docked above the composer
 * always has the composer below it, so the cap never bites there.
 */
export function fitHeightBelow(top: number, viewportHeight: number): number {
  return Math.max(MIN_FIT_PX, Math.floor(viewportHeight - top - VIEWPORT_GAP_PX));
}

/**
 * The height left between the list's bottom edge and the viewport top. The
 * detail card in a dock ABOVE the composer hangs from that edge and grows
 * upward, so this, not the space below, is what it may use.
 */
export function fitHeightAbove(bottom: number): number {
  return Math.max(MIN_FIT_PX, Math.floor(bottom - VIEWPORT_GAP_PX));
}

function useViewportFitHeight(mounted: boolean) {
  const cardRef = useRef<HTMLDivElement>(null);
  const [maxHeight, setMaxHeight] = useState<number | null>(null);
  const [detailMaxHeight, setDetailMaxHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    const measure = () => {
      const el = cardRef.current;
      if (!el || !el.isConnected) return;
      const rect = el.getBoundingClientRect();
      const next = fitHeightBelow(rect.top, window.innerHeight);
      setMaxHeight((prev) => (prev === next ? prev : next));
      const above = el.closest<HTMLElement>('[data-placement]')?.dataset.placement === 'above';
      const detail = above ? fitHeightAbove(rect.bottom) : next;
      setDetailMaxHeight((prev) => (prev === detail ? prev : detail));
    };
    measure();
    // The suggestion plugin renders this card BEFORE it appends it to the dock
    // (`mountDockedMenu`), so the first measure sees a detached node at top 0.
    // The observer fires once the card has layout in the dock; the frame is
    // the fallback where ResizeObserver does not exist.
    const frame = window.requestAnimationFrame(measure);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    if (cardRef.current) observer?.observe(cardRef.current);
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, { capture: true, passive: true });
    return () => {
      window.cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, { capture: true });
    };
  }, [mounted]);
  return { cardRef, maxHeight, detailMaxHeight };
}

/**
 * The `/` palette.
 *
 * A compact list card, and beside it a small detail card that describes the
 * selected row. The detail card exists only while that row has something to
 * say (a description, or the context reading for Show context), so a row with
 * nothing to add leaves no empty pane behind. Both are driven by
 * `selectedIndex`, which the controller owns (`MenuNavState`): arrowing
 * through the list moves the highlight and the description together.
 *
 * `onHover` folds the mouse into that same index: what you point at is the
 * selection, and Enter or a click takes it.
 *
 * The detail card sits out of flow beside the list, so its height never moves
 * the rows. The dock says which way it hangs (`data-placement`).
 *
 * The floating mount (no dock) is list-only: its container is the list's own
 * 22rem, under the 36rem the detail card needs. A file row carries its full
 * path as a native tooltip (any other row: its full name), so a narrow dock
 * still tells two `index.ts` apart.
 *
 * The detail card is a container query on the dock, not a viewport
 * breakpoint: the composer can be narrow on a wide window (a side panel is
 * open), and a second card squeezed next to the list would truncate both.
 *
 * ## Docked, not floating
 *
 * The cards render into a dock that `composer.tsx` places against the
 * composer card (`mount.ts`'s `mountDockedMenu`), so they sit in normal flow,
 * left-aligned with the composer. `mb-2.5` lives on the wrapper so an empty
 * dock contributes no gap.
 *
 * `rounded-lg` (8px), the same radius as the `@` menu, so the two palettes
 * read as one system.
 */
export function SlashMenu({
  sections,
  selectedIndex,
  onSelect,
  onHover,
}: {
  sections: SlashSection[];
  selectedIndex: number;
  onSelect: (row: SlashRow) => void;
  onHover?: (row: SlashRow) => void;
}) {
  const t = useTranslations('sessionUi.composerMenus');
  // The list card mounts only when a section exists: measure again when it does.
  const { cardRef, maxHeight, detailMaxHeight } = useViewportFitHeight(sections.length > 0);
  // A query that matches nothing keeps the card, with one dead row saying so.
  // Returning `null` made the palette DISAPPEAR mid-word — the user could not
  // tell "no match" from "the menu closed", and one backspace brought it back
  // from nowhere.
  if (!sections.length) {
    return (
      <MenuCard className="mb-2.5 w-[min(22rem,100%)] rounded-lg">
        <p role="status" className="text-muted-foreground px-3 py-2.5 text-sm">
          {t('noCommandMatch')}
        </p>
      </MenuCard>
    );
  }

  const rows = sections.flatMap((section) =>
    section.rows.map((row) => ({ row, heading: section.heading })),
  );
  const active = rows.find(({ row }) => row.index === selectedIndex) ?? rows[0];

  // Hovering "Show context" gets the SAME three-tier usage card the toolbar
  // ring's hover opens (`token-progress.tsx`): the row is that control, so its
  // preview must be that control's reading, not a prose paraphrase of it. The
  // snapshot rides on the action (`context`, filled by the host); absent, the
  // pane keeps the plain description.
  const activeUsage =
    active && active.row.type === 'action' && active.row.action?.id === 'show-context'
      ? active.row.action.context
      : undefined;

  const detail = active?.row.description || activeUsage;
  const capStyle = (px: number | null) =>
    px === null ? undefined : { maxHeight: `min(calc(var(--spacing) * 96), ${px}px)` };
  const fitStyle = capStyle(maxHeight);

  return (
    // `min-w-*`, floating mount only: that mount is `max-content`, and an
    // inline-size container has no intrinsic width of its own, so the list
    // would collapse to nothing. A dock (`data-placement`) already has a
    // width, and a minimum would overflow a narrow one.
    <div className="@container mb-2.5 w-full min-w-[min(22rem,calc(100vw-1.5rem))] group-data-[placement]/slash-dock:min-w-0">
      <div className="relative">
        <MenuCard
          cardRef={cardRef}
          style={fitStyle}
          className="flex max-h-96 w-[min(22rem,100%)] shrink-0 flex-col rounded-lg"
        >
          <div
            role="listbox"
            aria-label={t('commandsAndActions')}
            aria-activedescendant={`slash-row-${selectedIndex}`}
            // `-1`, matching `mention-menu.tsx`: focusable for AT, but never a tab
            // stop. Keyboard interaction stays in the composer editor, which
            // proxies arrow/Enter to this listbox.
            tabIndex={-1}
            className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-1.5"
          >
            {sections.map((section) => (
              <div key={section.heading} role="group" aria-label={section.heading}>
                {!section.hideHeading && <MenuSectionHeading>{section.heading}</MenuSectionHeading>}
                <div className="space-y-px">
                  {section.rows.map((row) => (
                    <MenuRow
                      key={`${row.type}-${row.name}-${row.index}`}
                      id={`slash-row-${row.index}`}
                      selected={row.index === selectedIndex}
                      onSelect={() => onSelect(row)}
                      onHover={() => onHover?.(row)}
                      // The whole name, and a file's full path: both truncate in the row.
                      title={row.type === 'file' ? row.description : row.name}
                    >
                      <SlashRowIcon
                        row={row}
                        heading={section.heading}
                        className="text-muted-foreground size-4 shrink-0"
                      />
                      <span className="min-w-0 flex-1 truncate text-sm">{row.name}</span>
                      {/* The control's current setting ("Switch agent · My Kortix") or a
                          file's folder. Muted text, not a `kbd`: it is a value, not a key.
                          Host data, so it truncates before it can push the name away. */}
                      {row.value && (
                        <span className="text-muted-foreground max-w-[8rem] shrink-0 truncate text-xs">
                          {row.value}
                        </span>
                      )}
                      {row.hint && <Kbd className="shrink-0">{row.hint}</Kbd>}
                    </MenuRow>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </MenuCard>

        {active && detail && (
          <MenuCard
            style={capStyle(detailMaxHeight)}
            // Out of flow: the detail card's height never changes the list's,
            // so a tall description cannot move the rows under the pointer.
            // It hangs from the list's edge nearest the composer: the bottom
            // edge in a dock above the composer, the top edge everywhere else.
            className={cn(
              'absolute top-0 right-0 left-[calc(22rem+var(--spacing)*1.5)] hidden max-h-96 max-w-72 overflow-y-auto rounded-lg p-3 @[36rem]:block',
              'group-data-[placement=above]/slash-dock:top-auto group-data-[placement=above]/slash-dock:bottom-0',
            )}
          >
            {/* No name line: the highlighted row beside it already names it. */}
            {active.row.description && (
              <p className="text-muted-foreground text-xs text-pretty break-words">
                {active.row.description}
              </p>
            )}
            {activeUsage && (
              <div className={cn(active.row.description && 'mt-3 border-t pt-3')}>
                {/* `interactive={false}`: Enter on the row already opens the context modal. */}
                <ContextUsageCard
                  breakdown={activeUsage.breakdown}
                  limit={activeUsage.limit}
                  ratio={activeUsage.ratio}
                  tone={activeUsage.tone}
                  modelName={activeUsage.modelName}
                  interactive={false}
                />
              </div>
            )}
          </MenuCard>
        )}
      </div>
    </div>
  );
}
