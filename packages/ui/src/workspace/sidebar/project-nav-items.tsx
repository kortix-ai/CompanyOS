'use client';

import { ProjectAppsNavItem, ProjectArtifactsNavItem } from './footer/project-apps-nav';
import { ProjectBotsNavItem } from './footer/project-bots-nav';
import { ProjectGoalsNavItem } from './footer/project-goals-nav';
import { ProjectMemoryNavItem } from './footer/project-memory-nav';
import { ProjectFilesNavItem } from './footer/project-files-nav';
import { ProjectReviewNavItem } from './footer/project-review-nav';
import { ProjectTasksNavItem } from './footer/project-tasks-nav';
import { PinnableRow, type PinnablePage } from './rail-pins';
import {
  CustomizeGlyph,
  useCapabilityAccess,
} from '../../internal/layout/project-settings-nav';
import { isProjectAdminPath, useOpenNewAgent } from '../../internal/layout/project-capability-nav';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import { SidebarMenuButton, SidebarMenuItem, useSidebar } from '../../primitives/sidebar';
import { useIsMobile } from '../../internal/hooks';
import { useTranslations } from '../../i18n';
import { DotsThreeIcon, DotsThreeOutlineIcon, PlusIcon, StackSimpleIcon } from '@phosphor-icons/react';
import { useFeatureFlag } from '@kortix/sdk/react';
import { useEffect, useRef, useState, useSyncExternalStore, type PointerEvent } from 'react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { SidebarGlyph } from '../../icons/sidebar-toggle';
import { useNavRowMeta } from './nav-row-meta';
import {
  SIDEBAR_NAV_DEFAULTS,
  openCustomizeSidebar,
  useSidebarNavStore,
  type SidebarNavEntry,
} from '../../internal/stores/sidebar-nav-store';
import { UiLink as Link, useUiPathname } from '../../providers/ui-provider';
import { adminPath, uiRoutes } from '../../lib/routes';
import { CaretRightSolidIcon } from '../../icons/caret-right-solid';
import { cn } from '../../lib/utils';
import { Disclosure, DisclosureContent, DisclosureTrigger } from '../../primitives/disclosure';
import { SidebarMenu } from '../../primitives/sidebar';
import { selectExpandedIds, useSessionExpandedStore } from '../../internal/stores/session-expanded-store';
import { ProjectNavRow } from '../../internal/layout/project-nav-row';
import { BOT_MORE_ROWS, BOT_NAV_ROWS, type BotMoreRow } from '../bots/bot-nav-model';

/**
 * The nav rows under New session, in one fixed order. Each row applies its
 * own flag and permission gate and renders nothing when the project does not
 * offer it. Spaces are the channel sidebar under the `chat` flag
 * (project-spaces-nav.tsx).
 *
 * `review` is first: it is the one row that counts what waits on you (change
 * requests, agent questions, approvals), as Review is first in the Spaces
 * list and a top row of the mobile drawer.
 *
 * `apps` is the Apps row. With the `library` flag on it is the one Library of
 * Apps and artifacts; off, `artifacts` is its own row.
 *
 * `memory` (`config_volume`) is not pinnable. It is the only entry to
 * workspace memory when `chat` is off.
 *
 * `bots` (`kortix_bot`) is last: a section, the Bots row and one row per Bot
 * (`ProjectBotsNavItem`), right above the session list. Last, so its rows
 * never push the fixed rows down. The icon rail (`sidebar_rail`) draws its own
 * Bots button, so its More menu leaves it out.
 */
/** The customizable rows, Bots, and the rows only the `kortix_bot` layout draws (`ProjectBotNavItems`). */
type NavRowId = SidebarNavEntry['id'] | 'bots' | BotMoreRow | 'tasks';

const subscribeNoop = () => () => {};

/** Time to cross the gap between the More row and its menu before it closes. */
const HOVER_CLOSE_DELAY_MS = 150;

/**
 * The rows in the order and visibility chosen in "Customize sidebar"
 * (`customize-sidebar-modal.tsx`), then Bots. The layout lives in
 * localStorage, which the server cannot read: the first client render uses the
 * defaults, the same as the server HTML, and the saved layout applies right
 * after hydration.
 */
function useNavRows(): { shown: NavRowId[]; layout: readonly SidebarNavEntry[] } {
  const saved = useSidebarNavStore((s) => s.items);
  const hydrated = useSyncExternalStore(subscribeNoop, () => true, () => false);
  const layout = hydrated ? saved : SIDEBAR_NAV_DEFAULTS;
  return { shown: [...layout.filter((e) => e.visibility !== 'never').map((e) => e.id), 'bots'], layout };
}

