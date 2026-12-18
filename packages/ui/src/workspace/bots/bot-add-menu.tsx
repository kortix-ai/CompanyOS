'use client';

import type { Artifact, ProjectGoal } from '@kortix/sdk';
import { useAppAccess, useArtifact, useArtifacts, useFeatureFlag, useProjectApps, useProjectGoals } from '@kortix/sdk/react';
import {
  CardsThreeIcon,
  GitPullRequestIcon,
  GlobeSimpleIcon,
  HardDrivesIcon,
  LightningIcon,
  MagnifyingGlassIcon,
  PlugsConnectedIcon,
  PlusIcon,
  TargetIcon,
  TimerIcon,
  UploadSimpleIcon,
  XIcon,
  type Icon,
} from '@phosphor-icons/react';
import { useCallback, useState, useSyncExternalStore, type ReactNode } from 'react';

import { AppIcon } from '../../apps/app-icon';
import { AppPreview } from '../../apps/app-preview';
import { appCan, gridApps } from '../../apps/app-shared';
import { ArtifactPanelPreview } from '../../artifacts/artifact-session';
import { useTranslations } from '../../i18n';
import { goalHref, goalIconState, GoalStatusIcon } from '../../internal/goals/goal-meta';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { adminPath, uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import Hint from '../../primitives/hint';
import { InputGroupSearch, InputGroupSearchIcon, InputGroupSearchInput } from '../../primitives/input-group';
import { KIND_GLYPH, artifactKindOf } from '../../primitives/kind-glyphs';
import { Skeleton } from '../../primitives/skeleton';
import { useUiRouter } from '../../providers/ui-provider';
import { useArtifactCreate } from '../sidebar/footer/project-apps-nav';
import { keptPageTabHref } from './agent-sections';

/** How many existing items one submenu lists: the newest. The rest are one row away ("All …"). */
const LISTED = 6;

/** A thing kept beside Chat in the Agent's bar. `href` is the page that shows it. */
export interface BotTab {
  kind: 'artifact' | 'app' | 'goal' | 'page';
  id: string;
  label: string;
  href: string;
}

const tabsKey = (projectId: string, botId: string) => `kortix:bot-tabs:${projectId}:${botId}`;
const TABS_EVENT = 'kortix:bot-tabs';
const NO_TABS: readonly BotTab[] = [];
/** The parsed list per stored string: `useSyncExternalStore` needs one stable value per state. */
const parsed = new Map<string, readonly BotTab[]>(); // replica-local: a parse cache of this tab's own localStorage.

function readTabs(key: string): readonly BotTab[] {
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(key);
  } catch {
    return NO_TABS;
  }
  if (!raw) return NO_TABS;
  const known = parsed.get(raw);
  if (known) return known;
  let tabs: readonly BotTab[] = NO_TABS;
  try {
    const value: unknown = JSON.parse(raw);
    if (Array.isArray(value)) tabs = value.filter((tab): tab is BotTab => !!tab && typeof tab.id === 'string' && typeof tab.label === 'string' && typeof tab.href === 'string');
  } catch {
    // A value this version did not write reads as no tabs.
  }
  parsed.set(raw, tabs);
  return tabs;
}

function subscribeTabs(onChange: () => void) {
  window.addEventListener(TABS_EVENT, onChange);
  window.addEventListener('storage', onChange);
  return () => {
    window.removeEventListener(TABS_EVENT, onChange);
    window.removeEventListener('storage', onChange);
  };
}

/**
 * The things a person keeps beside Chat for one Agent. Kept in this browser, per Agent: the
 * Agent has no stored field for them yet.
 */
export function useBotTabs(projectId: string, botId: string) {
  const key = tabsKey(projectId, botId);
  const tabs = useSyncExternalStore(
    subscribeTabs,
    () => readTabs(key),
    () => NO_TABS,
  );
  const write = useCallback(
    (next: readonly BotTab[]) => {
      try {
        window.localStorage.setItem(key, JSON.stringify(next));
      } catch {
        // Storage off: nothing is kept.
      }
      window.dispatchEvent(new Event(TABS_EVENT));
    },
    [key],
  );
  const add = useCallback(
    (tab: BotTab) => {
      const current = readTabs(key);
      if (!current.some((kept) => kept.kind === tab.kind && kept.id === tab.id)) write([...current, tab]);
    },
    [key, write],
  );
  const remove = useCallback((tab: Pick<BotTab, 'kind' | 'id'>) => write(readTabs(key).filter((kept) => kept.kind !== tab.kind || kept.id !== tab.id)), [key, write]);
  return { tabs, add, remove };
}

