'use client';

import { useCallback, useRef } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { switchWorkspaceSessionAgent, type ProjectSession } from '../core/rest/projects-client/sessions';
import { qk } from './query-keys';

export interface SessionAgentSwitch {
  /** Switch the session. A refusal goes to `onRefused` and changes nothing. */
  switchAgent: (agentName: string) => void;
  /**
   * The pick that is still switching, else null. It settles once this host
   * reads the session row again: true when the session runs the picked agent,
   * false when the switch was refused. A send awaits it, so a message written
   * right after a pick runs the picked agent (and its default model), or is
   * not sent at all.
   */
  pendingSwitch: () => Promise<boolean> | null;
}

/**
 * Switch a durable session's agent through the server's one contract
 * (`PUT …/sessions/:id/agent`, KRTX-5912): the agent pickers of the web and
 * the mobile thread.
 */
export function useSessionAgentSwitch(
  projectId: string | null | undefined,
  projectSessionId: string | null | undefined,
  onRefused: (error: Error) => void,
): SessionAgentSwitch {
  const queryClient = useQueryClient();
  const pending = useRef<{ projectSessionId: string; settled: Promise<boolean> } | null>(null);
  const refused = useRef(onRefused);
  refused.current = onRefused;
  const { mutateAsync } = useMutation({
    scope: { id: `session-agent:${projectId}:${projectSessionId}` },
    // The pick carries its own session: a switch that finishes after the thread navigated applies to the session it was picked in.
    mutationFn: (pick: { projectId: string; projectSessionId: string; agent: string }) =>
      switchWorkspaceSessionAgent(pick.projectId, pick.projectSessionId, pick.agent),
    onSuccess: (result, pick) => {
      queryClient.setQueryData<ProjectSession>(qk.project.session(pick.projectId, pick.projectSessionId), (row) =>
        row ? { ...row, agent_name: result.agent_name } : row,
      );
    },
    // Here, not on the promise: it replaces the host's default error toast.
    onError: (error) => refused.current(error),
    // Also after a failure: another client may have switched the session, or a
    // slow switch finished after its request timed out. The lists name each
    // session's agent too, and mobile reads the row from one.
    onSettled: (_result, _error, pick) => queryClient.invalidateQueries({ queryKey: qk.project.sessionsScope(pick.projectId) }),
  });

  const switchAgent = useCallback(
    (agent: string) => {
      if (!projectId || !projectSessionId) return;
      const settle = async () => {
        const ran = await mutateAsync({ projectId, projectSessionId, agent }).then(
          () => true,
          () => false,
        );
        // The query cache notifies on a timer: let the readers of the row render first.
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (pending.current === pick) pending.current = null;
        return ran;
      };
      const pick = { projectSessionId, settled: settle() };
      pending.current = pick;
    },
    [projectId, projectSessionId, mutateAsync],
  );
  const pendingSwitch = useCallback(
    () => {
      const pick = pending.current;
      return pick && pick.projectSessionId === projectSessionId ? pick.settled : null;
    },
    [projectSessionId],
  );
  return { switchAgent, pendingSwitch };
}
