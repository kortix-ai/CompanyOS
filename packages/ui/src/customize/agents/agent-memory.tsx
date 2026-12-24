'use client';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { SettingsSectionHeader } from '../../primitives/settings-section-header';
import { MemoryView } from '../../workspace/memory/memory-view';

/**
 * The Memory row: what this agent remembers, as the pages its sessions read
 * and write. The same view a Space's memory uses, so a page is opened, edited,
 * restored and deleted the same way. An agent's pages are shared by everyone
 * who uses it; My Kortix (`personal`) keeps a set per person. A viewer who may
 * not write the agent's folder reads them (`layer.can_write`).
 */
export function AgentMemory({
  projectId,
  layerKey,
  name,
  personal,
  host,
  onDraftChange,
}: {
  projectId: string;
  layerKey: string;
  name: string;
  personal: boolean;
  host: 'page' | 'dialog';
  onDraftChange: (hasDraft: boolean) => void;
}) {
  const t = useTranslations('agentSettings');
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="agent-editor-pane-memory">
      <SettingsSectionHeader
        title={t('nav.rows.memory')}
        description={t(personal ? 'memory.personal' : 'memory.shared', { name })}
        className={cn('shrink-0 border-b px-4 pb-6 md:px-8', host === 'page' ? 'pt-8 lg:pt-12' : 'pt-2')}
      />
      <MemoryView projectId={projectId} layerKey={layerKey} place={name} variant="settings" onDraftChange={onDraftChange} />
    </div>
  );
}
