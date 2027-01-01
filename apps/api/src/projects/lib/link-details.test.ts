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

const PAGE = '0123456789abcdef0123456789abcdef';
const FILE = '1AbCdEfGhIjKlMnOpQrStUvWxYz';
const page = (title: string, siteName: string | null, description: string | null = null) => ({ title, siteName, description, iconUrl: null, imageUrl: null });
/** A viewer whose connector answers by action name. */
const connected = (key: string, answers: Record<string, unknown>, asked: string[] = []) => ({
  key,
  callConnector: async (read: { action: string }) => {
    asked.push(read.action);
    return answers[read.action];
  },
});

describe('Notion, Google and Slack', () => {
  test('names the record in every address these apps write', () => {
    for (const url of [
      `https://www.notion.so/acme/Launch-Plan-${PAGE}`, `https://app.notion.com/p/${PAGE}?pvs=204`, `https://acme.notion.site/Launch-${PAGE}`,
      'https://app.notion.com/p/01234567-89ab-cdef-0123-456789abcdef',
    ]) expect(parseLinkTarget(url)).toMatchObject({ app: 'notion', id: PAGE });
    for (const url of [
      `https://docs.google.com/document/d/${FILE}/edit#heading`, `https://docs.google.com/spreadsheets/u/1/d/${FILE}`,
      `https://drive.google.com/file/d/${FILE}/view?usp=sharing`, `https://drive.google.com/drive/folders/${FILE}`,
    ]) expect(parseLinkTarget(url)).toMatchObject({ app: 'google', id: FILE });
    expect(parseLinkTarget('https://acme.slack.com/archives/C123/p1798790400000100?thread_ts=1798790000.000100&cid=C123'))
      .toEqual({ app: 'slack', kind: 'slack_message', channel: 'C123', ts: '1798790400.000100', thread: '1798790000.000100' });
    expect(parseLinkTarget('https://app.slack.com/client/T1/C123')).toMatchObject({ kind: 'slack_conversation', channel: 'C123' });
    for (const url of ['https://notion.com/pricing', `https://notion.so.evil.test/${PAGE}`, 'https://docs.google.com/document/u/0/', 'https://slack.com/pricing']) {
      expect(parseLinkTarget(url)).toBeNull();
    }
  });

  test('a Notion page through the MCP server, or as Notion’s own page object', async () => {
    const url = `https://app.notion.com/p/${PAGE}`;
    const mcp = { title: 'Launch plan', url, path: 'Marketing / Q1', page_last_edited_at: '2026-12-30T07:12:28.045Z', text: '…' };
    expect(await readLinkDetails(url, connected('n1', { fetch: { content: [{ type: 'text', text: JSON.stringify(mcp) }] } })))
      .toMatchObject({ kind: 'notion_page', title: 'Launch plan', place: 'Marketing / Q1', updated_at: '2026-12-30T07:12:28.045Z' });
    const api = { object: 'page', id: '01234567-89ab-cdef-0123-456789abcdef', last_edited_time: '2026-12-30T07:12:00.000Z', properties: { Name: { type: 'title', title: [{ plain_text: 'Launch ' }, { plain_text: 'plan' }] } } };
    expect(await readLinkDetails(url, connected('n2', { retrieve_page: { data: api } }))).toMatchObject({ title: 'Launch plan' });
    // Another page's answer is not this link's.
    expect(await readLinkDetails(url, connected('n3', { fetch: { ...mcp, url: 'https://app.notion.com/p/ffffffffffffffffffffffffffffffff' } }))).toBeNull();
  });

  test('a Google file: the connector first, else what the page shows to anyone', async () => {
    const url = `https://docs.google.com/document/d/${FILE}/edit`;
    const readPage = async () => page('Shared notes', 'Google Docs', 'Notes');
    const file = { id: FILE, name: 'Budget', modifiedTime: '2026-12-30T07:00:00Z', owners: [{ displayName: 'Sam Doe', photoLink: 'https://lh3.googleusercontent.com/a/x' }] };
    expect(await readLinkDetails(url, { ...connected('g1', { get_docs_drive_file_metadata: file }), readPage }))
      .toMatchObject({ kind: 'google_file', title: 'Budget', author: { name: 'Sam Doe', avatar_url: 'https://lh3.googleusercontent.com/a/x' } });
    expect(await readLinkDetails(url, { key: 'g2', readPage })).toMatchObject({ title: 'Shared notes', description: 'Notes' });
  });

  test('an app’s own front page, or a sign-in page, names no record', async () => {
    const notion = (id: string, title: string, site: string | null) => readLinkDetails(`https://www.notion.so/${id}`, { key: 'p', readPage: async () => page(title, site) });
    expect(await notion('a'.repeat(32), 'Notion | Where teams and agents work together', 'Notion')).toBeNull();
    expect(await notion('b'.repeat(32), 'Notion', 'Notion')).toBeNull();
    expect(await notion('c'.repeat(32), 'Handbook', 'Notion')).toMatchObject({ title: 'Handbook' });
    expect(await readLinkDetails(`https://docs.google.com/document/d/${'z'.repeat(20)}/edit`, { key: 'p', readPage: async () => page('Google Docs: Sign-in', null) })).toBeNull();
  });

  test('a Slack message: its text, who and where', async () => {
    const url = 'https://acme.slack.com/archives/C1/p1798790400000100';
    const answers = {
      get_history: { ok: true, messages: [{ ts: '1798790400.000100', user: 'U1', text: 'See <https://a.test|the plan> &amp; ask <@U2|sam> in <#C9|ops>' }] },
      user_info: { ok: true, user: { real_name: 'Ada', profile: { display_name: 'ada', image_72: 'https://avatars.slack-edge.com/1.png' } } },
      channel_info: { ok: true, channel: { id: 'C1', name: 'launch' } },
    };
    expect(await readLinkDetails(url, connected('s1', answers))).toMatchObject({
      kind: 'slack_message', title: 'See the plan & ask @sam in #ops', place: '#launch',
      author: { name: 'ada', avatar_url: 'https://avatars.slack-edge.com/1.png' }, created_at: '2027-01-01T08:00:00.000Z',
    });
    // Slack answers the nearest older message when this one is gone.
    const older = { ...answers, get_history: { ok: true, messages: [{ ts: '1798790000.000100', text: 'Something else' }] } };
    expect(await readLinkDetails(url, connected('s2', older))).toBeNull();
    const mcp = { messages: 'Channel: #launch (C1)\n\nTHREAD: Ship it today [Ada Byron <ada@example.test>]\n\n> Sam <sam@example.test>:\n> ok\n' };
    expect(await readLinkDetails(url, connected('s3', { slack_read_thread: mcp }))).toMatchObject({ title: 'Ship it today', place: '#launch', author: { name: 'Ada Byron' } });
  });

  test('a Slack reply reads its thread and shows the reply, never the root', async () => {
    const url = 'https://acme.slack.com/archives/C1/p1798790400000100?thread_ts=1798790000.000100';
    const asked: string[] = [];
    const messages = [{ ts: '1798790000.000100', text: 'Root' }, { ts: '1798790400.000100', text: 'Reply', username: 'Bot' }];
    expect(await readLinkDetails(url, connected('s4', { get_thread: { ok: true, messages } }, asked))).toMatchObject({ title: 'Reply', author: { name: 'Bot' } });
    expect(asked).not.toContain('get_history');
  });

  test('a Slack channel: its name and topic', async () => {
    const channel = { id: 'C1', name: 'launch', topic: { value: 'Q1 launch' } };
    expect(await readLinkDetails('https://app.slack.com/client/T1/C1', connected('s5', { channel_info: { ok: true, channel } })))
      .toMatchObject({ kind: 'slack_conversation', title: '#launch', description: 'Q1 launch' });
  });
});
