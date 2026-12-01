'use client';

import type { Bot } from '@kortix/sdk';
import { useBots, useFeatureFlag } from '@kortix/sdk/react';
import { PlusIcon, RobotIcon } from '@phosphor-icons/react';
import { useState, type ReactNode } from 'react';

import { FeatureGateScreen } from '../../customize/shared/feature-gate-screen';
import { useLocale, useTranslations } from '../../i18n';
import { AgentMark } from '../../internal/components/agent-mark';
import { useIsMobile } from '../../internal/hooks';
import { ProjectPageHeader } from '../../internal/layout/project-page-header';
import { relativeTime } from '../../internal/lib/relative-time';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { EmptyArt } from '../../primitives/empty-art';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import Hint from '../../primitives/hint';
import { InlineMetaTime } from '../../primitives/inline-meta';
import Loading from '../../primitives/loading';
import { UiLink as Link, useUiRouter } from '../../providers/ui-provider';
import { BotSidebarList, sortBots } from './bot-sidebar-list';
import { botMarkSlug, BotRowState } from './bot-status';
import { BotView } from './bot-view';
import { BOT_TEMPLATE_SHORTCUTS, findBotTemplate, type BotTemplate } from './bot-templates';
import { CreateBotDialog } from './create-bot-dialog';

/** The one leading slot of every row and group header: all names start on one x. */
const LEAD = 'flex w-5 shrink-0 justify-center';
/** The one separator between a name and its inline fact. */
const SEP = (
  <span aria-hidden className="text-muted-foreground px-1.5">
    ·
  </span>
);

type HomeGroup = 'needsYou' | 'working' | 'idle' | 'archived';
/** Order of urgency: what waits on the viewer, what runs, what rests. */
const GROUP_ORDER: readonly HomeGroup[] = ['needsYou', 'working', 'idle', 'archived'];

function groupOf(bot: Bot): HomeGroup {
  if (bot.archived_at) return 'archived';
  if (bot.open_inbox_count > 0 || bot.status === 'waiting') return 'needsYou';
  if (bot.status === 'working') return 'working';
  return 'idle';
}

/**
 * `/workspaces/<id>/bot[/<botId>]` (flag `kortix_bot`). Bots are the point of
 * contact: a person chats with a Bot, and the Bot does the work in the
 * background and brings back the result.
 *
 * `/bot`: the Bots home, every Bot in groups by what it needs, or the first-Bot
 * empty state with template shortcuts. `/bot/<botId>`: the Bot's chat. With
 * the icon rail the sidebar panel lists the Bots; without it (flag off, or
 * below `md`) the chat page keeps its own Bots column, the same
 * `BotSidebarList`.
 */
