// The shared stable merge sort, and the lists the compiler sorts with it: reparsed JSDoc clones,
// extended config paths and a file's unresolved reference diagnostics.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tempDir } from './temp.mjs';
import { tscTs, tscTsMissing } from './toolchain.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const bundledLibs = join(resolve(here, '../../..'), 'upstream/TypeScript/tsc/internal/bundled/libs');
const dist = resolve(here, '../dist/tsc-ts/src');
const skip = !existsSync(dist) && 'run npm run build';
const load = (path) => import(pathToFileURL(resolve(dist, path)).href);

test('sortStable is stable and matches Array.prototype.sort', { skip }, async () => {
  const { sortStable } = await load('compiler/sort.js');
  const { compareCodePoints } = await load('compiler/diagnostics.js');
  const { compareStringsCaseInsensitive } = await load('compiler/path.js');
  const { compareNodePositions } = await load('compiler/ast-utilities.js');
  let seed = 0x5eed;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  const alphabet = '/abAB.-012';
  const strings = [];
  for (let i = 0; i < 5_000; i++) {
    let text = '/workspace';
    for (let n = 1 + (next() % 10); n > 0; n--) text += alphabet[next() % alphabet.length];
    strings.push(text);
  }
  for (const compare of [compareCodePoints, compareStringsCaseInsensitive]) {
    const expected = [...strings].sort(compare);
    const actual = [...strings];
    sortStable(actual, compare);
    assert.deepEqual(actual, expected);
  }
  // Two ascending runs in reverse order, the shape nested JSDoc declarations leave behind.
  const nodes = [];
  for (let i = 1_000; i < 2_000; i++) nodes.push({ pos: i * 2, end: i * 2 + 1 });
  for (let i = 0; i < 1_000; i++) nodes.push({ pos: i * 2, end: i * 2 + 1 });
  const expected = [...nodes].sort(compareNodePositions);
  sortStable(nodes, compareNodePositions);
  assert.deepEqual(nodes, expected);
});

test('sortStable sorts large inverted runs quickly', { skip }, async () => {
  const { sortStable } = await load('compiler/sort.js');
  const { compareNodePositions } = await load('compiler/ast-utilities.js');
  const half = 100_000;
  const nodes = [];
  for (let i = 0; i < half; i++) nodes.push({ pos: (half + i) * 2, end: (half + i) * 2 + 1 });
  for (let i = 0; i < half; i++) nodes.push({ pos: i * 2, end: i * 2 + 1 });
  const start = performance.now();
  sortStable(nodes, compareNodePositions);
  const elapsed = performance.now() - start;
  for (let i = 1; i < nodes.length; i++) {
    assert.ok(compareNodePositions(nodes[i - 1], nodes[i]) <= 0, `out of order at ${i}`);
  }
  // An insertion sort of these two runs shifts them against each other for billions of steps.
  assert.ok(elapsed < 5_000, `sorting ${nodes.length} nodes took ${elapsed.toFixed(0)}ms`);
});

test('a JavaScript file with large JSDoc import groups sorts its reparsed clones', { skip }, async () => {
  const { parseSourceFile } = await load('compiler/parser.js');
  const { compareNodePositions } = await load('compiler/ast-utilities.js');
  const imports = 4_000;
  const lines = ['/**'];
  for (let i = 0; i < imports; i++) lines.push(` * @import { T${i} } from "./m${i}.js"`);
  lines.push(' */', 'function f() {', '  /**');
  for (let i = 0; i < imports; i++) lines.push(`   * @import { S${i} } from "./s${i}.js"`);
  lines.push('   */', '  const x = 1;', '  return x;', '}');
  const text = lines.join('\n') + '\n';
  const start = performance.now();
  const file = parseSourceFile('/a.js', text);
  const elapsed = performance.now() - start;
  assert.equal(file.reparsedClones.length, 4 * imports);
  for (let i = 1; i < file.reparsedClones.length; i++) {
    assert.ok(compareNodePositions(file.reparsedClones[i - 1], file.reparsedClones[i]) <= 0, `out of order at ${i}`);
  }
  assert.ok(elapsed < 5_000, `parsing ${imports * 2} imports took ${elapsed.toFixed(0)}ms`);
});

test('a reverse-ordered extends array is sorted in time', { skip }, async () => {
  const { ConfigParser } = await load('compiler/tsconfig.js');
  const { CachedFileSystem } = await load('compiler/file-system.js');
  const { SystemFileSystem } = await load('compiler/tsc-cli.js');
  const { createNodeSystem } = await load('drivers/node-system.js');
  const { compareCodePoints } = await load('compiler/diagnostics.js');
  const { resolvePath } = await load('compiler/path.js');
  const count = 10_000;
  const dir = tempDir('tsc-ts-sort-extends-');
  const names = [];
  for (let i = count - 1; i >= 0; i--) names.push(`./missing/${String(i).padStart(7, '0')}.json`);
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { types: [] }, extends: names, files: [] }),
  );
  const sys = createNodeSystem('', '');
  const parser = new ConfigParser(new CachedFileSystem(new SystemFileSystem(sys)), sys.currentDirectory);
  const errors = [];
  const start = performance.now();
  const config = parser.parseConfigFile(join(dir, 'tsconfig.json'), undefined, undefined, errors);
  const elapsed = performance.now() - start;
  const actual = config.configFile.extendedSourceFiles;
  assert.deepEqual(errors, []);
  assert.equal(actual.length, count);
  // The order the old Array.prototype.sort gave, over the same paths.
  assert.deepEqual(actual, names.map((name) => resolvePath(dir, name)).sort(compareCodePoints));
  assert.ok(elapsed < 5_000, `sorting ${count} extended paths took ${elapsed.toFixed(0)}ms`);
});

test(
  'grouped unresolved lib and types references are sorted in time',
  { skip: skip || tscTsMissing, timeout: 60_000 },
  () => {
    const count = 25_000;
    const dir = tempDir('tsc-ts-sort-references-');
    const lines = [];
    // The loader collects the lib references in reverse source order, then the types references.
    for (let i = count - 1; i >= 0; i--) lines.push(`/// <reference lib="lib${i}" />`);
    for (let i = count - 1; i >= 0; i--) lines.push(`/// <reference types="missing${i}" />`);
    writeFileSync(join(dir, 'a.ts'), lines.join('\n') + '\nexport const a: number = 1;\n');
    writeFileSync(
      join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { noEmit: true, types: [], target: 'ES2022', lib: ['ES2022'] },
        files: ['a.ts'],
      }),
    );
    const start = performance.now();
    const result = spawnSync(tscTs[0], [...tscTs.slice(1), '-p', '.'], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? '', TSC_TS_LIB_DIR: bundledLibs, NO_COLOR: '1', TSC_TS_CACHE: '0' },
      encoding: 'utf8',
      maxBuffer: 512 * 1024 * 1024,
    });
    const elapsed = performance.now() - start;
    const output = result.stdout + result.stderr;
    const linesAt = [...output.matchAll(/^a\.ts\((\d+),/gm)].map((match) => Number(match[1]));
    assert.equal(result.status, 2);
    assert.equal(linesAt.length, 2 * count);
    for (let i = 1; i < linesAt.length; i++) assert.ok(linesAt[i - 1] <= linesAt[i], `out of order at ${i}`);
    assert.ok(elapsed < 5_000, `reporting ${2 * count} references took ${elapsed.toFixed(0)}ms`);
  },
);
