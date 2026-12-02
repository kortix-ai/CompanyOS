import { settleAndCheckAutoTopup } from '../../billing/services/wallet-debits';
import { wallet } from '../../billing/wallet';
import { config } from '../../config';
import { logger } from '../../lib/logger';
import { creditGateExemptEnv } from '../../router/services/credit-gate-env';
import { accountKeyOfWorkspace } from '../../workspaces/rows';
import { listAllPhoneNumberRows, phoneRentState, setPhoneRentState } from './numbers';
import {
  markPhoneCallCharged,
  markPhoneMessageCharged,
  type PhoneCallRow,
  type PhoneMessageRow,
  unchargedPhoneCalls,
  unchargedPhoneMessages,
  unpricedPhoneMessages,
  updatePhoneMessage,
} from './store';
import { getTelnyxMessage } from './telnyx-api';

/**
 * Phone usage is charged 1:1: the wallet takes exactly what Telnyx billed
 * Kortix for a number, a message or a call, never more. Every charge carries
 * an idempotency key of the Telnyx record, so a retried webhook or a second
 * sweep never charges twice. Usage has already happened when its cost is
 * known, so a charge settles (it may take the wallet below zero) instead of
 * refusing; the balance gate is before the send (`assertPhoneSpendAllowed`).
 */

function billingOn(): boolean {
  return config.KORTIX_BILLING_INTERNAL_ENABLED && !creditGateExemptEnv();
}

async function charge(input: { projectId: string; amount: number; description: string; key: string }): Promise<boolean> {
  if (!billingOn() || !(input.amount > 0)) return true;
  const accountId = await accountKeyOfWorkspace(input.projectId);
  if (!accountId) return false;
  await settleAndCheckAutoTopup({
    accountId,
    amount: Math.round(input.amount * 1e6) / 1e6,
    description: input.description,
    kind: 'usage',
    key: { request: input.key },
  });
  return true;
}

/** Refuse a send or a call when the workspace's wallet is empty. */
export async function assertPhoneSpendAllowed(projectId: string): Promise<string | null> {
  if (!billingOn()) return null;
  const accountId = await accountKeyOfWorkspace(projectId);
  if (!accountId) return 'the workspace has no billing account';
  const balance = await wallet.balance(accountId).catch(() => null);
  if (balance && balance.balance <= 0) return 'the workspace has no credits left: add credits to text or call';
  return null;
}

export async function chargePhoneMessage(row: PhoneMessageRow): Promise<void> {
  if (row.chargedAt || row.costUsd === null) return;
  try {
    const done = await charge({
      projectId: row.projectId,
      amount: Number(row.costUsd),
      description: `Phone: ${row.direction} text message${row.parts && row.parts > 1 ? ` (${row.parts} parts)` : ''}`,
      key: `phone:message:${row.providerMessageId}`,
    });
    if (done) await markPhoneMessageCharged(row.messageId);
  } catch (err) {
    // The sweep (worker/jobs/phone-usage.ts) charges it later.
    logger.warn('[phone] message charge failed', { messageId: row.messageId, error: err instanceof Error ? err.message : String(err) });
  }
}

export async function chargePhoneCall(row: PhoneCallRow): Promise<void> {
  if (row.chargedAt || row.costUsd === null) return;
  try {
    const done = await charge({
      projectId: row.projectId,
      amount: Number(row.costUsd),
      description: `Phone: ${row.direction} call`,
      key: `phone:call:${row.callControlId}`,
    });
    if (done) await markPhoneCallCharged(row.callId);
  } catch (err) {
    logger.warn('[phone] call charge failed', { callId: row.callId, error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * A number's rent for one period: the upfront and first month at purchase
 * (period 0), then one month at each 30-day anniversary.
 */
export async function chargePhoneNumberRent(input: {
  projectId: string;
  connectionId: string;
  phoneNumber: string;
  period: number;
  amount: number;
}): Promise<boolean> {
  return charge({
    projectId: input.projectId,
    amount: input.amount,
    description: input.period === 0 ? 'Phone: number, setup and first month' : 'Phone: number, monthly',
    key: `phone:rent:${input.connectionId}:${input.period}`,
  });
}

/**
 * The phone sweep (worker/jobs/phone-usage.ts): charges what a webhook could
 * not, asks Telnyx for the cost of a message whose webhook carried none, and
 * charges each number's rent when its 30-day period comes.
 */
export async function runPhoneUsageSweep(now = new Date()): Promise<{ messages: number; calls: number; rents: number }> {
  let messages = 0;
  let calls = 0;
  let rents = 0;
  for (const row of await unpricedPhoneMessages(new Date(now.getTime() - 10 * 60_000), 200)) {
    const m = await getTelnyxMessage(row.providerMessageId).catch(() => null);
    if (m?.cost) await updatePhoneMessage(row.providerMessageId, { costUsd: m.cost.amount, status: m.status ?? undefined });
  }
  for (const row of await unchargedPhoneMessages(500)) {
    await chargePhoneMessage(row);
    messages++;
  }
  for (const row of await unchargedPhoneCalls(500)) {
    await chargePhoneCall(row);
    calls++;
  }
  for (const number of await listAllPhoneNumberRows()) {
    const rent = phoneRentState(number.metadata);
    if (!rent || new Date(rent.nextAt) > now) continue;
    const charged = await chargePhoneNumberRent({
      projectId: number.projectId,
      connectionId: number.connectionId,
      phoneNumber: String(number.metadata.phone_number),
      period: rent.period,
      amount: rent.monthlyCost,
    }).catch(() => false);
    if (!charged) continue;
    await setPhoneRentState(number.connectionId, {
      monthlyCost: rent.monthlyCost,
      period: rent.period + 1,
      nextAt: new Date(new Date(rent.nextAt).getTime() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    });
    rents++;
  }
  return { messages, calls, rents };
}
