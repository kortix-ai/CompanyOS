import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { getDiagnosticFields, runWithContext } from '../lib/request-context';
import { deadlineGuard } from '../middleware/request-deadline';
import { timeArtifactStage } from './stage-timing';

describe('artifact save diagnostics', () => {
  test('a stalled save exposes its nested stage before it finishes', async () => {
    await runWithContext('PUT', '/artifacts/example', async () => {
      let release = () => {};
      const waiting = new Promise<void>((resolve) => { release = resolve; });
      const saving = timeArtifactStage('save', () => timeArtifactStage('volume_write', () => waiting));
      expect(getDiagnosticFields().artifact_pending_stages).toBe('save,volume_write');
      release();
      await saving;
      expect(getDiagnosticFields().artifact_pending_stages).toBe('');
      expect(Number(getDiagnosticFields().artifact_volume_write_ms)).toBeGreaterThanOrEqual(0);
      expect(Number(getDiagnosticFields().artifact_save_ms)).toBeGreaterThanOrEqual(0);
    });
  });

  test('the HTTP deadline observes the unfinished stage, not a finished duration', async () => {
    const app = new Hono();
    let release = () => {};
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    let diagnostics: Record<string, string> = {};
    app.use('*', async (_c, next) => runWithContext('PUT', '/artifacts/example', next));
    app.use('*', deadlineGuard(5, () => {
      diagnostics = getDiagnosticFields();
      return new HTTPException(503);
    }));
    app.put('/artifacts/example', async (c) => {
      await timeArtifactStage('save', () => timeArtifactStage('volume_write', () => waiting));
      return c.json({ saved: true });
    });
    const response = await app.request('/artifacts/example', { method: 'PUT' });
    release();
    expect(response.status).toBe(503);
    expect(diagnostics.artifact_pending_stages).toBe('save,volume_write');
    expect(diagnostics.artifact_volume_write_ms).toBeUndefined();
  });

  test('failures keep their error and clear the pending stage', async () => {
    await runWithContext('PUT', '/artifacts/example', async () => {
      const error = new Error('synthetic');
      await expect(timeArtifactStage('load', async () => { throw error; })).rejects.toBe(error);
      expect(getDiagnosticFields().artifact_pending_stages).toBe('');
      expect(getDiagnosticFields().artifact_load_ms).toBeDefined();
    });
  });

  test('outside a request it returns the original result without context', async () => {
    expect(await timeArtifactStage('detail', async () => 42)).toBe(42);
    expect(getDiagnosticFields()).toEqual({});
  });

  test('overlapping requests never share pending stages', async () => {
    await runWithContext('PUT', '/artifacts/one', async () => {
      await timeArtifactStage('load', async () => {
        await runWithContext('PUT', '/artifacts/two', async () => {
          expect(getDiagnosticFields()).toEqual({});
          await timeArtifactStage('detail', async () => 42);
          expect(getDiagnosticFields().artifact_load_ms).toBeUndefined();
        });
        expect(getDiagnosticFields().artifact_pending_stages).toBe('load');
      });
    });
  });
});
