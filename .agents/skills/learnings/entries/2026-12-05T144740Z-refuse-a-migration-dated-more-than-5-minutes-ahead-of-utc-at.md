---
recorded: 2026-12-05T14:47:40Z
incident_date: 2026-12-05
supersedes: 2026-12-04T173910Z-date-a-migration-from-utc-date-u-or-pnpm-migrate-create-neve.md
---
# Refuse a migration dated more than 5 minutes ahead of UTC at commit, push and merge

**Rule:** Give every migration in `packages/db/migrations/` a 17-digit stamp from `date -u +%Y%m%d%H%M%S000`, never later than the current UTC time. Never take it from a local clock. A stamp ahead of UTC makes every later migration sort before it until the clock passes it.

**Trigger surface:** Naming or renaming a file under `packages/db/migrations/`, by hand or from a tool that reads the local clock. A `git commit` or `git push` that adds such a file.

**Incident:** 2026-12-05, #13788. This is the third break of the rule (2026-11-24, 2026-12-04, 2026-12-05). It merged one migration into `dev` at 14:05 UTC, stamped 15:00 UTC (55 min ahead: a UTC+1 local time read as UTC). The push guard of 2026-12-04 missed it for 3 reasons: no check ran at commit time, `gh pr merge` runs no hook, and the CI job "Migrations are sequential" checked only the order, not the clock. Until 15:00 UTC the pre-push guard refused every push of a branch with an earlier migration. 2 phase branches and every sub-branch cut from them re-dated their migrations after 15:00 UTC.

**Enforcement:** `scripts/check-migration-order.sh` refuses a new migration (one `origin/dev` does not have) whose stamp is more than 5 minutes ahead of UTC. It names the file, the minutes ahead, the current UTC time and the fix. It runs at three points: `.githooks/pre-commit` (`--staged`, future check only), `.githooks/pre-push`, and before every merge (`--pr <n>`, `--head <rev>`). The CI job "Migrations are sequential" (`.github/workflows/db-migrations.yml`) applies the same 5-minute rule to each added migration on the push to `dev`, so a merge that skipped every local hook turns it red. The job repeats the rule inline: the script reads `origin/dev`, which already holds the merge on a push. A file already on `origin/dev` never fails. Tests: `tests/unit/migration-future-date-staged.test.ts` (commit time, fake clock `MIGRATION_ORDER_NOW`) and `tests/unit/migration-order-guard.test.ts` ("timestamp ahead of UTC", push time).
