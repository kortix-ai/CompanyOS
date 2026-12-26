/**
 * The self-host EC2 cloud-init bootstrap must verify every executable or
 * package it downloads: Docker through its pinned apt signing key, the kortix
 * CLI through a pinned SHA-256, and the CloudWatch agent through its detached
 * GPG signature and pinned key fingerprint.
 *
 * The tests drive the real shell helpers (`scripts/verify-download.sh`) and
 * then execute the rendered template's own Docker, CLI and CloudWatch blocks
 * with stub package/system tools against fixtures: a genuine artifact is
 * accepted and installed, while a tampered artifact, a wrong key fingerprint
 * or a checksum mismatch is refused before the installer runs.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REPO_ROOT as root, readRepoFile } from '../src/fixtures/repo';

const HELPERS_PATH = resolve(
  root,
  'infra/terraform/modules/selfhost-ec2/scripts/verify-download.sh',
);
const TEMPLATE_PATH = resolve(
  root,
  'infra/terraform/modules/selfhost-ec2/templates/user-data.sh.tftpl',
);
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function runBash(script: string, env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

let fixtureRoot: string;
let gpgHome: string;
let publicKeyPath: string;
let fingerprint: string;
let artifactPath: string;
let artifact: Buffer;
let cliPath: string;
let cliBinary: Buffer;
let tamperedArtifactPath: string;
let attackerPublicKeyPath: string;
let attackerSignaturePath: string;

beforeAll(() => {
  fixtureRoot = mkdtempSync(join(tmpdir(), 'kortix-selfhost-verify-'));
  gpgHome = join(fixtureRoot, 'gnupg');
  mkdirSync(gpgHome, { mode: 0o700 });
  const generated = spawnSync(
    'gpg',
    [
      '--batch',
      '--homedir',
      gpgHome,
      '--pinentry-mode',
      'loopback',
      '--passphrase',
      '',
      '--quick-generate-key',
      'Kortix Test Signer <test@example.test>',
      'ed25519',
      'sign',
      '0',
    ],
    { encoding: 'utf8' },
  );
  expect(generated.status, generated.stderr).toBe(0);

  const exported = spawnSync(
    'gpg',
    ['--batch', '--homedir', gpgHome, '--armor', '--export'],
    { encoding: 'utf8' },
  );
  expect(exported.status, exported.stderr).toBe(0);
  publicKeyPath = join(fixtureRoot, 'public-key.asc');
  writeFileSync(publicKeyPath, exported.stdout);

  const fpr = spawnSync(
    'gpg',
    ['--batch', '--homedir', gpgHome, '--with-colons', '--fingerprint'],
    { encoding: 'utf8' },
  );
  expect(fpr.status, fpr.stderr).toBe(0);
  fingerprint =
    fpr.stdout
      .split('\n')
      .find((line) => line.startsWith('fpr:'))
      ?.split(':')[9] ?? '';
  expect(fingerprint).toMatch(/^[0-9A-F]{40}$/);

  artifact = Buffer.from('fake-deb-package-bytes\n');
  artifactPath = join(fixtureRoot, 'artifact.deb');
  writeFileSync(artifactPath, artifact);
  const signed = spawnSync(
    'gpg',
    [
      '--batch',
      '--homedir',
      gpgHome,
      '--yes',
      '--detach-sign',
      '--output',
      `${artifactPath}.sig`,
      artifactPath,
    ],
    { encoding: 'utf8' },
  );
  expect(signed.status, signed.stderr).toBe(0);

  const tampered = Buffer.from(artifact);
  tampered[0] ^= 0xff;
  tamperedArtifactPath = join(fixtureRoot, 'tampered.deb');
  writeFileSync(tamperedArtifactPath, tampered);
  copyFileSync(`${artifactPath}.sig`, `${tamperedArtifactPath}.sig`);

  // A second, unrelated key: a mixed key file must never let its signature
  // verify against the pinned fingerprint of the first key.
  const attackerGpgHome = join(fixtureRoot, 'attacker-gnupg');
  mkdirSync(attackerGpgHome, { mode: 0o700 });
  const attackerKey = spawnSync(
    'gpg',
    [
      '--batch',
      '--homedir',
      attackerGpgHome,
      '--pinentry-mode',
      'loopback',
      '--passphrase',
      '',
      '--quick-generate-key',
      'Kortix Attacker <attacker@example.test>',
      'ed25519',
      'sign',
      '0',
    ],
    { encoding: 'utf8' },
  );
  expect(attackerKey.status, attackerKey.stderr).toBe(0);
  const attackerExported = spawnSync(
    'gpg',
    ['--batch', '--homedir', attackerGpgHome, '--armor', '--export'],
    { encoding: 'utf8' },
  );
  expect(attackerExported.status, attackerExported.stderr).toBe(0);
  attackerPublicKeyPath = join(fixtureRoot, 'attacker-public-key.asc');
  writeFileSync(attackerPublicKeyPath, attackerExported.stdout);
  attackerSignaturePath = join(fixtureRoot, 'attacker-artifact.deb.sig');
  const attackerSigned = spawnSync(
    'gpg',
    [
      '--batch',
      '--homedir',
      attackerGpgHome,
      '--yes',
      '--detach-sign',
      '--output',
      attackerSignaturePath,
      artifactPath,
    ],
    { encoding: 'utf8' },
  );
  expect(attackerSigned.status, attackerSigned.stderr).toBe(0);

  cliBinary = Buffer.from('#!/bin/sh\necho kortix-fixture\n');
  cliPath = join(fixtureRoot, 'kortix-linux-x64');
  writeFileSync(cliPath, cliBinary);
});

afterAll(() => rmSync(fixtureRoot, { recursive: true, force: true }));

describe('verify-download.sh', () => {
  it('accepts a key whose fingerprint matches and refuses a different fingerprint', () => {
    const ok = runBash(
      `. "${HELPERS_PATH}"; verify_gpg_key_fingerprint "${publicKeyPath}" "${fingerprint}"`,
    );
    expect(ok.status, ok.out).toBe(0);

    const refused = runBash(
      `. "${HELPERS_PATH}"; verify_gpg_key_fingerprint "${publicKeyPath}" "${'0'.repeat(40)}"`,
    );
    expect(refused.status).not.toBe(0);
    expect(refused.out).toContain('fingerprint mismatch');
  });

  it('downloads an artifact only when its detached GPG signature verifies', () => {
    const dest = join(fixtureRoot, 'verified.deb');
    const ok = runBash(
      `. "${HELPERS_PATH}"; fetch_gpg_verified "file://${artifactPath}" "file://${publicKeyPath}" "${fingerprint}" "${dest}"`,
    );
    expect(ok.status, ok.out).toBe(0);
    expect(readFileSync(dest).equals(artifact)).toBe(true);
    expect(existsSync(`${dest}.sig`)).toBe(false);
    expect(existsSync(`${dest}.key`)).toBe(false);
  });

  it('refuses a tampered artifact whose signature no longer matches', () => {
    const dest = join(fixtureRoot, 'tampered-out.deb');
    const refused = runBash(
      `. "${HELPERS_PATH}"; fetch_gpg_verified "file://${tamperedArtifactPath}" "file://${publicKeyPath}" "${fingerprint}" "${dest}"`,
    );
    expect(refused.status).not.toBe(0);
    expect(refused.out).toContain('GPG signature verification failed');
    expect(existsSync(dest)).toBe(false);
  });

  it('refuses a mixed key file or a signature from an attacker key', () => {
    const mixedDir = join(fixtureRoot, 'mixed');
    mkdirSync(mixedDir);
    const mixedKey = join(mixedDir, 'mixed-key.asc');
    writeFileSync(mixedKey, readFileSync(publicKeyPath, 'utf8') + readFileSync(attackerPublicKeyPath, 'utf8'));
    const mixedFingerprint = runBash(
      `. "${HELPERS_PATH}"; verify_gpg_key_fingerprint "${mixedKey}" "${fingerprint}"`,
    );
    expect(mixedFingerprint.status).not.toBe(0);
    expect(mixedFingerprint.out).toContain('primary keys 2');

    const artifactCopy = join(mixedDir, 'artifact.deb');
    writeFileSync(artifactCopy, artifact);
    copyFileSync(attackerSignaturePath, `${artifactCopy}.sig`);
    const dest = join(mixedDir, 'mixed-out.deb');
    const mixedVerify = runBash(
      `. "${HELPERS_PATH}"; fetch_gpg_verified "file://${artifactCopy}" "file://${mixedKey}" "${fingerprint}" "${dest}"`,
    );
    expect(mixedVerify.status).not.toBe(0);
    expect(mixedVerify.out).toContain('primary keys 2');
    expect(existsSync(dest)).toBe(false);
  });

  it('refuses an artifact from a key with the wrong fingerprint before verifying', () => {
    const dest = join(fixtureRoot, 'wrong-key-out.deb');
    const refused = runBash(
      `. "${HELPERS_PATH}"; fetch_gpg_verified "file://${artifactPath}" "file://${publicKeyPath}" "${'1'.repeat(40)}" "${dest}"`,
    );
    expect(refused.status).not.toBe(0);
    expect(refused.out).toContain('fingerprint mismatch');
    expect(existsSync(dest)).toBe(false);
  });

  it('downloads a SHA-256-pinned artifact only when the digest matches', () => {
    const dest = join(fixtureRoot, 'pinned-cli');
    const ok = runBash(
      `. "${HELPERS_PATH}"; fetch_sha256_verified "file://${artifactPath}" "${dest}" "${sha256(artifact)}"`,
    );
    expect(ok.status, ok.out).toBe(0);
    expect(readFileSync(dest).equals(artifact)).toBe(true);

    const badDest = join(fixtureRoot, 'pinned-cli-tampered');
    const bad = runBash(
      `. "${HELPERS_PATH}"; fetch_sha256_verified "file://${artifactPath}" "${badDest}" "${'a'.repeat(64)}"`,
    );
    expect(bad.status).not.toBe(0);
    expect(bad.out).toContain('SHA-256 mismatch');
    expect(existsSync(badDest)).toBe(false);
  });
});

interface RenderOptions {
  alarms?: boolean;
  cliShaAmd64?: string;
  cliShaArm64?: string;
  cloudwatchVersion?: string;
}

function renderTemplate(opts: RenderOptions = {}): string {
  let src = readFileSync(TEMPLATE_PATH, 'utf8');
  const values: Record<string, string> = {
    data_mount_path: '/mnt/kortix-data',
    data_volume_device_name: '/dev/xvdf',
    kortix_cli_version: '0.18.27',
    kortix_cli_sha256_amd64:
      opts.cliShaAmd64 ??
      '7ec6de5429510166122239a1fdf7884eea45e2d1f45c288053bfa2d3eb3c1cd2',
    kortix_cli_sha256_arm64:
      opts.cliShaArm64 ??
      'd5da1d64762577fd5c15e3d8b15a386181181669cfb456d07ad248d714be0982',
    cloudwatch_agent_version: opts.cloudwatchVersion ?? '1.300075.0b2061',
    instance_name: 'default',
    domain: 'kortix.example.test',
    api_domain: 'api.kortix.example.test',
    kortix_channel: 'stable',
    kortix_version: '',
    auto_update: 'on',
    admin_email: '',
    acme_email: '',
    cloudwatch_namespace: 'KortixSelfHost',
    enable_alarms: opts.alarms === false ? 'false' : 'true',
  };
  const truthy = (name: string, compareEmpty = false) => {
    const value = values[name] ?? '';
    return compareEmpty ? value !== '' : value === 'true';
  };
  for (let guard = 0; guard < 20; guard += 1) {
    const before = src;
    src = src.replace(/%\{ if ([a-z_]+) != "" ~\}\n([\s\S]*?)%\{ endif ~\}\n/g, (_m, name, body) =>
      truthy(name, true) ? body : '',
    );
    src = src.replace(/%\{ if ([a-z_]+) ~\}\n([\s\S]*?)%\{ endif ~\}\n/g, (_m, name, body) =>
      truthy(name) ? body : '',
    );
    if (src === before) break;
  }
  expect(src).not.toContain('%{');
  src = src.replaceAll('$${', '\u0000{');
  src = src.replace('${verify_helpers}', readFileSync(HELPERS_PATH, 'utf8'));
  src = src.replace(/\$\{([a-z0-9_]+)\}/g, (match, name: string) => values[name] ?? match);
  return src.replaceAll('\u0000{', '${');
}

function extractBlock(script: string, startMarker: string): string {
  const start = script.indexOf(startMarker);
  expect(start, `missing block: ${startMarker}`).toBeGreaterThanOrEqual(0);
  const end = script.indexOf('\nfi\n', start);
  expect(end).toBeGreaterThan(start);
  return script.slice(start, end + '\nfi'.length);
}

/** A limited PATH without any installed kortix/cosign that could mask stubs. */
function filteredPath(stubDir: string): string {
  const dirs = (process.env.PATH ?? '')
    .split(':')
    .filter((dir) => dir && !existsSync(join(dir, 'kortix')) && !existsSync(join(dir, 'cosign')));
  return [stubDir, ...dirs].join(':');
}

