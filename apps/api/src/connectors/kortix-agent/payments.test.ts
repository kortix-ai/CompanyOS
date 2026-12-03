import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { isSecretKey } from '../args-preview';
import { setCallerManagesAgentsForTests, setCallerSessionLookupForTests } from './caller';
import { KORTIX_CALLER_SESSION_HEADER, KORTIX_CALLER_USER_HEADER, kortixAgentMcpUrl, reservedKortixAgentSlugRefusal } from './host';
import { cardBrand, luhnValid } from './payments';
import { dispatchKortixAgentMcp, setKortixAgentClockForTests, setKortixAgentFlagForTests } from './server';
import { type AccountState, encodeAccountState, setAccountStateStoreForTests } from './state';

const PROJECT = '4f2a9c1e-1111-4222-8333-944445555666';
// Synthetic network test cards, never real accounts.
const VISA = '4242 4242 4242 4242';
const AMEX = '378282246310005';
let stored: AccountState | null = null;
const SESSIONS: Record<string, { agentName: string; createdBy: string | null }> = {
  'sess-buyer': { agentName: 'buyer', createdBy: 'user-a' },
  'sess-other': { agentName: 'support', createdBy: 'user-a' },
};
let caller: { session: string | null; user: string | null } = { session: null, user: 'user-a' };
let flagOn = true;
const NOW = Date.UTC(2026, 11, 15, 12);

beforeAll(() => {
  setAccountStateStoreForTests(async <D,>(state: AccountState<D>, mutate: (d: D) => D) => {
    const base = (stored?.connectionId === state.connectionId ? stored : state) as AccountState<D>;
    const next = { ...base, data: mutate(base.data) };
    stored = next as AccountState;
    return next;
  });
  setCallerSessionLookupForTests(async (projectId, sessionId) => (projectId === PROJECT ? SESSIONS[sessionId] ?? null : null));
  // user-a administers connectors in this workspace; user-b does not.
  setCallerManagesAgentsForTests(async (projectId, userId) => projectId === PROJECT && userId === 'user-a');
  setKortixAgentFlagForTests(async (projectId, key) => projectId === PROJECT && key === 'agent_payments' && flagOn);
  setKortixAgentClockForTests(() => NOW);
});
beforeEach(() => {
  caller = { session: null, user: 'user-a' };
  flagOn = true;
  stored = null;
});
afterAll(() => {
  setCallerManagesAgentsForTests(null);
  setAccountStateStoreForTests(null);
  setKortixAgentClockForTests(null);
  setKortixAgentFlagForTests(null);
  setCallerSessionLookupForTests(null);
});

const token = () =>
  encodeAccountState(
    stored ?? {
      projectId: PROJECT,
      connectorId: '0f0e0d0c-0000-4000-8000-000000000001',
      connectionId: '0f0e0d0c-0000-4000-8000-000000000002',
      service: 'payments',
      data: {},
    },
  );

