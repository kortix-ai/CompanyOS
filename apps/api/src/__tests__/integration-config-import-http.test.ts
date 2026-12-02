/**
 * Integration test (the real HTTP route and Postgres, a local git repository,
 * Platinum faked at `fetch`): `POST /v1/admin/api/projects/:id/config-volume/import`
 * of Config Volume Plan P3.2.
 *
 * - A project member who is no platform operator gets 403 and nothing is written.
 * - An operator gets 200 with the import's answer, then `already_imported`.
 * - A refusal answers its status, its `code` and the paths it names.
 * - A tree over the route's bound (500 files) answers 413
 *   `config_import_use_script` before any Platinum call.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';

const { eq, sql } = await import('drizzle-orm');
const { accountMembers, platformUserRoles } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { insertIntoView } = await import('./helpers/compat-views');
const { findConfigVolume } = await import('../projects/config-volume');
const { cleanupFixtures, installFakePlatinum, platinum, removeFakePlatinum, workspace } = await import('./helpers/config-import');

const MEMBER = crypto.randomUUID();
const OPERATOR = crypto.randomUUID();
const minted: string[] = [];

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only config-import-http');
  await db.execute(sql`alter table kortix.account_tokens add column if not exists agent_grant jsonb`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists session_id text`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists service_account_id uuid`);
  await db.insert(platformUserRoles).values({ accountId: OPERATOR, role: 'admin' });
  installFakePlatinum();
});
afterAll(async () => {
  removeFakePlatinum();
  for (const tokenId of minted) await db.execute(sql`delete from kortix.account_tokens where token_id = ${tokenId}`);
  await db.delete(platformUserRoles).where(eq(platformUserRoles.accountId, OPERATOR));
});
afterEach(cleanupFixtures);

/** A workspace, and a token each for a member of its account and for an operator who is also a member. */
async function workspaceWithTokens(label: string, files: Record<string, string>, metadata?: Record<string, unknown>) {
  const ws = await workspace(label, files, metadata ? { metadata } : {});
  await insertIntoView(db, accountMembers, [
    { userId: MEMBER, accountId: ws.accountId, accountRole: 'member', isSuperAdmin: false },
    { userId: OPERATOR, accountId: ws.accountId, accountRole: 'member', isSuperAdmin: false },
  ]);
  const member = await createAccountToken({ accountId: ws.accountId, userId: MEMBER, name: 'config-import-member' });
  const operator = await createAccountToken({ accountId: ws.accountId, userId: OPERATOR, name: 'config-import-operator' });
  minted.push(member.tokenId, operator.tokenId);
  return { ...ws, member: member.secretKey, operator: operator.secretKey };
}

const post = (projectId: string, bearer: string) =>
  app.request(`/v1/admin/api/projects/${projectId}/config-volume/import`, { method: 'POST', headers: { Authorization: `Bearer ${bearer}` } });

const FILES = { 'kortix.yaml': 'kortix_version: 3\n', 'agents/a.md': 'A.\n', 'skills/s/SKILL.md': 'S.\n', 'README.md': '# Workspace\n' };

describe('POST /v1/admin/api/projects/:id/config-volume/import', () => {
  test('a member who is no operator gets 403; an operator gets 200, then already_imported', async () => {
    const { projectId, member, operator } = await workspaceWithTokens('config-import-http', FILES);
    platinum.reset();
    const denied = await post(projectId, member);
    expect(denied.status).toBe(403);
    expect(platinum.requests).toEqual([]);
    expect(await findConfigVolume(projectId)).toBeNull();

    const first = await post(projectId, operator);
    expect(first.status).toBe(200);
    const body = await first.json();
    expect(body).toMatchObject({ project_id: projectId, status: 'imported', files: 3, changed_files: 3, manifest_path: 'kortix.yaml', classes: { manifest: 1, convention: 2, reference: 0, closure: 0 } });
    expect(body.version_id).toBe((await findConfigVolume(projectId))!.head);

    platinum.reset();
    const again = await post(projectId, operator);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ status: 'already_imported', version_id: body.version_id, changed_files: 0 });
    expect(platinum.writes()).toEqual([]);
  });

  test('a refusal answers its status, code and paths', async () => {
    const { projectId, operator } = await workspaceWithTokens('config-import-http-refused', {
      'kortix.yaml': 'kortix_version: 3\nagents:\n  helper:\n    prompt_file: apps/site/helper.md\n',
      'apps/site/helper.md': 'You help.\n',
    });
    const res = await post(projectId, operator);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'config_import_content_conflict', paths: ['apps/site/helper.md'] });
  });

  test('a tree over 500 files answers 413 config_import_use_script before any Platinum call', async () => {
    const many = Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`agents/a-${i}.md`, `A ${i}.\n`]));
    const { projectId, operator } = await workspaceWithTokens('config-import-http-large', many);
    platinum.reset();
    const res = await post(projectId, operator);
    expect(res.status).toBe(413);
    const body = await res.json();
    expect(body.code).toBe('config_import_use_script');
    expect(body.error).toContain('src/scripts/config-volume-import.ts');
    expect(platinum.requests).toEqual([]);
  });
});