/**
 * The kept thing shown in the chat's frame, per Agent, or none (the chat). Kept for this page
 * load only: a reload opens the chat.
 */
const openTabs = new Map<string, BotTab>(); // replica-local: which tab this browser tab shows, per Agent.
const OPEN_EVENT = 'kortix:bot-tab-open';

function subscribeOpen(onChange: () => void) {
  window.addEventListener(OPEN_EVENT, onChange);
  return () => window.removeEventListener(OPEN_EVENT, onChange);
}

/** Only an artifact and an App show in the frame: a goal and a workspace page are whole pages of their own. */
const showsInFrame = (tab: BotTab) => tab.kind === 'artifact' || tab.kind === 'app';

/** The kept thing the Agent's frame shows in place of the chat, and how to change it. `null`: the chat. */
export function useOpenBotTab(projectId: string, botId: string) {
  const key = tabsKey(projectId, botId);
  const { tabs } = useBotTabs(projectId, botId);
  const chosen = useSyncExternalStore(
    subscribeOpen,
    () => openTabs.get(key) ?? null,
    () => null,
  );
  // A tab the person removed (here or in another window) no longer shows.
  const open = chosen && tabs.some((tab) => tab.kind === chosen.kind && tab.id === chosen.id) ? chosen : null;
  const setOpen = useCallback(
    (tab: BotTab | null) => {
      if (tab) openTabs.set(key, tab);
      else openTabs.delete(key);
      window.dispatchEvent(new Event(OPEN_EVENT));
    },
    [key],
  );
  return { open, setOpen };
}

const TAB = 'duration-fast flex h-[26px] min-w-0 items-center gap-1.5 rounded-lg px-2 text-sm outline-none transition-colors select-none focus-visible:ring-2 focus-visible:ring-ring';
const TAB_ON = 'bg-active text-foreground font-medium';
const TAB_OFF = 'text-muted-foreground hover:bg-hover hover:text-foreground';

const PAGE_ICON: Record<string, Icon> = {
  drive: HardDrivesIcon,
  review: GitPullRequestIcon,
  skills: LightningIcon,
  triggers: TimerIcon,
  connectors: PlugsConnectedIcon,
};

/** A kept artifact's glyph: its kind (doc, sheet, slides, page). A doc's until the artifact loads. */
function ArtifactTabGlyph({ projectId, id }: { projectId: string; id: string }) {
  const artifact = useArtifact(projectId, id);
  const Glyph = KIND_GLYPH[artifact.data ? artifactKindOf(artifact.data) : 'doc'];
  return <Glyph />;
}

/** A kept App's own icon. A globe until the Apps load, or for an App that is gone. */
function AppTabGlyph({ projectId, id }: { projectId: string; id: string }) {
  const apps = useProjectApps(projectId);
  const app = apps.data?.find((candidate) => candidate.app_id === id);
  return app ? <AppIcon app={app} /> : <GlobeSimpleIcon />;
}

function TabGlyph({ projectId, tab }: { projectId: string; tab: BotTab }) {
  if (tab.kind === 'artifact') return <ArtifactTabGlyph projectId={projectId} id={tab.id} />;
  if (tab.kind === 'app') return <AppTabGlyph projectId={projectId} id={tab.id} />;
  if (tab.kind === 'goal') return <TargetIcon />;
  const PageIcon = PAGE_ICON[tab.id] ?? CardsThreeIcon;
  return <PageIcon />;
}

/**
 * Chat and the kept things, as tabs after the Agent's name. A kept artifact or App shows in the
 * chat's frame (`BotTabFrame`), and Chat brings the chat back; a goal or a workspace page opens
 * its own page. Each tab leads with its glyph. On hover the glyph's slot holds the remove
 * button, so a tab never changes width and the "+" after the tabs never moves. Drawn only once
 * something is kept: Chat alone is not a choice.
 */
