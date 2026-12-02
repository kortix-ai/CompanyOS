export { PHONE_ACTION_ORIGIN, isPhoneActionUrl } from '../../connectors/phone-host';
import { signChannelState, verifyChannelState } from '../core/signed-state';
import { assertPhoneSpendAllowed, chargePhoneMessage } from './billing';
import { PhoneCallRefusal, placePhoneCall } from './calls';
import { listPhoneNumberAccounts, loadPhoneNumberAccount, normalizeE164, type PhoneNumberAccount } from './numbers';
import {
  counterpartReachedNumber,
  getPhoneMessage,
  listPhoneCalls,
  listPhoneConversations,
  listPhoneMessages,
  loadPhoneCall,
  type PhoneCallRow,
  type PhoneMessageRow,
  storePhoneMessage,
} from './store';
import { getTelnyxRecording, sendTelnyxMessage, telnyxCallAction, TelnyxApiError } from './telnyx-api';

/**
 * The `kortix_phone` connector's actions, served inside this API process.
 *
 * The connector's base URL is {@link PHONE_ACTION_ORIGIN}, an identity and not
 * an address: `connectors/egress.ts` hands every request for it to
 * {@link dispatchPhoneAction}, and the name does not resolve in DNS. The
 * gateway authorizes the call (grant, rules, approvals) and signs a
 * short-lived bearer token naming the project, the number's account and the
 * calling session (`mintPhoneActionToken`). The number, the project and the
 * session come only from that token, never from the arguments, so a
 * connector a user points at this origin reaches nothing.
 */

const TOKEN_TTL_MS = 10 * 60 * 1000;

interface ActionClaims {
  p: string;
  c: string;
  s: string | null;
}

export function mintPhoneActionToken(claims: ActionClaims): string {
  return signChannelState('phone-action', { ...claims }, TOKEN_TTL_MS);
}

class ActionError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export async function dispatchPhoneAction(req: Request): Promise<Response> {
  const bearer = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  const claims = verifyChannelState('phone-action', bearer) as (ActionClaims & Record<string, unknown>) | null;
  if (!claims || typeof claims.p !== 'string' || typeof claims.c !== 'string') {
    return json(401, { error: 'this action runs only through the Kortix connector gateway' });
  }
  const account = await loadPhoneNumberAccount(claims.p, claims.c);
  if (!account) return json(404, { error: 'the phone number of this account was removed' });
  const url = new URL(req.url);
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const query = Object.fromEntries(url.searchParams.entries());
  let body: Record<string, unknown> = {};
  if (req.method !== 'GET' && req.method !== 'DELETE') {
    try {
      body = ((await req.json()) as Record<string, unknown>) ?? {};
    } catch {
      body = {};
    }
  }
  const args = { ...query, ...body };
  try {
    return json(200, await route(req.method, parts, args, account, typeof claims.s === 'string' ? claims.s : null));
  } catch (err) {
    if (err instanceof ActionError) return json(err.status, { error: err.message });
    if (err instanceof PhoneCallRefusal) return json(422, { error: err.message });
    if (err instanceof TelnyxApiError) return json(err.status && err.status < 500 ? 422 : 502, { error: `the carrier refused: ${err.message}` });
    throw err;
  }
}

function str(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  return typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : undefined;
}

function int(args: Record<string, unknown>, key: string, fallback: number, max: number): number {
  const n = Number(args[key]);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), max) : fallback;
}

function e164(args: Record<string, unknown>, key: string): string {
  const n = normalizeE164(args[key]);
  if (!n) throw new ActionError(400, `\`${key}\` is not a phone number: use E.164, like +14155550123`);
  return n;
}

