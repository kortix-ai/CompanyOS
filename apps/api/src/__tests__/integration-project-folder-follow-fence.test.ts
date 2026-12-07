/**
 * Integration test (real Postgres, Platinum faked at `fetch`): what a box may
 * hold is decided by the newest mount pass and checked at every turn
 * (drives/service.ts; Config Volume Plan P6).
 *
 * - A pass whose lease another pass took over writes nothing more: its attach
 *   that was already on its way lands, its record write does not. The box is
 *   queued, and the next pass detaches the folder that no record names.
 * - A turn reads the level of `/Project` at every turn: after an access change
 *   whose follow has not run, the turn is refused while the box holds the
 *   folder read-write, and runs once the box is lowered.
 * - An access change records each box it lowers as pending before the pass
 *   runs (the sync routes fence it), and the pass clears it when it lands.
 * - The person's folders leave a box that resumed from memory: a running box
 *   unmounts them in its guest, also when Platinum no longer lists them. A
 *   stopped box cannot be asked: its record marks the guest, the wake sweeps
 *   the guest (`sweepStaleGuest`), and while the mark stays no turn runs.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import type { RecordedDriveMount } from '../drives/service';

const { roleAssignments, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { detachPersonalDrives, enforceDriveMounts, followAccessChange, followPendingMountPass, mountRevocationPending, reconcileSessionDrives, recordedDriveMounts, retryMountRevocations, sweepStaleGuest } =
  await import('../drives/service');
const { config } = await import('../config');
const { bindSessionTurnIdentity } = await import('../projects/lib/on-behalf-of');
const { setSessionSharing } = await import('../connectors/share');
const { cleanupFixtures, platinum } = await import('./helpers/config-import');
const { MERGER_ACTIONS, READER_ACTIONS, bindRole, customRole, expectLost, installFollowSuite, mountOf, person, projectRequests, recordedProject, runningBox, world } = await import(
  './helpers/project-folder-follow'
);

installFollowSuite('project-folder-follow-fence');
afterAll(cleanupFixtures);

type Box = Awaited<ReturnType<typeof runningBox>>;

/** Holds the next `method` request of the box's `/drives/project` at the fake Platinum: `reached` when it arrives, `release()` answers it. */
function holdRequest(box: Box, method: 'POST' | 'DELETE'): { reached: Promise<void>; release: () => void } {
  let arrived!: () => void;
  let answer!: () => void;
  const reached = new Promise<void>((resolve) => (arrived = resolve));
  const answered = new Promise<void>((resolve) => (answer = resolve));
  let holding = true;
  platinum.onSandboxRequest = async (m, path) => {
    if (!holding || m !== method || path !== box.mountRequest) return;
    holding = false;
    arrived();
    await answered;
  };
  return { reached, release: () => answer() };
}

async function boxMetadata(box: Box): Promise<Record<string, unknown>> {
  const [row] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, box.sessionId));
  return (row?.metadata ?? {}) as Record<string, unknown>;
}

const isPersonal = (m: RecordedDriveMount) => m.role === 'me' || !!m.viaPerson;
const outcome = (run: Promise<unknown>) => run.then(() => 'ran', (err: Error) => err.name);

/** A launcher with a custom merger role (the box holds `/drives/project` read-write) and a reader. */
async function mergerBox(label: string) {
  const w = await world(label);
  const launcher = await person(w, 'launcher');
  const merger = await bindRole(w, { type: 'user', id: launcher.userId }, await customRole(w, 'merger', MERGER_ACTIONS));
  const reader = await person(w, 'reader');
  await bindRole(w, { type: 'user', id: reader.userId }, await customRole(w, 'reader', READER_ACTIONS));
  const box = await runningBox(w, launcher);
  const turn = (who: { userId: string }) => bindSessionTurnIdentity({ accountId: w.accountId, sessionId: box.sessionId, prompterUserId: who.userId });
  return { w, launcher, merger, reader, box, turn };
}

