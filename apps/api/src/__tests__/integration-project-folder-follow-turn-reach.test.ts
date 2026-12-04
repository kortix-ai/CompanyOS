/**
 * Integration test (real Postgres, the real proxy turn path `forwardToSandbox`,
 * Platinum faked at `fetch`): a turn that a person other than the session's
 * creator starts marks the session (projects/lib/on-behalf-of.ts
 * `bindSessionTurnIdentity`, drives/session-reach.ts). The turn can leave code
 * and files in the box, so the box loses the creator's personal folder before
 * the prompt reaches it, and no later box of the session mounts it again.
 *
 * - Another member prompts the creator's private session: `/drives/me` leaves
 *   the box before the forward, the row carries the mark, and a resume plan
 *   names no personal folder.
 * - An account admin's turn: the same. The proxy gate is stubbed here; the
 *   real gate refuses a turn through oversight (integration-session-oversight-chat-only).
 * - Negative control: the creator's own turn sets no mark and the box keeps
 *   `/drives/me`.
 * - A session marked before, whose box still holds `/drives/me` and whose
 *   token already acts as the member: the member's turn drops it before the
 *   forward, though no token changes and no mark is set now.
 * - The folder does not leave the box (a synced box, a detach the provider
 *   refuses, another pass that holds the box's mount lease until the prompt's
 *   deadline): the turn is refused with 502 and never reaches the box. The
 *   box's mount pass is queued, or the follow of the new token user brings
 *   the box in line at once (a synced box). The drive worker's pass removes a
 *   folder that stayed; the retried turn then runs. The creator's own turns on a synced
 *   box run and queue nothing. The deadline runs on a fake clock.
 *
 * The box's transport (its ingress, its env push, its owner check) is stubbed;
 * the bind, the mark and the mount passes are real.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import * as realRequestContext from '../lib/request-context';
import * as realEnvSync from '../projects/lib/sandbox-env-sync';
import * as realTitle from '../projects/session-title-generate';
import * as realBackend from '../sandbox-proxy/backend';
import * as realOwnership from '../shared/preview-ownership';

/** The box the stubbed backend answers for (`loadSandbox`), set per turn. */
let record: realBackend.SandboxRecord | null = null;

mock.module('../lib/request-context', () => ({ ...realRequestContext, getTraceHeaders: () => ({}) }));
mock.module('../shared/preview-ownership', () => ({ ...realOwnership, canAccessPreviewSandbox: async () => true, canAccessSandboxSession: async () => true }));
mock.module('../projects/lib/sandbox-env-sync', () => ({ ...realEnvSync, syncSandboxEnvForPrompt: async () => {} }));
mock.module('../projects/session-title-generate', () => ({ ...realTitle, generateSessionTitleFromFirstPrompt: async () => {} }));
mock.module('../sandbox-proxy/backend', () => ({
  ...realBackend,
  loadSandbox: async () => record,
  routeSandboxIngress: () => ({ effectivePort: 8000 }),
  resolveSandboxIngress: async () => ({ url: 'http://box.invalid', headers: {} }),
  buildSandboxUpstreamHeaders: async () => ({}),
  invalidatePreviewLink: () => {},
  markSandboxUsed: () => {},
  markSandboxErrored: async () => {},
  wakeSandbox: async () => {},
}));
// Imported after the stubs above: its graph evaluates the proxy's turn path.
const realSessionOpen = await import('../projects/session-open');
mock.module('../projects/session-open', () => ({ ...realSessionOpen, resumeStoppedSandboxByExternalId: async () => true }));

const { eq, sql } = await import('drizzle-orm');
const { accountTokens, driveMountRevocations, projectSessions, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { DRIVE_MOUNTS_METADATA_KEY, recordedDriveMounts, retryMountRevocations, sessionFilesScopeFor, sessionVolumeMounts } = await import('../drives/service');
const { forwardToSandbox } = await import('../sandbox-proxy/routes/preview');
const { __resetPromptDedupe } = await import('../sandbox-proxy/prompt-dedupe');
const { cleanupFixtures, platinum } = await import('./helpers/config-import');
const { installFollowSuite, person, runningBox, startSession } = await import('./helpers/project-folder-follow');
const { remintWorld } = await import('./helpers/project-folder-follow-remint');

installFollowSuite('project-folder-follow-turn-reach');

/** The forward of a prompt, as the ordered log records it. */
const FORWARD = 'FORWARD prompt';
const ME = encodeURIComponent('/drives/me');
let platinumFetch: typeof fetch;
const boxFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (url.hostname !== 'box.invalid') return platinumFetch(input, init);
  if (url.pathname.endsWith('/prompt_async')) platinum.requests.push(FORWARD);
  return Response.json({ ok: true });
}) as typeof fetch;

