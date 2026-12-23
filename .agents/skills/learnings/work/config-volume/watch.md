---
title: Config v2 watch — the alarms an agent reads during the config volume rollout
status: alarms defined in `infra/terraform/compliance-monitoring/config-watch-alarms.tf` (plan item A4); thresholds are placeholders until A4.1
owner: Dimitrije
updated: 2026-12-23
---

# Config v2 watch

## What it is

The first prod switch to the config volume regressed: API CPU spikes that
followed repeated git reads, and infra errors on the config path. Before a
wider rollout, prod runs a 72-hour watch with no error. The watch is 11
CloudWatch alarms in eu-central-1. They notify nobody: no alarm, OK or
insufficient-data action. An agent reads their state when asked. Every name
starts with `kortix-prod-euc1-config-watch-`.

The method, the route lists and the thresholds are in the header of
`infra/terraform/compliance-monitoring/config-watch-alarms.tf`. Every
threshold is a Terraform variable in that file.

## The alarms

The name is `kortix-prod-euc1-config-watch-<suffix>`. Each period is 5
minutes unless the row says otherwise. Defaults are placeholders until A4.1.

| Suffix | ALARM means | Default threshold | First query |
|---|---|---|---|
| `api-cpu-high` | The busiest prod API web task used more than 80 % CPU in each of 5 one-minute periods (AWS/ECS `CPUUtilization`, Maximum). INSUFFICIENT_DATA: the service sends no CPU data. | 80 % | `git-reads-by-workspace`, then the CPU command |
| `git-reads` | The API started more git reads on workspace stores than the threshold in 5 minutes, summed over every workspace and process. INSUFFICIENT_DATA: the API build in prod does not write the `config_git_reads` line yet (see "Before the metric line is live"). | 30,000 | `git-reads-by-workspace` |
| `config-5xx-rate` | More than 2 % of the config, file and drive routes answered 5xx (at least 100 requests). | 2 % | `config-routes` |
| `config-latency-p95` | p95 of the config, file and drive routes was 3 s or more in 2 periods in a row: more than 5 % of the requests took at least 3 s. | 3 s | `config-routes` |
| `config-latency-p99` | The same for p99: more than 1 % took at least 10 s. | 10 s | `config-routes` |
| `session-5xx-rate` | More than 2 % of session create and start answered 5xx. | 2 % | `session-routes` |
| `session-latency-p95` | p95 of session create and start was 16 s or more in 2 periods in a row. `/start` holds a request up to 15 s while the box boots, so this counts only time past the hold. | 16 s | `session-routes` |
| `session-latency-p99` | The same for p99. The API answers 503 at 25 s. | 20 s | `session-routes` |
| `config-releases-errors` | More warn or error lines with `[config-releases]` (the config a box receives) than the threshold. | 50 | `error-lines` |
| `drives-errors` | The same for `[drives]` (config and files volumes). | 50 | `error-lines` |
| `repo-sync-errors` | The same for `[repo-sync]` (GitHub sync). | 50 | `error-lines` |

The config, file and drive routes are `/v1/{workspaces,projects}/:workspaceId/config*`
(versions, changes, export, restore, config-archives),
`/v1/{workspaces,projects}/:workspaceId/files*` and `/v1/drives*`: 57 routes
of `tests/spec/routes.generated.json`. Session create and start are
`POST /v1/{workspaces,projects}/:workspaceId/sessions` and
`POST /v1/{workspaces,projects}/:workspaceId/sessions/:sessionId/start`.

## Commands

Every command needs AWS credentials for the Kortix account that can read
CloudWatch in eu-central-1 (`aws login`, then `AWS_PROFILE`). All of them are
reads.

State now:

```bash
aws cloudwatch describe-alarms --region eu-central-1 \
  --alarm-name-prefix kortix-prod-euc1-config-watch- \
  --query 'MetricAlarms[].[AlarmName,StateValue,StateUpdatedTimestamp,StateReason]' \
  --output table
```

Every state change in the last 72 hours (CloudWatch keeps 30 days):

```bash
since=$(date -u -d '-72 hours' +%FT%TZ 2>/dev/null || date -u -v-72H +%FT%TZ)
aws cloudwatch describe-alarm-history --region eu-central-1 \
  --history-item-type StateUpdate --start-date "$since" \
  --query "AlarmHistoryItems[?starts_with(AlarmName, 'kortix-prod-euc1-config-watch-')].[Timestamp,AlarmName,HistorySummary]" \
  --output table
```

