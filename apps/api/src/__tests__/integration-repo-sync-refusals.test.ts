/** What GitHub sync refuses, holds or waits for (projects/repo-sync), and how the workspace goes on. */
import { describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { configGitExports, projects } from '@kortix/db';
import { ensureProjectDrive, openVolumeFor } from '../drives/service';
import { makeRepoSyncDue } from '../projects/repo-sync/store';
import { db } from '../shared/db';
import { platinum } from './helpers/config-import';
import { branchFiles, configFiles, editFolder, folderFiles, installRepoSyncSuite, linkOf, MANIFEST, REPO, saveConfig, settle, syncedWorkspace, tick, tip, turnOn } from './helpers/repo-sync';

installRepoSyncSuite('integration-repo-sync-refusals.test.ts');

describe('GitHub sync: refusals', () => {
  for (const [what, broken] of [
    ['does not parse', 'kortix_version: 3\nagents: [\n'],
    ['does not validate', 'kortix_version: 3\nagents:\n  writer:\n    prompt_file: agents/missing.md\n    nonsense_key: 1\n'],
  ] as const) {
    test(`a pushed manifest that ${what} never reaches the workspace; other files do, and a fixed push does`, async () => {
      const ws = await syncedWorkspace();
      await settle();
      await ws.repo.push({ 'kortix.yaml': broken, 'README.md': '# With a broken manifest\n' });
      await settle();
      expect((await configFiles(ws.projectId))['kortix.yaml']).toBe(MANIFEST);
      expect((await folderFiles(ws.projectId))['README.md']).toBe('# With a broken manifest\n');
      const link = await linkOf(ws.projectId);
      expect(link).toMatchObject({ status: 'blocked', lastErrorCode: 'config_invalid', pending: false });
      expect(link.lastErrorPaths).toContain('kortix.yaml');
      // The broken manifest is not overwritten in GitHub either.
      expect(branchFiles(ws.repo)['kortix.yaml']).toBe(broken);

      const fixed = MANIFEST.replace('writer:', 'writer:\n    description: Writes');
      await ws.repo.push({ 'kortix.yaml': fixed });
      await settle();
      expect((await configFiles(ws.projectId))['kortix.yaml']).toBe(fixed);
      expect(await linkOf(ws.projectId)).toMatchObject({ status: 'ok', lastErrorCode: null, lastErrorPaths: null });
    });
  }

  test('a broken manifest in GitHub is fixed from Kortix: the newer Kortix copy goes out', async () => {
    const ws = await syncedWorkspace();
    await settle();
    await ws.repo.push({ 'kortix.yaml': 'agents: [\n' });
    await settle();
    platinum.now = () => Date.now() + 3_600_000;
    const fixed = MANIFEST.replace('writer:', 'writer:\n    description: Fixed in Kortix');
    await saveConfig(ws.projectId, { 'kortix.yaml': fixed });
    await settle();
    expect(branchFiles(ws.repo)['kortix.yaml']).toBe(fixed);
    expect((await linkOf(ws.projectId)).status).toBe('ok');
  });

  test('a push never gives an agent rights over who has access; the same change made in Kortix lets the sync go on', async () => {
    const ws = await syncedWorkspace();
    await settle();
    const raised = MANIFEST.replace('writer:', 'writer:\n    kortix_permissions: [project.read, member.super_admin.grant]');
    await ws.repo.push({ 'kortix.yaml': raised, 'agents/writer.md': 'You write more.\n', 'README.md': '# Beside it\n' });
    await settle();
    expect(await configFiles(ws.projectId)).toMatchObject({ 'kortix.yaml': MANIFEST, 'agents/writer.md': 'You write.\n' });
    expect((await folderFiles(ws.projectId))['README.md']).toBe('# Beside it\n');
    const link = await linkOf(ws.projectId);
    expect(link).toMatchObject({ status: 'blocked', lastErrorCode: 'access_change', lastErrorPaths: ['kortix.yaml'] });
    expect(link.lastErrorMessage).toContain('agent "writer"');
    expect(link.lastErrorMessage).toContain('make this change in Kortix');

    await saveConfig(ws.projectId, { 'kortix.yaml': raised });
    await settle();
    expect(await configFiles(ws.projectId)).toMatchObject({ 'kortix.yaml': raised, 'agents/writer.md': 'You write more.\n' });
    expect(await linkOf(ws.projectId)).toMatchObject({ status: 'ok', lastErrorCode: null });
  });

  test('a push still gives an agent an ordinary permission', async () => {
    const ws = await syncedWorkspace();
    await settle();
    const wider = MANIFEST.replace('writer:', 'writer:\n    kortix_permissions: [project.read, project.file.write]');
    await ws.repo.push({ 'kortix.yaml': wider });
    await settle();
    expect((await configFiles(ws.projectId))['kortix.yaml']).toBe(wider);
    expect((await linkOf(ws.projectId)).status).toBe('ok');
  });

  test('a default branch with config_validator takes no config commit, and /Project changes still go out', async () => {
    const ws = await syncedWorkspace({ ...REPO, 'kortix.yaml': `${MANIFEST}config_validator: checks/validate.sh\n` });
    await settle();
    await saveConfig(ws.projectId, { 'agents/writer.md': 'Unreviewed.\n' });
    await editFolder(ws.projectId, 'README.md', '# Out\n');
    await settle();
    expect(branchFiles(ws.repo)).toMatchObject({ 'agents/writer.md': 'You write.\n', 'README.md': '# Out\n' });
    expect(await linkOf(ws.projectId)).toMatchObject({ status: 'blocked', lastErrorCode: 'validator_present' });
  });

  test('another repository or default branch stops the sync until a person turns it on again', async () => {
    const ws = await syncedWorkspace();
    await settle();
    await db.update(projects).set({ defaultBranch: 'other' }).where(eq(projects.projectId, ws.projectId));
    await makeRepoSyncDue(ws.projectId);
    await tick();
    expect(await linkOf(ws.projectId)).toMatchObject({ status: 'blocked', lastErrorCode: 'repository_changed' });
  });

  test('a /Project folder that people made is never taken over', async () => {
    const ws = await syncedWorkspace(REPO, { enabled: false });
    await openVolumeFor(await ensureProjectDrive(ws.accountId, ws.projectId));
    await editFolder(ws.projectId, 'mine.md', 'mine\n');
    await turnOn(ws.projectId);
    const before = tip(ws);
    await tick();
    expect(await linkOf(ws.projectId)).toMatchObject({ status: 'blocked', lastErrorCode: 'project_folder_taken', lastErrorPaths: ['/Project/mine.md'] });
    expect(tip(ws)).toBe(before);
    expect(await folderFiles(ws.projectId)).toEqual({ 'mine.md': 'mine\n' });
  });

  test('the config export row says git holds the head', async () => {
    const ws = await syncedWorkspace();
    await settle();
    const version = await saveConfig(ws.projectId, { 'agents/writer.md': 'Noted.\n' });
    await settle();
    const [row] = await db.select().from(configGitExports).where(eq(configGitExports.projectId, ws.projectId));
    expect(row).toMatchObject({ status: 'ok', lastVersionId: version, lastCommitSha: tip(ws) });
  });
});
