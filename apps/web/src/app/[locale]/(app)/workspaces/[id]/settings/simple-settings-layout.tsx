'use client';

import { useFeatureFlag } from '@kortix/sdk/react';
import { useRouter, useSearchParams, useSelectedLayoutSegments } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';

import { CapabilitiesSkeleton } from '@kortix/ui/customize/shared/capability-skeleton';
import {
  isPersonalSettingsSection,
  isSimpleOnlySection,
  parseSettingsSection,
  resolveSettingsTarget,
} from '@kortix/ui/workspace/admin/simple-settings';
import { v2AdminRedirectHref } from '@kortix/ui/workspace/admin/workspace-settings-rail';
import {
  decodeSegment,
  ProjectAdminRoute,
} from '@/features/workspace/project-admin/project-admin-route';

/**
 * The one settings page (`simple_workspace`), mounted once in
 * `settings/layout.tsx`: the Workspace settings dashboard with a Personal
 * group, on the section the path names (`/settings` alone opens General).
 * Section switches keep it mounted, as `/admin` does.
 *
 * With the flag off, or while it loads, the pages below render alone and
 * behave as before. A segment that names no section is the `[tab]` page's to
 * resolve (a legacy redirect, else `/settings`).
 *
 * With `kortix_v2_ux` on as well, the agent-level sections (Agents, Skills,
 * Triggers, Events, Connectors) live on each Agent's pages: their addresses
 * move there before the dashboard mounts.
 */
export function SimpleSettingsLayout({ projectId, children }: { projectId: string; children: ReactNode }) {
  const segments = useSelectedLayoutSegments();
  const router = useRouter();
  const searchParams = useSearchParams();
  const simple = useFeatureFlag(projectId, 'simple_workspace');
  const v2 = useFeatureFlag(projectId, 'kortix_v2_ux');
  const raw = segments[0] ? decodeSegment(segments[0]) : undefined;
  const section = parseSettingsSection(raw);
  const rawV2Href =
    simple.enabled && section && !isSimpleOnlySection(section) && !isPersonalSettingsSection(section)
      ? v2AdminRedirectHref(projectId, section, undefined, new URLSearchParams(searchParams?.toString()))
      : null;
  // Decided once per section: a page that opened with a query it then clears
  // (Connectors' `?custom=1`, an OAuth `?c=`) stays, and never moves later.
  const [kept, setKept] = useState<string | null>(null);
  if (simple.enabled && section && !rawV2Href && kept !== section) setKept(section);
  const v2Href = section && kept === section ? null : rawV2Href;
  useEffect(() => {
    if (v2.isLoading || !v2.enabled || !v2Href) return;
    router.replace(v2Href);
  }, [v2.isLoading, v2.enabled, v2Href, router]);

  // A page key (`people`) or a section (`groups`) is the settings page's; anything else is the `[tab]` page's.
  if (!simple.enabled || (raw && !resolveSettingsTarget(raw))) return <>{children}</>;
  // Wait for the flag on an address that may move: the dashboard never flashes.
  if (v2Href && (v2.isLoading || v2.enabled)) return <CapabilitiesSkeleton />;

  return (
    <>
      <ProjectAdminRoute projectId={projectId} section={raw} simple />
      <div hidden>{children}</div>
    </>
  );
}
