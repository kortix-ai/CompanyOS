# Key management

How Kortix stores, rotates and retires its cryptographic keys and service
secrets. It is the developer evidence for CASA requirement 4.1.3 ("key
management: storage, rotation and expiration"). The algorithms and key sizes
are in the code; this file names where each key lives and when it changes.

## Where keys live

- Hosted environments (dev, staging, prod) read every secret from one AWS
  Secrets Manager secret per environment (`kortix-<env>-env`), encrypted with
  the AWS-managed KMS key `alias/aws/secretsmanager`. The ECS services (API,
  worker, LLM gateway) receive it as `KORTIX_ENV_JSON` at task start.
- The repository holds secrets only as dotenvx ciphertext (`apps/api/.env`).
  The decryption keys are in Dotenv Armor, never in git. The **dotenvx-secrets**
  skill has the procedure.
- No secret is written to a log, an audit event or an error report. Access
  logs redact credential query parameters and credential path segments.

## The keys

| Key | Use | Generated | Rotation |
|---|---|---|---|
| `API_KEY_SECRET` (master key) | HKDF-SHA256 input for every AES-256-GCM data key (connector tokens, user and account secrets, storage keys, the VAPID private key); HMAC-SHA256 key for short-lived signed tokens and secret handles; pepper of the scrypt hashes of API keys, PATs, service accounts, OAuth and gateway tokens | 256 bits from a CSPRNG (`openssl rand -base64 32`) | On suspected exposure, and at least every 2 years. See "Rotate the master key". |
| Data-encryption keys | AES-256-GCM, one per project or account and purpose | Derived with HKDF-SHA256 at use, never stored | Change with the master key. A fresh 96-bit IV per message. |
| `KORTIX_APPS_EDGE_SECRET`, `KORTIX_PREVIEW_EDGE_SECRET` | HMAC the Cloudflare Workers put on App and preview requests | 256 bits, CSPRNG | `new,old` in the env, Worker secret, then `new` alone (the **kortix-release** skill, step 10). Prod: own values since 2026-12-06. |
| `KORTIX_APPS_ACCESS_SECRET` | HMAC of App viewer access cookies | 256 bits, CSPRNG | Replace the value; viewers sign in to private Apps again. Prod: own value since 2026-12-06. |
| Supabase user-token signing key | ES256 signatures on user access tokens | Supabase signing keys (asymmetric) | Supabase signing-key rotation: a standby key is published in the JWKS before it signs. The legacy HS256 secret is revoked on staging (pentest register #3). |
| Supabase service keys (`sb_secret_…`) | Server calls to Supabase | Supabase API keys | On exposure and on staff departure. Prod last rotated 2026-12-05; the old key was deleted. |
| Database password | API, worker, gateway, migrations | Random | On exposure and on staff departure. Prod last rotated 2026-12-05. Run it in a quiet window: tasks on the old secret fail until they are replaced. |
| Internal service tokens (`INTERNAL_SERVICE_KEY`, `GATEWAY_INTERNAL_TOKEN`) | Service-to-service calls | Random | On exposure and on staff departure. Prod last rotated 2026-12-05. |
| Third-party keys (Stripe, GitHub App, Platinum, Upstash, email providers) | Vendor APIs | Issued by the vendor | On exposure and on staff departure, and reviewed once a year. Roll in the vendor console, store without printing the value, restart, verify, then revoke the old key. |
| User API keys and personal access tokens | Programmatic access | 190 bits from `crypto.randomInt` | The owner revokes them in Settings. Only scrypt hashes are stored. |

## Rotate the master key

`API_KEY_SECRET_PREVIOUS` keeps the replaced key readable while stored values
move (`apps/api/src/shared/master-key.ts`). It is read-only: new values,
signatures and hashes always use `API_KEY_SECRET`.

1. Generate the new key (256 bits, CSPRNG). Never print it.
2. In `kortix-<env>-env` set `API_KEY_SECRET_PREVIOUS` to the old value and
   `API_KEY_SECRET` to the new one. Restart the API, the worker and the gateway
   together.
3. What keeps working at once: every stored credential (decrypt falls back to
   the previous key), API keys, PATs, service accounts, OAuth and gateway
   tokens (a match on the previous-key hash re-hashes the row), session secret
   handles, and control of running Apps (retried with the previous-key
   bearer). What resets once: short-lived signed tokens (upload, preview,
   chat-channel state, cursors; minutes) and eval task links.
4. Re-encrypt the stored values, staging first:
   `bun run apps/api/scripts/rotate-master-key.ts` (dry run: counts per column),
   then `--apply`. Run it with the environment's own values, inside that
   environment. It prints counts only.
5. Remove `API_KEY_SECRET_PREVIOUS` when a dry run reports `would_rewrite=0`
   for every column and no token hash still matches only the previous key
   (each token re-hashes on its first use; allow at least 30 days).
6. Record the rotation date in the table above.

The API warns at start when `API_KEY_SECRET` is shorter than 32 characters.

## On suspected exposure

1. Rotate the exposed key with the procedure above (or the vendor console).
2. Search the audit log and the access logs for use of the old value.
3. Record the incident in the **learnings** ledger.
