import { describe, expect, test } from 'bun:test';

import { trialCardFailure } from './trial-payment';

// The errors are what Stripe.js basil returned for its test cards.
describe('why the card form failed', () => {
  test('a refused card keeps its decline code', () => {
    const error = { message: 'Your card has insufficient funds. Try a different card.', code: 'paymentFailed', paymentFailed: { declineCode: 'insufficient_funds' } };
    expect(trialCardFailure(error, true)).toEqual({ reason: 'declined', decline_code: 'insufficient_funds' });
    expect(trialCardFailure({ code: 'paymentFailed', paymentFailed: { declineCode: null } }, true)).toEqual({ reason: 'declined', decline_code: 'unknown' });
  });
  test('an unfilled form is not a refusal', () => {
    expect(trialCardFailure({ message: 'Your card number is incomplete.', code: null }, false)).toEqual({ reason: 'incomplete' });
  });
  test('a failed captcha or 3-D Secure is not a refusal', () => {
    expect(trialCardFailure({ message: 'We are unable to authenticate your payment method.', code: null }, true)).toEqual({ reason: 'unconfirmed' });
  });
});
