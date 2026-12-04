'use client';

// Workspace settings → General → "Sandboxes in the US": the opt-in that runs
// the workspace's sandboxes and Files in the United States. Off = Europe, the
// home region; the Kortix servers and database stay where they are either
// way. It replaced the `us_region` feature flag (2026-12-04). One switch, not
// a region picker: a full choice between regions is parked
// (learnings work/workspace-regions/). The API owns every decision
// (`GET|PATCH /v1/workspaces/:id/region`, apps/api/src/projects/workspace-region.ts).
// The row is absent while the deployment offers no US region.
//
// The switch works until the first session starts or the first file is
// written to the Drive (reads never lock it). After that it is disabled and
// its description says why, with an inline link that emails support, who move
// the Files (apps/api/scripts/move-drives-region.ts). With the EU data
// boundary on it is off and disabled, and says why.

import { getWorkspaceRegion, setWorkspaceRegion, type WorkspaceRegion } from '@kortix/sdk';
import { contract } from '@kortix/sdk/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { SettingsRow } from '../../primitives/settings-row';
import { Switch } from '../../primitives/switch';
import { errorToast, successToast } from '../../primitives/toast';
import { useTranslations } from '../../i18n';

const SUPPORT_EMAIL = 'support@kortix.com';

export const workspaceRegionQueryKey = (workspaceId: string) => ['workspace-region', workspaceId] as const;

/** The email that asks support to move the workspace's sandboxes and Files. */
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
  const mutation = useMutation({
    mutationFn: (inUs: boolean) => setWorkspaceRegion(workspaceId, inUs ? 'us' : 'eu'),
    onSuccess: (next: WorkspaceRegion) => {
      queryClient.setQueryData(queryKey, next);
      successToast(next.region === 'us' ? t('regionSavedUs') : t('regionSavedEu'));
    },
    onError: (error: Error) => {
      errorToast(error.message || t('regionSaveFailed'));
      // A 409 means the workspace gained data since the read: show the lock.
      void queryClient.invalidateQueries({ queryKey });
    },
  });

  if (!view || !view.regions.some((region) => region.id === 'us')) return null;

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
      <Switch
        checked={view.region === 'us'}
        onCheckedChange={(checked) => mutation.mutate(checked)}
        disabled={!canManage || !view.can_change || mutation.isPending}
        aria-label={t('region')}
        className="shrink-0"
        data-testid="workspace-region-switch"
      />
    </SettingsRow>
  );
}
