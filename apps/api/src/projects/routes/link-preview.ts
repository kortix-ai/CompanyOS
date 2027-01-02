import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { auth, errors, json } from '../../openapi';
import type { AppEnv } from '../../types';
import { loadProjectForUser } from '../lib/access';
import { projectsApp } from '../lib/app';
import { isProjectSessionPrincipal } from '../../middleware/agent-scope';
import { resolveProjectGitAuth } from '../lib/git';
import { type LinkViewer, readLinkDetails } from '../lib/link-details';
import { fetchLinkMeta } from '../lib/link-unfurl';
import type { ProjectRow } from '../lib/serializers';
import { parseGitHubRepoUrl } from '../github-repositories';

const PersonSchema = z.object({ name: z.string(), avatar_url: z.string().nullable() });

const LinkDetailsSchema = z.object({
  kind: z.enum(['pull_request', 'issue', 'commit', 'repository', 'account', 'linear_issue', 'notion_page', 'google_file', 'slack_message', 'slack_conversation']),
  title: z.string(),
  place: z.string().nullable().openapi({ description: 'Where it is in its app, when the URL does not say: a Notion path, a Slack channel.' }),
  description: z.string().nullable(),
  state: z.object({
    type: z.enum(['open', 'draft', 'merged', 'closed', 'triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled']),
    name: z.string().nullable().openapi({ description: 'The team’s own name for the state. Linear only.' }),
  }).nullable(),
  author: PersonSchema.nullable(),
  assignee: PersonSchema.nullable(),
  created_at: z.string().nullable(),
  updated_at: z.string().nullable(),
  closed_at: z.string().nullable(),
  additions: z.number().int().nullable(),
  deletions: z.number().int().nullable(),
  changed_files: z.number().int().nullable(),
  language: z.string().nullable(),
  stars: z.number().int().nullable(),
}).openapi('LinkDetails');

const LinkPreviewSchema = z.object({
  url: z.string(),
  title: z.string().nullable(),
  description: z.string().nullable(),
  site_name: z.string().nullable(),
  image_url: z.string().nullable().openapi({ description: 'The page’s og:image, https only.' }),
  details: LinkDetailsSchema.nullable().optional().openapi({ description: 'Present when `details` was asked for. Null: no GitHub, Linear, Notion, Google or Slack record, or the caller may not read it.' }),
}).openapi('LinkPreview');

export function registerLinkPreviewRoutes(): void {
  // GET /v1/projects/:projectId/link-preview?url=
  // A doc's link card: the page's title, description and image. The fetch is
  // the channel links' (`fetchLinkMeta`): public addresses only, 5 s, 256 KB,
  // HTML only, no cookies. A page it cannot read answers nulls, not an error.
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/link-preview',
      operationId: 'link_preview.get',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['projects'],
      summary: 'Read a web page’s title, description and image for a link card',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string().uuid() }),
        query: z.object({
          url: z.string().url().max(2048).refine((value) => /^https?:\/\//i.test(value), 'http(s) only'),
          details: z.enum(['public', 'viewer']).optional().openapi({
            description:
              'Read the GitHub, Linear, Notion, Google or Slack record the URL names, instead of the page. `public`: a record anyone may open, or one of the workspace’s own repository. `viewer`: also through the caller’s own connector for that app, never one that needs an approval.',
          }),
        }),
      },
      responses: { 200: json(LinkPreviewSchema, 'The page'), ...errors(400, 403, 404) },
    }),
    async (c) => {
      const { workspaceId: projectId } = c.req.valid('param');
      const { url, details: depth } = c.req.valid('query');
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      if (depth) {
        const details = await readLinkDetails(url, await linkViewer(c, projectId, loaded.row, depth === 'viewer'));
        return c.json({ url, title: details?.title ?? null, description: null, site_name: null, image_url: null, details }, 200);
      }
      const meta = await fetchLinkMeta(url).catch(() => null);
      return c.json(
        {
          url,
          title: meta?.title ?? null,
          description: meta?.description ?? null,
          site_name: meta?.siteName ?? null,
          image_url: meta?.imageUrl ?? null,
        },
        200,
      );
    },
  );
}

/**
 * Who reads the link. An agent gets public records only: it holds the
 * connectors itself when its workspace gave it them.
 */
async function linkViewer(c: Context<AppEnv>, projectId: string, project: ProjectRow, connectors: boolean): Promise<LinkViewer> {
  const key = `${projectId}:${c.get('userId') ?? ''}`;
  if (isProjectSessionPrincipal(c)) return { key, readPage: fetchLinkMeta };
  const ownRepo = async () => {
    const repo = parseGitHubRepoUrl(project.repoUrl);
    const token = repo ? (await resolveProjectGitAuth(project)).auth?.token : null;
    return repo && token ? { ...repo, token } : null;
  };
  if (!connectors) return { key, readPage: fetchLinkMeta, ownRepo };
  // Loaded on use: the connector routes' deps reach back into projects/.
  const { passiveConnectorReader } = await import('../../connectors/passive-read');
  return { key, readPage: fetchLinkMeta, ownRepo, callConnector: await passiveConnectorReader(c, projectId) };
}
