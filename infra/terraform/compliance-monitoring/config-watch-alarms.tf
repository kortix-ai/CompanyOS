# Config v2 watch: the alarms an agent reads during the config volume rollout.
#
# Workspaces move from git-backed config to a versioned config volume (the
# per-workspace flag `config_volume`). The first prod switch regressed: API CPU
# spikes that followed repeated git reads, and infra errors on the config path.
# Before a wider rollout, prod runs a 72-hour watch with no error. These alarms
# are that watch. The runbook (what each alarm means, the commands, the Logs
# Insights query behind each metric, and what "72 hours with no error" means)
# is `.agents/skills/learnings/work/config-volume/watch.md`.
#
# Nobody is paged or notified. No alarm here has an alarm, OK or
# insufficient-data action; an agent reads their state on demand. Every alarm
# name starts with `kortix-prod-euc1-config-watch-`, so one prefix lists all
# of them. They carry no `Control` tag: they are not evidence for a SOC 2
# control. `tests/config_watch_alarms.tftest.hcl` checks the names, the empty
# actions and the patterns with mocked AWS reads.
#
# Why here and not in modules/ecs-api, where the worker CPU alarm lives: that
# module's alarms are permanent, exist in every environment and notify the
# alerts topic, and the environment roots apply them. This set is prod only,
# temporary, notifies nobody, and goes away in one file when the rollout ends.
# This root applies on every merge to dev (terraform-apply-global.yml).
#
# The alarms:
# - api-cpu-high: the busiest API web task above 80 % CPU for 5 minutes in a
#   row (AWS/ECS CPUUtilization of the web service, statistic Maximum: the task
#   with the highest use). Target tracking holds the fleet Average near the
#   55 % scale-out target, so one task made hot by one workspace's git reads
#   does not move the Average. The worker has its own alarm (modules/ecs-api).
# - git-reads: the git processes the API starts on workspace stores, summed
#   over every workspace and process, from the `config_git_reads` metric line
#   (apps/api/src/lib/config-git-reads.ts). The per-workspace
#   `config git reads` lines hold the same counts, but a metric filter cannot
#   read a number from them: they are not JSON events. Until an API build that
#   writes the metric line runs in prod, this alarm has no data and shows
#   INSUFFICIENT_DATA.
# - config-5xx-rate, config-latency-p95, config-latency-p99: the API routes
#   that read or write config and files: /v1/{workspaces,projects}/
#   :workspaceId/config* (versions, changes, export, restore, config-archives),
#   /v1/{workspaces,projects}/:workspaceId/files*, and /v1/drives*. That is 57
#   routes of tests/spec/routes.generated.json.
# - session-5xx-rate, session-latency-p95, session-latency-p99: session create
#   (POST /v1/{workspaces,projects}/:workspaceId/sessions) and start
#   (POST .../sessions/:sessionId/start). They are apart from the config
#   routes: /start holds the request up to 15 s while the box boots
#   (START_AWAIT_MAX_MS), so its latency is not comparable.
# - config-releases-errors, drives-errors, repo-sync-errors: warn and error
#   lines with the prefix `[config-releases]`, `[drives]` or `[repo-sync]`
#   (GitHub sync). The pattern counts every line with the prefix that is not an
#   INFO or DEBUG line, so the `console.warn` lines of config-releases, which
#   carry no level, count too.
#
# How the patterns read the request line. The line is
#   [<time>] [INFO] Request completed: GET /v1/workspaces/<id>/config/versions 200 41ms {"event":"http_request_completed","http_route":"/v1/workspaces/:workspaceId/config/versions",...}
# The route group is matched on `http_route`, the route template in the first
# space-free part of the JSON, so a workspace id never reaches a pattern. The
# duration is `<n>ms`, and a metric filter cannot publish that as a number. So
# each percentile alarm counts the requests that took at least its threshold:
# p95 is above T exactly when more than 5 % of the requests took T or longer
# (p99: more than 1 %). A regex on the duration field counts them. CloudWatch
# allows 2 regex per pattern and 5 filters with a regex per log group. This
# file adds 4. No other filter on the log group in this repo uses a regex;
# filters made outside Terraform are not checked here (watch.md has the
# command that lists them).
#
# Thresholds. TODO(A4.1): set from 7 days of prod data. AWS credentials were
# expired when this file was written, so every threshold is a variable with a
# conservative default, and watch.md has the queries that give the 7-day data:
# - CPU 80 %: 25 points above the 55 % scale-out target.
# - config p95 3 s, p99 10 s: above the whole API's normal tail. Its 5-minute
#   p95 had its 99th percentile at 3.06 s in the week before 2026-12-15
#   (prod-outage-alarms.tf).
# - session p95 16 s, p99 20 s: above the 15 s hold of /start, so they count
#   only time the API spent past the hold. The API answers 503 at 25 s.
# - 5xx 2 %: the threshold of the prod outage alarm for every /v1 route.
# - git reads 30,000 per 5 minutes (100 git processes a second across the
#   fleet) and 50 error lines per prefix per 5 minutes: placeholders. No
#   baseline of either exists yet.
# - At least 100 requests in the 5 minutes before a rate or percentile counts,
#   so a few slow or failed requests in a quiet period do not fire.

