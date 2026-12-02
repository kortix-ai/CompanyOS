import { createRoute, z } from '@hono/zod-openapi';
import { errors, json, makeOpenApiApp } from '../../openapi';
import { emitIntegrationEvent } from '../../integrations/event-inbox';
import { logger } from '../../lib/logger';
import { bindIntegrationPrincipal } from '../../shared/audit-scope';
import { decodeClientState, handlePhoneCallEvent } from './calls';
import {
  isPhoneSenderAllowed,
  loadPhoneNumberAccount,
  loadPhoneNumberAccountForNumber,
  normalizeE164,
  type PhoneNumberAccount,
  resolveProjectForPhoneNumber,
  telnyxAccountFor,
} from './numbers';
import { phoneChannelOnForProject, phoneEvent, PHONE_MESSAGE_EVENT } from './session';
import { countInboundPhoneMessages, loadPhoneCallByControlId, storePhoneMessage, updatePhoneMessage } from './store';
import { recordChannelFailure } from '../core/delivery-health';
import { managedTelnyxAccount, telnyxMessage, telnyxSignatureValid } from './telnyx-api';

export const phoneWebhookApp = makeOpenApiApp();

/** Texts per hour from one person that start agent turns. */
const TEXTS_PER_HOUR = 30;
/** The same, when the other side is a Kortix number: an agent. */
const AGENT_PEER_TEXTS_PER_HOUR = 10;

/**
 * Telnyx's webhook for every number: messages (`message.*`) and calls
 * (`call.*`). Each environment's messaging profile and Call Control app point
 * here, and one Telnyx account signs every event with its Ed25519 key.
 */
export function registerPhoneWebhookRoutes(): void {
  phoneWebhookApp.openapi(
    createRoute({
      method: 'post',
      path: '/telnyx',
      tags: ['channels'],
      summary: 'Telnyx message and call webhook (Ed25519 signature verified)',
      request: { body: { content: { 'application/json': { schema: z.any() } } } },
      responses: {
        200: json(
          z.object({
            ok: z.boolean(),
            ignored: z.boolean().optional().describe("True when the event needs nothing from this API: another environment's number, the channel off, or an event Kortix does not use."),
            duplicate: z.boolean().optional().describe('True when this message was already stored: a Telnyx retry.'),
          }),
          'Accepted',
        ),
        ...errors(400, 401, 500),
      },
    }),
    async (c) => {
      const rawBody = await c.req.text();
      const signature = c.req.header('telnyx-signature-ed25519') ?? '';
      const timestamp = c.req.header('telnyx-timestamp') ?? '';
      let body: any;
      try {
        body = JSON.parse(rawBody);
      } catch {
        return c.json({ error: 'Invalid JSON' }, 400);
      }
      const eventTypeForKey = String(body?.data?.event_type ?? '');
      const payloadForKey = (body?.data?.payload ?? {}) as Record<string, any>;
      const key = await expectedSigningKey(eventTypeForKey, payloadForKey);
      if (!telnyxSignatureValid(rawBody, signature, timestamp, key)) {
        logger.warn('[phone-webhook] signature verification failed', { hasSignature: Boolean(signature) });
        return c.json({ error: 'Invalid signature' }, 401);
      }
      const eventType = String(body?.data?.event_type ?? '');
      const payload = body?.data?.payload;
      const occurredAt = String(body?.data?.occurred_at ?? new Date().toISOString());
      if (!eventType || !payload || typeof payload !== 'object') return c.json({ error: 'Missing data.event_type or data.payload' }, 400);

      try {
        if (eventType.startsWith('call.')) {
          await handlePhoneCallEvent(eventType, payload, occurredAt);
          return c.json({ ok: true });
        }
        if (eventType === 'message.received') return c.json(await receiveMessage(payload));
        if (eventType === 'message.sent' || eventType === 'message.finalized') {
          const m = telnyxMessage(payload);
          // The cost shown on the row; billing charges Telnyx's detail record (billing.ts).
          const row = await updatePhoneMessage(m.id, {
            status: m.status ?? undefined,
            error: m.errors.length ? m.errors.join('; ').slice(0, 500) : null,
            parts: m.parts,
            costUsd: m.cost?.amount ?? null,
          });
          return c.json({ ok: true, ...(row ? {} : { ignored: true }) });
        }
        return c.json({ ok: true, ignored: true });
      } catch (error) {
        // Telnyx retries a 5xx: the event is handled again.
        logger.error('[phone-webhook] event failed', { eventType, error: error instanceof Error ? error.message : String(error) });
        return c.json({ error: 'handling failed' }, 500);
      }
    },
  );
}

