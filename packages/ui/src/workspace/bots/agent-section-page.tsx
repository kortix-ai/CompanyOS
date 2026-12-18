'use client';

/**
 * One section of an Agent (`kortix_v2_ux`): Automations, Knowledge or
 * Connections (`agent-sections.ts`). The page is the agent editor
 * (`AgentEditor`, host `page`) drawn with only the section's row, under a bar
 * that names the Agent and the section. One row draws no editor nav. The
 * other rows open in the settings dialog over the chat (`?settings=<row>`).
 * The Agent's other sections are in the sidebar, under the Agent's row.
 */

import { type Bot, getProjectDetail } from '@kortix/sdk';
import { contract, qk, useBot, useFeatureFlag, useProjectAccountId } from '@kortix/sdk/react';
import { CaretLeftIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';

import { AgentEditor, agentEditorMode, agentEditorRows } from '../../customize/agents/agent-editor';
import type { RenderAgentApps } from '../../customize/agents/agent-editor-parts';
import { agentBlockFromScope } from '../../customize/agents/agent-editor-parts';
import type { AgentEditorFocus, AgentEditorRow } from '../../customize/agents/agent-tabs';
import { FeatureGateScreen } from '../../customize/shared/feature-gate-screen';
import { toArray } from '../../customize/shared/utils';
import { useTranslations } from '../../i18n';
import { agentConfigCanWrite, useAgentConfig } from '../../internal/hooks/projects/use-agent-config';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { SidebarToggle } from '../../internal/layout/sidebar-toggle';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import Loading from '../../primitives/loading';
import { useOptionalSidebar } from '../../primitives/sidebar';
import { UiLink as Link } from '../../providers/ui-provider';
import { type AgentSection, agentRowHref, agentSectionHref, agentSectionRows, agentSectionsFor } from './agent-sections';

/** The section bar: the chat header's height and row, so the Agent's pages share one top edge. */
const SECTION_BAR = 'kx-titlebar-row kx-capability-titlebar flex h-11 shrink-0 items-center gap-1 px-2';

/**
 * The sections a viewer gets for one Agent, for the sidebar: the editor rows
 * the viewer may open, grouped by section. The mode is the section page's
 * (`SectionBody`): a manifest that cannot be written (`editable` false) lists
 * no Connections, so the sidebar never offers a section that opens empty.
 */
export function useAgentSections(projectId: string, bot: Bot | null): AgentSection[] {
  const accountId = useProjectAccountId(projectId);
  const agentWriteCan = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_AGENT_WRITE, { accountId });
  const agentWrite = agentWriteCan.allowed === true;
  // The agent page's rule (`agent-page.tsx`): with `path_access` on, a level on the agent's file decides.
  // The read shares the section page's cache entry.
  const configQuery = useAgentConfig(projectId, bot?.bot_id);
  const canWrite = agentConfigCanWrite(configQuery.data, agentWrite);
  const editable = configQuery.data?.editable === true;
  const drives = useFeatureFlag(projectId, 'drives');
  const drivesOn = drives.enabled === true;
  // No rows until every answer is in: the list never grows from two rows to three.
  const pending = configQuery.isPending || agentWriteCan.isLoading || drives.isLoading;
  return useMemo(() => {
    if (!bot || pending) return [];
    const rows = agentEditorRows({
      mode: agentEditorMode({ canWriteConfig: canWrite && editable, bot }),
      isBot: true,
      builtin: !!bot.builtin,
      drivesOn,
      capabilities: true,
      simple: true,
    });
    return agentSectionsFor(rows);
  }, [bot, pending, canWrite, editable, drivesOn]);
}

export function AgentSectionPage({
  projectId,
  botId,
  section,
  renderApps,
}: {
  projectId: string;
  botId: string;
  section: AgentSection;
  /** The host's Kortix Apps screen, for an Apps row. */
  renderApps?: RenderAgentApps;
}) {
  const t = useTranslations('botPage');
  const flag = useFeatureFlag(projectId, 'kortix_v2_ux');
  const bot = useBot(flag.enabled ? projectId : null, botId);

  if (flag.isLoading) return <SectionFrame projectId={projectId} section={section} bot={null} />;
  if (!flag.enabled) {
    return <FeatureGateScreen featureKey="kortix_v2_ux" featureName={t('title')} description={t('description')} />;
  }
  if (bot.isError) {
    return (
      <SectionFrame projectId={projectId} section={section} bot={null}>
        <div className="flex flex-1 items-center justify-center px-6">
          <ErrorState
            size="sm"
            title={t('sections.loadError')}
            action={
              <Button variant="outline" onClick={() => void bot.refetch()}>
                {t('tryAgain')}
              </Button>
            }
          />
        </div>
      </SectionFrame>
    );
  }
  return (
    <SectionFrame projectId={projectId} section={section} bot={bot.data ?? null}>
      {bot.data ? <SectionBody projectId={projectId} bot={bot.data} section={section} renderApps={renderApps} /> : <Busy />}
    </SectionFrame>
  );
}

