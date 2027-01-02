import { beforeEach, describe, expect, mock, test } from 'bun:test';

mock.module('../../config', () => ({ config: { STRIPE_WEBHOOK_SECRET: 'whsec_test' } }));
let event: Record<string, unknown> = {};
const grants: unknown[] = [];
let locks = 0;
beforeEach(() => { grants.length = 0; locks = 0; });

mock.module('../../shared/stripe', () => ({
  getStripe: () => ({
    webhooks: { constructEvent: () => event },
    subscriptions: { retrieve: async () => { throw new Error('unexpected Stripe lookup'); }, update: async () => ({}) },
  }),
}));
mock.module('./webhook-concurrency', () => ({
  isWebhookEventProcessed: async () => false,
  recordWebhookEvent: async () => undefined,
  withAccountLock: async (_id: string, fn: () => Promise<unknown>) => { locks++; return fn(); },
}));
mock.module('./account-write-owner', () => ({
  applyStripeSync: async () => undefined,
  isClosedBillingAccount: (row: { paymentStatus?: string | null } | null) => row?.paymentStatus === 'deleted',
}));
mock.module('../repositories/credit-accounts', () => ({
  getCreditAccount: async () => null,
  updateCreditAccount: async () => undefined,
  upsertCreditAccount: async () => undefined,
}));
mock.module('../repositories/customers', () => ({
  getCustomerByStripeId: async () => null,
  upsertCustomer: async () => undefined,
}));
mock.module('../wallet', () => ({
  wallet: {
    reset: async () => undefined,
    grant: async (input: { accountId: string }) => { grants.push(input); return { replayed: false }; },
    balance: async () => ({ balance: 0, expiring: 0, nonExpiring: 0, daily: 0 }),
  },
}));
mock.module('./subscriptions', () => ({ cancelFreeSubscriptionForUpgrade: async () => undefined }));
mock.module('./refund-clawback', () => ({
  handleChargeRefunded: async () => undefined,
  handleDisputeClosed: async () => undefined,
  handleDisputeCreated: async () => undefined,
}));
mock.module('../repositories/transactions', () => ({
  updatePurchaseStatus: async () => undefined,
  getPurchaseByPaymentIntent: async () => null,
}));

const { processStripeWebhook } = await import('./webhooks');

describe('checkout account metadata', () => {
  test.each(['checkout.session.completed', 'checkout.session.async_payment_succeeded'])('%s skips malformed account metadata before billing writes', async (type) => {
    event = { id: 'evt_bad_account', type, data: { object: {
      id: 'cs_bad_account', mode: 'payment', payment_status: 'paid',
      amount_total: 1000, metadata: { account_id: 'repro-account-id' },
    } } };
    await expect(processStripeWebhook('{}', 'sig')).resolves.toMatchObject({ received: true });
    expect(grants).toHaveLength(0);
  });

  test('malformed subscription checkout never retrieves a subscription or takes an account lock', async () => {
    event = { id: 'evt_bad_subscription', type: 'checkout.session.completed', data: { object: {
      id: 'cs_bad_subscription', mode: 'subscription', subscription: 'sub_bad_account',
      metadata: { account_id: 'repro-account-id' },
    } } };
    await expect(processStripeWebhook('{}', 'sig')).resolves.toMatchObject({ received: true });
    expect(grants).toHaveLength(0);
    expect(locks).toBe(0);
  });

  test('valid account metadata still grants a paid purchase', async () => {
    event = { id: 'evt_valid_account', type: 'checkout.session.completed', data: { object: {
      id: 'cs_valid_account', mode: 'payment', payment_status: 'paid',
      amount_total: 1000, metadata: { account_id: '11111111-1111-4111-8111-111111111111' },
    } } };
    await processStripeWebhook('{}', 'sig');
    expect(grants).toHaveLength(1);
  });
});
