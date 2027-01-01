/**
 * What each slash command does.
 *
 * `registry.ts` says which commands exist and when they can run; this file
 * carries one out. The shell (`app.tsx`) owns the route, the panels and the
 * open session, and hands over exactly what a command may read or move.
 */

import { clearAuth } from '@kortix/cli/src/api/auth.ts';
import { webDashboardUrl } from '@kortix/cli/src/web-url.ts';
import { type ProjectSession, sessionParentId } from '@kortix/sdk';

import type { Overlay } from '../app-keys.ts';
import { type ResolvedHost, hostOrigin } from '../auth/hosts.ts';
import { TERMINAL_COMMAND_USAGE, terminalCommandMode } from '../features/terminal/full-screen.ts';
import { kortix } from '../kortix.ts';
import type { ModuleId, UiPrefs } from '../layout/ui-prefs.ts';
import { copyToClipboard } from '../lib/clipboard.ts';
import { openUrl } from '../lib/open-url.ts';
import type { ScreenRoute } from '../screens.tsx';
import type { ToastKind } from '../ui/index.ts';
import type { CommandPanel } from './panels.tsx';
import type { CommandName } from './registry.ts';
import {
  compactSession,
  reloadSession,
  renameSession,
  restartSession,
  sessionWebUrl,
  shareSession,
  toggleArchive,
  togglePin,
} from './session-actions.ts';

/** Where `/feedback` sends a bug report or an idea. */
const FEEDBACK_URL = 'https://github.com/kortix-ai/CompanyOS/issues/new';

/** What a command reads from the shell, and the moves it can make there. */
export interface CommandShell {
  host: ResolvedHost;
  hostLabel: string;
  projectId: string | null;
  projectName: string;
  sessionId: string | null;
  sessionRow: ProjectSession | null;
  title: string | undefined;
  capabilities: readonly string[] | null;
  ui: UiPrefs;
  openTabs: readonly string[];
  /** The open session's ports are readable. */
  hasPorts: boolean;
  /** Run one session action: its sentence on success, its error on failure. */
  act(label: string, run: () => Promise<string>): Promise<void>;
  start(prompt: string, forkFrom?: string): Promise<void>;
  openDraft(): void;
  openSession(sessionId: string): void;
  openScreen(screen: ScreenRoute, target?: string | null): void;
  openFullTerminal(): void;
  toggleTerminal(): void;
  toggle(module: ModuleId): void;
  setRoute(route: 'session'): void;
  setPanel(panel: CommandPanel): void;
  setOverlay(overlay: Overlay): void;
  setOpenTabs(tabs: string[]): void;
  setSeed(next: (current: { text: string; seq: number } | null) => { text: string; seq: number }): void;
  setLifeSignal(next: (value: number) => number): void;
  pushToast(message: string, kind?: ToastKind): void;
  onSwitchHost?: () => void;
  onQuit(): void;
}

/**
 * Carry out one slash command. The switch is exhaustive over `CommandName`,
 * so a command added to the table without a case here does not compile.
 * Availability (a session, a capability, a flag) was checked by the input
 * before the command got here.
 */