/**
 * The webhook key that must have signed this event: the key of the Telnyx
 * account that holds the number or call the event is about. A number Kortix
 * bought is Kortix's account; a number of a workspace's own Telnyx account is
 * that account. So a workspace's own key never vouches for an event about
 * another workspace's number, or about a call of another number. An event
 * about a number this environment does not hold must be Kortix's (it is then
 * ignored).
 */
async function expectedSigningKey(eventType: string, payload: Record<string, any>): Promise<string | null> {
  const managedKey = managedTelnyxAccount()?.publicKey ?? null;
  const byNumber = async (value: unknown) => {
    const number = normalizeE164(value);
    const projectId = number ? await resolveProjectForPhoneNumber(number) : null;
    return projectId ? loadPhoneNumberAccountForNumber(projectId, number!) : null;
  };
  let account: PhoneNumberAccount | null = null;
  if (eventType.startsWith('message.')) {
    const m = telnyxMessage(payload);
    account = await byNumber(eventType === 'message.received' ? m.to[0] : m.from);
  } else if (eventType === 'call.initiated' && payload.direction === 'incoming') {
    account = await byNumber(payload.to);
  } else if (eventType.startsWith('call.')) {
    const state = decodeClientState(payload.client_state);
    const row = state ? null : await loadPhoneCallByControlId(String(payload.call_control_id ?? ''));
    const owner = state ? { p: state.p, c: state.c } : row ? { p: row.projectId, c: row.connectionId } : null;
    account = owner ? await loadPhoneNumberAccount(owner.p, owner.c) : null;
  }
  if (!account || account.managed) return managedKey;
  return (await telnyxAccountFor(account).catch(() => null))?.publicKey ?? null;
}

/** An inbound text: stored and handed to the conversation's session. */
async function receiveMessage(payload: Record<string, unknown>): Promise<{ ok: true; ignored?: true; duplicate?: true }> {
  const m = telnyxMessage(payload);
  const number = normalizeE164(m.to[0]);
  const from = normalizeE164(m.from);
  if (!number || !from || !m.id) return { ok: true, ignored: true };
  const projectId = await resolveProjectForPhoneNumber(number);
  if (!projectId || !(await phoneChannelOnForProject(projectId))) return { ok: true, ignored: true };
  const account = await loadPhoneNumberAccountForNumber(projectId, number);
  if (!account) return { ok: true, ignored: true };
  bindIntegrationPrincipal('telnyx', { projectId });

  // Stored whoever sent it: Telnyx bills a received text either way, and billing.ts charges its record.
  const { inserted } = await storePhoneMessage({
    projectId,
    connectionId: account.connectionId,
    number,
    counterpart: from,
    direction: 'inbound',
    providerMessageId: m.id,
    text: m.text,
    media: m.media,
    status: 'received',
    parts: m.parts,
    sessionId: null,
    costUsd: m.cost?.amount ?? null,
  });
  if (!inserted) return { ok: true, duplicate: true };
  // STOP, HELP and START are the carrier's: Telnyx answers and blocks them itself.
  if (/^\s*(stop|stopall|unsubscribe|cancel|end|quit|help|info|start)\s*$/i.test(m.text)) return { ok: true, ignored: true };
  if (!isPhoneSenderAllowed(from, account.senderPolicy)) return { ok: true, ignored: true };
  // Two agents texting each other never stop on their own: past the cap, a
  // conversation's texts are stored but start no agent turn for the hour.
  const cap = (await resolveProjectForPhoneNumber(from)) ? AGENT_PEER_TEXTS_PER_HOUR : TEXTS_PER_HOUR;
  if ((await countInboundPhoneMessages(projectId, number, from, new Date(Date.now() - 60 * 60_000))) > cap) {
    await recordChannelFailure({
      projectId,
      platform: 'phone',
      workspaceId: number,
      code: 'phone_conversation_rate_limited',
      message: `${from} sent more than ${cap} texts in an hour: the agent reads them again after the hour. Its texts are kept.`,
    });
    return { ok: true, ignored: true };
  }
  await emitIntegrationEvent(
    phoneEvent(projectId, PHONE_MESSAGE_EVENT, { number, from, message_id: m.id, text: m.text, media: m.media }, m.received_at ?? undefined),
  );
  return { ok: true };
}
