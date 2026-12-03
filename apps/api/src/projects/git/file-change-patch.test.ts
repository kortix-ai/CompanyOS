/**
 * `fileChangePatch` prints what `git diff-tree -p` prints for the same change
 * (no renames, mode 100644). The expected text is git 2.x output for one
 * commit that adds, deletes, changes and empties files and changes a binary.
 */
import { describe, expect, test } from 'bun:test';
import { fileChangePatch } from './commits';

const text = (s: string) => new TextEncoder().encode(s);

describe('fileChangePatch', () => {
  test('matches git for an added, a deleted, a modified, an empty and a binary file, with numstat counts', () => {
    expect(fileChangePatch('add.txt', null, text('new\n'))).toEqual({
      status: 'added',
      additions: 1,
      deletions: 0,
      patch: 'diff --git a/add.txt b/add.txt\nnew file mode 100644\nindex 0000000..3e75765\n--- /dev/null\n+++ b/add.txt\n@@ -0,0 +1 @@\n+new\n',
    });
    expect(fileChangePatch('bin.dat', new Uint8Array([0, 1]), new Uint8Array([0, 2]))).toEqual({
      status: 'modified',
      additions: 0,
      deletions: 0,
      patch: 'diff --git a/bin.dat b/bin.dat\nindex bdc955b..8835708 100644\nBinary files a/bin.dat and b/bin.dat differ\n',
    });
    expect(fileChangePatch('del.txt', text('x'), null)).toEqual({
      status: 'deleted',
      additions: 0,
      deletions: 1,
      patch: 'diff --git a/del.txt b/del.txt\ndeleted file mode 100644\nindex c1b0730..0000000\n--- a/del.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n\\ No newline at end of file\n',
    });
    expect(fileChangePatch('empty.md', null, text(''))).toEqual({
      status: 'added',
      additions: 0,
      deletions: 0,
      patch: 'diff --git a/empty.md b/empty.md\nnew file mode 100644\nindex 0000000..e69de29\n',
    });
    expect(fileChangePatch('m.txt', text('a\nb\n'), text('a\nB\n'))).toEqual({
      status: 'modified',
      additions: 1,
      deletions: 1,
      patch: 'diff --git a/m.txt b/m.txt\nindex 422c2b7..55dce13 100644\n--- a/m.txt\n+++ b/m.txt\n@@ -1,2 +1,2 @@\n a\n-b\n+B\n',
    });
  });
});
