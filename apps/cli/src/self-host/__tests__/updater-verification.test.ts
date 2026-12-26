import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { kortixRuntimeAssets } from '../compose-assets.ts';

const UPDATER = kortixRuntimeAssets['updater.sh'];
const IDENTITY =
  'https://github.com/kortix-ai/CompanyOS/.github/workflows/deploy-prod.yml@refs/heads/prod';
const ISSUER = 'https://token.actions.githubusercontent.com';
const API = 'kortix/kortix-api:stable';
const GATEWAY = 'kortix/kortix-gateway:stable';
const FRONTEND = 'kortix/kortix-frontend:stable';
const digest = (char: string) => `sha256:${char.repeat(64)}`;
const DIGESTS: Record<string, string> = {
  [API]: digest('a'),
  [GATEWAY]: digest('b'),
  [FRONTEND]: digest('c'),
};
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeDocker(): string {
  return `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_DOCKER_LOG, args.join(" ") + "\\n");
const fixture = process.env.FAKE_DOCKER_FIXTURE;
const readMap = (name) => new Map(
  fs.readFileSync(path.join(fixture, name), "utf8").split("\\n")
    .filter(Boolean).map((line) => {
      const i = line.indexOf(" ");
      return [line.slice(0, i), line.slice(i + 1)];
    }),
);
const imageId = "sha256:" + "d".repeat(64);
if (args[0] === "compose") {
  if (args.includes("config")) {
    if (args.includes("--services")) process.stdout.write(fs.readFileSync(path.join(fixture, "services.txt")));
    else process.stdout.write(fs.readFileSync(path.join(fixture, "compose.yml")));
    process.exit(0);
  }
  if (args.includes("ps")) {
    process.stdout.write("cid-" + args[args.length - 1] + "\\n");
    process.exit(0);
  }
  if (args.includes("pull")) process.exit(Number(process.env.FAKE_PULL_EXIT || "0"));
  process.exit(0);
}
if (args[0] === "pull") process.exit(Number(process.env.FAKE_IMAGE_PULL_EXIT || "0"));
if (args[0] === "tag") process.exit(0);
if (args[0] === "buildx" && args[1] === "imagetools" && args[2] === "inspect") {
  const ref = args[3];
  const value = readMap("digests.txt").get(ref);
  if (!value) process.exit(1);
  process.stdout.write(JSON.stringify({ digest: value }) + "\\n");
  process.exit(0);
}
if (args[0] === "image" && args[1] === "inspect") {
  const format = args[3];
  const ref = args[4];
  if (format.includes("RepoDigests")) {
    const value = readMap("repodigests.txt").get(ref);
    if (value) process.stdout.write(value + "\\n");
    process.exit(0);
  }
  process.stdout.write(imageId + "\\n");
  process.exit(0);
}
if (args[0] === "inspect") {
  const format = args[2] || "";
  if (format.includes("RestartCount")) process.stdout.write("0\\n");
  else if (format.includes("State.")) process.stdout.write("healthy\\n");
  else process.stdout.write(imageId + "\\n");
  process.exit(0);
}
process.exit(0);
`;
}

function fakeCosign(): string {
  return `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_COSIGN_LOG, args.join(" ") + "\\n");
if (process.env.FAKE_COSIGN_MODE === "unsigned") {
  console.error("Error: no matching signatures");
  process.exit(1);
}
const flag = (name) => args[args.indexOf(name) + 1];
if (flag("--certificate-identity") !== process.env.FAKE_EXPECT_IDENTITY
  || flag("--certificate-oidc-issuer") !== process.env.FAKE_EXPECT_ISSUER) {
  console.error("Error: certificate identity does not match");
  process.exit(1);
}
process.stdout.write("[]\\n");
`;
}

