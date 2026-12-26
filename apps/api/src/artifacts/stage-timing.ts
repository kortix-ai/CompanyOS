/** Aggregate-only attribution for artifact saves; pending work is visible at a deadline. */
import { getRequestContext, setContextField } from '../lib/request-context';

type ArtifactStage = 'load' | 'save' | 'drive' | 'quota' | 'volume_write' | 'metadata' | 'detail';

export async function timeArtifactStage<T>(stage: ArtifactStage, fn: () => Promise<T>): Promise<T> {
  const context = getRequestContext();
  if (!context) return fn();
  const start = performance.now();
  const pending = (context.artifact_pending_stages ?? '').split(',').filter(Boolean);
  setContextField('artifact_pending_stages', [...pending, stage].join(','));
  try {
    return await fn();
  } finally {
    setContextField(`artifact_${stage}_ms`, String(Math.round(performance.now() - start)));
    setContextField('artifact_pending_stages', (context.artifact_pending_stages ?? '').split(',').filter((name) => name !== stage).join(','));
  }
}
