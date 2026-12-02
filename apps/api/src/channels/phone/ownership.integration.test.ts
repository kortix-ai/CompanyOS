// One workspace never acts on another workspace's number, against a real
// PostgreSQL: a webhook event counts only when the Telnyx account that holds
// the number or call signed it, and a call's audio stream joins only the call
// its token names. Telnyx is faked with generated Ed25519 keys.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { chatChannelBindings, chatInstalls, connectorConnections, connectors, phoneCalls } from '@kortix/db';
import { and, eq } from 'drizzle-orm';

const confirmed = Boolean(
  process.env.TEST_DATABASE_URL &&
    process.env.KORTIX_TEST_DB_CONFIRM === 'I_UNDERSTAND_THIS_DELETES_TEST_DATA' &&
    process.env.INTERNAL_KORTIX_ENV !== 'prod',
);
const withDb = confirmed ? describe : describe.skip;

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64');
  return { raw, sign: (ts: string, body: string) => sign(null, Buffer.from(`${ts}|${body}`), privateKey).toString('base64') };
}
const kortixKey = keyPair();
const ownKey = keyPair();

Object.assign(process.env, {
  KORTIX_URL: 'http://127.0.0.1:1',
  TELNYX_API_URL: 'http://127.0.0.1:1',
  TELNYX_API_KEY: 'KEY_phone_ownership_test',
  TELNYX_MESSAGING_PROFILE_ID: 'mp-kortix',
  TELNYX_CALL_CONTROL_APP_ID: 'cc-kortix',
  TELNYX_PUBLIC_KEY: kortixKey.raw,
});

const { db } = await import('../../shared/db');
const fixtures = await import('../../__tests__/helpers/integration-fixtures');
const { insertPhoneNumberAccount, reservePhoneNumber } = await import('./numbers');
const { phoneWebhookApp, registerPhoneWebhookRoutes } = await import('./routes');
const { encodeClientState } = await import('./calls');
const { phoneMediaWsHandlers } = await import('./media');
registerPhoneWebhookRoutes();

const KORTIX_NUMBER = '+14155550140';
const OWN_NUMBER = '+14155550150';
const seeded: Array<{ account_id: string; project_id: string }> = [];
let managed: { projectId: string; connectionId: string; callControlId: string };
let own: { projectId: string; connectionId: string };

async function addNumber(phoneNumber: string, ownAccount: Parameters<typeof insertPhoneNumberAccount>[0]['ownAccount']) {
  const project = await fixtures.seedProject(`phone-own-${crypto.randomUUID().slice(0, 6)}`);
  seeded.push(project);
  const [connector] = await db
    .insert(connectors)
    .values({ accountId: project.account_id, projectId: project.project_id, slug: 'kortix_phone', name: 'Phone', providerType: 'channel', config: { platform: 'phone' } })
    .returning({ connectorId: connectors.connectorId });
  await reservePhoneNumber({ projectId: project.project_id, phoneNumber, agentName: null });
  const account = await insertPhoneNumberAccount({
    accountId: project.account_id,
    projectId: project.project_id,
    connectorId: connector!.connectorId,
    ownerType: 'project',
    ownerId: null,
    phoneNumber,
    numberId: `num-${phoneNumber}`,
    country: 'US',
    numberType: 'local',
    agentName: null,
    ownAccount,
    createdByKortix: ownAccount === null,
    createdBy: null,
  });
  return { projectId: project.project_id, connectionId: account.connectionId };
}

/** POST an event to the webhook, signed with `key`; returns the status. */
async function deliver(key: ReturnType<typeof keyPair>, eventType: string, payload: Record<string, unknown>): Promise<number> {
  const body = JSON.stringify({ data: { event_type: eventType, occurred_at: new Date().toISOString(), payload } });
  const ts = String(Math.floor(Date.now() / 1000));
  const res = await phoneWebhookApp.request('/telnyx', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'telnyx-timestamp': ts, 'telnyx-signature-ed25519': key.sign(ts, body) },
    body,
  });
  return res.status;
}

