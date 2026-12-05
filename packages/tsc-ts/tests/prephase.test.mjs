// TSC_TS_PREPHASE: which unchecked declaration files the pre-phase resolves (`prephaseSharedRoots`), and that the
// checkers run the pre-phase only where the main thread armed it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { compileSources, tempDir } from './temp.mjs';
import { tscTs, typescriptLib } from './toolchain.mjs';

const out = compileSources('tsc-ts-prephase-', ['main.ts']);
const { prephaseRootsFor, prephaseSharedRoots } = await import(
  pathToFileURL(join(out, 'compiler/parallel-check.js')).href
);

/** `count` checkers, each with the positions of `order` it took (`ranges`), and the files each checked file adds. */
function rangesOf(count) {
  const ranges = [];
  for (let c = 0; c < count; c++) ranges.push(c, c + 1);
  return ranges;
}

test('the checkers get roots only where the main thread armed the pass', () => {
  // Pinned sharing creates the sharing object even where the roots are below the threshold; the workers must
  // not start a pre-phase the main thread skipped.
  assert.deepEqual(prephaseRootsFor(false, [7, 9]), []);
  const roots = [7, 9];
  assert.equal(prephaseRootsFor(true, roots), roots);
});

test('a candidate two checkers import is a root', () => {
  const candidate = new Uint8Array(3);
  candidate[2] = 1;
  assert.deepEqual(prephaseSharedRoots([0, 1], [0, 1, 1, 2], 2, [[2], [2]], candidate), [2]);
});

test('a candidate one checker imports is not a root, however many of its files import it', () => {
  const candidate = new Uint8Array(3);
  candidate[2] = 1;
  assert.deepEqual(prephaseSharedRoots([0, 1], [0, 2, 2, 2], 2, [[2], [2], []], candidate), []);
});

test('checkers 32 apart are two checkers', () => {
  // The count passes 32 (`maxSharingCheckers` is 1023): a bit mask folds checkers `c` and `c + 32` into one bit.
  const count = 40;
  const order = [];
  for (let c = 0; c < count; c++) order.push(c);
  const edges = [];
  for (let c = 0; c < count; c++) edges.push(c === 0 || c === 32 ? [40] : []);
  const candidate = new Uint8Array(41);
  candidate[40] = 1;
  assert.deepEqual(prephaseSharedRoots(order, rangesOf(count), count, edges, candidate), [40]);
});

test('checkers 1 and 33 are two checkers', () => {
  const count = 40;
  const order = [];
  for (let c = 0; c < count; c++) order.push(c);
  const edges = [];
  for (let c = 0; c < count; c++) edges.push(c === 1 || c === 33 ? [40] : []);
  const candidate = new Uint8Array(41);
  candidate[40] = 1;
  assert.deepEqual(prephaseSharedRoots(order, rangesOf(count), count, edges, candidate), [40]);
});

/** A project whose checked files import `shared` and, when given, one pad file each. The declarations live in
 * node_modules and `skipLibCheck` leaves them unchecked, as a library's are: they are the pre-phase's candidates,
 * and their own text is what the caller controls. */
function project(sharedChars, padChars) {
  const dir = tempDir('tsc-ts-prephase-project-');
  const lib = join(dir, 'node_modules', 'lib');
  mkdirSync(lib, { recursive: true });
  const fill = (name, chars, exportLine) => {
    let text = exportLine;
    let i = 0;
    while (text.length < chars) text += `declare const pad${i++}: number;\n`;
    writeFileSync(join(lib, name), text);
  };
  fill('shared.d.ts', sharedChars, 'export declare const shared: number;\n');
  if (padChars > 0) fill('pad1.d.ts', padChars, 'export {};\n');
  if (padChars > 0) fill('pad2.d.ts', padChars, 'export {};\n');
  const files = [];
  for (const name of ['a', 'b', 'c', 'd']) {
    const pad = name === 'a' || name === 'b' ? 'pad1' : 'pad2';
    const source =
      `import 'lib/shared';\n` + (padChars > 0 ? `import 'lib/${pad}';\n` : '') + `export const ${name} = 1;\n`;
    writeFileSync(join(dir, `${name}.ts`), source);
    files.push(`${name}.ts`);
  }
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], skipLibCheck: true }, files }) + '\n',
  );
  return dir;
}

function run(dir, env) {
  const result = spawnSync(
    tscTs[0],
    [...tscTs.slice(1), '-p', '.', '--noEmit', '--checkers', '2', '--pretty', 'false'],
    {
      cwd: dir,
      encoding: 'utf8',
      timeout: 600_000,
      env: { ...process.env, TSC_TS_LIB_DIR: typescriptLib, TSC_TS_CACHE: '0', TSC_TS_CHECKERS_TRACE: '1', ...env },
    },
  );
  return result;
}

test(
  'a sharing run whose roots are below the threshold arms nothing in the checkers',
  { skip: tscTs.length !== 1 && 'needs a native build (TSC_TS_BIN)' },
  () => {
    // The scan runs (the declaration text is past the floor) and finds roots, but their own text is not past the
    // threshold, so the main thread skips the pre-phase; the checkers must not start it (with sharing pinned on the
    // sharing object exists either way).
    const dir = project(1000, 2_400_000);
    const result = run(dir, { TSC_TS_SHARE: '1' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /prephase: skipped, [1-9]\d* library roots/);
    assert.doesNotMatch(result.stderr, /prephase: thread /);
  },
);

test(
  'a run whose roots are past the threshold resolves them in the checkers before checking',
  { skip: tscTs.length !== 1 && 'needs a native build (TSC_TS_BIN)' },
  () => {
    // One root, 4.6M characters of its own, imported by checked files of both checkers: the pass arms and both
    // checkers resolve their slice.
    const dir = project(4_600_000, 0);
    const result = run(dir, {});
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /prephase: runs, [1-9]\d* library roots/);
    assert.match(result.stderr, /prephase: thread \d+ resolves [1-9]\d* roots/);
  },
);
