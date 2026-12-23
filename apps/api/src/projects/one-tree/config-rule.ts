/**
 * Which paths a config reader reads in the config that is served now: what
 * the manifest and the sandbox templates name, and what those files read in
 * turn (a tool's imports, an eval's tasks, an API index's files). `/Project`
 * is written with a files right alone, so the switch never brings a new file
 * to such a path: it would become config, or code an agent runs, that nobody
 * who may change config has saved.
 */
import { templateDockerfilePaths } from '../../snapshots/templates';
import { configSourceFor } from '../config-source';
import { isRuntimeConfigPath, openedPath } from '../config-source/config-paths';
import { nestedReadsAt } from '../lib/agent-boundary-targets';
import { servedConfigWriteRule } from '../lib/config-volume-head';
import type { ProjectRow } from '../lib/serializers';

/** Throws when the served config cannot be read whole: nothing is known to be no config then. */
export async function servedConfigTest(project: ProjectRow): Promise<(path: string) => boolean> {
  const rules = (await servedConfigWriteRule(project))?.rules;
  const manifest = await configSourceFor(project, { gitAuth: 'none' }).readManifest({ rethrowReadErrors: true });
  if (!rules?.references || !manifest?.raw) throw new Error('the served manifest cannot be read');
  const [nested, templates] = await Promise.all([nestedReadsAt(project, manifest.raw), templateDockerfilePaths(project.projectId)]);
  const dockerfiles = new Set(templates.map((path) => openedPath(path) ?? path));
  return (path) => isRuntimeConfigPath(path, rules) || nested(path) || dockerfiles.has(path);
}
