/**
 * `dispatchCommand` against a recording shell: which move each command makes,
 * with a session open and with none. No client, no renderer.
 */

import { describe, expect, test } from 'bun:test';

import { DEFAULT_UI } from '../layout/ui-prefs.ts';
import { type CommandShell, dispatchCommand } from './dispatch.ts';
import { COMMANDS, type CommandName } from './registry.ts';

/** Every move the command made, as `name` plus its arguments; a state updater is run on a sample. */
function run(command: CommandName, args = '', state: Partial<CommandShell> = {}): unknown[][] {
  const moves: unknown[][] = [];
  const record =
    (name: string, sample?: unknown) =>
    (...given: unknown[]): never => {
      const [first, ...rest] = given;
      moves.push([name, ...(given.length ? [typeof first === 'function' ? first(sample) : first, ...rest] : [])]);
      return undefined as never;
    };
  dispatchCommand(
    {
      host: { name: 'cloud', backendUrl: 'https://api.example.test/v1', token: 't', accountId: 'acc', userEmail: '', source: 'env' },
      hostLabel: 'cloud',
      projectId: null,
      projectName: 'no workspace',
      sessionId: null,
      sessionRow: null,
      title: undefined,
      capabilities: null,
      ui: DEFAULT_UI,
      openTabs: [],
      hasPorts: false,
      // The label alone: the call itself is `session-actions.test.ts`.
      act: async (label) => void moves.push(['act', label]),
      start: async (...given) => void moves.push(['start', ...given]),
      openDraft: record('openDraft'),
      openSession: record('openSession'),
      openScreen: record('openScreen'),
      openFullTerminal: record('openFullTerminal'),
      toggleTerminal: record('toggleTerminal'),
      toggle: record('toggle'),
      setRoute: record('setRoute'),
      setPanel: record('setPanel'),
      setOverlay: record('setOverlay'),
      setOpenTabs: record('setOpenTabs'),
      setSeed: record('setSeed', { text: '', seq: 4 }),
      setLifeSignal: record('setLifeSignal', 4),
      pushToast: record('toast'),
      onSwitchHost: record('switchHost'),
      onQuit: record('quit'),
      ...state,
    },
    command,
    args,
  );
  return moves;
}

const SESSION = { projectId: 'proj-1', sessionId: 'sess-1-long', title: 'Fix login', openTabs: ['sess-1-long'] };
const panel = (kind: string, rest = {}) => [['setPanel', { kind, ...rest }]];

/** [with a session open, with no workspace and no session]. A new command needs a row to compile. */
const MOVES: Record<Exclude<CommandName, 'status' | 'feedback' | 'link'>, [unknown[][], unknown[][]?]> = {
  new: [[['openDraft']]],
  sessions: [panel('sessions', { query: '' })],
  agents: [panel('agents')],
  workflows: [panel('workflows')],
  tasks: [panel('tasks')],
  parent: [[['toast', 'This session was not started by another agent.']]],
  rename: [[['setSeed', { text: '/rename Fix login', seq: 5 }]], []],
  compact: [[['act', 'Compact']], []],
  restart: [[['act', 'Restart']], []],
  close: [[['setOpenTabs', []], ['openDraft']], []],
  fork: [[['start', '', 'sess-1-long']], []],
  pin: [[['act', 'Pin']], []],
  archive: [[['act', 'Archive']], []],
  share: [[['act', 'Share']], []],
  reload: [[['act', 'Reload']], []],
  delete: [
    panel('confirm', {
      title: 'Delete "Fix login"?',
      yes: 'Delete session',
      action: { kind: 'delete-session', sessionId: 'sess-1-long' },
    }),
    [],
  ],
  // The composer and the input run these: here they move nothing.
  stop: [[]],
  copy: [[]],
  export: [[]],
  shown: [[]],
  model: [[]],
  effort: [[]],
  agent: [[]],
  find: [[]],
  queue: [[]],
  editor: [[]],
  workspaces: [panel('workspaces', { query: '' })],
  hosts: [[['switchHost']]],
  logout: [[['toast', 'This TUI runs on KORTIX_API_KEY / KORTIX_TOKEN. Unset it to log out.', 'error']]],
  computer: [[['setRoute', 'session'], ...panel('computer')]],
  sidebar: [[['toggle', 'sidebar']]],
  info: [[['toggle', 'info']]],
  tabs: [[['toggle', 'tabs']]],
  header: [[['toggle', 'header']]],
  tray: [[['toggle', 'tray']]],
  title: [[['toggle', 'title']]],
  ui: [panel('ui', { welcome: false })],
  terminal: [[['toggleTerminal']]],
  ports: [[['toast', 'Open a session first.', 'error']]],
  links: [[['setOverlay', 'links']]],
  files: [[['openScreen', 'files', null]]],
  artifacts: [[['openScreen', 'artifacts', null]]],
  drive: [[['openScreen', 'drive']]],
  repo: [[['openScreen', 'repo']]],
  inbox: [[['openScreen', 'inbox']]],
  approvals: [[['openScreen', 'approvals']]],
  goals: [[['openScreen', 'goals']]],
  memory: [[['openScreen', 'memory']]],
  spaces: [[['openScreen', 'spaces']]],
  triggers: [[['openScreen', 'triggers']]],
  audit: [[['openScreen', 'audit']]],
  review: [[['openScreen', 'review']]],
  apps: [[['openScreen', 'apps']]],
  customize: [[['openScreen', 'customize']]],
  members: [[['openScreen', 'account']]],
  providers: [[['openScreen', 'providers', null]]],
  connectors: [[['openScreen', 'connectors', null]]],
  connect: [[['openScreen', 'connect', null]]],
  life: [[['setLifeSignal', 5]]],
  help: [[['setOverlay', 'help']]],
  quit: [[['quit']]],
};