variable "config_watch_api_cpu_percent" {
  description = "Config watch: the busiest API web task's CPU (%) that is too high for 5 minutes in a row. TODO(A4.1)."
  type        = number
  default     = 80
}

variable "config_watch_git_reads_per_5m" {
  description = "Config watch: git reads by the API, summed over every workspace, that are too many in 5 minutes. TODO(A4.1)."
  type        = number
  default     = 30000
}

variable "config_watch_5xx_percent" {
  description = "Config watch: the 5xx share (%) of the config routes or the session routes that is too high over 5 minutes. TODO(A4.1)."
  type        = number
  default     = 2
}

variable "config_watch_min_requests_per_5m" {
  description = "Config watch: the requests a route group needs in 5 minutes before its 5xx rate or percentile alarm can fire."
  type        = number
  default     = 100
}

variable "config_watch_latency_seconds" {
  description = "Config watch: the p95 and p99 latency (whole seconds) above which each route group is too slow. TODO(A4.1)."
  type = object({
    config_p95  = number
    config_p99  = number
    session_p95 = number
    session_p99 = number
  })
  default = {
    config_p95  = 3
    config_p99  = 10
    session_p95 = 16
    session_p99 = 20
  }
  validation {
    condition     = alltrue([for s in values(var.config_watch_latency_seconds) : s >= 1 && s <= 99 && floor(s) == s])
    error_message = "Each latency threshold is a whole number of seconds from 1 to 99: the duration regex is built for that range."
  }
}

variable "config_watch_error_lines_per_5m" {
  description = "Config watch: the warn and error lines per prefix that are too many in 5 minutes. TODO(A4.1)."
  type = object({
    config_releases = number
    drives          = number
    repo_sync       = number
  })
  default = {
    config_releases = 50
    drives          = 50
    repo_sync       = 50
  }
}