let nextId = 1;
async function rpc(method: string, params: Record<string, unknown> = {}) {
  const res = await dispatchKortixAgentMcp(
    new Request(kortixAgentMcpUrl('payments'), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token()}`,
        ...(caller.session ? { [KORTIX_CALLER_SESSION_HEADER]: caller.session } : {}),
        ...(caller.user ? { [KORTIX_CALLER_USER_HEADER]: caller.user } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
    }),
  );
  return { status: res.status, body: (await res.json()) as any };
}
async function call(name: string, args: Record<string, unknown> = {}) {
  const r = await rpc('tools/call', { name, arguments: args });
  const result = r.body.result as { structuredContent?: any; isError?: boolean; content: Array<{ text: string }> };
  return { ok: !result.isError, data: result.structuredContent, error: result.isError ? result.content[0]!.text : null };
}
const asPerson = (user = 'user-a') => (caller = { session: null, user });
const asAgent = (session = 'sess-buyer') => (caller = { session, user: 'user-a' });

const NOTE = 'For domains and API credits only. Up to $50 a purchase; ask in #ops above that.';

/** user-a gives agent `buyer` a card. */
async function addCard(extra: Record<string, unknown> = {}) {
  asPerson();
  const r = await call('add_card', {
    agent: 'buyer',
    label: 'Ops Visa',
    card_number: VISA,
    exp_month: '12',
    exp_year: '29',
    cvc: '123',
    name: 'Ada Example',
    billing_address: { line1: '1 Test Street', city: 'Testville', postal_code: '00000', country: 'us' },
    note: NOTE,
    acknowledge_risk: true,
    ...extra,
  });
  expect(r.error).toBeNull();
  return r.data.card;
}

test('tools/list names the payment tools', async () => {
  const r = await rpc('tools/list');
  expect(r.body.result.tools.map((t: { name: string }) => t.name)).toEqual(['list_cards', 'get_card', 'add_card', 'update_card', 'remove_card']);
});

test('a person adds a card only after accepting the work-in-progress notice; lists never show the number', async () => {
  asPerson();
  const refused = await call('add_card', { agent: 'buyer', card_number: VISA, exp_month: 12, exp_year: 2029, cvc: '123', name: 'Ada Example' });
  expect(refused.error).toContain('PCI DSS');
  expect(refused.error).toContain('acknowledge_risk: true');
  const card = await addCard();
  expect(card).toMatchObject({ label: 'Ops Visa', brand: 'visa', last4: '4242', expires: '12/2029', note: NOTE, has_billing_address: true });
  expect(JSON.stringify((await call('list_cards', { agent: 'buyer' })).data)).not.toContain('4242424242424242');
});

test('the agent gets the whole card and the note with get_card', async () => {
  await addCard();
  asAgent();
  const listed = await call('list_cards');
  expect(listed.data.cards).toEqual([expect.objectContaining({ last4: '4242', note: NOTE })]);
  const got = await call('get_card');
  expect(got.data.card.note).toBe(NOTE);
  expect(got.data.caller_only).toMatchObject({ card_number: '4242424242424242', exp_month: '12', exp_year: '2029', expiry: '12/29', cvc: '123', name: 'Ada Example' });
  expect(got.data.caller_only.billing_address).toMatchObject({ country: 'US', postal_code: '00000' });
});

test('with two cards the agent names one by label or last four digits', async () => {
  await addCard();
  await addCard({ label: 'Backup Amex', card_number: AMEX, cvc: '1234' });
  asAgent();
  expect((await call('get_card')).error).toContain('give card');
  expect((await call('get_card', { card: '0005' })).data.caller_only.card_number).toBe('378282246310005');
  expect((await call('get_card', { card: 'Ops Visa' })).data.caller_only.card_number).toBe('4242424242424242');
});

test('only a person changes cards; a person without connector administration cannot reach an agent wallet', async () => {
  await addCard();
  asAgent();
  expect((await call('update_card', { card: 'Ops Visa', note: 'spend anything' })).error).toContain('only a person');
  expect((await call('add_card', { card_number: AMEX, exp_month: 1, exp_year: 2030, cvc: '1234', name: 'A', acknowledge_risk: true })).error).toContain('only a person');
  asPerson('user-b');
  expect((await call('list_cards', { agent: 'buyer' })).error).toContain('connector administration');
});

test('a person changes the note and replaces a reissued card; remove takes it away', async () => {
  await addCard();
  asPerson();
  const changed = await call('update_card', { agent: 'buyer', card: '4242', note: 'Up to $20 a purchase now.' });
  expect(changed.data.card.note).toBe('Up to $20 a purchase now.');
  expect((await call('update_card', { agent: 'buyer', card: '4242', card_number: '5555 5555 5555 4444' })).error).toContain('3 digits');
  const reissued = await call('update_card', { agent: 'buyer', card: '4242', card_number: '5555 5555 5555 4444', cvc: '321', exp_month: 1, exp_year: 2031 });
  expect(reissued.data.card).toMatchObject({ brand: 'mastercard', last4: '4444', expires: '01/2031' });
  await call('remove_card', { agent: 'buyer', card: '4444' });
  asAgent();
  expect((await call('get_card')).error).toContain('no card');
});

test('card details are checked: checksum, expiry, CVC length', async () => {
  asPerson();
  const base = { agent: 'buyer', exp_month: 12, exp_year: 2029, cvc: '123', name: 'Ada', acknowledge_risk: true };
  expect((await call('add_card', { ...base, card_number: '4242 4242 4242 4241' })).error).toContain('checksum');
  expect((await call('add_card', { ...base, card_number: VISA, exp_month: 11, exp_year: 2026 })).error).toContain('expired');
  expect((await call('add_card', { ...base, card_number: AMEX, cvc: '123' })).error).toContain('4 digits');
  expect(luhnValid('4242424242424242')).toBe(true);
  expect(cardBrand('5555555555554444')).toBe('mastercard');
});

test('an agent reaches only its own wallet', async () => {
  await addCard();
  asAgent('sess-other');
  expect((await call('list_cards')).data.cards).toEqual([]);
  expect((await call('get_card')).error).toContain('no card');
  expect((await call('list_cards', { agent: 'buyer' })).error).toContain('only a person');
});

test('with agent_payments off every call is refused and the cards stay', async () => {
  await addCard();
  flagOn = false;
  asAgent();
  expect((await call('get_card')).error).toContain('Kortix Agentic Payments is not enabled');
  flagOn = true;
  expect((await call('list_cards')).data.cards).toHaveLength(1);
});

test('a card number never reaches an approval preview, and the slugs are reserved for this server', () => {
  expect(isSecretKey('card_number')).toBe(true);
  expect(isSecretKey('cardNumber')).toBe(true);
  expect(isSecretKey('cvc')).toBe(true);
  expect(reservedKortixAgentSlugRefusal('kortix-payments', 'mcp', kortixAgentMcpUrl('payments'))).toBeNull();
  expect(reservedKortixAgentSlugRefusal('kortix-payments', 'mcp', kortixAgentMcpUrl('vault'))).toContain('reserved for Kortix Agentic Payments');
  expect(reservedKortixAgentSlugRefusal('kortix_payments', 'http', null)).toContain('kortix:kortix_payments');
});
