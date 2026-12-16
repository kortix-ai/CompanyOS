'use client';

import {
  FoldersIcon,
  GitPullRequestIcon,
  GlobeSimpleIcon,
  HardDrivesIcon,
  TargetIcon,
} from '@phosphor-icons/react';
import type { ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { filesRow } from '../../internal/layout/files-nav-label';
import { useCapabilityAccess, useProjectNavRows } from '../../internal/layout/project-settings-nav';
import { reviewHref } from '../../internal/lib/capability-tab-routes';
import { uiRoutes } from '../../lib/routes';
import { useUiPathname } from '../../providers/ui-provider';
import { useAppsRowVisible } from './footer/project-apps-nav';
import { useGoalsRowVisible } from './footer/project-goals-nav';
import { isRailPanelPage, railPanelPageOf } from './rail-page-panel';

/** The shared pages the agent rail (`agent_rail`) shows as links of their own. */
export const PINNABLE_PAGES = ['review', 'files', 'apps', 'goals'] as const;
export type PinnablePage = (typeof PINNABLE_PAGES)[number];

/** What a shared rail item draws: its link, name and icon. Null: the page is not offered here. */
type PinnedPage = { href: string; label: string; icon: ReactNode } | null;

function usePinnedReview(projectId: string): PinnedPage {
  const t = useTranslations('sidebar');
  const access = useCapabilityAccess(projectId);
  const href = reviewHref(projectId);
  if (!href || !access.settled || !access.tabs.includes('review')) return null;
  return { href, label: t('spaces.review'), icon: <GitPullRequestIcon /> };
}

function usePinnedFiles(projectId: string): PinnedPage {
  const t = useTranslations('sidebar');
  const target = useProjectNavRows(projectId).files;
  const row = target ? filesRow(projectId, target) : null;
  if (!row) return null;
  return { href: row.href, label: t(row.label), icon: row.label === 'drive' ? <HardDrivesIcon /> : <FoldersIcon /> };
}

function usePinnedApps(projectId: string): PinnedPage {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const visible = useAppsRowVisible(projectId);
  const href = uiRoutes().apps(projectId);
  if (!visible || !href) return null;
  return { href, label: tI18nComplete.raw('text89dd748442c1'), icon: <GlobeSimpleIcon /> };
}

function usePinnedGoals(projectId: string): PinnedPage {
  const t = useTranslations('sidebar');
  const visible = useGoalsRowVisible(projectId);
  const href = uiRoutes().goals(projectId);
  if (!visible || !href) return null;
  return { href, label: t('goals'), icon: <TargetIcon /> };
}

const PINNED_HOOKS: Record<PinnablePage, (projectId: string) => PinnedPage> = {
  review: usePinnedReview,
  files: usePinnedFiles,
  apps: usePinnedApps,
  goals: usePinnedGoals,
};

/**
 * One pinned page on the rail. Each id is its own component, so its hook
 * order never changes between renders.
 */
export function PinnedRailItem({
  projectId,
  id,
  render,
}: {
  projectId: string;
  id: PinnablePage;
  render: (page: NonNullable<PinnedPage>, current: boolean) => ReactNode;
}) {
  const page = PINNED_HOOKS[id](projectId);
  const pathname = useUiPathname();
  if (!page) return null;
  const path = page.href.split('?')[0]!;
  // Apps and Goals: the panel's own rule, so Apps is current on an artifact too.
  const current = isRailPanelPage(id)
    ? railPanelPageOf(projectId, pathname) === id
    : !!pathname && (pathname === path || pathname.startsWith(`${path}/`));
  return <>{render(page, current)}</>;
}
