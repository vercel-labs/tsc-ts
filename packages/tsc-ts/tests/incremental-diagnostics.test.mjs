// --diagnostics and --extendedDiagnostics report the Check time of an incremental rebuild, whether the
// affected files are checked on this thread or on checker threads: the threads' check is part of the time.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { tempDir } from './temp.mjs';
import { tscTs, tscTsMissing } from './toolchain.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const bundledLibs = join(resolve(here, '../../..'), 'upstream/TypeScript/tsc/internal/bundled/libs');
const native = tscTs.length === 1;

/** A project of `count` files with enough declarations for a measurable rebuild check. */
function project() {
  const count = 12;
  const declarations = 300;
  const dir = tempDir('tsc-ts-incremental-diagnostics-');
  const files = [];
  for (let f = 0; f < count; f++) {
    let text =
      "type List<N extends number, A extends unknown[] = []> = A['length'] extends N ? A : List<N, [...A, { v: A['length'] }]>;\n" +
      'type L = List<250>;\n' +
      'export declare const l: L;\n';
    for (let i = 0; i < declarations; i++) {
      text += `export const v${f}_${i}: { a: ${i}; b: 'x${f}_${i}' } = { a: ${i}, b: 'x${f}_${i}' };\n`;
      text += `export function f${f}_${i}(x: number): number { return x + ${i}; }\n`;
    }
    writeFileSync(join(dir, `f${f}.ts`), text);
    files.push(`f${f}.ts`);
  }
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { strict: true, noEmit: true, types: [], incremental: true, target: 'ES2022', lib: ['ES2022'] },
      files,
    }),
  );
  return dir;
}

function run(dir, args, env = {}) {
  const result = spawnSync(tscTs[0], [...tscTs.slice(1), '-p', '.', ...args], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? '', TSC_TS_LIB_DIR: bundledLibs, NO_COLOR: '1', TSC_TS_CACHE: '0', ...env },
    encoding: 'utf8',
  });
  return { output: result.stdout + result.stderr, status: result.status };
}

/** The Check time `--extendedDiagnostics` printed, in milliseconds, or undefined when it printed no line. */
function checkMs(output) {
  const line = /^Check time:\s+([\d.]+)s$/m.exec(output);
  return line === null ? undefined : Number(line[1]) * 1000;
}

test(
  'an incremental rebuild reports the checker threads in its Check time',
  { skip: tscTsMissing || (!native && 'needs a native build (TSC_TS_BIN)'), timeout: 180_000 },
  () => {
    const dir = project();
    const first = run(dir, ['--checkers', '1']);
    assert.equal(first.status, 0, first.output);

    // The same edit twice, so both rebuilds check the same files for the same work: once on this
    // thread and once on checker threads.
    const times = [];
    for (const [tag, checkers] of [
      ['one', '1'],
      ['two', '2'],
    ]) {
      for (let f = 0; f < 6; f++) {
        appendFileSync(join(dir, `f${f}.ts`), `export const ${tag}_${f}: number = ${f};\n`);
      }
      const traced = checkers === '2' ? { TSC_TS_CHECKERS_TRACE: '1' } : {};
      const { output, status } = run(dir, ['--checkers', checkers, '--extendedDiagnostics'], traced);
      assert.equal(status, 0, output);
      if (checkers === '2') assert.match(output, /checkers: thread \d+ checked \d+ files and \d+ ranges/, output);
      const time = checkMs(output);
      assert.notEqual(time, undefined, `rebuild with ${checkers} checker(s) printed no Check time:\n${output}`);
      times.push(time);
    }
    const [serial, parallel] = times;
    // The checker threads' wall time is part of the rebuild's Check time: dropping it leaves the small
    // time spent taking their cached diagnostics, far below the serial check of the same files.
    assert.ok(serial > 0, 'the serial rebuild reported no check time');
    assert.ok(parallel >= serial * 0.2, `parallel Check time ${parallel}ms, serial ${serial}ms`);
  },
);
