/**
 * The `managed_pi` provider: a session's runtime is a Platinum Managed PI
 * session (feature flag `managed_pi`), not a sandbox running kortixd.
 *
 * create() makes, for this Kortix session:
 *   1. a Platinum secret holding the session's gateway credential (the egress
 *      proxy adds it to the model calls; the box never sees it);
 *   2. a Platinum session. Its id is this provider's external id. It carries the
 *      Kortix agent's prompt, its gateway model with that secret as its
 *      `model_secret`, and the project variables (managed-pi/agent-spec.ts).
 *
 * The session runs a Platinum agent shared by every session with the same tools:
 * found by its name, created on first use, never removed with a session.
 *
 * Every daemon call (`/kortix/health`, `/kortix/runtime/*`) resolves through
 * resolveIngress() to the adapter in this API (apps/api/src/managed-pi/),
 * which answers the daemon contract from the Managed PI session. Callers keep
 * their code: the proxy, the prompt delivery, the event relay and the
 * transcript reads see a daemon.
 *
 * Platinum stops an idle session's sandbox and wakes it on the next message,
 * so renewLifecycle() has nothing to do.
 */
import { config } from '../../../config';
import { assertNoOwnLimits, createEnv, envRefusal, gatewayModel, instructionsOf, sessionAgent, sharedAgent, toolsOff, toolsOffIn } from '../../../managed-pi/agent-spec';
import { logger } from '../../../lib/logger';
import { platformDefaultModelId } from '../../../llm-gateway/models/served-managed-models';
import { readCompiledAgentConfigEnv } from '@kortix/api-contract/compiled-agent-config-env';
import { and, eq } from 'drizzle-orm';
import { sessionSandboxes } from '@kortix/db';
import { db } from '../../../shared/db';
import { serviceKeyForExternalId } from '../../service-key';
import type {
  CreateSandboxOpts,
  ProvisionResult,
  ProvisioningStatus,
  ProvisioningTraits,
  ResolvedEndpoint,
  ResolvedSandboxIngress,
  SandboxIngressRequest,
  SandboxIngressRoute,
  SandboxProvider,
  SandboxStatus,
  SandboxStopOptions,
} from '../contract';
import { ManagedPiHttpError, managedPiJson, type ManagedPiAgent, type ManagedPiSession } from './client';

/** The path prefix the adapter answers under (app.ts mounts it). */
export const MANAGED_PI_INGRESS_PREFIX = '/internal/managed-pi';

/** The adapter's origin: this API, on its own port. Every replica serves it. */
export function managedPiIngressUrl(externalId: string): string {
  return `http://127.0.0.1:${config.PORT}${MANAGED_PI_INGRESS_PREFIX}/${encodeURIComponent(externalId)}`;
}

/** MANAGED_PI_MODEL as a Platinum model, or null for the Kortix gateway. */
function ownModel(): { provider: string; id: string } | null {
  const raw = (config.MANAGED_PI_MODEL ?? '').trim();
  const slash = raw.indexOf('/');
  return slash > 0 && slash < raw.length - 1 ? { provider: raw.slice(0, slash), id: raw.slice(slash + 1) } : null;
}

/** Platinum names: lower case, digits and dashes. */
const platinumName = (sandboxId: string) => `kortix-${sandboxId.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`.slice(0, 100);

type SharedAgent = ReturnType<typeof sharedAgent>;

// replica-local: shared agents by name. A miss lists them again; two replicas that
// create one at the same moment leave two equal agents, and either serves.
const sharedAgents = new Map<string, ManagedPiAgent>();

/** The name is a hash of the body; an agent somebody edited since is not it. */
const isSame = (a: { system?: string | null; tools?: unknown }, body: SharedAgent) =>
  a.system === body.system && toolsOffIn(a.tools).join() === toolsOffIn(body.tools).join();

/** The Platinum agent every session with this content runs: found by name, else created. */
async function ensureSharedAgent(body: SharedAgent): Promise<ManagedPiAgent> {
  const known = sharedAgents.get(body.name);
  if (known) return known;
  let agent: ManagedPiAgent | undefined;
  let after: string | null = null;
  do {
    const page: { data: Array<ManagedPiAgent & { name: string; system?: string | null; tools?: unknown }>; has_more: boolean } = await managedPiJson(
      `/v1/agents?limit=100${after ? `&after=${encodeURIComponent(after)}` : ''}`,
    );
    agent = page.data.find((a) => a.name === body.name && isSame(a, body));
    after = page.has_more ? (page.data.at(-1)?.id ?? null) : null;
  } while (!agent && after);
  agent ??= await managedPiJson<ManagedPiAgent>('/v1/agents', { method: 'POST', body: JSON.stringify(body) });
  const found = { id: agent.id, version: agent.version };
  sharedAgents.set(body.name, found);
  return found;
}