function runUpdater(
  args: string[],
  options: {
    imagePull?: string;
    cosignMode?: 'signed' | 'unsigned';
    cosignBinary?: boolean;
    pullExit?: number;
    imagePullExit?: number;
    verified?: Record<string, string>;
    repodigests?: Record<string, string>;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'kortix-updater-verify-'));
  tempDirs.push(dir);
  const instance = join(dir, 'instance');
  const state = join(dir, 'state');
  const bin = join(dir, 'bin');
  const fixture = join(dir, 'fixture');
  for (const path of [instance, state, bin, fixture]) mkdirSync(path);

  const compose = [
    'services:',
    '  frontend:',
    `    image: ${FRONTEND}`,
    '    ports:',
    '      - "127.0.0.1:3000:3000"',
    '  kortix-api:',
    `    image: ${API}`,
    '    ports:',
    '      - "127.0.0.1:8008:8008"',
    '  llm-gateway:',
    `    image: ${GATEWAY}`,
    '    ports:',
    '      - "127.0.0.1:8090:8090"',
    '  kortix-migrate:',
    `    image: ${API}`,
    '  kortix-updater:',
    '    image: docker:29.6.1-cli@sha256:862099ada15c669000bef53aa4cb9d821262829f45b0dda2159ccb276443043b',
    '',
  ].join('\n');
  writeFileSync(join(instance, '.env'), `KORTIX_IMAGE_PULL=${options.imagePull ?? ''}\n`);
  writeFileSync(join(instance, 'docker-compose.yml'), compose);
  writeFileSync(join(instance, 'updater.sh'), UPDATER);
  if (options.verified) {
    writeFileSync(
      join(state, 'verified-images.txt'),
      `${Object.entries(options.verified)
        .map(([ref, value]) => `${ref} ${value}`)
        .join('\n')}\n`,
    );
  }
  writeFileSync(join(fixture, 'compose.yml'), compose);
  writeFileSync(
    join(fixture, 'services.txt'),
    ['frontend', 'kortix-api', 'llm-gateway', 'kortix-migrate', 'kortix-updater', ''].join('\n'),
  );
  writeFileSync(
    join(fixture, 'digests.txt'),
    `${Object.entries(DIGESTS)
      .map(([ref, value]) => `${ref} ${value}`)
      .join('\n')}\n`,
  );
  const repodigests = options.repodigests ?? {
    [API]: `kortix/kortix-api@${DIGESTS[API]}`,
    [GATEWAY]: `kortix/kortix-gateway@${DIGESTS[GATEWAY]}`,
    [FRONTEND]: `kortix/kortix-frontend@${DIGESTS[FRONTEND]}`,
  };
  writeFileSync(
    join(fixture, 'repodigests.txt'),
    `${Object.entries(repodigests)
      .map(([ref, value]) => `${ref} ${value}`)
      .join('\n')}\n`,
  );

  writeFileSync(join(bin, 'docker'), fakeDocker());
  chmodSync(join(bin, 'docker'), 0o755);
  if (options.cosignBinary !== false) {
    writeFileSync(join(bin, 'cosign'), fakeCosign());
    chmodSync(join(bin, 'cosign'), 0o755);
  }

  const dockerLog = join(dir, 'docker.log');
  const cosignLog = join(dir, 'cosign.log');
  const result = spawnSync('sh', [join(instance, 'updater.sh'), ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      KORTIX_INSTANCE_DIR: instance,
      KORTIX_STATE_DIR: state,
      KORTIX_COMPOSE_PROJECT: 'kortix-test',
      KORTIX_PULL_RETRY_BASE_S: '0',
      FAKE_DOCKER_FIXTURE: fixture,
      FAKE_DOCKER_LOG: dockerLog,
      FAKE_COSIGN_LOG: cosignLog,
      FAKE_COSIGN_MODE: options.cosignMode ?? 'signed',
      FAKE_EXPECT_IDENTITY: IDENTITY,
      FAKE_EXPECT_ISSUER: ISSUER,
      FAKE_PULL_EXIT: String(options.pullExit ?? 0),
      FAKE_IMAGE_PULL_EXIT: String(options.imagePullExit ?? 0),
    },
  });
  const readLog = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
  const statusPath = join(state, 'update-status.json');
  return {
    result,
    output: `${result.stdout}${result.stderr}`,
    status: existsSync(statusPath) ? JSON.parse(readFileSync(statusPath, 'utf8')) : null,
    dockerCalls: readLog(dockerLog),
    cosignCalls: readLog(cosignLog),
    verifiedImages: readLog(join(state, 'verified-images.txt')),
  };
}

