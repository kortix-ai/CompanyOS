'use client';

import { useFeatureFlag } from '@kortix/sdk/react';

import { FeatureGateScreen } from '../../../customize/shared/feature-gate-screen';
import { useTranslations } from '../../../i18n';
import { ProjectPageHeader } from '../../../internal/layout/project-page-header';
import { TaskRowSkeleton } from './task-row';
import { TasksView } from './tasks-view';

/**
 * `/workspaces/<id>/tasks` (flag `kortix_bot`): the caller's tasks with all
 * their Bots. The page header, then the Tasks view: list and detail side by
 * side from 1024px of width, the list alone below (a task replaces it). With
 * the flag off it is the feature gate, as the Bots pages are.
 */
export function TasksPage({ projectId }: { projectId: string }) {
  const t = useTranslations('botTasks');
  const tBots = useTranslations('botPage');
  const flag = useFeatureFlag(projectId, 'kortix_bot');
  if (!flag.isLoading && !flag.enabled) {
    return <FeatureGateScreen featureKey="kortix_bot" featureName={tBots('title')} description={tBots('description')} />;
  }
  return (
    <div className="bg-background flex h-svh max-h-svh min-h-0 flex-1 flex-col overflow-clip">
      <ProjectPageHeader title={t('title')} />
      {flag.isLoading ? (
        // The list's own skeleton while the flag answers: no read starts before it says yes.
        <ul aria-busy className="px-1.5 pt-24">
          {[0, 1, 2, 3].map((index) => (
            <TaskRowSkeleton key={index} index={index} />
          ))}
        </ul>
      ) : (
        <TasksView projectId={projectId} />
      )}
    </div>
  );
}
