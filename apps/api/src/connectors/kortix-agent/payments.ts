/**
 * `kortix_payments`: Kortix Agentic Payments, the payment cards an agent may
 * pay with. A person adds a card (number, expiry, CVC, cardholder, billing
 * address) to an agent's wallet with its limits: at most this much per
 * payment, at most this much per calendar month (UTC), only at these sites.
 * The agent pays with `pay`: Kortix checks the limits, records the payment in
 * the wallet's ledger and hands the card details over for that one checkout;
 * then the agent reports what was charged with `report_payment`.
 *
 * Per agent, like Kortix Vault (./vault.ts): the account holds one wallet per
 * caller (./caller.ts), and an agent reaches only its own. Only a person adds,
 * changes or removes a card, and only a person with connector administration
 * reaches an agent's wallet (`agent`), so an agent can never raise its own
 * limits. Nobody reads a card number back except through `pay`.
 *
 * WORK IN PROGRESS, and said so to the person who adds a card
 * ({@link WIP_NOTICE}, `acknowledge_risk`): the card is stored whole, CVC
 * included, encrypted with the workspace's key; the agent sees the number
 * when it pays; and the limits are Kortix's own bookkeeping on what the agent
 * declares, not limits the card's bank enforces.
 *
 * Card details go back under `caller_only` (`CALLER_ONLY_KEY`), like the
 * Vault's secrets, and the argument names that carry them (`card_number`,
 * `cvc`) are redacted from approval previews and the audit log
 * (../args-preview.ts).
 */
import { randomBytes } from 'node:crypto';
import { CALLER_ONLY_KEY } from '../args-preview';
import { agentRingFor, type CallerRing, UnknownCaller } from './caller';
import { type AgentTool, type AgentToolContext, b, DESTRUCTIVE, optStr, READ, s, schema, strs, ToolInputError, WRITE } from './tool';
import { hostOf } from './vault';

/** At most this many cards per wallet. */
export const CARDS_MAX = 20;
/** The ledger keeps at most this many payments per wallet; older ones go first. */
export const LEDGER_MAX = 1000;
/** A payment older than this leaves the ledger once it is full; a month's limit never needs one older. */
const LEDGER_KEEP_DAYS = 62;
/** A `pay` repeated with the same card, amount, site and description within this window is the same payment. */
export const REPEAT_WINDOW_MS = 15 * 60 * 1000;
/** At most this many sites a card may be limited to. */
const MERCHANTS_MAX = 50;
const NAME_MAX_CHARS = 200;
const DESCRIPTION_MAX_CHARS = 500;
const NOTE_MAX_CHARS = 2000;

/** What the person who adds a card is told, and must accept with `acknowledge_risk: true`. */
export const WIP_NOTICE =
  'Kortix Agentic Payments is early work in progress. The card is stored whole, CVC included, encrypted with this ' +
  "workspace's key; storing a CVC does not meet PCI DSS. The agent sees the card number, expiry and CVC each time it " +
  'pays, and they can appear in its session. The limits are Kortix bookkeeping on what the agent declares; the card ' +
  'itself has no such limit. Use a card you can freeze, with a low limit, or a virtual card from your bank.';

export interface BillingAddress {
  line1: string;
  line2?: string | null;
  city: string;
  state?: string | null;
  postal_code: string;
  /** ISO 3166-1 alpha-2, e.g. "US". */
  country: string;
}

export interface PaymentCard {
  id: string;
  label: string;
  /** Digits only. */
  number: string;
  expMonth: number;
  /** Four digits. */
  expYear: number;
  cvc: string;
  /** The cardholder name as printed. */
  name: string;
  billing?: BillingAddress | null;
  email?: string | null;
  phone?: string | null;
  /** ISO 4217, upper case: every payment with this card is in it. */
  currency: string;
  /** In the currency's minor unit (cents); absent = no limit. */
  perPaymentLimit?: number | null;
  monthlyLimit?: number | null;
  /** Hosts the card may pay at (a subdomain counts); empty = any site. */
  merchants?: string[];
  note?: string | null;
  frozen?: boolean;
  /** The person who added it. */
  addedBy: string;
  addedAt: string;
  updatedAt?: string;
}

export type PaymentStatus = 'issued' | 'completed' | 'failed' | 'cancelled';

export interface Payment {
  id: string;
  cardId: string;
  /** The card's label and last four digits when it paid, so a removed card's payments still read. */
  card: string;
  /** Minor units, in `currency`. */
  amount: number;
  currency: string;
  /** The checkout site's host. */
  merchant: string;
  description: string;
  status: PaymentStatus;
  /** What the merchant charged, when the agent reported it (minor units). */
  charged?: number | null;
  reference?: string | null;
  sessionId?: string | null;
  at: string;
  updatedAt?: string;
}