/** `review={false}`: the host shows the Review row elsewhere (`chat` on: first in `ProjectSpacesNav`). */
export function ProjectNavItems({
  projectId,
  review = true,
  bots = true,
  customize = true,
  pin,
  counts = true,
  rows,
}: {
  projectId: string;
  review?: boolean;
  /** False: the host shows the Bots row elsewhere (`chat` on: first in `ProjectSpacesNav`; the icon rail: its own button). */
  bots?: boolean;
  /** False: Customize has its own control (the icon rail's, `sidebar_rail`). */
  customize?: boolean;
  /** The rail's More menu: each row gets a pin button that shows the page on the rail. */
  pin?: { pins: readonly PinnablePage[]; toggle: (id: PinnablePage) => void };
  /** False (the rail's More menu): no count badges. */
  counts?: boolean;
  /** The rows to draw, in order (default: the "Customize sidebar" layout, then Bots; with `pin`, every row). */
  rows?: readonly NavRowId[];
}) {
  const { shown, layout } = useNavRows();
  // The rail's More menu (`pin`) lists every row; the plain sidebar follows the layout.
  const drawn: readonly NavRowId[] = rows ?? (pin ? [...SIDEBAR_NAV_DEFAULTS.map((e) => e.id), 'bots'] : shown);
  return (
    <>
      {drawn.filter((id) => (review || id !== 'review') && (customize || id !== 'customize') && (bots && !pin ? true : id !== 'bots')).map((id) =>
        pin && id !== 'customize' && id !== 'bots' && id !== 'memory' && id !== 'artifacts' && id !== 'botTemplates' && id !== 'tasks' ? (
          <PinnableRow key={id} pinned={pin.pins.includes(id as PinnablePage)} onToggle={() => pin.toggle(id as PinnablePage)}>
            <NavItem id={id} projectId={projectId} counts={counts} />
          </PinnableRow>
        ) : (
          <NavItem key={id} id={id} projectId={projectId} counts={counts} />
        ),
      )}
      {pin ? null : <MoreNavItem projectId={projectId} layout={layout} />}
    </>
  );
}

/**
 * The last nav row. Its menu holds every row moved under More, so hiding a row
 * never makes its page unreachable, then "Customize sidebar". Absent when the
 * project offers the caller no row.
 */
function MoreNavItem({ projectId, layout }: { projectId: string; layout: readonly SidebarNavEntry[] }) {
  const t = useTranslations('sidebar');
  const meta = useNavRowMeta(projectId);
  const isMobile = useIsMobile();
  const { setOpenMobile } = useSidebar();
  const [open, setOpen] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const hidden = layout.filter((e) => e.visibility === 'never' && meta[e.id]);

  const closeSheet = () => {
    if (isMobile) setOpenMobile(false);
  };

  // A mouse opens the menu on hover. Touch and keyboard keep the click and Enter/Space toggle.
  const cancelClose = () => clearTimeout(closeTimer.current);
  const hoverOpen = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse') return;
    cancelClose();
    setOpen(true);
  };
  const hoverClose = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse') return;
    cancelClose();
    closeTimer.current = setTimeout(() => setOpen(false), HOVER_CLOSE_DELAY_MS);
  };
  useEffect(() => cancelClose, []);

  if (Object.keys(meta).length === 0) return null;

  return (
    <SidebarMenuItem>
      {/* Non-modal: a modal menu blocks pointer events on the body, which fires
          pointerleave on the row and closes the menu it just opened. */}
      <DropdownMenu open={open} onOpenChange={setOpen} modal={false}>
        <DropdownMenuTrigger asChild>
          <SidebarMenuButton
            tooltip={t('more')}
            className="group/menu-button text-sidebar-foreground relative"
            onPointerEnter={hoverOpen}
            onPointerLeave={hoverClose}
            // Hover already opened it: the click must not toggle it shut.
            onPointerDown={(e) => {
              if (e.pointerType === 'mouse' && open) e.preventDefault();
            }}
          >
            <span className="shrink-0">
              <DotsThreeOutlineIcon weight="fill" />
            </span>
            <span className="truncate">{t('more')}</span>
          </SidebarMenuButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          side="right"
          sideOffset={8}
          className="w-[15rem]"
          onPointerEnter={hoverOpen}
          onPointerLeave={hoverClose}
        >
          {hidden.map((entry) => {
            const row = meta[entry.id]!;
            return (
              <DropdownMenuItem key={entry.id} asChild>
                <Link href={row.href} prefetch={false} onClick={closeSheet}>
                  {row.icon}
                  {row.label}
                </Link>
              </DropdownMenuItem>
            );
          })}
          {hidden.length > 0 ? <DropdownMenuSeparator /> : null}
          {/* Opens a modal from a menu: let the menu close and return focus first. */}
          <DropdownMenuItem
            onClick={() => {
              setOpen(false);
              requestAnimationFrame(openCustomizeSidebar);
            }}
          >
            <SidebarGlyph />
            {t('customizeSidebar')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </SidebarMenuItem>
  );
}

