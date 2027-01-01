import { describe, expect, test } from 'bun:test';
import { connectorRecord, githubDetails, linearDetails, parseLinkTarget, readLinkDetails } from './link-details';

const pull = (over: Record<string, unknown> = {}) => ({
  number: 8, title: 'Move prompts into packages', state: 'open', draft: false, merged: false,
  user: { login: 'octo', avatar_url: 'https://avatars.githubusercontent.com/u/1?v=4' },
  created_at: '2026-12-31T10:00:00Z', updated_at: '2026-12-31T11:00:00Z', merged_at: null, closed_at: null,
  additions: 1018, deletions: 105, changed_files: 23, base: { repo: { private: false } }, ...over,
});

/** A GitHub that answers `routes`, and the paths it was asked with the token each carried. */
function github(routes: Record<string, unknown>) {
  const asked: string[] = [];
  const fetchImpl = (async (input: string, init: RequestInit) => {
    const path = input.replace('https://api.github.com', '');
    const token = (init.headers as Record<string, string>).Authorization;
    asked.push(token === 'Bearer own' ? `own ${path}` : path);
    const body = routes[token === 'Bearer own' ? `own ${path}` : path];
    return new Response(JSON.stringify(body ?? {}), { status: body ? 200 : 404 });
  }) as unknown as typeof fetch;
  return { asked, fetchImpl };
}

describe('parseLinkTarget', () => {
  test('names the record of a GitHub or Linear URL', () => {
    expect(parseLinkTarget('https://github.com/a/b/pull/8/files')).toEqual({ app: 'github', kind: 'pull_request', owner: 'a', repo: 'b', number: 8 });
    expect(parseLinkTarget('https://github.com/a/b/issues/9')).toMatchObject({ kind: 'issue', number: 9 });
    expect(parseLinkTarget('https://github.com/a/b/commit/abcdef1')).toMatchObject({ kind: 'commit', sha: 'abcdef1' });
    expect(parseLinkTarget('https://linear.app/acme/issue/eng-42/readable-links')).toEqual({ app: 'linear', kind: 'linear_issue', id: 'ENG-42' });
  });

  test('refuses what would leave the record: credentials, ports, other hosts', () => {
    for (const url of [
      'https://u:p@github.com/a/b/pull/8',
      'https://github.com:444/a/b/pull/8', 'http://github.com/a/b/pull/8', 'https://github.com.evil.test/a/b/pull/8', 'nope',
    ]) expect(parseLinkTarget(url)).toBeNull();
  });
});

describe('githubDetails', () => {
  const target = { app: 'github', kind: 'pull_request', owner: 'a', repo: 'b', number: 8 } as const;

  test('a pull request: title, state, author, size', () => {
    expect(githubDetails(target, pull())).toMatchObject({
      title: 'Move prompts into packages',
      state: { type: 'open', name: null },
      author: { name: 'octo', avatar_url: 'https://avatars.githubusercontent.com/u/1?v=4' },
      additions: 1018, deletions: 105, changed_files: 23,
    });
  });

  test.each([
    [{ draft: true }, 'draft'],
    [{ state: 'closed' }, 'closed'],
    [{ state: 'closed', merged_at: '2026-12-31T12:00:00Z' }, 'merged'],
  ])('%j reads as %s', (over, type) => {
    expect(githubDetails(target, pull(over))?.state?.type).toBe(type as 'draft');
  });

  test('a closed issue is done or canceled', () => {
    const issue = { ...target, kind: 'issue' } as const;
    expect(githubDetails(issue, pull({ state: 'closed', state_reason: 'completed' }))?.state?.type).toBe('completed');
    expect(githubDetails(issue, pull({ state: 'closed', state_reason: 'not_planned' }))?.state?.type).toBe('canceled');
  });

  test('another record, an avatar from another host and bidi characters are dropped', () => {
    expect(githubDetails(target, pull({ number: 9 }))).toBeNull();
    const odd = githubDetails(target, pull({ title: 'a\u202Eb', user: { login: 'x', avatar_url: 'https://tracker.test/a.png' } }));
    expect(odd?.title).toBe('ab');
    expect(odd?.author?.avatar_url).toBeNull();
  });
});