export interface PaymentsData {
  rings?: Record<string, { cards?: PaymentCard[]; payments?: Payment[] }>;
}

type PaymentsContext = AgentToolContext<PaymentsData>;
type Wallet = { cards: PaymentCard[]; payments: Payment[] };

/** One wallet's cards and ledger. Pure. */
export const walletOf = (data: PaymentsData, ring: string): Wallet => ({
  cards: data.rings?.[ring]?.cards ?? [],
  payments: data.rings?.[ring]?.payments ?? [],
});

const withWallet = (data: PaymentsData, ring: string, wallet: Wallet): PaymentsData => ({
  ...data,
  rings: { ...data.rings, [ring]: wallet },
});

const newId = (prefix: string) => `${prefix}_${randomBytes(5).toString('hex')}`;
const callerOnly = (secrets: Record<string, unknown>) => ({ [CALLER_ONLY_KEY]: secrets });

function capped(value: string | null | undefined, name: string, max = NAME_MAX_CHARS): string | null {
  if (value && value.length > max) throw new ToolInputError(`${name} is longer than ${max} characters`);
  return value ?? null;
}

// ── Money ────────────────────────────────────────────────────────────────────

/** Digits after the decimal point in `currency` (2 for USD, 0 for JPY). Throws for a code that is not ISO 4217. */
export function currencyDigits(currency: string): number {
  if (!/^[A-Z]{3}$/.test(currency)) throw new ToolInputError(`currency "${currency.slice(0, 10)}" is not a three-letter ISO 4217 code such as USD`);
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    throw new ToolInputError(`currency "${currency}" is not an ISO 4217 code`);
  }
}

/**
 * An amount in major units (`12.5`, `"12.50"`) as an integer in the
 * currency's minor unit (1250). Refuses a negative, zero, non-finite amount
 * and more decimals than the currency has. Pure.
 */
export function toMinor(value: unknown, currency: string, name = 'amount'): number {
  const digits = currencyDigits(currency);
  const text = typeof value === 'number' ? (Number.isFinite(value) ? String(value) : '') : typeof value === 'string' ? value.trim() : '';
  const m = /^(\d{1,12})(?:\.(\d+))?$/.exec(text);
  if (!m) throw new ToolInputError(`${name} must be a positive amount in ${currency}, e.g. 12.50`);
  const fraction = (m[2] ?? '').replace(/0+$/, '');
  if (fraction.length > digits) throw new ToolInputError(`${name} has more than ${digits} decimal${digits === 1 ? '' : 's'}, the most ${currency} has`);
  const minor = Number(m[1]) * 10 ** digits + Number(fraction.padEnd(digits, '0') || 0);
  if (minor <= 0) throw new ToolInputError(`${name} must be more than 0`);
  return minor;
}

/** Minor units as text people read: "$12.50", "¥1,200". Pure. */
export function formatMoney(minor: number, currency: string): string {
  const digits = currencyDigits(currency);
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(minor / 10 ** digits);
}

// ── Cards ────────────────────────────────────────────────────────────────────

