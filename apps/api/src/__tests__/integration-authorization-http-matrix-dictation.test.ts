import { afterAll, beforeAll, expect } from 'bun:test';
import { connectorCalls, connectorHeldCalls, gatewayRequestLogs, usageEvents } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

const UPSTREAM = 'https://dictation.example.test/v1';
const TRANSCRIPT = 'Synthetic dictation transcript';
// One millisecond of generated mono PCM silence, with a complete WAV header.
const AUDIO = new Uint8Array(60);
const wav = new DataView(AUDIO.buffer);
for (const [at, text] of [[0, 'RIFF'], [8, 'WAVE'], [12, 'fmt '], [36, 'data']] satisfies Array<[number, string]>) {
  AUDIO.set(new TextEncoder().encode(text), at);
}
for (const [at, value] of [[4, 52], [16, 16], [24, 8000], [28, 16000], [40, 16]]) wav.setUint32(at, value, true);
for (const [at, value] of [[20, 1], [22, 1], [32, 2], [34, 16]]) wav.setUint16(at, value, true);
const saved = {
  KORTIX_MANAGED_PROVIDER_ENABLED: config.KORTIX_MANAGED_PROVIDER_ENABLED,
  PLATINUM_INFERENCE_API_KEY: config.PLATINUM_INFERENCE_API_KEY,
  PLATINUM_INFERENCE_URL: config.PLATINUM_INFERENCE_URL,
  KORTIX_BILLING_INTERNAL_ENABLED: config.KORTIX_BILLING_INTERNAL_ENABLED,
};
const realFetch = globalThis.fetch;
let providerCalls = 0;

beforeAll(() => {
  Object.assign(config, {
    KORTIX_MANAGED_PROVIDER_ENABLED: true,
    PLATINUM_INFERENCE_API_KEY: 'synthetic-key',
    PLATINUM_INFERENCE_URL: UPSTREAM,
    KORTIX_BILLING_INTERNAL_ENABLED: false,
  });
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) !== `${UPSTREAM}/audio/transcriptions`) return realFetch(input, init);
    providerCalls++;
    if (!(init?.body instanceof FormData)) throw new Error('Expected upstream multipart body');
    const audio = init.body.get('file');
    if (!(audio instanceof Blob)) throw new Error('Expected upstream clip');
    expect(new Uint8Array(await audio.arrayBuffer())).toEqual(AUDIO);
    return Response.json({ text: TRANSCRIPT, usage: { seconds: 2, cost: 0.0001 } });
  }, { preconnect: realFetch.preconnect });
});

afterAll(() => {
  globalThis.fetch = realFetch;
  Object.assign(config, saved);
});

registerAuthorizationMatrix('dictation', {
  'dictation.transcribe': async cell => {
    const operation = 'dictation.transcribe';
    const clip = () => {
      const form = new FormData();
      form.set('audio', new File([AUDIO], 'synthetic.wav', { type: 'audio/wav' }));
      form.set('surface', 'mobile');
      return { rawBody: form };
    };
    const before = providerCalls;
    const traces = () => db.select().from(gatewayRequestLogs).where(eq(gatewayRequestLogs.projectId, cell.projectId));
    const held = () => db.select().from(connectorHeldCalls).where(eq(connectorHeldCalls.projectId, cell.projectId));
    expect((await cell.request(operation, { ...clip(), credential: '' })).status).toBe(401);
    const response = await cell.request(operation, clip());
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'approval_replay_unsupported', operation });
      // A connector call reaches the same gate without ever carrying a clip.
      const connector = await cell.request('connectors.call', { body: {
        connector: 'kortix', action: operation, args: { workspaceId: cell.projectId },
      } });
      expect(connector.status).toBe(403);
      expect(await connector.json()).toMatchObject(cell.caller === 'my-kortix' && cell.role === 'none'
        ? { code: 'workspace_access_denied' }
        : { reason: 'approval_replay_unsupported' });
    } else {
      const allowed = cell.caller === 'service-account' || cell.role !== 'none';
      expect(response.status).toBe(allowed ? 200 : 403);
      if (allowed) {
        expect(await response.json()).toMatchObject({ text: TRANSCRIPT, seconds: 2 });
        expect(providerCalls).toBe(before + 1);
        const rows = await traces();
        expect(rows).toHaveLength(1);
        expect(JSON.stringify(rows)).not.toContain(TRANSCRIPT);
        expect(await held()).toEqual([]);
        await db.delete(gatewayRequestLogs).where(eq(gatewayRequestLogs.projectId, cell.projectId));
        return;
      }
    }
    expect(providerCalls).toBe(before);
    expect(await traces()).toEqual([]);
    expect(await db.select().from(usageEvents).where(eq(usageEvents.projectId, cell.projectId))).toEqual([]);
    // Neither approve nor deny has a clip to replay: refuse before storing it.
    expect(await held()).toEqual([]);
    const calls = await db.select().from(connectorCalls).where(eq(connectorCalls.projectId, cell.projectId));
    expect(calls.every(call => call.status === 'denied')).toBe(true);
    expect(JSON.stringify(calls)).not.toContain(TRANSCRIPT);
  },
});
