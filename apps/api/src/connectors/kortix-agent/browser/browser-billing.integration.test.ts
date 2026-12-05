/**
 * Real-Postgres money contract for the Browser connector on a Kortix-managed
 * deployment (billing on): a Browser account's browser is paid for exactly like
 * a sandbox. Its compute window settles through the same meter at the same list
 * rate as a session sandbox of the same size (2 vCPU / 2 GB / 10 GB), into the
 * same wallet as a `compute_debit`; its managed-proxy bytes are debited through
 * the residential-proxy feed's charge path as a `proxy_debit`; and a workspace
 * whose wallet cannot pay is refused a new browser with the same `402` a session
 * start answers, before Platinum is asked for anything. Only Platinum is fake.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';

// Billing is a managed-deployment feature; config validates at import time.
Object.assign(process.env, {
  KORTIX_BILLING_INTERNAL_ENABLED: 'true',
  STRIPE_SECRET_KEY: 'sk_test_browser_billing',
  STRIPE_WEBHOOK_SECRET: 'whsec_browser_billing',
  KORTIX_URL: 'http://127.0.0.1:1',
  PLATINUM_API_KEY: 'pt_test_browser_billing',
  PLATINUM_API_URL: 'https://platinum.invalid',
});
process.env.API_KEY_SECRET ||= 'browser-billing-test-secret-0123456789abcdef';

const { browserAccountRuns, browserAccounts, connectorConnections, connectors, creditAccounts, creditLedger, sandboxComputeSessions } = await import('@kortix/db');
const { and, asc, eq, sql } = await import('drizzle-orm');
const { db } = await import('../../../shared/db');
const fixtures = await import('../../../__tests__/helpers/integration-fixtures');
const { invalidateAccountBilling } = await import('../../../billing/services/billing-cache');
const { checkBillingAdmission } = await import('../../../billing/services/billing-gate');
const { calculateComputeCost, endComputeSession, startComputeSession } = await import('../../../billing/services/compute-metering');
const { residentialProxyChargeDeps, syncResidentialProxyCharges } = await import('../../../billing/services/residential-proxy-charges');
const { kortixAgentMcpUrl } = await import('../host');
const { setPlatinumBrowsersFetchForTests } = await import('./platinum');
const { closeForCaller, openForCaller, startConnect } = await import('./accounts');
const { BROWSER_SPEC } = await import('./usage');

const USER = crypto.randomUUID();
const creates: Array<Record<string, unknown>> = [];
let n = 0;

setPlatinumBrowsersFetchForTests(async (url, init) => {
  const method = init?.method ?? 'GET';
  const path = new URL(url).pathname;
  const browserId = /^\/v1\/browsers\/(brw_[^/]+)/.exec(path)?.[1];
  if (method === 'POST' && path === '/v1/browsers') {
    n += 1;
    creates.push(JSON.parse(String(init?.body ?? '{}')));
    return Response.json({ id: `brw_bill${n}`, status: 'running', sandbox_id: `sbx_bill${n}`, cdp_url: `wss://cdp.invalid/brw_bill${n}` }, { status: 201 });
  }
  if (method === 'POST' && browserId && path.endsWith('/save-profile')) return Response.json({ cookie_count: 3, origins: ['https://www.example.com'] });
  if (method === 'GET' && browserId) return Response.json({ id: browserId, status: 'running', usage: { running_seconds: 600, residential_bytes: 52_428_800 } });
  if (method === 'DELETE' && browserId) return Response.json({ id: browserId, status: 'deleted' });
  if (method === 'GET' && path === '/v1/browsers') return Response.json({ rows: [] });
  return Response.json({ error: `unexpected ${method} ${path}` }, { status: 500 });
});

let project: import('../../../__tests__/helpers/integration-fixtures').SeededProject;
let sessionId: string;
let connectionId: string;
const BALANCE = 10;

async function balance(): Promise<number> {
  const [row] = await db.select({ balance: creditAccounts.balance }).from(creditAccounts).where(eq(creditAccounts.accountId, project.account_id));
  return Number(row!.balance);
}

async function debits(kind: 'compute_debit' | 'proxy_debit') {
  return db
    .select({ amount: creditLedger.amount, description: creditLedger.description })
    .from(creditLedger)
    .where(and(eq(creditLedger.accountId, project.account_id), sql`${creditLedger.metadata}->>'ledger_type' = ${kind}`))
    .orderBy(asc(creditLedger.createdAt));
}

/** Move a window's start back by `minutes`: the browser ran that long. */
async function ranFor(windowSandboxId: string, minutes: number) {
  const back = new Date(Date.now() - minutes * 60_000).toISOString();
  await db
    .update(sandboxComputeSessions)
    .set({ startedAt: back, lastBilledAt: back })
    .where(and(eq(sandboxComputeSessions.sandboxId, windowSandboxId), sql`${sandboxComputeSessions.endedAt} IS NULL`));
}

