import { describe, expect, test } from 'bun:test';

import { pinnedFirst } from './bot-pins';
import {
  entryAbove,
  fileAgent,
  lineStep,
  moveGroupOnto,
  moveLine,
  parseAgentGroups,
  placeAgents,
  removeLine,
  removeSection,
  TOP_GROUP,
  type AgentGroup,
} from './agent-groups';

const group = (id: string, agents: string[] = []): AgentGroup => ({ id, name: id, folded: false, agents });
const bots = ['kortix', 'a', 'b', 'c'].map((bot_id) => ({ bot_id, builtin: bot_id === 'kortix' }));
const ids = (list: { bot_id: string }[]) => list.map((bot) => bot.bot_id);

describe('agent sections', () => {
  test('without sections every Agent stays in one list, in its order', () => {
    expect(placeAgents(bots, [], ['c'])).toEqual({ lead: [], groups: [], rest: [...bots], restHeading: false });
  });

  test('My Kortix and pinned Agents lead; filed Agents sit in their section in the list order', () => {
    const placed = placeAgents(bots, [group('work', ['c', 'a'])], ['b']);
    expect(ids(placed.lead)).toEqual(['kortix', 'b']);
    expect(ids(placed.groups[0].bots)).toEqual(['a', 'c']);
    expect(placed.rest).toEqual([]);
  });

  test('a filed My Kortix or pinned Agent goes to its section, and a deleted Agent draws nowhere', () => {
    const placed = placeAgents(bots, [group('work', ['kortix', 'gone'])], []);
    expect(placed.lead).toEqual([]);
    expect(ids(placed.groups[0].bots)).toEqual(['kortix']);
  });

  test('a pinned Agent tops its own section, wherever it is filed, and leads the list when it is in none', () => {
    const pins = ['c'];
    const all = pinnedFirst(bots, pins);
    expect(ids(placeAgents(all, [group('work', ['a', 'c'])], pins).groups[0].bots)).toEqual(['c', 'a']);
    const divider = { ...group('line', ['kortix', 'b', 'c']), name: '' };
    expect(ids(placeAgents(all, [divider], pins).groups[0].bots)).toEqual(['c', 'kortix', 'a', 'b']);
    // Out of the section, still pinned: above every section. Unpinned: back among the others.
    const out = fileAgent([group('work', ['a', 'c'])], 'c', null);
    expect(ids(placeAgents(all, out, pins).lead)).toEqual(['c', 'kortix']);
    expect(ids(placeAgents(bots, out, []).rest)).toEqual(['b', 'c']);
  });

  test('a section with no name never reads as folded', () => {
    expect(parseAgentGroups('[{"id":"x","folded":true,"agents":[]},{"id":"y","name":"Y","folded":true}]').map((g) => g.folded)).toEqual([false, true]);
  });

  test('an Agent is in one section at most, and in none after null', () => {
    const moved = fileAgent([group('x', ['a']), group('y')], 'a', 'y');
    expect(moved.map((entry) => entry.agents)).toEqual([[], ['a']]);
    expect(fileAgent(moved, 'a', null).flatMap((entry) => entry.agents)).toEqual([]);
  });

  test('a section dropped on another takes its place, from above and from below', () => {
    const all = [group('x'), group('y'), group('z')];
    expect(moveGroupOnto(all, 'x', 'z').map((entry) => entry.id)).toEqual(['y', 'z', 'x']);
    expect(moveGroupOnto(all, 'z', 'x').map((entry) => entry.id)).toEqual(['z', 'x', 'y']);
    expect(moveGroupOnto(all, 'x', 'gone')).toEqual(all);
  });

  test('unreadable storage reads as no sections; a repeated Agent keeps its first section', () => {
    expect(parseAgentGroups('{')).toEqual([]);
    expect(parseAgentGroups('{"a":1}')).toEqual([]);
    expect(parseAgentGroups('[null,{"id":"x","agents":["a","a",1]},{"id":"y","agents":["a"]}]')).toEqual([
      { id: 'x', name: '', folded: false, agents: ['a'] },
      { id: 'y', name: '', folded: false, agents: [] },
    ]);
  });
});