/** The Luhn checksum every card number carries (ISO/IEC 7812). Pure. */
export function luhnValid(digits: string): boolean {
  let sum = 0;
  for (let k = 0; k < digits.length; k++) {
    let d = Number(digits[digits.length - 1 - k]);
    if (k % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/** The card network a number belongs to, from its leading digits; "card" when unknown. Pure. */
export function cardBrand(digits: string): string {
  const two = Number(digits.slice(0, 2));
  const four = Number(digits.slice(0, 4));
  if (digits.startsWith('4')) return 'visa';
  if ((two >= 51 && two <= 55) || (four >= 2221 && four <= 2720)) return 'mastercard';
  if (two === 34 || two === 37) return 'amex';
  if (digits.startsWith('6011') || digits.startsWith('65') || (Number(digits.slice(0, 3)) >= 644 && Number(digits.slice(0, 3)) <= 649)) return 'discover';
  if (four >= 3528 && four <= 3589) return 'jcb';
  if (two === 36 || two === 38 || two === 39 || (Number(digits.slice(0, 3)) >= 300 && Number(digits.slice(0, 3)) <= 305)) return 'diners';
  if (two === 62) return 'unionpay';
  return 'card';
}

/** A card number as stored: digits only, 12 to 19 of them, with a valid checksum. */
export function parseCardNumber(value: string): string {
  const digits = value.replace(/[\s-]/g, '');
  if (!/^\d{12,19}$/.test(digits)) throw new ToolInputError('card_number must be 12 to 19 digits (spaces and dashes are fine)');
  if (!luhnValid(digits)) throw new ToolInputError('card_number fails its checksum: check for a typo');
  return digits;
}

/** The last moment a card with this expiry works: the end of its month, UTC. */
const expiresAt = (month: number, year: number) => Date.UTC(year, month, 1) - 1;

function parseExpiry(monthValue: unknown, yearValue: unknown, now: number): { expMonth: number; expYear: number } {
  const month = Number(monthValue);
  let year = Number(yearValue);
  if (!Number.isInteger(month) || month < 1 || month > 12) throw new ToolInputError('exp_month must be 1 to 12');
  if (!Number.isInteger(year)) throw new ToolInputError('exp_year must be a year, e.g. 2029 or 29');
  if (year < 100) year += 2000;
  if (year < 2000 || year > 2100) throw new ToolInputError('exp_year must be a year, e.g. 2029');
  if (expiresAt(month, year) < now) throw new ToolInputError(`the card expired at the end of ${String(month).padStart(2, '0')}/${year}`);
  return { expMonth: month, expYear: year };
}

function parseCvc(value: string, number: string): string {
  const cvc = value.trim();
  const amex = cardBrand(number) === 'amex';
  if (!(amex ? /^\d{4}$/ : /^\d{3,4}$/).test(cvc)) throw new ToolInputError(amex ? 'cvc is the 4 digits on the front of the card' : 'cvc is the 3 digits on the back of the card');
  return cvc;
}

function parseBilling(value: unknown): BillingAddress | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new ToolInputError('billing_address is an object: line1, line2, city, state, postal_code, country');
  const v = value as Record<string, unknown>;
  const text = (k: string, required: boolean) => {
    const raw = typeof v[k] === 'string' ? (v[k] as string).trim() : '';
    if (required && !raw) throw new ToolInputError(`billing_address.${k} is required`);
    return capped(raw || null, `billing_address.${k}`);
  };
  const country = text('country', true)!.toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) throw new ToolInputError('billing_address.country is a two-letter country code, e.g. US');
  return { line1: text('line1', true)!, line2: text('line2', false), city: text('city', true)!, state: text('state', false), postal_code: text('postal_code', true)!, country };
}

/** A site a card may pay at, as stored: its host. */
function merchantHost(value: string, name = 'merchant'): string {
  const host = hostOf(value);
  if (!host || !host.includes('.')) throw new ToolInputError(`${name} "${value.slice(0, 80)}" is not a web address or a domain`);
  return host;
}

function parseMerchants(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) throw new ToolInputError('merchants is a list of sites, e.g. ["namecheap.com"]');
  const hosts = [...new Set((value as string[]).map((v) => v.trim()).filter(Boolean).map((v) => merchantHost(v, 'a merchant')))];
  if (hosts.length > MERCHANTS_MAX) throw new ToolInputError(`a card is limited to at most ${MERCHANTS_MAX} sites`);
  return hosts;
}

/** The site is one the card may pay at: any, or a listed host or a subdomain of one. */
const merchantAllowed = (card: PaymentCard, host: string) =>
  !card.merchants?.length || card.merchants.some((m) => host === m || host.endsWith(`.${m}`));

const last4 = (card: PaymentCard) => card.number.slice(-4);
const cardName = (card: PaymentCard) => `${card.label} (•••• ${last4(card)})`;

// ── Limits ───────────────────────────────────────────────────────────────────

/** What a payment counts against a limit: the charge once reported, else the amount issued; nothing once it failed or was cancelled. */
const counted = (p: Payment) => (p.status === 'failed' || p.status === 'cancelled' ? 0 : (p.charged ?? p.amount));

/** The first instant of the calendar month (UTC) that `now` falls in. */
const monthStart = (now: number) => {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
};

/** What the card has spent this calendar month (UTC), in minor units. Pure. */
export function spentThisMonth(payments: readonly Payment[], cardId: string, now: number): number {
  const since = monthStart(now);
  return payments.filter((p) => p.cardId === cardId && Date.parse(p.at) >= since).reduce((sum, p) => sum + counted(p), 0);
}

