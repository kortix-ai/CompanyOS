/**
 * Telnyx, the phone channel's carrier: numbers (search, order, release),
 * text messages (SMS/MMS), Call Control commands and the webhook signature.
 *
 * One Kortix account (`TELNYX_API_KEY`). Each environment has its own
 * messaging profile and Call Control app, so a number's events reach the
 * environment that bought it. Every request carries a timeout; a refusal is a
 * `TelnyxApiError` with Telnyx's own reason.
 */
import { createPublicKey, verify } from 'node:crypto';
import { config } from '../../config';

const TELNYX_REQUEST_TIMEOUT_MS = 15_000;
/** A webhook signed further than this from now is refused: a replay. */
const SIGNATURE_WINDOW_S = 5 * 60;

export class TelnyxApiError extends Error {
  readonly status: number | null;
  readonly code: string | null;
  readonly path: string;

  constructor(input: { message: string; status: number | null; code: string | null; path: string }) {
    super(input.message);
    this.name = 'TelnyxApiError';
    this.status = input.status;
    this.code = input.code;
    this.path = input.path;
  }
}

/**
 * Where Telnyx reports a call's and a message's events: this API. Passed on
 * every dial, answer and send, so an event never goes to the URL Telnyx cached
 * for the app before a local tunnel moved (it kept the old one for minutes).
 */
export function phoneWebhookUrl(): string | undefined {
  return config.KORTIX_URL ? `${config.KORTIX_URL.replace(/\/+$/, '')}/v1/webhooks/phone/telnyx` : undefined;
}

/** Whether this server can add numbers: a key and this environment's profiles. */
export function telnyxConfigured(): boolean {
  return Boolean(config.TELNYX_API_KEY && config.TELNYX_MESSAGING_PROFILE_ID && config.TELNYX_CALL_CONTROL_APP_ID);
}

/** Telnyx's readable reason for a refused request, or null. */
export function telnyxRefusal(err: unknown): string | null {
  return err instanceof TelnyxApiError ? err.message : null;
}

type Query = Record<string, string | number | boolean | string[] | undefined>;

function queryString(query: Query | undefined): string {
  if (!query) return '';
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const v of value) params.append(`${key}[]`, v);
    else params.set(key, String(value));
  }
  const s = params.toString();
  return s ? `?${s}` : '';
}