locals {
  config_watch_prefix    = "kortix-prod-euc1-config-watch"
  config_watch_namespace = "Kortix/ConfigWatch"
  config_watch_tags = {
    ManagedBy = "terraform"
    Stack     = "compliance-monitoring"
    Purpose   = "config-volume-watch"
  }

  # The fields of a request line around the route group's own conditions.
  # `route` is the first space-free part of the JSON; it holds `http_route`.
  config_watch_route_groups = {
    config = {
      label  = "config and file routes (config*, files*, drives)"
      metric = "Config"
      method = "method"
      path   = "path=\"/v1/*\""
      route  = "route=\"*/:workspaceId/config*\" || route=\"*/:workspaceId/files*\" || route=\"*/v1/drives*\""
    }
    session = {
      label  = "session create and start (POST .../sessions, POST .../sessions/:sessionId/start)"
      metric = "Session"
      method = "method=POST"
      path   = "path=\"*/sessions\" || path=\"*/start\""
      route  = "route=\"*/:workspaceId/sessions*\""
    }
  }

  config_watch_latency = {
    config-p95  = { group = "config", percentile = 95, seconds = var.config_watch_latency_seconds.config_p95 }
    config-p99  = { group = "config", percentile = 99, seconds = var.config_watch_latency_seconds.config_p99 }
    session-p95 = { group = "session", percentile = 95, seconds = var.config_watch_latency_seconds.session_p95 }
    session-p99 = { group = "session", percentile = 99, seconds = var.config_watch_latency_seconds.session_p99 }
  }

  # "The duration field is at least S seconds" (S from 1 to 99) as one
  # CloudWatch regex. It has no group (CloudWatch has none) and no comma (a
  # comma separates the fields of the pattern). Whether CloudWatch matches the
  # whole field or a part of it, the answer is the same: a part that matches is
  # the field's tail, and a longer number is a slower request.
  config_watch_at_least = {
    for name, l in local.config_watch_latency : name => (
      l.seconds < 10
      ? "[${l.seconds}-9][0-9]{3}ms$|[0-9]{5}[0-9]*ms$"
      : join("|", concat(
        ["${floor(l.seconds / 10)}[${l.seconds % 10}-9][0-9]{3}ms$"],
        floor(l.seconds / 10) < 9 ? ["[${floor(l.seconds / 10) + 1}-9][0-9]{4}ms$"] : [],
        ["[0-9]{6}[0-9]*ms$"],
      ))
    )
  }

  config_watch_request_filters = merge(
    {
      for group, g in local.config_watch_route_groups : "${group}-requests" => {
        metric  = "${g.metric}Requests"
        pattern = "[ts, level, w1=\"Request\", w2=\"completed:\", ${g.method}, ${g.path}, status, duration, ${g.route}, ...]"
      }
    },
    {
      for group, g in local.config_watch_route_groups : "${group}-server-errors" => {
        metric  = "${g.metric}ServerErrors"
        pattern = "[ts, level, w1=\"Request\", w2=\"completed:\", ${g.method}, ${g.path}, status=5*, duration, ${g.route}, ...]"
      }
    },
    {
      for name, l in local.config_watch_latency : "${name}-slow" => {
        metric  = "${local.config_watch_route_groups[l.group].metric}SlowP${l.percentile}"
        pattern = "[ts, level, w1=\"Request\", w2=\"completed:\", ${local.config_watch_route_groups[l.group].method}, ${local.config_watch_route_groups[l.group].path}, status, duration=%${local.config_watch_at_least[name]}%, ${local.config_watch_route_groups[l.group].route}, ...]"
      }
    },
  )

  config_watch_git_reads_pattern = "{ $.kortix_metric = \"config_git_reads\" }"

  config_watch_error_prefixes = {
    config-releases = {
      metric    = "ConfigReleasesErrorLines"
      threshold = var.config_watch_error_lines_per_5m.config_releases
      # builder.ts writes its one INFO line without a level (console.log "pruned ...").
      pattern = "\"[config-releases]\" -\"[INFO]\" -\"[DEBUG]\" -\"pruned\""
      meaning = "config releases (the config a box receives)"
    }
    drives = {
      metric    = "DrivesErrorLines"
      threshold = var.config_watch_error_lines_per_5m.drives
      pattern   = "\"[drives]\" -\"[INFO]\" -\"[DEBUG]\""
      meaning   = "drives (config and files volumes)"
    }
    repo-sync = {
      metric    = "RepoSyncErrorLines"
      threshold = var.config_watch_error_lines_per_5m.repo_sync
      pattern   = "\"[repo-sync]\" -\"[INFO]\" -\"[DEBUG]\""
      meaning   = "GitHub sync (repo-sync)"
    }
  }
}

# The plan fails when the web service is renamed, instead of the CPU alarm
# watching a service that no longer exists.
data "aws_ecs_cluster" "config_watch_api" {
  provider     = aws.euc1
  cluster_name = "kortix-prod-euc1"
}

data "aws_ecs_service" "config_watch_api" {
  provider     = aws.euc1
  cluster_arn  = data.aws_ecs_cluster.config_watch_api.arn
  service_name = "kortix-prod-euc1"
}