describe('self-host updater release image verification', () => {
  test('refuses an unsigned release image before pulling', () => {
    const run = runUpdater(['once'], { cosignMode: 'unsigned' });

    expect(run.result.status).not.toBe(0);
    expect(run.status).toMatchObject({ outcome: 'failed', stage: 'image-verify' });
    expect(run.output).toContain('no valid cosign signature');
    expect(run.cosignCalls).toContain(`kortix/kortix-api@${DIGESTS[API]}`);
    expect(run.cosignCalls).toContain(`--certificate-identity ${IDENTITY}`);
    expect(run.cosignCalls).toContain(`--certificate-oidc-issuer ${ISSUER}`);
    expect(run.dockerCalls).toContain('buildx imagetools inspect');
    expect(run.dockerCalls).not.toContain(' pull ');
  });

  test('refuses to pull when cosign is unavailable', () => {
    const run = runUpdater(['once'], { cosignBinary: false });

    expect(run.result.status).not.toBe(0);
    expect(run.status).toMatchObject({ outcome: 'failed', stage: 'image-verify' });
    expect(run.output).toContain('cosign is not installed');
    expect(run.dockerCalls).not.toContain(' pull ');
  });

  test('refuses a pulled image whose digest differs from the verified digest', () => {
    const run = runUpdater(['once'], {
      repodigests: {
        [API]: `kortix/kortix-api@${digest('9')}`,
        [GATEWAY]: `kortix/kortix-gateway@${DIGESTS[GATEWAY]}`,
        [FRONTEND]: `kortix/kortix-frontend@${DIGESTS[FRONTEND]}`,
      },
    });

    expect(run.result.status).not.toBe(0);
    expect(run.status).toMatchObject({ outcome: 'failed', stage: 'image-digest' });
    expect(run.output).toContain('does not match its verified signature');
    expect(run.dockerCalls).toContain(' pull --quiet');
    expect(run.dockerCalls).not.toContain(' up -d');
  });

  test('allows a signed release image whose pulled digest matches', () => {
    const run = runUpdater(['once']);

    expect(run.result.status).toBe(0);
    expect(run.status).toMatchObject({ outcome: 'ok' });
    expect(run.output).toContain('verified kortix/kortix-api@');
    expect(run.cosignCalls).toContain(`--certificate-identity ${IDENTITY}`);
    expect(run.cosignCalls).toContain(`--certificate-oidc-issuer ${ISSUER}`);
    // Pulls the verified digest, never the mutable tag.
    expect(run.dockerCalls).toContain(`pull kortix/kortix-api@${DIGESTS[API]}`);
    expect(run.dockerCalls).toContain(`tag kortix/kortix-api@${DIGESTS[API]} ${API}`);
    expect(run.dockerCalls).not.toContain('pull kortix/kortix-api:stable');
    expect(run.dockerCalls).toContain(' pull --quiet');
    expect(run.verifiedImages).toContain(API);
  });

  test('local images (KORTIX_IMAGE_PULL=never) skip registry verification and pull', () => {
    const run = runUpdater(['once'], { imagePull: 'never' });

    expect(run.result.status).toBe(0);
    expect(run.status).toMatchObject({ outcome: 'ok' });
    expect(run.cosignCalls).toBe('');
    expect(run.dockerCalls).not.toContain(' pull --quiet');
    expect(run.dockerCalls).not.toContain('buildx imagetools inspect');
  });

  test('pull subcommand refuses an unsigned image and pulls a signed one', () => {
    const unsigned = runUpdater(['pull'], { cosignMode: 'unsigned' });
    expect(unsigned.result.status).not.toBe(0);
    expect(unsigned.dockerCalls).not.toContain(' pull --quiet');
    expect(unsigned.dockerCalls).not.toContain('pull kortix/kortix-api@');

    const signed = runUpdater(['pull']);
    expect(signed.result.status).toBe(0);
    expect(signed.dockerCalls).toContain(' pull --quiet');
    expect(signed.dockerCalls).toContain(`pull kortix/kortix-api@${DIGESTS[API]}`);
    expect(signed.verifiedImages).toContain(API);
  });

  test('roll refuses a cached release image that was never verified or signed', () => {
    const run = runUpdater(['roll', 'kortix-api'], { cosignMode: 'unsigned' });

    expect(run.result.status).not.toBe(0);
    expect(run.output).toContain('refusing to start an unverified release image');
    expect(run.cosignCalls).toContain(`kortix/kortix-api@${DIGESTS[API]}`);
    expect(run.dockerCalls).not.toContain(' up -d');
  });

  test('roll refuses a cached tag whose digest no longer matches the recorded verified digest', () => {
    const run = runUpdater(['roll', 'kortix-api'], {
      cosignMode: 'unsigned',
      verified: { [API]: digest('9') },
    });

    expect(run.result.status).not.toBe(0);
    expect(run.output).toContain('refusing to start an unverified release image');
    expect(run.dockerCalls).not.toContain(' up -d');
  });

  test('roll allows an image recorded by a verified pull without re-verifying it', () => {
    const run = runUpdater(['roll', 'kortix-api'], {
      cosignMode: 'unsigned',
      verified: { [API]: DIGESTS[API] },
    });

    expect(run.result.status).toBe(0);
    expect(run.cosignCalls).toBe('');
    expect(run.dockerCalls).not.toContain('buildx imagetools inspect');
    expect(run.dockerCalls).toContain(' up -d --no-deps kortix-api');
  });

  test('roll verifies a pre-existing image live and allows it when signed', () => {
    const run = runUpdater(['roll', 'kortix-api']);

    expect(run.result.status).toBe(0);
    expect(run.cosignCalls).toContain(`kortix/kortix-api@${DIGESTS[API]}`);
    expect(run.verifiedImages).toContain(`${API} ${DIGESTS[API]}`);
    expect(run.dockerCalls).toContain(' up -d --no-deps kortix-api');
  });

  test('roll skips registry verification for local builds (KORTIX_IMAGE_PULL=never)', () => {
    const run = runUpdater(['roll', 'kortix-api'], {
      imagePull: 'never',
      cosignMode: 'unsigned',
    });

    expect(run.result.status).toBe(0);
    expect(run.cosignCalls).toBe('');
    expect(run.dockerCalls).toContain(' up -d --no-deps kortix-api');
  });
});