describe('a pass that lost its lease', () => {
  test('its attach already on its way lands, its record write does not; the box is queued, and the next pass detaches the folder no record names', async () => {
    const { launcher, merger, reader, box, turn } = await mergerBox('fence-lease');
    expect(await turn(reader)).toBe(true);
    platinum.reset();
    // The launcher's turn raises the box: it takes the read-only folder out, then attaches it read-write.
    const attach = holdRequest(box, 'POST');
    const raising = turn(launcher);
    await attach.reached;
    expect(await recordedProject(box)).toBeNull();
    // The raise's renewal stalls past its lease, and the launcher loses the merger role meanwhile.
    await db.execute(sql`update kortix.session_sandboxes set metadata = jsonb_set(metadata, '{driveMountsLease,untilMs}', to_jsonb(floor(extract(epoch from now()) * 1000) - 1000)) where sandbox_id = ${box.sessionId}`);
    await db.delete(roleAssignments).where(eq(roleAssignments.assignmentId, merger));
    // Another pass takes the box over: at the level of now it holds no `/Project`.
    await enforceDriveMounts({ sandboxIds: [box.sessionId] });
    expect(await recordedProject(box)).toBeNull();
    // The raise's attach lands at Platinum; its record write finds the lease taken, and the box is queued.
    attach.release();
    await raising;
    expect(mountOf(box)).toMatchObject({ read_only: false, subdir: '/Project' });
    expect(await recordedProject(box)).toBeNull();
    expect(await mountRevocationPending(box.sessionId)).toBe(true);
    expect((await boxMetadata(box)).driveMountsLease).toBeUndefined();
    // The drive worker's pass detaches the folder Platinum holds and no record names.
    platinum.reset();
    await retryMountRevocations();
    expect(projectRequests(box)).toEqual([`DELETE ${box.mountRequest}`]);
    expect(mountOf(box)).toBeNull();
    expect(await recordedProject(box)).toBeNull();
    expect(await mountRevocationPending(box.sessionId)).toBe(false);
  });

  test("a share's pass that lost its lease during a detach makes no further provider call; the box is queued, and the share's next try takes the folder out", async () => {
    const w = await world('fence-lease-share');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const box = await runningBox(w, launcher);
    const me = `/v1/sandboxes/${box.ext}/volumes/${encodeURIComponent('/drives/me')}`;
    let arrived!: () => void;
    let answer!: () => void;
    const reached = new Promise<void>((resolve) => (arrived = resolve));
    const answered = new Promise<void>((resolve) => (answer = resolve));
    let holding = true;
    platinum.onSandboxRequest = async (method, path) => {
      if (!holding || method !== 'DELETE' || path !== me) return;
      holding = false;
      arrived();
      await answered;
    };
    const sharing = detachPersonalDrives(w.projectId, box.sessionId, () => setSessionSharing(box.sessionId, { mode: 'project' }));
    await reached;
    // The share's renewal stalls past its lease, and another pass takes the box over.
    await db.execute(sql`update kortix.session_sandboxes set metadata = jsonb_set(metadata, '{driveMountsLease,untilMs}', to_jsonb(floor(extract(epoch from now()) * 1000) - 1000)) where sandbox_id = ${box.sessionId}`);
    await enforceDriveMounts({ sandboxIds: [box.sessionId] });
    answer();
    expect(await sharing).toBeNull();
    // The pass that lost the lease unmounted nothing in the guest; the share's next try did, once.
    expect(platinum.requests.filter((r) => r === `DELETE ${me}`)).toHaveLength(2);
    expect(platinum.execs.filter((script) => script.includes('/drives/me') && script.includes('umount'))).toHaveLength(1);
    expect(recordedDriveMounts(await boxMetadata(box)).filter(isPersonal)).toEqual([]);
    expect(await mountRevocationPending(box.sessionId)).toBe(true);
  });
});