describe('dispatchCommand', () => {
  test('makes exactly its own move; a session command with no session makes none', () => {
    for (const [name, [open, none = open]] of Object.entries(MOVES)) {
      const command = name as CommandName;
      expect({ name, moves: run(command, '', SESSION) }).toEqual({ name, moves: open });
      expect({ name, moves: run(command) }).toEqual({ name, moves: none });
    }
    expect(Object.keys(MOVES).length + 3).toBe(COMMANDS.length);
  });

  test('arguments: a prompt, a filter, a target', () => {
    expect(run('new', 'Fix it', SESSION)).toEqual([['start', 'Fix it']]);
    expect(run('fork', 'and then', SESSION)).toEqual([['start', 'and then', 'sess-1-long']]);
    expect(run('rename', 'Two', SESSION)).toEqual([['act', 'Rename']]);
    expect(run('sessions', 'fix')).toEqual(panel('sessions', { query: 'fix' }));
    expect(run('artifacts', ' art-1 ')).toEqual([['openScreen', 'artifacts', 'art-1']]);
    expect(run('files', '/workspace/a.md')).toEqual([['openScreen', 'files', '/workspace/a.md']]);
    expect(run('providers', ' Anthropic ')).toEqual([['openScreen', 'providers', 'anthropic']]);
    expect(run('connect', 'Slack')).toEqual([['openScreen', 'connect', 'Slack']]);
    expect(run('terminal', 'full')).toEqual([['openFullTerminal']]);
    expect(run('terminal', 'sideways')[0]?.[0]).toBe('toast');
    expect(run('ports', '', { hasPorts: true })).toEqual([['setOverlay', 'ports']]);
  });

  test('/close opens the tab that takes its place, else the one before it', () => {
    const tabs = ['a', 'b', 'c'];
    const close = (sessionId: string) => run('close', '', { ...SESSION, sessionId, openTabs: tabs });
    expect(close('a')).toEqual([['setOpenTabs', ['b', 'c']], ['openSession', 'b']]);
    expect(close('b')).toEqual([['setOpenTabs', ['a', 'c']], ['openSession', 'c']]);
    expect(close('c')).toEqual([['setOpenTabs', ['a', 'b']], ['openSession', 'b']]);
  });

  test('/status names what is open; without a session the runtime row is blank', () => {
    const rows = (state?: Partial<CommandShell>) =>
      Object.fromEntries(
        (run('status', '', state)[0]?.[1] as { lines: { label: string; value: string }[] }).lines.map((line) => [line.label, line.value]),
      );
    expect(rows()).toMatchObject({ user: 'unknown', workspace: 'none', session: 'none (draft)', runtime: '—' });
    expect(rows({ ...SESSION, projectName: 'Acme' })).toMatchObject({
      workspace: 'Acme  proj-1',
      session: 'Fix login  sess-1-long',
      runtime: 'not read yet',
    });
    expect(rows({ ...SESSION, capabilities: ['session.fork', 'x'] }).runtime).toBe('session.fork');
  });

  test('with no login screen behind it, /hosts says so', () => {
    expect(run('hosts', '', { onSwitchHost: undefined })).toEqual([['toast', 'Host switching needs the login screen.', 'error']]);
  });

  test('/link without a session copies nothing', () => {
    expect(run('link')).toEqual([]);
  });
});
