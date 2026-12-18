'use client';

import { useTranslations } from '../../i18n';
import { uiRoutes } from '../../lib/routes';
import { Button } from '../../primitives/button';
import { UiLink } from '../../providers/ui-provider';
import type { useReviewFeed } from './hooks/use-assigned-reviews';
import { ReviewVisual } from './review-evidence';

/** Agent lists use the same ask and pinned visual as the workspace inbox. */
export function AssignedLinks({ feed, limit, onOpen }: {
  feed: ReturnType<typeof useReviewFeed>;
  limit?: number;
  onOpen?: () => void;
}) {
  const page = useTranslations('hardcodedUi.reviewPage');
  const rows = feed.assigned?.items ?? [];
  return (
    <>
      {rows.slice(0, limit).map((row) => (
        <li key={row.id}>
          <UiLink
            href={uiRoutes().project(row.project_id) + '/review?id=' + encodeURIComponent(row.id)}
            prefetch={false}
            onClick={onOpen}
            title={row.ask}
            className="hover:bg-hover focus-visible:ring-ring flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm outline-none focus-visible:ring-2"
          >
            <ReviewVisual item={row} />
            <span className="line-clamp-2 min-w-0 leading-5 [overflow-wrap:anywhere]">{row.ask}</span>
          </UiLink>
        </li>
      ))}
      {feed.more && (limit === undefined || limit >= rows.length) && (
        <li>
          <Button variant="ghost" disabled={feed.loadingMore} onClick={() => void feed.loadMore()}>
            {page('loadMore')}
          </Button>
        </li>
      )}
    </>
  );
}
