// `(super.m)?.()` in a static initializer keeps its optional chain: the downlevel super-call rewrite
// only applies to a plain super property, so a missing `m` yields undefined instead of throwing
// (microsoft/TypeScript#65602).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareEmits } from './emit-cases.mjs';
import { tempDir } from './temp.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
const tsgo = join(root, 'packages/tsgo/dist/tsgo');
const skip = !existsSync(tsgo) && 'needs packages/tsgo/dist/tsgo';

test('an optional super call stays optional in a static initializer', { skip }, async () => {
  const dir = tempDir('tsc-ts-optional-super-');
  const file = join(dir, 'a.ts');
  writeFileSync(file, ['class B {}', 'class C extends B {', '  static { (super["m"])?.(); }', '}', ''].join('\n'));
  const result = await compareEmits(
    [process.execPath, '--stack-size=16000', join(here, '../dist/tsc-ts/src/main.js')],
    dir,
    [file],
    ['--target', 'es2015'],
    1,
  );
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.crashes, []);
});
