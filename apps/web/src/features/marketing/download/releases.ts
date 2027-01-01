/**
 * The single source of truth for "what can you actually download right now".
 *
 * BOTH the /download page and the /download/<platform> redirect handlers import
 * this module. That is the point: the size and version the page prints and the
 * bytes the button delivers are resolved by the same function, so they cannot
 * drift apart.
 *
 * Verified against release v0.11.0 (2026-07-28):
 *   macOS   Kortix-<v>-universal.dmg          (universal: Apple Silicon + Intel)
 *   Windows Kortix-Setup-<v>.exe
 *   Linux   Kortix-<v>-x86_64.AppImage        (x86_64 ONLY — no arm64 build)
 *   CLI     kortix-{darwin,linux}-{arm64,x64} (no Windows binary)
 */

import { DESKTOP_ORDER, type DesktopOs } from '@kortix/ui/internal/lib/detect-os';

const REPO = 'kortix-ai/CompanyOS';
const LATEST_API = `https://api.github.com/repos/${REPO}/releases/latest`;

/** Where every download falls back to when the API is unreachable. */
export const RELEASES_PAGE = `https://github.com/${REPO}/releases/latest`;

export type ReleaseAsset = { name: string; url: string; size: number };
export type Release = { version: string; assets: ReleaseAsset[] };
export type CliArch = 'arm64' | 'x64';

/**
 * Whether an asset is the installer for `os`. GitHub publishes `.blockmap`
 * update deltas, `.zip` updater payloads, `latest*.yml`, and `SHA256SUMS`
 * alongside the installers — none of those may ever be handed to a visitor.
 */
function isInstaller(name: string, os: DesktopOs): boolean {
  const n = name.toLowerCase();
  // Kortix Capture ships its own .msi in the same Release: another product.
  if (n.endsWith('.blockmap') || n.startsWith('kortixcapture')) return false;
  if (os === 'macos') return n.endsWith('.dmg');
  if (os === 'windows') return n.endsWith('.exe') || n.endsWith('.msi');
  return n.endsWith('.appimage');
}

/**
 * Resolve the desktop installer. macOS ships one universal .dmg today, but if a
 * release ever carries per-arch builds we take the universal one rather than
 * whichever .dmg happens to sort first — that was the old Intel-download bug.
 */
export function pickDesktopAsset(assets: ReleaseAsset[], os: DesktopOs): ReleaseAsset | undefined {
  let matches = assets.filter((a) => isInstaller(a.name, os));
  const universal = matches.filter((a) => a.name.toLowerCase().includes('universal'));
  if (os === 'macos' && universal.length) matches = universal;
  // A channel prerelease (desktop-dev-latest) keeps every build it ever published, from
  // Kortix-0.9.83 on: the newest version is the current build, never the first listed.
  return matches.sort((a, b) => compareVersions(versionOf(b.name), versionOf(a.name)))[0];
}

function versionOf(name: string): number[] {
  return (name.match(/(\d+)\.(\d+)\.(\d+)/) ?? []).slice(1).map(Number);
}

function compareVersions(a: number[], b: number[]): number {
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0);
  return 0;
}

export type DesktopChannel = 'dev' | 'staging' | 'stable';

/**
 * The desktop build this deployment hands out, keyed on its backend: dev.kortix.com
 * (dev-api) serves `desktop-dev-latest`, staging.kortix.com (staging-api) serves
 * `desktop-staging-latest`. Production, local and every self-hosted instance serve the
 * newest vX.Y.Z. Each channel build opens its own deployment (desktop.yml).
 */
export function deploymentChannel(backendUrl = process.env.NEXT_PUBLIC_BACKEND_URL): DesktopChannel {
  try {
    const host = new URL(backendUrl ?? '').hostname;
    if (host === 'dev-api.kortix.com') return 'dev';
    if (host === 'staging-api.kortix.com') return 'staging';
  } catch {
    // A relative or unset backend URL is a local or self-hosted build.
  }
  return 'stable';
}

