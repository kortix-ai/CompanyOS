import { describe, expect, test } from 'bun:test';

const script = new URL('./e2e-workspace-volume.ts', import.meta.url).pathname;
const flags = { CONFIRM: 'synthetic', TOKEN: 'synthetic-key', ORG_ID: 'test-org', TEMPLATE: 'test-template', REGION: 'eu-west' };

function run(settings: Record<string, string>, ...args: string[]) {
  const env = Object.fromEntries(Object.entries({ ...flags, ...settings }).map(([name, value]) => [`WORKSPACE_VOLUME_TEST_${name}`, value]));
  const child = Bun.spawn([process.execPath, '--no-env-file', script, ...args], { env, stdout: 'pipe', stderr: 'pipe' });
  return Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
}

describe('Workspace Volume provider gate', () => {
  test('exits blocked before any network call unless explicitly enabled', async () => {
    const [exit, , error] = await run({ CONFIRM: '', ORIGIN: 'http://127.0.0.1:1' });
    expect(exit).toBe(2);
    expect(error).toContain('set WORKSPACE_VOLUME_TEST_CONFIRM=synthetic');
  });

  test.each(['https://api.platinum.dev', 'https://api-dev.platinum.dev.example.test', 'https://api-dev.platinum.dev/v1', 'https://api-dev.platinum.dev:8443'])(
    'rejects a target outside the exact origin allowlist: %s', async (ORIGIN) => {
      const [exit, , error] = await run({ ORIGIN });
      expect(exit).toBe(2);
      expect(error).toContain('origin must be Platinum Dev or loopback');
    },
  );

  test('never writes with an unverified organization or follows a provider redirect', async () => {
    const calls: string[] = [];
    const sink = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => { calls.push('redirect followed'); return new Response(); } });
    let redirect = false;
    const api = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (req) => {
      calls.push(`${req.method} ${new URL(req.url).pathname}`);
      return redirect ? Response.redirect(sink.url) : Response.json({ orgId: 'other-org' });
    } });
    try {
      const ORIGIN = api.url.origin;
      expect(await run({ ORIGIN })).toEqual([2, '', 'BLOCKED: credential did not match the designated test organization\n']);
      redirect = true;
      const [exit, , error] = await run({ ORIGIN });
      expect(exit).toBe(2);
      expect(error).toContain('preflight identity: HTTP 302');
      expect(error).not.toContain(flags.TOKEN);
      expect(calls).toEqual(['GET /v1/me', 'GET /v1/me']);
    } finally {
      await Promise.all([api.stop(true), sink.stop(true)]);
    }
  });

  test('preflight sends only the authenticated identity request', async () => {
    const calls: string[] = [];
    const api = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (req) => {
      calls.push(`${req.method} ${new URL(req.url).pathname}`);
      if (req.headers.get('authorization') !== `Bearer ${flags.TOKEN}`) return new Response(null, { status: 401 });
      return Response.json({ orgId: flags.ORG_ID });
    } });
    try {
      const [exit, output, error] = await run({ ORIGIN: api.url.origin }, '--preflight');
      expect(exit).toBe(0);
      expect(output).toContain('no fixture created');
      expect(error).toBe('');
      expect(calls).toEqual(['GET /v1/me']);
    } finally {
      await api.stop(true);
    }
  });

  test('does not log upstream response text, even when it fails parsing', async () => {
    const api = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(`upstream echoed ${flags.TOKEN}`) });
    try {
      const [exit, output, error] = await run({ ORIGIN: api.url.origin }, '--preflight');
      expect(exit).toBe(2);
      expect(output).toBe('');
      expect(error).toBe('BLOCKED: provider response was not valid JSON\n');
    } finally {
      await api.stop(true);
    }
  });

  test('reports an ambiguous create and never guesses a deletion target', async () => {
    const calls: string[] = [];
    const api = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (req) => {
      calls.push(`${req.method} ${new URL(req.url).pathname}`);
      if (req.method === 'GET') return Response.json({ orgId: flags.ORG_ID });
      return Response.json({ id: 'vol_not_ours', name: 'not-ours' }, { status: 201 });
    } });
    try {
      const [exit, , error] = await run({ ORIGIN: api.url.origin });
      expect(exit).toBe(1);
      expect(error).toContain('CLEANUP UNCONFIRMED for kws-check-');
      expect(error).toContain('unexpected volume identity');
      expect(calls).toEqual(['GET /v1/me', 'POST /v1/volumes']);
    } finally {
      await api.stop(true);
    }
  });

  test('validates fixture identity, removes its sandbox first, and proves both fixtures are gone after failure', async () => {
    const calls: string[] = [];
    let name = '';
    const api = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async (req) => {
      const { pathname } = new URL(req.url);
      calls.push(`${req.method} ${pathname}`);
      if (pathname === '/v1/me') return Response.json({ orgId: flags.ORG_ID });
      if (pathname === '/v1/volumes' && req.method === 'POST') {
        const body = await req.json();
        name = body.name;
        expect(body).toEqual({ name, type: 'sharedfs', region: flags.REGION });
        expect(name).toMatch(/^kws-check-[a-f0-9-]{36}$/);
        return Response.json({ name, id: 'vol_fixture', type: 'sharedfs', region: flags.REGION }, { status: 201 });
      }
      if (pathname === '/v1/volumes/vol_fixture/files/content') {
        if (req.method === 'PUT') return Response.json({});
        if (req.headers.has('range')) return new Response('prior', { status: 206, headers: { 'content-range': 'bytes 0-4/10' } });
        return new Response('prior-boot', { headers: { etag: '"first"' } });
      }
      if (pathname === '/v1/sandboxes' && req.method === 'POST') {
        const body = await req.json();
        expect(body).toMatchObject({ name, ttl_seconds: 900, auto_resume: false, volumes: { '/workspace': { volume: 'vol_fixture', share: 'private', required: true } } });
        return Response.json({ id: 'sbx_fixture', name, region: flags.REGION, expires_at: new Date(Date.now() + 900_000).toISOString(), state: 'running' });
      }
      if (pathname === '/v1/sandboxes/sbx_fixture' && req.method === 'GET' && !calls.includes('DELETE /v1/sandboxes/sbx_fixture')) {
        return Response.json({ state: 'running', volume_mounts: [{ volume_id: 'vol_fixture', mount_path: '/workspace', state: 'mounted' }] });
      }
      if (pathname === '/v1/sandboxes/sbx_fixture/exec') {
        return Response.json({ result: { exit_code: `upstream echoed ${flags.TOKEN}` } });
      }
      if (pathname === '/v1/sandboxes/sbx_fixture' || pathname === '/v1/volumes/vol_fixture') {
        return new Response(null, { status: req.method === 'DELETE' ? 204 : 404 });
      }
      return new Response(null, { status: 500 });
    } });
    try {
      const [exit, output, error] = await run({ ORIGIN: api.url.origin });
      expect(exit).toBe(1);
      expect(output).toContain('PASS never-booted upload and read');
      expect(output).toContain('PASS never-booted byte range');
      expect(output).toContain('CLEANUP sandbox and volume absent');
      expect(error).toContain('mount identity and pre-boot file: guest command failed');
      expect(error).not.toContain(flags.TOKEN);
      expect(calls.slice(-4)).toEqual([
        'DELETE /v1/sandboxes/sbx_fixture', 'GET /v1/sandboxes/sbx_fixture',
        'DELETE /v1/volumes/vol_fixture', 'GET /v1/volumes/vol_fixture',
      ]);
    } finally {
      await api.stop(true);
    }
  });
});
