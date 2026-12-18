'use client';

import { listReviewInbox, reviewInboxNeedsYou, type ReviewSegment } from '@kortix/sdk';
import { qk, useFeatureFlag, useNeedsYou } from '@kortix/sdk/react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

/** One authorized page supplies the list, aggregate badges and agent feeds. */
export function useAssignedReviews(
  projectId: string,
  options: { status?: ReviewSegment; agent?: string; enabled?: boolean } = {},
) {
  const { status = 'needs_you', agent } = options;
  const query = useInfiniteQuery({
    queryKey: [...qk.project.reviewItemsScope(projectId), 'assigned', status, agent],
    queryFn: ({ pageParam }) => listReviewInbox(projectId, { status, agent, cursor: pageParam }),
    enabled: !!projectId && options.enabled !== false,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    staleTime: 5_000,
    refetchInterval: (result) => (result.state.data?.pages.length ?? 0) <= 1 ? 10_000 : false,
    refetchIntervalInBackground: false,
  });
  const pages = query.data?.pages;
  const page = useMemo(() => {
    if (!pages?.length) return undefined;
    const items = new Map(pages.flatMap((p) => p.items).map((item) => [item.id, item]));
    return { ...pages[0]!, items: [...items.values()], next_cursor: pages.at(-1)!.next_cursor };
  }, [pages]);
  return { ...query, page };
}

/** Mobile and disabled projects keep their existing Needs you contract. */
export function useReviewFeed(projectId: string | null, options?: { bot?: string }) {
  const flag = useFeatureFlag(projectId, 'review_v2');
  const feed = useNeedsYou(projectId, { bot: options?.bot, enabled: !flag.enabled && !flag.isLoading });
  const inbox = useAssignedReviews(projectId ?? '', { agent: options?.bot, enabled: flag.enabled });
  const data = useMemo(() => inbox.page && reviewInboxNeedsYou(inbox.page), [inbox.page]);
  return flag.enabled
    ? { data, assigned: inbox.page, isLoading: inbox.isLoading, isError: inbox.isError, more: inbox.hasNextPage, loadMore: inbox.fetchNextPage, loadingMore: inbox.isFetchingNextPage }
    : { data: feed.data, isLoading: feed.isLoading || flag.isLoading, isError: feed.isError };
}
