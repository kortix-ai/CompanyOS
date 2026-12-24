'use client';

import { useProjectMemoryLayer, useProjectMemoryPages } from '@kortix/sdk/react';
import { useState } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { SettingsSectionHeader } from '../../primitives/settings-section-header';
import { MemoryView } from '../../workspace/memory/memory-view';
import { RememberPopover } from '../../workspace/memory/remember-popover';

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
  const tMemory = useTranslations('spaces.memory');
  const layer = useProjectMemoryLayer(projectId, layerKey);
  const pages = useProjectMemoryPages(projectId, layerKey);
  const [adding, setAdding] = useState(false);
  // With no page yet, the empty state in the middle holds the one button.
  const canAdd = !!pages.data?.length && !!layer.data?.can_write && !layer.data.read_only;
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="agent-editor-pane-memory">
      <SettingsSectionHeader
        title={t('nav.rows.memory')}
        description={t(personal ? 'memory.personal' : 'memory.shared', { name })}
        className={cn('shrink-0 border-b px-4 pb-6 md:px-8', host === 'page' ? 'pt-8 lg:pt-12' : 'pt-2')}
        action={
          canAdd ? (
            <RememberPopover projectId={projectId} layerKey={layerKey} place={name} open={adding} onOpenChange={setAdding}>
              <Button variant="outline">{tMemory('remember.open')}</Button>
            </RememberPopover>
          ) : undefined
        }
      />
      <MemoryView projectId={projectId} layerKey={layerKey} place={name} variant="settings" onDraftChange={onDraftChange} />
    </div>
  );
}