async function route(method: string, parts: string[], args: Record<string, unknown>, account: PhoneNumberAccount, sessionId: string | null): Promise<unknown> {
  const [head, id, sub] = parts;
  if (method === 'GET' && head === 'number') return numberView(account);
  if (method === 'GET' && head === 'numbers') return { numbers: (await listPhoneNumberAccounts(account.projectId)).map(numberView) };

  if (head === 'messages') {
    if (method === 'POST' && !id) return sendMessage(account, args, sessionId);
    if (method === 'GET' && id === 'wait') return waitForMessage(account, args);
    if (method === 'GET' && id) {
      const row = await getPhoneMessage(account.projectId, account.phoneNumber, id);
      if (!row) throw new ActionError(404, 'no such message on this number');
      return messageView(row);
    }
  }
  if (head === 'conversations' && method === 'GET') {
    if (!id) return { conversations: await listPhoneConversations({ projectId: account.projectId, number: account.phoneNumber, limit: int(args, 'limit', 20, 100) }) };
    const counterpart = normalizeE164(id);
    if (!counterpart) throw new ActionError(400, '`counterpart` is not a phone number: use E.164');
    const before = str(args, 'before');
    const rows = await listPhoneMessages({
      projectId: account.projectId,
      number: account.phoneNumber,
      counterpart,
      before: before ? new Date(before) : undefined,
      limit: int(args, 'limit', 30, 200),
    });
    const calls = await listPhoneCalls({ projectId: account.projectId, number: account.phoneNumber, counterpart, limit: 10 });
    return { number: account.phoneNumber, counterpart, messages: rows.reverse().map(messageView), recent_calls: calls.map(callView) };
  }

  if (head === 'calls') {
    if (method === 'POST' && !id) {
      const mode = str(args, 'mode') ?? 'agent';
      if (mode !== 'agent' && mode !== 'stream' && mode !== 'plain') throw new ActionError(400, '`mode` is agent, stream or plain');
      const row = await placePhoneCall({
        account,
        to: e164(args, 'to'),
        mode,
        sessionId,
        streamPort: args.stream_port === undefined ? undefined : int(args, 'stream_port', 8090, 65535),
        streamPath: str(args, 'stream_path'),
        detectMachine: args.detect_machine === true || args.detect_machine === 'true',
        timeoutSecs: int(args, 'timeout_secs', 30, 120),
      });
      return { ...callView(row), note: callNote(row.mode) };
    }
    if (method === 'GET' && !id) {
      const counterpart = str(args, 'counterpart');
      return {
        calls: (
          await listPhoneCalls({
            projectId: account.projectId,
            number: account.phoneNumber,
            counterpart: counterpart ? (normalizeE164(counterpart) ?? undefined) : undefined,
            limit: int(args, 'limit', 20, 100),
          })
        ).map(callView),
      };
    }
    const call = id ? await loadPhoneCall(account.projectId, id) : null;
    if (!call || call.number !== account.phoneNumber) throw new ActionError(404, 'no such call on this number');
    if (method === 'GET') return { ...callView(call), transcript: call.transcript, recordings: call.recordings };
    if (call.status === 'ended') throw new ActionError(409, 'the call has ended');
    return callCommand(call, sub ?? '', args, account);
  }

  if (head === 'voicemails' && method === 'GET') {
    const rows = await listPhoneCalls({ projectId: account.projectId, number: account.phoneNumber, voicemailOnly: true, limit: int(args, 'limit', 20, 100) });
    return { voicemails: rows.map((r) => ({ ...callView(r), transcript: r.transcript, recordings: r.recordings })) };
  }

  if (head === 'recordings' && method === 'GET' && id) {
    // Only a recording of one of this number's calls.
    const calls = await listPhoneCalls({ projectId: account.projectId, number: account.phoneNumber, limit: 500 });
    if (!calls.some((c) => c.recordings.some((r: { id: string }) => r.id === id))) throw new ActionError(404, 'no such recording on this number');
    return getTelnyxRecording(id);
  }

  throw new ActionError(404, `no phone action ${method} /${parts.join('/')}`);
}

async function sendMessage(account: PhoneNumberAccount, args: Record<string, unknown>, sessionId: string | null) {
  const to = e164(args, 'to');
  const text = str(args, 'text') ?? '';
  const mediaUrls = Array.isArray(args.media_urls) ? args.media_urls.filter((u): u is string => typeof u === 'string' && /^https:\/\//.test(u)).slice(0, 10) : [];
  if (!text && mediaUrls.length === 0) throw new ActionError(400, 'send `text`, `media_urls`, or both');
  if (text.length > 1600) throw new ActionError(400, `a text holds up to 1,600 characters; this one has ${text.length}`);
  if (account.outbound === 'replies_only' && !(await counterpartReachedNumber(account.projectId, account.phoneNumber, to))) {
    throw new ActionError(
      422,
      `${to} has not texted or called ${account.phoneNumber}, and this number only answers people who reached it first. A workspace admin can allow first contact on the number (outbound: any).`,
    );
  }
  const refusal = await assertPhoneSpendAllowed(account.projectId);
  if (refusal) throw new ActionError(402, refusal);
  const sent = await sendTelnyxMessage({ from: account.phoneNumber, to, text, mediaUrls });
  const { row } = await storePhoneMessage({
    projectId: account.projectId,
    connectionId: account.connectionId,
    number: account.phoneNumber,
    counterpart: to,
    direction: 'outbound',
    providerMessageId: sent.id,
    text,
    media: mediaUrls.map((url) => ({ url, content_type: null, size: null })),
    status: sent.status ?? 'queued',
    parts: sent.parts,
    sessionId,
    costUsd: sent.cost?.amount ?? null,
  });
  await chargePhoneMessage(row);
  return messageView(row);
}

/** Wait up to `timeout_secs` (≤ 60) for an inbound text, newest after `since`: a verification code, a reply. */
async function waitForMessage(account: PhoneNumberAccount, args: Record<string, unknown>) {
  const timeoutMs = int(args, 'timeout_secs', 30, 60) * 1000;
  const since = str(args, 'since') ? new Date(str(args, 'since')!) : new Date(Date.now() - 5_000);
  const from = str(args, 'from') ? normalizeE164(str(args, 'from')) : null;
  const contains = str(args, 'contains')?.toLowerCase();
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const rows = await listPhoneMessages({ projectId: account.projectId, number: account.phoneNumber, counterpart: from ?? undefined, limit: 20 });
    const hit = rows.find((r) => r.direction === 'inbound' && r.createdAt > since && (!contains || r.text.toLowerCase().includes(contains)));
    if (hit) return { ...messageView(hit), codes: codesIn(hit.text) };
    if (Date.now() >= deadline) return { message: null, waited_secs: Math.round(timeoutMs / 1000) };
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  }
}

