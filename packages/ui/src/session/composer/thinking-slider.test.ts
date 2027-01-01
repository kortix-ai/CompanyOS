import { expect, test } from 'bun:test';

import { nearestStop } from './thinking-slider';

test('a thumb snaps to the nearest stop and never leaves the track', () => {
  const at = (offset: number) => nearestStop(offset, 300, 4);
  expect([at(-40), at(49), at(51), at(160), at(260), at(900)]).toEqual([0, 0, 1, 2, 3, 3]);
  // Before the first layout there is no track to place it on.
  expect(nearestStop(120, 0, 4)).toBe(0);
});
