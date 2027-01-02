import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const entry = resolve(import.meta.dir, '../index.ts');

test('implicit connector routes keep the injected credential and workspace across checkout links', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'connector-workspace-'));
  const requests: { path: string; token: string | null }[] = [];
  const server = Bun.serve({ port: 0, fetch(request) {
    requests.push({ path: new URL(request.url).pathname, token: request.headers.get('authorization') });
    return Response.json({ ok: true, data: {} });
  } });
  try {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ active: 'foreign', hosts: { foreign: {
      url: `http://127.0.0.1:${server.port}/v1`, token: 'separate-token',
      user_id: 'synthetic-user', user_email: 'user@example.test', account_id: 'synthetic-account',
      logged_in_at: '2027-01-01T00:00:00.000Z',
      default_project: { project_id: 'foreign-workspace', account_id: 'synthetic-account' },
    } } }));
    for (const link of ['plain', 'git', 'legacy']) {
      const cwd = join(dir, link);
      mkdirSync(cwd);
      if (link === 'git') {
        expect(Bun.spawnSync(['git', 'init', '-q', cwd]).exitCode).toBe(0);
        expect(Bun.spawnSync(['git', '-C', cwd, 'config', 'kortix.workspace', 'foreign-workspace']).exitCode).toBe(0);
      }
      if (link === 'legacy') {
        mkdirSync(join(cwd, '.kortix'));
        writeFileSync(join(cwd, '.kortix/link.json'), JSON.stringify({ project_id: 'foreign-workspace' }));
      }
      for (const connector of ['linear', 'synthetic']) {
        const proc = Bun.spawn([process.execPath, entry, 'connectors', 'call', connector, 'read', '{}', '--json'], {
          cwd, env: { ...process.env, KORTIX_TOKEN: 'synthetic-session-token',
            KORTIX_API_URL: `http://127.0.0.1:${server.port}/v1`, KORTIX_PROJECT_ID: 'session-workspace',
            KORTIX_WORKSPACE_ID: 'ambient-alias',
            KORTIX_SESSION_ID: 'synthetic-session', KORTIX_CONFIG_FILE: join(dir, 'config.json'),
            KORTIX_DISABLE_SANDBOX_ENV_FILE: '1', KORTIX_NO_UPDATE_CHECK: '1' }, stdout: 'pipe', stderr: 'pipe',
        });
        const [code, , stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
        expect(stderr).toBe('');
        expect(code).toBe(0);
      }
    }
    expect(requests).toHaveLength(6);
    for (const request of requests) {
      expect(request.path).toBe('/v1/connectors/workspaces/session-workspace/call');
      expect(request.token).toBe('Bearer synthetic-session-token');
    }
    for (const explicitHost of [false, true]) {
      const proc = Bun.spawn([process.execPath, entry, 'connectors', 'call', 'linear', 'read', '{}',
        '--workspace', 'foreign-workspace', ...(explicitHost ? ['--host', 'foreign'] : []), '--json'], {
        cwd: join(dir, 'plain'), env: { ...process.env, KORTIX_TOKEN: 'synthetic-session-token',
          KORTIX_API_URL: `http://127.0.0.1:${server.port}/v1`, KORTIX_PROJECT_ID: 'session-workspace',
          KORTIX_SESSION_ID: 'synthetic-session', KORTIX_CONFIG_FILE: join(dir, 'config.json'),
          KORTIX_DISABLE_SANDBOX_ENV_FILE: '1', KORTIX_NO_UPDATE_CHECK: '1' }, stdout: 'pipe', stderr: 'pipe',
      });
      const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      expect(code).toBe(explicitHost ? 0 : 1);
      if (!explicitHost) {
        expect(stdout + stderr).toContain('session credential');
        expect(requests).toHaveLength(6);
      }
    }
    expect(requests).toHaveLength(7);
    expect(requests[6]).toEqual({ path: '/v1/connectors/workspaces/foreign-workspace/call', token: 'Bearer separate-token' });
  } finally { server.stop(true); rmSync(dir, { recursive: true, force: true }); }
});
