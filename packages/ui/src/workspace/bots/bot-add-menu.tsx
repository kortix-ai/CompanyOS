'use client';

import type { App, Artifact, BotTab as StoredBotTab, BotTabKind, ProjectGoal } from '@kortix/sdk';
import { useAppAccess, useArtifact, useArtifacts, useBot, useFeatureFlag, useProjectApps, useProjectGoals, useSetBotTabs } from '@kortix/sdk/react';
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
  TrashIcon,
  DotsThreeIcon,
  type Icon,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';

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
import { errorToast, undoToast } from '../../primitives/toast';
import { useUiRouter } from '../../providers/ui-provider';
import { useArtifactCreate } from '../sidebar/footer/project-apps-nav';
import { keptPageTabHref } from './agent-sections';

/** How many existing items one submenu lists: the newest. The rest are one row away ("All …"). */
const LISTED = 6;

/**
 * A tab beside Chat in the Agent's bar: one of the Agent's stored tabs (`Bot.tabs`), with the page
 * that shows it. `id` is the thing it keeps (an artifact, App or goal id, or a page id); `tabId`
 * is the stored tab's own id.
 */
export interface BotTab {
  tabId: string;
  kind: BotTabKind;
  id: string;
  label: string;
  href: string;
}

/** What the "+" menu keeps: a tab before it has a stored id. */
type NewBotTab = Omit<BotTab, 'tabId'>;

/** The most tabs an Agent keeps (`SPACE_TABS_MAX` in @kortix/api-contract). */
const TABS_MAX = 20;
/** The workspace pages a `page` tab opens (`BOT_TAB_PAGES` in @kortix/api-contract). */
const TAB_PAGES: ReadonlySet<string> = new Set(['drive', 'review', 'skills', 'triggers', 'connectors']);
const TAB_KINDS: ReadonlySet<string> = new Set<BotTabKind>(['artifact', 'app', 'goal', 'page']);
/** How long a removed tab can be brought back (ms). */
const TAB_UNDO_MS = 8_000;
const NO_STORED: readonly StoredBotTab[] = [];

/** The page a stored tab opens, or null when this host has no such page. */
function botTabHref(projectId: string, kind: BotTabKind, ref: string): string | null {
  const routes = uiRoutes();
  if (kind === 'artifact') {
    const list = routes.artifacts(projectId);
    return list ? `${list}/${encodeURIComponent(ref)}` : null;
  }
  if (kind === 'app') {
    const list = routes.apps(projectId);
    return list ? `${list}?app=${encodeURIComponent(ref)}` : null;
  }
  if (kind === 'goal') {
    const list = routes.goals(projectId);
    return list ? `${list}/${encodeURIComponent(ref)}` : null;
  }
  if (ref === 'drive') return routes.drive?.(projectId) ?? null;
  if (ref === 'review') return routes.review?.(projectId) ?? null;
  if (ref === 'skills' || ref === 'triggers' || ref === 'connectors') return adminPath(projectId, ref);
  return null;
}

/** A new stored tab id for `tab`: its kind and target, unique in `list` (pure). */
function newTabId(tab: Pick<NewBotTab, 'kind' | 'id'>, list: readonly StoredBotTab[]): string {
  const base = `${tab.kind}-${tab.id}`.replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 60);
  const taken = new Set(list.map((kept) => kept.id));
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

/** The stored form of a tab the menu keeps (pure). An empty label keeps its target as the title. */
function storedTab(tab: NewBotTab, list: readonly StoredBotTab[]): StoredBotTab {
  return { id: newTabId(tab, list), title: (tab.label.trim() || tab.id).slice(0, 60), kind: tab.kind, ref: tab.id };
}

/**
 * The tabs an Agent keeps beside Chat: stored on the Agent, the same for every member who opens
 * it. A change shows at once and goes back, with a toast, when the server refuses it.
 */
