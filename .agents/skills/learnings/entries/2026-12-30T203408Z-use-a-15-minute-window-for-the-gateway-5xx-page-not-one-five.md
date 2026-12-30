---
recorded: 2026-12-30T20:34:08Z
incident_date: 2026-12-30
---
# Use a 15-minute window for the gateway 5xx page, not one five-minute bucket

**Rule:** Measure the prod gateway 5xx alarm over 15 minutes; a single five-minute bucket can cross 5 % from one model provider's errors on low traffic.

**Trigger surface:** Changing the prod outage alarms or investigating a `kortix-prod-euc1-gateway-5xx-rate` page.

**Incident:** 2026-12-30: 8 errors in 151 requests (5.3 %) in one five-minute bucket, all from one model's unavailable upstream; the 15-minute rate was 3.3 %. The 12-15 and 12-22 real incidents stayed above 5 % over 15 minutes (5.6 % and 6.4 %).

**Enforcement:** `infra/terraform/compliance-monitoring/tests/prod_outage_alarms.tftest.hcl` asserts every gateway alarm metric query uses period 900.
