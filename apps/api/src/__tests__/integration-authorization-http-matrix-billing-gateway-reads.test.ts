import { expect } from 'bun:test';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const reads: Record<string, object> = {
  'custom_providers.list': { providers: [] },
  'llm_catalog.get': { models: expect.any(Object) },
  'llm_catalog.providers.list': { providers: expect.any(Array) },
  'gateway.overview.get': { window_days: 30, requests: 0, errors: 0, total_cost: 0, input_tokens: 0, output_tokens: 0 },
  'gateway.breakdown.get': { window_days: 30, models: [] },
  'gateway.series.get': { window_days: 30, series: expect.arrayContaining([expect.objectContaining({ requests: 0, cost: 0 })]) },
  'gateway.sessions.list': { window_days: 30, sessions: [] },
  'gateway.sources.list': { window_hours: 24, sources: [], total: { requests: 0, cost: 0 } },
  'gateway.usage.list': { groups: [], totals: { requests: 0 }, next_cursor: null },
  'gateway.budgets.list': { project_spend: { cost: 0, requests: 0 }, budgets: [], members: [], groups: [] },
  'gateway.logs.list': { logs: [], next_offset: null },
  'gateway.logs.facets.list': { models: [], providers: [], error_codes: [], sessions: [] },
  'gateway.errors.list': { window_days: 30, errors: [] },
};

async function readContract(cell: AuthorizationMatrixCell, operation: string, output: object) {
  const response = await cell.request(operation);
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      expect(await cell.held(id)).toMatchObject(cell.decision === 'deny'
        ? { state: 'cancelled' } : { state: 'ok', outcome: { upstream_status: 200 } });
    }
  } else {
    const allowed = cell.role !== 'none' || cell.caller === 'service-account' || (operation === 'llm_catalog.get' && ['named-agent', 'child', 'cron'].includes(cell.caller));
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(allowed ? 200 : 403);
    if (allowed) expect(await response.json()).toMatchObject(output);
  }
}

registerAuthorizationMatrix('billing-gateway-reads', Object.fromEntries(Object.entries(reads).map(([operation, output]) => [
  operation, (cell: AuthorizationMatrixCell) => readContract(cell, operation, output),
])));