function writeStub(dir: string, name: string, body: string): void {
  const path = join(dir, name);
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function makeRunner(dir: string, map: Record<string, string>) {
  mkdirSync(dir, { recursive: true });
  const tools = join(dir, 'tools');
  const tmp = join(dir, 'tmp');
  mkdirSync(tools);
  mkdirSync(tmp);
  const mapFile = join(dir, 'curl-map.tsv');
  writeFileSync(
    mapFile,
    Object.entries(map)
      .map(([url, file]) => `${url}\t${file}`)
      .join('\n'),
  );
  const dpkgLog = join(dir, 'dpkg.log');
  const aptLog = join(dir, 'apt.log');
  const systemctlLog = join(dir, 'systemctl.log');
  writeStub(
    tools,
    'curl',
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'out=""; url=""',
      'while [ $# -gt 0 ]; do',
      '  case "$1" in',
      '    -o|--output) out="$2"; shift 2 ;;',
      '    --retry|--connect-timeout|--max-time) shift 2 ;;',
      '    --*) shift ;;',
      '    *) url="$1"; shift ;;',
      '  esac',
      'done',
      'target="$(awk -F\'\\t\' -v u="$url" \'$1==u {print $2; exit}\' "${CURL_MAP_FILE}")"',
      'if [ -z "$target" ]; then echo "curl stub: no fixture for $url" >&2; exit 22; fi',
      'if [ -n "$out" ]; then cp "$target" "$out"; else cat "$target"; fi',
    ].join('\n'),
  );
  writeStub(
    tools,
    'dpkg',
    [
      '#!/usr/bin/env bash',
      'case "${1:-}" in',
      '  --print-architecture) echo amd64 ;;',
      '  -s) exit 1 ;;',
      '  *) echo "$*" >> "${DPKG_LOG}"; exit 0 ;;',
      'esac',
    ].join('\n'),
  );
  writeStub(tools, 'apt-get', '#!/usr/bin/env bash\necho "$*" >> "${APT_LOG}"\nexit 0\n');
  writeStub(tools, 'systemctl', '#!/usr/bin/env bash\necho "$*" >> "${SYSTEMCTL_LOG}"\nexit 0\n');
  const run = (block: string) =>
    spawnSync('bash', ['-euo', 'pipefail', '-c', `${readFileSync(HELPERS_PATH, 'utf8')}\n${block}`], {
      env: {
        ...process.env,
        PATH: filteredPath(tools),
        TMPDIR: tmp,
        CURL_MAP_FILE: mapFile,
        DPKG_LOG: dpkgLog,
        APT_LOG: aptLog,
        SYSTEMCTL_LOG: systemctlLog,
      },
      encoding: 'utf8',
    });
  return {
    run: (block: string) => {
      const result = run(block);
      return { status: result.status, out: `${result.stdout}${result.stderr}` };
    },
    dpkgLog,
    aptLog,
    systemctlLog,
  };
}

