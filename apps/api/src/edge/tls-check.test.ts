import { beforeEach, describe, expect, mock, test } from 'bun:test';

const configState: Record<string, unknown> = {
  KORTIX_URL: 'https://api.acme.com',
  INTERNAL_KORTIX_ENV: 'dev',
  PORT: 8008,
  KORTIX_PREVIEW_BASE_DOMAIN: 'p.acme.com',
};
mock.module('../config', () => ({ config: configState }));
mock.module('../sandbox-proxy/backend', () => ({
  resolveExternalIdFromHostLabel: async () => null,
  listLiveSandboxHostLabels: async () => [],
  // Backend hosts reach their machine through the sandbox ingress; no test here proxies.
  resolveSandboxIngress: async () => {
    throw new Error('no ingress in this test');
  },
  invalidatePreviewLink: () => {},
}));
mock.module('../apps/public-proxy', () => ({ loadPublicAppState: async () => null, listServedAppLabels: async () => [] }));
// The deployment's weekly budget of new preview names (a database table): a fake that records each ask.
let namesLeft = Number.POSITIVE_INFINITY;
const nameAsks: string[] = [];
mock.module('./certificate-names', () => ({
  NEW_PREVIEW_NAMES_PER_WEEK: 25,
  approvePreviewCertificateName: async (hostname: string) => {
    nameAsks.push(hostname);
    if (namesLeft <= 0) return false;
    namesLeft -= 1;
    return true;
  },
}));

const { createEdgeApp, edgeTlsCheckStatus, previewTlsCheckStatus } = await import('./tls-check');
const { notePreviewPortInUse, previewPortInUse } = await import('../sandbox-proxy/preview-ports-in-use');

const LABEL = 'sbx-01bbbbbbbbbbbbbbbbbbbbbbbb';
const exists = async (label: string) => label === LABEL;
// A member opened this sandbox's preview on 8081, the port the host tests below ask about.
notePreviewPortInUse(LABEL, 8081, 'user:member-1');
/** No custom domain is connected: the custom-domain check never reads the database. */
const noCustomDomain = async () => false;

beforeEach(() => {
  configState.KORTIX_PREVIEW_BASE_DOMAIN = 'p.acme.com';
  configState.KORTIX_PREVIEW_BASE_DOMAIN_ALIASES = undefined;
  configState.INTERNAL_KORTIX_ENV = 'dev';
});

describe('previewTlsCheckStatus', () => {
  test('issues for a preview host whose sandbox exists', async () => {
    expect(await previewTlsCheckStatus(`dev-p8081-${LABEL}.p.acme.com`, exists)).toBe(200);
  });

  test('refuses a hostname that is not a preview shape', async () => {
    for (const host of ['acme.com', 'api.acme.com', 'random.p.acme.com', 'dev-p8081-x.evil.com', '']) {
      expect(await previewTlsCheckStatus(host, exists)).toBe(403);
    }
  });

  test('refuses another environment’s label — it is not this instance to serve', async () => {
    expect(await previewTlsCheckStatus(`prod-p8081-${LABEL}.p.acme.com`, exists)).toBe(403);
  });

  test('a well-formed host for a sandbox that does not exist gets no certificate', async () => {
    expect(await previewTlsCheckStatus('dev-p8081-sbx-nope.p.acme.com', exists)).toBe(404);
  });

  test('a local preview needs no ACME and no lookup', async () => {
    let asked = 0;
    const counted = async () => { asked += 1; return true; };
    expect(await previewTlsCheckStatus(`p8081-${LABEL}.localhost`, counted)).toBe(200);
    expect(asked).toBe(0);
  });

  test('refuses everything when this instance serves no preview domain', async () => {
    configState.KORTIX_PREVIEW_BASE_DOMAIN = undefined;
    expect(await previewTlsCheckStatus(`dev-p8081-${LABEL}.p.acme.com`, exists)).toBe(403);
  });
});

