import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { authorizationHttpReport } from '../src/core/authorization-http-report';

const input = Bun.argv[2] ?? 'authorization-shards';
const total = Number(Bun.argv[3] ?? 4);
if (!Number.isSafeInteger(total) || total < 1) throw new Error('Invalid authorization report shard count');

const shards = [];
const missingSuites: string[] = [];
for (let index = 1; index <= total; index++) {
  const name = `authorization-http-matrix-${index}`;
  const body = await readFile(join(input, name, 'authorization-http-matrix.json'), 'utf8')
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
  if (body === null) {
    missingSuites.push(name);
    continue;
  }
  const shard = JSON.parse(body);
  const missing = shard.missingSuites ?? [];
  missingSuites.push(...missing);
  if (shard.inventory.length || !missing.length || shard.cases.length) shards.push(shard);
}
const report = shards.length ? authorizationHttpReport(shards) : {
  cases: [], inventory: [], families: {}, uncovered: [],
};
await mkdir('tests/test-results', { recursive: true });
await writeFile('tests/test-results/authorization-http-matrix.json', JSON.stringify({ ...report, missingSuites }, null, 2));
if (missingSuites.length || report.cases.some(row => row.result !== 'pass')) {
  if (missingSuites.length) console.error(`Missing authorization reports: ${missingSuites.join(', ')}`);
  else console.error('Authorization reports contain nonpassing verdicts');
  process.exitCode = 1;
}
