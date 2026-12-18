'use client';

import { actReviewItem, getReviewItem, type ApiReviewWork } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from '../../i18n';
import { useAccountMembers } from '../../internal/account-hub/use-account-members';
import { useBillingAccountId } from '../../internal/stores/billing-account-context';
import { Button } from '../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { invalidateReviewInbox } from './hooks/use-review-items';

export function ReassignReview({
  projectId,
  itemId,
  work,
  disabled,
}: {
  projectId: string;
  itemId: string;
  work: ApiReviewWork;
  disabled?: boolean;
}) {
  const t = useTranslations('hardcodedUi.reviewWork');
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const { emailByUserId } = useAccountMembers(useBillingAccountId());
  const members = [...emailByUserId.keys()].filter((id) => id !== work.reviewer_id);
  const reviewers = useQuery({
    queryKey: ['reviewers', projectId, itemId, work.revision, work.reviewer_id, members],
    enabled: open && !!work.can_act,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const eligible: string[] = [];
      for (let i = 0; i < members.length; i += 20) {
        signal.throwIfAborted();
        const { review_item } = await getReviewItem(projectId, itemId, {
          reviewerIds: members.slice(i, i + 20),
        });
        eligible.push(...(review_item.metadata.work?.eligible_reviewer_ids ?? []));
      }
      return eligible;
    },
  });
  const assign = useMutation({
    mutationFn: (reviewer_id: string) =>
      actReviewItem(projectId, itemId, {
        verdict: 'reassign',
        revision: work.revision,
        reviewer_id,
        key: crypto.randomUUID(),
      }),
    onSuccess: (row) => {
      qc.setQueryData([...qk.project.reviewItemsScope(projectId), 'item', itemId], row);
    },
    onSettled: () => invalidateReviewInbox(qc, projectId),
  });
  if (!work.can_act || !members.length) return null;
  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" disabled={disabled || assign.isPending}>
            {t('reassign')}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {reviewers.isFetching || reviewers.isError || !reviewers.data?.length ? (
            <DropdownMenuLabel>
              {t(reviewers.isFetching ? 'checkingReviewers' : reviewers.isError ? 'reassignFailed' : 'noReviewers')}
            </DropdownMenuLabel>
          ) : (
            reviewers.data.map((id) => (
              <DropdownMenuItem key={id} disabled={disabled || assign.isPending} onSelect={() => assign.mutate(id)}>
                {emailByUserId.get(id)}
              </DropdownMenuItem>
            ))
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {assign.isError && (
        <span role="alert" className="text-destructive text-sm">
          {t('reassignFailed')}
        </span>
      )}
    </>
  );
}
