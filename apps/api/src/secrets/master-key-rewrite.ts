/**
 * Re-encrypt every stored value that only the previous master key opens, so
 * `API_KEY_SECRET_PREVIOUS` can be removed after a rotation
 * (shared/master-key.ts; procedure in
 * .agents/skills/compliance/references/key-management.md).
 *
 * Each row is rewritten with a guard on its old value, so a concurrent write
 * wins and the row is reported `changed`. A dry run reads and decrypts only.
 * No plaintext and no ciphertext leaves this module: the report holds counts.
 */
import { sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { masterKeysForReading } from '../shared/master-key';
import { rewriteProjectSecretForCurrentKey } from '../projects/surface';
import { rewriteAccountSecretForCurrentKey } from './account-resource';
import { rewriteStorageSecretForCurrentKey } from '../capture/storage-config';
import { resealVapidPrivateKeyForCurrentKey, VAPID_SETTING_KEY } from '../notifications/vapid-keys';

type Cipher = 'project' | 'account';

/** A text column that holds one envelope, keyed by the row's project or account. */
interface ColumnTarget {
  table: string;
  column: string;
  context: 'project_id' | 'account_id';
  cipher: Cipher;
  /** A constant subquery over the row `t` when the table lacks the context column. */
  contextFrom?: string;
}

/** Every encrypted text column in `kortix`, with the cipher that wrote it. */
export const MASTER_KEY_COLUMNS: readonly ColumnTarget[] = [
  { table: 'project_secrets', column: 'value_enc', context: 'project_id', cipher: 'project' },
  { table: 'project_git_credentials', column: 'value_enc', context: 'project_id', cipher: 'project' },
  {
    table: 'connection_credentials',
    column: 'value_enc',
    context: 'project_id',
    cipher: 'project',
    contextFrom: '(select c.project_id from kortix.connectors c where c.connector_id = t.connector_id)',
  },
  { table: 'connection_oauth_applications', column: 'config_enc', context: 'project_id', cipher: 'project' },
  { table: 'connection_oauth_sessions', column: 'pkce_verifier_enc', context: 'project_id', cipher: 'project' },
  { table: 'connection_oauth_sessions', column: 'device_code_enc', context: 'project_id', cipher: 'project' },
  { table: 'connector_held_calls', column: 'input_enc', context: 'project_id', cipher: 'project' },
  { table: 'browser_accounts', column: 'proxy_credentials_enc', context: 'project_id', cipher: 'project' },
  { table: 'project_signing_keys', column: 'private_key_enc', context: 'project_id', cipher: 'project' },
  { table: 'account_secret_resources', column: 'value_enc', context: 'account_id', cipher: 'account' },
  { table: 'account_github_user_tokens', column: 'value_enc', context: 'account_id', cipher: 'account' },
  { table: 'account_github_user_tokens', column: 'refresh_value_enc', context: 'account_id', cipher: 'account' },
  { table: 'claude_subscription_login_flows', column: 'code_enc', context: 'account_id', cipher: 'account' },
  { table: 'claude_subscription_logins', column: 'value_enc', context: 'account_id', cipher: 'account' },
];

/** Encrypted columns no code reads or writes today: counted, never rewritten. */
export const MASTER_KEY_UNUSED_COLUMNS: readonly { table: string; column: string }[] = [
  { table: 'gateway_otel_configs', column: 'headers_enc' },
  { table: 'app_convex_instances', column: 'admin_key_enc' },
  { table: 'user_provider_connections', column: 'value_enc' },
];

export interface RewriteCounts {
  /** The current key opens it: nothing to do. */
  current: number;
  /** Only the previous key opens it: rewritten (or would be, in a dry run). */
  rewritten: number;
  /** A concurrent write changed the row first: left as it is. */
  changed: number;
  /** No key opens it. */
  undecryptable: number;
}

export type RewriteReport = Record<string, RewriteCounts>;

const BATCH = 500;

/** `kortix.<table>`; the names come from the constant lists above, never from input. */
function kortixTable(table: string) {
  return sql`${sql.identifier('kortix')}.${sql.identifier(table)}`;
}

function rewriteFor(cipher: Cipher): (context: string, value: string) => string | null {
  return cipher === 'project' ? rewriteProjectSecretForCurrentKey : rewriteAccountSecretForCurrentKey;
}

function empty(): RewriteCounts {
  return { current: 0, rewritten: 0, changed: 0, undecryptable: 0 };
}

/** One outcome, counted; `write` runs only on apply and answers whether the guard held. */
async function settle(counts: RewriteCounts, next: () => string | null, write: (value: string) => Promise<boolean>, apply: boolean) {
  let value: string | null;
  try {
    value = next();
  } catch {
    counts.undecryptable += 1;
    return;
  }
  if (value === null) {
    counts.current += 1;
    return;
  }
  if (!apply || (await write(value))) counts.rewritten += 1;
  else counts.changed += 1;
}

async function rewriteColumn(target: ColumnTarget, apply: boolean): Promise<RewriteCounts> {
  const counts = empty();
  const rewrite = rewriteFor(target.cipher);
  const table = kortixTable(target.table);
  const column = sql.identifier(target.column);
  const context = target.contextFrom ? sql.raw(target.contextFrom) : sql`t.${sql.identifier(target.context)}`;
  let after = '(0,0)';
  for (;;) {
    const rows = (await db.execute(sql`
      select t.ctid::text as ctid, ${context}::text as context, t.${column} as value
      from ${table} t
      where t.${column} is not null and t.${column} <> '' and t.ctid > ${after}::tid
      order by t.ctid
      limit ${BATCH}
    `)) as unknown as { ctid: string; context: string | null; value: string }[];
    for (const row of rows) {
      if (!row.context) {
        counts.undecryptable += 1;
        continue;
      }
      await settle(
        counts,
        () => rewrite(row.context!, row.value),
        async (value) => {
          const updated = (await db.execute(sql`
            update ${table} set ${column} = ${value}
            where ctid = ${row.ctid}::tid and ${column} = ${row.value}
            returning 1 as ok
          `)) as unknown as unknown[];
          return updated.length === 1;
        },
        apply,
      );
    }
    if (rows.length < BATCH) return counts;
    after = rows[rows.length - 1]!.ctid;
  }
}

async function rewriteCaptureStorage(apply: boolean): Promise<RewriteCounts> {
  const counts = empty();
  const rows = (await db.execute(sql`
    select ctid::text as ctid, account_id::text as context, storage->>'secret_access_key_enc' as value
    from kortix.capture_workspaces
    where coalesce(storage->>'secret_access_key_enc', '') <> ''
  `)) as unknown as { ctid: string; context: string; value: string }[];
  for (const row of rows) {
    await settle(
      counts,
      () => rewriteStorageSecretForCurrentKey(row.context, row.value),
      async (value) => {
        const updated = (await db.execute(sql`
          update kortix.capture_workspaces
          set storage = jsonb_set(storage, '{secret_access_key_enc}', to_jsonb(${value}::text))
          where ctid = ${row.ctid}::tid and storage->>'secret_access_key_enc' = ${row.value}
          returning 1 as ok
        `)) as unknown as unknown[];
        return updated.length === 1;
      },
      apply,
    );
  }
  return counts;
}

async function rewriteVapid(apply: boolean): Promise<RewriteCounts> {
  const counts = empty();
  const rows = (await db.execute(sql`
    select value->>'private_key_enc' as value from kortix.platform_settings
    where key = ${VAPID_SETTING_KEY} and coalesce(value->>'private_key_enc', '') <> ''
  `)) as unknown as { value: string }[];
  for (const row of rows) {
    await settle(
      counts,
      () => resealVapidPrivateKeyForCurrentKey(row.value),
      async (value) => {
        const updated = (await db.execute(sql`
          update kortix.platform_settings
          set value = jsonb_set(value, '{private_key_enc}', to_jsonb(${value}::text))
          where key = ${VAPID_SETTING_KEY} and value->>'private_key_enc' = ${row.value}
          returning 1 as ok
        `)) as unknown as unknown[];
        return updated.length === 1;
      },
      apply,
    );
  }
  return counts;
}

/** Row counts of the unused encrypted columns, so an operator sees whether they hold anything. */
async function countUnused(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const { table, column } of MASTER_KEY_UNUSED_COLUMNS) {
    const [row] = (await db.execute(sql`
      select count(*)::int as n from ${kortixTable(table)}
      where ${sql.identifier(column)} is not null and ${sql.identifier(column)} <> ''
    `)) as unknown as { n: number }[];
    out[`${table}.${column}`] = row?.n ?? 0;
  }
  return out;
}

/**
 * Rewrite (or, without `apply`, only classify) every value under the master
 * key. Refuses to run without a previous key: there is nothing to move.
 */
export async function rewriteMasterKeyValues(input: { apply: boolean }): Promise<{ report: RewriteReport; unused: Record<string, number> }> {
  if (masterKeysForReading().length < 2) {
    throw new Error('API_KEY_SECRET_PREVIOUS is not set: there is no previous master key to move values from');
  }
  const report: RewriteReport = {};
  for (const target of MASTER_KEY_COLUMNS) {
    report[`${target.table}.${target.column}`] = await rewriteColumn(target, input.apply);
  }
  report['capture_workspaces.storage.secret_access_key_enc'] = await rewriteCaptureStorage(input.apply);
  report['platform_settings.web_push_vapid.private_key_enc'] = await rewriteVapid(input.apply);
  return { report, unused: await countUnused() };
}
