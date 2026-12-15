import { describe, expect, test } from 'bun:test';

import { withBehaviorKey } from './agent-editor';

describe('withBehaviorKey', () => {
  test('clearing the last saved behavior key keeps an empty behavior, so the save clears it', () => {
    expect(withBehaviorKey({ behavior: { temperature: 0.4 } }, 'temperature', undefined)).toEqual({ behavior: {} });
  });

  test('a block with no behavior stays without one when nothing is set', () => {
    expect(withBehaviorKey({}, 'variant', undefined)).toEqual({});
    expect(withBehaviorKey({}, 'variant', '' as never)).toEqual({});
  });

  test('setting and clearing one key leaves the others', () => {
    const set = withBehaviorKey({ behavior: { prompt: 'Hi' } }, 'temperature', 0.2);
    expect(set).toEqual({ behavior: { prompt: 'Hi', temperature: 0.2 } });
    expect(withBehaviorKey(set, 'temperature', undefined)).toEqual({ behavior: { prompt: 'Hi' } });
  });
});
