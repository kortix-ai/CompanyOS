---
recorded: 2026-12-22T14:01:08Z
incident_date: 2026-12-22
---
# Name the holders of a saturated database pool, not only the waiters: log every in-flight pool operation by route and kind when the pool fills

**Rule:** A pool-wait brownout is diagnosed from who HOLDS the connections, not from the requests that waited. Every operation on the API request pool registers in `apps/api/src/shared/db-holders.ts` with its route (or `background`) and kind (`statement`, or `transaction` from BEGIN to COMMIT). When `POOL_SIZE` operations have each been in flight for 1 s, one `[db-pool] saturated` warn per 30 s per process lists them, oldest first. Start an incident at that line: its oldest groups are the holders. A new pool or a connection taken outside `createDb`'s hooks (`reserve()`, a raw client) must report to the same tracker, or that line cannot name it.

**Trigger surface:** Triaging API 503s at the request deadline with `db_pool_wait_suspected`; adding a database client, pool or long transaction to the API; changing `DbHooks` in `packages/db/src/client.ts`.

**Incident:** 2026-12-21 and 2026-12-22, prod. Twice, for one to a few minutes, almost every API route answered 503 at the 25 s deadline with its time in the `db` stage. The database logged no slow statement, lock wait or timeout, the pooler logged no error, and a route without a database call stayed at about 1 ms, so the event loop was healthy. No deploy ran. Nothing recorded what held the connections, so the trigger stayed unproven (KRTX-5911).

**Enforcement:** `apps/api/src/shared/db-holders.test.ts` (healthy traffic stays silent; a saturated pool logs once per interval and names the oldest holders first; route labels carry no id), and `packages/db/src/client.test.ts` (`instrumentSql` reports a transaction as `transaction` and its statements as `statement`).
