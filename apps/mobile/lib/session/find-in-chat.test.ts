import { beforeEach, describe, expect, test } from 'bun:test';

import { turnsOf } from '@/lib/testing/session-log';
import { countMatches, findUnits, indexOfPlace, placeAt, useFindInChat, type FindGroup } from './find-in-chat';

const GROUPS: FindGroup[] = [
  { turnId: 't1', key: 't1:prompt', count: 2 },
  { turnId: 't2', key: 't2:answer', count: 3 },
];

const rows = [
  { info: { id: 'u1', role: 'user', sessionID: 's', time: { created: 1 } }, parts: [{ id: 'p1', type: 'text', text: 'Where is the budget?' }] },
  {
    info: { id: 'a1', role: 'assistant', parentID: 'u1', sessionID: 's', time: { created: 2, completed: 3 } },
    parts: [{ id: 'p2', type: 'text', text: 'The **budget** is in the shared folder.' }],
  },
];

describe('what is searched', () => {
  test('the prompt and the answer, in reading order', () => {
    const units = findUnits(turnsOf(rows), undefined);
    expect(units.map((unit) => [unit.kind, unit.text])).toEqual([
      ['prompt', 'Where is the budget?'],
      ['answer', 'The **budget** is in the shared folder.'],
    ]);
    expect(new Set(units.map((unit) => unit.key)).size).toBe(2);
  });

  test('units without a match leave no group', () => {
    let groups: FindGroup[] = [];
    countMatches(findUnits(turnsOf(rows), undefined), 'folder', (unit, query) => unit.text.split(query).length - 1, (found) => {
      groups = found;
    });
    expect(groups.map((group) => group.count)).toEqual([1]);
  });
});

describe('a place in the results', () => {
  test('every index maps to a place and back', () => {
    for (let index = 0; index < 5; index++) expect(indexOfPlace(GROUPS, placeAt(GROUPS, index)!)).toBe(index);
    expect(placeAt(GROUPS, 5)).toBeNull();
    expect(placeAt(GROUPS, -1)).toBeNull();
  });

  test('a match that is gone has no index', () => {
    expect(indexOfPlace(GROUPS, { turnId: 't2', key: 't2:answer', ordinal: 3 })).toBe(-1);
    expect(indexOfPlace(GROUPS, { turnId: 't3', key: 't3:answer', ordinal: 0 })).toBe(-1);
  });
});

describe('moving through the results', () => {
  const state = () => useFindInChat.getState();
  beforeEach(() => {
    state().close();
    state().open('s');
    state().setResults('budget', GROUPS);
  });

  test('next and previous wrap at both ends', () => {
    expect(state().index).toBe(0);
    state().step(-1);
    expect(state().place).toEqual({ turnId: 't2', key: 't2:answer', ordinal: 2 });
    state().step(1);
    expect(state().index).toBe(0);
  });

  test('new messages above keep the reader on their match, without a jump', () => {
    state().step(1);
    const { jump, place } = state();
    state().setResults('budget', [{ turnId: 't0', key: 't0:prompt', count: 4 }, ...GROUPS]);
    expect(state().index).toBe(5);
    expect(state().place).toEqual(place);
    expect(state().jump).toBe(jump);
  });

  test('another query starts at its first match; none leaves no place', () => {
    state().step(1);
    state().setResults('folder', GROUPS);
    expect(state().index).toBe(0);
    state().setResults('nowhere', []);
    expect(state()).toMatchObject({ index: -1, place: null });
  });

  test('results that arrive after closing are dropped', () => {
    state().close();
    state().setResults('budget', GROUPS);
    expect(state()).toMatchObject({ sessionId: null, query: '', place: null });
  });
});
