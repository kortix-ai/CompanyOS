import { describe, expect, test } from 'bun:test';
import { reservedDriveName } from './reserved-names';

/**
 * Decision AD30: a Drive top-level name that stands for `/Agents`, `/Skills`
 * or `/Config` is reserved while `path_access` is on. Each probe is written
 * with escapes, so the invisible and lookalike characters stay readable.
 */
describe('reservedDriveName: the names the config tree takes, in any spelling', () => {
  test('case, spaces and punctuation, as a session mount name folds them (folderMountName)', () => {
    for (const path of ['/Agents', '/agents', '/AGENTS', '/Agents ', '/ Agents', '/Agents.', '/agents_', '/-config-', '/Skills!', '/skills/notes.md', '/Config/a/b.md']) {
      expect([path, reservedDriveName(path)]).toEqual([path, `/${path.split('/').filter(Boolean)[0]}`]);
    }
  });

  test('fullwidth and other compatibility forms (NFKD)', () => {
    for (const path of ['/Ａgents', '/Ｃｏｎｆｉｇ', '/Ⓢkills']) {
      expect([path, reservedDriveName(path)]).toEqual([path, path]);
    }
  });

  test('invisible characters around or inside the name (default-ignorable code points)', () => {
    for (const path of ['/Agents​', '/Age​nts', '/Con­fig', '/﻿Skills', '/Ski‍lls', '/Agents️', '/Con⁠fig']) {
      expect([path, reservedDriveName(path)]).toEqual([path, path]);
    }
  });

  test('letters that look like Latin ones (Cyrillic, Greek), and 1, I, l and 0 for one another', () => {
    for (const path of ['/Аgents', '/Ѕkills', '/Сonfig', '/cоnfig', '/ΑGENTS', '/AGEΝTS', '/sкills', '/Skiіls', '/SkiIls', '/Skil1s', '/c0nfig', '/аgеnts']) {
      expect([path, reservedDriveName(path)]).toEqual([path, path]);
    }
  });

  test('every other name is free', () => {
    for (const path of ['/', '', '/team', '/Agents Archive', '/agentsx', '/my-skills', '/configs', '/Configuration', '/skill', '/agent', '/Users/agents', '/team/Agents']) {
      expect([path, reservedDriveName(path)]).toEqual([path, null]);
    }
  });
});
