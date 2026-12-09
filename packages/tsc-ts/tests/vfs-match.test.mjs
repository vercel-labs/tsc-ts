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

test('a long include list of distinct prefixes outside the root is read quickly', { skip }, async () => {
  const { readDirectory, unlimitedDepth } = await load('compiler/vfs-match.js');
  const { DirectoryEntries } = await load('compiler/file-system.js');
  const count = 100_000;
  const includes = [];
  for (let i = count - 1; i >= 0; i--) includes.push('/outside/src' + String(i).padStart(6, '0') + '/**/*.ts');
  const fs = {
    useCaseSensitiveFileNames: true,
    realpath: (path) => path,
    getAccessibleEntries: () => new DirectoryEntries([], [], undefined),
  };
  const start = performance.now();
  const files = readDirectory(fs, '/app', '/app', ['.ts'], [], includes, unlimitedDepth);
  const elapsed = performance.now() - start;

  assert.equal(files.length, 0);
  // A quadratic containment scan runs for minutes before the first directory is read; this stays far
  // below even a slow machine's share.
  assert.ok(elapsed < 10_000, `reading ${count} includes took ${elapsed.toFixed(0)}ms`);
});

test('the kept base paths match the old full scan on ordinary configs', { skip }, async () => {
  const { readDirectory, unlimitedDepth } = await load('compiler/vfs-match.js');
  const { DirectoryEntries } = await load('compiler/file-system.js');
  const { compareCodePoints } = await load('compiler/diagnostics.js');
  const { combinePaths, compareStringsCaseInsensitive, containsPath, normalizePath } = await load('compiler/path.js');
  // `includeBasePaths` are the specs without their wildcard tail, which is what `getIncludeBasePath`
  // keeps for these absolute specs.
  const cases = [
    { path: '/app', includes: ['/x/a/**/*.ts', '/x/a-b/**/*.ts', '/x/a/b/**/*.ts', '/x/z/**/*.ts'] },
    {
      path: '/workspace/app',
      includes: [
        '/workspace/Middle/**/*.ts',
        '/workspace/alpha/**/*.ts',
        '/workspace/alpha/nested/**/*.ts',
        '/workspace/zeta/**/*.ts',
      ],
    },
    { path: '/app', includes: ['/app/src/**/*.ts', '/app/src/deep/**/*.ts', '/app/test/**/*.ts'] },
    {
      path: '/workspace/app',
      includes: ['../zeta/**/*.ts', '../alpha/**/*.ts', '../alpha/nested/**/*.ts', '../Middle/**/*.ts'],
    },
    {
      path: '/workspace/app/',
      includes: ['../zeta/**/*.ts', '../alpha/**/*.ts', '../alpha/nested/**/*.ts'],
    },
    {
      caseSensitive: false,
      path: '/workspace/App',
      includes: ['/workspace/alpha/**/*.ts', '/workspace/alpha/nested/**/*.ts', '/workspace/Zeta/**/*.ts'],
    },
  ];
  for (const { caseSensitive = true, path, includes } of cases) {
    const compare = caseSensitive ? compareCodePoints : compareStringsCaseInsensitive;
    const includeBasePaths = includes.map((include) =>
      normalizePath(combinePaths(path, include.slice(0, include.indexOf('/**/*.ts')))),
    );
    const expected = [path];
    for (const includeBasePath of [...includeBasePaths].sort(compare)) {
      let contained = false;
      for (const basePath of expected) {
        if (containsPath(basePath, includeBasePath, caseSensitive, path)) {
          contained = true;
          break;
        }
      }
      if (!contained) expected.push(includeBasePath);
    }
    const visits = [];
    const fs = {
      useCaseSensitiveFileNames: caseSensitive,
      realpath: (fileName) => fileName,
      getAccessibleEntries: (directory) => {
        visits.push(directory);
        return new DirectoryEntries([], [], undefined);
      },
    };
    readDirectory(fs, path, path, ['.ts'], [], includes, unlimitedDepth);
    assert.deepEqual(visits, expected);
  }
});

test('a very deep literal include is kept in linear time', { skip }, async () => {
  const { readDirectory, unlimitedDepth } = await load('compiler/vfs-match.js');
  const { DirectoryEntries } = await load('compiler/file-system.js');
  const depth = 50_000;
  const deep = 'a/'.repeat(depth) + 'dir';
  const fs = {
    useCaseSensitiveFileNames: false,
    realpath: (path) => path,
    getAccessibleEntries: () => new DirectoryEntries([], [], undefined),
  };
  const start = performance.now();
  readDirectory(fs, '/app', '/app', ['.ts'], [], [deep], unlimitedDepth);
  const elapsed = performance.now() - start;
  // Walking ancestors with a string rebuilt per level costs the square of the depth; the components
  // walk stays linear.
  assert.ok(elapsed < 2_000, `a path ${depth} levels deep took ${elapsed.toFixed(0)}ms`);
});

test('a drive-relative base keeps the drive root separate', { skip }, async () => {
  const { readDirectory, unlimitedDepth } = await load('compiler/vfs-match.js');
  const { DirectoryEntries } = await load('compiler/file-system.js');
  const visited = [];
  const fs = {
    useCaseSensitiveFileNames: true,
    realpath: (path) => path,
    getAccessibleEntries: (path) => {
      visited.push(path);
      return path === 'C:/shared'
        ? new DirectoryEntries(['x.ts'], [], undefined)
        : new DirectoryEntries([], [], undefined);
    },
  };
  // `../**\/*.ts` has the drive-relative base `C:`, which does not contain the drive root `C:/`:
  // `C:/shared` must remain a base path and its files must be read.
  const files = readDirectory(fs, 'C:/app', 'C:/app', ['.ts'], [], ['../**/*.ts', '../shared/**/*.ts'], unlimitedDepth);
  assert.deepEqual(visited, ['C:/app', 'C:', 'C:/shared']);
  assert.deepEqual(files, ['C:/shared/x.ts']);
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
