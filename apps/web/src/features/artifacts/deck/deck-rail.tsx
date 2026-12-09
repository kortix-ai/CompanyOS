'use client';

/**
 * The slide rail (numbered thumbnails beside the stage) and the grid view (every slide at
 * once). Both use `DeckThumb`.
 */

import { cn } from '@kortix/ui';
import { Button } from '@kortix/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@kortix/ui/dropdown-menu';
import Hint from '@kortix/ui/hint';
import {
  CopySimpleIcon,
  DotsThreeIcon,
  EyeIcon,
  EyeSlashIcon,
  PlusIcon,
  TrashIcon,
} from '@phosphor-icons/react';
import { useEffect, useRef, type MouseEvent as ReactMouseEvent } from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { useModKey } from '../doc-chrome';
import { useDeck, useDeckStore } from './deck-context';
import type { SlideInfo } from './deck-model';
import { DeckThumb } from './deck-thumb';

/** The rail's list: ⌘D and Delete act on its slides while it has the keyboard. */
export const RAIL_ATTR = 'data-deck-rail';

export function DeckRail() {
  const t = useTranslations('artifacts.deck');
  const store = useDeckStore();
  const slides = useDeck((s) => s.slides);
  const current = useDeck((s) => s.currentSlideId);
  const selected = useDeck((s) => s.selection.slides);
  const editable = useDeck((s) => s.editable);
  const list = useRef<HTMLDivElement>(null);

  // The current slide stays in view as the keyboard moves through the deck. While the rail has
  // the keyboard, focus follows the current slide's thumbnail.
  useEffect(() => {
    const el = list.current;
    if (!current || !el) return;
    const item = el.querySelector(`[data-slide-id="${current}"]`);
    item?.scrollIntoView({ block: 'nearest' });
    if (el.contains(document.activeElement))
      item?.querySelector<HTMLElement>('[data-thumb]')?.focus({ preventScroll: true });
  }, [current]);

  /** Click: show it. ⇧-click: the range from the current slide. ⌘-click: add or remove it. */
  const pick = (e: ReactMouseEvent, id: string) => {
    const s = store.getState();
    if (e.shiftKey && s.currentSlideId) {
      const a = s.slides.findIndex((x) => x.id === s.currentSlideId);
      const b = s.slides.findIndex((x) => x.id === id);
      const [from, to] = a < b ? [a, b] : [b, a];
      s.selectSlides(s.slides.slice(from, to + 1).map((x) => x.id));
      return;
    }
    if (e.metaKey || e.ctrlKey) {
      const base = s.selection.slides.length
        ? s.selection.slides
        : s.currentSlideId
          ? [s.currentSlideId]
          : [];
      s.selectSlides(base.includes(id) ? base.filter((x) => x !== id) : [...base, id]);
      return;
    }
    s.goTo(id);
    s.selectSlides([id]);
  };

  return (
    <nav
      aria-label={t('slides')}
      className="bg-background flex w-[216px] shrink-0 flex-col border-e"
      data-testid="deck-rail"
    >
      <div
        ref={list}
        tabIndex={-1}
        {...{ [RAIL_ATTR]: '' }}
        className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto py-3 ps-1.5 pe-3 outline-none"
      >
        <ol aria-label={t('slides')} className="flex flex-col gap-2.5">
        {slides.map((slide) => (
          <RailItem
            key={slide.id}
            slide={slide}
            total={slides.length}
            current={slide.id === current}
            selected={selected.includes(slide.id)}
            editable={editable}
            onPick={(e) => pick(e, slide.id)}
          />
        ))}
        </ol>
        {editable ? (
          <div className="flex ps-6">
            <Hint label={t('addSlide')} side="right">
              <Button
                size="xs"
                variant="ghost"
                aria-label={t('addSlide')}
                className="text-muted-foreground w-full"
                onClick={() => store.getState().addSlide('title-body', slides.at(-1)?.id ?? null)}
              >
                <PlusIcon aria-hidden />
              </Button>
            </Hint>
          </div>
        ) : null}
      </div>
    </nav>
  );
}