/**
 * Review, for the people who decide: the caller may read Review and act on
 * it (approve a change request, answer an agent). The Customize access rule's
 * `review` tab, the rule the mobile drawer's Review row applies too.
 */
function ReviewNavEntry({ projectId, counts }: { projectId: string; counts: boolean }) {
  const access = useCapabilityAccess(projectId);
  if (!access.settled || !access.tabs.includes('review')) return null;
  return <ProjectReviewNavItem projectId={projectId} bare={!counts} />;
}

/**
 * Customize, for the people who may configure the project: one link into
 * Workspace settings, on Agents when the caller may read them (Customize is
 * agent-centric). Since 2026-11-08 Customize IS that panel, so there is no
 * disclosure here: the panel's rail lists Agents, Models, Skills and the
 * rest. Review is its own row (`ReviewNavEntry`). On hover, the row's right
 * edge holds + (New agent). Absent when the caller may open no capability page.
 */
function CustomizeNavEntry({ projectId }: { projectId: string }) {
  const t = useTranslations('sidebar');
  const tTabs = useTranslations('agentEditor.tabs');
  const pathname = useUiPathname();
  const access = useCapabilityAccess(projectId);
  const canCreate = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_AGENT_WRITE).allowed === true;
  const openNewAgent = useOpenNewAgent();
  const isMobile = useIsMobile();
  const { setOpenMobile } = useSidebar();

  if (!access.settled || access.tabs.length === 0) return null;
  const hasAgents = access.tabs.includes('agent');
  const close = () => {
    if (isMobile) setOpenMobile(false);
  };

  return (
    <SidebarMenuItem className="group/customize">
      <SidebarMenuButton asChild isActive={isProjectAdminPath(pathname)} className="text-sidebar-foreground pr-8">
        {/* Prefetched: the sidebar swaps to the panel's rail on the click,
            and the page should be there when the swap lands. */}
        {/* `data-kx-settings-entry`: the desktop tab strip sends this link to
            the settings tab you were last in (apps/web desktop-tabs-gate.tsx). */}
        <Link
          href={hasAgents ? adminPath(projectId, 'agents') : adminPath(projectId)}
          prefetch
          onClick={close}
          data-kx-settings-entry=""
        >
          <span className="shrink-0">
            <CustomizeGlyph />
          </span>
          <span className="truncate">{t('customize')}</span>
        </Link>
      </SidebarMenuButton>
      {hasAgents && canCreate && openNewAgent ? (
        <Hint side="top" label={tTabs('newAgent')}>
          <Button
            variant="secondary"
            size="icon-xs"
            type="button"
            aria-label={tTabs('newAgent')}
            className="absolute top-1/2 right-1 -translate-y-1/2 opacity-100 transition-opacity group-focus-within/customize:opacity-100 group-hover/customize:opacity-100 md:opacity-0"
            onClick={() => {
              close();
              openNewAgent();
            }}
          >
            <PlusIcon className="size-4" />
          </Button>
        </Hint>
      ) : null}
    </SidebarMenuItem>
  );
}

function NavItem({ id, projectId, counts }: { id: NavRowId; projectId: string; counts: boolean }) {
  switch (id) {
    case 'tasks':
      return <ProjectTasksNavItem projectId={projectId} bare={!counts} />;
    case 'botTemplates':
      return <ProjectBotTemplatesNavItem projectId={projectId} />;
    case 'bots':
      return <ProjectBotsNavItem projectId={projectId} />;
    case 'review':
      return <ReviewNavEntry projectId={projectId} counts={counts} />;
    case 'customize':
      return <CustomizeNavEntry projectId={projectId} />;
    case 'apps':
      return (
        <>
          <ProjectAppsNavItem projectId={projectId} />
        </>
      );
    case 'artifacts':
      // Its own row, so moving Apps into More never hides it.
      return <ProjectArtifactsNavItem projectId={projectId} />;
    case 'files':
      // Only Review shows a count in the sidebar.
      return <ProjectFilesNavItem projectId={projectId} showCount={false} />;
    case 'goals':
      return <ProjectGoalsNavItem projectId={projectId} />;
    case 'memory':
      return <ProjectMemoryNavItem projectId={projectId} />;
  }
}

