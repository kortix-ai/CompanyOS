'use client';

import { useSession } from '@kortix/sdk/react';
import { useEffect } from 'react';

import { markSessionOnScreen } from '../../internal/lib/web-notifications';
import { useOptionalSessionPanel } from '../../session/panel/session-panel-provider';
import { SubagentBody, SubagentMessageBox, useSubagent } from '../../session/agents/subagent-dialog-content';
import { SessionThread } from '../../session/thread/session-thread';

/**
 * A session in a tab of the Agent's panel: the session page's own thread, so it streams, asks,
 * stops, scrolls and takes a message as it does there.
 */
export function PanelSession({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  // The app has one live runtime. A chat that mounts its own session holds it, so there the tab reads
  // this session from the API (`SessionPeek`) and steers it, and never takes the runtime from the chat.
  return useOptionalSessionPanel() ? <SessionBesideChat projectId={projectId} sessionId={sessionId} /> : <LiveSession projectId={projectId} sessionId={sessionId} />;
}

function LiveSession({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  const session = useSession(projectId, sessionId);
  // The route names the Agent, not this session: say it is on screen, so its notifications stay quiet.
  useEffect(() => markSessionOnScreen(sessionId), [sessionId]);
  return <SessionThread session={session} hideHeader density="compact" />;
}

function SessionBesideChat({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  const sub = useSubagent(projectId, sessionId, undefined, true);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex min-h-0 flex-1 flex-col">
        <SubagentBody sub={sub} projectId={projectId} sessionId={sessionId} density="compact" showPending />
      </div>
      {sub.kind === 'peek' ? (
        <SubagentMessageBox projectId={projectId} sessionId={sessionId} name={sub.name} onSent={sub.refreshRow} className="px-3 pb-3" autoFocus={false} />
      ) : null}
    </div>
  );
}