resource "aws_cloudwatch_metric_alarm" "config_watch_api_cpu" {
  provider                  = aws.euc1
  alarm_name                = "${local.config_watch_prefix}-api-cpu-high"
  alarm_description         = "Config watch: the busiest prod API web task used more than ${var.config_watch_api_cpu_percent} % CPU for 5 minutes in a row. During the config volume rollout, look first for a workspace that reads config through git (watch.md, query git-reads by workspace). Notifies nobody."
  namespace                 = "AWS/ECS"
  metric_name               = "CPUUtilization"
  dimensions                = { ClusterName = data.aws_ecs_cluster.config_watch_api.cluster_name, ServiceName = data.aws_ecs_service.config_watch_api.service_name }
  statistic                 = "Maximum"
  period                    = 60
  evaluation_periods        = 5
  datapoints_to_alarm       = 5
  threshold                 = var.config_watch_api_cpu_percent
  comparison_operator       = "GreaterThanThreshold"
  treat_missing_data        = "missing"
  alarm_actions             = []
  ok_actions                = []
  insufficient_data_actions = []
  tags                      = local.config_watch_tags
}

resource "aws_cloudwatch_log_metric_filter" "config_watch_git_reads" {
  provider       = aws.euc1
  name           = "${local.config_watch_prefix}-git-reads"
  log_group_name = local.prod_outage_api_log_group
  pattern        = local.config_watch_git_reads_pattern
  # No default value: before the metric line exists the alarm shows
  # INSUFFICIENT_DATA, not a 0 that looks healthy.
  metric_transformation {
    name      = "GitReads"
    namespace = local.config_watch_namespace
    value     = "$.reads"
    unit      = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "config_watch_git_reads" {
  provider                  = aws.euc1
  alarm_name                = "${local.config_watch_prefix}-git-reads"
  alarm_description         = "Config watch: the prod API started more than ${var.config_watch_git_reads_per_5m} git reads on workspace stores in 5 minutes, summed over every workspace. A workspace on the config volume should read none for config. Find the workspace with watch.md, query git-reads by workspace. INSUFFICIENT_DATA = the API build in prod does not write the config_git_reads line yet. Notifies nobody."
  namespace                 = local.config_watch_namespace
  metric_name               = aws_cloudwatch_log_metric_filter.config_watch_git_reads.metric_transformation[0].name
  statistic                 = "Sum"
  period                    = 300
  evaluation_periods        = 1
  datapoints_to_alarm       = 1
  threshold                 = var.config_watch_git_reads_per_5m
  comparison_operator       = "GreaterThanThreshold"
  treat_missing_data        = "missing"
  alarm_actions             = []
  ok_actions                = []
  insufficient_data_actions = []
  tags                      = local.config_watch_tags
}

resource "aws_cloudwatch_log_metric_filter" "config_watch_requests" {
  provider       = aws.euc1
  for_each       = local.config_watch_request_filters
  name           = "${local.config_watch_prefix}-${each.key}"
  log_group_name = local.prod_outage_api_log_group
  pattern        = each.value.pattern
  metric_transformation {
    name          = each.value.metric
    namespace     = local.config_watch_namespace
    value         = "1"
    default_value = "0"
    unit          = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "config_watch_5xx_rate" {
  provider                  = aws.euc1
  for_each                  = local.config_watch_route_groups
  alarm_name                = "${local.config_watch_prefix}-${each.key}-5xx-rate"
  alarm_description         = "Config watch: more than ${var.config_watch_5xx_percent} % of the prod API's ${each.value.label} answered 5xx over 5 minutes (at least ${var.config_watch_min_requests_per_5m} requests). watch.md, query ${each.key}-routes, names the route. Notifies nobody."
  evaluation_periods        = 1
  datapoints_to_alarm       = 1
  threshold                 = var.config_watch_5xx_percent
  comparison_operator       = "GreaterThanThreshold"
  treat_missing_data        = "notBreaching"
  alarm_actions             = []
  ok_actions                = []
  insufficient_data_actions = []
  tags                      = local.config_watch_tags

  metric_query {
    id          = "rate"
    expression  = "IF(req >= ${var.config_watch_min_requests_per_5m}, 100 * err / req, 0)"
    label       = "${each.value.metric} 5xx %"
    return_data = true
  }
  metric_query {
    id = "req"
    metric {
      namespace   = local.config_watch_namespace
      metric_name = aws_cloudwatch_log_metric_filter.config_watch_requests["${each.key}-requests"].metric_transformation[0].name
      period      = 300
      stat        = "Sum"
    }
  }
  metric_query {
    id = "err"
    metric {
      namespace   = local.config_watch_namespace
      metric_name = aws_cloudwatch_log_metric_filter.config_watch_requests["${each.key}-server-errors"].metric_transformation[0].name
      period      = 300
      stat        = "Sum"
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "config_watch_latency" {
  provider                  = aws.euc1
  for_each                  = local.config_watch_latency
  alarm_name                = "${local.config_watch_prefix}-${each.value.group}-latency-p${each.value.percentile}"
  alarm_description         = "Config watch: the p${each.value.percentile} latency of the prod API's ${local.config_watch_route_groups[each.value.group].label} was ${each.value.seconds} s or more for 10 minutes: more than ${100 - each.value.percentile} % of the requests took at least ${each.value.seconds} s in two 5-minute periods in a row (at least ${var.config_watch_min_requests_per_5m} requests each). watch.md, query ${each.value.group}-routes, names the route. Notifies nobody."
  evaluation_periods        = 2
  datapoints_to_alarm       = 2
  threshold                 = 100 - each.value.percentile
  comparison_operator       = "GreaterThanThreshold"
  treat_missing_data        = "notBreaching"
  alarm_actions             = []
  ok_actions                = []
  insufficient_data_actions = []
  tags                      = local.config_watch_tags

  metric_query {
    id          = "slow"
    expression  = "IF(req >= ${var.config_watch_min_requests_per_5m}, 100 * atleast / req, 0)"
    label       = "${local.config_watch_route_groups[each.value.group].metric} requests at least ${each.value.seconds} s, %"
    return_data = true
  }
  metric_query {
    id = "req"
    metric {
      namespace   = local.config_watch_namespace
      metric_name = aws_cloudwatch_log_metric_filter.config_watch_requests["${each.value.group}-requests"].metric_transformation[0].name
      period      = 300
      stat        = "Sum"
    }
  }
  metric_query {
    id = "atleast"
    metric {
      namespace   = local.config_watch_namespace
      metric_name = aws_cloudwatch_log_metric_filter.config_watch_requests["${each.key}-slow"].metric_transformation[0].name
      period      = 300
      stat        = "Sum"
    }
  }
}

resource "aws_cloudwatch_log_metric_filter" "config_watch_error_lines" {
  provider       = aws.euc1
  for_each       = local.config_watch_error_prefixes
  name           = "${local.config_watch_prefix}-${each.key}-errors"
  log_group_name = local.prod_outage_api_log_group
  pattern        = each.value.pattern
  metric_transformation {
    name          = each.value.metric
    namespace     = local.config_watch_namespace
    value         = "1"
    default_value = "0"
    unit          = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "config_watch_error_lines" {
  provider                  = aws.euc1
  for_each                  = local.config_watch_error_prefixes
  alarm_name                = "${local.config_watch_prefix}-${each.key}-errors"
  alarm_description         = "Config watch: more than ${each.value.threshold} warn or error lines from ${each.value.meaning} in 5 minutes on the prod API. watch.md, query error-lines, lists the messages. Notifies nobody."
  namespace                 = local.config_watch_namespace
  metric_name               = aws_cloudwatch_log_metric_filter.config_watch_error_lines[each.key].metric_transformation[0].name
  statistic                 = "Sum"
  period                    = 300
  evaluation_periods        = 1
  datapoints_to_alarm       = 1
  threshold                 = each.value.threshold
  comparison_operator       = "GreaterThanThreshold"
  treat_missing_data        = "notBreaching"
  alarm_actions             = []
  ok_actions                = []
  insufficient_data_actions = []
  tags                      = local.config_watch_tags
}