The number of times a watch alarm went to ALARM in that window (0 is the
goal):

```bash
aws cloudwatch describe-alarm-history --region eu-central-1 \
  --history-item-type StateUpdate --start-date "$since" \
  --query "length(AlarmHistoryItems[?starts_with(AlarmName, 'kortix-prod-euc1-config-watch-') && contains(HistorySummary, 'to ALARM')])"
```

CPU of the web service, busiest task and fleet average, per 5 minutes:

```bash
aws cloudwatch get-metric-statistics --region eu-central-1 \
  --namespace AWS/ECS --metric-name CPUUtilization \
  --dimensions Name=ClusterName,Value=kortix-prod-euc1 Name=ServiceName,Value=kortix-prod-euc1 \
  --statistics Maximum Average --period 300 --start-time "$since" \
  --end-time "$(date -u +%FT%TZ)" --output table
```

## What "72 hours with no error" means

The watch passes when all of these hold for 72 hours in a row:

1. No `kortix-prod-euc1-config-watch-*` alarm went to ALARM. The count
   command above prints `0` for the 72 hours.
2. At the end, every watch alarm is OK. One exception: `git-reads` may be
   INSUFFICIENT_DATA while the API build in prod does not write the metric
   line. Then the query `git-reads` must stay below the threshold in every
   5-minute bin of the window.
3. `api-cpu-high` was never INSUFFICIENT_DATA for longer than 10 minutes. No
   CPU data means the alarm watched nothing.
4. The prod outage alarms (`kortix-prod-euc1-api-latency-p95`,
   `kortix-prod-euc1-api-5xx-rate`, `kortix-prod-euc1-gateway-5xx-rate`,
   `prod-outage-alarms.tf`) did not go to ALARM either. They page a person,
   so a person already knows.

An ALARM restarts the 72 hours. The new window starts when the alarm is OK
again and its cause is written down. A false alarm (a threshold below normal
traffic) is fixed by a threshold change that cites the 7-day query, and the
72 hours restart after it is applied.

## Logs Insights queries

Run each against the log group `/ecs/kortix-prod-euc1` in eu-central-1, in
the console or with the CLI:

```bash
qid=$(aws logs start-query --region eu-central-1 --log-group-name /ecs/kortix-prod-euc1 \
  --start-time "$(date -u -d '-72 hours' +%s 2>/dev/null || date -u -v-72H +%s)" \
  --end-time "$(date -u +%s)" --query-string "$QUERY" --query queryId --output text)
sleep 20; aws logs get-query-results --region eu-central-1 --query-id "$qid"
```

A query scans every byte of the time range. Use the shortest range that
answers the question.

`git-reads`: git reads per 5 minutes over every workspace. It reads the
per-workspace lines, so it works on every API build, also before the metric
line is live:

```
filter @message like "] config git reads {"
| parse @message /"reads":(?<reads>\d+)/
| stats sum(reads) as git_reads by bin(5m)
| sort git_reads desc
| limit 20
```

`git-reads-by-workspace`: which workspaces and which process roles read
through git, and which git commands (narrow the time range to the alarm):

```
filter @message like "] config git reads {"
| parse @message /"project_id":"(?<project_id>[^"]+)","reads":(?<reads>\d+),"by_op":(?<by_op>\{[^}]*\})/
| parse @message /"process_role":"(?<role>[a-z]+)"/
| stats sum(reads) as git_reads, count(*) as windows, latest(by_op) as last_ops by project_id, role
| sort git_reads desc
| limit 20
```

`git-reads-metric`: the line the `git-reads` alarm reads (after the API
release that writes it):

```
filter kortix_metric = "config_git_reads"
| stats sum(reads) as git_reads, max(projects) as max_workspaces by bin(5m), process_role
```

`config-routes`: requests, 5xx, p95 and p99 of the config, file and drive
routes. Change `by bin(5m)` to `by route` to find the route that moves them:

