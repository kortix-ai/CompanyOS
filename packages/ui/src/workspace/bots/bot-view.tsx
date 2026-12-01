'use client';

import { ApiError, type Bot } from '@kortix/sdk';
import { useBot, useBotChat, useSession, useSessionLogThread, type UseSessionResult } from '@kortix/sdk/react';
import { CaretLeftIcon, ChatCircleIcon, GearSixIcon, LockSimpleIcon } from '@phosphor-icons/react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { AgentMark } from '../../internal/components/agent-mark';
import { markSessionOnScreen } from '../../internal/lib/web-notifications';
import { ProjectScope } from '../../internal/project-scope';
import { useFilePreviewStore } from '../../internal/stores/file-preview-store';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { EmptyArt } from '../../primitives/empty-art';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import Hint from '../../primitives/hint';
import { Kbd, KbdGroup } from '../../primitives/kbd';
import Loading from '../../primitives/loading';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '../../primitives/resizable';
import { useOptionalSidebar } from '../../primitives/sidebar';
import { UiLink as Link } from '../../providers/ui-provider';
import { TokenProgress } from '../../session/composer/token-progress';
import { SessionDetailPanel } from '../../session/panel/session-detail-panel';
import { SessionPanelProvider, useOptionalSessionPanel } from '../../session/panel/session-panel-provider';
import { useSessionPanelSessionSync } from '../../session/panel/use-session-panel-state';
import { BotConversation } from './bot-conversation';
import { BotEditDetailsDialog } from './bot-edit-details-dialog';
import { BotPanel, type BotPanelTab } from './bot-panel';
import { BotNeedsYouBadge, BotStatusDot, botMarkSlug, useBotStatusLabel } from './bot-status';

/** The panel tab the gear opens on, per browser. */
const PANEL_TAB_KEY = 'kortix:bot-panel-tab';
const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const MOD_KEY = isMac ? '⌘' : 'Ctrl';

/**
 * One Bot: the viewer's private chat with it, and one right panel that shows
 * either the Bot's details (Needs you, Work, Media, Apps, Settings) or a file the chat
 * opened. The panel starts closed: the chat is the page. Below `xl` the open
 * panel takes the whole column; its close button brings the chat back.
 */
export function BotView({ projectId, botId }: { projectId: string; botId: string }) {
  const t = useTranslations('botPage');
  const bot = useBot(projectId, botId);

  if (bot.isLoading) {
    return (
      <div aria-busy className="flex min-h-0 flex-1 justify-center py-16">
        <Loading className="size-5" />
      </div>
    );
  }
  if (bot.isError || !bot.data) {
    const gone = bot.error instanceof ApiError && (bot.error.status === 404 || bot.error.status === 403);
    const botsHref = uiRoutes().bots?.(projectId);
    return (
      <ErrorState
        size="sm"
        className="py-16"
        title={gone ? t('notFoundTitle') : t('botLoadFailed')}
        description={gone ? t('notFoundDescription') : t('botLoadFailedDescription')}
        action={
          gone ? (
            botsHref ? (
              <Button asChild variant="outline" size="sm">
                <Link href={botsHref}>{t('backToBots')}</Link>
              </Button>
            ) : null
          ) : (
            <Button variant="outline" size="sm" onClick={() => void bot.refetch()}>
              {t('tryAgain')}
            </Button>
          )
        }
      />
    );
  }
  return <BotChat projectId={projectId} bot={bot.data} />;
}

/**
 * The private chat: `useBotChat` gets or creates it on mount. Until it
 * answers, the layout draws the chat's loading or error state; the details
 * panel works either way. A replaced session (a new `generation`) has a new
 * id, so everything under it remounts on it.
 */