beforeAll(() => {
  // After the fake Platinum (installFollowSuite): the box's own requests never reach it.
  platinumFetch = globalThis.fetch;
  globalThis.fetch = boxFetch;
});
afterAll(async () => {
  if (globalThis.fetch === boxFetch) globalThis.fetch = platinumFetch;
  await cleanupFixtures();
  mock.restore();
});
beforeEach(() => __resetPromptDedupe());

type World = Awaited<ReturnType<typeof remintWorld>>;
type Box = Awaited<ReturnType<typeof runningBox>>;
type Person = Awaited<ReturnType<typeof person>>;

let seq = 0;
/** A turn of `prompter` through the proxy, as a person starts one (a JWT or a personal token: `bindTurnIdentity`). */
function prompt(w: World, box: Pick<Box, 'sessionId' | 'ext'>, prompter: Person, provider = 'platinum'): Promise<Response> {
  record = { sandboxId: box.sessionId, externalId: box.ext, sessionId: box.sessionId, agentName: 'helper', projectId: w.projectId, accountId: w.accountId, provider, status: 'active', baseUrl: '', serviceKey: 'svc-key' };
  seq += 1;
  return forwardToSandbox(
    box.ext,
    8000,
    { kind: 'principal', userId: prompter.userId, callerSessionId: null, boundCredentialSessionId: null, sandboxAuthored: false, bindTurnIdentity: true },
    'POST',
    '/session/ses_1/prompt_async',
    '',
    new Headers({ 'content-type': 'application/json', 'idempotency-key': `turn-${seq}-${crypto.randomUUID()}` }),
    new TextEncoder().encode(JSON.stringify({ parts: [{ type: 'text', text: `turn ${seq}` }] })).buffer as ArrayBuffer,
    'http://localhost:3000',
  );
}