function RailItem({
  slide,
  total,
  current,
  selected,
  editable,
  onPick,
}: {
  slide: SlideInfo;
  total: number;
  current: boolean;
  selected: boolean;
  editable: boolean;
  onPick: (e: ReactMouseEvent) => void;
}) {
  const t = useTranslations('artifacts.deck');
  const label = slide.name ?? t('slideNumber', { n: slide.index + 1 });
  return (
    <li className="group/slide flex items-start gap-1.5" data-slide-id={slide.id}>
      <div className="flex w-4.5 shrink-0 flex-col items-end gap-1 pt-0.5">
        <span
          className={cn(
            'text-xs tabular-nums',
            current ? 'text-foreground' : 'text-muted-foreground',
          )}
        >
          {slide.index + 1}
        </span>
        {slide.skip ? (
          <EyeSlashIcon aria-label={t('skipped')} className="text-muted-foreground size-3.5" />
        ) : null}
      </div>
      <div className="relative min-w-0 flex-1">
        <button
          type="button"
          data-thumb=""
          aria-current={current || undefined}
          aria-pressed={selected && !current ? true : undefined}
          aria-label={label}
          tabIndex={current ? 0 : -1}
          onClick={onPick}
          className={cn(
            'focus-visible:ring-ring block w-full overflow-hidden rounded-md border outline-none focus-visible:ring-2',
            current
              ? 'ring-ring ring-2 ring-offset-0'
              : selected
                ? 'ring-ring/50 ring-2'
                : 'hover:border-foreground/30',
          )}
        >
          <DeckThumb slideId={slide.id} className={slide.skip ? 'opacity-40' : undefined} />
        </button>
        {editable ? (
          <div className="bg-background/80 absolute end-1 top-1 rounded-md opacity-0 transition-opacity group-hover/slide:opacity-100 focus-within:opacity-100 has-[[data-state=open]]:opacity-100">
            <SlideMenu slide={slide} total={total} />
          </div>
        ) : null}
      </div>
    </li>
  );
}

/** A slide's ⋯ menu. A later task adds the rest of the slide actions here. */
export function SlideMenu({ slide, total }: { slide: SlideInfo; total: number }) {
  const t = useTranslations('artifacts.deck');
  const mod = useModKey();
  const store = useDeckStore();
  const label = slide.name ?? t('slideNumber', { n: slide.index + 1 });
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button size="icon-sm" variant="ghost" aria-label={t('slideActions', { name: label })}>
          <DotsThreeIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuItem onSelect={() => store.getState().duplicateSlide(slide.id)}>
          <CopySimpleIcon /> {t('duplicate')}
          <DropdownMenuShortcut>{mod}D</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => store.getState().setSkip(slide.id, !slide.skip)}>
          {slide.skip ? <EyeIcon /> : <EyeSlashIcon />} {slide.skip ? t('unskip') : t('skip')}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          disabled={total <= 1}
          onSelect={() => store.getState().deleteSlides([slide.id])}
        >
          <TrashIcon /> {t('delete')}
          <DropdownMenuShortcut>⌫</DropdownMenuShortcut>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Every slide in a 4, 3 or 2 column grid by width. A click opens that slide. */
export function DeckGrid() {
  const t = useTranslations('artifacts.deck');
  const slides = useDeck((s) => s.slides);
  const current = useDeck((s) => s.currentSlideId);
  const store = useDeckStore();
  return (
    <div className="@container min-h-0 flex-1 overflow-y-auto" data-testid="deck-grid">
      <ol className="grid grid-cols-2 gap-x-5 gap-y-6 p-6 @3xl:grid-cols-3 @6xl:grid-cols-4">
        {slides.map((slide) => (
          <li key={slide.id} className="min-w-0">
            <button
              type="button"
              aria-current={slide.id === current || undefined}
              onClick={() => {
                store.getState().goTo(slide.id);
                store.getState().setView('slide');
              }}
              className="group/grid flex w-full flex-col gap-2 text-start outline-none"
            >
              <span
                className={cn(
                  'block w-full overflow-hidden rounded-md border',
                  slide.id === current
                    ? 'ring-ring ring-2'
                    : 'group-hover/grid:border-foreground/30',
                  'group-focus-visible/grid:ring-ring group-focus-visible/grid:ring-2',
                )}
              >
                <DeckThumb slideId={slide.id} className={slide.skip ? 'opacity-40' : undefined} />
              </span>
              <span className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs">
                <span className="tabular-nums">{slide.index + 1}</span>
                {slide.name ? <span className="text-foreground truncate">{slide.name}</span> : null}
                {slide.skip ? (
                  <EyeSlashIcon aria-label={t('skipped')} className="size-3.5 shrink-0" />
                ) : null}
              </span>
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}
