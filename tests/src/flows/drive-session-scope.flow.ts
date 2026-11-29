/**
 * Files (`/v1/drives`, what `kortix drive` calls) from a session that is not
 * its person's own private session. Maps to spec §10b (DRIVE-6). A scheduled
 * run of the agent `worker` reaches exactly the folders added to the agent,
 * at the level added; nothing of its person and no admin reach. The person's
 * own private session keeps the person's access. The local profile has no
 * drive storage: an authorized write answers 503 `drive_storage_unavailable`,
 * a refused one answers its refusal before storage is touched.
 */
import { randomUUID } from 'node:crypto';
import { flow } from '../core/flow';
import { openDb } from '../fixtures/agent-principals';
import { lockProjectFirst } from '../fixtures/token-binding-lock';

type Drive = { driveId: string; personalFolder: string | null; sharedWithMe: Array<{ path: string; access: string }> };

flow(
  'DRIVE-6',
  {
    domain: 'drives',
    requires: ['database'],
    timeoutMs: 120_000,
    routes: [
      'GET /v1/drives',
      'GET /v1/drives/:driveId/files/content',
      'PUT /v1/drives/:driveId/files/content',
      'PUT /v1/drives/:driveId/access',
      'POST /v1/accounts/tokens',
      'PATCH /v1/workspaces/:projectId/features',
    ],
  },
  async (ctx) => {
    const db = await openDb(ctx);
    const team = await ctx.fixtures.team();
    // A managed repository: its starter declares the agent `worker`.
    const project = await team.project({ managedGit: true });
    const owner = ctx.client.as(ctx.P.OWNER);
    const params = { projectId: project.id };
    const AGENT = 'worker';
    const FEEDBACK = '/Company/Customer feedback';
    const REPORTS = '/Company/Reports/Customer feedback';
    let driveId = '';
    let ownerFolder = '';
    const sessions: string[] = [];
    const tokens: string[] = [];

    /** A session of the agent started by OWNER, with a live sandbox and its own bound credential. */
    async function sessionToken(origin: 'schedule' | 'user') {
      const minted = (await owner.post('/v1/accounts/tokens', { name: `DRIVE-6 ${randomUUID().slice(0, 8)}` })).status(201).json<{ token_id: string; secret_key: string }>();
      tokens.push(minted.token_id);
      const sessionId = randomUUID();
      sessions.push(sessionId);
      await db.query(
        `INSERT INTO kortix.project_sessions (session_id, account_id, project_id, branch_name, agent_name, status, created_by, visibility, origin)
         VALUES ($1, $2, $3, $1, $5, 'running', $4, 'private', $6)`,
        [sessionId, team.id, project.id, ctx.P.OWNER.userId, AGENT, origin],
      );
      await db.query(
        `INSERT INTO kortix.session_sandboxes (sandbox_id, session_id, account_id, project_id, status) VALUES ($1::uuid, $1, $2, $3, 'active')`,
        [sessionId, team.id, project.id],
      );
      await db.query(lockProjectFirst(`UPDATE kortix.account_tokens SET account_id = $2, project_id = $3, session_id = $4 WHERE token_id = $1`), [
        minted.token_id,
        team.id,
        project.id,
        sessionId,
      ]);
      return ctx.client.withBearer(minted.secret_key, `SESSION_${origin.toUpperCase()}`);
    }

    try {
      await ctx.step('OWNER opens Files, turns shared_drives on and adds the agent to Customer feedback (read) and its report folder (write) → 200', async () => {
        const drive = (await owner.get('/v1/drives', { query: { projectId: project.id } })).status(200).json<{ drives: Drive[] }>().drives[0]!;
        driveId = drive.driveId;
        ownerFolder = drive.personalFolder!;
        (await owner.patch('/v1/workspaces/:projectId/features', { feature: 'shared_drives', enabled: true }, { params })).status(200);
        (await owner.put('/v1/drives/:driveId/access', { path: FEEDBACK, principalType: 'agent', principalId: AGENT, level: 'read' }, { params: { driveId } })).status(200);
        (await owner.put('/v1/drives/:driveId/access', { path: REPORTS, principalType: 'agent', principalId: AGENT, level: 'write' }, { params: { driveId } })).status(200);
      });

      const scheduled = await sessionToken('schedule');

      await ctx.step("the scheduled run lists Files → 200: the agent's two folders, at their levels, and no personal folder", async () => {
        const drive = (await scheduled.get('/v1/drives', { query: { projectId: project.id } })).status(200).json<{ drives: Drive[] }>().drives[0]!;
        if (drive.personalFolder !== null) throw new Error(`a scheduled run got a personal folder: ${drive.personalFolder}`);
        const want = [
          { path: FEEDBACK, access: 'read' },
          { path: REPORTS, access: 'write' },
        ];
        if (JSON.stringify(drive.sharedWithMe) !== JSON.stringify(want)) throw new Error(`sharedWithMe ${JSON.stringify(drive.sharedWithMe)}, want ${JSON.stringify(want)}`);
      });

      await ctx.step('it writes its report folder → passes authorization (200, or 503 drive_storage_unavailable without drive storage)', async () => {
        const r = await scheduled.put('/v1/drives/:driveId/files/content', '# Week 47\n', {
          params: { driveId },
          query: { path: `${REPORTS}/week-47.md` },
          headers: { 'content-type': 'application/octet-stream' },
          raw: true,
        });
        r.status([200, 503]);
        if (r.statusCode === 503) r.body().has('$.code', 'drive_storage_unavailable');
      });

      await ctx.step('a write into the read folder → 403 folder_read_only_for_agent, naming the share command', async () => {
        const r = await scheduled.put('/v1/drives/:driveId/files/content', 'x', {
          params: { driveId },
          query: { path: `${FEEDBACK}/notes.md` },
          headers: { 'content-type': 'application/octet-stream' },
          raw: true,
        });
        r.status(403).body().has('$.code', 'folder_read_only_for_agent');
        if (!r.json<{ message: string }>().message.includes(`--agent ${AGENT} --write`)) throw new Error(`message names no fix: ${r.text()}`);
      });

      await ctx.step("a folder not added to the agent, OWNER's own folder, and a path that does not exist → the same 404 folder_not_granted_to_agent", async () => {
        for (const path of ['/Company/Finance/q3.md', `${ownerFolder}/diary.md`, `/Nowhere-${randomUUID().slice(0, 6)}/x.md`]) {
          (await scheduled.get('/v1/drives/:driveId/files/content', { params: { driveId }, query: { path } })).status(404).body().has('$.code', 'folder_not_granted_to_agent');
        }
      });

      await ctx.step('the scheduled run cannot change sharing → 403 session_cannot_share', async () => {
        (await scheduled.put('/v1/drives/:driveId/access', { path: FEEDBACK, principalType: 'agent', principalId: AGENT, level: 'write' }, { params: { driveId } }))
          .status(403)
          .body()
          .has('$.code', 'session_cannot_share');
      });

      await ctx.step("OWNER's own private session keeps OWNER's access → 200 with OWNER's folder, and a folder not added to the agent passes authorization", async () => {
        const own = await sessionToken('user');
        const drive = (await own.get('/v1/drives', { query: { projectId: project.id } })).status(200).json<{ drives: Drive[] }>().drives[0]!;
        if (drive.personalFolder !== ownerFolder) throw new Error(`own session folder ${drive.personalFolder}, want ${ownerFolder}`);
        const r = await own.get('/v1/drives/:driveId/files/content', { params: { driveId }, query: { path: '/Company/Finance/q3.md' } });
        // OWNER is a project admin: authorized, so storage answers (404 for no file, 503 without storage).
        r.status([404, 503]);
        if (r.statusCode === 404 && r.json<{ code?: string }>().code === 'folder_not_granted_to_agent') throw new Error('the own session was scoped to the agent');
      });
    } finally {
      for (const id of tokens) await db.query('DELETE FROM kortix.account_tokens WHERE token_id = $1', [id]).catch(() => {});
      for (const id of sessions) {
        await db.query('DELETE FROM kortix.session_sandboxes WHERE sandbox_id = $1::uuid', [id]).catch(() => {});
        await db.query('DELETE FROM kortix.project_sessions WHERE session_id = $1', [id]).catch(() => {});
      }
      await db.end();
    }
  },
);
