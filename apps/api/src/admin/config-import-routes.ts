/**
 * Admin: import a workspace's config from git into its config volume
 * (Config Volume Plan P3.2), `POST /v1/admin/api/projects/:id/config-volume/import`.
 *
 * Operator only: `admin/index.ts` calls `registerConfigImportRoutes()` after
 * its `supabaseAuth` + `requireAdmin` gate (a platform `admin` or
 * `super_admin`); no project membership is needed. Synchronous: a config tree
 * over `CONFIG_IMPORT_ROUTE_MAX_FILES` files is refused with 413 and the
 * batch script's name. The import itself is `projects/config-volume/import.ts`.
 */
import { createRoute, z } from '@hono/zod-openapi';
import type { AppEnv } from '../types';
import { auth, errors, json, makeOpenApiApp } from '../openapi';
import { logger } from '../lib/logger';
import { isUuid } from '../shared/validate';
import { loadConfigImport } from '../projects/surface';

export const configImportApp = makeOpenApiApp<AppEnv>();

const ConfigImportAnswer = z
  .object({
    project_id: z.string(),
    git_sha: z.string().openapi({ description: 'The default-branch commit the import read, pinned once.' }),
    status: z.enum(['imported', 'already_imported']),
    version_id: z.string().nullable().openapi({ description: 'The config volume version that holds the git config tree.' }),
    files: z.number().int(),
    bytes: z.number().int(),
    changed_files: z.number().int().openapi({ description: 'Files this import saved (new or changed); 0 when already imported.' }),
    changed_bytes: z.number().int(),
    tree_sha256: z.string().openapi({ description: 'sha256 over the sorted lines `path NUL size NUL sha256(bytes)`.' }),
    manifest_parsed: z.boolean(),
    timings_ms: z.object({ git: z.number(), volume_read: z.number(), save: z.number(), verify: z.number() }),
  })
  .openapi('ConfigImport');

/** Registers the import route. `admin/index.ts` calls it, then mounts the app under `/api/projects`. */
export function registerConfigImportRoutes(): void {
  configImportApp.openapi(
    createRoute({
      method: 'post',
      path: '/{id}/config-volume/import',
      tags: ['admin'],
      summary: "Import a workspace's config from git into its config volume (operator)",
      description:
        'Copies the config paths at the default-branch tip into the config volume as one version (author Import, message `Import from git <sha>`). ' +
        'Idempotent: a tree equal to the volume head writes nothing and answers `already_imported`. ' +
        'Refuses with 409 when the project has the flag `config_volume` on, when a volume file is no config path in git any more ' +
        '(`config_import_removes_unsupported`), or when another write moved the head; with 413 when the config tree is over the route limit.',
      ...auth,
      request: { params: z.object({ id: z.string() }) },
      responses: {
        200: json(ConfigImportAnswer, 'Imported, or already imported'),
        ...errors(401, 403, 404, 409, 413, 500, 502, 503),
      },
    }),
    async (c) => {
      const { id: projectId } = c.req.valid('param');
      if (!isUuid(projectId)) return c.json({ error: 'Project not found', code: 'project_not_found' }, 404);
      const m = await loadConfigImport();
      try {
        const result = await m.importWorkspaceConfigFromGit(projectId, { maxFiles: m.CONFIG_IMPORT_ROUTE_MAX_FILES });
        logger.info(`[config-import] operator ${c.get('userId') ?? '-'} imported project ${projectId}: ${result.status} ${result.version_id ?? '-'} from git ${result.git_sha}`);
        return c.json({ ...result, project_id: projectId }, 200);
      } catch (err) {
        if (err instanceof m.ConfigImportRefusedError) return c.json({ error: err.message, code: err.code }, err.status);
        if (err instanceof m.ConfigRemovesUnsupportedError) {
          return c.json(
            {
              error: `The config volume holds ${err.removes.length} file(s) that are no config path in git any more (${err.removes.slice(0, 5).join(', ')}). An import cannot remove files until Platinum removes in the same commit (plan task P2.3).`,
              code: 'config_import_removes_unsupported',
            },
            409,
          );
        }
        if (err instanceof m.ConfigImportVerifyError) {
          logger.error(`[config-import] project ${projectId}: ${err.message}`);
          return c.json({ error: err.message, code: 'config_import_verify_failed' }, 500);
        }
        if (err instanceof m.DriveStorageError) {
          const landed = (Object.values(m.CONFIG_SAVE_MAY_HAVE_LANDED) as string[]).includes(err.code ?? '');
          logger.warn(`[config-import] project ${projectId}: Platinum ${err.status} ${err.code ?? ''}: ${err.message}`);
          return c.json(
            {
              error: landed
                ? `${err.message}. The save landed or will land; run the import again: it compares trees and saves only what differs.`
                : `Platinum answered ${err.status}: ${err.message}`,
              code: err.code ?? 'config_volume_storage_error',
            },
            landed ? 503 : 502,
          );
        }
        throw err;
      }
    },
  );
}