export function dispatchCommand(shell: CommandShell, command: CommandName, args: string) {
  const { host, hostLabel, projectId, projectName, sessionId, sessionRow, title, capabilities, ui, openTabs } = shell;
  const { act, start, openDraft, openSession, openScreen, openFullTerminal, toggleTerminal, toggle } = shell;
  const { setRoute, setPanel, setOverlay, setOpenTabs, setSeed, setLifeSignal, pushToast, onSwitchHost, onQuit } = shell;
  const pid = projectId;
  const sid = sessionId;
  switch (command) {
    case 'new':
      if (args.trim()) return void start(args).catch(() => {});
      return openDraft();
    case 'sessions':
      return setPanel({ kind: 'sessions', query: args });
    case 'parent': {
      const parent = sessionRow ? sessionParentId(sessionRow) : null;
      if (!parent) return pushToast('This session was not started by another agent.');
      return openSession(parent);
    }
    case 'rename':
      if (!pid || !sid) return;
      if (!args.trim()) {
        // Prefill the current title: edit it, Enter saves.
        return setSeed((current) => ({
          text: `/rename ${title ?? ''}`,
          seq: (current?.seq ?? 0) + 1,
        }));
      }
      return void act('Rename', () => renameSession(kortix(), pid, sid, args));
    case 'stop':
      // Runs inside the composer, on the session's own hook.
      return;
    case 'compact':
      if (!pid || !sid) return;
      return void act('Compact', () => compactSession(kortix(), pid, sid));
    case 'restart':
      if (!pid || !sid) return;
      return void act('Restart', () => restartSession(kortix(), pid, sid));
    case 'fork':
      if (!sid) return;
      return void start(args, sid).catch(() => {});
    case 'pin':
      if (!pid || !sid) return;
      return void act('Pin', () =>
        togglePin(kortix(), pid, sid, Boolean(sessionRow?.pinned_at)),
      );
    case 'archive':
      if (!pid || !sid) return;
      return void act('Archive', async () => (await toggleArchive(kortix(), pid, sid)).message);
    case 'share':
      if (!pid || !sid) return;
      return void act('Share', () => shareSession(kortix(), pid, sid, args));
    case 'reload':
      if (!pid || !sid) return;
      return void act('Reload', () => reloadSession(kortix(), pid, sid));
    case 'copy':
    case 'export':
    case 'shown':
      // Run inside the composer: they read the thread on screen.
      return;
    case 'link': {
      if (!pid || !sid) return;
      const url = sessionWebUrl(webDashboardUrl(host.backendUrl), pid, sid);
      return void copyToClipboard(url).then((result) =>
        result.ok
          ? pushToast(`Copied ${url}`)
          : pushToast(`Copy failed: ${result.error ?? 'no clipboard tool'}. ${url}`, 'error'),
      );
    }
    case 'delete':
      if (!sid) return;
      return setPanel({
        kind: 'confirm',
        title: `Delete "${title ?? sid.slice(0, 8)}"?`,
        yes: 'Delete session',
        action: { kind: 'delete-session', sessionId: sid },
      });
    case 'workspaces':
      return setPanel({ kind: 'workspaces', query: args });
    case 'hosts':
      if (onSwitchHost) return onSwitchHost();
      return pushToast('Host switching needs the login screen.', 'error');
    case 'logout':
      if (host.source === 'env') {
        return pushToast(
          'This TUI runs on KORTIX_API_KEY / KORTIX_TOKEN. Unset it to log out.',
          'error',
        );
      }
      // The same call `kortix logout` makes: the host stays, its token goes.
      clearAuth(host.name);
      pushToast(`Logged out of ${host.name}.`);
      if (onSwitchHost) return onSwitchHost();
      return onQuit();
    case 'computer':
      setRoute('session');
      return setPanel({ kind: 'computer' });
    case 'status':
      return setPanel({
        kind: 'status',
        lines: [
          { label: 'host', value: `${hostLabel}  ${hostOrigin(host.backendUrl)}` },
          { label: 'user', value: host.userEmail || 'unknown' },
          { label: 'workspace', value: projectId ? `${projectName}  ${projectId}` : 'none' },
          { label: 'session', value: sid ? `${title ?? ''}  ${sid}` : 'none (draft)' },
          {
            label: 'runtime',
            value: sid
              ? capabilities
                ? capabilities.filter((entry) => entry.startsWith('session.')).join(' ') ||
                  'no session.* capabilities'
                : 'not read yet'
              : '—',
          },
          {
            label: 'layout',
            value:
              (['header', 'tabs', 'sidebar', 'info', 'tray'] as const)
                .filter((id) => ui[id].on)
                .map((id) => (ui[id].side ? `${id} ${ui[id].side}` : id))
                .join(' · ') || 'chat only (/ui)',
          },
          { label: 'version', value: process.env.KORTIX_TUI_VERSION || 'dev' },
        ],
      });
    case 'feedback':
      void openUrl(FEEDBACK_URL).catch(() => {});
      return pushToast(`Opening ${FEEDBACK_URL}`);
    case 'model':
    case 'effort':
    case 'agent':
      // Run inside the composer: its pickers read the session's hook.
      return;
    case 'sidebar':
    case 'info':
    case 'tabs':
    case 'header':
    case 'tray':
    case 'title':
      return toggle(command);
    case 'ui':
      return setPanel({ kind: 'ui', welcome: false });
    case 'close': {
      if (!sid) return;
      const index = openTabs.indexOf(sid);
      const rest = openTabs.filter((tab) => tab !== sid);
      setOpenTabs(rest);
      const next = rest[Math.min(Math.max(index, 0), rest.length - 1)];
      if (next) return openSession(next);
      return openDraft();
    }
    case 'terminal': {
      const mode = terminalCommandMode(args);
      if (mode === 'full') return openFullTerminal();
      if (mode === 'panel') return toggleTerminal();
      return pushToast(TERMINAL_COMMAND_USAGE, 'error');
    }
    case 'ports':
      if (!shell.hasPorts) return pushToast('Open a session first.', 'error');
      return setOverlay('ports');
    case 'links':
      return setOverlay('links');
    case 'files':
    case 'artifacts':
      // `/artifacts <id>` opens on that artifact, `/files <path>` on that file.
      return openScreen(command, args.trim() || null);
    case 'drive':
    case 'repo':
    case 'inbox':
    case 'approvals':
    case 'goals':
    case 'memory':
    case 'spaces':
    case 'triggers':
    case 'audit':
    case 'review':
    case 'apps':
    case 'customize':
      return openScreen(command);
    case 'members':
      return openScreen('account');
    case 'providers':
      return openScreen('providers', args.trim().toLowerCase() || null);
    case 'connectors':
    case 'connect':
      return openScreen(command, args.trim() || null);
    case 'life':
      return setLifeSignal((value) => value + 1);
    case 'help':
      return setOverlay('help');
    case 'quit':
      return onQuit();
    case 'agents':
      return setPanel({ kind: 'agents' });
    case 'workflows':
      return setPanel({ kind: 'workflows' });
    case 'tasks':
      return setPanel({ kind: 'tasks' });
    case 'find':
    case 'queue':
    case 'editor':
      // The composer runs `/queue`, the input `/editor`: they own the inbox and the draft.
      return;
    default: {
      // Every command has a case: a new one fails the typecheck until it gets one.
      const unreachable: never = command;
      return unreachable;
    }
  }
}
