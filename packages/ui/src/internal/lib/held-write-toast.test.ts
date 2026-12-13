/**
 * A write the API held for a person (202, a suggestion) says "Sent as a
 * suggestion" with the held answer's message, never an error toast; any other
 * failure keeps its error toast (Drive-style Access Plan A7.7). The SDK
 * throws a held agent config save since PR10, so every caller goes through
 * this one reader.
 */
import { expect, mock, test } from 'bun:test';
import { ApiError } from '@kortix/sdk';

const shown: Array<[string, string, string | undefined]> = [];
mock.module('../../primitives/toast', () => ({
  infoToast: (message: string, options?: { description?: string }) => shown.push(['info', message, options?.description]),
  errorToast: (message: string, options?: { description?: string }) => shown.push(['error', message, options?.description]),
}));
const { toastWriteFailure } = await import('./held-write-toast');

const HELD = {
  held: true,
  status: 'held',
  change_request: { cr_id: 'cr-3', number: 3, url: 'https://kortix.example.test/review?id=cr:cr-3' },
  message: 'Nothing was saved yet: a person must merge change request #3 to apply this change.',
};
const TEXT = { suggested: 'Sent as a suggestion', failed: 'Could not save' };

test('a held agent config save: the suggestion, with its message; no error toast', () => {
  shown.length = 0;
  const error = new ApiError(HELD.message, { status: 202, code: 'agent_config_held', details: HELD, data: HELD });
  expect(toastWriteFailure(error, TEXT)).toBe('held');
  expect(shown).toEqual([['info', 'Sent as a suggestion', HELD.message]]);
});

test('a held connector rule write reads the same way', () => {
  shown.length = 0;
  const error = new ApiError(HELD.message, { status: 202, code: 'connector_rules_held', details: HELD, data: HELD });
  expect(toastWriteFailure(error, TEXT)).toBe('held');
  expect(shown).toEqual([['info', 'Sent as a suggestion', HELD.message]]);
});

test('a refusal or a network error keeps its error toast', () => {
  shown.length = 0;
  expect(toastWriteFailure(new ApiError('Refused', { status: 403 }), TEXT)).toBe('failed');
  expect(toastWriteFailure(new TypeError('Failed to fetch'), TEXT)).toBe('failed');
  expect(shown).toEqual([
    ['error', 'Could not save', undefined],
    ['error', 'Could not save', undefined],
  ]);
});