describe('edgeTlsCheckStatus — one gate for both wildcard families', () => {
  const appExists = async () => true;

  test('answers for a preview host', async () => {
    expect(await edgeTlsCheckStatus(`dev-p8081-${LABEL}.p.acme.com`, { appExists, sandboxExists: exists, customDomain: noCustomDomain })).toBe(200);
  });

  test('answers for an App host', async () => {
    expect(
      await edgeTlsCheckStatus('dev-store-aaaaaaaaaaaaaaaa.apps.acme.com', { appExists, sandboxExists: exists, customDomain: noCustomDomain }),
    ).toBe(200);
  });

  test('refuses a hostname belonging to neither family', async () => {
    expect(await edgeTlsCheckStatus('anything.acme.com', { appExists, sandboxExists: exists, customDomain: noCustomDomain })).toBe(403);
  });

  test('an App host for a missing App still refuses, without falling through to previews', async () => {
    expect(
      await edgeTlsCheckStatus('dev-store-aaaaaaaaaaaaaaaa.apps.acme.com', {
        appExists: async () => false,
        sandboxExists: exists,
      }),
    ).toBe(404);
  });
});

describe('GET /tls-check', () => {
  const app = createEdgeApp({ appExists: async () => true, sandboxExists: exists, customDomain: noCustomDomain });

  test('200 with a body Caddy accepts', async () => {
    const res = await app.request(`/tls-check?domain=dev-p8081-${LABEL}.p.acme.com`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  test('403 for a hostname this instance does not serve', async () => {
    expect((await app.request('/tls-check?domain=evil.com')).status).toBe(403);
  });

  test('403 with no domain at all', async () => {
    expect((await app.request('/tls-check')).status).toBe(403);
  });

  test('404 for a well-formed preview host with no sandbox', async () => {
    expect((await app.request('/tls-check?domain=dev-p8081-sbx-nope.p.acme.com')).status).toBe(404);
  });
});

describe('preview certificates per sandbox', () => {
  test('a port gets a certificate only once a member opened it or a share link to it resolved', async () => {
    const ask = (port: number) => previewTlsCheckStatus(`dev-p${port}-${LABEL}.p.acme.com`, exists);
    expect(await ask(5173)).toBe(404);
    notePreviewPortInUse(LABEL, 5173, 'user:member-1');
    expect(await ask(5173)).toBe(200);
    expect(await ask(5174)).toBe(404);
    // An opened port of a sandbox that serves nothing any more: refused.
    notePreviewPortInUse('sbx-nope', 5173, 'user:member-1');
    expect(await previewTlsCheckStatus('dev-p5173-sbx-nope.p.acme.com', exists)).toBe(404);
  });

  test('anonymous asks for made-up ports record nothing, so they never cost an opened preview its certificate', async () => {
    notePreviewPortInUse(LABEL, 3000, 'user:member-1');
    for (let port = 10_000; port < 11_000; port++) {
      expect(await previewTlsCheckStatus(`dev-p${port}-${LABEL}.p.acme.com`, exists)).toBe(404);
    }
    expect(previewPortInUse(LABEL, 10_000)).toBe(false);
    expect(await previewTlsCheckStatus(`dev-p3000-${LABEL}.p.acme.com`, exists)).toBe(200);
  });

  test('an opened port keeps its certificate renewals for 90 days after its last open', () => {
    const day = 24 * 60 * 60 * 1000;
    notePreviewPortInUse('sbx-renewals', 4000, 'user:member-2', 0);
    expect(previewPortInUse('sbx-renewals', 4000, 89 * day)).toBe(true);
    expect(previewPortInUse('sbx-renewals', 4000, 90 * day)).toBe(false);
    notePreviewPortInUse('sbx-renewals', 4000, 'user:member-2', 90 * day);
    expect(previewPortInUse('sbx-renewals', 4000, 90 * day)).toBe(true);
  });

  test('one sandbox, and one member or account, add at most 8 new ports in 7 days; reopening a port is free', () => {
    const day = 24 * 60 * 60 * 1000;
    const t0 = 1_000 * day;
    for (let port = 3000; port < 3008; port++) expect(notePreviewPortInUse('sbx-busy', port, `user:member-${port}`, t0)).toBe(true);
    expect(notePreviewPortInUse('sbx-busy', 3008, 'user:member-new', t0 + 6 * day)).toBe(false);
    expect(previewPortInUse('sbx-busy', 3008, t0 + 6 * day)).toBe(false);
    expect(notePreviewPortInUse('sbx-busy', 3000, 'user:member-3000', t0 + 6 * day)).toBe(true);
    expect(notePreviewPortInUse('sbx-busy', 3008, 'user:member-new', t0 + 7 * day)).toBe(true);

    // One member across many sandboxes.
    for (let i = 0; i < 8; i++) expect(notePreviewPortInUse(`sbx-many-${i}`, 3000, 'user:member-wide', t0)).toBe(true);
    expect(notePreviewPortInUse('sbx-many-8', 3000, 'user:member-wide', t0)).toBe(false);
    expect(notePreviewPortInUse('sbx-many-8', 3000, 'account:acct-share', t0)).toBe(true);
  });

  test("an opened port whose name is new waits when the deployment's weekly budget of new names is spent", async () => {
    notePreviewPortInUse(LABEL, 7000, 'user:member-1');
    namesLeft = 0;
    try {
      expect(await previewTlsCheckStatus(`dev-p7000-${LABEL}.p.acme.com`, exists)).toBe(404);
    } finally {
      namesLeft = Number.POSITIVE_INFINITY;
    }
    expect(await previewTlsCheckStatus(`dev-p7000-${LABEL}.p.acme.com`, exists)).toBe(200);
    // A port nobody opened never reaches the budget, so a flood costs no database query.
    nameAsks.length = 0;
    for (let port = 20_000; port < 20_100; port++) await previewTlsCheckStatus(`dev-p${port}-${LABEL}.p.acme.com`, exists);
    expect(nameAsks).toEqual([]);
  });
});

describe('GET /tls-check under a flood', () => {
  const APP_HOST = 'dev-store-aaaaaaaaaaaaaaaa.apps.acme.com';

  test('the gate keeps no budget: made-up App, preview and custom names leave every real host answering 200', async () => {
    // Caddy's ask carries no client address, so every ask comes from one client.
    const app = createEdgeApp({
      appExists: async (label) => label === 'dev-store-aaaaaaaaaaaaaaaa',
      sandboxExists: exists,
      customDomain: async (hostname) => hostname === 'app.shop.example',
    });
    for (let i = 0; i < 300; i++) {
      const n = i.toString(16).padStart(16, '0');
      expect((await app.request(`/tls-check?domain=dev-store-${n}.apps.acme.com`)).status).toBe(404);
      expect((await app.request(`/tls-check?domain=dev-p8081-sbx-${n}.p.acme.com`)).status).toBe(404);
      expect((await app.request(`/tls-check?domain=x${i}.example.org`)).status).toBe(403);
    }
    expect((await app.request(`/tls-check?domain=${APP_HOST}`)).status).toBe(200);
    expect((await app.request(`/tls-check?domain=dev-p8081-${LABEL}.p.acme.com`)).status).toBe(200);
    expect((await app.request('/tls-check?domain=app.shop.example')).status).toBe(200);
  });
});

describe('alias base domains (self-host domain move)', () => {
  test('issues for a preview host under an alias base, and only for a real sandbox', async () => {
    configState.KORTIX_PREVIEW_BASE_DOMAIN_ALIASES = 'p.old-acme.cloud';
    expect(await previewTlsCheckStatus(`dev-p8081-${LABEL}.p.old-acme.cloud`, exists)).toBe(200);
    expect(await previewTlsCheckStatus('dev-p8081-sbx-01cccccccccccccccccccccccc.p.old-acme.cloud', exists)).toBe(404);
    expect(await previewTlsCheckStatus(`dev-p8081-${LABEL}.p.unrelated.cloud`, exists)).toBe(403);
  });
});