describe('a box that resumed from memory, whose folders Platinum no longer lists', () => {
  test('a folder its pass takes out is unmounted in the guest too', async () => {
    const { w, merger, box } = await mergerBox('fence-gone-guest');
    // A resume from memory: Platinum lists no folder, the guest kept them all.
    platinum.sandboxes.set(box.ext, new Map());
    platinum.reset();
    await db.delete(roleAssignments).where(eq(roleAssignments.assignmentId, merger));
    await followAccessChange({ projectId: w.projectId });
    expect(platinum.execs.filter((script) => script.includes('/drives/project') && script.includes('umount'))).toHaveLength(1);
    expect(await recordedProject(box)).toBeNull();
    expect(mountOf(box)).toBeNull();
  });
});

describe('the turn reads the level of /Project at every turn', () => {
  test('after an access change whose follow has not run, the turn is refused while the box holds the folder read-write, and runs once the box is lowered', async () => {
    const { w, merger, box } = await mergerBox('fence-turn');
    await db.delete(roleAssignments).where(eq(roleAssignments.assignmentId, merger));
    // No pending revocation: the change's follow has not run yet.
    expect(await mountRevocationPending(box.sessionId)).toBe(false);
    expect(await outcome(followPendingMountPass(box.sessionId))).toBe('ProjectFolderStayed');
    expect(mountOf(box)).toMatchObject({ read_only: false });
    await followAccessChange({ projectId: w.projectId });
    await expectLost(box);
    expect(await outcome(followPendingMountPass(box.sessionId))).toBe('ran');
  });

  test('an access change records each box it lowers as pending before the pass runs, and the pass clears it when it lands', async () => {
    const { w, merger, box } = await mergerBox('fence-marker');
    await db.delete(roleAssignments).where(eq(roleAssignments.assignmentId, merger));
    const detach = holdRequest(box, 'DELETE');
    const following = followAccessChange({ projectId: w.projectId });
    await detach.reached;
    expect(await mountRevocationPending(box.sessionId)).toBe(true);
    detach.release();
    await following;
    await expectLost(box);
    expect(await mountRevocationPending(box.sessionId)).toBe(false);
  });
});