async function markOf(sessionId: string): Promise<Date | null> {
  const [row] = await db.select({ at: projectSessions.reachedByOthersAt }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
  return row?.at ?? null;
}

async function plansPersonalFolder(w: World, launcher: Person, sessionId: string): Promise<boolean> {
  const plan = await sessionVolumeMounts({ accountId: w.accountId, projectId: w.projectId, sessionId, bootingUserId: launcher.userId, agentName: 'helper' });
  return !!plan?.mounts.some((m) => m.role === 'me' || m.viaPerson);
}

/** The creator's private session with a running box that holds `/drives/me`, and the creator's own first turn. */
async function creatorBox(label: string) {
  const w = await remintWorld(label);
  const launcher = await person(w, 'launcher', { projectRole: 'manager' });
  const box = await runningBox(w, launcher);
  expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(true);
  expect((await prompt(w, box, launcher)).status).toBe(200);
  expect(await markOf(box.sessionId)).toBeNull();
  platinum.reset();
  return { w, launcher, box };
}

/** The turn marked the session, `/drives/me` left the box before the prompt reached it, and no resume plan names it. */
async function expectMarkedBeforeForward(w: World, launcher: Person, box: Box): Promise<void> {
  expect(await markOf(box.sessionId)).toBeInstanceOf(Date);
  const forward = platinum.requests.indexOf(FORWARD);
  const drop = platinum.requests.findIndex((r) => r.startsWith('DELETE ') && r.endsWith(`/volumes/${ME}`));
  expect(forward).toBeGreaterThan(-1);
  expect(drop).toBeGreaterThan(-1);
  expect(drop).toBeLessThan(forward);
  expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
  expect(await plansPersonalFolder(w, launcher, box.sessionId)).toBe(false);
  expect((await sessionFilesScopeFor(box.sessionId, launcher.userId))?.scope).toBe('session');
}

describe("a turn by a person other than the creator marks the session before the prompt reaches its box", () => {
  test("another member prompts the creator's private session: /drives/me leaves the box before the forward, and the creator's next box mounts none", async () => {
    const { w, launcher, box } = await creatorBox('turn-reach-member');
    const member = await person(w, 'member', { projectRole: 'member' });
    expect((await prompt(w, box, member)).status).toBe(200);
    await expectMarkedBeforeForward(w, launcher, box);
    // The creator's own turn after it: the mark stays, the folder does not come back.
    platinum.reset();
    expect((await prompt(w, box, launcher)).status).toBe(200);
    expect(await markOf(box.sessionId)).toBeInstanceOf(Date);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
    expect(await plansPersonalFolder(w, launcher, box.sessionId)).toBe(false);
  });

  test("an account admin's turn past the stubbed gate: the same", async () => {
    const { w, launcher, box } = await creatorBox('turn-reach-admin');
    const admin = await person(w, 'admin', { accountRole: 'admin' });
    expect((await prompt(w, box, admin)).status).toBe(200);
    await expectMarkedBeforeForward(w, launcher, box);
  });

  test("negative control: the creator's own turns set no mark, and the box keeps /drives/me", async () => {
    const { w, launcher, box } = await creatorBox('turn-reach-own');
    expect((await prompt(w, box, launcher)).status).toBe(200);
    expect(await markOf(box.sessionId)).toBeNull();
    expect(platinum.requests.filter((r) => r.endsWith(`/volumes/${ME}`))).toEqual([]);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(true);
    expect(await plansPersonalFolder(w, launcher, box.sessionId)).toBe(true);
  });
});

describe('a session marked before: the next turn of another person drops the folder the box still holds', () => {
  test("no token changes and no mark is set now: /drives/me leaves the box before the forward", async () => {
    const { w, launcher, box } = await creatorBox('turn-reach-marked');
    const member = await person(w, 'member', { projectRole: 'member' });
    // An earlier turn of the member left the token acting as them and marked the session; the folder stayed.
    await db.update(accountTokens).set({ userId: member.userId, onBehalfOfUserId: null }).where(eq(accountTokens.tokenId, box.tokenId));
    await db.update(projectSessions).set({ reachedByOthersAt: new Date() }).where(eq(projectSessions.sessionId, box.sessionId));
    expect((await prompt(w, box, member)).status).toBe(200);
    await expectMarkedBeforeForward(w, launcher, box);
  });
});

/** The box's pending mount pass: when it is due, or null when none is queued. */
async function queuedPass(sandboxId: string): Promise<Date | null> {
  const [row] = await db.select({ notBefore: driveMountRevocations.notBefore }).from(driveMountRevocations).where(eq(driveMountRevocations.sandboxId, sandboxId));
  return row?.notBefore ?? null;
}

/** The turn was refused before its box: 502, and no forward. */
async function expectRefused(res: Response): Promise<void> {
  expect(res.status).toBe(502);
  expect(await res.json()).toMatchObject({ error: 'could not bind the session to the person starting this turn' });
  expect(platinum.requests).not.toContain(FORWARD);
}

/** The creator's private session with a running box off Platinum whose daemon syncs its recorded folders (drives/sync.ts `isDriveSyncBox`). */
async function syncedBox(label: string) {
  const w = await remintWorld(label);
  const launcher = await person(w, 'launcher', { projectRole: 'manager' });
  const { sessionId } = await startSession(w, launcher);
  const plan = (await sessionVolumeMounts({ accountId: w.accountId, projectId: w.projectId, sessionId, bootingUserId: launcher.userId, agentName: 'helper' }))!;
  const ext = `sbx-sync-${sessionId.slice(0, 8)}`;
  await db.insert(sessionSandboxes).values({
    sandboxId: sessionId, sessionId, accountId: w.accountId, projectId: w.projectId, provider: 'daytona', externalId: ext, status: 'active',
    metadata: { [DRIVE_MOUNTS_METADATA_KEY]: plan.mounts, driveSync: true },
  });
  expect(await recordsPersonal(sessionId)).toBe(true);
  return { w, launcher, box: { sessionId, ext } };
}

async function recordsPersonal(sessionId: string): Promise<boolean> {
  const [row] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, sessionId));
  return recordedDriveMounts(row?.metadata).some((m) => m.role === 'me' || m.viaPerson);
}

