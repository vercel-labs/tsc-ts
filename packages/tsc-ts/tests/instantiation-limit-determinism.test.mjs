// An instantiation limit (TS5115 here) is reported from the checker's state, so with the shared queue it
// follows the order the checkers took the files in. A run that reports one checks the program again on the
// fixed ranges, whose output is a function of the program: repeated runs print that output, including both
// files when two files reach the limit independently under the same type name.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { tempDir } from './temp.mjs';
import { tscTs, tscTsMissing, typescriptLib } from './toolchain.mjs';

const circular = `interface Internals {
  output: unknown;
  input: unknown;
  optin?: "optional" | "defaulted" | undefined;
}
interface SomeType {
  _zod: Internals;
}
interface Type<out O = unknown> extends Internals {
  output: O;
}
type Output<T extends SomeType> = T extends any ? T["_zod"]["output"] : never;
interface UnionInternals<T extends readonly SomeType[]> extends Internals {
  output: Output<T[number]>;
  optin: T[number]["_zod"]["optin"] extends "optional" | "defaulted" ? "optional" | "defaulted" : undefined;
}
interface ArrayInternals<T extends SomeType> extends Type<T["_zod"]["output"][]> {}
interface Union<T extends readonly SomeType[]> {
  _zod: UnionInternals<T>;
}
interface Arr<T extends SomeType> {
  _zod: ArrayInternals<T>;
}
type S = Union<[Arr<S>]>;
export const v = null as unknown as S;
`;

/** Two files that each reach the limit on their own `S`, under the same type name, and pads to fill the schedule. */
function project() {
  const dir = tempDir('tsc-ts-instantiation-limit-');
  const files = [];
  for (const name of ['a', 'b']) {
    writeFileSync(join(dir, `${name}.ts`), circular);
    files.push(`${name}.ts`);
  }
  for (let k = 0; k < 40; k++) {
    writeFileSync(
      join(dir, `pad${k}.ts`),
      `export const n${k}: number = ${k} * 2;\nexport type T${k} = string | number;\n`,
    );
    files.push(`pad${k}.ts`);
  }
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], skipLibCheck: true }, files }) + '\n',
  );
  return dir;
}

function run(dir, checkers, env) {
  return spawnSync(
    tscTs[0],
    [
      ...tscTs.slice(1),
      '-p',
      '.',
      '--noEmit',
      '--incremental',
      'false',
      '--checkers',
      String(checkers),
      '--pretty',
      'false',
    ],
    {
      cwd: dir,
      encoding: 'utf8',
      timeout: 600_000,
      env: { ...process.env, TSC_TS_LIB_DIR: typescriptLib, TSC_TS_CACHE: '0', ...env },
    },
  );
}

test(
  "repeated shared-queue runs print the fixed ranges' instantiation limits, both same-named failures included",
  {
    skip: tscTsMissing,
  },
  () => {
    const dir = project();
    const fixed = run(dir, 4, { TSC_TS_CHECK_DYNAMIC: '0' });
    assert.equal(fixed.status, 2, fixed.stderr);
    assert.equal((fixed.stdout.match(/error TS5115/g) ?? []).length, 2, fixed.stdout);
    assert.match(fixed.stdout, /a\.ts\(\d+,\d+\): error TS5115/);
    assert.match(fixed.stdout, /b\.ts\(\d+,\d+\): error TS5115/);
    for (const checkers of [4, 16]) {
      for (let k = 0; k < 4; k++) {
        const dynamic = run(dir, checkers, {});
        assert.equal(dynamic.status, 2, dynamic.stderr);
        assert.equal(dynamic.stdout, fixed.stdout, `--checkers ${checkers}, run ${k}`);
      }
    }
    // The queue's round reported a limit, so the run checked the program again on the fixed ranges.
    const traced = run(dir, 4, { TSC_TS_CHECKERS_TRACE: '1' });
    assert.match(traced.stderr, /an instantiation limit hit: checking on the fixed ranges/);
  },
);

/** A shared recursive alias whose expansion reaches the limit at a use site, where `@ts-ignore` suppresses
 * the diagnostic. The hit still returns the error type into the checker's caches, so it decides what later
 * files report even when nothing is printed. */
const shared = `interface Internals {
  output: unknown;
  input: unknown;
}
interface SomeType {
  _zod: Internals;
}
interface Type<out O = unknown> extends Internals {
  output: O;
}
type Output<T extends SomeType> = T extends any ? T["_zod"]["output"] : never;
interface UnionInternals<T extends readonly SomeType[]> extends Internals {
  output: Output<T[number]>;
}
interface ArrayInternals<T extends SomeType> extends Type<T["_zod"]["output"][]> {}
interface Union<T extends readonly SomeType[]> {
  _zod: UnionInternals<T>;
}
interface Arr<T extends SomeType> {
  _zod: ArrayInternals<T>;
}
export type S = Union<[Arr<S>]>;
`;

function suppressedProject() {
  const dir = tempDir('tsc-ts-instantiation-limit-suppressed-');
  const files = ['lib.d.ts', 'a.ts', 'b.ts'];
  writeFileSync(join(dir, 'lib.d.ts'), shared);
  for (const name of ['a', 'b'])
    writeFileSync(
      join(dir, `${name}.ts`),
      `import { S } from './lib';\n// @ts-ignore\nexport const v${name} = null as unknown as S['_zod']['output'];\n`,
    );
  for (let k = 0; k < 40; k++) {
    writeFileSync(join(dir, `pad${k}.ts`), `export const n${k}: number = ${k} * 2;\n`);
    files.push(`pad${k}.ts`);
  }
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], skipLibCheck: true }, files }) + '\n',
  );
  return dir;
}

test('a suppressed limit hit still checks the program again on the fixed ranges', { skip: tscTsMissing }, () => {
  const dir = suppressedProject();
  const fixed = run(dir, 4, { TSC_TS_CHECK_DYNAMIC: '0' });
  assert.equal(fixed.status, 0, fixed.stderr);
  assert.equal(fixed.stdout, '');
  // No diagnostic is printed, yet the hit primed the checkers' caches: the run takes the fixed ranges.
  const traced = run(dir, 4, { TSC_TS_CHECKERS_TRACE: '1' });
  assert.equal(traced.stdout, fixed.stdout);
  assert.match(traced.stderr, /an instantiation limit hit: checking on the fixed ranges/);
  for (const checkers of [4, 16]) {
    for (let k = 0; k < 3; k++) assert.equal(run(dir, checkers, {}).stdout, fixed.stdout, `--checkers ${checkers}`);
  }
});