```
filter @message like "Request completed: "
| parse @message /Request completed: (?<method>\S+) (?<path>\S+) (?<status>\d+) (?<ms>\d+)ms \{"event":"http_request_completed","http_route":"(?<route>[^"]+)"/
| parse @message /Request completed: \S+ \S+ (?<err>5\d\d) /
| filter route like /\/:workspaceId\/(config|files)|^\/v1\/drives/
| stats count(*) as requests, count(err) as errors_5xx, pct(ms, 95) as p95_ms, pct(ms, 99) as p99_ms by bin(5m)
| sort p95_ms desc
| limit 20
```

`session-routes`: the same for session create and start:

```
filter @message like "Request completed: POST "
| parse @message /Request completed: (?<method>\S+) (?<path>\S+) (?<status>\d+) (?<ms>\d+)ms \{"event":"http_request_completed","http_route":"(?<route>[^"]+)"/
| parse @message /Request completed: \S+ \S+ (?<err>5\d\d) /
| filter route like /\/:workspaceId\/sessions(\/:sessionId\/start)?$/
| stats count(*) as requests, count(err) as errors_5xx, pct(ms, 95) as p95_ms, pct(ms, 99) as p99_ms by bin(5m)
| sort p95_ms desc
| limit 20
```

`error-lines`: the warn and error lines the three error alarms count, per
prefix. Change `by prefix, bin(5m)` to `by prefix, text` for the top
messages:

```
filter @message like /\[(config-releases|drives|repo-sync)\]/
| filter @message not like /\[(INFO|DEBUG)\]/ and @message not like /\[config-releases\] pruned/
| parse @message /\[(?<prefix>config-releases|drives|repo-sync)\] (?<text>.{0,120})/
| stats count(*) as lines by prefix, bin(5m)
| sort lines desc
| limit 20
```

## Before the metric line is live

The `git-reads` alarm reads one JSON line per API process and minute:
`{"kortix_metric":"config_git_reads","reads":11,"projects":2,"window_s":60,"process_role":"web"}`
(`apps/api/src/lib/config-git-reads.ts`). It reaches prod with the API
release that contains the config watch change. Check that the line exists:

```bash
aws logs filter-log-events --region eu-central-1 --log-group-name /ecs/kortix-prod-euc1 \
  --filter-pattern '{ $.kortix_metric = "config_git_reads" }' \
  --start-time "$(( ($(date -u +%s) - 3600) * 1000 ))" --max-items 1 \
  --query 'events[].message' --output text
```

No line: the alarm shows INSUFFICIENT_DATA, and the query `git-reads` is the
measure.

## A4.1: set the thresholds from 7 days of prod data

1. Run each query over 7 days (one query per day when the scan is large).
   Take the 99th percentile of the 5-minute values: `git_reads`, the error
   lines per prefix, `p95_ms` and `p99_ms` per route group, and
   `100 * errors_5xx / requests`. Take the CPU Maximum per minute from the
   CPU command with `--period 60`.
2. Set each threshold above that value and below the regression the alarm is
   for, the method of `prod-outage-alarms.tf`. Check that a route group has
   at least `config_watch_min_requests_per_5m` requests in a normal 5 minutes;
   if not, its rate and percentile alarms cannot fire.
3. Write the method and the numbers into the header of
   `config-watch-alarms.tf` (latency and percentages are fine; no request
   counts), change the variable defaults, and remove `TODO(A4.1)`.

## Before a merge that changes the alarms

A merge to `dev` applies `compliance-monitoring` to prod
(`terraform-apply-global.yml`). Before it:

1. Run `terraform fmt -check`, `terraform validate` and `terraform test` in
   `infra/terraform/compliance-monitoring` (`terraform init -backend=false`
   first).
2. Run `python3 -I infra/terraform/compliance-monitoring/scripts/check_config_watch_patterns.py`.
   It sends every pattern and synthetic lines in the API's formats to
   `aws logs test-metric-filter` (read-only). It must print `ok` for all 12
   filters.
3. CloudWatch allows 5 metric filters with a regex per log group, and the
   watch uses 4. The other filters with a regex must be at most 1:

   ```bash
   aws logs describe-metric-filters --region eu-central-1 --log-group-name /ecs/kortix-prod-euc1 \
     --query "metricFilters[?contains(filterPattern, '%')].filterName"
   ```

## When the rollout ends

Delete `config-watch-alarms.tf`, `tests/config_watch_alarms.tftest.hcl` and
`scripts/check_config_watch_patterns.py` in one change. The metric line in
`config-git-reads.ts` goes with the git read path (P9).
