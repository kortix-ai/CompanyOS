import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { isSecretKey } from '../args-preview';
import { setCallerManagesAgentsForTests, setCallerSessionLookupForTests } from './caller';
import { KORTIX_CALLER_SESSION_HEADER, KORTIX_CALLER_USER_HEADER, kortixAgentMcpUrl, reservedKortixAgentSlugRefusal } from './host';
import { cardBrand, formatMoney, luhnValid, toMinor } from './payments';
import { dispatchKortixAgentMcp, setKortixAgentClockForTests, setKortixAgentFlagForTests } from './server';
import { type AccountState, encodeAccountState, setAccountStateStoreForTests } from './state';

const PROJECT = '4f2a9c1e-1111-4222-8333-944445555666';
// Synthetic test cards (network test numbers, never real accounts).
const VISA = '4242 4242 4242 4242';
const AMEX = '378282246310005';
let stored: AccountState | null = null;
const SESSIONS: Record<string, { agentName: string; createdBy: string | null }> = {
  'sess-buyer': { agentName: 'buyer', createdBy: 'user-a' },
  'sess-other': { agentName: 'support', createdBy: 'user-a' },
};
let caller: { session: string | null; user: string | null } = { session: null, user: 'user-a' };
let flagOn = true;
// 2026-12-15T12:00:00Z: mid-month, so a month boundary is easy to cross.
const START = Date.UTC(2026, 11, 15, 12);
let now = START;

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
  setKortixAgentClockForTests(() => now, async (ms) => {
    now += ms;
  });
});
beforeEach(() => {
  caller = { session: null, user: 'user-a' };
  flagOn = true;
  stored = null;
  now = START;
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
async function rpc(method: string, params: Record<string, unknown> = {}, service: 'payments' | 'vault' = 'payments') {
  const res = await dispatchKortixAgentMcp(
    new Request(kortixAgentMcpUrl(service), {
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

/** user-a hands agent `buyer` a card. */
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
    per_payment_limit: '50',
    monthly_limit: '100',
    acknowledge_risk: true,
    ...extra,
  });
  expect(r.error).toBeNull();
  return r.data.card;
}

test('tools/list names the payment tools', async () => {
  const r = await rpc('tools/list');
  expect(r.body.result.tools.map((t: { name: string }) => t.name)).toEqual([
    'list_cards', 'pay', 'report_payment', 'list_payments', 'add_card', 'update_card', 'remove_card',
  ]);
});

test('a person adds a card only after accepting the work-in-progress notice; an agent never adds one', async () => {
  asPerson();
  const refused = await call('add_card', { agent: 'buyer', card_number: VISA, exp_month: 12, exp_year: 2029, cvc: '123', name: 'Ada Example' });
  expect(refused.error).toContain('PCI DSS');
  expect(refused.error).toContain('acknowledge_risk: true');
  const card = await addCard();
  expect(card).toMatchObject({ brand: 'visa', last4: '4242', expires: '12/2029', per_payment_limit: '$50.00', monthly_limit: '$100.00', left_this_month: '$100.00', has_billing_address: true });
  // Nothing a tool lists carries the number or the CVC.
  expect(JSON.stringify(card)).not.toContain('4242424242424242');
  expect(JSON.stringify(card)).not.toContain('123"');

  asAgent();
  const own = await call('add_card', { card_number: AMEX, exp_month: 1, exp_year: 2030, cvc: '1234', name: 'Agent', acknowledge_risk: true });
  expect(own.error).toContain('only a person');
  const raise = await call('update_card', { card: 'Ops Visa', monthly_limit: '100000' });
  expect(raise.error).toContain('only a person');
});

test('a person without connector administration cannot reach an agent wallet', async () => {
  asPerson('user-b');
  const r = await call('add_card', { agent: 'buyer', card_number: VISA, exp_month: 12, exp_year: 2029, cvc: '123', name: 'X', acknowledge_risk: true });
  expect(r.error).toContain('connector administration');
});

test('card details are checked: checksum, expiry, CVC length, currency', async () => {
  asPerson();
  const base = { agent: 'buyer', exp_month: 12, exp_year: 2029, cvc: '123', name: 'Ada', acknowledge_risk: true };
  expect((await call('add_card', { ...base, card_number: '4242 4242 4242 4241' })).error).toContain('checksum');
  expect((await call('add_card', { ...base, card_number: VISA, exp_month: 11, exp_year: 2026 })).error).toContain('expired');
  expect((await call('add_card', { ...base, card_number: AMEX, cvc: '123' })).error).toContain('4 digits');
  expect((await call('add_card', { ...base, card_number: VISA, currency: 'DOLLARS' })).error).toContain('ISO 4217');
});

test('pay hands the agent the card for one checkout and records it; report_payment closes it', async () => {
  await addCard();
  asAgent();
  const paid = await call('pay', { amount: '12.99', merchant: 'https://www.namecheap.com/cart', description: 'Domain example-demo.com, 1 year' });
  expect(paid.error).toBeNull();
  expect(paid.data.caller_only).toMatchObject({ card_number: '4242424242424242', exp_month: '12', exp_year: '2029', expiry: '12/29', cvc: '123', name: 'Ada Example' });
  expect(paid.data.caller_only.billing_address).toMatchObject({ country: 'US', postal_code: '00000' });
  expect(paid.data.payment).toMatchObject({ amount: '$12.99', merchant: 'namecheap.com', status: 'issued', session_id: 'sess-buyer' });
  expect(paid.data.card.left_this_month).toBe('$87.01');

  const reported = await call('report_payment', { payment_id: paid.data.payment.id, status: 'completed', amount: '13.49', reference: 'ORDER-1' });
  expect(reported.data.payment).toMatchObject({ status: 'completed', charged: '$13.49', reference: 'ORDER-1' });
  expect(reported.data.warning).toContain('more than');
  expect((await call('report_payment', { payment_id: paid.data.payment.id, status: 'failed' })).error).toContain('already reported');

  // The person sees the ledger and what is left, never the number.
  asPerson();
  const listed = await call('list_cards', { agent: 'buyer' });
  expect(listed.data.cards[0]).toMatchObject({ spent_this_month: '$13.49', left_this_month: '$86.51' });
  const ledger = await call('list_payments', { agent: 'buyer' });
  expect(ledger.data.payments).toHaveLength(1);
  expect(JSON.stringify(ledger.data)).not.toContain('4242424242424242');
});

test('limits: per payment, per calendar month (failed and cancelled payments free it), sites', async () => {
  await addCard({ merchants: ['namecheap.com'] });
  asAgent();
  const pay = (amount: string, merchant = 'namecheap.com', description = `buy ${amount}`) => call('pay', { amount, merchant, description });
  expect((await pay('50.01')).error).toContain('per payment');
  expect((await pay('5', 'evil.example')).error).toContain('may pay only at namecheap.com');
  expect((await pay('5', 'www.namecheap.com')).ok).toBe(true);
  expect((await pay('5', 'namecheap.com.evil.example')).error).toContain('may pay only');
  const a = await pay('45');
  const b = await pay('45', 'namecheap.com', 'a second purchase');
  expect(a.ok && b.ok).toBe(true);
  // 5 + 45 + 45 = 95 of 100.
  expect((await pay('10')).error).toContain('monthly limit');
  await call('report_payment', { payment_id: b.data.payment.id, status: 'failed' });
  expect((await pay('10')).ok).toBe(true);
  // A new month starts the count again.
  now = Date.UTC(2027, 0, 1, 0, 0, 1);
  expect((await pay('50')).ok).toBe(true);
});

test('the same pay within 15 minutes is the same payment; later it is a new one', async () => {
  await addCard();
  asAgent();
  const args = { amount: '20', merchant: 'shop.example', description: 'One widget' };
  const first = await call('pay', args);
  const again = await call('pay', args);
  expect(again.data.result).toBe('same payment as before');
  expect(again.data.payment.id).toBe(first.data.payment.id);
  now += 16 * 60 * 1000;
  const later = await call('pay', args);
  expect(later.data.payment.id).not.toBe(first.data.payment.id);
});

test('a frozen card refuses every payment, a repeat included, until it is unfrozen', async () => {
  await addCard();
  asAgent();
  const args = { amount: '20', merchant: 'shop.example', description: 'One widget' };
  expect((await call('pay', args)).ok).toBe(true);
  asPerson();
  expect((await call('update_card', { agent: 'buyer', card: '4242', frozen: true })).data.card.frozen).toBe(true);
  asAgent();
  expect((await call('pay', args)).error).toContain('frozen');
  asPerson();
  await call('update_card', { agent: 'buyer', card: '4242', frozen: false });
  asAgent();
  expect((await call('pay', args)).ok).toBe(true);
});

test("an agent reaches only its own wallet", async () => {
  await addCard();
  asAgent('sess-other');
  expect((await call('list_cards')).data.cards).toEqual([]);
  expect((await call('pay', { amount: '1', merchant: 'shop.example', description: 'x' })).error).toContain('no card');
  expect((await call('list_cards', { agent: 'buyer' })).error).toContain('only a person');
});

test('with agent_payments off every call is refused and the cards stay', async () => {
  await addCard();
  flagOn = false;
  asAgent();
  const r = await call('pay', { amount: '1', merchant: 'shop.example', description: 'x' });
  expect(r.error).toContain('Kortix Agentic Payments is not enabled');
  flagOn = true;
  expect((await call('list_cards')).data.cards).toHaveLength(1);
});

test('money: amounts in the currency minor unit, refusing fractions the currency lacks', () => {
  expect(toMinor('12.5', 'USD')).toBe(1250);
  expect(toMinor(12.99, 'USD')).toBe(1299);
  expect(toMinor('1200', 'JPY')).toBe(1200);
  expect(() => toMinor('12.5', 'JPY')).toThrow('decimal');
  expect(() => toMinor('1.001', 'USD')).toThrow('decimal');
  expect(() => toMinor('-1', 'USD')).toThrow('positive');
  expect(() => toMinor('0', 'USD')).toThrow('more than 0');
  expect(formatMoney(1299, 'USD')).toBe('$12.99');
  expect(luhnValid('4242424242424242')).toBe(true);
  expect(cardBrand('378282246310005')).toBe('amex');
  expect(cardBrand('5555555555554444')).toBe('mastercard');
});

test('a card number never reaches an approval preview, and the slugs are reserved for this server', () => {
  expect(isSecretKey('card_number')).toBe(true);
  expect(isSecretKey('cardNumber')).toBe(true);
  expect(isSecretKey('cvc')).toBe(true);
  expect(reservedKortixAgentSlugRefusal('kortix-payments', 'mcp', kortixAgentMcpUrl('payments'))).toBeNull();
  expect(reservedKortixAgentSlugRefusal('kortix-payments', 'mcp', kortixAgentMcpUrl('vault'))).toContain('reserved for Kortix Agentic Payments');
  expect(reservedKortixAgentSlugRefusal('kortix_payments', 'http', null)).toContain('kortix:kortix_payments');
});