export function useBotTabs(projectId: string, botId: string) {
  const t = useTranslations('botPage.add');
  const bot = useBot(projectId, botId);
  const setTabs = useSetBotTabs(projectId);
  const stored = bot.data?.tabs ?? NO_STORED;
  // What the Agent keeps when Undo is pressed, seconds after the removal.
  const latest = useRef(stored);
  useEffect(() => {
    latest.current = stored;
  }, [stored]);
  const tabs = useMemo(
    () =>
      stored.flatMap((tab): BotTab[] => {
        const href = botTabHref(projectId, tab.kind, tab.ref);
        return href ? [{ tabId: tab.id, kind: tab.kind, id: tab.ref, label: tab.title, href }] : [];
      }),
    [stored, projectId],
  );
  const write = useCallback(
    (next: StoredBotTab[]) => setTabs.mutate({ botId, tabs: next }, { onError: () => errorToast(t('saveFailed')) }),
    [setTabs, botId, t],
  );
  const add = useCallback(
    (tab: NewBotTab) => {
      if (stored.some((kept) => kept.kind === tab.kind && kept.ref === tab.id)) return;
      write([...stored, storedTab(tab, stored)]);
    },
    [stored, write],
  );
  const remove = useCallback(
    (tab: BotTab) => {
      const at = stored.findIndex((kept) => kept.id === tab.tabId);
      const gone = stored[at];
      if (!gone) return;
      write(stored.filter((kept) => kept !== gone));
      // The tab goes for every member, so a slip is one click to take back, into its old place.
      undoToast(t('removed', { name: tab.label }), {
        id: `agent-tab-removed-${gone.id}`,
        duration: TAB_UNDO_MS,
        undoLabel: t('undo'),
        onUndo: () => {
          const now = latest.current;
          if (now.some((kept) => kept.kind === gone.kind && kept.ref === gone.ref)) return;
          write([...now.slice(0, at), gone, ...now.slice(at)]);
        },
      });
    },
    [stored, write, t],
  );
  return { tabs, add, remove };
}

/** Where this browser kept an Agent's tabs before they were stored on the Agent. */
const browserTabsKey = (projectId: string, botId: string) => `kortix:bot-tabs:${projectId}:${botId}`;
/** The Agents whose browser-kept tabs this page load has handled. */
const movedBrowserTabs = new Set<string>(); // replica-local: a once-per-page-load guard for this browser's own localStorage.

/** The tabs this browser kept, as stored tabs: known kinds and pages only, each target once, at most 20 (pure). */
export function browserTabsToStored(raw: string): StoredBotTab[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  const out: StoredBotTab[] = [];
  for (const item of value as Array<Record<string, unknown> | null>) {
    if (out.length >= TABS_MAX) break;
    if (!item || typeof item.kind !== 'string' || typeof item.id !== 'string' || typeof item.label !== 'string') continue;
    const kind = item.kind as BotTabKind;
    const ref = item.id.trim();
    if (!TAB_KINDS.has(kind) || !ref || ref.length > 2_048 || (kind === 'page' && !TAB_PAGES.has(ref))) continue;
    if (out.some((kept) => kept.kind === kind && kept.ref === ref)) continue;
    out.push(storedTab({ kind, id: ref, label: item.label, href: '' }, out));
  }
  return out;
}

/**
 * Moves the tabs this browser kept for an Agent (before tabs were stored on the Agent) onto the
 * Agent, once: when the Agent has no tabs yet and the viewer may change them. The browser's copy is
 * deleted once stored, or at once when the Agent already has tabs. A viewer who may not change
 * them keeps the browser's copy for someone who may.
 */
