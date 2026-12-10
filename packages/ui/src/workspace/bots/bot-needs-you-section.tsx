'use client';

import type { Bot, NeedsYouItem, NeedsYouKind } from '@kortix/sdk';
import { useNeedsYou } from '@kortix/sdk/react';
import {
  ChatCircleDotsIcon,
  CheckCircleIcon,
  EyeIcon,
  GitPullRequestIcon,
  PlugsConnectedIcon,
  ShieldCheckIcon,
  TargetIcon,
  UserPlusIcon,
  type Icon,
} from '@phosphor-icons/react';
import { useId, useState } from 'react';

import { useTranslations } from '../../i18n';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { CountBadge } from '../../primitives/count-badge';
import Loading from '../../primitives/loading';
import { useOptionalSidebar } from '../../primitives/sidebar';
import { UiLink as Link } from '../../providers/ui-provider';
import { needsYouPath, sortNeedsYou } from './bot-nav-model';
import { BotMarkTile } from './bot-status';

/** The glyph of each kind: the same one on the sidebar row and on the Bot card. */
export const NEEDS_YOU_KIND_ICON: Record<NeedsYouKind, Icon> = {
  question: ChatCircleDotsIcon,
  permission: ShieldCheckIcon,
  approval: PlugsConnectedIcon,
  access: UserPlusIcon,
  review: EyeIcon,
  change_request: GitPullRequestIcon,
  goal: TargetIcon,
};

/**
 * A link row of the Bots column and the Bot cards: the sidebar row's shape
 * (8px radius, `px-2`, the hover fill) without the sidebar context, so the
 * All bots page can draw the same rows.
 */
export const BOT_NAV_ROW =
  'hover:bg-hover focus-visible:ring-ring flex w-full min-w-0 items-center gap-2 rounded-md px-2 text-sm outline-none focus-visible:ring-2 [&_svg]:size-4 [&_svg]:shrink-0';

/** The list around those rows. */
export const BOT_NAV_LIST = 'flex w-full min-w-0 flex-col gap-px';

/** The web path of an item, or null when its `href` is not an app path. */
export function needsYouHref(projectId: string, item: Pick<NeedsYouItem, 'href'>): string | null {
  return needsYouPath(uiRoutes().project(projectId), item.href);
}

/**
 * One item: its kind glyph, its title, and the small mark of the Bot it
 * belongs to. A resolved item (`muted`) draws a check and meta ink. The link
 * goes where the item is decided (`href`). Shared by the sidebar section, the
 * Bot card and the Bot panel's Needs-you tab, so all three read the same.
 */
export function NeedsYouRow({
  projectId,
  item,
  bot,
  muted = false,
  showBot = true,
  onNavigate,
}: {
  projectId: string;
  item: NeedsYouItem;
  bot: Bot | undefined;
  muted?: boolean;
  /** False on a Bot's own card: the card already names the Bot. */
  showBot?: boolean;
  onNavigate?: () => void;
}) {
  const tKind = useTranslations('bots.page.needsYou.kind');
  const href = needsYouHref(projectId, item);
  const KindIcon = muted ? CheckCircleIcon : NEEDS_YOU_KIND_ICON[item.kind];
  const body = (
    <>
      <KindIcon aria-hidden className="text-muted-foreground" />
      <span className="sr-only">{tKind(item.kind)}: </span>
      <span className={cn('min-w-0 flex-1 truncate', muted ? 'text-muted-foreground' : 'text-foreground')}>
        {item.title}
      </span>
      {showBot && bot ? <BotMarkTile bot={bot} tile={18} className="ml-auto" /> : null}
    </>
  );
  return (
    <li>
      {href ? (
        <Link href={href} prefetch onClick={onNavigate} title={item.detail ?? item.title} className={cn(BOT_NAV_ROW, 'h-8')}>
          {body}
        </Link>
      ) : (
        <span aria-disabled title={item.detail ?? item.title} className={cn(BOT_NAV_ROW, 'h-8 hover:bg-transparent')}>
          {body}
        </span>
      )}
    </li>
  );
}

/** A section title of the Bots column: a label and its count. */
export function BotColumnHeading({ id, label, count }: { id: string; label: string; count?: number }) {
  return (
    <h3 id={id} className="text-sidebar-foreground flex h-8 items-center gap-1.5 px-2 text-sm font-medium">
      {label}
      {count ? <CountBadge count={count} /> : null}
    </h3>
  );
}

/**
 * A column section's body while its read has no answer: the shared spinner
 * while it loads, else one line and Try again after a failed first read. The
 * heading above stays, so the section keeps its slot.
 */
export function BotSectionPending({ failed, onRetry }: { failed: boolean; onRetry: () => void }) {
  const t = useTranslations('bots.nav');
  const tPage = useTranslations('botPage');
  if (!failed) {
    return (
      <div aria-busy className="flex h-8 items-center px-2">
        <Loading className="size-4" />
      </div>
    );
  }
  return (
    <div className="text-muted-foreground flex h-8 items-center gap-2 px-2 text-xs">
      <span className="truncate">{t('loadFailed')}</span>
      <Button variant="ghost" size="xs" className="shrink-0" onClick={onRetry}>
        {tPage('tryAgain')}
      </Button>
    </div>
  );
}