describe("the person's folders leave a box that resumed from memory", () => {
  test('a running box: a folder Platinum no longer lists is unmounted in the guest before the share is written', async () => {
    const w = await world('fence-personal-running');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const box = await runningBox(w, launcher);
    // A resume from memory: Platinum ended the folder's mount at the stop, the guest kept it.
    expect(platinum.sandboxes.get(box.ext)?.delete('/drives/me')).toBe(true);
    platinum.reset();
    expect(await detachPersonalDrives(w.projectId, box.sessionId, () => setSessionSharing(box.sessionId, { mode: 'project' }))).toBeNull();
    expect(platinum.execs.filter((script) => script.includes('/drives/me') && script.includes('umount'))).toHaveLength(1);
    expect(recordedDriveMounts(await boxMetadata(box)).filter(isPersonal)).toEqual([]);
    expect((await boxMetadata(box)).driveGuestStale).toBeUndefined();
  });

  test('a running box whose guest refuses the unmount: the share is refused and the folder stays recorded', async () => {
    const w = await world('fence-personal-refused');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const box = await runningBox(w, launcher);
    platinum.refuseExec = (script) => script.includes('/drives/me');
    expect(await detachPersonalDrives(w.projectId, box.sessionId, () => setSessionSharing(box.sessionId, { mode: 'project' }))).toBe('personal_drive_detach_failed');
    expect(recordedDriveMounts(await boxMetadata(box)).filter(isPersonal)).toHaveLength(1);
  });

  test('a stopped box: its record marks the guest; the wake sweeps it, and while the mark stays no turn runs', async () => {
    const w = await world('fence-personal-stopped');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const box = await runningBox(w, launcher);
    // The box stops: Platinum ends its mounts.
    await db.update(sessionSandboxes).set({ status: 'stopped' }).where(eq(sessionSandboxes.sandboxId, box.sessionId));
    platinum.sandboxes.set(box.ext, new Map());
    platinum.reset();
    expect(await detachPersonalDrives(w.projectId, box.sessionId, () => setSessionSharing(box.sessionId, { mode: 'project' }))).toBeNull();
    const stopped = await boxMetadata(box);
    expect(recordedDriveMounts(stopped).filter(isPersonal)).toEqual([]);
    expect(stopped.driveGuestStale).toEqual(expect.any(String));
    // No exec reaches a stopped box.
    expect(platinum.execs).toEqual([]);
    // The wake, before the box is active: the guest refuses, so the mark stays and the box is queued.
    platinum.refuseExec = (script) => script.includes('mountinfo');
    await sweepStaleGuest({ sandboxId: box.sessionId, externalId: box.ext, provider: 'platinum', metadata: stopped });
    expect((await boxMetadata(box)).driveGuestStale).toBe(stopped.driveGuestStale);
    expect(await mountRevocationPending(box.sessionId)).toBe(true);
    await db.update(sessionSandboxes).set({ status: 'active' }).where(eq(sessionSandboxes.sandboxId, box.sessionId));
    expect(await outcome(followPendingMountPass(box.sessionId))).toBe('ProjectFolderStayed');
    // The guest lets go: the next turn's sweep lands, the box's pass attaches what it keeps, and the turn runs.
    platinum.refuseExec = null;
    expect(await outcome(followPendingMountPass(box.sessionId))).toBe('ran');
    expect((await boxMetadata(box)).driveGuestStale).toBeUndefined();
    expect(platinum.execs.filter((script) => script.includes('mountinfo')).length).toBeGreaterThanOrEqual(2);
    expect(mountOf(box)).toMatchObject({ read_only: false, subdir: '/Project' });
    expect(platinum.sandboxes.get(box.ext)?.has('/drives/me')).toBe(false);
  });

  /** A running box whose record lost the person's folder while it was stopped: its guest is marked. */
  async function markedBox(label: string): Promise<Box> {
    const w = await world(label);
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const box = await runningBox(w, launcher);
    await db.update(sessionSandboxes).set({ status: 'stopped' }).where(eq(sessionSandboxes.sandboxId, box.sessionId));
    platinum.sandboxes.set(box.ext, new Map());
    expect(await detachPersonalDrives(w.projectId, box.sessionId, () => setSessionSharing(box.sessionId, { mode: 'project' }))).toBeNull();
    await db.update(sessionSandboxes).set({ status: 'active' }).where(eq(sessionSandboxes.sandboxId, box.sessionId));
    expect((await boxMetadata(box)).driveGuestStale).toEqual(expect.any(String));
    platinum.reset();
    return box;
  }

  test("a resume's pass sweeps a marked guest before it attaches the folders the box keeps", async () => {
    const box = await markedBox('fence-reconcile-sweep');
    await reconcileSessionDrives(box.sessionId);
    const sweep = platinum.requests.indexOf(`POST /v1/sandboxes/${box.ext}/exec`);
    const attach = platinum.requests.indexOf(`POST ${box.mountRequest}`);
    expect(sweep).toBeGreaterThan(-1);
    expect(attach).toBeGreaterThan(sweep);
    expect(platinum.execs[0]).toContain('mountinfo');
    expect((await boxMetadata(box)).driveGuestStale).toBeUndefined();
  });

  test('with session mounts off, a turn on a marked box still sweeps its guest, then runs', async () => {
    const box = await markedBox('fence-mounts-off');
    const before = config.KORTIX_DRIVES_SESSION_MOUNT;
    config.KORTIX_DRIVES_SESSION_MOUNT = 'off';
    try {
      expect(await outcome(followPendingMountPass(box.sessionId))).toBe('ran');
    } finally {
      config.KORTIX_DRIVES_SESSION_MOUNT = before;
    }
    expect(platinum.execs.filter((script) => script.includes('mountinfo'))).toHaveLength(1);
    expect((await boxMetadata(box)).driveGuestStale).toBeUndefined();
  });
});
