---
recorded: 2026-12-05T15:39:42Z
incident_date: 2026-12-05
supersedes: 2026-12-04T173910Z-date-a-migration-from-utc-date-u-or-pnpm-migrate-create-neve.md
---
# Date a migration from date -u, and while dev's newest stamp is ahead of UTC, wait for it instead of dating after it

**Rule:** Take a migration's 17-digit stamp from `date -u +%Y%m%d%H%M%S000` or `pnpm migrate:create`, never from a local clock or a round hour. When `dev`'s newest migration is dated ahead of UTC, do not date yours after it: that stamp is in the future too. Wait until that time, then take a fresh `date -u` stamp. A re-date with `git mv` follows the same rule.

**Trigger surface:** Naming or re-dating a file under `packages/db/migrations/`, above all after `check-migration-order.sh` says that `dev`'s newest migration is dated ahead of UTC.

**Incident:** 2026-12-05. Three merges into `dev` in one hour, each dated after the one before: #13788 (stamp 15:00 UTC, merged 14:05:49 UTC, 54 min ahead), #13804 (stamp 15:10, merged 14:51:26, 18 min ahead) and #13807 (stamp 15:11, merged 15:04:47, 6 min ahead, re-dated twice by renames inside merge commits). A future stamp on `dev` spreads: every later migration must sort after it, so authors date theirs in the future too, and every other branch with a migration waits until the clock passes the newest stamp (here until 15:11 UTC). Cause: the base of each branch had the 10-minute push guard, and every push of #13788 and #13804 carried a stamp at least 18 min ahead, so no local hook checked those pushes. A local hook cannot be the enforcer.

**Enforcement:** The CI job "Migrations are sequential" (`.github/workflows/db-migrations.yml`) runs `scripts/check-migration-order.sh --merged` on every push to `dev` and on the release pull request. It fails while any migration on the commit is dated more than 5 min ahead of UTC, and says to wait and re-run the job, never to rename. The same script refuses a new migration more than 5 min ahead at commit (`.githooks/pre-commit`, renames included, with or without a dev ref), at push, and before a merge (`--pr <n>`). Its refusal names `dev`'s future newest file and the time to wait for. Tests: `tests/unit/migration-future-date-staged.test.ts`, `tests/unit/migration-order-guard.test.ts` and `tests/unit/migration-order-ci.test.ts`, with the fake clock `MIGRATION_ORDER_NOW`. Changed from `2026-12-04T173910Z`: the slack is 5 min, not 10 (#13807's 6 min passed the old one), and the commit-time check and the CI rule are new. This also closes the open enforcement TODO of `2026-11-24T001637Z`.
