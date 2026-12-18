'use client';

/**
 * /workspaces/[id]/settings — the project's settings.
 *
 * The project's own settings are Project admin, `/admin/general` (General, Git
 * repository, Sandbox templates, Feature flags, Upgrades). This URL used to
 * open the merged ACCOUNT settings overlay on Profile instead, so a person
 * looking for "Delete project" met a danger zone that offered "Delete
 * account" (KRTX-2491). It is also where the project-scoped fallbacks land
 * (`/settings/<unknown tab>`, `/customize/<unknown section>`, `/members`), so
 * they now land on the project's settings too.
 *
 * Account tabs keep their deep links: `/workspaces/[id]/settings/[tab]` opens
 * the overlay on that tab.
 *
 * With `simple_workspace` on, this URL IS the settings page: the layout
 * (`simple-settings-layout.tsx`) renders it on General, and this page renders
 * nothing. The flag is read on the client, so the move to `/admin/general`
 * waits for it instead of guessing; a skeleton holds the page meanwhile.
 */

import { useFeatureFlag } from '@kortix/sdk/react';
import { useParams, useRouter } from 'next/navigation';
import { useEffect } from 'react';

import { CapabilitiesSkeleton } from '@kortix/ui/customize/shared/capability-skeleton';

export default function ProjectSettingsPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? '';
  const simple = useFeatureFlag(id, 'simple_workspace');
  const router = useRouter();
  useEffect(() => {
    if (!id || simple.isLoading || simple.enabled) return;
    router.replace(`/workspaces/${id}/admin/general`);
  }, [id, simple.isLoading, simple.enabled, router]);
  return simple.enabled ? null : <CapabilitiesSkeleton />;
}
