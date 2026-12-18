import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import pg from 'pg';
import { reconcileReviewInbox } from './review-inbox-backfill';

const databaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)('review inbox source transactions', () => {
  const client = new pg.Client({ connectionString: databaseUrl });
  const account = crypto.randomUUID();
  const project = crypto.randomUUID();
  const user = crypto.randomUUID();
  const session = crypto.randomUUID();
  const gate = crypto.randomUUID();

  beforeAll(async () => {
    await client.connect();
  });
  afterAll(async () => {
    await client.end();
  });
  beforeEach(async () => {
    await client.query('BEGIN');
    await client.query("INSERT INTO kortix.accounts(account_id,name) VALUES ($1,'Inbox tests')", [account]);
    await client.query(
      `INSERT INTO kortix.projects(project_id,account_id,name,repo_url,metadata)
      VALUES ($1,$2,'Inbox tests','https://example.test/reviews.git','{"experimental":{"review_v2":true}}')`,
      [project, account],
    );
    await client.query(
      `INSERT INTO kortix.project_sessions(project_id,account_id,session_id,branch_name,agent_name,created_by)
      VALUES ($1,$2,$3,'test','editor',$4)`,
      [project, account, session, user],
    );
  });
  afterEach(async () => {
    await client.query('ROLLBACK');
  });

  async function read() {
    return (await client.query('SELECT * FROM kortix.review_inbox_items WHERE project_id=$1', [project])).rows;
  }

  async function reconcile(kind: string) {
    return (await client.query('SELECT kortix.project_review_source($1,$2,$3) AS changed', [kind, gate, project]))
      .rows[0].changed;
  }

  async function ask() {
    await client.query(
      `INSERT INTO kortix.session_pending_questions(id,project_id,account_id,session_id,request_id,questions)
      VALUES ($1,$2,$3,$4,'question-1',$5)`,
      [gate, project, account, session, JSON.stringify([{ question: 'Which\ncolor?', options: ['Blue'] }])],
    );
  }

  test('the flag is opt-in, reconciliation replays safely and canonical events share the source transaction', async () => {
    await client.query("UPDATE kortix.projects SET metadata='{}' WHERE project_id=$1", [project]);
    await ask();
    expect(await read()).toHaveLength(0);
    expect(await reconcile('question')).toBe(false);
    await client.query(
      `UPDATE kortix.projects SET metadata='{"experimental":{"review_v2":true}}' WHERE project_id=$1`,
      [project],
    );
    expect(await reconcile('question')).toBe(true);
    expect(await reconcile('question')).toBe(false);
    const [item] = await read();
    expect(item).toMatchObject({
      kind: 'question',
      phase: 'human_review',
      current_revision: 1,
      ask: 'Which color?',
      reviewer_id: user,
      source_key: gate,
      origin_agent: 'editor',
      main_visual: { type: 'capture', request_id: 'question-1' },
    });
    expect(item.main_visual.questions).toBeUndefined();
    await client.query('SAVEPOINT answer');
    await client.query(
      `UPDATE kortix.session_pending_questions SET answered_at=now(), answers='[["Blue"]]' WHERE id=$1`,
      [gate],
    );
    expect((await read())[0].outcome).toBe('answered');
    await client.query('ROLLBACK TO answer');
    expect((await read())[0].phase).toBe('human_review');
    await client.query(
      `UPDATE kortix.session_pending_questions SET questions='[{"question":"Which color?","options":["Red"]}]' WHERE id=$1`,
      [gate],
    );
    expect((await read())[0]).toMatchObject({ id: item.id, current_revision: 2 });
    expect((await client.query('SELECT 1 FROM kortix.review_events WHERE item_id=$1', [item.id])).rowCount).toBe(2);
    await client.query('DELETE FROM kortix.session_pending_questions WHERE id=$1', [gate]);
    expect(await read()).toHaveLength(0);
    expect((await client.query('SELECT 1 FROM kortix.review_artifacts WHERE item_id=$1', [item.id])).rowCount).toBe(0);
  });

  test('the dry run is read-only, a second apply is inert, and a decision taken while off is reconciled', async () => {
    const toggle = async (enabled: boolean) =>
      client.query(
        "UPDATE kortix.projects SET metadata=jsonb_build_object('experimental',jsonb_build_object('review_v2',$2::boolean)) WHERE project_id=$1",
        [project, enabled],
      );
    await toggle(false);
    await client.query(
      `INSERT INTO kortix.session_pending_questions(project_id,account_id,session_id,request_id,questions)
      SELECT $1,$2,$3,'ask-'||n,'[{"question":"Which one?"}]' FROM generate_series(1,101) n`,
      [project, account, session],
    );
    const reconcileAll = async (apply: boolean) =>
      (await reconcileReviewInbox(client, project, apply)).find((r) => r.kind === 'question');
    expect(await reconcileAll(false)).toMatchObject({ candidates: 101, missing: 101, changed: 0 });
    expect(await read()).toHaveLength(0);
    await expect(reconcileAll(true)).rejects.toThrow('Enable review_v2');
    await toggle(true);
    expect(await reconcileAll(true)).toMatchObject({ changed: 101 });
    expect(await reconcileAll(true)).toMatchObject({ missing: 0, changed: 0 });
    await toggle(false);
    await client.query(
      "UPDATE kortix.session_pending_questions SET answered_at=now() WHERE session_id=$1 AND request_id='ask-1'",
      [session],
    );
    await toggle(true);
    expect(await reconcileAll(true)).toMatchObject({ closed_at_source: 1, changed: 1 });
    expect((await read()).filter((item) => item.phase === 'dismissed')).toHaveLength(1);
  });

  test('only one active output per subject and no receipt may point to a different version', async () => {
    const insert = async () =>
      client.query(
        `INSERT INTO kortix.review_inbox_items
      (project_id,account_id,kind,source_key,subject_key,origin_agent,phase,ask,main_visual)
      VALUES ($1,$2,'output',gen_random_uuid()::text,'draft','editor','human_review','Check the draft','{"type":"image"}')
      ON CONFLICT DO NOTHING RETURNING id`,
        [project, account],
      );
    const id = (await insert()).rows[0].id;
    expect((await insert()).rowCount).toBe(0);
    await client.query("UPDATE kortix.review_inbox_items SET phase='done' WHERE id=$1", [id]);
    expect((await insert()).rowCount).toBe(1);
    await client.query("INSERT INTO kortix.review_revisions(item_id,revision,ask) VALUES ($1,1,'Check the draft')", [
      id,
    ]);
    await client.query(
      "INSERT INTO kortix.review_events(id,item_id,revision,event_type) VALUES ($1,$2,1,'submitted')",
      [gate, id],
    );
    const receipt = async (revision: number) =>
      client.query(
        `INSERT INTO kortix.review_idempotency
      (project_id,principal,key,hash,item_id,revision,event_id) VALUES ($1,'editor','draft-'||$2::text,'digest',$3,$2::integer,$4)
      ON CONFLICT DO NOTHING`,
        [project, revision, id, gate],
      );
    expect((await receipt(1)).rowCount).toBe(1);
    expect((await receipt(1)).rowCount).toBe(0);
    await expect(receipt(2)).rejects.toMatchObject({ code: '23503' });
  });

  test('a change tracks pin changes, excludes stale ratings, and never closes the source on inbox expiry', async () => {
    await client.query(
      `INSERT INTO kortix.change_requests(cr_id,project_id,account_id,origin_session_id,number,title,base_ref,head_ref,
      created_by,base_commit_sha,head_commit_sha,metadata,created_at)
      VALUES ($1,$2,$3,$4,1,'Draft','main','edit',$5,'base','head',
        '{"risk":{"head_sha":"head","base_sha":"advanced","level":"low","rules_version":4,"ready":true}}',now()-interval '9 days')`,
      [gate, project, account, session, user],
    );
    const [item] = await read();
    expect(item).toMatchObject({ kind: 'change_request', phase: 'expired', risk: 'low', current_revision: 1 });
    expect(item.main_visual).toMatchObject({ head: 'head', base: 'advanced', ready: true });
    const source = await client.query('SELECT status FROM kortix.change_requests WHERE cr_id=$1', [gate]);
    expect(source.rows[0].status).toBe('open');
    await client.query("UPDATE kortix.change_requests SET head_commit_sha='new' WHERE cr_id=$1", [gate]);
    expect((await read())[0]).toMatchObject({
      id: item.id,
      phase: 'human_review',
      current_revision: 2,
      risk: 'medium',
      main_visual: { head: 'new', base: 'base', ready: false },
    });
    await client.query("UPDATE kortix.change_requests SET status='merged',merged_by=$2 WHERE cr_id=$1", [gate, user]);
    expect((await read())[0]).toMatchObject({ phase: 'done', outcome: 'merged', current_revision: 2 });
    await client.query('DELETE FROM kortix.change_requests WHERE cr_id=$1', [gate]);
    expect(await read()).toHaveLength(0);
  });

  test('a wrapper cannot claim a tool permission, and the call arguments stay with its source', async () => {
    await client.query("UPDATE kortix.project_sessions SET origin='backend' WHERE session_id=$1", [session]);
    await client.query(
      `INSERT INTO kortix.session_pending_permissions(id,project_id,account_id,session_id,request_id,tool,permission,args_hash,args)
      VALUES ($1,$2,$3,$4,'test-tool','edit','write','digest','{"payload":"private-input"}')`,
      [gate, project, account, session],
    );
    const [item] = await read();
    expect(item).toMatchObject({ kind: 'permission', reviewer_id: null, requester_id: null, risk: 'high' });
    expect(JSON.stringify(item)).not.toContain('private-input');
    await client.query("UPDATE kortix.session_pending_permissions SET decision='reject',decided_at=now() WHERE id=$1", [
      gate,
    ]);
    expect((await read())[0]).toMatchObject({ phase: 'done', outcome: 'reject' });
  });

  test('connector audits never create a decision, approval and denial keep one record', async () => {
    await client.query(
      `INSERT INTO kortix.connector_calls(project_id,account_id,session_id,action_path,status)
      VALUES ($1,$2,$3,'read','ok')`,
      [project, account, session],
    );
    expect(await read()).toHaveLength(0);
    await client.query(
      `INSERT INTO kortix.connector_calls(execution_id,project_id,account_id,session_id,action_path,status,risk,result_summary)
      VALUES ($1,$2,$3,$4,'send','pending_approval','write','{"args_preview":{"payload":"private-input"}}')`,
      [gate, project, account, session],
    );
    const [item] = await read();
    expect(item).toMatchObject({ kind: 'connector', phase: 'human_review', reviewer_id: user });
    expect(JSON.stringify(item)).not.toContain('private-input');
    await client.query(
      "UPDATE kortix.connector_calls SET status='denied',resolved_at=now(),approved_by=$2 WHERE execution_id=$1",
      [gate, user],
    );
    expect((await read())[0]).toMatchObject({ id: item.id, phase: 'done', outcome: 'denied' });
    expect(await reconcile('connector')).toBe(false);
    await client.query('DELETE FROM kortix.connector_calls WHERE execution_id=$1', [gate]);
    expect(await read()).toHaveLength(0);
  });
});
