import { describe, expect, test } from 'bun:test';
import { isKortixMessageId } from './session';

describe('managed_pi prompt ids', () => {
  test('only an id-shaped message_id is kept', () => {
    expect(isKortixMessageId('msg_26b43f306000i2iMOKWjHMeAh3')).toBe(true);
    expect(isKortixMessageId('msg_' + 'a'.repeat(65))).toBe(false);
    expect(isKortixMessageId('not-an-id')).toBe(false);
    expect(isKortixMessageId(42)).toBe(false);
  });
});
