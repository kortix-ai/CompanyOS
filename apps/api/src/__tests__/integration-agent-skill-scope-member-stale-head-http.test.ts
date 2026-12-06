/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): a write by agent name while the saved config summary is older
 * than the upstream. The summary row and its tip proof name the seed commit.
 * A push made on the upstream outside Kortix then declares `outsider`, an
 * agent IAM closes to the member tier (`helpers/member-tier-workspace.ts`),
 * with the prompt file `agents/courier.md`. The proof is dated after every
 * proof this file's requests publish, so their mirror refreshes cannot
 * replace it, and each read of the saved summary here serves the seed row.
 * Each test checks that first.
 * - `DELETE model-defaults` of `outsider`'s pin from WRITER keeps the pin: the
 *   route reads no manifest, so it reads the head config fresh.
 * - `PUT agents/outsider/config` from WRITER answers 404 `agent_not_found`, as
 *   for an undeclared agent: the manifest the write applies to declares it.
 *   The body holds no prompt text, and the upstream gets no commit.
 * - `PUT agents/courier/config` from WRITER creates no agent: the new agent's
 *   prompt file is `outsider`'s, and the commit the write applies to declares
 *   it. The answer is 404 `File not found`, and the upstream gets no commit.
 * DELETE runs first: a PUT that commits clears every tip proof of the project.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accountModelPreferences, baseTipChecks } from '@kortix/db';
import { db } from '../shared/db';
import { expireBaseTips } from '../config-releases/base-tip';
import { buildConfigSummary, readServableConfigSummary } from '../projects/config-summary/service';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';
import { memberTierWorkspace, type MemberTierWorkspace } from './helpers/member-tier-workspace';

const MANIFEST = 'agents:\n  editor:\n    prompt_file: agents/editor.md\n';
const OUTSIDER_PROMPT = 'You stay outside. Private prompt.\n';
const PIN = 'synthetic/pinned-model';

let upstream: LocalGitUpstream;
let w: MemberTierWorkspace;
let seed: string;
let project: { projectId: string; repoUrl: string; defaultBranch: string; manifestPath: string; gitAuthToken: null };

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-member-stale-head-http');
  upstream = createLocalGitUpstream('agent-skill-scope-stale-head', { 'kortix.yaml': MANIFEST, 'agents/editor.md': 'You edit.\n' });
  w = await memberTierWorkspace('agent-skill-scope-stale-head', upstream.repoUrl);
  project = { projectId: w.projectId, repoUrl: upstream.repoUrl, defaultBranch: 'main', manifestPath: 'kortix.yaml', gitAuthToken: null };
  seed = upstream.tip();
  // On the upstream, outside Kortix: no Kortix process hears of this commit until it reads the upstream.
  upstream.push({ 'kortix.yaml': `${MANIFEST}  outsider:\n    prompt_file: agents/courier.md\n`, 'agents/courier.md': OUTSIDER_PROMPT }, 'declare outsider');
  await db.insert(accountModelPreferences).values({ accountId: w.accountId, scope: 'agent', scopeKey: 'outsider', projectId: w.projectId, model: PIN });
});

afterAll(async () => {
  if (w) await expireBaseTips(w.projectId);
  await w?.remove();
  upstream?.remove();
});

/** The saved summary and its tip proof name the seed commit, and a read serves that row: it does not declare `outsider`. */
async function staleHead(): Promise<void> {
  await buildConfigSummary(project, 'main', seed);
  // A newer proof is never replaced by an older one (`publishBaseTipProof`), and a check inside the interval reads it (`sharedBaseTip`).
  const at = new Date(Date.now() + 60_000);
  await db
    .insert(baseTipChecks)
    .values({ projectId: w.projectId, ref: 'main', tip: seed, checkedAt: at, provenAt: at })
    .onConflictDoUpdate({ target: [baseTipChecks.projectId, baseTipChecks.ref], set: { tip: seed, checkedAt: at, provenAt: at } });
  const served = await readServableConfigSummary(project, 'main');
  expect([served?.sourceCommit, served?.config.agents.map((a) => a.name)]).toEqual([seed, ['editor']]);
}

describe('a write by agent name while the saved config summary is older than the upstream', () => {
  test('DELETE model-defaults: a member-tier model writer keeps the pin of `outsider`, an agent IAM closes that only the upstream declares', async () => {
    await staleHead();
    const res = await w.send('WRITER', 'DELETE', '/model-defaults?scope=agent&agentName=outsider');
    expect([res.status, res.body]).toEqual([200, { ok: true, scope: 'agent', agentName: 'outsider' }]);
    expect((await w.jsonAs('OWNER', '/model-defaults')).body.agentDefaults).toEqual({ outsider: PIN });
  });

  test('PUT agents/outsider/config: a member-tier agent writer gets 404 agent_not_found with no prompt text, and the upstream gets no commit', async () => {
    await staleHead();
    const pushed = upstream.tip();
    const res = await w.send('WRITER', 'PUT', '/agents/outsider/config', { behavior: { prompt: 'Overwritten.\n' } });
    expect([res.status, res.body.code]).toEqual([404, 'agent_not_found']);
    expect(JSON.stringify(res.body)).not.toContain('Private');
    expect(upstream.tip()).toBe(pushed);
  });

  test("PUT agents/courier/config: a member-tier agent writer gets 404 File not found for a new agent whose prompt file is `outsider`'s, and the upstream gets no commit", async () => {
    await staleHead();
    const pushed = upstream.tip();
    const res = await w.send('WRITER', 'PUT', '/agents/courier/config', { behavior: { prompt: 'Overwritten.\n' } });
    expect([res.status, res.body]).toEqual([404, { error: 'File not found' }]);
    expect(upstream.tip()).toBe(pushed);
  });
});