describe('self-host EC2 user-data template', () => {
  it('renders valid bash with and without CloudWatch alarms', () => {
    for (const alarms of [true, false]) {
      const dir = mkdtempSync(join(tmpdir(), 'kortix-userdata-'));
      try {
        const script = join(dir, 'user-data.sh');
        writeFileSync(script, renderTemplate({ alarms }));
        chmodSync(script, 0o755);
        const syntax = spawnSync('bash', ['-n', script], { encoding: 'utf8' });
        expect(syntax.status, syntax.stderr).toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('installs the pinned CLI only when its SHA-256 matches', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kortix-userdata-cli-'));
    try {
      const binDir = join(dir, 'bin');
      const homeDir = join(dir, 'home');
      mkdirSync(binDir);
      mkdirSync(homeDir);
      const runner = makeRunner(dir, {
        'https://github.com/kortix-ai/CompanyOS/releases/download/v0.18.27/kortix-linux-x64':
          cliPath,
      });
      const render = (digest: string) => {
        const rendered = renderTemplate({ cliShaAmd64: digest });
        return extractBlock(rendered, 'if ! command -v kortix >/dev/null 2>&1; then')
          .replaceAll('/root/.kortix', `${homeDir}/.kortix`)
          .replaceAll('/usr/local/bin/kortix', `${binDir}/kortix`);
      };

      const ok = runner.run(render(sha256(cliBinary)));
      expect(ok.status, ok.out).toBe(0);
      expect(readFileSync(join(homeDir, '.kortix/kortix')).equals(cliBinary)).toBe(true);
      expect(readFileSync(join(binDir, 'kortix')).equals(cliBinary)).toBe(true);

      const installed = join(dir, 'home/.kortix/kortix');
      rmSync(installed);
      rmSync(join(binDir, 'kortix'), { force: true });
      const refused = runner.run(render('a'.repeat(64)));
      expect(refused.status).not.toBe(0);
      expect(refused.out).toContain('SHA-256 mismatch');
      expect(existsSync(installed)).toBe(false);
      expect(existsSync(join(binDir, 'kortix'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('installs the pinned CloudWatch agent only when its GPG signature verifies', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kortix-userdata-cwa-'));
    try {
      const version = '1.300075.0b2061';
      const base = `https://amazoncloudwatch-agent.s3.amazonaws.com/ubuntu/amd64/${version}`;
      const keyUrl = 'https://amazoncloudwatch-agent.s3.amazonaws.com/assets/amazon-cloudwatch-agent.gpg';
      const block = extractBlock(
        renderTemplate({ cloudwatchVersion: version }).replaceAll(
          '937616F3450B7D806CBD9725D58167303B789C72',
          fingerprint,
        ),
        'if ! dpkg -s amazon-cloudwatch-agent >/dev/null 2>&1; then',
      );

      const okRunner = makeRunner(join(dir, 'ok'), {
        [`${base}/amazon-cloudwatch-agent.deb`]: artifactPath,
        [`${base}/amazon-cloudwatch-agent.deb.sig`]: `${artifactPath}.sig`,
        [keyUrl]: publicKeyPath,
      });
      const ok = okRunner.run(block);
      expect(ok.status, ok.out).toBe(0);
      expect(readFileSync(okRunner.dpkgLog, 'utf8')).toContain('-i ');

      const badRunner = makeRunner(join(dir, 'bad'), {
        [`${base}/amazon-cloudwatch-agent.deb`]: tamperedArtifactPath,
        [`${base}/amazon-cloudwatch-agent.deb.sig`]: `${tamperedArtifactPath}.sig`,
        [keyUrl]: publicKeyPath,
      });
      const refused = badRunner.run(block);
      expect(refused.status).not.toBe(0);
      expect(refused.out).toContain('GPG signature verification failed');
      expect(existsSync(badRunner.dpkgLog)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('installs Docker from the pinned apt key and refuses a wrong fingerprint', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kortix-userdata-docker-'));
    try {
      const okDir = join(dir, 'ok');
      mkdirSync(okDir);
      const okRunner = makeRunner(okDir, {
        'https://download.docker.com/linux/ubuntu/gpg': publicKeyPath,
      });
      const rendered = renderTemplate();
      const okBlock = extractBlock(rendered, 'if ! command -v docker >/dev/null 2>&1; then')
        .replace('if ! command -v docker >/dev/null 2>&1; then', 'if true; then')
        .replaceAll('/etc/apt/keyrings', `${okDir}/apt-keyrings`)
        .replaceAll('/etc/apt/sources.list.d/docker.list', `${okDir}/docker.list`)
        .replaceAll('9DC858229FC7DD38854AE2D88D81803C0EBFCD88', fingerprint);
      const ok = okRunner.run(okBlock);
      expect(ok.status, ok.out).toBe(0);
      expect(readFileSync(`${okDir}/docker.list`, 'utf8')).toContain(
        `signed-by=${okDir}/apt-keyrings/docker.asc`,
      );
      expect(readFileSync(`${okDir}/docker.list`, 'utf8')).toContain(' stable');
      expect(readFileSync(okRunner.aptLog, 'utf8')).toContain('docker-ce');
      expect(readFileSync(`${okDir}/apt-keyrings/docker.asc`).equals(readFileSync(publicKeyPath))).toBe(
        true,
      );

      const badDir = join(dir, 'bad');
      mkdirSync(badDir);
      const badRunner = makeRunner(badDir, {
        'https://download.docker.com/linux/ubuntu/gpg': publicKeyPath,
      });
      const badBlock = extractBlock(rendered, 'if ! command -v docker >/dev/null 2>&1; then')
        .replace('if ! command -v docker >/dev/null 2>&1; then', 'if true; then')
        .replaceAll('/etc/apt/keyrings', `${badDir}/apt-keyrings`)
        .replaceAll('/etc/apt/sources.list.d/docker.list', `${badDir}/docker.list`);
      const refused = badRunner.run(badBlock);
      expect(refused.status).not.toBe(0);
      expect(refused.out).toContain('fingerprint mismatch');
      expect(existsSync(`${badDir}/docker.list`)).toBe(false);
      expect(existsSync(badRunner.aptLog)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pins the vendor signing keys and contains no pipe-to-shell or latest download', () => {
    const rendered = renderTemplate();
    expect(rendered).toContain('9DC858229FC7DD38854AE2D88D81803C0EBFCD88');
    expect(rendered).toContain('937616F3450B7D806CBD9725D58167303B789C72');
    expect(rendered).not.toContain('get.docker.com');
    expect(rendered).not.toMatch(/\|\s*(ba)?sh\b/);
    expect(rendered).not.toContain('/latest/');
  });
});

describe('scripts/kortix-selfhost-up.sh', () => {
  it('is valid bash and runs no unverified remote installer', () => {
    const path = resolve(root, 'scripts/kortix-selfhost-up.sh');
    const syntax = spawnSync('bash', ['-n', path], { encoding: 'utf8' });
    expect(syntax.status, syntax.stderr).toBe(0);
    const source = readRepoFile('scripts/kortix-selfhost-up.sh');
    expect(source).not.toContain('get.docker.com');
    expect(source).not.toMatch(/\|\s*(ba)?sh\b/);
    expect(source).not.toContain('/latest/');
    expect(source).not.toContain('releases/latest');
  });
});