beforeAll(async () => {
  project = await fixtures.seedProject(`browser-billing-${crypto.randomUUID().slice(0, 8)}`, { metadata: { experimental: { browser_accounts: true } } });
  await db.insert(creditAccounts).values({ accountId: project.account_id, tier: 'free', balance: String(BALANCE), nonExpiringCredits: String(BALANCE) });
  sessionId = await fixtures.seedSession(project, USER);
  const connectorId = crypto.randomUUID();
  await db.insert(connectors).values({
    connectorId,
    accountId: project.account_id,
    projectId: project.project_id,
    slug: 'kortix-browser',
    name: 'Browser',
    providerType: 'mcp',
    config: { url: kortixAgentMcpUrl('browser'), auth: { type: 'bearer' } },
  });
  connectionId = crypto.randomUUID();
  await db.insert(connectorConnections).values({
    connectionId,
    accountId: project.account_id,
    projectId: project.project_id,
    connectorId,
    label: 'Billing (demo@example.test)',
    status: 'active',
    ownerType: 'project',
    isDefault: true,
  });
  await db.insert(browserAccounts).values({
    connectionId,
    accountId: project.account_id,
    projectId: project.project_id,
    connectorId,
    siteOrigin: 'https://www.example.com',
    startUrl: 'https://www.example.com/login',
    country: 'US',
    state: 'connected',
    platinumProfileId: 'bpf_billing',
  });
});

afterAll(async () => {
  setPlatinumBrowsersFetchForTests(null);
  await db.delete(sandboxComputeSessions).where(eq(sandboxComputeSessions.accountId, project.account_id));
  await db.delete(browserAccountRuns).where(eq(browserAccountRuns.accountId, project.account_id));
  await db.delete(browserAccounts).where(eq(browserAccounts.accountId, project.account_id));
  await db.delete(creditLedger).where(eq(creditLedger.accountId, project.account_id));
  await db.delete(creditAccounts).where(eq(creditAccounts.accountId, project.account_id));
  await fixtures.removeSeeded([project]);
});

