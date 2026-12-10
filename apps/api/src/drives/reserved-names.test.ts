import { describe, expect, test } from 'bun:test';
import { reservedDriveName } from './reserved-names';

/**
 * Decision AD30: a Drive top-level name a person could take for `/Agents`,
 * `/Skills` or `/Config` in a listing is reserved while `path_access` is on.
 * Each probe is written with escapes, so the invisible and lookalike
 * characters stay readable.
 */
const refused = (paths: string[]) => {
  for (const path of paths) expect([path, reservedDriveName(path)]).toEqual([path, `/${path.split('/').filter(Boolean)[0]}`]);
};

describe('reservedDriveName: the names a person could take for the config folders', () => {
  test('any case, whitespace at either end, punctuation and symbols at the end', () => {
    refused(['/Agents', '/agents', '/AGENTS', '/Agents ', '/ Agents', '/Agents.', '/Agents...', '/agents_', '/Skills!', '/config-', '/skills/notes.md', '/Config/a/b.md']);
  });

  test('fullwidth and other compatibility forms (NFKD)', () => {
    refused(['/Ａgents', '/Ｃｏｎｆｉｇ', '/Ⓢkills']);
  });

  test('invisible characters around or inside the name (default-ignorable code points)', () => {
    refused(['/Agents​', '/Age​nts', '/Con­fig', '/﻿Skills', '/Ski‍lls', '/Agents️', '/Con⁠fig']);
  });

  test('combining marks on a letter', () => {
    refused(['/Ag̣ents', '/Skílls', '/Config̈', '/ÀGENTS']);
  });

  test('letters that look like Latin ones: Cyrillic, Greek, small capitals, Cherokee; 1, I, l and 0', () => {
    refused(['/Аgents', '/Ѕkills', '/Сonfig', '/cоnfig', '/ΑGENTS', '/AGEΝTS', '/sкills', '/Skiіls', '/аgеnts']);
    refused(['/ᴀɢᴇɴᴛꜱ', '/ꜱᴋɪʟʟꜱ', '/ᴄᴏɴꜰɪɢ']);
    refused(['/Ꭺgents', '/ᎪᏀᎬɴᎢᏚ', '/Ꮥkills', '/Ꮯonfig']);
    refused(['/SkiIls', '/Skil1s', '/c0nfig']);
  });

  test('every other name is free: a leading dot or underscore keeps a name distinct', () => {
    for (const path of ['/', '', '/.config', '/_skills', '/.agents', '/__config', '/-config', '/team', '/Agents Archive', '/agentsx', '/my-skills', '/configs', '/Configuration', '/skill', '/agent', '/Age.nts', '/Users/agents', '/team/Agents']) {
      expect([path, reservedDriveName(path)]).toEqual([path, null]);
    }
  });
});
