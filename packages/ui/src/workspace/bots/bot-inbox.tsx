'use client';

import { useNeedsYou } from '@kortix/sdk/react';

import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { ErrorState } from '../../primitives/error-state';
import Loading from '../../primitives/loading';
import { BOT_NAV_LIST, NeedsYouPartial, NeedsYouResolvedFold, NeedsYouRow } from './bot-needs-you-section';
import { sortNeedsYou } from './bot-nav-model';

/**
 * "Needs you" for one Bot: what its sessions wait on the viewer for (the
 * workspace's one feed, `useNeedsYou` with `bot`), in the sidebar section's
 * order, then "Resolved today" folded. The rows are the sidebar section's
 * `NeedsYouRow` without the Bot's mark: the panel already names the Bot.
 */
export function BotNeedsYou({ projectId, botId }: { projectId: string; botId: string }) {
  const t = useTranslations('bots.page.needsYou');
  const tPage = useTranslations('botPage');
  const feed = useNeedsYou(projectId, { bot: botId });

  if (feed.isLoading) {
    return (
      <div aria-busy className="flex justify-center py-10">
        <Loading className="size-5" />
      </div>
    );
  }
  if (feed.isError && !feed.data) {
    return (
      <ErrorState
        size="sm"
        className="py-16"
        title={t('loadFailed')}
        action={
          <Button variant="outline" size="sm" onClick={() => void feed.refetch()}>
            {tPage('tryAgain')}
          </Button>
        }
      />
    );
  }
  const open = feed.data?.items ?? [];
  const resolved = feed.data?.resolved_today ?? [];
  // A store that did not read: the list is partial, so it never says "nothing waits".
  const partial = (feed.data?.failed_sources ?? []).length > 0;
  return (
    // `px-2.5` plus the row's `px-2` puts every glyph near the tab row's first label, as the Tasks tab.
    <div className="flex flex-col gap-3 px-2.5 py-2">
      {open.length === 0 ? (
        partial ? null : <p className="text-muted-foreground px-2 py-4 text-sm">{t('empty')}</p>
      ) : (
        <ul aria-label={t('label')} className={BOT_NAV_LIST}>
          {sortNeedsYou(open).map((item) => (
            <NeedsYouRow key={item.id} projectId={projectId} item={item} bot={undefined} showBot={false} />
          ))}
        </ul>
      )}
      {partial ? <NeedsYouPartial onRetry={() => void feed.refetch()} /> : null}
      <div className="flex flex-col">
        <NeedsYouResolvedFold projectId={projectId} items={resolved} />
      </div>
    </div>
  );
}
