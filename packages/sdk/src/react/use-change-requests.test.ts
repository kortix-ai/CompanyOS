import { beforeEach, describe, expect, mock, test } from 'bun:test';

// Same harness as `./use-config-versions.test.ts`: the React Query hooks
// return their config, so the wiring is asserted without a render tree.
let invalidated: unknown[][] = [];
mock.module('@tanstack/react-query', () => ({
  useQuery: (config: Record<string, unknown>) => config,
  useMutation: (config: Record<string, unknown>) => config,
  useQueryClient: () => ({
    invalidateQueries: (opts: { queryKey: unknown[] }) => {
      invalidated.push(opts.queryKey);
    },
  }),
}));

const { changeRequestsKey, useChangeRequests } = await import('./use-change-requests');
const { qk } = await import('./query-keys');

beforeEach(() => {
  invalidated = [];
});

describe('useChangeRequests', () => {
  test('a merge refreshes the change requests, every read of the workspace and Files: a merged held config change is a new config version, and Files shows the config (path_access on)', async () => {
    const { merge } = useChangeRequests('W1') as any;
    await merge.onSuccess();
    expect(invalidated).toEqual([[...changeRequestsKey('W1')], [...qk.project.scope('W1')], [...qk.drives.scope()]]);
  });

  test('open, close and request changes refresh the change requests only', async () => {
    const { open, close, requestChanges } = useChangeRequests('W1') as any;
    for (const mutation of [open, close, requestChanges]) {
      invalidated = [];
      await mutation.onSuccess();
      expect(invalidated).toEqual([[...changeRequestsKey('W1')]]);
    }
  });
});
