/**
 * The agents and skills one version of a project's config declares, for the
 * agent and skill scope of a read at that version (`resourceDenierAtRef`).
 *
 * It reads the manifest alone, never a SKILL.md: the scope keys on agent names,
 * prompt files and skill folders, and a description is not one of them. It
 * reads a version as the head config is read (`loadProjectConfig`,
 * `readManifest`): a root whose imports fail reads alone, a root that is not
 * YAML reads as the newest earlier version whose root is, and every Kortix
 * skill the version does not name is listed.
 */
import { isManifestSyntaxError, ManifestImportError } from '@kortix/manifest-schema';
import type { GitBackedProject } from '../git';
import { resolveCommitSha } from '../git';
import { declaredPromptFile, declaredSkillFiles, kortixSkillsBesides } from '../git/config';
import { extractAgents } from '../agents';
import { configSourceFor, type ConfigManifestFile, type ConfigSource } from '../config-source';
import { VOLUME_VERSION_ID } from '../config-source/volume';
import { findConfigVolume, listConfigVersions } from '../config-volume';
import { lastGoodManifestCommit, parsedManifestFromFile, parsesAsYaml } from '../manifest-io';
import { sessionReadRef } from './session-read-ref';

/** What the scope reads from a config: each agent's name and prompt file, each skill's name and SKILL.md. */
export type DeclaredResources = {
  agents?: ReadonlyArray<{ name: string; path?: string | null }>;
  skills?: ReadonlyArray<{ name: string; path: string }>;
};

/** How many earlier config volume versions one walk reads at most: the git walk reads at most 20 versions of the file (`findLastGoodManifestCommit`). */
const LAST_GOOD_VOLUME_VERSIONS = 20;

/**
 * The resources the manifest at `ref` declares, with their files, and the
 * Kortix skills it does not name (`withKortixSkills`). A config volume
 * version (`vc_…`) reads that version. Any other ref is a git ref, resolved
 * to its commit first: a session id reads its branch, or its base when the
 * branch is not pushed yet. `git` resolves the project's git access once for
 * every ref of one request.
 */
export async function declaredResourcesAt(
  row: Parameters<typeof configSourceFor>[0],
  ref: string,
  git: () => Promise<GitBackedProject>,
): Promise<DeclaredResources> {
  let declared: DeclaredResources;
  if (VOLUME_VERSION_ID.test(ref)) {
    const source = configSourceFor(row);
    declared = await resourcesAt(source, ref, () => lastGoodVolumeVersion(row.projectId, source, ref));
  } else {
    const authed = await git();
    const sha = await resolveCommitSha(authed, await sessionReadRef(authed, ref));
    declared = await resourcesAt(configSourceFor(authed), sha, (path) => lastGoodManifestCommit(authed, path, sha));
  }
  const skills = declared.skills ?? [];
  return { agents: declared.agents ?? [], skills: [...skills, ...kortixSkillsBesides(skills)] };
}

/**
 * The resources the manifest at version `at` declares. A root that is not
 * YAML reads as the newest earlier version whose root is (`lastGood`, given
 * the manifest's path), as `readManifest` reads a head that is not YAML. With
 * no such version, or when that read fails, the version declares nothing.
 */
async function resourcesAt(
  source: ConfigSource,
  at: string,
  lastGood: (path: string) => Promise<string | null>,
): Promise<DeclaredResources> {
  const found = await manifestAt(source, at);
  if (!found) return {};
  const declared = manifestResources(found);
  if (declared) return declared;
  const good = await lastGood(found.path).catch(() => null);
  const goodFound = good ? await manifestAt(source, good).catch(() => null) : null;
  return (goodFound ? manifestResources(goodFound) : null) ?? {};
}

/**
 * The manifest file at version `at`. A version whose `imports:` do not
 * resolve (a missing file, a file that is not YAML) reads its root file
 * alone, as the head config does (`readProjectManifest`): every agent and
 * skill the root declares stays in the scope at that version. Any other
 * failure throws.
 */
async function manifestAt(source: ConfigSource, at: string): Promise<ConfigManifestFile | null> {
  try {
    return await source.readManifestAt(at, { strictRef: true });
  } catch (err) {
    if (!(err instanceof ManifestImportError)) throw err;
    return source.readManifestAt(at, { strictRef: true, resolveImports: false });
  }
}

/**
 * The newest config volume version before `at` whose manifest root parses, as
 * the git walk finds a commit (`findLastGoodManifestCommit`): it stops at a
 * version with no manifest, and reads at most {@link LAST_GOOD_VOLUME_VERSIONS}
 * versions.
 */
async function lastGoodVolumeVersion(projectId: string, source: ConfigSource, at: string): Promise<string | null> {
  const cv = await findConfigVolume(projectId);
  if (!cv) return null;
  for (const version of await listConfigVersions(cv, { before: at, limit: LAST_GOOD_VOLUME_VERSIONS })) {
    const root = await source.readManifestAt(version.id, { strictRef: true, resolveImports: false });
    if (!root) return null;
    if (parsesAsYaml(root.content)) return version.id;
  }
  return null;
}

/** The agents and skills one manifest file declares, or null for a root that is not YAML. */
function manifestResources(found: ConfigManifestFile): DeclaredResources | null {
  let parsed: ReturnType<typeof parsedManifestFromFile>;
  try {
    parsed = parsedManifestFromFile(found);
  } catch (err) {
    if (!isManifestSyntaxError(err)) throw err;
    return null;
  }
  // The merged document when the root declares `imports:`, as the head config reads it.
  const raw = found.imports?.raw ?? parsed.raw;
  return {
    agents: extractAgents({ ...parsed, raw }).specs.map((spec) => ({ name: spec.name, path: declaredPromptFile(raw, spec.name) ?? spec.path })),
    skills: declaredSkillFiles(raw),
  };
}
