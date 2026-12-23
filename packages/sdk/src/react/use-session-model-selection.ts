'use client';

import {
  useRuntimeLocal,
  type RuntimeLocal,
  type UseRuntimeLocalOptions,
} from './use-runtime-local';
import {
  useModelDefaults,
  type UseModelDefaults,
} from './use-model-defaults';
import { useCallback, useMemo } from 'react';
import { useKortixRouteWorkspaceId } from './route-project';

export interface SessionModelSelection extends RuntimeLocal {
  model: RuntimeLocal['model'] & {
    defaults: UseModelDefaults;
  };
}

/**
 * Project-aware model and agent selection.
 *
 * The SDK owns the server default and free-tier resolution. Hosts supply only
 * the runtime capabilities and optional explicit overrides.
 *
 * A pick is local: it shows at once, makes no request and leaves a running turn
 * alone. The next prompt carries it (`model.sendKey`). To change the model a
 * session has saved, call `setWorkspaceSessionModel`. `onModelChanged` runs on
 * each pick a person makes.
 */
export function useSessionModelSelection(
  options: UseRuntimeLocalOptions & { onModelChanged?: (pickedAtMs: number) => void },
): SessionModelSelection {
  const projectId = useKortixRouteWorkspaceId();
  const defaults = useModelDefaults(projectId);
  const base = useRuntimeLocal({
    ...options,
    freeTier: options.freeTier ?? defaults.freeTier,
    resolveServerDefault:
      options.resolveServerDefault ?? defaults.resolveDefaultFor,
  });

  const { onModelChanged } = options;
  const baseModelSet = base.model.set;
  const setModel = useCallback<RuntimeLocal['model']['set']>(
    (model, pickOptions) => {
      baseModelSet(model, pickOptions);
      if (model && pickOptions?.recent && !pickOptions.autoSeed) onModelChanged?.(Date.now());
    },
    [baseModelSet, onModelChanged],
  );

  return useMemo(
    () => ({
      ...base,
      model: {
        ...base.model,
        set: setModel,
        defaults,
      },
    }),
    [base, setModel, defaults],
  );
}
