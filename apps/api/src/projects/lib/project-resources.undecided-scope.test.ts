import { describe, expect, test } from 'bun:test';
import { MANIFEST_SYNTAX_ISSUE_PATH } from '@kortix/manifest-schema';
import type { ProjectConfigSummary } from '../git/types';
import { undecidedScopeReason } from './project-resources';

/** A head config with `state`, `issues` at that state, and `manifest`. */
function config(state: ProjectConfigSummary['manifest_health']['state'], manifest: Record<string, unknown>, issuePaths: string[] = []) {
  return {
    manifest,
    manifest_health: { path: 'kortix.yaml', state, errors: issuePaths.length, warnings: 0, issues: issuePaths.map((path) => ({ path, message: 'synthetic', severity: 'error' as const })) },
  };
}

describe('undecidedScopeReason: when a head config cannot decide the agent and skill scope', () => {
  test('a failed manifest read cannot decide it', () => {
    expect(undecidedScopeReason(config('unreadable', {}))).toBe('the manifest read failed');
  });

  test('a manifest that does not parse, with no version that parses read, cannot decide it', () => {
    expect(undecidedScopeReason(config('issues', {}, [MANIFEST_SYNTAX_ISSUE_PATH]))).toBe('the manifest does not parse, and no version that parses was read');
  });

  test('a manifest that does not parse decides it by the last version that parses', () => {
    expect(undecidedScopeReason(config('issues', { agents: { writer: {} } }, [MANIFEST_SYNTAX_ISSUE_PATH]))).toBeNull();
  });

  test('a project with no manifest, a valid manifest, and a manifest with other issues decide it', () => {
    expect(undecidedScopeReason(config('missing', {}))).toBeNull();
    expect(undecidedScopeReason(config('ok', { agents: {} }))).toBeNull();
    expect(undecidedScopeReason(config('issues', {}, ['agents.writer']))).toBeNull();
  });
});