function BotChat({ projectId, bot }: { projectId: string; bot: Bot }) {
  const t = useTranslations('botPage');
  const chat = useBotChat(projectId, bot.bot_id);
  if (chat.data) return <BotChatSession key={chat.data.session_id} projectId={projectId} bot={bot} sessionId={chat.data.session_id} />;

  let body: ReactNode;
  if (chat.isLoading) {
    body = (
      <div aria-busy className="flex min-h-0 flex-1 items-center justify-center">
        <Loading className="size-5" />
      </div>
    );
  } else if (bot.archived_at) {
    body = (
      <EmptyState
        size="sm"
        className="py-16"
        media={<EmptyArt icon={ChatCircleIcon} />}
        title={t('chat.archivedTitle')}
        description={t('chat.archivedDescription')}
      />
    );
  } else {
    body = (
      <ErrorState
        size="sm"
        className="py-16"
        title={t('chat.openFailed')}
        description={t('chat.openFailedDescription')}
        action={
          <Button variant="outline" size="sm" onClick={() => void chat.refetch()}>
            {t('tryAgain')}
          </Button>
        }
      />
    );
  }
  return <BotLayout projectId={projectId} bot={bot}>{body}</BotLayout>;
}

/**
 * The chat's session, and the session page's file panel around the chat and
 * the right panel (`SessionPanelProvider`, as `SessionWorkspace` mounts it).
 * With the provider mounted and the runtime up, every file intent in the chat
 * (a card's Open, a clickable path) opens in the right panel, not in the
 * preview dialog. Before the runtime is up the provider runs on the Kortix
 * session id as a boot shell, so nothing remounts when the runtime arrives.
 */
function BotChatSession({ projectId, bot, sessionId }: { projectId: string; bot: Bot; sessionId: string }) {
  const session = useSession(projectId, sessionId);
  // The route names the Bot, not the session: say the session is on screen, so its notifications stay quiet.
  useEffect(() => markSessionOnScreen(sessionId), [sessionId]);
  const runtimeSessionId = session.runtimeSessionId ?? null;
  const panelSessionId = runtimeSessionId ?? session.sessionId;
  return (
    <ProjectScope projectId={projectId} sessionId={session.sessionId}>
      <SessionPanelProvider
        sessionId={panelSessionId}
        projectId={projectId}
        projectSessionId={session.sessionId}
        isSessionBusy={session.isBusy}
        booting={!session.switched || !runtimeSessionId}
      >
        <PanelSessionSync sessionId={panelSessionId} projectSessionId={session.sessionId} transient={!runtimeSessionId} />
        <BotLayout projectId={projectId} bot={bot} session={session}>
          <BotConversation bot={bot} session={session} />
        </BotLayout>
      </SessionPanelProvider>
    </ProjectScope>
  );
}

/** Tells the panel stores which session owns the right side (what `SessionWorkspace` does for a session page). */
function PanelSessionSync(props: { sessionId: string; projectSessionId: string; transient: boolean }) {
  useSessionPanelSessionSync(props);
  return null;
}

type PanelMode = 'details' | 'file';

const PANEL_TABS: ReadonlySet<BotPanelTab> = new Set(['needs', 'work', 'media', 'apps', 'settings']);

function readPanelTab(): BotPanelTab | null {
  try {
    const stored = window.localStorage.getItem(PANEL_TAB_KEY);
    return PANEL_TABS.has(stored as BotPanelTab) ? (stored as BotPanelTab) : null;
  } catch {
    return null;
  }
}

function writePanelTab(tab: BotPanelTab) {
  try {
    window.localStorage.setItem(PANEL_TAB_KEY, tab);
  } catch {
    // Storage off: the tab is remembered only while the page is open.
  }
}

/**
 * The chat beside one right panel. The panel shows the details or a file,
 * never both: a file the chat opens takes the panel, and closing it brings
 * back the details if they were open before. The gear and ⌘I open the
 * details, close them, or swap a file for them.
 */
