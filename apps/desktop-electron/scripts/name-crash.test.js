const { expect, test } = require('bun:test');
const { Readable } = require('node:stream');
const { nameCrash } = require('./name-crash');

test('each address of a report gets the name of the function that holds it', async () => {
  const symbols = Readable.from([
    'MODULE mac arm64 ABC Electron Framework\n',
    'FUNC 1000 20 0 blink::Paint(int, bool)\n1000 20 7 1\n',
    'FUNC m 1020 10 0 v8::Fatal(char const*)\nPUBLIC 2000 0 other\n',
  ]);
  expect(
    await nameCrash(symbols, 'desktop renderer: crashed (exit 5), JS heap 5% full, at Electron Framework+101f < Electron Framework+1020 < ? < libc.so.6+9999'),
  ).toEqual(['Electron Framework+101f  blink::Paint(int, bool)', 'Electron Framework+1020  v8::Fatal(char const*)', 'libc.so.6+9999  ?']);
});
