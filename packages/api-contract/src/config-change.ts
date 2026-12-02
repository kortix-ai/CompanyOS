/**
 * Workspace config changes: one versioned store per workspace for
 * `kortix.yaml`, `agents/`, `skills/`, prompts, `workflows/`, `tools/` and the
 * other config files.
 *
 * Every change to config is one version with an author and a message. The
 * store is git (a version id is the commit sha on the project's default
 * branch) or, for a project with the `config_volume` flag, the config volume
 * (a version id the API assigns). A client never needs to know which.
 *
 * A writer sends only the files it changed, each with the version it read the
 * file at (`bases`). The outcomes (`ConfigChangeResult.status`):
 * - `applied`: the change is the new head version.
 * - `conflict`: a file of the change moved since its base version (`paths`).
 * - `invalid`: the config the change makes does not validate (`issues`).
 * - `forbidden`: the caller may not change these files.
 * - `held`: the change waits for a person as a change request.
 */
import { z } from 'zod';

/** A version id: a commit sha (git store) or a config volume version id. */
export const ConfigVersionIdSchema = z.string().min(1);
export type ConfigVersionId = z.infer<typeof ConfigVersionIdSchema>;

/** Who made a version: a person, an agent from a session, or Kortix itself. */
export const ConfigAuthorSchema = z.object({
  kind: z.enum(['person', 'agent', 'system']),
  /** A user id (`person`), a session id (`agent`), or null (`system`). */
  id: z.string().nullable(),
  /** The name to show for the author. */
  label: z.string(),
});
export type ConfigAuthor = z.infer<typeof ConfigAuthorSchema>;

/** One saved state of the whole config. */
export const ConfigVersionSchema = z.object({
  id: ConfigVersionIdSchema,
  author: ConfigAuthorSchema,
  message: z.string(),
  /** ISO 8601 time the version was saved. */
  created_at: z.string(),
  /** Repo-relative paths the version wrote or removed. */
  paths: z.array(z.string()),
});
export type ConfigVersion = z.infer<typeof ConfigVersionSchema>;

/** One file a change writes: its repo-relative path and its whole new text. */
export const ConfigChangeFileSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
});
export type ConfigChangeFile = z.infer<typeof ConfigChangeFileSchema>;

/** A change a writer asks to save as one version. */
export const ConfigChangeSchema = z.object({
  files: z.array(ConfigChangeFileSchema),
  /** Repo-relative paths to remove. */
  removes: z.array(z.string().min(1)),
  /** Path → the version the writer read that file at, for every path in `files` and `removes`. */
  bases: z.record(z.string(), ConfigVersionIdSchema),
  message: z.string().min(1),
});
export type ConfigChange = z.infer<typeof ConfigChangeSchema>;

/** One reason the config a change makes is not valid. */
export const ConfigChangeIssueSchema = z.object({
  path: z.string(),
  message: z.string(),
  line: z.number().int().optional(),
  column: z.number().int().optional(),
});
export type ConfigChangeIssue = z.infer<typeof ConfigChangeIssueSchema>;

/** What happened to a change. */
export const ConfigChangeResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('applied'), version: ConfigVersionSchema }),
  /** `paths`: the files of the change that moved since their base; `head`: the version they moved to. */
  z.object({ status: z.literal('conflict'), paths: z.array(z.string()).min(1), head: ConfigVersionIdSchema }),
  z.object({ status: z.literal('invalid'), issues: z.array(ConfigChangeIssueSchema).min(1) }),
  z.object({ status: z.literal('forbidden'), reason: z.string() }),
  z.object({ status: z.literal('held'), change_request_id: z.string() }),
]);
export type ConfigChangeResult = z.infer<typeof ConfigChangeResultSchema>;