/** Why the card may not pay `amount` at `host` now, or null when it may. Pure. */
export function paymentRefusal(card: PaymentCard, payments: readonly Payment[], amount: number, host: string, now: number): string | null {
  if (card.frozen) return `${cardName(card)} is frozen: a person unfreezes it on the Kortix Agentic Payments page`;
  if (expiresAt(card.expMonth, card.expYear) < now) return `${cardName(card)} has expired: ask a person to add the new card`;
  if (!merchantAllowed(card, host)) return `${cardName(card)} may pay only at ${card.merchants!.join(', ')}, not at ${host}`;
  if (card.perPaymentLimit && amount > card.perPaymentLimit) {
    return `${formatMoney(amount, card.currency)} is over this card's limit of ${formatMoney(card.perPaymentLimit, card.currency)} per payment`;
  }
  if (card.monthlyLimit) {
    const spent = spentThisMonth(payments, card.id, now);
    if (spent + amount > card.monthlyLimit) {
      return `${formatMoney(amount, card.currency)} would pass this card's monthly limit: ${formatMoney(spent, card.currency)} of ${formatMoney(card.monthlyLimit, card.currency)} is spent this month (UTC)`;
    }
  }
  return null;
}

/** The ledger with `payment` added, trimmed to {@link LEDGER_MAX}: payments older than {@link LEDGER_KEEP_DAYS} days go first. */
function withPayment(payments: readonly Payment[], payment: Payment, now: number): Payment[] {
  let list = [...payments, payment];
  if (list.length <= LEDGER_MAX) return list;
  const keepSince = now - LEDGER_KEEP_DAYS * 24 * 3600 * 1000;
  list = list.filter((p) => Date.parse(p.at) >= keepSince || p.status === 'issued');
  if (list.length > LEDGER_MAX) throw new ToolInputError(`this wallet recorded ${LEDGER_MAX} payments in ${LEDGER_KEEP_DAYS} days; ask a person to look at what is going on`);
  return list;
}

// ── Views ────────────────────────────────────────────────────────────────────

/** A card as every tool lists it: never the number, the CVC or the address. */
function cardView(card: PaymentCard, payments: readonly Payment[], now: number) {
  const spent = spentThisMonth(payments, card.id, now);
  return {
    id: card.id,
    label: card.label,
    brand: cardBrand(card.number),
    last4: last4(card),
    expires: `${String(card.expMonth).padStart(2, '0')}/${card.expYear}`,
    name: card.name,
    currency: card.currency,
    per_payment_limit: card.perPaymentLimit ? formatMoney(card.perPaymentLimit, card.currency) : null,
    monthly_limit: card.monthlyLimit ? formatMoney(card.monthlyLimit, card.currency) : null,
    spent_this_month: formatMoney(spent, card.currency),
    ...(card.monthlyLimit ? { left_this_month: formatMoney(Math.max(0, card.monthlyLimit - spent), card.currency) } : {}),
    merchants: card.merchants ?? [],
    has_billing_address: !!card.billing,
    ...(card.note ? { note: card.note } : {}),
    frozen: !!card.frozen,
    added_at: card.addedAt,
    ...(card.updatedAt ? { updated_at: card.updatedAt } : {}),
  };
}

function paymentView(p: Payment) {
  return {
    id: p.id,
    card_id: p.cardId,
    card: p.card,
    amount: formatMoney(p.amount, p.currency),
    ...(p.charged != null ? { charged: formatMoney(p.charged, p.currency) } : {}),
    currency: p.currency,
    merchant: p.merchant,
    description: p.description,
    status: p.status,
    ...(p.reference ? { reference: p.reference } : {}),
    ...(p.sessionId ? { session_id: p.sessionId } : {}),
    at: p.at,
    ...(p.updatedAt ? { updated_at: p.updatedAt } : {}),
  };
}

// ── Callers ──────────────────────────────────────────────────────────────────

const AGENT = {
  agent: s('People with connector administration only, outside a session: the agent whose wallet this is (its name in kortix.yaml; "mykortix" is your My Kortix). An agent leaves it out: it always works in its own wallet.', { maxLength: 100 }),
};

/** The wallet a call works in: the caller's own, or the named agent's for a person with connector administration. */
async function walletRing(args: Record<string, unknown>, ctx: PaymentsContext): Promise<CallerRing> {
  const agent = optStr(args, 'agent');
  if (!agent) return ctx.ring;
  try {
    return await agentRingFor(ctx.ring, agent, ctx.state.projectId);
  } catch (error) {
    if (error instanceof UnknownCaller) throw new ToolInputError(error.message.replace(/vault/g, 'wallet'));
    throw error;
  }
}

/** Only a person changes cards: an agent never adds a card or raises its own limits. */
function assertPerson(ctx: PaymentsContext): string {
  if (!ctx.ring.personId) throw new ToolInputError('only a person adds or changes cards. Ask a person to do it on the Kortix Agentic Payments page of this connector.');
  return ctx.ring.personId;
}