function Busy() {
  return (
    <div aria-busy className="flex flex-1 items-center justify-center">
      <Loading className="size-5" />
    </div>
  );
}

/** The page: the bar, then the section. The bar draws before the Agent loads, so the edge never moves. */
function SectionFrame({
  projectId,
  section,
  bot,
  children,
}: {
  projectId: string;
  section: AgentSection;
  bot: Bot | null;
  children?: React.ReactNode;
}) {
  const t = useTranslations('botPage.sections');
  const sidebar = useOptionalSidebar();
  const chatHref = bot ? agentSectionHref(projectId, bot.bot_id, null) : null;
  return (
    <div className="bg-background flex h-svh max-h-svh min-h-0 min-w-0 flex-1 flex-col overflow-clip">
      <div className={SECTION_BAR} data-sidebar-collapsed={sidebar?.state === 'collapsed' || undefined}>
        {chatHref ? (
          <Button asChild variant="ghost" size="icon" className="md:hidden">
            <Link href={chatHref} aria-label={t('backToChat')}>
              <CaretLeftIcon />
            </Link>
          </Button>
        ) : null}
        <SidebarToggle />
        <div className="flex min-w-0 items-center gap-2 px-1 text-sm">
          {bot && chatHref ? (
            <Link
              href={chatHref}
              className="text-muted-foreground hover:text-foreground duration-fast flex min-w-0 items-center gap-2 transition-colors select-none"
            >
              <BotMarkTile bot={bot} size={14} tile={20} />
              <span className="truncate">{bot.name}</span>
            </Link>
          ) : null}
          {bot ? (
            <span aria-hidden className="text-muted-foreground">
              /
            </span>
          ) : null}
          <h1 className="text-foreground shrink-0 font-medium">{t(section)}</h1>
        </div>
      </div>
      {children}
    </div>
  );
}

/** The editor's reads (the same as the settings dialog's), then the editor with the section's rows. */
function SectionBody({
  projectId,
  bot,
  section,
  renderApps,
}: {
  projectId: string;
  bot: Bot;
  section: AgentSection;
  renderApps?: RenderAgentApps;
}) {
  const t = useTranslations('botPage.sections');
  const accountId = useProjectAccountId(projectId);
  const agentWrite = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_AGENT_WRITE, { accountId });
  const drivesOn = useFeatureFlag(projectId, 'drives').enabled === true;
  const detail = useQuery({
    queryKey: qk.project.detail(projectId),
    queryFn: () => getProjectDetail(projectId),
    ...contract('config'),
  });
  const configQuery = useAgentConfig(projectId, bot.bot_id);
  const config = detail.data?.config ?? null;
  const agent = toArray(config?.agents).find((entry) => entry.name === bot.bot_id) ?? null;
  // The agent page's rule (`agent-page.tsx`): with `path_access` on, a level on the agent's file decides.
  const canWrite = agentConfigCanWrite(configQuery.data, agentWrite.allowed === true);
  const mode = agentEditorMode({ canWriteConfig: canWrite && configQuery.data?.editable === true, bot });
  const rows = useMemo(
    () =>
      agentSectionRows(
        section,
        agentEditorRows({
          mode,
          isBot: true,
          builtin: !!bot.builtin,
          drivesOn,
          capabilities: true,
          appsScreen: renderApps !== undefined,
          simple: true,
        }),
      ),
    [section, mode, bot.builtin, drivesOn, renderApps],
  );
  const rowHref = useCallback(
    (row: AgentEditorRow, focus?: AgentEditorFocus) => agentRowHref(projectId, bot.bot_id, row, focus),
    [projectId, bot.bot_id],
  );

  if (detail.isPending || configQuery.isPending || agentWrite.isLoading) return <Busy />;
  if (detail.isError || !config || !agent) {
    return (
      <div className="flex flex-1 items-center justify-center px-6">
        <ErrorState
          size="sm"
          title={t('loadError')}
          action={
            <Button variant="outline" onClick={() => void detail.refetch()}>
              {t('retry')}
            </Button>
          }
        />
      </div>
    );
  }
  if (rows.length === 0) {
    const chatHref = agentSectionHref(projectId, bot.bot_id, null);
    return (
      <div className="flex flex-1 items-center justify-center px-6">
        <EmptyState
          size="sm"
          title={t('emptyTitle')}
          description={t('emptyBody')}
          action={
            chatHref ? (
              <Button asChild variant="outline">
                <Link href={chatHref}>{t('backToChat')}</Link>
              </Button>
            ) : undefined
          }
        />
      </div>
    );
  }
  return (
    <div className={cn('flex min-h-0 flex-1 flex-col')}>
      <AgentEditor
        key={`${bot.bot_id}:${section}`}
        host="page"
        projectId={projectId}
        agent={agent}
        config={config}
        initial={configQuery.data?.block ?? agentBlockFromScope(agent)}
        mode={mode}
        bot={bot}
        configError={configQuery.isError ? { retry: () => void configQuery.refetch() } : null}
        renderApps={renderApps}
        only={rows}
        rowHref={rowHref}
      />
    </div>
  );
}