export function BotTabs({ projectId, botId }: { projectId: string; botId: string }) {
  const t = useTranslations('botPage.add');
  const router = useUiRouter();
  const { tabs, remove } = useBotTabs(projectId, botId);
  const { open, setOpen } = useOpenBotTab(projectId, botId);
  if (tabs.length === 0) return null;
  return (
    <nav aria-label={t('tabsLabel')} className="flex min-w-0 items-center gap-0.5">
      <button type="button" aria-current={open ? undefined : 'page'} onClick={() => setOpen(null)} className={cn(TAB, 'shrink-0', open ? TAB_OFF : TAB_ON)}>
        {t('chat')}
      </button>
      {tabs.map((tab) => {
        const on = open?.kind === tab.kind && open.id === tab.id;
        return (
          <span key={`${tab.kind}:${tab.id}`} className="group/tab relative flex min-w-0 items-center">
            <button
              type="button"
              title={tab.label}
              aria-current={on ? 'page' : undefined}
              onClick={() =>
                showsInFrame(tab)
                  ? setOpen(tab)
                  : // A Skills, Triggers or Connectors tab kept before they moved opens this Agent's row.
                    router.push((tab.kind === 'page' && keptPageTabHref(projectId, botId, tab.id)) || tab.href)
              }
              className={cn(TAB, 'max-w-44', on ? TAB_ON : TAB_OFF)}
            >
              {/* The glyph's 16px slot. It fades out while the remove button shows over it. */}
              <span className="text-muted-foreground flex size-4 shrink-0 items-center justify-center group-focus-within/tab:opacity-0 group-hover/tab:opacity-0 [&_svg]:size-4">
                <TabGlyph projectId={projectId} tab={tab} />
              </span>
              <span className="truncate">{tab.label}</span>
            </button>
            {/* Over the glyph's slot: the tab keeps its width, so nothing after it shifts. */}
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t('remove', { name: tab.label })}
              onClick={() => {
                if (on) setOpen(null);
                remove(tab);
              }}
              className="text-muted-foreground hover:text-foreground absolute start-1 opacity-0 group-hover/tab:opacity-100 focus-visible:opacity-100"
            >
              <XIcon />
            </Button>
          </span>
        );
      })}
    </nav>
  );
}

/** A kept App, live, filling the frame. */
function AppFrame({ projectId, appId }: { projectId: string; appId: string }) {
  const apps = useProjectApps(projectId);
  const app = apps.data?.find((candidate) => candidate.app_id === appId);
  const live = !!app && !!app.active_deployment_id && appCan(app, 'preview') && app.viewer_can_access !== false;
  const access = useAppAccess(projectId, live && app ? app.app_id : null, { policy: false, session: live });
  if (!app) return apps.isLoading ? <Skeleton className="m-4 min-h-0 flex-1 rounded-lg" /> : null;
  return (
    <AppPreview
      app={app}
      url={access.session.data?.url ?? null}
      accessError={access.session.isError}
      accessCause={access.session.error}
      workspaceId={projectId}
      interactive
      className="h-full"
    />
  );
}

/**
 * The kept artifact or App a person opened from the Agent's tabs, in the chat's frame: the
 * artifact's own viewer, or the App live. The chat stays mounted behind it.
 */
export function BotTabFrame({ projectId, tab, onClose }: { projectId: string; tab: BotTab; onClose: () => void }) {
  return (
    <div className="bg-background flex min-h-0 flex-1 flex-col">
      {tab.kind === 'app' ? (
        <AppFrame key={tab.id} projectId={projectId} appId={tab.id} />
      ) : (
        <ArtifactPanelPreview key={tab.id} url={tab.href} onClose={onClose} besideChat />
      )}
    </div>
  );
}

/**
 * The "+" after the Agent's name: Artifacts, Apps and Goals in one menu. Each opens a list:
 * make a new one, keep an existing one as a tab beside Chat, or open the whole page. Only what
 * the workspace has and the viewer may do is listed.
 */
