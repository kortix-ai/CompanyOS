'use client';

import { useFeatureFlag } from '@kortix/sdk/react';
import { SunDimIcon } from '@phosphor-icons/react';

import { useTranslations } from '../../../i18n';
import { ProjectNavRow } from '../../../internal/layout/project-nav-row';
import { uiRoutes } from '../../../lib/routes';
import { useUiPathname } from '../../../providers/ui-provider';

/**
 * The Workspace memory row: the project's Company memory. It shows only with
 * `config_volume` on, where no channel opens the page; a host that serves no
 * Memory page gets no row.
 */
export function ProjectMemoryNavItem({ projectId }: { projectId: string }) {
  const t = useTranslations('spaces.memory.company');
  const pathname = useUiPathname();
  const visible = useFeatureFlag(projectId, 'config_volume').enabled;
  const href = uiRoutes().memory(projectId);
  if (!href || !visible) return null;
  return (
    <ProjectNavRow active={pathname?.startsWith(href) === true} label={t('title')} href={href} prefetch>
      <span className="shrink-0">
        <SunDimIcon />
      </span>
      {t('title')}
    </ProjectNavRow>
  );
}
