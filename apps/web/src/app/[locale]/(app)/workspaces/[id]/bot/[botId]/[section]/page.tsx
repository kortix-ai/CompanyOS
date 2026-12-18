'use client';

import dynamic from 'next/dynamic';
import { notFound, redirect, useParams, useSearchParams } from 'next/navigation';

import { decodeSpaceSegment } from '@kortix/ui';
import { AgentSectionPage } from '@kortix/ui/workspace/bots/agent-section-page';
import {
  agentRowHref,
  agentSettingsFocusOf,
  agentSettingsHref,
  agentSettingsRowOf,
  isAgentSection,
} from '@kortix/ui/workspace/bots/agent-sections';

const AppsView = dynamic(() => import('@/features/apps/apps-view').then((m) => m.AppsView), {
  ssr: false,
});

/**
 * /workspaces/[id]/bot/[botId]/[section] — one section of an Agent (flag
 * `kortix_v2_ux`): automations, knowledge or connections. The Agent's chat
 * stays at /bot/[botId]; the old /settings page opens the chat with the
 * settings dialog (`?settings=<row>`).
 */
export default function BotSectionPage() {
  const { id, botId, section } = useParams<{ id: string; botId: string; section: string }>();
  const search = useSearchParams();
  const decoded = decodeSpaceSegment(botId);
  if (decoded !== null && section === 'settings') {
    // A view names the row more precisely than its tab (`?tab=access&view=secrets` is Secrets).
    const view = search?.get('view');
    const tab = search?.get('tab');
    const row = agentSettingsRowOf(view) ?? agentSettingsRowOf(tab) ?? undefined;
    const focus = agentSettingsFocusOf(view) ?? agentSettingsFocusOf(tab);
    // A row a section page draws (Connections, Files, Triggers) opens that page.
    const href = row ? agentRowHref(id, decoded, row, focus) : agentSettingsHref(id, decoded);
    if (href) redirect(href);
  }
  if (decoded === null || !isAgentSection(section)) notFound();
  return (
    <AgentSectionPage
      key={`${decoded}:${section}`}
      projectId={id}
      botId={decoded}
      section={section}
      renderApps={({ agentName, grant, needsAppRead }) => (
        <AppsView projectId={id} surface={{ kind: 'agent', agentName }} grant={grant} needsAppRead={needsAppRead} />
      )}
    />
  );
}