/**
 * One quiet line when the feed answered without some of its stores
 * (`failed_sources`): the list is partial, so it never reads as "nothing
 * needs you". Try again reads the feed again.
 */
export function NeedsYouPartial({ onRetry }: { onRetry: () => void }) {
  const t = useTranslations('bots.nav');
  const tPage = useTranslations('botPage');
  return (
    <div className="text-muted-foreground flex h-8 items-center gap-2 px-2 text-xs">
      <span className="truncate">{t('partial')}</span>
      <Button variant="ghost" size="xs" className="shrink-0" onClick={onRetry}>
        {tPage('tryAgain')}
      </Button>
    </div>
  );
}

/**
 * "Needs you N": what waits on the caller across the workspace, one list in
 * kind order (the row's kind glyph tells the kinds apart), each row with the
 * asking Bot's mark. Then "Resolved today N", folded; open, it lists what was
 * resolved today in meta ink. While the feed loads, or after a failed first
 * read, the section keeps its heading over the spinner or a retry. A feed
 * that answered without some of its stores adds one line that says so. It
 * hides when nothing is open, nothing was resolved today and every store read.
 * Two hosts: the Bots column, and the top of Bots home (`limit`: past that
 * many rows the rest fold behind "Show all").
 */
export function BotNeedsYouSection({
  projectId,
  bots,
  limit,
  className,
}: {
  projectId: string;
  bots: readonly Bot[];
  limit?: number;
  className?: string;
}) {
  const t = useTranslations('bots.nav');
  const headingId = useId();
  const sidebar = useOptionalSidebar();
  const feed = useNeedsYou(projectId);
  const [expanded, setExpanded] = useState(false);
  if (!feed.data) {
    if (!feed.isLoading && !feed.isError) return null;
    return (
      <section aria-labelledby={headingId} className={cn('flex flex-col', className)}>
        <BotColumnHeading id={headingId} label={t('needsYou')} />
        <BotSectionPending failed={feed.isError} onRetry={() => void feed.refetch()} />
      </section>
    );
  }
  const items = feed.data.items ?? [];
  const resolved = feed.data.resolved_today ?? [];
  const partial = (feed.data.failed_sources ?? []).length > 0;
  if (items.length === 0 && resolved.length === 0 && !partial) return null;
  const botsById = new Map(bots.map((bot) => [bot.bot_id, bot]));
  const close = () => {
    if (sidebar?.isMobile) sidebar.setOpenMobile(false);
  };
  const sorted = sortNeedsYou(items);
  const folds = limit !== undefined && sorted.length > limit;
  const shown = folds && !expanded ? sorted.slice(0, limit) : sorted;
  return (
    <section aria-labelledby={headingId} className={cn('flex flex-col', className)}>
      <BotColumnHeading id={headingId} label={t('needsYou')} count={items.length} />
      {shown.length > 0 ? (
        <ul className={BOT_NAV_LIST}>
          {shown.map((item) => (
            <NeedsYouRow
              key={item.id}
              projectId={projectId}
              item={item}
              bot={item.bot_id ? botsById.get(item.bot_id) : undefined}
              onNavigate={close}
            />
          ))}
        </ul>
      ) : null}
      {folds ? (
        <Button
          variant="ghost"
          size="xs"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
          className="text-muted-foreground hover:text-foreground w-fit"
        >
          {expanded ? t('showLess') : t('showAll', { count: sorted.length })}
        </Button>
      ) : null}
      {partial ? <NeedsYouPartial onRetry={() => void feed.refetch()} /> : null}
      <NeedsYouResolvedFold projectId={projectId} items={resolved} botsById={botsById} onNavigate={close} />
    </section>
  );
}

/**
 * "Resolved today N", folded: open, it lists what was resolved today in meta
 * ink. The badge and `aria-expanded` carry the fold's state: no caret beside
 * a count. Nothing when nothing was resolved. `botsById` absent: the rows
 * leave out the Bot's mark (one Bot's own list).
 */
export function NeedsYouResolvedFold({
  projectId,
  items,
  botsById,
  onNavigate,
}: {
  projectId: string;
  items: readonly NeedsYouItem[];
  botsById?: ReadonlyMap<string, Bot>;
  onNavigate?: () => void;
}) {
  const t = useTranslations('bots.nav');
  const [open, setOpen] = useState(false);
  const listId = useId();
  if (items.length === 0) return null;
  return (
    <>
      <Button
        variant="ghost"
        size="xs"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((value) => !value)}
        className="text-muted-foreground hover:text-foreground w-fit gap-1.5"
      >
        {t('resolvedToday')}
        <CountBadge count={items.length} />
      </Button>
      {open ? (
        <ul id={listId} className={BOT_NAV_LIST}>
          {items.map((item) => (
            <NeedsYouRow
              key={item.id}
              projectId={projectId}
              item={item}
              bot={item.bot_id ? botsById?.get(item.bot_id) : undefined}
              showBot={!!botsById}
              muted
              onNavigate={onNavigate}
            />
          ))}
        </ul>
      ) : null}
    </>
  );
}