/** Starts a session on its shared agent. An agent archived meanwhile is replaced, once. */
async function createOnSharedAgent(body: SharedAgent, session: Record<string, unknown>): Promise<ManagedPiSession> {
  for (let attempt = 0; ; attempt++) {
    const agent = await ensureSharedAgent(body);
    try {
      return await managedPiJson<ManagedPiSession>('/v1/sessions', {
        method: 'POST',
        body: JSON.stringify({ agent: { type: 'agent', id: agent.id, version: agent.version }, ...session }),
      });
    } catch (err) {
      const gone = err instanceof ManagedPiHttpError && (err.code === 'agent_archived' || err.code === 'agent_not_found');
      if (!gone || attempt > 0) throw err;
      sharedAgents.delete(body.name);
    }
  }
}

export class ManagedPiProvider implements SandboxProvider {
  readonly name = 'managed_pi' as const;
  readonly provisioning: ProvisioningTraits = {
    async: false,
    stages: [{ id: 'creating', progress: 50, message: 'Starting the managed agent...' }],
  };
  // The ingress is this API itself; nothing to cache.
  readonly ingressCacheTtlMs = 0;

  async create(opts: CreateSandboxOpts): Promise<ProvisionResult> {
    const env = opts.envVars ?? {};
    const token = env.KORTIX_TOKEN;
    const gateway = env.KORTIX_LLM_BASE_URL;
    if (!token || !gateway) throw new Error('[managed_pi] create() needs KORTIX_TOKEN and KORTIX_LLM_BASE_URL');
    const own = ownModel();
    if (!own && !gateway.startsWith('https://')) {
      throw new Error(`[managed_pi] the model gateway must be https for a Platinum agent (got ${new URL(gateway).origin})`);
    }
    // Refused before anything is made: a session or agent Managed PI cannot run as written.
    assertNoOwnLimits(env.KORTIX_SESSION_CONTEXT);
    const kortixAgent = sessionAgent(readCompiledAgentConfigEnv(env), env.KORTIX_AGENT_NAME);
    const model = own ?? gatewayModel(env.KORTIX_MODEL || kortixAgent?.model || platformDefaultModelId(), gateway, kortixAgent?.variant);
    // Platinum wants a model on the agent too. Every session names its own, so this one never runs
    // and a new platform default does not split the shared agent.
    const agentModel = own ?? gatewayModel('set-by-each-session', gateway);
    const instructions = instructionsOf(kortixAgent);
    const vars = createEnv(env);
    if (vars.refused.length) logger.warn('[managed_pi] project variables Platinum does not take', { sandboxId: opts.sandboxId, names: vars.refused });
    const tooMuch = envRefusal(vars.env);
    if (tooMuch) throw new Error(`[managed_pi] ${tooMuch}`);
    const name = platinumName(opts.sandboxId ?? opts.name);
    const secretName = `${name}-gateway`;
    // What this create made so far, undone in reverse when a later step fails.
    const made: { secretId?: string } = {};
    try {
      if (!own) {
        // The session's gateway credential, spent only on the gateway's host, in
        // the Authorization header. A retried create replaces the one it left.
        await this.deleteSecretByName(secretName);
        const secret = await managedPiJson<{ id: string }>('/v1/secrets', {
          method: 'POST',
          body: JSON.stringify({ name: secretName, value: `Bearer ${token}`, allow: [new URL(gateway).hostname], headers: ['authorization'] }),
        });
        made.secretId = secret.id;
      }
      const session = await createOnSharedAgent(sharedAgent(toolsOff(kortixAgent ?? undefined), agentModel), {
        title: opts.name,
        metadata: {
          kortix_sandbox_id: opts.sandboxId ?? '',
          kortix_shared_agent: '1',
          kortix_agent: (env.KORTIX_AGENT_NAME ?? '').slice(0, 512),
          ...(env.KORTIX_COMPILED_AGENT_CONFIG_ETAG ? { kortix_config_etag: env.KORTIX_COMPILED_AGENT_CONFIG_ETAG } : {}),
          ...(made.secretId ? { kortix_agent_secret: made.secretId } : {}),
        },
        model,
        ...(own ? {} : { model_secret: secretName }),
        ...(instructions ? { instructions } : {}),
        env: vars.env,
      });
      logger.info('[managed_pi] session created', { sandboxId: opts.sandboxId, externalId: session.id, agentId: session.agent.id });
      return {
        externalId: session.id,
        baseUrl: managedPiIngressUrl(session.id),
        // Stored on the session_sandboxes row (activation keeps the result's
        // metadata): remove() deletes from it even when Platinum no longer
        // answers for the session. No `agentId`: that names an agent of the
        // session's own, which remove() archives.
        metadata: { managedPi: { sharedAgentId: session.agent.id, agentVersion: session.agent.version, secretId: made.secretId ?? null } },
      };
    } catch (err) {
      await undoCreate(made, opts.sandboxId);
      throw err;
    }
  }