test('a browser open for 10 minutes costs the workspace what a 2 vCPU / 2 GB / 10 GB sandbox costs for 10 minutes', async () => {
  const caller = { sessionId, userId: USER };
  await openForCaller({ projectId: project.project_id, connectionId, caller });
  const [run] = await db.select().from(browserAccountRuns).where(eq(browserAccountRuns.browserAccountId, sql`(select browser_account_id from kortix.browser_accounts where connection_id = ${connectionId})`));
  expect(run).toMatchObject({ purpose: 'agent', sessionId, platinumSandboxId: 'sbx_bill1' });
  await ranFor(run!.runId, 10);

  // A session sandbox of the same size, open for the same 10 minutes, on the same meter.
  const sandboxId = crypto.randomUUID();
  await startComputeSession({ sandboxId, accountId: project.account_id, sessionId, actorUserId: USER, provider: 'platinum', spec: BROWSER_SPEC, workloadType: 'session' });
  await ranFor(sandboxId, 10);

  const before = await balance();
  await closeForCaller({ projectId: project.project_id, connectionId, caller });
  await endComputeSession(sandboxId);

  const [browserWindow] = await db.select().from(sandboxComputeSessions).where(eq(sandboxComputeSessions.sandboxId, run!.runId));
  const [sandboxWindow] = await db.select().from(sandboxComputeSessions).where(eq(sandboxComputeSessions.sandboxId, sandboxId));
  expect(browserWindow).toMatchObject({ workloadType: 'browser', state: 'finalized', cpuCores: 2, memoryGb: 2, diskGb: 10 });
  const expected = calculateComputeCost(BROWSER_SPEC, 600);
  expect(expected).toBeGreaterThan(0);
  // Same rate for the same size: the browser's charge equals the sandbox's, within a second of wall clock.
  expect(Number(browserWindow!.costUsd)).toBeCloseTo(Number(sandboxWindow!.costUsd), 4);
  expect(Number(browserWindow!.costUsd)).toBeCloseTo(expected, 3);

  const computeDebits = await debits('compute_debit');
  expect(computeDebits).toHaveLength(2);
  const charged = computeDebits.reduce((sum, d) => sum + Math.abs(Number(d.amount)), 0);
  expect(before - (await balance())).toBeCloseTo(charged, 6);
  expect(charged).toBeCloseTo(Number(browserWindow!.costUsd) + Number(sandboxWindow!.costUsd), 6);
});

test('the browser\'s managed-proxy bytes are debited through the residential feed, labelled with the session', async () => {
  const before = await balance();
  const deps = {
    ...residentialProxyChargeDeps,
    feeds: () => [{ cursorKey: `test.browser-billing.${project.account_id}` }],
    page: async () => ({ events: [{ id: `evt_${crypto.randomUUID()}`, sandbox_id: 'sbx_bill1', quantity: 52_428_800, amount_micros: 425_000, cursor: 'c1' }], next_cursor: null }),
    readCursor: async () => null,
    writeCursor: async () => {},
  };
  expect(await syncResidentialProxyCharges(deps)).toEqual({ debited: 1, skipped: 0 });
  const proxy = await debits('proxy_debit');
  expect(proxy).toHaveLength(1);
  expect(Math.abs(Number(proxy[0]!.amount))).toBeCloseTo(0.425, 6);
  expect(proxy[0]!.description).toBe(`Residential proxy · ${sessionId} · 52.4 MB`);
  expect(before - (await balance())).toBeCloseTo(0.425, 6);
});

test('an empty wallet: a new browser is refused with the 402 a session start answers, before Platinum is asked', async () => {
  await db.update(creditAccounts).set({ balance: '0', nonExpiringCredits: '0', expiringCredits: '0' }).where(eq(creditAccounts.accountId, project.account_id));
  invalidateAccountBilling(project.account_id);
  const gate = await checkBillingAdmission(project.account_id);
  expect(gate.ok).toBe(false);
  const sessionAnswer = gate as Extract<typeof gate, { ok: false }>;
  const createsBefore = creates.length;

  const agent = await openForCaller({ projectId: project.project_id, connectionId, caller: { sessionId, userId: USER } }).catch((e) => e);
  expect(agent).toMatchObject({
    status: 402,
    code: sessionAnswer.reason,
    message: sessionAnswer.message,
    details: { balance: sessionAnswer.balance, billing_state: sessionAnswer.billingState, account_id: project.account_id },
  });
  const person = await startConnect({ projectId: project.project_id, connectionId, userId: USER }).catch((e) => e);
  expect(person).toMatchObject({ status: 402, code: sessionAnswer.reason, message: sessionAnswer.message });
  expect(creates.length).toBe(createsBefore);
  const [row] = await db.select().from(browserAccounts).where(eq(browserAccounts.connectionId, connectionId));
  expect(row).toMatchObject({ leaseHolder: null, platinumBrowserId: null });
});
