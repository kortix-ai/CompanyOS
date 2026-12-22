'use client';

import {
  useRuntimeLocal,
  type RuntimeLocal,
  type UseRuntimeLocalOptions,
} from './use-runtime-local';
import type { Agent } from '../core/runtime/runtime-types';
import {
  useModelDefaults,
  type UseModelDefaults,
} from './use-model-defaults';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { platformConfig } from '../core/http/config';
import { ApiError } from '../core/http/api/errors';
import { setWorkspaceSessionModel, switchWorkspaceSessionAgent, type ProjectSession } from '../core/rest/projects-client/sessions';
import { modelKeyToWire, type ModelKey } from './use-model-store';
import { qk } from './query-keys';
import { useKortixRouteWorkspaceId } from './route-project';
import { useWorkspaceSession } from './use-project-session';

export interface SessionModelSelection extends RuntimeLocal {
  model: RuntimeLocal['model'] & {
    defaults: UseModelDefaults;
  };
}

/**
 * Project-aware model and agent selection.
 *
 * The SDK owns the server default and free-tier resolution. Hosts supply only
 * the runtime capabilities and optional explicit overrides. `sessionId` keys the
 * local selection (a thread passes its runtime id); `projectSessionId` is the
 * durable session an intentional pick is saved to. Without it a pick stays local.
 *
 * An agent pick in a durable session switches that session's agent through the
 * server's one contract (`PUT …/sessions/:id/agent`, KRTX-5912), and
 * `agent.current` is the agent the session row saves: what every client and a
 * reload show, and what the next prompt runs. A refused switch toasts the
 * server's reason and changes nothing.
 */
/** An agent name, or null for none (`default` is the workspace default, not a name). */
function namedAgent(name: string | null | undefined): string | null {
  const trimmed = name?.trim();
  return trimmed && trimmed !== 'default' ? trimmed : null;
}

export function useSessionModelSelection(
  options: UseRuntimeLocalOptions & { projectSessionId?: string; onModelChanged?: (pickedAtMs: number) => void },
): SessionModelSelection {
  const projectId = useKortixRouteWorkspaceId();
  const defaults = useModelDefaults(projectId);
  const queryClient = useQueryClient();
  // A deleted session refuses every model change until it is restored. After the
  // first refusal a pick repeats its restore hint instead of a failing request.
  // Leaving the thread forgets it, so a restored session takes picks again.
  const deleted = useRef<{ sessionId: string; message: string } | null>(null);
  useEffect(() => { deleted.current = null; }, [options.projectSessionId]);
  const base = useRuntimeLocal({
    ...options,
    freeTier: options.freeTier ?? defaults.freeTier,
    resolveServerDefault:
      options.resolveServerDefault ?? defaults.resolveDefaultFor,
  });

  const persist = useMutation({
    scope: { id: `session-model:${projectId}:${options.projectSessionId}` },
    // The pick carries its own session and setter: a save that finishes after the
    // thread navigated applies to the session it was picked in, never the new one.
    mutationFn: async (pick: { projectId: string; projectSessionId: string; model: ModelKey; apply: RuntimeLocal['model']['set']; onChanged?: (pickedAtMs: number) => void; pickedAtMs: number }) => {
      const result = await setWorkspaceSessionModel(pick.projectId, pick.projectSessionId, modelKeyToWire(pick.model));
      if (result.push_failed) throw new Error(result.detail ?? 'The running session did not accept the model');
    },
    onSuccess: (_result, pick) => {
      pick.apply(pick.model, { recent: true });
      pick.onChanged?.(pick.pickedAtMs);
      void queryClient.invalidateQueries({
        queryKey: qk.project.session(pick.projectId, pick.projectSessionId),
        exact: true,
      });
    },
    onError: (error, pick) => {
      if (error instanceof ApiError && error.code === 'SESSION_DELETED') deleted.current = { sessionId: pick.projectSessionId, message: error.message };
      platformConfig().onToast?.('error', error.message);
    },
  });

  const onModelChangedRef = useRef(options.onModelChanged);
  onModelChangedRef.current = options.onModelChanged;
  const projectSessionId = options.projectSessionId;
  const baseModelSet = base.model.set;
  const persistMutate = persist.mutate;

  const setModel = useCallback<RuntimeLocal['model']['set']>(
    (model, pickOptions) => {
      if (model && projectId && projectSessionId && pickOptions?.recent && !pickOptions.autoSeed) {
        const refusal = deleted.current?.sessionId === projectSessionId ? deleted.current.message : null;
        if (refusal) platformConfig().onToast?.('error', refusal);
        else {
          persistMutate({
            projectId,
            projectSessionId,
            model,
            apply: baseModelSet,
            onChanged: onModelChangedRef.current,
            pickedAtMs: Date.now(),
          });
        }
      } else {
        baseModelSet(model, pickOptions);
      }
    },
    [projectId, projectSessionId, baseModelSet, persistMutate],
  );

  // The agent a durable session runs: the one its row saves, else (no name,
  // or `default`) the workspace default. Unknown until the row loads.
  const sessionRow = useWorkspaceSession(projectId ?? undefined, projectSessionId, { enabled: !!projectSessionId }).data;
  const runsAgent = sessionRow ? namedAgent(sessionRow.agent_name) ?? namedAgent(options.defaultAgentName) : null;
  const switchAgent = useMutation({
    scope: { id: `session-agent:${projectId}:${projectSessionId}` },
    // The pick carries its own session: a switch that finishes after the thread navigated applies to the session it was picked in.
    mutationFn: (pick: { projectId: string; projectSessionId: string; agent: string }) =>
      switchWorkspaceSessionAgent(pick.projectId, pick.projectSessionId, pick.agent),
    onSuccess: (result, pick) => {
      queryClient.setQueryData<ProjectSession>(qk.project.session(pick.projectId, pick.projectSessionId), (row) =>
        row ? { ...row, agent_name: result.agent_name } : row,
      );
      // The lists name each session's agent too.
      void queryClient.invalidateQueries({ queryKey: qk.project.sessionsScope(pick.projectId) });
    },
    onError: (error) => platformConfig().onToast?.('error', error.message),
  });
  const baseAgentSet = base.agent.set;
  const switchAgentMutate = switchAgent.mutate;
  const setAgent = useCallback<RuntimeLocal['agent']['set']>(
    (name) => {
      if (name && projectId && projectSessionId) switchAgentMutate({ projectId, projectSessionId, agent: name });
      else baseAgentSet(name);
    },
    [projectId, projectSessionId, baseAgentSet, switchAgentMutate],
  );
  const baseAgentList = base.agent.list;
  // Never a local pick for a durable session: it shows what the server runs,
  // a stand-in entry when that agent is outside this person's roster.
  const currentAgent = useMemo<Agent | undefined>(
    () =>
      runsAgent
        ? (baseAgentList.find((agent) => agent.name === runsAgent) ?? { name: runsAgent, mode: 'primary', permission: [], options: {} })
        : base.agent.current,
    [runsAgent, baseAgentList, base.agent.current],
  );

  return useMemo(
    () => ({
      ...base,
      agent: {
        ...base.agent,
        current: currentAgent,
        set: setAgent,
      },
      model: {
        ...base.model,
        set: setModel,
        defaults,
      },
    }),
    [base, currentAgent, setAgent, setModel, defaults],
  );
}
