"use client";

/**
 * The open Agent's sections, under its row in the sidebar (`kortix_v2_ux`):
 * Automations, Knowledge, Connections. Only the sections the viewer may open
 * (`useAgentSections`). The Agent's row itself is its chat; its other settings
 * open from the chat header's gear.
 */

import type { Bot } from "@kortix/sdk";
import {
  BrainIcon,
  LightningIcon,
  PlugIcon,
  type Icon,
} from "@phosphor-icons/react";

import { useTranslations } from "../../i18n";
import { HoverPrefetchLink } from "../../internal/components/hover-prefetch-link";
import {
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  useOptionalSidebar,
} from "../../primitives/sidebar";
import { useUiPathname } from "../../providers/ui-provider";
import { useFeatureFlag, useProjectAccountId } from "@kortix/sdk/react";
import { useMemo } from "react";
import { agentEditorMode, agentEditorRows } from "../../customize/agents/agent-tabs";
import { agentConfigCanWrite, useAgentConfig } from "../../internal/hooks/projects/use-agent-config";
import { PROJECT_ACTIONS } from "../../internal/lib/project-actions";
import { useProjectCan } from "../../internal/lib/use-project-can";
import {
  type AgentSection,
  agentSectionFromPath,
  agentSectionHref,
  agentSectionsFor,
} from "./agent-sections";

/**
 * The sections a viewer gets for one Agent, for the sidebar: the editor rows
 * the viewer may open, grouped by section. The mode is the section page's
 * (`SectionBody`): a manifest that cannot be written (`editable` false) lists
 * no Connections, so the sidebar never offers a section that opens empty.
 */
function useAgentSections(projectId: string, bot: Bot | null): AgentSection[] {
  const accountId = useProjectAccountId(projectId);
  const agentWriteCan = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_AGENT_WRITE, { accountId });
  const agentWrite = agentWriteCan.allowed === true;
  // The agent page's rule (`agent-page.tsx`): with `path_access` on, a level on the agent's file decides.
  // The read shares the section page's cache entry.
  const configQuery = useAgentConfig(projectId, bot?.bot_id);
  const canWrite = agentConfigCanWrite(configQuery.data, agentWrite);
  const editable = configQuery.data?.editable === true;
  const drives = useFeatureFlag(projectId, "drives");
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

const SECTION_ICON: Record<AgentSection, Icon> = {
  automations: LightningIcon,
  knowledge: BrainIcon,
  connections: PlugIcon,
};

export function AgentSectionRows({
  projectId,
  bot,
}: {
  projectId: string;
  bot: Bot;
}) {
  const t = useTranslations("botPage.sections");
  const pathname = useUiPathname();
  const sidebar = useOptionalSidebar();
  const sections = useAgentSections(projectId, bot);
  const current = agentSectionFromPath(projectId, pathname);
  if (sections.length === 0) return null;
  // A list item of the Agents list, holding the sub-list: a `ul` cannot sit beside the rows' `li`s.
  return (
    <SidebarMenuItem>
      <SidebarMenuSub aria-label={t("label", { name: bot.name })}>
        {sections.map((section) => {
          const href = agentSectionHref(projectId, bot.bot_id, section);
          if (!href) return null;
          const Glyph = SECTION_ICON[section];
          const active = current === section;
          return (
            <SidebarMenuSubItem key={section}>
              <SidebarMenuSubButton
                asChild
                isActive={active}
                className="select-none"
              >
                <HoverPrefetchLink
                  href={href}
                  prefetch
                  aria-current={active ? "page" : undefined}
                  onClick={() => {
                    if (sidebar?.isMobile) sidebar.setOpenMobile(false);
                  }}
                >
                  <Glyph aria-hidden />
                  <span>{t(section)}</span>
                </HoverPrefetchLink>
              </SidebarMenuSubButton>
            </SidebarMenuSubItem>
          );
        })}
      </SidebarMenuSub>
    </SidebarMenuItem>
  );
}
