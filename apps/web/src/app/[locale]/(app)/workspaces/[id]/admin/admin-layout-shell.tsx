'use client';

import { useBots, useFeatureFlag } from '@kortix/sdk/react';
import { useRouter, useSearchParams, useSelectedLayoutSegments } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';

import { parseDatasetSegments } from '@kortix/ui/customize/evals/eval-meta';
import { CapabilitiesSkeleton } from '@kortix/ui/customize/shared/capability-skeleton';
import { simpleSettingsHrefForAdminSection } from '@kortix/ui/workspace/admin/simple-settings';
import { v2AdminRedirectHref, v2AgentPageMoves } from '@kortix/ui/workspace/admin/workspace-settings-rail';
import {
  decodeSegment,
  ProjectAdminRoute,
} from '@/features/workspace/project-admin/project-admin-route';

/**
 * Persistent Workspace settings shell mounted once in `admin/layout.tsx`.
 * Keeps `SettingsFrame` and `ProjectAdminDashboard` mounted across section
 * switches (`agents` ↔ `skills` ↔ `connectors` ↔ `models` ↔ …) instead of
 * unmounting and remounting the entire dashboard on every tab change.
 *
 * Deep detail routes (`/admin/agents/[name]`, `/admin/connectors/[app]`,
 * `/admin/eval-jobs/[jobId]`, `/admin/eval-tasks/[taskId]`,
 * `/admin/eval-datasets/[...ref]`) render their page in `content={children}`;
 * section root pages return `null` so `ProjectAdminDashboard` renders the
 * active section pane directly.
 *
 * With `kortix_v2_ux` on, the agent-level sections (Agents, Skills, Triggers,
 * Events, Connectors) live on each Agent's pages. Their old addresses move
 * there (`v2AdminRedirectHref`) before the dashboard mounts, so it never
 * falls back to General on the way. Only a bare section root with no query
 * moves: a page below a section (a connector) or any query (an OAuth return,
 * `/admin/triggers?id=`, `/admin/agents?all=1`) stays here in the section's
 * unlisted pane. One agent (`/admin/agents/<name>`)
 * moves to its Bot page only when it is a Bot the caller may configure: a
 * subagent has no Bot page, and a viewer cannot open the Bot's settings, so
 * their editor stays here. The address waits for the roster.
 *
 * With `simple_workspace` on, a section root (`/admin`, `/admin/<section>`)
 * moves to the one settings page, `/settings/<section>`, after the
 * `kortix_v2_ux` move above. The deep pages below a section (an agent, a
 * connector, an eval job) stay here.
 */
export function AdminLayoutShell({
  projectId,
  children,
}: {
  projectId: string;
  children: ReactNode;
}) {
  const segments = useSelectedLayoutSegments();
  const router = useRouter();
  const searchParams = useSearchParams();
  const v2 = useFeatureFlag(projectId, 'kortix_v2_ux');
  const simple = useFeatureFlag(projectId, 'simple_workspace');
  const section = segments[0] ? decodeSegment(segments[0]) : undefined;
  const detail = segments[1] ? decodeSegment(segments[1]) : undefined;
  const hasDetailSegment = segments.length > 1;
  // One agent's page moves only to a Bot the caller may configure; the roster says which.
  const agentDetail = section === 'agents' && !!detail;
  const bots = useBots(v2.enabled && agentDetail ? projectId : null, { archived: true });
  // A roster that cannot load keeps the editor here: never a move to a page that may not exist.
  const isBot = bots.isError ? false : v2AgentPageMoves(agentDetail ? detail : undefined, bots.data);
  const rosterPending = agentDetail && isBot === undefined;
  // Where this address goes under `kortix_v2_ux`; null when it stays here.
  const rawV2Href = v2AdminRedirectHref(projectId, section, detail, new URLSearchParams(searchParams?.toString()), isBot);
  // Decided once per address: a page that opened with a query it then clears
  // (Connectors' `?custom=1`, an OAuth `?c=`) stays, and never moves later.
  const addressKey = `${section ?? ''}/${detail ?? ''}`;
  const [kept, setKept] = useState<string | null>(null);
  if (!rawV2Href && !rosterPending && kept !== addressKey) setKept(addressKey);
  const v2Href = kept === addressKey ? null : rawV2Href;
  useEffect(() => {
    if (v2.isLoading || !v2.enabled || !v2Href || rosterPending) return;
    router.replace(v2Href);
  }, [v2.isLoading, v2.enabled, v2Href, rosterPending, router]);
  // Next.js 16 `useSelectedLayoutSegments()` returns catch-all `[...ref]` segments
  // slash-joined (e.g. `['eval-datasets', 'suite/smoke']`). Split on `'/'` and guard
  // against malformed URI escapes so invalid `/admin/eval-datasets/...` refs fall back
  // to the section's list view instead of crashing the shell.
  const isValidDatasetDetail = (() => {
    if (!hasDetailSegment || section !== 'eval-datasets') return true;
    const datasetSegments = segments.slice(1).flatMap((s) => s.split('/'));
    try {
      return parseDatasetSegments(datasetSegments, null) !== null;
    } catch {
      return false;
    }
  })();
  const isDeepDetail = hasDetailSegment && isValidDatasetDetail;
  const agentPage = section === 'agents' && isDeepDetail;
  // Where a section root goes under `simple_workspace`; null for a deep page or a retired section.
  const simpleHref = isDeepDetail ? null : simpleSettingsHrefForAdminSection(projectId, section, searchParams?.toString());
  const v2Moves = !!v2Href && (v2.isLoading || v2.enabled);
  useEffect(() => {
    if (v2Moves || simple.isLoading || !simple.enabled || !simpleHref) return;
    router.replace(`${simpleHref}${simpleHref.includes('#') ? '' : window.location.hash}`);
  }, [v2Moves, simple.isLoading, simple.enabled, simpleHref, router]);

  // Wait for the flag on an address that may move: the old page never flashes.
  if (v2Moves) return <CapabilitiesSkeleton />;
  if (simpleHref && (simple.isLoading || simple.enabled)) return <CapabilitiesSkeleton />;

  return (
    <>
      <ProjectAdminRoute
        projectId={projectId}
        section={section}
        agentPage={agentPage}
        content={isDeepDetail ? children : undefined}
      />
      {isDeepDetail ? null : <div hidden>{children}</div>}
    </>
  );
}
