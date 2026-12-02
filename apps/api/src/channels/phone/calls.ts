import { config } from '../../config';
import { emitIntegrationEvent } from '../../integrations/event-inbox';
import { logger } from '../../lib/logger';
import { signChannelState } from '../core/signed-state';
import { assertPhoneSpendAllowed } from './billing';
import { closePhoneMedia } from './media';
import {
  isPhoneSenderAllowed,
  loadPhoneNumberAccountForNumber,
  normalizeE164,
  type PhoneNumberAccount,
  resolveProjectForPhoneNumber,
  telnyxAccountFor,
  telnyxAccountForConnection,
} from './numbers';
import { phoneChannelOnForProject, phoneEvent, PHONE_VOICEMAIL_EVENT } from './session';
import {
  appendToPhoneCall,
  counterpartReachedNumber,
  insertPhoneCall,
  loadPhoneCallByControlId,
  type PhoneCallRow,
  updatePhoneCall,
} from './store';
import { dialTelnyx, phoneWebhookUrl, telnyxCallAction, TelnyxApiError, telnyxStreamParams } from './telnyx-api';

/**
 * Calls on Telnyx Call Control. One `phone_calls` row per call leg, keyed by
 * its call control id. What a call does is its mode:
 *
 *   agent      the session's own agent talks: the call's audio is bridged to
 *              the voice relay in the session's sandbox (`@kortix/voice`)
 *   stream     the agent's own code takes the call: its audio is relayed to a
 *              WebSocket server the agent runs in its sandbox (`media.ts`)
 *   forward    an inbound call is transferred to another number
 *   voicemail  an inbound call hears a greeting and leaves a recording, whose
 *              transcript reaches the agent as a message
 *   plain      an outbound call the agent drives with commands (say, play,
 *              send_dtmf, transfer, hang up)
 *
 * Every Telnyx event of a call carries `client_state`: the project, the
 * number's account and the mode, so any replica handles any event.
 */

export type PhoneCallMode = 'agent' | 'stream' | 'forward' | 'voicemail' | 'plain';

/** What Telnyx carries through every event of a call, base64 JSON. */
export interface PhoneClientState {
  p: string;
  c: string;
  m: PhoneCallMode;
  /** The session that placed or holds the call. */
  s?: string;
  /** stream mode: the sandbox port and path of the agent's WebSocket server. */
  sp?: number;
  sh?: string;
  /** voicemail: the greeting finished, recording started. */
  r?: 1;
}

export function encodeClientState(state: PhoneClientState): string {
  return Buffer.from(JSON.stringify(state)).toString('base64');
}

