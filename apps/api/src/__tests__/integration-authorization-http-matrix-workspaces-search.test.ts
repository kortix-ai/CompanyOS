import { afterAll, expect } from 'bun:test';
import { sql } from 'drizzle-orm';
import { driveIndexEntries } from '@kortix/db';
import { ensureProjectDrive, setFolderGrant } from '../drives/service';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';

const upstream = createLocalGitUpstream('workspace-auth-search', { 'kortix.yaml': 'kortix_version: 3\nagents: {}\n' });
afterAll(() => upstream.remove());
const otherPeople: string[] = [];
afterAll(async () => { for (const id of otherPeople) await db.execute(sql`delete from auth.users where id = ${id}::uuid`); });

registerAuthorizationMatrix('workspaces-search', {
  'workspaces.search': async cell => {
    // Real index rows and folder grants, no volume allocation or provider read.
    const drive = await ensureProjectDrive(cell.accountId, cell.projectId);
    await setFolderGrant({ drive, path: '/Users/matrix', principal: { type: 'user', id: cell.userId }, level: 'manage', grantedBy: null, source: 'system' });
    await db.insert(driveIndexEntries).values([
      { driveId: drive.driveId, path: '/Users/matrix/needle.txt', name: 'needle.txt', kind: 'file', body: 'Local needle fixture', size: 20 },
      { driveId: drive.driveId, path: '/Users/other/needle-secret.txt', name: 'needle-secret.txt', kind: 'file', body: 'Other private needle', size: 20 },
    ]);
    // The other private folder exists as a protected root with a different owner.
    const other = crypto.randomUUID();
    otherPeople.push(other);
    await db.execute(sql`insert into auth.users (id, email) values (${other}::uuid, ${`${other}@example.test`})`);
    await setFolderGrant({ drive, path: '/Users/other', principal: { type: 'user', id: other }, level: 'manage', grantedBy: null, source: 'system' });
    const response = await cell.request('workspaces.search', { query: { q: 'needle' } });
    const readable = cell.role !== 'none' || cell.caller === 'service-account';
    const seesOwn = readable && cell.caller !== 'cron';
    const expected = { hits: seesOwn ? [expect.objectContaining({ path: '/Users/matrix/needle.txt', name: 'needle.txt', kind: 'file', size: 20 })] : [], next_cursor: null };
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation: 'workspaces.search' });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, 'workspaces.search');
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' } : { state: 'ok', outcome: { upstream_status: 200 } });
        if (cell.decision === 'approve') {
          const person = await cell.request('workspaces.search', { query: { q: 'needle' }, credential: cell.person });
          expect(person.status).toBe(200);
          expect(await person.json()).toMatchObject({ hits: [expect.objectContaining({ path: '/Users/matrix/needle.txt' })], next_cursor: null });
        }
      }
    } else if (cell.caller === 'service-account') {
      // A standalone service account has no personal Files identity; it must
      // not inherit the creator's personal folder from the fixture.
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ message: 'principal_id is not a known user' });
    } else {
      expect(response.status).toBe(readable ? 200 : 403);
      if (readable) expect(await response.json()).toMatchObject(expected);
    }
    // The seeded drive never held a remote volume.
    expect(drive.platinumVolumeId).toBeNull();
  },
}, { repoUrl: upstream.repoUrl });
