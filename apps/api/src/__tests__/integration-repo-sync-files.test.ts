/** GitHub sync: which files cross over, and how (projects/repo-sync): an own repository, many files, files left out, modes. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';
import { runConfigGitExportTick } from '../projects/config-git-export/export';
import { pushRaw } from './helpers/config-import';
import { branchFiles, commitsSince, editFolder, folderFiles, heldOf, installRepoSyncSuite, REPO, saveConfig, settle, syncedWorkspace, tip } from './helpers/repo-sync';

installRepoSyncSuite('integration-repo-sync-files.test.ts');

describe('GitHub sync: files', () => {
  test('an own repository (not managed by Kortix) gets the commits on its default branch, not on `kortix`', async () => {
    const ws = await syncedWorkspace(REPO, { managed: false });
    await settle();
    await saveConfig(ws.projectId, { 'agents/writer.md': 'Own repository.\n' });
    await settle();
    expect(branchFiles(ws.repo)['agents/writer.md']).toBe('Own repository.\n');
    await runConfigGitExportTick();
    expect(() => commitsSince(ws.repo, 'kortix')).toThrow();
  });

  test('a push of 600 files arrives whole', async () => {
    const ws = await syncedWorkspace();
    await settle();
    await ws.repo.push(Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`docs/page-${i}.md`, `# Page ${i}\n`])));
    await settle();
    const docs = Object.keys(await folderFiles(ws.projectId)).filter((path) => path.startsWith('docs/'));
    expect(docs.length).toBe(600);
  });

  test('what does not belong in the repository stays in Kortix: ignored files, secrets, config paths, workflows', async () => {
    const ws = await syncedWorkspace({ ...REPO, '.gitignore': 'dist/\n*.log\n' });
    await settle();
    const before = tip(ws);
    await editFolder(ws.projectId, 'Apps/site/dist/app.js', 'built\n');
    await editFolder(ws.projectId, 'Apps/site/node_modules/x/index.js', 'x\n');
    await editFolder(ws.projectId, 'debug.log', 'log\n');
    await editFolder(ws.projectId, 'Apps/site/key.txt', `token = "ghp_${'a1B2c3D4e5F6'.repeat(3)}"\n`);
    await editFolder(ws.projectId, 'agents/other.md', 'An agent file in /Project.\n');
    await editFolder(ws.projectId, '.github/workflows/run.yml', 'on: push\n');
    await editFolder(ws.projectId, 'Apps/site/ok.txt', 'fine\n');
    await settle();
    expect(commitsSince(ws.repo, before).map((c) => c.files)).toEqual([['apps/site/ok.txt']]);
    expect(await heldOf(ws.projectId)).toEqual({ '.github/workflows/run.yml': 'workflow', '/Project/agents/other.md': 'config_path', 'apps/site/key.txt': 'secret' });
  });

  test('an executable file keeps its bit both ways', async () => {
    const ws = await syncedWorkspace();
    mkdirSync(`${ws.repo.root}/seed/apps/site`, { recursive: true });
    writeFileSync(`${ws.repo.root}/seed/apps/site/run.sh`, '#!/bin/sh\n');
    const pushed = pushRaw(ws.repo, [['chmod', '+x', 'apps/site/run.sh']]);
    await settle();
    expect(tip(ws)).toBe(pushed);
    await editFolder(ws.projectId, 'README.md', '# Other\n');
    await settle();
    expect(execFileSync('git', ['ls-tree', 'main', 'apps/site/run.sh'], { cwd: ws.repo.upstream }).toString()).toStartWith('100755');
  });
});
