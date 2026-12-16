/**
 * Which connector secret bindings a change adds beyond its creator's reach
 * (Drive-style Access Plan AD89, Strix finding 7 of PR #14665): a connector
 * that a person adds or edits under the create permission binds
 * (`auth.secret`) only a secret that person may read. Synthetic manifests.
 */
import { describe, expect, test } from 'bun:test';
import { bindingBeyondReach, boundSecretsOf } from '../projects/config-source/creator-reach';

const manifest = (...entries: Array<{ slug: string; secret?: string }>) =>
  [
    'connectors:',
    ...entries.flatMap((e) => [
      `  - slug: ${e.slug}`,
      '    provider: mcp',
      '    url: https://tools.example.test/mcp',
      '    auth:',
      `      type: ${e.secret ? 'bearer' : 'none'}`,
      ...(e.secret ? [`      secret: ${e.secret}`] : []),
    ]),
    '',
  ].join('\n');

describe('boundSecretsOf', () => {
  test('maps each connector that binds a secret to its upper-case name; one with no secret binds nothing', () => {
    expect([...boundSecretsOf(manifest({ slug: 'a', secret: 'EXAMPLE_TOKEN' }, { slug: 'b' }))]).toEqual([['a', 'EXAMPLE_TOKEN']]);
  });

  test('a side that does not parse, or no side, binds nothing', () => {
    expect(boundSecretsOf('connectors: [').size).toBe(0);
    expect(boundSecretsOf(null).size).toBe(0);
  });
});

describe('bindingBeyondReach', () => {
  const reach = new Set(['READABLE_TOKEN']);

  test('a new binding to a secret outside the reach is named', () => {
    const after = boundSecretsOf(manifest({ slug: 'a', secret: 'EXAMPLE_TOKEN' }));
    expect(bindingBeyondReach(new Map(), after, reach)).toEqual({ connector: 'a', secret: 'EXAMPLE_TOKEN' });
  });

  test('a binding changed to a secret outside the reach is named', () => {
    const before = boundSecretsOf(manifest({ slug: 'a', secret: 'READABLE_TOKEN' }));
    const after = boundSecretsOf(manifest({ slug: 'a', secret: 'EXAMPLE_TOKEN' }));
    expect(bindingBeyondReach(before, after, reach)).toEqual({ connector: 'a', secret: 'EXAMPLE_TOKEN' });
  });

  test('a binding in reach, an unchanged binding and a removed binding are within reach', () => {
    const kept = boundSecretsOf(manifest({ slug: 'kept', secret: 'EXAMPLE_TOKEN' }));
    expect(bindingBeyondReach(new Map(), boundSecretsOf(manifest({ slug: 'a', secret: 'READABLE_TOKEN' })), reach)).toBeNull();
    expect(bindingBeyondReach(kept, kept, reach)).toBeNull();
    expect(bindingBeyondReach(kept, new Map(), reach)).toBeNull();
  });
});
