// The emit corpus runner exits nonzero when a unit crashes, not only when it differs or times out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './temp.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
const tsgo = join(root, 'packages/tsgo/dist/tsgo');
const skip = !existsSync(tsgo) && 'needs packages/tsgo/dist/tsgo';

test('the emit runner exits nonzero when a compiler crashes', { skip }, () => {
  const dir = tempDir('tsc-ts-emit-exit-');
  writeFileSync(join(dir, 'a.ts'), 'export const x = 1;\n');
  const crashScript = join(tempDir('tsc-ts-emit-exit-crash-'), 'crash.mjs');
  writeFileSync(crashScript, '#!/usr/bin/env node\nprocess.kill(process.pid, "SIGSEGV");\n', { mode: 0o755 });
  const result = spawnSync(
    process.execPath,
    [join(here, '../scripts/emit-corpus.mjs'), '--native', crashScript, '--sets', 'commonjs', dir],
    { encoding: 'utf8', timeout: 300_000 },
  );
  assert.match(result.stdout, /1 crashed/);
  assert.notEqual(result.status, 0, 'a crashing compiler must fail the run');
});
