/**
 * A held change's record (`metadata.held_change`) as a reader in view mode
 * reads it (Drive-style Access Plan A4.5, projects/change-requests.ts
 * `serializeChangeRequest` with `hidden`): `requires` names no path, agent
 * or skill whose Files tree path the reader may not read, an entry of an
 * unknown shape is left out (fail closed), and `detail` is null once
 * anything was left out or it names a hidden tree path. Without `hidden`
 * the record is served whole. Every value is synthetic.
 */
import { describe, expect, test } from 'bun:test';
import { serializeChangeRequest } from '../projects/change-requests';

const AT = new Date('2026-12-12T00:00:00.000Z');

/** A held person's suggestion whose record is `record`. */
const row = (record: Record<string, unknown>) =>
  ({
    crId: '00000000-0000-4000-8000-000000000001',
    accountId: '00000000-0000-4000-8000-000000000002',
    projectId: '00000000-0000-4000-8000-000000000003',
    number: 1,
    title: 'Synthetic suggestion',
    description: null,
    baseRef: 'main',
    headRef: 'held:person',
    status: 'open',
    headCommitSha: null,
    baseCommitSha: null,
    originSessionId: null,
    createdBy: '00000000-0000-4000-8000-000000000004',
    mergedAt: null,
    mergedBy: null,
    mergeCommitSha: null,
    closedAt: null,
    closedBy: null,
    revertCommitSha: null,
    revertedBy: null,
    revertedAt: null,
    metadata: { held_change: { base: 'vc_1', author: { kind: 'user', id: null, label: 'Synthetic' }, reason: 'config_level_insufficient', revision: 1, ...record } },
    createdAt: AT,
    updatedAt: AT,
  }) as never;

/** The served record of `record` for a reader who may not read `hiddenTrees`. */
const served = (record: Record<string, unknown>, hiddenTrees: readonly string[] | null) =>
  serializeChangeRequest(row(record), null, hiddenTrees === null ? null : (tree) => hiddenTrees.includes(tree)).metadata.held_change as Record<string, unknown>;

const REQUIRES = {
  paths: [
    { tree: '/Config/docs/open.md', need: 'write' },
    { tree: '/Config/kortix.yaml', need: 'write' },
  ],
  actions: ['project.file.write'],
  agents: ['b', 'secret-agent'],
  skills: ['notes', 'closed-skill'],
  reads: ['/Config/docs/open.md', '/Config/kortix.yaml'],
};
const HIDDEN = ['/Config/docs/open.md', '/Agents/secret-agent.yaml', '/Skills/closed-skill'];

describe('a held change record for a reader in view mode', () => {
  test('requires leaves out each hidden path, agent and skill; the detail is null once anything is left out', () => {
    expect(served({ requires: REQUIRES, detail: 'Saving this change needs write on /Config/kortix.yaml.' }, HIDDEN)).toMatchObject({
      requires: {
        paths: [{ tree: '/Config/kortix.yaml', need: 'write' }],
        actions: ['project.file.write'],
        agents: ['b'],
        skills: ['notes'],
        reads: ['/Config/kortix.yaml'],
      },
      detail: null,
    });
  });

  test('a detail that names a hidden tree path is null, though requires names none', () => {
    const requires = { paths: [{ tree: '/Config/kortix.yaml', need: 'write' }], actions: [], agents: [], skills: [] };
    const record = served({ requires, detail: 'Saving this change needs write on /Config/docs/open.md; the writer has read there.' }, HIDDEN);
    expect([record.requires, record.detail]).toEqual([requires, null]);
  });

  test('an entry of an unknown shape is left out, and the detail with it', () => {
    const requires = { paths: [{ path: 'kortix.yaml' }, { tree: '/Config/kortix.yaml', need: 'write' }], actions: [], agents: [7], skills: [] };
    expect(served({ requires, detail: 'Saving this change needs write on /Config/kortix.yaml.' }, [])).toMatchObject({
      requires: { paths: [{ tree: '/Config/kortix.yaml', need: 'write' }], agents: [] },
      detail: null,
    });
  });

  test('nothing hidden: the record is served as stored', () => {
    const record = { requires: REQUIRES, detail: 'Saving this change needs write on /Config/docs/open.md; the writer has read there.' };
    expect(served(record, [])).toMatchObject(record);
  });

  test('no reader filter (outside view mode, or a reader of every file): the record is served whole', () => {
    const record = { requires: REQUIRES, detail: 'Saving this change needs write on /Config/docs/open.md; the writer has read there.' };
    expect(served(record, null)).toMatchObject(record);
  });
});
