'use client';

import { useParams } from 'next/navigation';

import { useTranslations } from '@/i18n/use-translations';
import { FeatureGateScreen } from '@kortix/ui/customize/shared/feature-gate-screen';
import { CompanyMemoryPage, useWorkspaceMemory } from '@kortix/ui/workspace';

/**
 * /workspaces/[id]/memory — the Workspace memory: what every agent in the
 * project knows. Only `config_volume` serves its layer (`company`): `chat`
 * alone shows one line and loads nothing, and both flags off show the gate.
 */
export default function ProjectMemoryPage() {
  const { id } = useParams<{ id: string }>();
  const t = useTranslations('spaces.memory.company');
  const tFlag = useTranslations('settings.featureFlags.flags.channels');
  const { page } = useWorkspaceMemory(id);

  if (page === 'loading') return null;
  if (page === 'unavailable') {
    return (
      <div className="mx-auto w-full max-w-3xl p-4">
        <p className="text-muted-foreground text-sm">{t('unavailable')}</p>
      </div>
    );
  }
  if (page === 'gate') {
    return (
      <div className="mx-auto w-full max-w-3xl p-4">
        <FeatureGateScreen
          featureKey="channels"
          featureName={tFlag('name')}
          description={t('gateDescription')}
        />
      </div>
    );
  }
  return <CompanyMemoryPage projectId={id} />;
}