describe('linearDetails', () => {
  test('reads the GraphQL shape and the flat shape', () => {
    const graph = { identifier: 'ENG-42', title: 'Readable links', state: { name: 'In Review', type: 'started' }, assignee: { name: 'Sam Doe', displayName: 'sam' } };
    const flat = { id: 'ENG-42', title: 'Readable links', status: 'In Review', statusType: 'started', assignee: 'sam' };
    for (const value of [graph, flat]) {
      expect(linearDetails('ENG-42', value)).toMatchObject({ title: 'Readable links', state: { type: 'started', name: 'In Review' }, assignee: { name: 'sam' } });
    }
    expect(linearDetails('ENG-43', graph)).toBeNull();
  });
});

test('connectorRecord opens provider envelopes and MCP text content', () => {
  const issue = { identifier: 'ENG-42', title: 'Readable links' };
  expect(connectorRecord({ provider: 'x', result: { issue } })).toEqual(issue);
  expect(connectorRecord({ content: [{ type: 'text', text: JSON.stringify(issue) }] })).toEqual(issue);
  expect(connectorRecord('not json')).toBeNull();
});

describe('readLinkDetails', () => {
  test('a public pull request needs one read and no connector', async () => {
    const { asked, fetchImpl } = github({ '/repos/pub/one/pulls/8': pull() });
    const callConnector = async () => { throw new Error('not for a public record'); };
    expect((await readLinkDetails('https://github.com/pub/one/pull/8', { key: 'k', callConnector }, fetchImpl))?.title).toBe('Move prompts into packages');
    expect(asked).toEqual(['/repos/pub/one/pulls/8']);
  });

  test('a private record the server token can read is withheld, and an issue checks its repository', async () => {
    const { fetchImpl } = github({
      '/repos/priv/one/pulls/8': pull({ base: { repo: { private: true } } }),
      '/repos/priv/one/issues/8': pull(),
      '/repos/priv/one': { private: true },
      '/repos/odd/one/pulls/8': pull({ base: null }),
    });
    for (const url of ['https://github.com/priv/one/pull/8', 'https://github.com/priv/one/issues/8', 'https://github.com/odd/one/pull/8']) {
      expect(await readLinkDetails(url, { key: 'k' }, fetchImpl)).toBeNull();
    }
  });

  test('the workspace token reads only the workspace repository', async () => {
    const { asked, fetchImpl } = github({ 'own /repos/own/one/pulls/8': pull(), 'own /repos/own/two/pulls/8': pull() });
    const ownRepo = async () => ({ owner: 'Own', repo: 'one', token: 'own' });
    expect(await readLinkDetails('https://github.com/own/one/pull/8', { key: 'k', ownRepo }, fetchImpl)).not.toBeNull();
    expect(await readLinkDetails('https://github.com/own/two/pull/8', { key: 'k', ownRepo }, fetchImpl)).toBeNull();
    expect(asked.filter((path) => path.startsWith('own '))).toEqual(['own /repos/own/one/pulls/8']);
  });

  test('one person’s connector answer is never served to another, and a repeat read is cached', async () => {
    let calls = 0;
    const viewer = (key: string, reaches: boolean) => ({
      key,
      callConnector: async () => { calls += 1; return reaches ? { identifier: 'ENG-7', title: 'Private plan' } : undefined; },
    });
    const url = 'https://linear.app/acme/issue/ENG-7/x';
    expect((await readLinkDetails(url, viewer('p:ana', true)))?.title).toBe('Private plan');
    expect((await readLinkDetails(url, viewer('p:ana', true)))?.title).toBe('Private plan');
    expect(calls).toBe(1);
    expect(await readLinkDetails(url, viewer('p:ben', false))).toBeNull();
    expect(await readLinkDetails(url, { key: 'p:ana' })).toBeNull();
  });
});