export function decodeClientState(value: unknown): PhoneClientState | null {
  if (typeof value !== 'string' || !value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as PhoneClientState;
    return typeof parsed.p === 'string' && typeof parsed.c === 'string' && typeof parsed.m === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

/** The public origin Telnyx reaches this API at (`KORTIX_URL`: the tunnel locally). */
function publicApiOrigin(): string {
  return (config.KORTIX_URL || `http://localhost:${config.PORT}`).replace(/\/+$/, '');
}

/** The media WebSocket URL Telnyx opens for a call: this API, with a signed token naming the call. */
export function phoneMediaUrl(state: PhoneClientState): string {
  const token = signChannelState('phone-media', { ...state }, 6 * 60 * 60 * 1000);
  return `${publicApiOrigin().replace(/^http/, 'ws')}/v1/phone/media?token=${encodeURIComponent(token)}`;
}

const DEFAULT_GREETING = 'Hi, you have reached the voicemail of this number. Please leave a message after the tone.';

export class PhoneCallRefusal extends Error {}

/**
 * Place a call from the number. `replies_only` numbers call only people who
 * texted or called them first. An agent or stream call needs the session it
 * talks from.
 */
export async function placePhoneCall(input: {
  account: PhoneNumberAccount;
  to: string;
  mode: 'agent' | 'stream' | 'plain';
  sessionId: string | null;
  streamPort?: number;
  streamPath?: string;
  detectMachine?: boolean;
  timeoutSecs?: number;
}): Promise<PhoneCallRow> {
  const to = normalizeE164(input.to);
  if (!to) throw new PhoneCallRefusal('`to` is not a phone number: use E.164, like +14155550123');
  const { account } = input;
  if (account.outbound === 'replies_only' && !(await counterpartReachedNumber(account.projectId, account.phoneNumber, to))) {
    throw new PhoneCallRefusal(
      `${to} has not texted or called ${account.phoneNumber}, and this number only answers people who reached it first. A workspace admin can allow first contact on the number (outbound: any).`,
    );
  }
  if ((input.mode === 'agent' || input.mode === 'stream') && !input.sessionId) {
    throw new PhoneCallRefusal(`a ${input.mode} call talks from a session: place it from inside a session`);
  }
  // A number of the workspace's own Telnyx account is billed there, not to credits.
  const refusal = account.managed ? await assertPhoneSpendAllowed(account.projectId) : null;
  if (refusal) throw new PhoneCallRefusal(refusal);
  const state: PhoneClientState = {
    p: account.projectId,
    c: account.connectionId,
    m: input.mode,
    ...(input.sessionId ? { s: input.sessionId } : {}),
    ...(input.mode === 'stream' ? { sp: input.streamPort ?? 8090, sh: input.streamPath ?? '/' } : {}),
  };
  const leg = await dialTelnyx(await telnyxAccountFor(account), {
    from: account.phoneNumber,
    to,
    clientState: encodeClientState(state),
    ...(input.mode === 'plain' ? {} : { streamUrl: phoneMediaUrl(state) }),
    detectMachine: input.detectMachine,
    timeoutSecs: input.timeoutSecs,
  });
  return insertPhoneCall({
    projectId: account.projectId,
    connectionId: account.connectionId,
    number: account.phoneNumber,
    counterpart: to,
    direction: 'outbound',
    mode: input.mode,
    status: 'ringing',
    callControlId: leg.call_control_id,
    callSessionId: leg.call_session_id,
    callLegId: leg.call_leg_id,
    sessionId: input.sessionId,
  });
}

/** One Telnyx call event (`call.*`), after the webhook verified its signature. */
export async function handlePhoneCallEvent(eventType: string, payload: Record<string, any>, occurredAt: string): Promise<void> {
  const cc = String(payload.call_control_id ?? '');
  if (!cc) return;
  if (eventType === 'call.initiated' && payload.direction === 'incoming') {
    await handleIncomingCall(payload);
    return;
  }
  const state = decodeClientState(payload.client_state);
  const row = await loadPhoneCallByControlId(cc);
  switch (eventType) {
    case 'call.answered': {
      const answered = await updatePhoneCall(cc, { status: 'answered', answeredAt: new Date(occurredAt) });
      if (!answered || !state) return;
      if (state.m === 'forward' || state.m === 'voicemail') await afterInboundAnswer(answered, state);
      return;
    }
    case 'call.speak.ended':
      // The voicemail greeting finished: record the message, with a transcript.
      if (state?.m === 'voicemail' && !state.r) {
        const telnyx = row ? await telnyxAccountForConnection(row.projectId, row.connectionId) : null;
        if (!telnyx) return;
        await telnyxCallAction(telnyx, cc, 'record_start', {
          format: 'mp3',
          channels: 'single',
          play_beep: true,
          max_length: 180,
          timeout_secs: 8,
          transcription: true,
          transcription_engine: 'B',
          client_state: encodeClientState({ ...state, r: 1 }),
        }).catch((err) => logger.warn('[phone] voicemail record_start failed', { cc, error: String(err) }));
      }
      return;
    case 'call.machine.detection.ended':
    case 'call.machine.premium.detection.ended': {
      const result = String(payload.result ?? '');
      await updatePhoneCall(cc, { answeredBy: result.startsWith('human') ? 'human' : result.startsWith('machine') ? 'machine' : 'not_sure' });
      return;
    }
    case 'call.dtmf.received':
      await appendToPhoneCall(cc, 'transcript', { who: 'caller', text: `[pressed ${String(payload.digit ?? '')}]`, at: occurredAt });
      return;
    case 'call.recording.saved': {
      await appendToPhoneCall(cc, 'recordings', {
        id: String(payload.recording_id ?? ''),
        duration_ms: typeof payload.recording_duration_millis === 'number' ? payload.recording_duration_millis : null,
        at: occurredAt,
      });
      return;
    }
    case 'call.recording.transcription.saved': {
      // Telnyx names the audio channel first ("Channel 0: …"): the words are what follow.
      const text = String(payload.transcription_text ?? '').replace(/^\s*Channel \d+:\s*/i, '').trim();
      // A recording holds both sides of the call: its transcript is the recording's, not one speaker's.
      if (row && text) await appendToPhoneCall(cc, 'transcript', { who: state?.m === 'voicemail' ? 'caller' : 'recording', text, at: occurredAt });
      if (row && state?.m === 'voicemail') {
        await emitIntegrationEvent(
          phoneEvent(
            row.projectId,
            PHONE_VOICEMAIL_EVENT,
            {
              number: row.number,
              from: row.counterpart,
              message_id: `voicemail-${row.callId}`,
              text,
              media: [],
              voicemail: {
                duration_ms: typeof payload.recording_duration_millis === 'number' ? payload.recording_duration_millis : null,
                recording_id: typeof payload.recording_id === 'string' ? payload.recording_id : null,
                call_id: row.callId,
              },
            },
            occurredAt,
          ),
        );
      }
      return;
    }
    case 'call.hangup': {
      await updatePhoneCall(cc, {
        status: 'ended',
        endedAt: new Date(occurredAt),
        hangupCause: String(payload.hangup_cause ?? '').slice(0, 64) || null,
      });
      closePhoneMedia(cc, 'call ended');
      return;
    }
    case 'call.cost': {
      const amount = Number(payload.total_cost ?? payload.cost?.amount ?? payload.amount);
      if (!Number.isFinite(amount)) return;
      // The cost shown on the row; billing charges Telnyx's detail records (billing.ts).
      await updatePhoneCall(cc, { costUsd: amount });
      return;
    }
    default:
      return;
  }
}

/** An incoming call to one of our numbers: what its number says it does. */
async function handleIncomingCall(payload: Record<string, any>): Promise<void> {
  const cc = String(payload.call_control_id);
  const number = normalizeE164(payload.to);
  const from = normalizeE164(payload.from) ?? String(payload.from ?? 'unknown');
  const projectId = number ? await resolveProjectForPhoneNumber(number) : null;
  // Another environment's number, or none: not ours to answer.
  if (!number || !projectId) return;
  const account = await loadPhoneNumberAccountForNumber(projectId, number);
  if (!account) return;
  const telnyx = await telnyxAccountFor(account);
  if (!(await phoneChannelOnForProject(projectId)) || !isPhoneSenderAllowed(from, account.senderPolicy) || account.inboundCalls === 'reject') {
    await telnyxCallAction(telnyx, cc, 'reject', { cause: 'CALL_REJECTED' }).catch(() => undefined);
    return;
  }
  const mode: PhoneCallMode = account.inboundCalls === 'agent' ? 'agent' : account.inboundCalls;
  await insertPhoneCall({
    projectId,
    connectionId: account.connectionId,
    number,
    counterpart: from,
    direction: 'inbound',
    mode,
    status: 'ringing',
    callControlId: cc,
    callSessionId: typeof payload.call_session_id === 'string' ? payload.call_session_id : null,
    callLegId: typeof payload.call_leg_id === 'string' ? payload.call_leg_id : null,
    sessionId: null,
  });
  const state: PhoneClientState = { p: projectId, c: account.connectionId, m: mode };
  const answer = {
    client_state: encodeClientState(state),
    ...(phoneWebhookUrl() ? { webhook_url: phoneWebhookUrl(), webhook_url_method: 'POST' } : {}),
    ...(mode === 'agent' ? telnyxStreamParams(phoneMediaUrl(state)) : {}),
  };
  if (mode === 'agent') {
    // The conversation's session hears that a call started; the media bridge
    // waits for that session and connects the call to its voice.
    await emitIntegrationEvent(
      phoneEvent(projectId, 'phone.call.incoming', {
        number,
        from,
        message_id: `call-${cc}`,
        text: `Incoming phone call from ${from}.`,
        media: [],
        call: { call_control_id: cc },
      }),
    );
  }
  await telnyxCallAction(telnyx, cc, 'answer', answer).catch((err) => {
    logger.warn('[phone] answer failed', { cc, error: err instanceof TelnyxApiError ? err.message : String(err) });
  });
}

async function afterInboundAnswer(call: PhoneCallRow, state: PhoneClientState): Promise<void> {
  const account = await loadPhoneNumberAccountForNumber(call.projectId, call.number);
  if (!account) return;
  const telnyx = await telnyxAccountFor(account);
  if (state.m === 'forward' && account.forwardTo) {
    await telnyxCallAction(telnyx, call.callControlId, 'transfer', { to: account.forwardTo, from: account.phoneNumber }).catch((err) =>
      logger.warn('[phone] forward failed', { error: String(err) }),
    );
    return;
  }
  if (state.m === 'voicemail' || (state.m === 'forward' && !account.forwardTo)) {
    await telnyxCallAction(telnyx, call.callControlId, 'speak', {
      payload: account.greeting ?? DEFAULT_GREETING,
      voice: 'female',
      language: 'en-US',
      client_state: encodeClientState({ ...state, m: 'voicemail' }),
    }).catch((err) => logger.warn('[phone] voicemail greeting failed', { error: String(err) }));
  }
}