/** The installers of `channel`. Null on any failure, like getLatestRelease. */
export function getDesktopRelease(channel: DesktopChannel = deploymentChannel()): Promise<Release | null> {
  return channel === 'stable' ? getStableDesktopRelease() : getTaggedRelease(`desktop-${channel}-latest`);
}

/**
 * The latest release, plus the newest older installer for each platform it lacks.
 * Installers attach after the Release exists and only when their build passes
 * (deploy-prod's attach-desktop), so the latest Release can have none for a while,
 * or for good (v0.18.33). The visitor gets the previous installer, which then
 * updates itself, instead of GitHub's release page.
 */
async function getStableDesktopRelease(): Promise<Release | null> {
  const latest = await getLatestRelease();
  if (!latest) return null;
  const assets = [...latest.assets];
  const complete = () => DESKTOP_ORDER.every((os) => pickDesktopAsset(assets, os));
  for (let page = 1; page <= OLDER_RELEASE_PAGES && !complete(); page++) {
    const older = await readRelease(`${DESKTOP_RELEASES_API}&page=${page}`, (data: GithubRelease[]) => {
      // Newest first, so the first installer found for a platform is its newest.
      const found: ReleaseAsset[] = [];
      for (const r of data) {
        if (!isStableRelease(r)) continue;
        const candidates = normalizeAssets(r.assets);
        for (const os of DESKTOP_ORDER) {
          if (pickDesktopAsset([...assets, ...found], os)) continue;
          const installer = pickDesktopAsset(candidates, os);
          if (installer) found.push(installer);
        }
      }
      return { version: latest.version, assets: found };
    });
    if (!older) break;
    assets.push(...older.assets);
  }
  return { ...latest, assets };
}

/**
 * Where a desktop download falls back to. A dev or staging deployment never falls back
 * to the production installer: that build opens kortix.com, not the deployment it was
 * downloaded from.
 */
export function desktopReleasesPage(channel: DesktopChannel = deploymentChannel()): string {
  return channel === 'stable' ? RELEASES_PAGE : `https://github.com/${REPO}/releases/tag/desktop-${channel}-latest`;
}

/**
 * Kortix Capture ships in the same vX.Y.Z Release as Kortix (deploy-prod's
 * attach-capture job): `KortixCapture-x64.msi`, `KortixCapture-universal.pkg`,
 * `kortix-capture_amd64.deb`, each also under a versioned name.
 */
export function pickCaptureAsset(assets: ReleaseAsset[], os: DesktopOs): ReleaseAsset | undefined {
  const pattern = { windows: /^kortixcapture.*\.msi$/, macos: /^kortixcapture.*\.pkg$/, linux: /^kortix-capture.*\.deb$/ }[os];
  return pattern ? assets.find((a) => pattern.test(a.name.toLowerCase())) : undefined;
}

/** CLI binaries are named `kortix-<goos>-<arch>`. Windows publishes none. */
export function pickCliAsset(
  assets: ReleaseAsset[],
  os: DesktopOs,
  arch: CliArch,
): ReleaseAsset | undefined {
  if (os === 'windows') return undefined;
  const target = `kortix-${os === 'macos' ? 'darwin' : 'linux'}-${arch}`;
  return assets.find((a) => a.name.toLowerCase() === target);
}

/** Whole megabytes — the page never needs more precision than that. */
export function formatSize(bytes: number): string {
  if (!bytes) return '';
  return `${Math.round(bytes / 1_048_576)} MB`;
}

type GithubAsset = { name?: string; browser_download_url?: string; size?: number };
type GithubRelease = { tag_name?: string; draft?: boolean; prerelease?: boolean; assets?: GithubAsset[] };

/** A published vX.Y.Z: never a draft, a prerelease or a channel tag. */
function isStableRelease(r: GithubRelease): boolean {
  return !r.draft && !r.prerelease && /^v\d+\.\d+\.\d+$/.test(r.tag_name ?? '');
}

