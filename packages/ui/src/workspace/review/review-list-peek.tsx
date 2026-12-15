'use client';

import { ListIcon as List, MagnifyingGlassIcon as Search, XIcon as X } from '@phosphor-icons/react';
import { useEffect, useRef } from 'react';
import { useTranslations } from '../../i18n';
import { cn } from '../../internal/lib/utils';
import { Button } from '../../primitives/button';
import { Hint } from '../../primitives/hint';
import { InputGroupSearch, InputGroupSearchIcon, InputGroupSearchInput } from '../../primitives/input-group';
import { Kbd } from '../../primitives/kbd';

export const REVIEW_PEEK_SEARCH_ID = 'review-peek-search';

/**
 * The Review page's list, hidden by default. Hovering the page's left edge
 * shows a button; the button (or `/`) opens the list as a panel over the
 * page, with a search field on top. The list is the view as filtered. Escape,
 * a click outside, or opening a row closes it.
 */
export function ReviewListPeek({
  open,
  onOpenChange,
  query,
  onQueryChange,
  count,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  query: string;
  onQueryChange: (query: string) => void;
  /** How many rows the list holds now, for the panel's header. */
  count: number;
  children: React.ReactNode;
}) {
  const t = useTranslations('hardcodedUi.reviewPage.peek');
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => document.getElementById(REVIEW_PEEK_SEARCH_ID)?.focus());
    const onPointer = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target || panelRef.current?.contains(target)) return;
      // A menu or dialog the panel opened lives in a portal: not "outside".
      if (target.closest('[role=menu],[role=dialog],[data-radix-popper-content-wrapper]')) return;
      onOpenChange(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      onOpenChange(false);
    };
    document.addEventListener('pointerdown', onPointer, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onPointer, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open, onOpenChange]);

  return (
    <>
      {/* The left edge: hovering it (or tabbing to the button) shows the opener. */}
      {open ? null : (
        <div className="group/peek absolute top-11 bottom-0 left-0 z-20 w-14">
          <Hint label={t('show')} side="right">
            <Button
              variant="outline"
              size="icon-sm"
              data-testid="review-peek-open"
              aria-label={t('show')}
              aria-keyshortcuts="/"
              onClick={() => onOpenChange(true)}
              className={cn(
                'bg-popover text-muted-foreground hover:text-foreground hit-area-2 absolute top-3 left-3 shadow-lg',
                'opacity-0 transition-opacity duration-150 group-hover/peek:opacity-100 focus-visible:opacity-100',
              )}
            >
              <List className="size-3.5" />
            </Button>
          </Hint>
        </div>
      )}
      {open ? (
        <div
          ref={panelRef}
          role="dialog"
          aria-label={t('title')}
          data-testid="review-peek"
          className="bg-popover border-border animate-in fade-in-0 slide-in-from-left-2 absolute top-13 bottom-2 left-2 z-30 flex w-88 max-w-[calc(100%-1rem)] flex-col overflow-hidden rounded-xl border shadow-lg duration-150"
        >
          <div className="border-border flex shrink-0 items-center gap-1.5 border-b p-2">
            <InputGroupSearch className="min-w-0 flex-1">
              <InputGroupSearchIcon>
                <Search />
              </InputGroupSearchIcon>
              <InputGroupSearchInput
                id={REVIEW_PEEK_SEARCH_ID}
                value={query}
                onChange={(e) => onQueryChange(e.target.value)}
                placeholder={t('search')}
                aria-label={t('search')}
                variant="popover"
                size="md"
              />
            </InputGroupSearch>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t('hide')}
              data-testid="review-peek-close"
              onClick={() => onOpenChange(false)}
              className="text-muted-foreground hover:text-foreground shrink-0"
            >
              <X className="size-4" />
            </Button>
          </div>
          <div className="text-muted-foreground flex shrink-0 items-center justify-between px-3 pt-2 pb-1 text-xs">
            <span className="tabular-nums">{t('count', { count })}</span>
            <span className="flex items-center gap-1">
              <Kbd>Esc</Kbd>
              {t('close')}
            </span>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
        </div>
      ) : null}
    </>
  );
}
