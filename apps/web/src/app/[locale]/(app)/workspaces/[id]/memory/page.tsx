'use client';

import { useParams } from 'next/navigation';

import { useTranslations } from '@/i18n/use-translations';
import { FeatureGateScreen } from '@kortix/ui/customize/shared/feature-gate-screen';
import { CompanyMemoryPage, useWorkspaceMemory } from '@kortix/ui/workspace';

/**
 * /workspaces/[id]/memory — the Company memory: what every agent in the project
 * knows. It exists with the project's `chat` or `config_volume` flag on: both
 * off, a deep link shows only that the flags are off, and no memory loads.
 */
export default function ProjectMemoryPage() {
  const { id } = useParams<{ id: string }>();
  const t = useTranslations('spaces.memory.company');
  const tFlag = useTranslations('settings.featureFlags.flags.channels');
  const memory = useWorkspaceMemory(id);

  if (memory.isLoading) return null;
  if (!memory.enabled) {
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
