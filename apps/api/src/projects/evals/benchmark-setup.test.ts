import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

for (const task of ['fact-agent-access', 'workspace-inventory-truthful']) {
  for (const installExit of [0, 42]) {
    test(`${task} exits ${installExit} when connector installation exits ${installExit}`, () => {
      const bin = mkdtempSync(join(tmpdir(), 'eval-setup-'));
      try {
        writeFileSync(join(bin, 'kortix'), `#!/bin/bash
  if [[ "$1 $2 $3" == "connectors catalog install" ]]; then exit ${installExit}; fi
  if [[ "$1 $2" == "triggers add" ]]; then echo trigger.abc123; fi
  exit 0
  `, { mode: 0o755 });
        const setup = new URL(`../../../../../evals/my-kortix/${task}/steps/ask/workdir/setup.sh`, import.meta.url);
        const result = Bun.spawnSync(['bash', setup.pathname], {
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
        });
        expect(result.exitCode).toBe(installExit);
      } finally {
        rmSync(bin, { recursive: true, force: true });
      }
    });
  }
}