  async ensureAppRuntimeStarted(): Promise<void> {
    // No App supervisor: a Managed PI session hosts no Kortix App.
  }

  async start(externalId: string): Promise<void> {
    // The wake (resume-stopped-sandbox.ts) waits for getStatus() to say running.
    // Up now, if it is not: never cuts a run, and answers once the worker is up.
    await managedPiJson(`/v1/sessions/${encodeURIComponent(externalId)}/start`, { method: 'POST', body: '{}', signal: AbortSignal.timeout(150_000) });
  }

  async renewLifecycle(): Promise<void> {
    // Platinum owns the idle stop of a Managed PI sandbox.
  }

  async stop(externalId: string, options?: SandboxStopOptions): Promise<void> {
    const session = `/v1/sessions/${encodeURIComponent(externalId)}`;
    try {
      // Platinum's stop keeps the memory. `/restart` puts a fresh process in its place, which the stop then keeps.
      // Refused or not, the stop follows: a caller of stop() counts on a session that is down.
      if (options?.discardMemory) {
        await managedPiJson(`${session}/restart`, { method: 'POST', body: '{}', signal: AbortSignal.timeout(150_000) }).catch((err) =>
          logger.warn('[managed_pi] could not replace the process before a stop', { externalId, error: String(err) }),
        );
      }
      await managedPiJson(`${session}/stop`, { method: 'POST' });
    } catch (err) {
      if (err instanceof ManagedPiHttpError && err.status === 404) return;
      throw err;
    }
  }

  async remove(externalId: string): Promise<void> {
    // The ids create() stored on the row first: they hold even when Platinum
    // has lost the session or does not answer for it.
    const stored = await storedManagedPiIds(externalId).catch(() => ({}) as StoredIds);
    let session: (ManagedPiSession & { metadata?: Record<string, string> }) | null = null;
    session = await managedPiJson<ManagedPiSession & { metadata?: Record<string, string> }>(`/v1/sessions/${encodeURIComponent(externalId)}`).catch(() => null);
    let sessionError: unknown = null;
    try {
      await managedPiJson(`/v1/sessions/${encodeURIComponent(externalId)}`, { method: 'DELETE' });
    } catch (err) {
      if (!(err instanceof ManagedPiHttpError && err.status === 404)) sessionError = err;
    }
    // Its gateway secret goes with it, and so does an agent of its own (sessions made
    // before agents were shared). A shared agent stays: other sessions run it.
    const agentId = stored.agentId ?? (stored.shared || session?.metadata?.kortix_shared_agent ? null : session?.agent?.id) ?? null;
    if (agentId) {
      await managedPiJson(`/v1/agents/${encodeURIComponent(agentId)}/archive`, { method: 'POST' }).catch((err) => {
        if (!(err instanceof ManagedPiHttpError && err.status === 404)) logger.warn('[managed_pi] could not archive the session agent', { externalId, error: String(err) });
      });
    }
    const secretId = stored.secretId ?? session?.metadata?.kortix_agent_secret ?? null;
    if (secretId) {
      await managedPiJson(`/v1/secrets/${encodeURIComponent(secretId)}`, { method: 'DELETE' }).catch((err) => {
        if (!(err instanceof ManagedPiHttpError && err.status === 404)) logger.warn('[managed_pi] could not delete the session gateway secret', { externalId, error: String(err) });
      });
    }
    // The session itself was not removed: the caller's removal lane retries.
    if (sessionError) throw sessionError;
  }