/**
 * The Bot template library (`kortix_bot`), a row inside More. Nothing while
 * the flag is off or the host serves no template page.
 */
function ProjectBotTemplatesNavItem({ projectId }: { projectId: string }) {
  const t = useTranslations('sidebar');
  const pathname = useUiPathname();
  const flag = useFeatureFlag(projectId, 'kortix_bot');
  const href = flag.enabled ? (uiRoutes().botTemplates?.(projectId) ?? null) : null;
  if (!href) return null;
  return (
    <ProjectNavRow active={pathname === href} label={t('botTemplates')} href={href} prefetch>
      <StackSimpleIcon />
      <span className="min-w-0 flex-1 truncate">{t('botTemplates')}</span>
    </ProjectNavRow>
  );
}

/** More's open state, beside Sessions' in the persisted expanded store (closed by default). */
const BOT_MORE_ID = 'section:sidebar-nav-more';

/**
 * The nav rows with `kortix_bot` on (`BOT_NAV_ROWS`): Tasks, Review, Files,
 * Apps, then More (Customize, Goals, Memory, Bot templates). Every row keeps
 * its own flag and permission gate. The Bots block is not here: the host
 * draws it after these rows, before Pinned and Sessions.
 */
export function ProjectBotNavItems({ projectId }: { projectId: string }) {
  return (
    <>
      {BOT_NAV_ROWS.map((id) =>
        id === 'more' ? (
          <BotNavMore key={id} projectId={projectId} />
        ) : (
          <NavItem key={id} id={id} projectId={projectId} counts />
        ),
      )}
    </>
  );
}

/** Whether the route is one of More's pages, so More opens on it and the current row shows. */
function useOnMorePage(projectId: string): boolean {
  const pathname = useUiPathname();
  if (!pathname) return false;
  const under = (href: string | null | undefined) =>
    !!href && (pathname === href || pathname.startsWith(`${href.split('?')[0]}/`));
  return (
    isProjectAdminPath(pathname) ||
    under(uiRoutes().goals(projectId)) ||
    under(uiRoutes().memory(projectId)) ||
    under(uiRoutes().botTemplates?.(projectId))
  );
}

/**
 * More: one row that folds Customize, Goals, Memory and Bot templates. The
 * rows open in place on the nav rows' icon lane, so every label keeps its x.
 * The choice persists per workspace; a route on one of its pages opens it.
 */
function BotNavMore({ projectId }: { projectId: string }) {
  const t = useTranslations('sidebar.spaces');
  const expanded = useSessionExpandedStore(selectExpandedIds(projectId));
  const setExpanded = useSessionExpandedStore((state) => state.setExpanded);
  const open = expanded.includes(BOT_MORE_ID);
  const onMorePage = useOnMorePage(projectId);
  useEffect(() => {
    if (onMorePage) setExpanded(projectId, BOT_MORE_ID, true);
  }, [onMorePage, projectId, setExpanded]);
  return (
    <SidebarMenuItem>
      <Disclosure
        open={open}
        onOpenChange={(next) => setExpanded(projectId, BOT_MORE_ID, next)}
        transition={{ duration: 0.15, ease: 'easeOut' }}
      >
        <DisclosureTrigger>
          <SidebarMenuButton className="text-sidebar-foreground">
            <DotsThreeIcon weight="bold" />
            <span className="min-w-0 flex-1 truncate">{t('more')}</span>
            <CaretRightSolidIcon
              aria-hidden
              className={cn(
                'text-muted-foreground size-4! shrink-0 transition-transform duration-(--duration-fast) ease-out motion-reduce:transition-none',
                open && 'rotate-90',
              )}
            />
          </SidebarMenuButton>
        </DisclosureTrigger>
        <DisclosureContent>
          <SidebarMenu className="pt-0.5">
            {BOT_MORE_ROWS.map((id) => (
              <NavItem key={id} id={id} projectId={projectId} counts />
            ))}
          </SidebarMenu>
        </DisclosureContent>
      </Disclosure>
    </SidebarMenuItem>
  );
}