function BotLayout({ projectId, bot, session, children }: { projectId: string; bot: Bot; session?: UseSessionResult; children: ReactNode }) {
  const sessionPanel = useOptionalSessionPanel();
  const fileOpen = !!sessionPanel?.detail;
  const closeFile = sessionPanel?.closeDetail;
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [tab, setTabState] = useState<BotPanelTab>(() => readPanelTab() ?? (bot.access.configure ? 'settings' : 'work'));
  const setTab = useCallback((next: BotPanelTab) => {
    setTabState(next);
    writePanelTab(next);
  }, []);
  const mode: PanelMode | null = fileOpen ? 'file' : detailsOpen ? 'details' : null;

  const toggleDetails = useCallback(() => {
    if (fileOpen) {
      closeFile?.();
      setDetailsOpen(true);
    } else {
      setDetailsOpen((open) => !open);
    }
  }, [fileOpen, closeFile]);
  const openNeeds = () => {
    if (fileOpen) closeFile?.();
    setTabState('needs');
    setDetailsOpen(true);
  };
  const onOpenFile = useCallback((path: string) => useFilePreviewStore.getState().openPreview(path), []);

  // ⌘I / Ctrl+I: the same rule as the gear. The desktop shell sends it as a command from inside a preview frame.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key !== 'i' && event.key !== 'I') return;
      event.preventDefault();
      toggleDetails();
    };
    const onCommand = (event: Event) => {
      if ((event as CustomEvent<string>).detail === 'toggle-right-panel') toggleDetails();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('kortix-desktop-command', onCommand);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('kortix-desktop-command', onCommand);
    };
  }, [toggleDetails]);

  // Esc closes the details when focus is not in a field, a menu or a dialog. A file closes on its own Esc (the viewer's).
  useEffect(() => {
    if (mode !== 'details') return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"]')) return;
      if (document.querySelector('[role="dialog"][data-state="open"], [role="menu"][data-state="open"]')) return;
      setDetailsOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mode]);

  return (
    <ResizablePanelGroup direction="horizontal" autoSaveId="kortix:bot-panel-split" className="min-h-0 flex-1 overflow-hidden">
      <ResizablePanel
        id="bot-chat"
        order={1}
        minSize={35}
        defaultSize={65}
        className={cn('flex min-w-0 flex-col', mode && 'max-xl:hidden')}
      >
        <BotHeader
          projectId={projectId}
          bot={bot}
          session={session}
          detailsOpen={mode === 'details'}
          onGear={toggleDetails}
          onOpenNeeds={openNeeds}
        />
        {children}
      </ResizablePanel>
      {mode ? (
        <>
          {/* A 1px hairline with a 12px hit strip, as between a channel and its details. */}
          <ResizableHandle className="w-0 border-l after:absolute after:inset-y-0 after:-left-1.5 after:w-3 max-xl:hidden" />
          <ResizablePanel id="bot-details" order={2} minSize={25} maxSize={50} defaultSize={35} className="flex min-w-0 flex-col">
            {mode === 'file' ? (
              <SessionDetailPanel />
            ) : (
              <BotPanel
                projectId={projectId}
                bot={bot}
                session={session}
                tab={tab}
                onTabChange={setTab}
                onClose={() => setDetailsOpen(false)}
                onOpenFile={onOpenFile}
              />
            )}
          </ResizablePanel>
        </>
      ) : null}
    </ResizablePanelGroup>
  );
}

/**
 * The Bot's mark and name, a lock whose hint says the chat is the viewer's
 * alone, and what the Bot does now (only while it works or waits). At the
 * right: "Needs you" with its count while the details are closed and an item
 * waits, and the gear that opens the details.
 */
