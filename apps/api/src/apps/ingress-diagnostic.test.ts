import { afterEach, expect, spyOn, test } from 'bun:test';
import { logger } from '../lib/logger';
import { resetLogWindowsForTests } from '../shared/log-window';
import { logAppIngressDiagnostic } from './ingress-diagnostic';
import { appPublicStatusResponse } from './public-proxy-status';

const info = spyOn(logger, 'info').mockImplementation(() => {});
const now = spyOn(Date, 'now');
afterEach(() => { info.mockClear(); resetLogWindowsForTests(); now.mockRestore(); });

test('fixed reasons emit immediately and independently; repeats carry forward after ten minutes', () => {
  now.mockReturnValue(1000);
  for (const reason of ['revocation-unavailable', 'edge-transport-overloaded', 'app_starting'] as const) {
    logAppIngressDiagnostic(reason);
    for (let i = 0; i < 100; i++) logAppIngressDiagnostic(reason);
  }
  expect(info.mock.calls).toEqual([
    ['App ingress diagnostic', { reason: 'revocation-unavailable', suppressed: 0 }],
    ['App ingress diagnostic', { reason: 'edge-transport-overloaded', suppressed: 0 }],
    ['App ingress diagnostic', { reason: 'app_starting', suppressed: 0 }],
  ]);
  now.mockReturnValue(601000);
  logAppIngressDiagnostic('revocation-unavailable');
  expect(info.mock.calls[3]).toEqual(['App ingress diagnostic', { reason: 'revocation-unavailable', suppressed: 100 }]);
});

test('only the starting generation seam emits, independent of JSON or browser response status', () => {
  for (const status of ['waiting', 'queued', 'failed', 'unfunded', 'capacity'] as const) {
    appPublicStatusResponse(new Request('https://app.test/private?token=secret'), { name: 'private' }, { status });
  }
  expect(info).not.toHaveBeenCalled();
  const response = appPublicStatusResponse(new Request('https://app.test/private?token=secret'), { name: 'private' }, { status: 'starting' });
  expect(response.status).toBe(202);
  expect(info.mock.calls).toEqual([['App ingress diagnostic', { reason: 'app_starting', suppressed: 0 }]]);
});
