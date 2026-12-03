/**
 * The agents and skills one version of a project's config declares, for the
 * agent and skill scope of a read at that version (`resourceDenierAtRef`).
 *
 * It reads the manifest alone, never a SKILL.md: the scope keys on agent names,
 * prompt files and skill folders, and a description is not one of them. It
 * keeps three rules of the head config's read (`loadProjectConfig`): a root
 * whose imports fail reads alone, a root that is not YAML declares nothing,
 * and every Kortix skill the version does not name is listed.
 */
import { isManifestSyntaxError, ManifestImportError } from '@kortix/manifest-schema';
import type { GitBackedProject } from '../git';
import { resolveCommitSha } from '../git';
import { declaredPromptFile, declaredSkillFiles, kortixSkillsBesides } from '../git/config';
import { extractAgents } from '../agents';
import { configSourceFor, type ConfigManifestFile, type ConfigSource } from '../config-source';
import { VOLUME_VERSION_ID } from '../config-source/volume';
import { parsedManifestFromFile } from '../manifest-io';
import { sessionReadRef } from './session-read-ref';

/** What the scope reads from a config: each agent's name and prompt file, each skill's name and SKILL.md. */
export type DeclaredResources = {
  agents?: ReadonlyArray<{ name: string; path?: string | null }>;
  skills?: ReadonlyArray<{ name: string; path: string }>;
};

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
  let found: ConfigManifestFile | null;
  if (VOLUME_VERSION_ID.test(ref)) {
    found = await manifestAt(configSourceFor(row), ref);
  } else {
    const authed = await git();
    const sha = await resolveCommitSha(authed, await sessionReadRef(authed, ref));
    found = await manifestAt(configSourceFor(authed), sha);
  }
  const declared = found ? manifestResources(found) : {};
  const skills = declared.skills ?? [];
  return { agents: declared.agents ?? [], skills: [...skills, ...kortixSkillsBesides(skills)] };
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

/** The agents and skills one manifest file declares. A root that is not YAML declares none, as in the head config. */
function manifestResources(found: ConfigManifestFile): DeclaredResources {
  let parsed: ReturnType<typeof parsedManifestFromFile>;
  try {
    parsed = parsedManifestFromFile(found);
  } catch (err) {
    if (!isManifestSyntaxError(err)) throw err;
    return {};
  }
  // The merged document when the root declares `imports:`, as the head config reads it.
  const raw = found.imports?.raw ?? parsed.raw;
  return {
    agents: extractAgents({ ...parsed, raw }).specs.map((spec) => ({ name: spec.name, path: declaredPromptFile(raw, spec.name) ?? spec.path })),
    skills: declaredSkillFiles(raw),
  };
}