async function telnyxRequest<T>(
  path: string,
  init: { method?: string; body?: unknown; query?: Query } = {},
): Promise<T> {
  const apiKey = config.TELNYX_API_KEY;
  if (!apiKey) throw new TelnyxApiError({ message: 'Telnyx is not configured on this server', status: null, code: null, path });
  const url = `${config.TELNYX_API_URL.replace(/\/+$/, '')}${path}${queryString(init.query)}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TELNYX_REQUEST_TIMEOUT_MS);
  let res: Response;
  let text: string;
  try {
    res = await fetch(url, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
        ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: controller.signal,
    });
    // Inside the timeout: a body that never finishes must not hold the caller.
    text = await res.text();
  } catch (err) {
    const timedOut = controller.signal.aborted;
    throw new TelnyxApiError({
      message: timedOut ? 'Telnyx request timed out' : err instanceof Error ? err.message : 'Telnyx request failed',
      status: timedOut ? 504 : null,
      code: null,
      path,
    });
  } finally {
    clearTimeout(timeout);
  }
  let data: any = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    const first = Array.isArray(data?.errors) ? data.errors[0] : null;
    const reason = [first?.title, first?.detail].filter((s) => typeof s === 'string' && s).join(': ');
    throw new TelnyxApiError({
      message: reason || `Telnyx answered ${res.status}`,
      status: res.status,
      code: typeof first?.code === 'string' ? first.code : null,
      path,
    });
  }
  return data as T;
}

// ── Numbers ────────────────────────────────────────────────────────────────

export interface TelnyxAvailableNumber {
  phone_number: string;
  region: string | null;
  features: string[];
  upfront_cost: number | null;
  monthly_cost: number | null;
}

export async function searchTelnyxNumbers(input: {
  country: string;
  type: 'local' | 'toll_free';
  areaCode?: string;
  contains?: string;
  limit?: number;
}): Promise<TelnyxAvailableNumber[]> {
  const r = await telnyxRequest<{ data: any[] }>('/available_phone_numbers', {
    query: {
      'filter[country_code]': input.country.toUpperCase(),
      'filter[phone_number_type]': input.type,
      'filter[national_destination_code]': input.areaCode,
      'filter[phone_number][contains]': input.contains,
      'filter[limit]': input.limit ?? 10,
      // Every number Kortix sells texts and calls.
      'filter[features]': ['sms', 'voice'],
    },
  });
  return (r.data ?? []).map((n) => ({
    phone_number: n.phone_number,
    region: (n.region_information ?? []).map((r: { region_name?: string }) => r.region_name).filter(Boolean).slice(0, 2).join(', ') || null,
    features: (n.features ?? []).map((f: { name: string }) => f.name),
    upfront_cost: n.cost_information?.upfront_cost != null ? Number(n.cost_information.upfront_cost) : null,
    monthly_cost: n.cost_information?.monthly_cost != null ? Number(n.cost_information.monthly_cost) : null,
  }));
}

export interface TelnyxNumber {
  id: string;
  phone_number: string;
  status: string;
}

/**
 * Order one number onto this environment's profiles and wait until it is
 * active (an order settles in seconds). `reference` tags it with its owner.
 */
export async function orderTelnyxNumber(input: { phoneNumber: string; reference: string }): Promise<TelnyxNumber> {
  const order = await telnyxRequest<{ data: { id: string; status: string } }>('/number_orders', {
    method: 'POST',
    body: {
      phone_numbers: [{ phone_number: input.phoneNumber }],
      messaging_profile_id: config.TELNYX_MESSAGING_PROFILE_ID,
      connection_id: config.TELNYX_CALL_CONTROL_APP_ID,
      customer_reference: input.reference,
    },
  });
  let status = order.data.status;
  for (let attempt = 0; status === 'pending' && attempt < 20; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    status = (await telnyxRequest<{ data: { status: string } }>(`/number_orders/${encodeURIComponent(order.data.id)}`)).data.status;
  }
  if (status !== 'success') {
    throw new TelnyxApiError({ message: `the number order ended ${status}`, status: 409, code: null, path: '/number_orders' });
  }
  const number = await findTelnyxNumber(input.phoneNumber);
  if (!number) throw new TelnyxApiError({ message: 'the ordered number is not on the account', status: 409, code: null, path: '/phone_numbers' });
  return number;
}

export async function findTelnyxNumber(phoneNumber: string): Promise<TelnyxNumber | null> {
  const r = await telnyxRequest<{ data: TelnyxNumber[] }>('/phone_numbers', {
    query: { 'filter[phone_number]': phoneNumber },
  });
  return r.data?.[0] ?? null;
}

/** Release the number back to Telnyx. A number already gone is not an error. */
export async function releaseTelnyxNumber(id: string): Promise<void> {
  try {
    await telnyxRequest(`/phone_numbers/${encodeURIComponent(id)}`, { method: 'DELETE' });
  } catch (err) {
    if (err instanceof TelnyxApiError && err.status === 404) return;
    throw err;
  }
}

/**
 * Attach a number to a 10DLC campaign, so US carriers deliver its texts.
 * A number is attached once; attaching it again is not an error.
 */
export async function assignTelnyxNumberToCampaign(phoneNumber: string, campaignId: string): Promise<void> {
  try {
    await telnyxRequest('/10dlc/phone_number_campaigns', { method: 'POST', body: { phoneNumber, campaignId } });
  } catch (err) {
    if (err instanceof TelnyxApiError && err.status === 409) return;
    throw err;
  }
}

// ── Messages ───────────────────────────────────────────────────────────────

export interface TelnyxCost {
  amount: number;
  currency: string;
}

export interface TelnyxMessage {
  id: string;
  direction: 'inbound' | 'outbound';
  type: string;
  from: string;
  to: string[];
  text: string;
  media: Array<{ url: string; content_type: string | null; size: number | null }>;
  status: string | null;
  parts: number | null;
  cost: TelnyxCost | null;
  errors: string[];
  sent_at: string | null;
  received_at: string | null;
}

/** A Telnyx message object (REST or webhook payload) in Kortix's shape. */
export function telnyxMessage(m: any): TelnyxMessage {
  const to = Array.isArray(m?.to) ? m.to.map((t: any) => (typeof t === 'string' ? t : t?.phone_number)).filter(Boolean) : [];
  const amount = m?.cost?.amount;
  return {
    id: String(m?.id ?? ''),
    direction: m?.direction === 'inbound' ? 'inbound' : 'outbound',
    type: String(m?.type ?? 'SMS'),
    from: typeof m?.from === 'string' ? m.from : String(m?.from?.phone_number ?? ''),
    to,
    text: typeof m?.text === 'string' ? m.text : '',
    media: (Array.isArray(m?.media) ? m.media : []).map((x: any) => ({
      url: String(x?.url ?? ''),
      content_type: typeof x?.content_type === 'string' ? x.content_type : null,
      size: typeof x?.size === 'number' ? x.size : null,
    })),
    status: Array.isArray(m?.to) && typeof m.to[0]?.status === 'string' ? m.to[0].status : null,
    parts: typeof m?.parts === 'number' ? m.parts : null,
    cost: amount != null && amount !== '' ? { amount: Number(amount), currency: String(m.cost.currency ?? 'USD') } : null,
    errors: (Array.isArray(m?.errors) ? m.errors : []).map((e: any) => [e?.title, e?.detail].filter(Boolean).join(': ')),
    sent_at: typeof m?.sent_at === 'string' ? m.sent_at : null,
    received_at: typeof m?.received_at === 'string' ? m.received_at : null,
  };
}

export async function sendTelnyxMessage(input: {
  from: string;
  to: string;
  text?: string;
  mediaUrls?: string[];
}): Promise<TelnyxMessage> {
  const r = await telnyxRequest<{ data: unknown }>('/messages', {
    method: 'POST',
    body: {
      from: input.from,
      to: input.to,
      ...(input.text ? { text: input.text } : {}),
      ...(input.mediaUrls?.length ? { media_urls: input.mediaUrls, type: 'MMS' } : {}),
      ...(phoneWebhookUrl() ? { webhook_url: phoneWebhookUrl() } : {}),
    },
  });
  return telnyxMessage(r.data);
}

export async function getTelnyxMessage(id: string): Promise<TelnyxMessage> {
  const r = await telnyxRequest<{ data: unknown }>(`/messages/${encodeURIComponent(id)}`);
  return telnyxMessage(r.data);
}

// ── Calls (Call Control) ───────────────────────────────────────────────────

export interface TelnyxCallLeg {
  call_control_id: string;
  call_leg_id: string;
  call_session_id: string;
}

/** The media stream Telnyx opens to `url`: both directions, L16 at 16 kHz. */
export function telnyxStreamParams(url: string) {
  return {
    stream_url: url,
    stream_track: 'both_tracks',
    stream_bidirectional_mode: 'rtp',
    stream_bidirectional_codec: 'L16',
    stream_bidirectional_sampling_rate: 16000,
    stream_codec: 'L16',
  };
}

export async function dialTelnyx(input: {
  from: string;
  to: string;
  /** Opaque state Telnyx returns on every event of the call (base64). */
  clientState: string;
  streamUrl?: string;
  /** Answering-machine detection: tell a person from voicemail. */
  detectMachine?: boolean;
  timeoutSecs?: number;
}): Promise<TelnyxCallLeg> {
  const r = await telnyxRequest<{ data: TelnyxCallLeg }>('/calls', {
    method: 'POST',
    body: {
      connection_id: config.TELNYX_CALL_CONTROL_APP_ID,
      from: input.from,
      to: input.to,
      client_state: input.clientState,
      timeout_secs: input.timeoutSecs ?? 30,
      ...(phoneWebhookUrl() ? { webhook_url: phoneWebhookUrl(), webhook_url_method: 'POST' } : {}),
      ...(input.detectMachine ? { answering_machine_detection: 'detect' } : {}),
      ...(input.streamUrl ? telnyxStreamParams(input.streamUrl) : {}),
    },
  });
  return r.data;
}

/** One Call Control command on a live call leg (`answer`, `hangup`, `send_dtmf`, …). */
export async function telnyxCallAction(callControlId: string, action: string, body: Record<string, unknown> = {}): Promise<void> {
  await telnyxRequest(`/calls/${encodeURIComponent(callControlId)}/actions/${action}`, { method: 'POST', body });
}

/** A short-lived URL of a call recording's audio. */
export async function getTelnyxRecording(id: string): Promise<{ id: string; url: string | null; duration_ms: number | null; status: string }> {
  const r = await telnyxRequest<{ data: any }>(`/recordings/${encodeURIComponent(id)}`);
  return {
    id: r.data.id,
    url: r.data.download_urls?.mp3 ?? r.data.download_urls?.wav ?? null,
    duration_ms: typeof r.data.duration_millis === 'number' ? r.data.duration_millis : null,
    status: String(r.data.status ?? ''),
  };
}

// ── Detail records: what Telnyx billed ─────────────────────────────────────

/** The record types phone usage is billed under. */
export const TELNYX_BILLED_RECORD_TYPES = ['messaging', 'call-control', 'media-streaming', 'speech-to-text', 'recording'] as const;
export type TelnyxBilledRecordType = (typeof TELNYX_BILLED_RECORD_TYPES)[number];

export interface TelnyxDetailRecord {
  id: string;
  recordType: TelnyxBilledRecordType;
  /** USD, the most precise figure Telnyx gives (`cost5d` before `cost`). */
  cost: number;
  occurredAt: string;
  /** What ties the record to one of our rows. */
  messageId: string | null;
  callLegId: string | null;
  callSessionId: string | null;
  callControlId: string | null;
}

function detailRecord(recordType: TelnyxBilledRecordType, r: Record<string, any>): TelnyxDetailRecord {
  const cost = Number(r.cost5d ?? r.cost ?? 0);
  return {
    id: String(r.id),
    recordType,
    cost: Number.isFinite(cost) ? cost : 0,
    occurredAt: String(r.finished_at ?? r.end_time ?? r.completed_at ?? r.updated_at ?? r.created_at ?? new Date().toISOString()),
    messageId: recordType === 'messaging' ? String(r.id) : null,
    callLegId: typeof r.call_leg_id === 'string' ? r.call_leg_id : typeof r.telnyx_leg_id === 'string' ? r.telnyx_leg_id : recordType === 'call-control' || recordType === 'recording' ? String(r.id) : null,
    callSessionId: typeof r.call_session_id === 'string' ? r.call_session_id : typeof r.telnyx_session_id === 'string' ? r.telnyx_session_id : null,
    callControlId: typeof r.call_control_id === 'string' ? r.call_control_id : null,
  };
}

/** One record type's records of the last two UTC days, every page. */
export async function listTelnyxDetailRecords(recordType: TelnyxBilledRecordType): Promise<TelnyxDetailRecord[]> {
  const out: TelnyxDetailRecord[] = [];
  for (const range of ['yesterday', 'today']) {
    for (let page = 1; page <= 200; page++) {
      const r = await telnyxRequest<{ data: Array<Record<string, any>>; meta?: { total_pages?: number } }>('/detail_records', {
        query: { 'filter[record_type]': recordType, 'filter[date_range]': range, 'page[number]': page, 'page[size]': 50 },
      });
      for (const row of r.data ?? []) out.push(detailRecord(recordType, row));
      if (!r.meta?.total_pages || page >= r.meta.total_pages) break;
    }
  }
  return out;
}

// ── Webhook targets ────────────────────────────────────────────────────────

/**
 * Point this environment's messaging profile and Call Control app at
 * `<origin>/v1/webhooks/phone/telnyx` when they point elsewhere. A local stack's
 * tunnel URL changes on every start; a deployed one never moves, so there the
 * check changes nothing. Returns the targets it changed.
 */
export async function ensureTelnyxWebhookTargets(origin: string): Promise<string[]> {
  if (!telnyxConfigured()) return [];
  const url = `${origin.replace(/\/+$/, '')}/v1/webhooks/phone/telnyx`;
  const changed: string[] = [];
  const profile = await telnyxRequest<{ data: { webhook_url: string | null } }>(`/messaging_profiles/${encodeURIComponent(config.TELNYX_MESSAGING_PROFILE_ID!)}`);
  if (profile.data.webhook_url !== url) {
    await telnyxRequest(`/messaging_profiles/${encodeURIComponent(config.TELNYX_MESSAGING_PROFILE_ID!)}`, { method: 'PATCH', body: { webhook_url: url } });
    changed.push('messaging_profile');
  }
  // `call_cost_in_webhooks`: Telnyx reports each call's cost (`call.cost`), which billing charges 1:1.
  const app = await telnyxRequest<{ data: { webhook_event_url: string | null; call_cost_in_webhooks?: boolean } }>(
    `/call_control_applications/${encodeURIComponent(config.TELNYX_CALL_CONTROL_APP_ID!)}`,
  );
  if (app.data.webhook_event_url !== url || app.data.call_cost_in_webhooks !== true) {
    await telnyxRequest(`/call_control_applications/${encodeURIComponent(config.TELNYX_CALL_CONTROL_APP_ID!)}`, {
      method: 'PATCH',
      body: { webhook_event_url: url, call_cost_in_webhooks: true },
    });
    changed.push('call_control_application');
  }
  return changed;
}

// ── Webhook signature ──────────────────────────────────────────────────────

let cachedKey: { b64: string; key: ReturnType<typeof createPublicKey> } | null = null;

/**
 * Telnyx signs `<timestamp>|<raw body>` with the account's Ed25519 key
 * (headers `telnyx-signature-ed25519`, base64, and `telnyx-timestamp`, seconds).
 */
export function telnyxSignatureValid(
  rawBody: string,
  signature: string,
  timestamp: string,
  keyB64: string | undefined = config.TELNYX_PUBLIC_KEY,
  nowMs: number = Date.now(),
): boolean {
  if (!keyB64 || !signature || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > SIGNATURE_WINDOW_S) return false;
  try {
    if (cachedKey?.b64 !== keyB64) {
      const raw = Buffer.from(keyB64, 'base64');
      if (raw.length !== 32) return false;
      cachedKey = {
        b64: keyB64,
        key: createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]), format: 'der', type: 'spki' }),
      };
    }
    return verify(null, Buffer.from(`${timestamp}|${rawBody}`), cachedKey.key, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}