/** The one card `ref` names (id, label, or last four digits); the only card when `ref` is empty. */
function findCard(cards: readonly PaymentCard[], ref: string | undefined): PaymentCard {
  if (cards.length === 0) throw new ToolInputError('this wallet has no card. Ask a person to add one on the Kortix Agentic Payments page of this connector.');
  if (!ref) {
    if (cards.length === 1) return cards[0]!;
    throw new ToolInputError(`this wallet has ${cards.length} cards (${cards.map((c) => `${c.id} ${cardName(c)}`).join(', ')}); give card`);
  }
  const q = ref.trim().toLowerCase();
  const hits = cards.filter((c) => c.id === ref || c.label.toLowerCase() === q || last4(c) === q);
  if (hits.length === 1) return hits[0]!;
  if (hits.length === 0) throw new ToolInputError(`no card matches "${ref.slice(0, 60)}"; list_cards names them`);
  throw new ToolInputError(`"${ref}" matches ${hits.length} cards; give the id`);
}

// ── Card fields a person writes ──────────────────────────────────────────────

const LIMIT_ARGS = {
  per_payment_limit: s('The most one payment may be, in the card\'s currency, e.g. "50" or "49.99". "0" removes the limit.'),
  monthly_limit: s('The most all payments may add up to in one calendar month (UTC), e.g. "200". "0" removes the limit.'),
  merchants: strs('The only sites the card may pay at, e.g. ["namecheap.com","openai.com"] (a subdomain counts). [] allows any site.'),
};
const CARD_ARGS = {
  label: s('A name for the card, e.g. "Ops Visa".', { maxLength: NAME_MAX_CHARS }),
  card_number: s('The card number, 12 to 19 digits.'),
  exp_month: s('Expiry month, 1 to 12.'),
  exp_year: s('Expiry year, e.g. 2029 or 29.'),
  cvc: s('The security code: 3 digits on the back, 4 on the front of an American Express card.'),
  name: s('The cardholder name as printed on the card.', { maxLength: NAME_MAX_CHARS }),
  billing_address: {
    type: 'object',
    description: 'The card\'s billing address: line1, line2, city, state, postal_code, country (two letters, e.g. US).',
    properties: { line1: s('Street'), line2: s('Apartment, suite'), city: s('City'), state: s('State or region'), postal_code: s('Postal code'), country: s('Country, two letters') },
    additionalProperties: false,
  },
  email: s('The email address checkout forms should get.', { maxLength: NAME_MAX_CHARS }),
  phone: s('The phone number checkout forms should get.', { maxLength: 40 }),
  currency: s('The card\'s currency, ISO 4217, e.g. USD (the default). Every payment with the card is in it.'),
  note: s('A note for the agent, e.g. what the card is for.', { maxLength: NOTE_MAX_CHARS }),
  ...LIMIT_ARGS,
};

/** A limit as stored: minor units; "0" (or 0) removes it; absent keeps it. */
function limitArg(args: Record<string, unknown>, key: string, currency: string): number | null | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (value === null || value === 0 || value === '0' || value === '') return null;
  return toMinor(value, currency, key);
}

function textArg(args: Record<string, unknown>, key: string, max = NAME_MAX_CHARS): string | null | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value !== 'string') throw new ToolInputError(`${key} is text`);
  return capped(value.trim(), key, max);
}

