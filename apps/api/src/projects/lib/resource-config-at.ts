/**
 * The agents and skills one version of a project's config declares, for the
 * agent and skill scope of a read at that version (`resourceDenierAtRef`).
 *
 * It reads the manifest alone, never a SKILL.md: the scope keys on agent names,
 * prompt files and skill folders, and a description is not one of them.
 */
import type { GitBackedProject } from '../git';
import { resolveCommitSha } from '../git';
import { declaredPromptFile, declaredSkillFiles } from '../git/config';
import { extractAgents } from '../agents';
import { configSourceFor } from '../config-source';
import { VOLUME_VERSION_ID } from '../config-source/volume';
import { parsedManifestFromFile } from '../manifest-io';
import { sessionReadRef } from './session-read-ref';

/** What the scope reads from a config: each agent's name and prompt file, each skill's name and SKILL.md. */
export type DeclaredResources = {
  agents?: ReadonlyArray<{ name: string; path?: string | null }>;
  skills?: ReadonlyArray<{ name: string; path: string }>;
};

/**
 * The resources the manifest at `ref` declares, with their files. A config
 * volume version (`vc_…`) reads that version. Any other ref is a git ref,
 * resolved to its commit first: a session id reads its branch, or its base
 * when the branch is not pushed yet. `git` resolves the project's git access
 * once for every ref of one request.
 */
export async function declaredResourcesAt(
  row: Parameters<typeof configSourceFor>[0],
  ref: string,
  git: () => Promise<GitBackedProject>,
): Promise<DeclaredResources> {
  let found: Awaited<ReturnType<ReturnType<typeof configSourceFor>['readManifestAt']>>;
  if (VOLUME_VERSION_ID.test(ref)) {
    found = await configSourceFor(row).readManifestAt(ref, { strictRef: true });
  } else {
    const authed = await git();
    const sha = await resolveCommitSha(authed, await sessionReadRef(authed, ref));
    found = await configSourceFor(authed).readManifestAt(sha, { strictRef: true });
  }
  if (!found) return {};
  const parsed = parsedManifestFromFile(found);
  // The merged document when the root declares `imports:`, as the head config reads it.
  const raw = found.imports?.raw ?? parsed.raw;
  return {
    agents: extractAgents({ ...parsed, raw }).specs.map((spec) => ({ name: spec.name, path: declaredPromptFile(raw, spec.name) ?? spec.path })),
    skills: declaredSkillFiles(raw),
  };
}
