import { beforeEach, expect, mock, test } from 'bun:test';

let failure: unknown;
let invalidations = 0;
mock.module('../wallet', () => ({ wallet: { reset: async () => {} } }));
mock.module('../../llm-gateway/models/managed-models', () => ({
  getRuntimeManagedModel: () => ({ id: 'ergo-1.0' }),
}));
mock.module('../../repositories/model-preferences', () => ({
  upsertAccountModelPreference: async () => { if (failure) throw failure; },
}));
mock.module('../../llm-gateway/resolution/default-model', () => ({
  invalidateAccountModelDefaults: () => { invalidations++; },
}));
const { grantSignupTrial } = await import('./stripe-checkout-webhooks');
beforeEach(() => { failure = undefined; invalidations = 0; });

const missingAccount = () => Object.assign(new Error('account missing'), {
  code: '23503',
  constraint_name: 'account_model_preferences_account_id_accounts_account_id_fk',
});

test('late trial delivery skips the default when its account no longer exists', async () => {
  failure = new Error('query failed', { cause: missingAccount() });
  await expect(grantSignupTrial('synthetic-account', 'sub_synthetic')).resolves.toBeUndefined();
  expect(invalidations).toBe(0);
});

test('handles an unwrapped missing-account constraint too', async () => {
  failure = missingAccount();
  await expect(grantSignupTrial('synthetic-account', 'sub_synthetic')).resolves.toBeUndefined();
});

test('still invalidates defaults after a successful seed', async () => {
  await grantSignupTrial('synthetic-account', 'sub_synthetic');
  expect(invalidations).toBe(1);
});

test.each([
  new Error('database unavailable'),
  Object.assign(new Error('other foreign key'), { code: '23503', constraint_name: 'other_fk' }),
  Object.assign(new Error('other SQL state'), { code: '23505', constraint_name: 'account_model_preferences_account_id_accounts_account_id_fk' }),
])('does not acknowledge unrelated database failures: %s', async (error) => {
  failure = error;
  await expect(grantSignupTrial('synthetic-account', 'sub_synthetic')).rejects.toBe(error);
  expect(invalidations).toBe(0);
});