function normalizeAssets(assets: GithubAsset[] | undefined): ReleaseAsset[] {
  return (assets ?? [])
      .filter((a): a is GithubAsset & { name: string; browser_download_url: string } =>
        Boolean(a.name && a.browser_download_url),
      )
      .map((a) => ({ name: a.name, url: a.browser_download_url, size: a.size ?? 0 }));
}

/**
 * GET one GitHub releases URL and let `pick` read the release out of the body.
 * Null on any failure, a `pick` that throws on a malformed payload included.
 *
 * The 10-minute revalidate keeps a burst of clicks off GitHub's rate limit.
 * The 3 s timeout bounds a click on /download/<platform>: past it the visitor
 * gets the releases page instead of a hanging request.
 */
async function readRelease<T>(url: string, pick: (data: T) => Release | null): Promise<Release | null> {
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'kortix-download' },
      next: { revalidate: 600 },
      signal: AbortSignal.timeout(3_000),
    });
    return res.ok ? pick(await res.json()) : null;
  } catch {
    return null;
  }
}

/**
 * Fetch the newest release. Returns null on any failure — rate limit, network,
 * malformed payload. Callers MUST degrade rather than error: the page hides its
 * metadata line and the redirect handlers fall back to RELEASES_PAGE. A visitor
 * never sees a broken button because GitHub was slow.
 */
export function getLatestRelease(): Promise<Release | null> {
  return readRelease(LATEST_API, (data: { tag_name?: string; assets?: GithubAsset[] }) => {
    const assets = normalizeAssets(data.assets);
    return assets.length ? { version: (data.tag_name ?? '').replace(/^v/, ''), assets } : null;
  });
}

const RELEASES_API = `https://api.github.com/repos/${REPO}/releases?per_page=30`;
/** Ten per page: Next.js caches no response over 2 MB, and 30 releases exceed it. */
const DESKTOP_RELEASES_API = `https://api.github.com/repos/${REPO}/releases?per_page=10`;
const OLDER_RELEASE_PAGES = 3;

/**
 * The dev channel's Kortix Capture build (the `capture-dev-latest` prerelease that
 * capture.yml publishes from dev): what dev.kortix.com serves, since its installers sync to
 * dev-api. Null on any failure, like getLatestCaptureRelease.
 */
export function getCaptureDevRelease(): Promise<Release | null> {
  return getTaggedRelease('capture-dev-latest');
}

/** A release by its tag, such as a mutable channel prerelease. Null on any failure. */
function getTaggedRelease(tag: string): Promise<Release | null> {
  const url = `https://api.github.com/repos/${REPO}/releases/tags/${tag}`;
  return readRelease(url, (data: { name?: string; tag_name?: string; assets?: GithubAsset[] }) => {
    const assets = normalizeAssets(data.assets);
    return assets.length ? { version: data.name ?? data.tag_name ?? tag, assets } : null;
  });
}

/**
 * The newest published vX.Y.Z Release that carries Kortix Capture installers.
 * attach-capture runs after the Release exists and is best-effort, so the newest
 * Release can lack them for a while (or for good): this skips it rather than
 * sending the visitor to the docs. Prereleases (capture-dev-latest) and drafts
 * are never served. Null on any failure; callers degrade like getLatestRelease's.
 */
export function getLatestCaptureRelease(): Promise<Release | null> {
  return readRelease(RELEASES_API, (data: GithubRelease[]) => {
    for (const r of data) {
      if (!isStableRelease(r)) continue;
      const assets = normalizeAssets(r.assets);
      if (assets.some((a) => pickCaptureAsset([a], 'windows') || pickCaptureAsset([a], 'macos') || pickCaptureAsset([a], 'linux'))) {
        return { version: (r.tag_name ?? '').slice(1), assets };
      }
    }
    return null;
  });
}
