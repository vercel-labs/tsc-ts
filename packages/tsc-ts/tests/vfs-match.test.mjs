// The base paths of `include` specs: ordering and the cost of sorting a long list.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dist = resolve(dirname(fileURLToPath(import.meta.url)), '../dist/tsc-ts/src');
const skip = !existsSync(dist) && 'run npm run build';
const load = (path) => import(pathToFileURL(resolve(dist, path)).href);

test('base paths keep the order Array.prototype.sort gave them', { skip }, async () => {
  const { sortBasePaths } = await load('compiler/vfs-match.js');
  const { compareCodePoints } = await load('compiler/diagnostics.js');
  const { compareStringsCaseInsensitive } = await load('compiler/path.js');
  // A deterministic mix of prefixes, case variants and duplicates.
  let seed = 0x2f6e2b1;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  const alphabet = 'aAbB/.-012Z';
  const generated = [];
  for (let i = 0; i < 2_000; i++) {
    let path = '/workspace';
    for (let n = 1 + (next() % 8); n > 0; n--) path += alphabet[next() % alphabet.length];
    generated.push(path);
  }
  const lists = [
    [],
    ['/workspace/src'],
    // Prefix-related paths, duplicates, and a path that is spelled with the other case's prefix.
    [
      '/workspace/src',
      '/workspace/test',
      '/workspace/src/deep',
      '/workspace/src-utils',
      '/workspace/shared',
      '/workspace/src',
      '/workspace/Src',
    ],
    ['/a', '/a/b', '/ab', '/a-b', '/a/b/c', '/A', '/A/b'],
    generated,
  ];
  for (const [caseSensitive, compare] of [
    [true, compareCodePoints],
    [false, compareStringsCaseInsensitive],
  ]) {
    for (const list of lists) {
      const expected = [...list].sort(compare);
      const actual = [...list];
      sortBasePaths(actual, caseSensitive);
      assert.deepEqual(actual, expected, `caseSensitive=${caseSensitive}: ${JSON.stringify(list)}`);
    }
  }
});

test('a long include list in reverse order is read quickly', { skip }, async () => {
  const { readDirectory, unlimitedDepth } = await load('compiler/vfs-match.js');
  const { DirectoryEntries } = await load('compiler/file-system.js');
  const count = 100_000;
  const includes = [];
  for (let i = count - 1; i >= 0; i--) includes.push('src' + String(i).padStart(6, '0') + '/**/*.ts');
  const fs = {
    useCaseSensitiveFileNames: true,
    realpath: (path) => path,
    getAccessibleEntries: () => new DirectoryEntries([], [], undefined),
  };
  const start = performance.now();
  const files = readDirectory(fs, '/app', '/app', ['.ts'], [], includes, unlimitedDepth);
  const elapsed = performance.now() - start;

  assert.equal(files.length, 0);
  // A quadratic sort of these base paths runs for minutes before the first directory is read; this
  // stays far below even a slow machine's share.
  assert.ok(elapsed < 10_000, `reading ${count} includes took ${elapsed.toFixed(0)}ms`);
});

test('the include walk visits base paths in sorted order', { skip }, async () => {
  const { readDirectory, unlimitedDepth } = await load('compiler/vfs-match.js');
  const { DirectoryEntries } = await load('compiler/file-system.js');
  const visits = [];
  const fs = {
    useCaseSensitiveFileNames: true,
    realpath: (path) => path,
    getAccessibleEntries: () => new DirectoryEntries(['index.ts'], [], undefined),
  };
  readDirectory(
    fs,
    '/workspace/app',
    '/workspace/app',
    ['.ts'],
    [],
    ['../zeta/**/*.ts', '../Middle/**/*.ts', '../alpha/**/*.ts', '../alpha/nested/**/*.ts'],
    unlimitedDepth,
    (file) => visits.push(file),
  );
  // `alpha/nested` is inside `alpha`, which sorts first and is walked once for both.
  assert.deepEqual(visits, ['/workspace/Middle/index.ts', '/workspace/alpha/index.ts', '/workspace/zeta/index.ts']);
});
