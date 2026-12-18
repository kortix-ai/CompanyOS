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
import { useAgentSections } from "./agent-section-page";
import {
  type AgentSection,
  agentSectionFromPath,
  agentSectionHref,
} from "./agent-sections";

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