/** The list as it reads, top to bottom: a section `Name:`, a line `-`, "Other agents" `*`. */
const read = (groups: AgentGroup[], pinned: string[] = []) => {
  const placed = placeAgents(bots, groups, pinned);
  return [
    ...ids(placed.lead),
    ...placed.groups.flatMap(({ group, bots: members }) => [group.name ? `${group.name}:` : '-', ...(group.folded ? [] : ids(members))]),
    ...(placed.restHeading ? ['*'] : []),
    ...ids(placed.rest),
  ].join(' ');
};
const line = (id = 'line', agents: string[] = []): AgentGroup => ({ ...group(id, agents), name: '' });
const move = (groups: AgentGroup[], onto: string, below: boolean, pinned: string[] = []) =>
  moveLine(groups, placeAgents(bots, groups, pinned), 'line', onto, below);

describe('a line in the agents list', () => {
  test('only divides: an Agent goes above it or below it, and everything else stays below', () => {
    expect(read([line()])).toBe('kortix - a b c');
    const above = fileAgent([line()], 'b', entryAbove([line()], 'line'));
    expect(read(above)).toBe('kortix b - a c');
    expect(read(fileAgent(above, 'b', 'line'))).toBe('kortix - a b c');
    // My Kortix goes below it too.
    expect(read(fileAgent([line()], 'kortix', 'line'))).toBe('- kortix a b c');
  });

  test('above a line that follows a section is that section', () => {
    const groups = [group('Work', ['a']), line()];
    expect(entryAbove(groups, 'line')).toBe('Work');
    expect(entryAbove([line(), group('Work')], 'line')).toBe(TOP_GROUP);
    expect(read(groups)).toBe('kortix Work: a - b c');
  });

  test('moves alone, between any two rows, and no Agent moves with it', () => {
    expect(read(move([line()], 'a', true))).toBe('kortix a - b c');
    expect(read(move([line()], 'kortix', false))).toBe('- kortix a b c');
    const groups = [line('line', ['a']), group('Work', ['b'])];
    expect(read(groups)).toBe('kortix - a Work: b * c');
    expect(read(move(groups, 'a', true))).toBe('kortix a - Work: b * c');
    expect(read(move(groups, 'b', true))).toBe('kortix a Work: b - c');
    // And back up: "Other agents" has its heading again.
    expect(read(move(move(groups, 'b', true), 'Work', false))).toBe('kortix a - Work: b * c');
  });

  test('never goes into "Other agents", and its steps stop there', () => {
    const groups = [line(), group('Work', ['a'])];
    const placed = placeAgents(bots, groups, []);
    expect(lineStep(groups, placed, 'line', true)).toBe('Work');
    expect(lineStep(groups, placed, 'line', false)).toBe('kortix');
    const last = move(groups, 'b', true);
    expect(read(last)).toBe('kortix Work: a - b c');
    expect(lineStep(last, placeAgents(bots, last, []), 'line', true)).toBeNull();
  });

  test('removed, every Agent stays in its place; the last heading gone leaves one plain list', () => {
    const groups = [group('Work', ['a']), line('line', ['b']), group('Home', ['c'])];
    expect(read(removeLine(groups, placeAgents(bots, groups, []), 'line'))).toBe('kortix Work: a b Home: c *');
    expect(removeLine([line()], placeAgents(bots, [line()], []), 'line')).toEqual([]);
    expect(removeSection(fileAgent([group('Work')], 'a', TOP_GROUP), 'Work')).toEqual([]);
  });

  test('a move keeps pins as pins, hidden Agents in their section, and opens a folded section it adds to', () => {
    const pinned = move([line()], 'a', true, ['c']);
    expect(read(pinned, ['c'])).toBe('kortix a c - b');
    expect(read(pinned)).toBe('kortix a - b c');
    const groups = [{ ...group('Work', ['a', 'gone']), folded: true }, line('line', ['b']), group('Home', ['c'])];
    const moved = move(groups, 'Work', false);
    expect(moved.find((entry) => entry.id === 'Work')).toEqual({ ...group('Work', ['a', 'gone', 'b']), folded: false });
    expect(read(moved)).toBe('kortix - Work: a b Home: c *');
  });
});