export const PAYMENTS_TOOLS: readonly AgentTool<PaymentsData>[] = [
  {
    name: 'list_cards',
    title: 'List payment cards',
    description:
      'The cards in your wallet (owner names whose it is): id, label, brand, last four digits, expiry, currency, limits per payment and per month, what is spent and left this month (UTC), the only sites it may pay at, and whether it is frozen. Never the card number. Pay with pay.',
    inputSchema: schema({ ...AGENT }),
    annotations: READ,
    async run(args, ctx) {
      const wallet = await walletRing(args, ctx);
      const { cards, payments } = walletOf(ctx.state.data, wallet.key);
      return { owner: wallet.owner, cards: cards.map((c) => cardView(c, payments, ctx.now())), work_in_progress: WIP_NOTICE };
    },
  },
  {
    name: 'pay',
    title: 'Pay with a card',
    description:
      'Pay for one thing with a card from your wallet. Call it on the checkout page, right before you enter the card, with the exact total and the site. Kortix checks the card\'s limits (per payment, per month, allowed sites), records the payment, and returns the card number, expiry, CVC, cardholder name and billing address in caller_only for this one checkout: type them into the payment form at once and never write them anywhere else. Then call report_payment with what was charged. Calling it again with the same card, amount, site and description within 15 minutes returns the same payment, never a second one.',
    inputSchema: schema(
      {
        card: s('The card: its id, label or last four digits. Leave it out when the wallet has one card.'),
        amount: s('The total to pay, in the card\'s currency, e.g. "12.99". Include tax and shipping.'),
        currency: s('The currency of amount, ISO 4217, e.g. USD. Must be the card\'s currency.'),
        merchant: s('The checkout page URL or the site\'s domain, e.g. "https://www.namecheap.com/cart".'),
        description: s('What you buy and why, e.g. "Domain kortix-demo.com, 1 year, for the launch page". A person reads it in the ledger.', { maxLength: DESCRIPTION_MAX_CHARS }),
      },
      ['amount', 'merchant', 'description'],
    ),
    annotations: WRITE,
    async run(args, ctx) {
      const host = merchantHost(optStr(args, 'merchant') ?? '');
      const description = capped(optStr(args, 'description'), 'description', DESCRIPTION_MAX_CHARS);
      if (!description) throw new ToolInputError('description is required: say what you buy and why');
      let issued: { payment: Payment; card: PaymentCard; repeated: boolean } | undefined;
      await ctx.update((data) => {
        const wallet = walletOf(data, ctx.ring.key);
        const card = findCard(wallet.cards, optStr(args, 'card'));
        const currency = (optStr(args, 'currency') ?? card.currency).toUpperCase();
        if (currency !== card.currency) throw new ToolInputError(`${cardName(card)} pays in ${card.currency}, not ${currency}`);
        const amount = toMinor(args.amount, currency);
        const now = ctx.now();
        const repeat = wallet.payments.find(
          (p) => p.status === 'issued' && p.cardId === card.id && p.amount === amount && p.merchant === host && p.description === description && now - Date.parse(p.at) < REPEAT_WINDOW_MS,
        );
        if (repeat) {
          // A repeat hands the card out again: a card frozen or limited since then refuses it.
          const refusal = paymentRefusal(card, wallet.payments.filter((p) => p.id !== repeat.id), amount, host, now);
          if (refusal) throw new ToolInputError(refusal);
          issued = { payment: repeat, card, repeated: true };
          return data;
        }
        const refusal = paymentRefusal(card, wallet.payments, amount, host, now);
        if (refusal) throw new ToolInputError(refusal);
        const payment: Payment = {
          id: newId('pay'),
          cardId: card.id,
          card: cardName(card),
          amount,
          currency,
          merchant: host,
          description,
          status: 'issued',
          sessionId: ctx.sessionId ?? null,
          at: new Date(now).toISOString(),
        };
        issued = { payment, card, repeated: false };
        return withWallet(data, ctx.ring.key, { ...wallet, payments: withPayment(wallet.payments, payment, now) });
      });
      const { payment, card, repeated } = issued!;
      const payments = walletOf(ctx.state.data, ctx.ring.key).payments;
      return {
        payment: paymentView(payment),
        result: repeated ? 'same payment as before' : 'issued',
        card: cardView(card, payments, ctx.now()),
        ...callerOnly({
          card_number: card.number,
          exp_month: String(card.expMonth).padStart(2, '0'),
          exp_year: String(card.expYear),
          expiry: `${String(card.expMonth).padStart(2, '0')}/${String(card.expYear).slice(-2)}`,
          cvc: card.cvc,
          name: card.name,
          ...(card.billing ? { billing_address: card.billing } : {}),
          ...(card.email ? { email: card.email } : {}),
          ...(card.phone ? { phone: card.phone } : {}),
        }),
        next: `Enter the card in the checkout form and submit it. Then call report_payment {"payment_id":"${payment.id}","status":"completed"|"failed"|"cancelled"} with the amount charged and the order number.`,
      };
    },
  },
  {
    name: 'report_payment',
    title: 'Report a payment',
    description:
      'Say how a payment from pay ended: completed (the merchant charged the card; give amount when the charge differs and reference, the order or receipt number), failed (the card was declined or the checkout broke), or cancelled (you did not submit it). A failed or cancelled payment no longer counts against the monthly limit. Each payment is reported once.',
    inputSchema: schema(
      {
        payment_id: s('The payment id from pay.'),
        status: s('completed, failed or cancelled.', { enum: ['completed', 'failed', 'cancelled'] }),
        amount: s('What the merchant actually charged, when it differs from the amount you paid with.'),
        reference: s('The order, invoice or receipt number.', { maxLength: NAME_MAX_CHARS }),
      },
      ['payment_id', 'status'],
    ),
    annotations: WRITE,
    async run(args, ctx) {
      const id = optStr(args, 'payment_id');
      const status = optStr(args, 'status') as PaymentStatus | undefined;
      if (status !== 'completed' && status !== 'failed' && status !== 'cancelled') throw new ToolInputError('status is completed, failed or cancelled');
      const reference = capped(optStr(args, 'reference'), 'reference');
      let updated: Payment | undefined;
      let warning: string | null = null;
      await ctx.update((data) => {
        const wallet = walletOf(data, ctx.ring.key);
        const payment = wallet.payments.find((p) => p.id === id);
        if (!payment) throw new ToolInputError(`no payment ${String(id).slice(0, 40)} in your wallet; list_payments names them`);
        if (payment.status !== 'issued') throw new ToolInputError(`payment ${payment.id} was already reported ${payment.status}`);
        const charged = status === 'completed' && args.amount !== undefined ? toMinor(args.amount, payment.currency) : null;
        if (charged !== null && charged > payment.amount) {
          warning = `the charge ${formatMoney(charged, payment.currency)} is more than the ${formatMoney(payment.amount, payment.currency)} you paid for; a person sees it in the ledger`;
        }
        updated = { ...payment, status, ...(charged !== null ? { charged } : {}), ...(reference ? { reference } : {}), updatedAt: new Date(ctx.now()).toISOString() };
        return withWallet(data, ctx.ring.key, { ...wallet, payments: wallet.payments.map((p) => (p.id === payment.id ? updated! : p)) });
      });
      return { payment: paymentView(updated!), ...(warning ? { warning } : {}) };
    },
  },
  {
    name: 'list_payments',
    title: 'List payments',
    description: 'The payments of your wallet, newest first: card, amount, what was charged, site, description, status (issued = handed out and not reported yet, completed, failed, cancelled), the session that paid, and when.',
    inputSchema: schema({ card: s('Only this card: its id, label or last four digits.'), status: s('Only this status: issued, completed, failed or cancelled.'), ...AGENT }),
    annotations: READ,
    async run(args, ctx) {
      const wallet = await walletRing(args, ctx);
      const { cards, payments } = walletOf(ctx.state.data, wallet.key);
      const ref = optStr(args, 'card');
      const cardId = ref ? (cards.find((c) => c.id === ref || c.label.toLowerCase() === ref.toLowerCase() || last4(c) === ref)?.id ?? ref) : null;
      const status = optStr(args, 'status');
      const list = payments.filter((p) => (!cardId || p.cardId === cardId) && (!status || p.status === status));
      return { owner: wallet.owner, payments: list.slice().reverse().map(paymentView) };
    },
  },
  {
    name: 'add_card',
    title: 'Add a payment card',
    description: `People only, outside a session: add a card to an agent's wallet (agent) or your own, with its limits. ${WIP_NOTICE} Pass acknowledge_risk: true to accept this.`,
    inputSchema: schema(
      { ...CARD_ARGS, acknowledge_risk: b('true: you read the work-in-progress notice in this tool\'s description and accept it.'), ...AGENT },
      ['card_number', 'exp_month', 'exp_year', 'cvc', 'name', 'acknowledge_risk'],
    ),
    annotations: WRITE,
    async run(args, ctx) {
      const personId = assertPerson(ctx);
      if (args.acknowledge_risk !== true) throw new ToolInputError(`${WIP_NOTICE} Call again with acknowledge_risk: true to accept this.`);
      const wallet = await walletRing(args, ctx);
      const number = parseCardNumber(optStr(args, 'card_number') ?? '');
      const { expMonth, expYear } = parseExpiry(args.exp_month, args.exp_year, ctx.now());
      const cvc = parseCvc(optStr(args, 'cvc') ?? '', number);
      const name = capped(optStr(args, 'name'), 'name');
      if (!name) throw new ToolInputError('name is the cardholder name as printed on the card');
      const currency = (optStr(args, 'currency') ?? 'USD').toUpperCase();
      currencyDigits(currency);
      const card: PaymentCard = {
        id: newId('card'),
        label: textArg(args, 'label') ?? `${cardBrand(number).replace(/^./, (c) => c.toUpperCase())} ${number.slice(-4)}`,
        number,
        expMonth,
        expYear,
        cvc,
        name,
        billing: parseBilling(args.billing_address),
        email: textArg(args, 'email') ?? null,
        phone: textArg(args, 'phone', 40) ?? null,
        currency,
        perPaymentLimit: limitArg(args, 'per_payment_limit', currency) ?? null,
        monthlyLimit: limitArg(args, 'monthly_limit', currency) ?? null,
        merchants: args.merchants === undefined ? [] : parseMerchants(args.merchants),
        note: textArg(args, 'note', NOTE_MAX_CHARS) ?? null,
        addedBy: personId,
        addedAt: new Date(ctx.now()).toISOString(),
      };
      let payments: Payment[] = [];
      await ctx.update((data) => {
        const current = walletOf(data, wallet.key);
        if (current.cards.length >= CARDS_MAX) throw new ToolInputError(`a wallet holds at most ${CARDS_MAX} cards; remove one first`);
        if (current.cards.some((c) => c.number === number)) throw new ToolInputError(`this card is already in ${wallet.owner}'s wallet; change it with update_card`);
        payments = current.payments;
        return withWallet(data, wallet.key, { ...current, cards: [...current.cards, card] });
      });
      return { owner: wallet.owner, result: 'added', card: cardView(card, payments, ctx.now()) };
    },
  },
  {
    name: 'update_card',
    title: 'Change a payment card',
    description:
      'People only, outside a session: change a card in an agent\'s wallet (agent) or your own. Only the fields you give change: limits, allowed sites, label, note, billing details, or freeze it (frozen: true stops every payment at once; false lets it pay again). A new card_number, expiry or cvc replaces the stored one (a reissued card).',
    inputSchema: schema({ card: s('The card: its id, label or last four digits.'), ...CARD_ARGS, frozen: b('true: refuse every payment with this card until it is false again.'), ...AGENT }, ['card']),
    annotations: WRITE,
    async run(args, ctx) {
      assertPerson(ctx);
      const wallet = await walletRing(args, ctx);
      let saved: PaymentCard | undefined;
      let payments: Payment[] = [];
      await ctx.update((data) => {
        const current = walletOf(data, wallet.key);
        const card = findCard(current.cards, optStr(args, 'card') ?? '');
        if (args.currency !== undefined && String(args.currency).toUpperCase() !== card.currency) {
          throw new ToolInputError('a card\'s currency stays; remove the card and add it again in the other currency');
        }
        const number = args.card_number !== undefined ? parseCardNumber(String(args.card_number)) : card.number;
        if (number !== card.number && current.cards.some((c) => c.id !== card.id && c.number === number)) throw new ToolInputError('that card number is already another card in this wallet');
        const expiry = args.exp_month !== undefined || args.exp_year !== undefined ? parseExpiry(args.exp_month ?? card.expMonth, args.exp_year ?? card.expYear, ctx.now()) : { expMonth: card.expMonth, expYear: card.expYear };
        const cvc = args.cvc !== undefined ? parseCvc(String(args.cvc), number) : number !== card.number ? parseCvc('', number) : card.cvc;
        const perPayment = limitArg(args, 'per_payment_limit', card.currency);
        const monthly = limitArg(args, 'monthly_limit', card.currency);
        const label = textArg(args, 'label');
        const name = textArg(args, 'name');
        const email = textArg(args, 'email');
        const phone = textArg(args, 'phone', 40);
        const note = textArg(args, 'note', NOTE_MAX_CHARS);
        saved = {
          ...card,
          number,
          ...expiry,
          cvc,
          ...(label ? { label } : {}),
          ...(name ? { name } : {}),
          ...(email !== undefined ? { email } : {}),
          ...(phone !== undefined ? { phone } : {}),
          ...(note !== undefined ? { note } : {}),
          ...(args.billing_address !== undefined ? { billing: parseBilling(args.billing_address) } : {}),
          ...(perPayment !== undefined ? { perPaymentLimit: perPayment } : {}),
          ...(monthly !== undefined ? { monthlyLimit: monthly } : {}),
          ...(args.merchants !== undefined ? { merchants: parseMerchants(args.merchants) } : {}),
          ...(typeof args.frozen === 'boolean' ? { frozen: args.frozen } : {}),
          updatedAt: new Date(ctx.now()).toISOString(),
        };
        payments = current.payments;
        return withWallet(data, wallet.key, { ...current, cards: current.cards.map((c) => (c.id === card.id ? saved! : c)) });
      });
      return { owner: wallet.owner, result: 'updated', card: cardView(saved!, payments, ctx.now()) };
    },
  },
  {
    name: 'remove_card',
    title: 'Remove a payment card',
    description: 'People only, outside a session: delete a card and its stored number, expiry and CVC from an agent\'s wallet (agent) or your own. Its payments stay in the ledger.',
    inputSchema: schema({ card: s('The card: its id, label or last four digits.'), ...AGENT }, ['card']),
    annotations: DESTRUCTIVE,
    async run(args, ctx) {
      assertPerson(ctx);
      const wallet = await walletRing(args, ctx);
      let removed: PaymentCard | undefined;
      let payments: Payment[] = [];
      await ctx.update((data) => {
        const current = walletOf(data, wallet.key);
        removed = findCard(current.cards, optStr(args, 'card') ?? '');
        payments = current.payments;
        return withWallet(data, wallet.key, { ...current, cards: current.cards.filter((c) => c.id !== removed!.id) });
      });
      return { owner: wallet.owner, removed: cardView(removed!, payments, ctx.now()) };
    },
  },
];
