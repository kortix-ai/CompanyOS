'use client';

import type { BotRunStep } from '@kortix/sdk';
import { useSession } from '@kortix/sdk/react';
import { useEffect } from 'react';

import { markSessionOnScreen } from '../../internal/lib/web-notifications';
import { cn } from '../../lib/utils';
import { useOptionalSessionPanel } from '../../session/panel/session-panel-provider';
import { SubagentBody, SubagentMessageBox, useSubagent } from '../../session/agents/subagent-dialog-content';
import { useLinkedSession, linkedStatusOf } from '../../session/reference/linked-session';
import { useSessionMadeRow } from '../../session/reference/session-made-pills';
import { TranscriptPlanContext } from '../../session/thread/plan-surface';
import { TranscriptFloatContext } from '../../session/thread/transcript-float';
import { SessionThread } from '../../session/thread/session-thread';
import { useSessionPlan } from '../../session/turn/session-plan';
import { PlanCard } from './work-progress-parts';

/**
 * A session in a tab of the Agent's panel: the session page's own thread, so it streams, asks,
 * stops, scrolls and takes a message as it does there.
 */
export function PanelSession({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  // The app has one live runtime. A chat that mounts its own session holds it, so there the tab reads
  // this session from the API (`SessionPeek`) and steers it, and never takes the runtime from the chat.
  const Body = useOptionalSessionPanel() ? SessionBesideChat : LiveSession;
  return (
    <TranscriptPlanContext.Provider value={SessionPlan}>
      <Body projectId={projectId} sessionId={sessionId} />
    </TranscriptPlanContext.Provider>
  );
}

const STEP_OF: Record<string, BotRunStep['status']> = { completed: 'completed', in_progress: 'in_progress' };

/** The plan of the session, in its conversation: every task, a finished one checked and struck through. */
function SessionPlan({ sessionId }: { sessionId: string }) {
  const plan = useSessionPlan(sessionId);
  return <PlanCard steps={plan.filter((step) => step.status !== 'cancelled').map((step) => ({ title: step.content, status: STEP_OF[step.status] ?? 'pending' }))} />;
}

function LiveSession({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  const session = useSession(projectId, sessionId);
  // The route names the Agent, not this session: say it is on screen, so its notifications stay quiet.
  useEffect(() => markSessionOnScreen(sessionId), [sessionId]);
  const made = usePanelMadeRow(projectId, sessionId);
  return (
    <TranscriptFloatContext.Provider value={made}>
      <SessionThread session={session} hideHeader density="compact" />
    </TranscriptFloatContext.Provider>
  );
}

/** What the session made, over the end of its transcript. */
function usePanelMadeRow(projectId: string, sessionId: string) {
  const row = useLinkedSession(projectId, sessionId).data;
  return useSessionMadeRow(projectId, sessionId, !!row && linkedStatusOf(row) === 'running');
}

function SessionBesideChat({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  const sub = useSubagent(projectId, sessionId, undefined, true);
  const made = usePanelMadeRow(projectId, sessionId);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className={cn('relative flex min-h-0 flex-1 flex-col', made && '[&_[data-testid=session-peek-to-bottom]]:-translate-y-8')}>
        <SubagentBody sub={sub} projectId={projectId} sessionId={sessionId} density="compact" showPending />
        {made ? <div className="pointer-events-none absolute inset-x-0 bottom-2 z-20 flex justify-center">{made}</div> : null}
      </div>
      {sub.kind === 'peek' ? (
        <SubagentMessageBox projectId={projectId} sessionId={sessionId} name={sub.name} onSent={sub.refreshRow} className="px-3 pb-3" autoFocus={false} />
      ) : null}
    </div>
  );
}
