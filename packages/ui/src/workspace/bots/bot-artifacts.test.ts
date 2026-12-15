import { describe, expect, test } from 'bun:test';

import { messageArtifactUrls } from './bot-artifacts';

const P = '11111111-1111-4111-8111-111111111111';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const path = (id: string) => `/workspaces/${P}/artifacts/${id}`;

describe('messageArtifactUrls', () => {
  test('a message with no artifact and no artifact link shows none', () => {
    expect(messageArtifactUrls({ text: 'Done. See https://example.com/report for the numbers.' })).toEqual([]);
  });

  test('the artifacts a message hands over show in their order', () => {
    const artifacts = [
      { artifact_id: B, url: path(B) },
      { artifact_id: A, url: path(A) },
    ];
    expect(messageArtifactUrls({ text: 'Here is the deck.', artifacts })).toEqual([path(B), path(A)]);
  });

  test('an artifact link in the text unfurls, absolute or as an app path', () => {
    const text = `The deck: https://app.example.com${path(A)}. The notes: [notes](${path(B)})`;
    expect(messageArtifactUrls({ text })).toEqual([`https://app.example.com${path(A)}`, path(B)]);
  });

  test('a link to an artifact the message hands over adds nothing', () => {
    const text = `Open it at https://app.example.com${path(A.toUpperCase())} or see ${path(C)}`;
    expect(messageArtifactUrls({ text, artifacts: [{ artifact_id: A, url: path(A) }] })).toEqual([path(A), path(C)]);
  });

  test('the same link twice shows once', () => {
    expect(messageArtifactUrls({ text: `${path(A)} and again ${path(A)}` })).toEqual([path(A)]);
  });

  test('a public share link unfurls', () => {
    const url = `https://app.example.com/share/artifact/${A}`;
    expect(messageArtifactUrls({ text: `Shared: ${url}` })).toEqual([url]);
  });

  test('a link that only looks like an artifact path does not unfurl', () => {
    expect(messageArtifactUrls({ text: `see /workspaces/${P}/files/report.md and x/workspaces/${P}/artifacts/${A}` })).toEqual([]);
  });
});
