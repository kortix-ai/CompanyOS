/**
 * The preview ports people opened, shared by every API replica through
 * PostgreSQL (sandbox-proxy/preview-ports-in-use.ts): what the self-host
 * on-demand TLS gate reads, and the caps on new ports.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { previewPortOpens } from '@kortix/db';
import { eq } from 'drizzle-orm';

const { db } = await import('../shared/db');
const { listOpenedPreviewPorts, notePreviewPortInUse, NEW_PREVIEW_PORTS_PER_WEEK } = await import('./preview-ports-in-use');

const DAY = 24 * 60 * 60 * 1000;
const T0 = new Date('2026-12-05T00:00:00Z');
const at = (days: number) => new Date(T0.getTime() + days * DAY);

beforeEach(async () => {
  await db.delete(previewPortOpens);
});

describe('opened preview ports, shared by every replica', () => {
  test('an opened port is in the list every replica reads, for 90 days after its last open', async () => {
    expect(await notePreviewPortInUse('sbx-shared', 5173, 'user:member-1', at(0))).toBe(true);
    expect(await listOpenedPreviewPorts(at(89))).toContain('sbx-shared:5173');
    expect(await listOpenedPreviewPorts(at(90))).not.toContain('sbx-shared:5173');
  });

  test('one sandbox, and one member or account, add at most 8 new ports in 7 days; reopening a port is free', async () => {
    expect(NEW_PREVIEW_PORTS_PER_WEEK).toBe(8);
    for (let port = 3000; port < 3008; port++) expect(await notePreviewPortInUse('sbx-busy', port, `user:member-${port}`, at(0))).toBe(true);
    expect(await notePreviewPortInUse('sbx-busy', 3008, 'user:member-new', at(6))).toBe(false);
    expect(await listOpenedPreviewPorts(at(6))).not.toContain('sbx-busy:3008');
    expect(await notePreviewPortInUse('sbx-busy', 3000, 'user:member-3000', at(6))).toBe(true);
    expect(await notePreviewPortInUse('sbx-busy', 3008, 'user:member-new', at(7))).toBe(true);

    for (let i = 0; i < 8; i++) expect(await notePreviewPortInUse(`sbx-many-${i}`, 3000, 'user:member-wide', at(0))).toBe(true);
    expect(await notePreviewPortInUse('sbx-many-8', 3000, 'user:member-wide', at(0))).toBe(false);
    expect(await notePreviewPortInUse('sbx-many-8', 3000, 'account:acct-share', at(0))).toBe(true);
  });

  test('opens sent at once never pass the cap', async () => {
    const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => notePreviewPortInUse(`sbx-race-${i}`, 3000, 'user:member-race', at(0))));
    expect(answers.filter(Boolean)).toHaveLength(8);
    expect(await db.select().from(previewPortOpens).where(eq(previewPortOpens.opener, 'user:member-race'))).toHaveLength(8);
  });

  test('a port reopened within a day costs no write', async () => {
    await notePreviewPortInUse('sbx-quiet', 8080, 'user:member-1', at(0));
    await notePreviewPortInUse('sbx-quiet', 8080, 'user:member-1', new Date(at(0).getTime() + 60 * 60 * 1000));
    const [row] = await db.select().from(previewPortOpens).where(eq(previewPortOpens.sandboxLabel, 'sbx-quiet'));
    expect(row!.lastOpenedAt.toISOString()).toBe(at(0).toISOString());
    await notePreviewPortInUse('sbx-quiet', 8080, 'user:member-1', at(2));
    const [later] = await db.select().from(previewPortOpens).where(eq(previewPortOpens.sandboxLabel, 'sbx-quiet'));
    expect(later!.lastOpenedAt.toISOString()).toBe(at(2).toISOString());
  });
});
