import { describe, expect, mock, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

let mockSignupMode: 'open' | 'invite' | 'closed' | undefined = undefined;
let mockHasDatabase = true;
const writes: Array<{
  values: { id: boolean; signupMode: string; reservedEmails: string[]; updatedAt: Date };
  conflictSet: { signupMode: string; reservedEmails: string[]; updatedAt: Date };
}> = [];
let mockWriteError: Error | null = null;

mock.module('@kortix/db', () => ({
  selfHostSignupPolicy: { id: 'self_host_signup_policy.id' },
}));

mock.module('../config', () => ({
  config: {
    get KORTIX_SIGNUP_MODE() {
      return mockSignupMode;
    },
  },
}));

mock.module('./db', () => ({
  get hasDatabase() {
    return mockHasDatabase;
  },
  db: {
    insert() {
      return {
        values(values: { id: boolean; signupMode: string; reservedEmails: string[]; updatedAt: Date }) {
          return {
            async onConflictDoUpdate(opts: { set: { signupMode: string; reservedEmails: string[]; updatedAt: Date } }) {
              if (mockWriteError) throw mockWriteError;
              writes.push({ values, conflictSet: opts.set });
            },
          };
        },
      };
    },
  },
}));

const mod = await import('./self-host-signup-policy');

describe('resolveSelfHostSignupPolicy', () => {
  test('returns null when neither KORTIX_SIGNUP_MODE nor operator allowlist is configured', () => {
    expect(mod.resolveSelfHostSignupPolicy(undefined, undefined)).toBeNull();
    expect(mod.resolveSelfHostSignupPolicy(undefined, '   ')).toBeNull();
  });

  test('defaults signupMode to invite when only operator emails are configured', () => {
    expect(mod.resolveSelfHostSignupPolicy(undefined, ' Admin@Example.com , ops@example.com ')).toEqual({
      signupMode: 'invite',
      reservedEmails: ['admin@example.com', 'ops@example.com'],
    });
  });

  test('preserves explicit signupMode with or without operator emails', () => {
    expect(mod.resolveSelfHostSignupPolicy('closed', '')).toEqual({
      signupMode: 'closed',
      reservedEmails: [],
    });
    expect(mod.resolveSelfHostSignupPolicy('open', 'ops@example.com')).toEqual({
      signupMode: 'open',
      reservedEmails: ['ops@example.com'],
    });
  });
});

describe('syncSelfHostSignupPolicy', () => {
  test('returns false on cloud when both KORTIX_SIGNUP_MODE and KORTIX_PLATFORM_ADMIN_EMAILS are unset', async () => {
    mockSignupMode = undefined;
    mockHasDatabase = true;
    mockWriteError = null;
    writes.length = 0;
    const prev = process.env.KORTIX_PLATFORM_ADMIN_EMAILS;
    delete process.env.KORTIX_PLATFORM_ADMIN_EMAILS;
    try {
      expect(await mod.syncSelfHostSignupPolicy()).toBe(false);
      expect(writes).toHaveLength(0);
    } finally {
      if (prev === undefined) delete process.env.KORTIX_PLATFORM_ADMIN_EMAILS;
      else process.env.KORTIX_PLATFORM_ADMIN_EMAILS = prev;
    }
  });

  test('writes the policy row when KORTIX_SIGNUP_MODE is set', async () => {
    mockSignupMode = 'open';
    mockHasDatabase = true;
    mockWriteError = null;
    writes.length = 0;
    const prev = process.env.KORTIX_PLATFORM_ADMIN_EMAILS;
    process.env.KORTIX_PLATFORM_ADMIN_EMAILS = ' Ops@Example.com , second@example.com ';
    try {
      expect(await mod.syncSelfHostSignupPolicy()).toBe(true);
      expect(writes).toHaveLength(1);
      expect(writes[0]!.values.id).toBe(true);
      expect(writes[0]!.values.signupMode).toBe('open');
      expect(writes[0]!.values.reservedEmails).toEqual(['ops@example.com', 'second@example.com']);
    } finally {
      if (prev === undefined) delete process.env.KORTIX_PLATFORM_ADMIN_EMAILS;
      else process.env.KORTIX_PLATFORM_ADMIN_EMAILS = prev;
    }
  });

  test('writes a fail-closed invite policy row when KORTIX_SIGNUP_MODE is unset but KORTIX_PLATFORM_ADMIN_EMAILS is set', async () => {
    mockSignupMode = undefined;
    mockHasDatabase = true;
    mockWriteError = null;
    writes.length = 0;
    const prev = process.env.KORTIX_PLATFORM_ADMIN_EMAILS;
    process.env.KORTIX_PLATFORM_ADMIN_EMAILS = 'admin@example.com';
    try {
      expect(await mod.syncSelfHostSignupPolicy()).toBe(true);
      expect(writes).toHaveLength(1);
      expect(writes[0]!.values.signupMode).toBe('invite');
      expect(writes[0]!.values.reservedEmails).toEqual(['admin@example.com']);
    } finally {
      if (prev === undefined) delete process.env.KORTIX_PLATFORM_ADMIN_EMAILS;
      else process.env.KORTIX_PLATFORM_ADMIN_EMAILS = prev;
    }
  });

  test('propagates database write failures so startup fails loudly', async () => {
    mockSignupMode = 'invite';
    mockHasDatabase = true;
    mockWriteError = new Error('connection refused');
    writes.length = 0;
    try {
      await expect(mod.syncSelfHostSignupPolicy()).rejects.toThrow('connection refused');
    } finally {
      mockWriteError = null;
    }
  });
});

describe('kortix.before_user_created_hook fail-closed SQL contract', () => {
  test('latest hook migration allows SSO and fails closed when no policy row exists', () => {
    const migrationsDir = join(import.meta.dir, '..', '..', '..', '..', 'packages', 'db', 'migrations');
    const hookMigrations = readdirSync(migrationsDir)
      .filter((name) => name.endsWith('.sql'))
      .sort()
      .filter((name) => readFileSync(join(migrationsDir, name), 'utf8').includes('FUNCTION kortix.before_user_created_hook'));
    expect(hookMigrations.length).toBeGreaterThanOrEqual(2);
    const latestSql = readFileSync(join(migrationsDir, hookMigrations.at(-1)!), 'utf8');
    // Must not fail open with `IF NOT FOUND OR v_provider LIKE 'sso:%'`
    expect(latestSql).not.toMatch(/IF\s+NOT\s+FOUND\s+OR\s+v_provider\s+LIKE\s+'sso:%'/i);
    // Must allow SSO first, then fail closed on NOT FOUND
    const ssoIdx = latestSql.search(/IF\s+v_provider\s+LIKE\s+'sso:%'\s+THEN/i);
    const notFoundIdx = latestSql.search(/IF\s+NOT\s+FOUND\s+THEN/i);
    expect(ssoIdx).toBeGreaterThan(-1);
    expect(notFoundIdx).toBeGreaterThan(ssoIdx);
    const notFoundBlock = latestSql.slice(notFoundIdx, notFoundIdx + 400);
    expect(notFoundBlock).toContain("'error'");
    expect(notFoundBlock).toContain("'http_code', 503");
  });
});
