import type Stripe from 'stripe';
import { logger } from '../../lib/logger';
import { wallet } from '../wallet';
import { getCreditAccount } from '../repositories/credit-accounts';
import { applyStripeSync, isClosedBillingAccount } from './account-write-owner';
import { calculateNextCreditGrant } from './credit-grant-schedule';
import { allowanceForSubscription, canonicalTier, paidMonthlyUsd, planCreditsUsd, planForSubscription, planMonthlyUsd } from './tiers';

/**
 * Grant the credits of a paid period that opens at `periodStart` (Unix
 * seconds): a monthly renewal, or a trial ended early by a plan pick
 * (`setPlan`). `billed` is what the invoice paid for: the subscription, or
 * for a trial conversion its invoice's own plan lines. Keyed on the invoice,
 * so the webhook and `setPlan` grant it once between them.
 */
export async function grantPaidPeriod(
  accountId: string,
  billed: Parameters<typeof planForSubscription>[0] & Pick<Stripe.Subscription, 'current_period_end'>,
  invoice: Pick<Stripe.Invoice, 'id'>,
  periodStart: number,
): Promise<void> {
  const account = await getCreditAccount(accountId);
  if (!account || isClosedBillingAccount(account)) return;

  // Not the period start alone: a trial's activation records its unpaid
  // start, and a conversion in that same second opens the paid period there.
  if (account.lastProcessedInvoiceId === invoice.id || (account.lastRenewalPeriodStart ?? 0) > periodStart) {
    logger.info(`[Webhook] Renewal already processed for period ${periodStart}`);
    return;
  }

  // The allowance comes from what was billed, not from the stored row: a
  // quantity change since the last renewal takes effect here.
  const tierName = planForSubscription(billed) ?? canonicalTier(account.tier ?? 'free');
  const allowance = allowanceForSubscription(tierName, billed, account);
  // Rollover (paid plan only): the unused part of LAST month's allowance
  // carries one month. It is capped at last month's allowance (its credits,
  // bonus included), so a carry never compounds. Free resets to its $5.
  // ponytail: reads the balance outside the wallet's row lock; a debit landing
  // between the read and the reset can carry a few cents too many.
  const expiringNow = tierName === 'credits' ? (await wallet.balance(accountId))?.expiring ?? 0 : 0;
  const carried = Math.max(0, Math.min(expiringNow, planCreditsUsd(planMonthlyUsd(account))));
  const credits = Math.round((allowance + carried) * 100) / 100;

  if (credits > 0) {
    const description = carried > 0
      ? `Monthly renewal: ${Math.round(allowance * 100)} credits + ${Math.round(carried * 100)} rolled over`
      : `Monthly renewal: ${Math.round(allowance * 100)} credits`;
    await wallet.reset({ accountId, amount: credits, description, key: { event: invoice.id } });
  }

  const planType = account.planType ?? 'monthly';
  const nextCreditGrant = planType === 'yearly'
    ? calculateNextCreditGrant(new Date()).toISOString()
    : new Date(billed.current_period_end * 1000).toISOString();

  await applyStripeSync(
    accountId,
    {
      ...(tierName === 'credits' ? { planMonthlyUsd: String(paidMonthlyUsd(billed, account)) } : {}),
      // A scheduled cut takes effect with this renewal.
      scheduledMonthlyUsd: null,
      scheduledTierChangeDate: null,
      lastRenewalPeriodStart: periodStart,
      lastProcessedInvoiceId: invoice.id,
      lastGrantDate: new Date().toISOString(),
      nextCreditGrant,
    },
    { account, mode: 'update', reason: 'invoice.paid:renewal' },
  );

  logger.info(`[Webhook] Renewal processed: ${credits} credits for ${accountId}`);
}