export function BotsPage({ projectId, botId = null }: { projectId: string; botId?: string | null }) {
  const t = useTranslations('botPage');
  const flag = useFeatureFlag(projectId, 'kortix_bot');
  const railFlag = useFeatureFlag(projectId, 'sidebar_rail').enabled;
  const isMobile = useIsMobile();
  // Archived Bots come too: the API adds only the ones the viewer can configure (and so unarchive).
  const bots = useBots(flag.enabled ? projectId : null, { archived: true });
  const router = useUiRouter();
  const [creating, setCreating] = useState(false);
  // A template shortcut opens the dialog at its form, filled from that template.
  const [startTemplateId, setStartTemplateId] = useState<string | null>(null);
  const startCreating = (templateId: string | null = null) => {
    setStartTemplateId(templateId);
    setCreating(true);
  };

  if (flag.isLoading) return null;
  if (!flag.enabled) {
    return <FeatureGateScreen featureKey="kortix_bot" featureName={t('title')} description={t('description')} />;
  }

  const dialog = (
    <CreateBotDialog
      projectId={projectId}
      open={creating}
      onOpenChange={setCreating}
      startTemplateId={startTemplateId}
      onCreated={(bot) => {
        const href = uiRoutes().bots?.(projectId, bot.bot_id);
        if (href) router.push(href);
      }}
    />
  );

  if (!botId) {
    return (
      <div className="bg-background flex h-svh max-h-svh min-h-0 flex-1 flex-col overflow-clip">
        <BotsHome
          projectId={projectId}
          bots={bots.data ?? []}
          loading={bots.isLoading}
          error={bots.isError}
          onRetry={() => void bots.refetch()}
          onCreate={startCreating}
        />
        {dialog}
      </div>
    );
  }

  // With the rail on a desktop, the sidebar panel is the Bots list: no second column here.
  const ownColumn = !(railFlag && !isMobile);
  return (
    <div className="bg-background flex h-svh max-h-svh min-h-0 flex-1 overflow-clip">
      {ownColumn ? (
        <div className="border-border hidden w-64 shrink-0 flex-col border-r md:flex">
          <ProjectPageHeader title={t('title')}>
            <Hint label={t('newBot')} side="bottom">
              <Button variant="ghost" size="icon-base" aria-label={t('newBot')} onClick={() => startCreating()}>
                <PlusIcon className="size-4" />
              </Button>
            </Hint>
          </ProjectPageHeader>
          <nav aria-label={t('title')} className="min-h-0 flex-1 p-2">
            <BotSidebarList projectId={projectId} />
          </nav>
        </div>
      ) : null}
      <div className="flex min-w-0 flex-1 flex-col">
        <BotView key={botId} projectId={projectId} botId={botId} />
      </div>
      {dialog}
    </div>
  );
}

/**
 * `/bot` with no Bot open: one header, then the Bots in groups (Needs you,
 * Working, Idle, Archived), each row one link with its mark, name, one line
 * of description, the open-item count or live dot, and when it last moved.
 * No Bot yet: the first-Bot empty state and three template shortcuts.
 */
function BotsHome({
  projectId,
  bots,
  loading,
  error,
  onRetry,
  onCreate,
}: {
  projectId: string;
  bots: Bot[];
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  onCreate: (templateId?: string | null) => void;
}) {
  const t = useTranslations('botPage');
  const hasBots = !loading && !error && bots.length > 0;

  let body: ReactNode;
  if (loading) {
    body = (
      <div aria-busy className="flex justify-center py-16">
        <Loading className="size-5" />
      </div>
    );
  } else if (error) {
    body = (
      <ErrorState
        size="sm"
        className="py-16"
        title={t('home.loadFailed')}
        description={t('home.loadFailedDescription')}
        action={
          <Button variant="outline" size="sm" onClick={onRetry}>
            {t('tryAgain')}
          </Button>
        }
      />
    );
  } else if (bots.length === 0) {
    body = (
      <div className="flex flex-col items-center gap-6 px-3 pt-4 pb-16">
        <EmptyState
          media={<EmptyArt icon={RobotIcon} />}
          title={t('home.emptyTitle')}
          description={t('home.emptyDescription')}
          action={
            <Button size="sm" className="gap-1.5" onClick={() => onCreate()}>
              <PlusIcon className="size-3.5 shrink-0" />
              {t('newBot')}
            </Button>
          }
        />
        <TemplateShortcuts onPick={onCreate} />
      </div>
    );
  } else {
    const sorted = sortBots(bots);
    body = (
      <div className="@container/list w-full min-w-0 space-y-6 py-2">
        {GROUP_ORDER.map((group) => {
          const rows = sorted.filter((bot) => groupOf(bot) === group);
          if (rows.length === 0) return null;
          const headingId = `bot-home-group-${group}`;
          return (
            <section key={group} aria-labelledby={headingId}>
              <div className="border-border flex h-8 items-center gap-3 border-b px-3 text-xs">
                <span className={LEAD} />
                <h2 id={headingId} className="text-foreground font-medium">
                  {t(`home.groups.${group}`)}
                </h2>
                <span className="text-muted-foreground tabular-nums">{rows.length}</span>
              </div>
              <ul>
                {rows.map((bot) => (
                  <BotHomeRow key={bot.bot_id} projectId={projectId} bot={bot} attention={group === 'needsYou'} />
                ))}
              </ul>
            </section>
          );
        })}
      </div>
    );
  }

  return (
    <>
      <ProjectPageHeader title={t('title')}>
        {/* The empty state carries its own New bot: one call to action per screen. */}
        {hasBots ? (
          <Button size="sm" className="gap-1.5" onClick={() => onCreate()}>
            <PlusIcon className="size-3.5 shrink-0" />
            {t('newBot')}
          </Button>
        ) : null}
      </ProjectPageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto">{body}</div>
    </>
  );
}

