'use client';

import { ProjectFilesProvider } from '../../../files/project';
import { ReviewCenterConnected } from './review-center-connected';
import { AssignedInbox } from '../../../workspace/review/assigned-inbox';
import { ReviewPageSkeleton } from '../../../workspace/review/review-skeleton';
import { useFeatureFlag, useProjectName } from '@kortix/sdk/react';

/**
 * The Review Center inbox — the per-project human-in-the-loop inbox wired
 * to live data. On for every project. Each verdict shows only for a viewer
 * who holds the leaves its route asserts (`ReviewCenterConnected`, KRTX-1720).
 */
export function ReviewView({ projectId }: { projectId: string }) {
  // One source for the project name — see `useProjectName`'s doc comment.
  // Reads the SAME qk.project.detail(projectId) entry the legacy panel
  // already mounts whenever the panel is open (this view only renders while
  // that panel is open), so this is a cache hit, not a second `getProject`
  // request for data the parent already holds.
  const projectName = useProjectName(projectId) ?? '';

  const flag = useFeatureFlag(projectId, 'review_v2');
  if (flag.isLoading) return <ReviewPageSkeleton />;

  return (
    <div className="bg-background flex h-full min-h-0 flex-col">
      <ProjectFilesProvider value={{ projectId, ref: '', defaultBranch: '' }}>
        {flag.enabled
          ? <AssignedInbox key={projectId} projectId={projectId} projectName={projectName} />
          : <ReviewCenterConnected projectName={projectName} />}
      </ProjectFilesProvider>
    </div>
  );
}
