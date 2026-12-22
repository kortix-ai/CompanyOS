import { describe, expect, test } from 'bun:test';

import { plainMessage, requestIssue, startIssue, turnProblem } from './session-issue';

describe('why a session did not open', () => {
  test('a repository failure is the one the reader can fix, so it is named', () => {
    expect(startIssue({ category: 'git-auth' })).toBe('repository');
    expect(startIssue({ category: 'image-build' })).toBe('start');
    expect(startIssue(null)).toBe('start');
  });

  test('a refused session reads as missing, a server fault as a failed start', () => {
    expect([403, 404, 410].map(requestIssue)).toEqual(['missing', 'missing', 'missing']);
    expect([500, 503].map(requestIssue)).toEqual(['start', 'start']);
  });
});

describe('why a reply failed', () => {
  test.each([
    ['HTTP 429: rate_limit_error', 'busy'],
    ['Overloaded', 'busy'],
    ['401 invalid x-api-key', 'account'],
    ['prompt is too long: 210000 tokens > 200000 maximum', 'tooLong'],
    ['TypeError: fetch failed (ECONNRESET)', 'connection'],
    ['The model example-1 does not exist or is not available', 'model'],
    ['undefined is not a function', 'other'],
  ] as const)('%s → %s', (text, problem) => {
    expect(turnProblem(text)).toBe(problem);
  });

  test('a sentence for people is shown as it is; anything technical is not', () => {
    expect(plainMessage('You have used all your credits for today.')).toBe('You have used all your credits for today.');
    for (const raw of ['{"type":"error"}', 'TypeError: x is not a function', 'Request failed with 502', 'ECONNREFUSED', 'invalid_request_error happened', '', null]) {
      expect(plainMessage(raw)).toBeNull();
    }
  });
});
