import { describe, expect, test } from 'bun:test';
import { createDbHolders, holderLabel } from './db-holders';
import { runWithContext } from '../lib/request-context';

/** A pool of 3 connections on a clock that moves only when the test moves it. */
function pool() {
  let now = 0;
  const lines: Array<Record<string, unknown>> = [];
  const holders = createDbHolders({ poolSize: 3, now: () => now, warn: (_message, fields) => lines.push(fields) });
  return { holders, lines, advance: (ms: number) => (now += ms) };
}

describe('createDbHolders', () => {
  test('healthy traffic never logs: many operations at once, each settling under the hold bound', () => {
    const { holders, lines, advance } = pool();
    for (let i = 0; i < 200; i += 1) {
      const ends = Array.from({ length: 10 }, () => holders.track('GET /v1/accounts', 'statement'));
      advance(400);
      for (const end of ends) end();
    }
    expect(lines).toEqual([]);
  });

  test('one slow operation below the pool size never logs', () => {
    const { holders, lines, advance } = pool();
    holders.track('GET /v1/slow', 'statement');
    advance(20_000);
    holders.track('GET /v1/accounts', 'statement');
    holders.track('GET /v1/accounts', 'statement');
    expect(lines).toEqual([]);
  });

  test('a saturated pool logs once and names the oldest holders first', () => {
    const { holders, lines, advance } = pool();
    holders.track('background', 'transaction');
    advance(9_000);
    holders.track('GET /v1/workspaces/:id/change-requests/:id', 'statement');
    holders.track('GET /v1/workspaces/:id/change-requests/:id', 'statement');
    advance(1_500);
    holders.track('GET /v1/workspaces/:id/sessions', 'statement');

    expect(lines).toEqual([
      {
        pool_size: 3,
        inflight: 4,
        held: 3,
        oldest_ms: 10_500,
        holders: [
          { label: 'background', kind: 'transaction', n: 1, oldest_ms: 10_500 },
          { label: 'GET /v1/workspaces/:id/change-requests/:id', kind: 'statement', n: 2, oldest_ms: 1_500 },
          { label: 'GET /v1/workspaces/:id/sessions', kind: 'statement', n: 1, oldest_ms: 0 },
        ],
      },
    ]);
  });

  test('a pool that stays saturated logs at most once per interval', () => {
    const { holders, lines, advance } = pool();
    for (let i = 0; i < 3; i += 1) holders.track('GET /v1/a', 'statement');
    advance(1_000);
    holders.track('GET /v1/b', 'statement');
    advance(29_000);
    holders.track('GET /v1/b', 'statement');
    expect(lines).toHaveLength(1);
    advance(1_000);
    holders.track('GET /v1/b', 'statement');
    expect(lines).toHaveLength(2);
  });

  test('a settled operation stops counting, and settling twice is harmless', () => {
    const { holders, lines, advance } = pool();
    const ends = [holders.track('GET /v1/a', 'statement'), holders.track('GET /v1/a', 'statement'), holders.track('GET /v1/a', 'statement')];
    advance(5_000);
    ends[0]();
    ends[0]();
    holders.track('GET /v1/b', 'statement');
    expect(lines).toEqual([]); // two held, below the pool size
    advance(1_000);
    holders.track('GET /v1/c', 'statement');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ inflight: 4, held: 3 });
  });
});

describe('holderLabel', () => {
  test('outside a request the operation is background work', () => {
    expect(holderLabel()).toBe('background');
  });

  test('inside a request it is the method and the path with every id replaced', () => {
    const label = runWithContext(
      'GET',
      '/v1/workspaces/3f2b8c1e-9a4d-4e7b-8c2a-1d5e6f7a8b9c/change-requests/cr_01JABCDEF23456',
      () => holderLabel(),
    );
    expect(label).toBe('GET /v1/workspaces/:id/change-requests/:id');
  });

  test('a sandbox proxy path keeps only the box segment, never the proxied path', () => {
    const label = runWithContext('GET', '/v1/p/sbx_01JABCDEF23456/8000/kortix/runtime/log', () => holderLabel());
    expect(label).toBe('GET /v1/p/:id');
  });
});
