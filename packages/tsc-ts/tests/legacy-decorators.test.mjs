// A legacy decorator on a class with a static private member is a grammar error (TS18036), whether the
// decorator is the first modifier or comes after others: the member check does not depend on where the
// modifier walk stopped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './temp.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
const tsgo = join(root, 'packages/tsgo/dist/tsgo');
const libs = join(root, 'upstream/TypeScript/tsc/internal/bundled/libs');
const main = join(here, '../dist/tsc-ts/src/main.js');
const skip = (!existsSync(tsgo) || !existsSync(libs)) && 'needs packages/tsgo/dist/tsgo and upstream libs';

function run(command, args, cwd, env) {
  return new Promise((done) =>
    execFile(command, args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8' }, (error, stdout, stderr) =>
      done({ status: error ? (typeof error.code === 'number' ? error.code : -1) : 0, stdout, stderr }),
    ),
  );
}

test('a legacy-decorated class with a static private member reports TS18036', { skip }, async () => {
  const dir = tempDir('tsc-ts-legacy-decorators-');
  const file = join(dir, 'a.ts');
  writeFileSync(file, ['function dec(target: any) {}', '@dec', 'class C {', '  static #x = 1;', '}', ''].join('\n'));
  const args = ['--noEmit', '--experimentalDecorators', file];
  const env = { TSC_TS_BUNDLED_LIBS: libs };
  const [expected, actual] = await Promise.all([
    run(tsgo, args, dir, env),
    run(process.execPath, ['--stack-size=16000', main, ...args], dir, env),
  ]);
  assert.equal(actual.stderr, expected.stderr);
  assert.equal(actual.stdout, expected.stdout);
  assert.equal(actual.status, expected.status);
  assert.match(actual.stdout, /TS18036/);
});