const text = (from: string, to: string) => ({ id: `msg-${crypto.randomUUID()}`, from: { phone_number: from }, to: [{ phone_number: to }], text: 'hi', direction: 'inbound' });

beforeAll(async () => {
  if (!confirmed) return;
  const a = await addNumber(KORTIX_NUMBER, null);
  own = await addNumber(OWN_NUMBER, { apiKey: 'KEY_own', messagingProfileId: 'mp-own', callControlAppId: 'cc-own', publicKey: ownKey.raw });
  managed = { ...a, callControlId: `v3:cc-${crypto.randomUUID()}` };
  await db.insert(phoneCalls).values({
    projectId: managed.projectId,
    connectionId: managed.connectionId,
    number: KORTIX_NUMBER,
    counterpart: '+14155550199',
    direction: 'inbound',
    mode: 'agent',
    callControlId: managed.callControlId,
    status: 'answered',
  });
});

afterAll(async () => {
  if (!confirmed) return;
  for (const { project_id } of seeded) {
    await db.delete(phoneCalls).where(eq(phoneCalls.projectId, project_id));
    await db.delete(chatChannelBindings).where(and(eq(chatChannelBindings.platform, 'phone'), eq(chatChannelBindings.projectId, project_id)));
    await db.delete(chatInstalls).where(and(eq(chatInstalls.platform, 'phone'), eq(chatInstalls.projectId, project_id)));
    await db.delete(connectorConnections).where(eq(connectorConnections.projectId, project_id));
    await db.delete(connectors).where(eq(connectors.projectId, project_id));
  }
  await fixtures.removeSeeded(seeded);
});

withDb('a workspace with its own Telnyx key cannot act on another workspace\'s number', () => {
  test("a text to a Kortix number counts only when Kortix's account signed it", async () => {
    // The forger texts from its own number, so its own key is one the server knows.
    expect(await deliver(ownKey, 'message.received', text(OWN_NUMBER, KORTIX_NUMBER))).toBe(401);
    expect(await deliver(kortixKey, 'message.received', text('+14155550199', KORTIX_NUMBER))).not.toBe(401);
  });

  test("a text to an own-account number counts only when that account signed it", async () => {
    expect(await deliver(kortixKey, 'message.received', text('+14155550199', OWN_NUMBER))).toBe(401);
    expect(await deliver(ownKey, 'message.received', text('+14155550199', OWN_NUMBER))).not.toBe(401);
  });

  test("a call event about a Kortix number's call is refused when another account signed it", async () => {
    const state = encodeClientState({ p: managed.projectId, c: managed.connectionId, m: 'agent' });
    const forged = { call_control_id: managed.callControlId, client_state: state, digit: '1', from: OWN_NUMBER };
    expect(await deliver(ownKey, 'call.dtmf.received', forged)).toBe(401);
    expect(await deliver(ownKey, 'call.hangup', { call_control_id: managed.callControlId, from: OWN_NUMBER })).toBe(401);
    expect(await deliver(ownKey, 'call.initiated', { direction: 'incoming', to: KORTIX_NUMBER, from: OWN_NUMBER, call_control_id: 'v3:x' })).toBe(401);
    expect(await deliver(kortixKey, 'call.dtmf.received', forged)).not.toBe(401);
  });

  test("a stream whose token names one workspace cannot join another workspace's call", async () => {
    const closed: Array<number | undefined> = [];
    const ws = {
      data: { type: 'phone-media' as const, state: { p: own.projectId, c: own.connectionId, m: 'agent' as const } },
      send: () => undefined,
      close: (code?: number) => void closed.push(code),
    };
    phoneMediaWsHandlers.message(ws as never, JSON.stringify({ event: 'start', start: { call_control_id: managed.callControlId } }));
    for (let i = 0; i < 50 && !closed.length; i++) await new Promise((r) => setTimeout(r, 20));
    expect(closed).toEqual([1008]);
    expect((ws.data as { callControlId?: string }).callControlId).toBeUndefined();
  });
});
