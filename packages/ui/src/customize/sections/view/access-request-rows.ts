import type { GrantRequest } from '@kortix/sdk';
import { agentDisplayName } from '@kortix/shared';

/** `?id=request:<request id>`: an access request open on the Review page. */
export const ACCESS_REQUEST_PREFIX = 'request:';

/**
 * The access requests that wait on the viewer and no session carries. A
 * request a session made is already in the list as that session's ask, and the
 * viewer's own request waits on someone else. `t` reads `grantRequests`.
 */
export function accessRequestRows(
  requests: readonly GrantRequest[],
  viewerId: string | null | undefined,
  t: (key: string, values?: Record<string, string>) => string,
) {
  return requests
    .filter((r) => r.status === 'open' && !r.session_id && !(r.requester_type === 'user' && !!viewerId && r.requester_user_id === viewerId))
    .map((r) => {
      const agent = r.requester_type === 'agent' ? r.agent_name : null;
      const type = t(`types.${r.resource_type}`);
      // A folder is `<drive id>:<path>`: the path is what a person recognises.
      const resource =
        r.resource_type === 'folder'
          ? t('resourceLevel', { type, id: r.resource_id.slice(r.resource_id.indexOf(':') + 1) || '/', level: t(`levels.${r.level}`) })
          : t('resource', { type, id: r.resource_name || r.resource_id });
      const who = agent ? agentDisplayName(agent) : (r.requester_name ?? t('member'));
      return { id: `${ACCESS_REQUEST_PREFIX}${r.request_id}`, title: t('rowTitle', { who, resource }), agent, askedAt: r.asked_at };
    });
}
