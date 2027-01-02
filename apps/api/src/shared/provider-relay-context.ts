export interface ProviderRelayIdentity {
  sandboxId: string;
  agentInstanceId: string;
  generation: string;
}

// replica-local: identity belongs only to a request dispatched by this process.
// HTTP headers cannot populate this map. Hono preserves the raw Request.
const identities = new WeakMap<Request, ProviderRelayIdentity>();

export function providerRelayIdentity(request: Request): ProviderRelayIdentity | undefined {
  return identities.get(request);
}

export async function dispatchProviderRelay(
  request: Request,
  identity: ProviderRelayIdentity,
  dispatch: (request: Request) => Promise<Response>,
): Promise<Response> {
  identities.set(request, identity);
  try {
    return await dispatch(request);
  } finally {
    identities.delete(request);
  }
}
