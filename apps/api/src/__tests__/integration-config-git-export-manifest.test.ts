/**
 * Integration test (real Postgres, local bare git repositories as the
 * remotes, Platinum faked at `fetch`): how the config git export (Config
 * Volume Plan P7.1) reads the default branch's manifest for a workspace
 * validator.
 *
 * - A manifest that does not parse declares one when `config_validator`
 *   appears anywhere in its text (fail closed): a top-level line, after a
 *   byte-order mark, after `---` on its line, in a flow mapping, in an
 *   indented mapping. Each refuses the push, `failed` / `validator_present`.
 *   Without the word, the export replaces the broken file.
 * - A manifest that parses declares one only with the key: the word in a
 *   comment exports.
 * - A manifest read that fails for another reason than a missing file fails
 *   the run (`git_failed`): nothing is pushed.
 *
 * Which files count as the manifest, and the refusal itself:
 * `integration-config-git-export-validator.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const { runConfigGitExportTick } = await import('../projects/config-git-export/export');
const { GIT_FILES, MANIFEST, THREE, at, fileAt, install, log, remove, statusOf, tipOf, trailerOf, v, workspace } = await import('./helpers/config-git-export');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-git-export-manifest');
  install();
});
afterAll(remove);

/** The trailers of `ref`'s newest `n` commits, newest first. */
const trailers = (bare: string, n: number) => log(bare, 'main', n).map((c) => trailerOf(c.body) ?? null);
const REFUSED = { status: 'failed', lastErrorCode: 'validator_present', nextAttemptAt: null, failedHeadVersionId: v(3) };

describe('the config git export and the manifest text', () => {
  test('a manifest that does not parse and never names config_validator: exported, and the file now holds the version bytes', async () => {
    const w = await workspace(THREE, { gitFiles: { ...GIT_FILES, 'kortix.yaml': 'kortix_version: 3\nagents: [unclosed\n' } });
    await runConfigGitExportTick(at(0));
    expect(trailers(w.bare, 1)).toEqual([v(3)]);
    expect(fileAt(w.bare, 'main', 'kortix.yaml').toString()).toBe(MANIFEST);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(3) });
  });

  test('a manifest that does not parse names config_validator in any form: each refuses the push; one that parses names it only as the key', async () => {
    const broken = {
      'a top-level line': 'kortix_version: 3\nconfig_validator: "true"\nagents: [unclosed\n',
      'after a byte-order mark': '\ufeffconfig_validator: "true"\nagents: [unclosed\n',
      'after --- on its line': '--- config_validator: "true"\nagents: [unclosed\n',
      'in a flow mapping': '{config_validator: "true", agents: [unclosed\n',
      'in an indented mapping': '  kortix_version: 3\n  config_validator: "true"\n  agents: [unclosed\n',
    };
    const refused: Array<{ form: string; projectId: string; bare: string; seed: string }> = [];
    for (const [form, text] of Object.entries(broken)) {
      const w = await workspace(THREE, { gitFiles: { ...GIT_FILES, 'kortix.yaml': text } });
      refused.push({ form, projectId: w.projectId, bare: w.bare, seed: tipOf(w.bare) });
    }
    // Parses; the word is in a comment, not the key: no validator.
    const parses = await workspace(THREE, { gitFiles: { ...GIT_FILES, 'kortix.yaml': `# config_validator: "true" is not set\n${MANIFEST}` } });
    await runConfigGitExportTick(at(1));

    // Every form at once: a failure names each form that pushed.
    expect(refused.map(({ form, bare }) => ({ form, tip: tipOf(bare) }))).toEqual(refused.map(({ form, seed }) => ({ form, tip: seed })));
    const statuses = await Promise.all(refused.map(async ({ form, projectId }) => ({ form, ...(await statusOf(projectId)) })));
    expect(statuses).toMatchObject(refused.map(({ form }) => ({ form, ...REFUSED })));
    expect(trailers(parses.bare, 1)).toEqual([v(3)]);
    expect(await statusOf(parses.projectId)).toMatchObject({ status: 'ok', lastVersionId: v(3), lastErrorCode: null });
  });

  test('a manifest read that fails for another reason than a missing file: the run fails (git_failed), nothing is pushed', async () => {
    // A root kortix.yml past the 10 MB text read limit: the read fails, so the check cannot say the file declares nothing.
    const w = await workspace(THREE, { gitFiles: { ...GIT_FILES, 'kortix.yml': `# ${'x'.repeat(11 * 1024 * 1024)}\n` } });
    const seed = tipOf(w.bare);
    await runConfigGitExportTick(at(2));
    expect(tipOf(w.bare)).toBe(seed);
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'retrying', attempts: 1, lastErrorCode: 'git_failed', lastVersionId: null });
  });
});
