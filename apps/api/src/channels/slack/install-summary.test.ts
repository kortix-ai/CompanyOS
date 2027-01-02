import { expect, mock, test } from 'bun:test';

let reads = 0;
let batches = 0;
const values: Record<string, string> = {
  SLACK_TEAM_ID: 'T123', SLACK_TEAM_NAME: 'Workspace', SLACK_BOT_USER_ID: 'U123',
};
mock.module('../core/install-secrets', () => ({
  readSecret: async (_projectId: string, name: string) => { reads++; return values[name] ?? null; },
  deleteProjectSecrets: async () => {},
  upsertSecret: async () => {},
}));
mock.module('../../projects/surface', () => ({
  getProjectSecretValuesForConsumer: async (input: { names: string[]; consumer: string }) => {
    batches++;
    expect(input.consumer).toBe('connector');
    return Object.fromEntries(input.names.flatMap((name) => values[name] ? [[name, values[name]]] : []));
  },
}));
mock.module('../../shared/db', () => ({ db: {
  select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ updatedAt: new Date('2027-01-01T00:00:00Z') }] }) }) }),
} }));
const { loadSlackInstall } = await import('./installs');

test('loads the Slack summary with one consumer batch, not three serial secret reads', async () => {
  expect(await loadSlackInstall('project')).toEqual({
    workspaceId: 'T123', workspaceName: 'Workspace', botUserId: 'U123', installedAt: '2027-01-01T00:00:00.000Z',
  });
  expect(reads).toBe(0);
  expect(batches).toBe(1);
});

test('an absent team remains uninstalled', async () => {
  delete values.SLACK_TEAM_ID;
  expect(await loadSlackInstall('project')).toBeNull();
});
