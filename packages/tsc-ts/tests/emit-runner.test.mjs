// The emit corpus runner classifies a unit by the deadline versus the exit signal: a compiler the
// deadline killed is a timeout, one that died on a signal of its own is a crash.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareUnitAlone } from './emit-cases.mjs';
import { tempDir } from './temp.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
const tsgo = join(root, 'packages/tsgo/dist/tsgo');
const skip = !existsSync(tsgo) && 'needs packages/tsgo/dist/tsgo';

test('a compiler killed by its own signal is a crash, not a timeout', { skip }, async () => {
  const dir = tempDir('tsc-ts-emit-crash-');
  const file = join(dir, 'a.ts');
  writeFileSync(file, 'export const x = 1;\n');
  const crashScript = join(tempDir('tsc-ts-emit-crash-script-'), 'crash.mjs');
  writeFileSync(crashScript, 'process.kill(process.pid, "SIGSEGV");\n');
  const crashing = [process.execPath, crashScript];
  assert.equal(await compareUnitAlone(crashing, dirname(file), [file], [], 30_000), 'crash');
});