/**
 * One Bot on one line. Name ink only in the Needs you group (law 2: live and
 * resting rows read in meta ink). The description gives up its space first,
 * and shows only once the list is 576px wide.
 */
function BotHomeRow({ projectId, bot, attention }: { projectId: string; bot: Bot; attention: boolean }) {
  const locale = useLocale();
  const href = uiRoutes().bots?.(projectId, bot.bot_id);
  if (!href) return null;
  return (
    <li className="duration-fast hover:bg-hover relative flex h-11 items-center gap-3 px-3 transition-colors">
      <span className={LEAD}>
        <AgentMark slug={botMarkSlug(bot)} size={14} label={bot.name} />
      </span>
      <Link
        href={href}
        prefetch
        className="focus-visible:after:ring-ring flex min-w-0 flex-1 items-baseline outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset"
      >
        <span className={cn('max-w-full shrink-0 truncate text-sm', attention ? 'text-foreground' : 'text-muted-foreground')}>
          {bot.name}
        </span>
        {bot.description ? (
          <span className="text-muted-foreground hidden min-w-0 truncate text-xs @xl/list:inline">
            {SEP}
            {bot.description}
          </span>
        ) : null}
      </Link>
      <span className="flex w-6 shrink-0 items-center justify-end">
        <BotRowState bot={bot} />
      </span>
      <span className="text-muted-foreground w-20 shrink-0 text-right text-xs whitespace-nowrap tabular-nums">
        {/* Above the row's stretched link, so the exact time shows on hover. */}
        <span className="relative z-10">
          <InlineMetaTime date={bot.updated_at} locale={locale}>
            {relativeTime(bot.updated_at, locale)}
          </InlineMetaTime>
        </span>
      </span>
    </li>
  );
}

/** Under the first-Bot empty state: a few templates that open "New bot" at its form, already filled in. */
function TemplateShortcuts({ onPick }: { onPick: (templateId: string) => void }) {
  const t = useTranslations('botPage');
  const templates = BOT_TEMPLATE_SHORTCUTS.map(findBotTemplate).filter((tpl): tpl is BotTemplate => tpl !== undefined);
  return (
    <section aria-labelledby="bot-template-shortcuts" className="w-full max-w-md space-y-2">
      <h2 id="bot-template-shortcuts" className="text-muted-foreground px-3 text-xs font-medium">
        {t('home.templates')}
      </h2>
      <ul className="divide-border border-border bg-background divide-y overflow-hidden rounded-md border">
        {templates.map((template) => {
          const TemplateIcon = template.icon;
          return (
            <li key={template.id}>
              <button
                type="button"
                className="focus-visible:ring-ring duration-fast hover:bg-hover flex h-11 w-full items-center gap-3 px-3 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset"
                onClick={() => onPick(template.id)}
              >
                <span className={LEAD}>
                  <TemplateIcon className="text-muted-foreground size-4" />
                </span>
                <span className="text-foreground shrink-0 truncate text-sm">{template.name}</span>
                <span className="text-muted-foreground min-w-0 flex-1 truncate text-xs">{template.tagline}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