function BotHeader({
  projectId,
  bot,
  session,
  detailsOpen,
  onGear,
  onOpenNeeds,
}: {
  projectId: string;
  bot: Bot;
  /** The chat's session, for the conversation space meter. */
  session?: UseSessionResult;
  detailsOpen: boolean;
  onGear: () => void;
  onOpenNeeds: () => void;
}) {
  const t = useTranslations('botPage');
  const statusLabel = useBotStatusLabel(bot.status);
  const archived = !!bot.archived_at;
  const liveStatus = archived ? t('header.archived') : bot.status === 'working' || bot.status === 'waiting' ? statusLabel : null;
  const botsHref = uiRoutes().bots?.(projectId);
  const waiting = archived ? 0 : bot.open_inbox_count;
  const sidebar = useOptionalSidebar();
  const [editing, setEditing] = useState(false);
  return (
    // Below `md` this row is the page's first: the same title-bar classes as `ProjectPageHeader` clear the desktop window controls.
    <div
      className="kx-titlebar-row kx-capability-titlebar border-border relative flex shrink-0 items-center gap-2 border-b px-2"
      data-sidebar-collapsed={sidebar?.state === 'collapsed' || undefined}
    >
      <div className="kx-titlebar-tabs flex h-10 min-w-0 flex-1 items-center gap-1.5 px-1">
        {botsHref ? (
          <Button asChild variant="ghost" size="icon-base" className="md:hidden">
            <Link href={botsHref} aria-label={t('backToBots')}>
              <CaretLeftIcon />
            </Link>
          </Button>
        ) : null}
        <AgentMark slug={botMarkSlug(bot)} label={bot.name} />
        {bot.access.configure ? (
          <h1 className="min-w-0">
            <Hint label={t('header.editDetails')} side="bottom">
              <button
                type="button"
                className="text-foreground hover:bg-hover focus-visible:ring-ring duration-fast -mx-1 block max-w-full cursor-pointer truncate rounded-md px-1 text-sm font-medium transition-colors outline-none focus-visible:ring-2"
                onClick={() => setEditing(true)}
              >
                {bot.name}
              </button>
            </Hint>
          </h1>
        ) : (
          <h1 className="text-foreground min-w-0 truncate text-sm font-medium">{bot.name}</h1>
        )}
        <Hint label={t('chat.privateHint')} side="bottom">
          <span role="img" aria-label={t('chat.privateHint')} className="text-muted-foreground flex shrink-0 items-center">
            <LockSimpleIcon className="size-3.5" />
          </span>
        </Hint>
        {liveStatus ? (
          <span className="text-muted-foreground ml-1.5 flex shrink-0 items-center gap-1.5 text-xs">
            {archived ? null : <BotStatusDot status={bot.status} className="flex items-center" />}
            {liveStatus}
          </span>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-px">
        {waiting > 0 && !detailsOpen ? (
          <Button variant="ghost" size="sm" className="gap-1.5" onClick={onOpenNeeds}>
            {t('header.needsYou')}
            <BotNeedsYouBadge count={waiting} />
          </Button>
        ) : null}
        {session ? <BotContextMeter session={session} /> : null}
        <Hint
          side="bottom"
          label={
            <span className="flex items-center gap-1.5">
              {t('header.settings')}
              <KbdGroup>
                <Kbd className="font-mono">{MOD_KEY}</Kbd>
                <Kbd className="font-mono">I</Kbd>
              </KbdGroup>
            </span>
          }
        >
          <Button
            variant="ghost"
            size="icon-base"
            aria-label={t('header.settings')}
            aria-pressed={detailsOpen}
            className={cn(detailsOpen && 'bg-active')}
            onClick={onGear}
          >
            <GearSixIcon />
          </Button>
        </Hint>
      </div>
      {bot.access.configure ? <BotEditDetailsDialog projectId={projectId} bot={bot} open={editing} onOpenChange={setEditing} /> : null}
    </div>
  );
}

/** How full the chat's conversation is: the composer's meter, moved up beside the gear. */
function BotContextMeter({ session }: { session: UseSessionResult }) {
  const thread = useSessionLogThread(session);
  const messages = thread?.messages.length ? thread.messages : undefined;
  if (!messages) return null;
  return <TokenProgress messages={messages} />;
}
