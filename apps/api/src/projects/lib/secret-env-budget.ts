/**
 * The write-time half of `@kortix/api-contract/secret-env-value`: refuse a
 * value the sandbox environment cannot carry before it is stored, with the
 * size, instead of withholding it at delivery with no word to the person who
 * typed it.
 */
import { projectSecrets } from '@kortix/db';
import { secretValueWriteRefusal } from '@kortix/api-contract/secret-env-value';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../../shared/db';

type Refusal = NonNullable<ReturnType<typeof secretValueWriteRefusal>>;

/** Does a row with this delivery reach the sandbox as an env var? */
export function secretIsEnvDelivered(strategy: string | null | undefined, consumer: string | null | undefined): boolean {
  return (strategy ?? 'runtime') === 'runtime' && (consumer == null || consumer === 'sandbox');
}

/**
 * Plaintext bytes of an AES-GCM envelope (`v1:iv:tag:ciphertext`): GCM adds
 * no bytes, so the unpadded base64url ciphertext gives the exact length with
 * no decryption.
 */
function envelopePlaintextBytes(valueEnc: string): number {
  const ciphertext = valueEnc.split(':')[3] ?? '';
  return Math.floor((ciphertext.length * 3) / 4);
}

/**
 * `NAME=VALUE\0` bytes of the project's shared environment-delivered secrets,
 * leaving out `excludeName` (the KEY being written replaces its own value).
 * A KEY stored under several identifiers counts once, at its largest value:
 * a session receives one value per KEY.
 */
async function otherEnvSecretBytes(projectId: string, excludeName: string): Promise<number> {
  const rows = await db
    .select({
      name: projectSecrets.name,
      strategy: projectSecrets.strategy,
      consumer: projectSecrets.consumer,
      valueEnc: projectSecrets.valueEnc,
    })
    .from(projectSecrets)
    .where(and(eq(projectSecrets.projectId, projectId), isNull(projectSecrets.ownerUserId)));
  const largest = new Map<string, number>();
  for (const row of rows) {
    if (row.name === excludeName || !secretIsEnvDelivered(row.strategy, row.consumer)) continue;
    const bytes = Buffer.byteLength(row.name, 'utf8') + 2 + envelopePlaintextBytes(row.valueEnc);
    largest.set(row.name, Math.max(largest.get(row.name) ?? 0, bytes));
  }
  let total = 0;
  for (const bytes of largest.values()) total += bytes;
  return total;
}

/**
 * The refusal for writing `value` under `name`, or null. Reads the project's
 * other secrets only when the value is delivered as an env var.
 */
export async function secretValueWriteRefusalFor(input: {
  projectId: string;
  label: string;
  name: string;
  value: string;
  envDelivered: boolean;
}): Promise<Refusal | null> {
  const local = secretValueWriteRefusal({ ...input, otherEnvBytes: 0 });
  if (local || !input.envDelivered) return local;
  return secretValueWriteRefusal({
    ...input,
    otherEnvBytes: await otherEnvSecretBytes(input.projectId, input.name),
  });
}