describe("the creator's folder does not leave the box: another person's turn is refused, and runs once the folder is gone", () => {
  test("a synced box: the creator's turns run and queue nothing; a member's turn answers 502, and the box's follow of the member (the token changed) takes the folder out of the record; the retried turn runs", async () => {
    const { w, launcher, box } = await syncedBox('turn-refused-synced');
    platinum.reset();
    expect((await prompt(w, box, launcher, 'daytona')).status).toBe(200);
    expect(platinum.requests).toContain(FORWARD);
    expect(await queuedPass(box.sessionId)).toBeNull();
    expect(await recordsPersonal(box.sessionId)).toBe(true);
    const member = await person(w, 'member', { projectRole: 'member' });
    platinum.reset();
    await expectRefused(await prompt(w, box, member, 'daytona'));
    // The drop answered false (a synced box cannot confirm its copy left); the pass that follows the member's token rewrote the record.
    expect(await recordsPersonal(box.sessionId)).toBe(false);
    expect(await queuedPass(box.sessionId)).toBeNull();
    platinum.reset();
    expect((await prompt(w, box, member, 'daytona')).status).toBe(200);
    expect(platinum.requests).toContain(FORWARD);
  });

  test("a detach the provider refuses: 502, the folder stays and the box's mount pass is queued; the drive worker's pass detaches it; the retried turn runs", async () => {
    const { w, box } = await creatorBox('turn-refused-detach');
    const member = await person(w, 'member', { projectRole: 'member' });
    platinum.onSandboxRequest = async (method, path) => {
      if (method === 'DELETE' && path.endsWith(`/volumes/${ME}`)) throw new Error('storage refused the detach');
    };
    let refused: Response;
    try {
      refused = await prompt(w, box, member);
    } finally {
      platinum.onSandboxRequest = null;
    }
    await expectRefused(refused);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(true);
    // Queued: the follow's own pass failed on the same detach, so the drive worker retries it after its backoff.
    expect(await queuedPass(box.sessionId)).toBeInstanceOf(Date);
    await db.execute(sql`update kortix.drive_mount_revocations set not_before = now() where sandbox_id = ${box.sessionId}::uuid`);
    await retryMountRevocations();
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
    platinum.reset();
    expect((await prompt(w, box, member)).status).toBe(200);
    expect(platinum.requests).toContain(FORWARD);
  });

  test("another pass holds the box's mount lease past the prompt's deadline (fake clock): 502 at the deadline, not after the lease", async () => {
    const { w, box } = await creatorBox('turn-refused-deadline');
    const member = await person(w, 'member', { projectRole: 'member' });
    // A holder that died: its lease runs out 60 s from now on the database's clock, which the fake clock does not move.
    await db.execute(sql`update kortix.session_sandboxes set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('driveMountsLease', jsonb_build_object('id', 'holder-that-died', 'untilMs', floor(extract(epoch from now()) * 1000) + 60000)) where sandbox_id = ${box.sessionId}`);
    const start = Date.now();
    setSystemTime(new Date(start));
    let waited = 0;
    // Every wait of the lease poll moves the fake clock instead of sleeping.
    const sleep = spyOn(Bun, 'sleep').mockImplementation(async (ms: number | Date) => {
      const step = typeof ms === 'number' ? ms : ms.getTime() - Date.now();
      waited += step;
      setSystemTime(new Date(Date.now() + step));
    });
    let refused: Response;
    try {
      refused = await prompt(w, box, member);
    } finally {
      sleep.mockRestore();
      setSystemTime();
    }
    await expectRefused(refused);
    const due = await queuedPass(box.sessionId);
    expect(due).toBeInstanceOf(Date);
    expect(due!.getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
    // It waited the prompt's budget (10 s), not the 60 s lease.
    expect(waited).toBeGreaterThanOrEqual(10_000);
    expect(waited).toBeLessThan(11_000);
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(true);
  }, 15_000);
});
