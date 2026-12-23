'use client';

import type { Bot } from '@kortix/sdk';
import { useSession } from '@kortix/sdk/react';
import {
  BrowserIcon,
  FolderSimpleIcon,
  GitPullRequestIcon,
  ListChecksIcon,
  PlusIcon,
  CardsThreeIcon,
  TerminalWindowIcon,
  type Icon,
} from '@phosphor-icons/react';
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { DetailSidebarToggle } from '../../files/viewer/viewer-chrome';
import { PanelWidthButton } from '../../files/viewer/viewer-actions';
import { useTranslations } from '../../i18n';
import { Close } from '../../icons/close';
import { ProjectScope } from '../../internal/project-scope';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../primitives/dropdown-menu';
import Hint from '../../primitives/hint';
import { useOptionalSessionPanel } from '../../session/panel/session-panel-provider';
import { SessionTerminalPanel } from '../../terminal/session-terminal-panel';
import { BotBrowserPanel } from './bot-browser-panel';
import { BotFiles } from './bot-panel';
import { BotPanelArtifacts } from './bot-panel-artifacts';
import { PanelEmpty } from './bot-panel-empty';
import { BotPanelReview } from './bot-panel-review';
import { closePanelTab, openPanelTab, PANEL_TABS, useBotPanelTabs, type PanelTabId } from './bot-panel-tabs';
import { TasksPanel } from './tasks/tasks-panel';
import { browserSession, useBotBrowser, type BotChatSessionRef } from './use-bot-browser';

const TAB_ICON: Record<PanelTabId, Icon> = {
  review: GitPullRequestIcon,
  artifacts: CardsThreeIcon,
  tasks: ListChecksIcon,
  files: FolderSimpleIcon,
  browser: BrowserIcon,
  terminal: TerminalWindowIcon,
};

/**
 * The Agent page's right panel (⌘I, flag `kortix_v2_ux`): what the Agent makes
 * and does, one tab each. Review lists the change requests its sessions
 * opened, Artifacts what it published, Tasks its progress. "+" adds the
 * Agent's folder, its live browser and a terminal on its computer; the ×
 * on a tab takes it out. What a row opens takes this panel's place, and
 * closing it brings the tabs back.
 */
