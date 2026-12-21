// Compare two independent fixed-rate rounds per revision, never averaged requests.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const [before, after] = process.argv.slice(2);
const single = ['spec', 'docs', 'live', 'v1live'];
let failed = false;
for (const workload of [...single, 'mixed']) {
  const runs = [before, after].map(dir => [1, 2].map(n => {
    const { metrics: m } = JSON.parse(readFileSync(join(dir, `${n}-${workload}.json`)));
    assert.equal(m.http_req_failed.value, 0);
    assert.equal(m.checks.value, 1);
    assert.equal(m.dropped_iterations.count, 0);
    return m;
  }));
  for (const route of workload === 'mixed' ? ['all', ...single] : [workload]) {
    const key = 'http_req_duration' + (route === 'all' ? '' : `{scenario:${route}}`);
    const [base, head] = runs.map(pair => pair.map(m => {
      const sample = m[key];
      assert.ok(sample.count >= (route === 'spec' ? 360 : route === 'all' ? 5760 : 1800), `${key}: incomplete load`);
      assert.ok(['med','p(95)','p(99)'].every(k => Number.isFinite(sample[k])));
      return sample;
    }));
    const report = samples => samples.map(s => [s.med, s['p(95)'], s['p(99)']].map(x => x.toFixed(2)).join('/')).join(' ');
    const [a, b, x, y] = [...base, ...head].map(s => s['p(99)']);
    const noise = Math.abs(a - b);
    // A repeatable regression must clear the baseline spread in both trials.
    const regression = Math.min(x, y) - Math.min(a, b) > noise;
    const gain = Math.min(a, b) - Math.max(x, y);
    const win = gain > Math.max(noise, Math.min(a, b) * 0.05);
    console.log(`${workload}/${route} p50/p95/p99 ms: ${report(base)} -> ${report(head)}; noise=${noise.toFixed(2)} ${regression ? 'REGRESSION' : win ? 'WIN' : 'inconclusive'}`);
    failed ||= regression;
  }
}
if (failed) process.exitCode = 1;