export function BotAddMenu({ projectId, botId, canConfigure }: { projectId: string; botId: string; /** The viewer may change this Agent: its Skills, Triggers and Connectors pages are offered. */ canConfigure: boolean }) {
  const t = useTranslations('botPage.add');
  const tApps = useTranslations('appsList');
  const tGoals = useTranslations('goals');
  const tArtifacts = useTranslations('artifacts');
  const router = useUiRouter();
  const { add } = useBotTabs(projectId, botId);
  const artifactsHref = uiRoutes().artifacts(projectId);
  const appsHref = uiRoutes().apps(projectId);
  const goalsHref = uiRoutes().goals(projectId);
  const goalsOn = useFeatureFlag(projectId, 'goals').enabled === true;
  // The workspace's other pages, each one row: picking one keeps it as a tab.
  const pages: { id: string; label: string; href: string | null; icon: Icon }[] = [
    { id: 'drive', label: t('drive'), href: uiRoutes().drive?.(projectId) ?? null, icon: HardDrivesIcon },
    { id: 'review', label: t('review'), href: uiRoutes().review?.(projectId) ?? null, icon: GitPullRequestIcon },
    ...(canConfigure
      ? [
          { id: 'skills', label: t('skills'), href: adminPath(projectId, 'skills'), icon: LightningIcon },
          { id: 'triggers', label: t('triggers'), href: adminPath(projectId, 'triggers'), icon: TimerIcon },
          { id: 'connectors', label: t('connectors'), href: adminPath(projectId, 'connectors'), icon: PlugsConnectedIcon },
        ]
      : []),
  ];
  return (
    <DropdownMenu>
      <Hint side="bottom" label={t('label')}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" aria-label={t('label')} className="text-muted-foreground hover:text-foreground shrink-0">
            <PlusIcon />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="start">
        {artifactsHref ? (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <CardsThreeIcon /> {tArtifacts('title')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-64">
              <ArtifactRows projectId={projectId} href={artifactsHref} go={router.push} onKeep={add} />
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ) : null}
        {appsHref ? (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <GlobeSimpleIcon /> {tApps('tabs.app')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <AppRows projectId={projectId} href={appsHref} go={router.push} onKeep={add} />
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ) : null}
        {goalsOn && goalsHref ? (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <TargetIcon /> {tGoals('title')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <GoalRows projectId={projectId} href={goalsHref} go={router.push} onKeep={add} />
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ) : null}
        <DropdownMenuSeparator />
        {pages.map((page) =>
          page.href ? (
            <DropdownMenuItem key={page.id} onSelect={() => add({ kind: 'page', id: page.id, label: page.label, href: page.href as string })}>
              <page.icon /> {page.label}
            </DropdownMenuItem>
          ) : null,
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

interface RowsProps {
  projectId: string;
  /** The page that lists them all. */
  href: string;
  go: (to: string) => void;
  onKeep: (tab: BotTab) => void;
}

/** A submenu's existing items, between its create rows and its "All …" row. Nothing while it loads or is empty. */
function Kept({ children }: { children: ReactNode[] }) {
  if (children.length === 0) return null;
  return (
    <>
      {children}
      <DropdownMenuSeparator />
    </>
  );
}

/**
 * The Artifacts list: a search field, every artifact the viewer can open (the list scrolls), and one
 * "Create" row that opens the ways to make one.
 */
function ArtifactRows({ projectId, href, go, onKeep }: RowsProps) {
  const t = useTranslations('botPage.add');
  const tApps = useTranslations('appsList');
  const tArtifacts = useTranslations('artifacts');
  const make = useArtifactCreate(projectId, go);
  const artifacts = useArtifacts(projectId, { scope: 'all' });
  const [query, setQuery] = useState('');
  const all = artifacts.data ?? [];
  const needle = query.trim().toLowerCase();
  const listed = needle ? all.filter((artifact: Artifact) => artifact.title.toLowerCase().includes(needle)) : all;
  const Doc = KIND_GLYPH.doc;
  const Sheet = KIND_GLYPH.sheet;
  const Deck = KIND_GLYPH.slides;
  return (
    <>
      <InputGroupSearch className="mb-1">
        <InputGroupSearchIcon>
          <MagnifyingGlassIcon />
        </InputGroupSearchIcon>
        <InputGroupSearchInput
          type="text"
          autoFocus
          autoComplete="off"
          placeholder={tArtifacts('search')}
          aria-label={tArtifacts('search')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          // The menu reads letters as type-ahead and moves focus to a row: keep them in the field.
          // Arrow down, Escape and Tab stay the menu's.
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' && event.key !== 'Escape' && event.key !== 'Tab') event.stopPropagation();
          }}
        />
      </InputGroupSearch>
      <div className="max-h-64 overflow-y-auto">
        {listed.map((artifact: Artifact) => {
          const Glyph = KIND_GLYPH[artifactKindOf(artifact)];
          return (
            <DropdownMenuItem
              key={artifact.artifact_id}
              onSelect={() => onKeep({ kind: 'artifact', id: artifact.artifact_id, label: artifact.title, href: `${href}/${encodeURIComponent(artifact.artifact_id)}` })}
            >
              <Glyph /> <span className="truncate">{artifact.title}</span>
            </DropdownMenuItem>
          );
        })}
        {artifacts.data && listed.length === 0 ? <p className="text-muted-foreground px-2 py-1.5 text-sm">{tArtifacts(needle ? 'emptyFiltered' : 'empty')}</p> : null}
      </div>
      {make.allowed ? (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <PlusIcon /> {tApps('createMenu')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuItem onSelect={() => void make.newDoc()} disabled={make.pending}>
                <Doc /> {t('new', { kind: tApps('kind.doc') })}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void make.newSheet()} disabled={make.pending}>
                <Sheet /> {t('new', { kind: tApps('kind.sheet') })}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => go(`${href}?create=deck`)} disabled={make.pending}>
                <Deck /> {t('new', { kind: tApps('kind.slides') })}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => go(`${href}?create=import`)}>
                <UploadSimpleIcon /> {t('import')}
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </>
      ) : null}
    </>
  );
}

function AppRows({ projectId, href, go, onKeep }: RowsProps) {
  const t = useTranslations('botPage.add');
  const tApps = useTranslations('appsList');
  const apps = useProjectApps(projectId);
  const canAdmin = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_APP_ADMIN).allowed === true;
  const canStart = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_SESSION_START).allowed === true;
  const listed = (apps.data ? gridApps(apps.data, canAdmin) : []).slice(0, LISTED);
  return (
    <>
      {canStart ? (
        <>
          <DropdownMenuItem onSelect={() => go(`${uiRoutes().project(projectId)}/apps/new`)}>
            <PlusIcon /> {t('new', { kind: tApps('kind.app') })}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
        </>
      ) : null}
      <Kept>
        {listed.map((app) => (
          <DropdownMenuItem key={app.app_id} onSelect={() => onKeep({ kind: 'app', id: app.app_id, label: app.name, href: `${href}?app=${encodeURIComponent(app.app_id)}` })}>
            <AppIcon app={app} /> <span className="max-w-56 truncate">{app.name}</span>
          </DropdownMenuItem>
        ))}
      </Kept>
      <DropdownMenuItem onSelect={() => go(href)}>
        <GlobeSimpleIcon /> {t('all')}
      </DropdownMenuItem>
    </>
  );
}

function GoalRows({ projectId, href, go, onKeep }: RowsProps) {
  const t = useTranslations('botPage.add');
  const goals = useProjectGoals(projectId);
  const listed = (goals.data ?? []).slice(0, LISTED);
  return (
    <>
      <DropdownMenuItem onSelect={() => go(`${href}?new=1`)}>
        <PlusIcon /> {t('newGoal')}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <Kept>
        {listed.flatMap((goal: ProjectGoal) => {
          const to = goalHref(projectId, goal);
          if (!to) return [];
          return [
            <DropdownMenuItem key={goal.goalId} onSelect={() => onKeep({ kind: 'goal', id: goal.goalId, label: goal.record.title, href: to })}>
              <GoalStatusIcon state={goalIconState(goal)} /> <span className="max-w-56 truncate">{goal.record.title}</span>
            </DropdownMenuItem>,
          ];
        })}
      </Kept>
      <DropdownMenuItem onSelect={() => go(href)}>
        <TargetIcon /> {t('all')}
      </DropdownMenuItem>
    </>
  );
}