export function BotTabPanel({
  projectId,
  bot,
  folder,
  sessions,
  onClose,
  onConnectApps,
}: {
  projectId: string;
  bot: Bot;
  /** The Agent keeps a Drive folder of its own. */
  folder: boolean;
  /** The sessions that work for this chat. */
  sessions: readonly BotChatSessionRef[];
  onClose: () => void;
  onConnectApps?: () => void;
}) {
  const t = useTranslations('botPage.panel');
  const state = useBotPanelTabs();
  // A chat on one mounted session has its computer's own files and terminal: they open in this panel's place.
  const computer = useOptionalSessionPanel();
  const list = useRef<HTMLDivElement>(null);
  const offered = PANEL_TABS.filter((tab) => (tab === 'files' ? folder || !!computer : true));
  const tabs = state.tabs.filter((tab) => (tab === 'files' ? folder : tab === 'terminal' ? !computer : true));
  const active = tabs.includes(state.active) ? state.active : (tabs[0] ?? 'review');
  const more = offered.filter((tab) => !tabs.includes(tab));

  const add = (tab: PanelTabId) => {
    if (computer && tab === 'terminal') return computer.openTerminal();
    if (computer && tab === 'files' && !folder) return computer.openFiles();
    openPanelTab(tab);
  };
  // A tab opened from "+" or the header is in view when the bar scrolls.
  useEffect(() => {
    list.current?.querySelector(`#agent-panel-tab-${active}`)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [active]);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (!step || !(event.target as HTMLElement).matches('[role="tab"]')) return;
    event.preventDefault();
    const next = tabs[(tabs.indexOf(active) + step + tabs.length) % tabs.length]!;
    openPanelTab(next);
    list.current?.querySelector<HTMLElement>(`#agent-panel-tab-${next}`)?.focus();
  };

  const body: Record<PanelTabId, () => ReactNode> = {
    review: () => <BotPanelReview projectId={projectId} agentName={bot.agent_name ?? bot.bot_id} />,
    artifacts: () => <BotPanelArtifacts projectId={projectId} agentName={bot.agent_name ?? bot.bot_id} sessions={sessions} />,
    tasks: () => <TasksPanel key={bot.bot_id} projectId={projectId} bot={bot} onConnectApps={onConnectApps} />,
    files: () =>
      bot.drive_path ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <BotFiles projectId={projectId} bot={bot} path={bot.drive_path} />
        </div>
      ) : null,
    browser: () => <BrowserTab projectId={projectId} sessions={sessions} />,
    terminal: () => <TerminalTab projectId={projectId} sessions={sessions} />,
  };

  return (
    <aside data-bot-panel aria-label={t('label', { name: bot.name })} className="bg-background flex min-h-0 w-full flex-1 flex-col">
      <div className="kx-titlebar-row flex h-11 shrink-0 items-center gap-1 border-b px-2">
        <DetailSidebarToggle />
        <div className="flex min-w-0 flex-1 items-center gap-0.5">
          <div
            ref={list}
            role="tablist"
            aria-label={t('tabsLabel')}
            onKeyDown={onKeyDown}
            className="flex min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {tabs.map((tab) => {
              const on = tab === active;
              const Glyph = TAB_ICON[tab];
              return (
                <span key={tab} role="presentation" className="group/tab relative flex shrink-0 items-center">
                  <button
                    type="button"
                    role="tab"
                    id={`agent-panel-tab-${tab}`}
                    aria-selected={on}
                    aria-controls={on ? 'agent-panel-body' : undefined}
                    tabIndex={on ? 0 : -1}
                    onClick={() => openPanelTab(tab)}
                    className={cn(
                      'duration-fast focus-visible:ring-ring flex h-[26px] items-center gap-1.5 rounded-lg px-2 text-sm outline-none transition-colors select-none focus-visible:ring-2 focus-visible:ring-inset',
                      on ? 'bg-active text-foreground font-medium' : 'text-muted-foreground hover:bg-hover hover:text-foreground',
                    )}
                  >
                    <span
                      className={cn(
                        'text-muted-foreground flex size-4 shrink-0 items-center justify-center [&_svg]:size-4',
                        tabs.length > 1 && 'group-hover/tab:opacity-0 group-has-[[data-tab-close]:focus-visible]/tab:opacity-0',
                      )}
                    >
                      <Glyph />
                    </span>
                    {t(`tab.${tab}`)}
                  </button>
                  {/* Over the glyph's slot, as on the tabs beside Chat: the tab keeps its width. */}
                  {tabs.length > 1 ? (
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      data-tab-close
                      aria-label={t('closeTab', { name: t(`tab.${tab}`) })}
                      onClick={() => closePanelTab(tab)}
                      className="text-muted-foreground hover:text-foreground absolute start-1 opacity-0 group-hover/tab:opacity-100 focus-visible:opacity-100"
                    >
                      <Close />
                    </Button>
                  ) : null}
                </span>
              );
            })}
          </div>
          {more.length > 0 ? (
            <DropdownMenu>
              <Hint label={t('addTab')} side="bottom">
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon" aria-label={t('addTab')} className="text-muted-foreground hover:text-foreground shrink-0">
                    <PlusIcon />
                  </Button>
                </DropdownMenuTrigger>
              </Hint>
              <DropdownMenuContent align="start">
                {more.map((tab) => {
                  const Glyph = TAB_ICON[tab];
                  return (
                    <DropdownMenuItem key={tab} onSelect={() => add(tab)}>
                      <Glyph />
                      {t(`tab.${tab}`)}
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
        <PanelWidthButton isMobile={false} variant="ghost" />
        <Hint label={t('close')} side="bottom">
          <Button variant="ghost" size="icon" aria-label={t('close')} onClick={onClose}>
            <Close />
          </Button>
        </Hint>
      </div>
      <div id="agent-panel-body" role="tabpanel" aria-labelledby={`agent-panel-tab-${active}`} className="flex min-h-0 flex-1 flex-col">
        {body[active]()}
      </div>
    </aside>
  );
}

/** The live browser. The one that ran when the tab opened stays; opened with none, the tab follows the chat's sessions. */
function BrowserTab({ projectId, sessions }: { projectId: string; sessions: readonly BotChatSessionRef[] }) {
  const running = useBotBrowser(projectId, sessions, true);
  const [first] = useState(running);
  return <BotBrowserPanel projectId={projectId} sessionId={first ?? running ?? browserSession(sessions)?.session_id ?? null} />;
}

/** A shell on the computer of the session that works now, else the newest. Opening it starts that computer. */
function TerminalTab({ projectId, sessions }: { projectId: string; sessions: readonly BotChatSessionRef[] }) {
  const t = useTranslations('botPage.panel');
  // The session the shell opened on stays: a newer one must not take a running command away.
  const [first] = useState(() => browserSession(sessions)?.session_id ?? null);
  const sessionId = first ?? browserSession(sessions)?.session_id ?? null;
  if (!sessionId) return <PanelEmpty>{t('noTerminal')}</PanelEmpty>;
  return <SessionShell key={sessionId} projectId={projectId} sessionId={sessionId} />;
}

function SessionShell({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  const session = useSession(projectId, sessionId);
  return (
    <ProjectScope projectId={projectId} sessionId={sessionId}>
      <SessionTerminalPanel sessionId={session.runtimeSessionId ?? sessionId} projectId={projectId} projectSessionId={sessionId} />
    </ProjectScope>
  );
}
