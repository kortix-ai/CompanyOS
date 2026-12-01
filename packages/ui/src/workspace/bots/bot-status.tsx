'use client';

import type { Bot } from '@kortix/sdk';

import { useTranslations } from '../../i18n';
import { AgentMarkGlyph, agentMarkTileClass, agentMarkVars } from '../../internal/components/agent-mark';
import { cn } from '../../lib/utils';
import { CountBadge } from '../../primitives/count-badge';
import { STATUS_BG, StatusDot } from '../../primitives/status';

/**
 * A Bot's face: the pixel mark seeded by its `bot_id`, so a rename keeps the
 * face. Pass it as `slug` to `AgentMark`.
 */
export function botMarkSlug(bot: Pick<Bot, 'bot_id'>): string {
  return bot.bot_id;
}

/**
 * The 14px mark on its 20px tile, without the hover hint: for a control that
 * already names the Bot in its own hint (a rail button).
 */
export function BotMarkTile({ bot, className }: { bot: Pick<Bot, 'bot_id'>; className?: string }) {
  const slug = botMarkSlug(bot);
  return (
    <span
      aria-hidden
      data-slot="agent-mark"
      style={{ ...agentMarkVars(slug), width: 20, height: 20 }}
      className={cn('inline-flex shrink-0 items-center justify-center rounded-sm bg-(--mark-tile)', agentMarkTileClass(slug), className)}
    >
      <AgentMarkGlyph slug={slug} size={14} />
    </span>
  );
}

/**
 * How many items wait on the viewer: a `CountBadge` in the waiting hue. The
 * waiting hue is orange everywhere on the Bot surface (the status dot's
 * `STATUS_DOT.warning`), so the badge takes the matching orange tint.
 */
export function BotNeedsYouBadge({ count, className }: { count: number; className?: string }) {
  const t = useTranslations('botPage');
  return (
    <CountBadge
      count={count}
      tone="waiting"
      aria-label={t('needsYouCount', { count })}
      className={cn(STATUS_BG.warning, className)}
    />
  );
}

/** The sum of open items over the Bots that still work: the number the rail and the home page show. */
export function botsNeedingYou(bots: readonly Bot[]): number {
  return bots.reduce((sum, bot) => sum + (bot.archived_at ? 0 : bot.open_inbox_count), 0);
}

/**
 * A Bot's live state as a dot: green while a run works, orange while an item
 * waits for a person. Idle and archived draw nothing: a resting state is not
 * news, and the archived group already says so.
 */
export function BotStatusDot({ status, className }: { status: Bot['status']; className?: string }) {
  const t = useTranslations('botPage');
  if (status === 'working') {
    return (
      <span role="img" aria-label={t('status.working')} className={className}>
        <StatusDot tone="success" />
      </span>
    );
  }
  if (status === 'waiting') {
    return (
      <span role="img" aria-label={t('status.waiting')} className={className}>
        <StatusDot tone="warning" />
      </span>
    );
  }
  return null;
}

/**
 * The trailing lane of a Bot row: the open-item count when something waits on
 * the viewer, else the live dot, else nothing. Archived Bots draw nothing.
 */
export function BotRowState({ bot }: { bot: Bot }) {
  if (bot.archived_at) return null;
  if (bot.open_inbox_count > 0) return <BotNeedsYouBadge count={bot.open_inbox_count} />;
  return <BotStatusDot status={bot.status} className="flex items-center" />;
}

/** The status word for the header: null while idle. */
export function useBotStatusLabel(status: Bot['status']): string | null {
  const t = useTranslations('botPage');
  if (status === 'working') return t('status.working');
  if (status === 'waiting') return t('status.waiting');
  if (status === 'archived') return t('status.archived');
  return null;
}