  async getStatus(externalId: string): Promise<SandboxStatus> {
    try {
      const s = await managedPiJson<ManagedPiSession>(`/v1/sessions/${encodeURIComponent(externalId)}`);
      return managedPiStatus(s.worker_status);
    } catch (err) {
      if (err instanceof ManagedPiHttpError && err.status === 404) return 'removed';
      return 'unknown';
    }
  }

  async resolveEndpoint(externalId: string): Promise<ResolvedEndpoint> {
    const ingress = await this.resolveIngress(externalId, { port: 8000, transport: 'http' });
    const headers: Record<string, string> = { ...ingress.headers, 'Content-Type': 'application/json' };
    // The adapter checks the session's service key, as kortixd does.
    const serviceKey = await serviceKeyForExternalId(externalId).catch(() => undefined);
    if (serviceKey) headers.Authorization = `Bearer ${serviceKey}`;
    return { url: ingress.url, headers };
  }

  routeIngress(request: SandboxIngressRequest): SandboxIngressRoute {
    return { effectivePort: request.port };
  }

  async resolveIngress(externalId: string, request: SandboxIngressRequest): Promise<ResolvedSandboxIngress> {
    // Only the daemon port exists, so the proxy's daemon-port checks apply to every
    // request. The caller adds the session's service key (Authorization), which the
    // adapter checks.
    if (request.port !== 8000) throw new Error(`[managed_pi] a Managed PI session serves only port 8000 (asked ${request.port})`);
    return { url: managedPiIngressUrl(externalId), headers: {}, effectivePort: request.port };
  }

  async ensureRunning(): Promise<void> {
    // A message wakes the session; nothing to start ahead of it.
  }

  async getProvisioningStatus(): Promise<ProvisioningStatus | null> {
    return null;
  }

  /** A retried create replaces the secret it made before. Pages through every secret of the org. */
  private async deleteSecretByName(name: string): Promise<void> {
    let cursor: string | null = null;
    for (let page = 0; page < 1_000; page++) {
      const q = new URLSearchParams({ limit: '200', ...(cursor ? { cursor } : {}) });
      const list: { items?: Array<{ id: string; name: string }>; cursor?: string | null } = await managedPiJson(`/v1/secrets?${q}`);
      const hit = list.items?.find((s) => s.name === name);
      if (hit) {
        await managedPiJson(`/v1/secrets/${encodeURIComponent(hit.id)}`, { method: 'DELETE' });
        return;
      }
      cursor = list.cursor ?? null;
      if (!cursor) return;
    }
  }
}

type StoredIds = { agentId?: string; secretId?: string; shared?: boolean };

/** The agent and secret ids create() stored on the session_sandboxes row (`metadata.managedPi`). */
async function storedManagedPiIds(externalId: string): Promise<StoredIds> {
  const [row] = await db
    .select({ metadata: sessionSandboxes.metadata })
    .from(sessionSandboxes)
    .where(and(eq(sessionSandboxes.externalId, externalId), eq(sessionSandboxes.provider, 'managed_pi')))
    .limit(1);
  const m = (row?.metadata as { managedPi?: { agentId?: unknown; sharedAgentId?: unknown; secretId?: unknown } } | null)?.managedPi;
  return {
    ...(typeof m?.agentId === 'string' ? { agentId: m.agentId } : {}),
    ...(m?.sharedAgentId ? { shared: true } : {}),
    ...(typeof m?.secretId === 'string' ? { secretId: m.secretId } : {}),
  };
}

/** A failed create removes the secret it made. Best effort, logged. */
async function undoCreate(made: { secretId?: string }, sandboxId: string | undefined): Promise<void> {
  if (!made.secretId) return;
  await managedPiJson(`/v1/secrets/${encodeURIComponent(made.secretId)}`, { method: 'DELETE' }).catch((err) =>
    logger.warn('[managed_pi] could not undo a failed create', { sandboxId, what: 'secret', error: String(err) }),
  );
}

/** Platinum's `worker_status` in Kortix's status words. Uncertainty is `unknown`, never a kill. */
export function managedPiStatus(workerStatus: string): SandboxStatus {
  switch (workerStatus) {
    case 'ready':
    case 'starting':
    case 'provisioning':
      return 'running';
    case 'stopped':
      return 'stopped';
    case 'deleting':
    case 'deleted':
      return 'removed';
    case 'failed':
      return 'terminal';
    default:
      return 'unknown';
  }
}