/** The one-time codes in a text: 4 to 8 digits, or 6 to 8 letters and digits with a digit. */
export function codesIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\b\d{4,8}\b/g)) out.add(m[0]);
  for (const m of text.matchAll(/\b(?=[A-Z0-9]*\d)[A-Z0-9]{6,8}\b/g)) out.add(m[0]);
  return [...out];
}

async function callCommand(call: PhoneCallRow, command: string, args: Record<string, unknown>, account: PhoneNumberAccount) {
  const cc = call.callControlId;
  switch (command) {
    case 'hangup':
      await telnyxCallAction(cc, 'hangup');
      return { ok: true };
    case 'dtmf': {
      const digits = str(args, 'digits') ?? '';
      if (!/^[0-9*#wW]{1,64}$/.test(digits)) throw new ActionError(400, '`digits` are 0-9, *, # and w (a half-second pause), up to 64');
      await telnyxCallAction(cc, 'send_dtmf', { digits, duration_millis: 250 });
      return { ok: true };
    }
    case 'say': {
      const text = str(args, 'text');
      if (!text) throw new ActionError(400, 'send `text` to say');
      await telnyxCallAction(cc, 'speak', {
        payload: text.slice(0, 3000),
        voice: str(args, 'voice') ?? 'female',
        language: str(args, 'language') ?? 'en-US',
      });
      return { ok: true };
    }
    case 'play': {
      const audioUrl = str(args, 'audio_url');
      if (!audioUrl || !/^https:\/\//.test(audioUrl)) throw new ActionError(400, '`audio_url` is an https URL of an mp3 or wav file');
      await telnyxCallAction(cc, 'playback_start', { audio_url: audioUrl, loop: int(args, 'loop', 1, 10) });
      return { ok: true };
    }
    case 'transfer': {
      const to = e164(args, 'to');
      await telnyxCallAction(cc, 'transfer', { to, from: account.phoneNumber });
      return { ok: true };
    }
    case 'bridge': {
      const other = await loadPhoneCall(account.projectId, str(args, 'other_call_id') ?? '');
      if (!other || other.status === 'ended') throw new ActionError(404, '`other_call_id` is not a live call of this workspace');
      await telnyxCallAction(cc, 'bridge', { call_control_id: other.callControlId });
      return { ok: true };
    }
    case 'record': {
      const action = str(args, 'action') ?? 'start';
      if (action === 'stop') await telnyxCallAction(cc, 'record_stop');
      else await telnyxCallAction(cc, 'record_start', { format: 'mp3', channels: 'dual', transcription: true, transcription_engine: 'B' });
      return { ok: true, recording: action !== 'stop' };
    }
    default:
      throw new ActionError(404, `no call command "${command}"`);
  }
}

function callNote(mode: string): string {
  if (mode === 'agent') return 'Your call voice talks on this call once they answer; its lines appear in this session.';
  if (mode === 'stream') return 'Kortix connects the call audio to your WebSocket server in this sandbox once they answer (PCM16LE, 16 kHz).';
  return 'Drive the call with say, play, send_dtmf, transfer and hangup. get_call shows its status.';
}

function numberView(a: PhoneNumberAccount) {
  return {
    connection_id: a.connectionId,
    phone_number: a.phoneNumber,
    label: a.label,
    country: a.country,
    type: a.numberType,
    owner: a.ownerType === 'member' ? 'only me' : 'workspace',
    agent: a.agentName,
    inbound_calls: a.inboundCalls,
    forward_to: a.forwardTo,
    outbound: a.outbound,
    sender_policy: { mode: a.senderPolicy.mode, allowed_numbers: a.senderPolicy.allowedNumbers },
  };
}

function messageView(r: PhoneMessageRow) {
  return {
    message_id: r.messageId,
    provider_message_id: r.providerMessageId,
    direction: r.direction,
    from: r.direction === 'inbound' ? r.counterpart : r.number,
    to: r.direction === 'inbound' ? r.number : r.counterpart,
    text: r.text,
    media: r.media,
    status: r.status,
    error: r.error,
    parts: r.parts,
    at: r.createdAt.toISOString(),
  };
}

function callView(r: PhoneCallRow) {
  return {
    call_id: r.callId,
    direction: r.direction,
    from: r.direction === 'inbound' ? r.counterpart : r.number,
    to: r.direction === 'inbound' ? r.number : r.counterpart,
    mode: r.mode,
    status: r.status,
    answered_by: r.answeredBy,
    hangup_cause: r.hangupCause,
    started_at: r.createdAt.toISOString(),
    answered_at: r.answeredAt?.toISOString() ?? null,
    ended_at: r.endedAt?.toISOString() ?? null,
    duration_secs: r.answeredAt && r.endedAt ? Math.round((r.endedAt.getTime() - r.answeredAt.getTime()) / 1000) : null,
  };
}
