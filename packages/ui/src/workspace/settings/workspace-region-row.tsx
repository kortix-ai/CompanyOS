'use client';

// Workspace settings → General → Region: where the workspace's Files and its
// sessions' sandboxes run. It replaced the `us_region` feature flag
// (2026-12-04). The API owns every decision (`GET|PATCH
// /v1/workspaces/:id/region`, apps/api/src/projects/workspace-region.ts): the
// regions offered, and whether the region can still change. The row is absent
// while the deployment offers one region: there is nothing to choose.
//
// The region changes until the first session starts or the first file is
// written to the Drive (reads never lock it). After that the row shows the
// region as text, not a disabled select, and its description says why, with
// an inline link that emails support, who move the Files
// (apps/api/scripts/move-drives-region.ts). With the EU data boundary on, the
// row reads Europe and says why. A member who may not change it sees text too.

import { getWorkspaceRegion, setWorkspaceRegion, type WorkspaceRegion, type WorkspaceRegionId } from '@kortix/sdk';
import { contract } from '@kortix/sdk/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { SettingsRow } from '../../primitives/settings-row';
import { errorToast, successToast } from '../../primitives/toast';
import { useTranslations } from '../../i18n';

const SUPPORT_EMAIL = 'support@kortix.com';

export const workspaceRegionQueryKey = (workspaceId: string) => ['workspace-region', workspaceId] as const;

/** The email that asks support to move the workspace to another region. */
function moveRegionEmail(workspaceId: string): string {
  const subject = encodeURIComponent('Move our workspace to another region');
  const body = encodeURIComponent(`Workspace ID: ${workspaceId}`);
  return `mailto:${SUPPORT_EMAIL}?subject=${subject}&body=${body}`;
}

export function WorkspaceRegionRow({ workspaceId, canManage }: { workspaceId: string; canManage: boolean }) {
  const t = useTranslations('settings.workspace');
  const queryClient = useQueryClient();
  const queryKey = workspaceRegionQueryKey(workspaceId);
  const { data: view } = useQuery({
    queryKey,
    queryFn: () => getWorkspaceRegion(workspaceId),
    ...contract('config'),
  });
  const regionName = (id: WorkspaceRegionId) => (id === 'us' ? t('regionUs') : t('regionEu'));
  const mutation = useMutation({
    mutationFn: (region: WorkspaceRegionId) => setWorkspaceRegion(workspaceId, region),
    onSuccess: (next: WorkspaceRegion) => {
      queryClient.setQueryData(queryKey, next);
      successToast(t('regionSaved', { region: regionName(next.region) }));
    },
    onError: (error: Error) => {
      errorToast(error.message || t('regionSaveFailed'));
      // A 409 means the workspace gained data since the read: show the lock.
      void queryClient.invalidateQueries({ queryKey });
    },
  });

  if (!view || view.regions.length < 2) return null;

  const editable = canManage && view.can_change;
  const description =
    view.locked_by === 'data_boundary' ? (
      t('regionLockedBoundary')
    ) : view.locked_by === 'in_use' ? (
      <>
        {t('regionLockedInUse')}{' '}
        {canManage ? (
          <a href={moveRegionEmail(workspaceId)} className="text-foreground underline-offset-4 hover:underline">
            {t('regionMove')}
          </a>
        ) : null}
      </>
    ) : (
      t('regionDescription')
    );

  return (
    <SettingsRow label={t('region')} description={description}>
      {editable ? (
        <Select
          value={view.region}
          onValueChange={(value) => mutation.mutate(value as WorkspaceRegionId)}
          disabled={mutation.isPending}
        >
          <SelectTrigger aria-label={t('region')} className="w-48" data-testid="workspace-region-select">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end">
            {view.regions.map((region) => (
              <SelectItem key={region.id} value={region.id}>
                {regionName(region.id)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : (
        <span className="text-foreground text-sm" data-testid="workspace-region-value">
          {regionName(view.region)}
        </span>
      )}
    </SettingsRow>
  );
}
