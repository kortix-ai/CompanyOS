import { describe, expect, test } from 'bun:test';
import { sessionLinkFromUrl } from './session-link';

const LINK = { projectId: 'proj-1', sessionId: 'ses-1' };

describe('sessionLinkFromUrl', () => {
  test('reads the web session page on every Kortix host', () => {
    expect(sessionLinkFromUrl('https://kortix.com/workspaces/proj-1/sessions/ses-1')).toEqual(LINK);
    expect(sessionLinkFromUrl('https://www.kortix.com/workspaces/proj-1/sessions/ses-1')).toEqual(LINK);
    expect(sessionLinkFromUrl('https://Staging.kortix.com/workspaces/proj-1/sessions/ses-1/')).toEqual(LINK);
  });

  test('ignores the query and the fragment', () => {
    expect(sessionLinkFromUrl('https://kortix.com/workspaces/proj-1/sessions/ses-1?x=1#m2')).toEqual(LINK);
  });

  test('reads the custom scheme', () => {
    expect(sessionLinkFromUrl('kortix://workspaces/proj-1/sessions/ses-1')).toEqual(LINK);
    expect(sessionLinkFromUrl('kortix:///workspaces/proj-1/sessions/ses-1')).toEqual(LINK);
  });

  test('returns null for every other URL', () => {
    expect(sessionLinkFromUrl('https://kortix.com/workspaces/proj-1/sessions')).toBeNull();
    expect(sessionLinkFromUrl('https://kortix.com/workspaces/proj-1/sessions/ses-1/extra')).toBeNull();
    expect(sessionLinkFromUrl('https://kortix.com/workspaces/proj-1')).toBeNull();
    expect(sessionLinkFromUrl('https://kortix.com/share/abc')).toBeNull();
    expect(sessionLinkFromUrl('https://example.com/workspaces/proj-1/sessions/ses-1')).toBeNull();
    expect(sessionLinkFromUrl('http://kortix.com/workspaces/proj-1/sessions/ses-1')).toBeNull();
    expect(sessionLinkFromUrl('kortix://projects/proj-1')).toBeNull();
    expect(sessionLinkFromUrl('/projects/proj-1')).toBeNull();
    expect(sessionLinkFromUrl('https://kortix.com/workspaces/%E0%A4%A/sessions/ses-1')).toBeNull();
  });
});