function useMoveBrowserTabs(projectId: string, botId: string, canEdit: boolean) {
  const bot = useBot(projectId, botId);
  const setTabs = useSetBotTabs(projectId);
  const stored = bot.data?.tabs;
  const { mutate } = setTabs;
  useEffect(() => {
    // Not loaded, or a server that stores no tabs: nothing to compare with.
    if (stored === undefined) return;
    const key = browserTabsKey(projectId, botId);
    if (movedBrowserTabs.has(key)) return;
    let raw: string | null;
    try {
      raw = window.localStorage.getItem(key);
    } catch {
      return;
    }
    if (raw === null) return;
    const forget = () => {
      try {
        window.localStorage.removeItem(key);
      } catch {
        // Storage off: nothing to delete.
      }
    };
    if (stored.length > 0) {
      movedBrowserTabs.add(key);
      forget();
      return;
    }
    if (!canEdit) return;
    movedBrowserTabs.add(key);
    const local = browserTabsToStored(raw);
    if (local.length === 0) return forget();
    // A refusal keeps the browser's copy: the next page load tries again.
    mutate({ botId, tabs: local }, { onSuccess: forget, onError: () => movedBrowserTabs.delete(key) });
  }, [stored, projectId, botId, canEdit, mutate]);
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
  const key = `${projectId}:${botId}`;
  const { tabs } = useBotTabs(projectId, botId);
  const chosen = useSyncExternalStore(
    subscribeOpen,
    () => openTabs.get(key) ?? null,
    () => null,
  );
  // A tab removed (here, in another window, or by someone else) no longer shows.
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

/** The App a tab keeps: by its id, or by its slug (the agent may store either). */
const appOf = (apps: readonly App[] | undefined, ref: string) => apps?.find((candidate) => candidate.app_id === ref) ?? apps?.find((candidate) => candidate.slug === ref);

/** A kept App's own icon. A globe until the Apps load, or for an App that is gone. */
function AppTabGlyph({ projectId, id }: { projectId: string; id: string }) {
  const apps = useProjectApps(projectId);
  const app = appOf(apps.data, id);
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
 * Chat and the kept things, as tabs after the Agent's name: the Agent's own tabs, the same for
 * every member. A kept artifact or App shows in the chat's frame (`BotTabFrame`), and Chat brings
 * the chat back; a goal or a workspace page opens its own page. Each tab leads with its glyph. For
 * a viewer who may change the tabs, hover puts a ⋯ menu in the glyph's slot, so a tab never
 * changes width and the "+" after the tabs never moves. Tabs stay until someone removes them in
 * that menu, and Undo brings one back: no single click loses a tab. Drawn only once something is kept:
 * Chat alone is not a choice.
 */
export function BotTabs({ projectId, botId, canEdit }: { projectId: string; botId: string; /** The viewer may change the Agent's tabs (`access.configure`). */ canEdit: boolean }) {
  const t = useTranslations('botPage.add');
  const router = useUiRouter();
  const { tabs, remove } = useBotTabs(projectId, botId);
  const { open, setOpen } = useOpenBotTab(projectId, botId);
  useMoveBrowserTabs(projectId, botId, canEdit);
  if (tabs.length === 0) return null;
  return (
    <nav aria-label={t('tabsLabel')} className="flex min-w-0 items-center gap-0.5">
      <button type="button" aria-current={open ? undefined : 'page'} onClick={() => setOpen(null)} className={cn(TAB, 'shrink-0', open ? TAB_OFF : TAB_ON)}>
        {t('chat')}
      </button>
      {tabs.map((tab) => {
        const on = open?.kind === tab.kind && open.id === tab.id;
        return (
          <span key={tab.tabId} className="group/tab relative flex min-w-0 items-center">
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
              <span
                className={cn(
                  'text-muted-foreground flex size-4 shrink-0 items-center justify-center [&_svg]:size-4',
                  canEdit && 'group-focus-within/tab:opacity-0 group-hover/tab:opacity-0 group-has-data-[state=open]/tab:opacity-0',
                )}
              >
                <TabGlyph projectId={projectId} tab={tab} />
              </span>
              <span className="truncate">{tab.label}</span>
            </button>
            {/* Over the glyph's slot: the tab keeps its width, so nothing after it shifts. */}
            {canEdit ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t('options', { name: tab.label })}
                    className="text-muted-foreground hover:text-foreground absolute start-1 opacity-0 group-hover/tab:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
                  >
                    <DotsThreeIcon />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  <DropdownMenuItem
                    onSelect={() => {
                      if (on) setOpen(null);
                      remove(tab);
                    }}
                  >
                    <TrashIcon /> {t('removeTab')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </span>
        );
      })}
    </nav>
  );
}

/** A kept App, live, filling the frame. */
function AppFrame({ projectId, appId }: { projectId: string; appId: string }) {
  const apps = useProjectApps(projectId);
  const app = appOf(apps.data, appId);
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
        <AppFrame key={tab.tabId} projectId={projectId} appId={tab.id} />
      ) : (
        <ArtifactPanelPreview key={tab.tabId} url={tab.href} onClose={onClose} besideChat />
      )}
    </div>
  );
}

/**
 * The "+" after the Agent's name: Artifacts, Apps and Goals in one menu. Each opens a list:
 * make a new one, keep an existing one as a tab beside Chat, or open the whole page. Only what
 * the workspace has and the viewer may do is listed. Drawn only for a viewer who may change the
 * Agent: its tabs are the same for every member.
 */
export function BotAddMenu({ projectId, botId, canConfigure }: { projectId: string; botId: string; /** The viewer may change this Agent, so its tabs. */ canConfigure: boolean }) {
  if (!canConfigure) return null;
  return <AddMenu projectId={projectId} botId={botId} />;
}

function AddMenu({ projectId, botId }: { projectId: string; botId: string }) {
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
    { id: 'skills', label: t('skills'), href: adminPath(projectId, 'skills'), icon: LightningIcon },
    { id: 'triggers', label: t('triggers'), href: adminPath(projectId, 'triggers'), icon: TimerIcon },
    { id: 'connectors', label: t('connectors'), href: adminPath(projectId, 'connectors'), icon: PlugsConnectedIcon },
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
  onKeep: (tab: NewBotTab) => void;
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
      <InputGroupSearch className="mb-1 max-md:mb-2">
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
