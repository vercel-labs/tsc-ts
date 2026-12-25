// The serial lazy-library pre-scan reads the root files' text before the program validates them, so a
// root that names a device or a FIFO made the compiler read forever. A root the loader's own rules
// reject is now left to program construction, which reports it without reading it, and the run
// finishes with the same diagnostics as a run with the scan turned off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './temp.mjs';
import { tscTs, tscTsMissing } from './toolchain.mjs';

const posix = process.platform !== 'win32';
const noDevice = !existsSync('/dev/zero');

/** A project whose `files` are `files`, with one ordinary root next to them. */
function project(files) {
  const dir = tempDir('tsc-ts-prescan-roots-');
  writeFileSync(join(dir, 'main.ts'), 'export const n: number = 1;\n');
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { noEmit: true, noLib: true, types: [] }, files }),
  );
  return dir;
}

/** Runs tsc-ts on the project in `dir`; `env` sets TSC_TS_LAZY_LIBS to compare with the scan off. */
function run(dir, env = {}) {
  return spawnSync(tscTs[0], [...tscTs.slice(1), '-p', '.', '--singleThreaded', '--pretty', 'false'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 20_000,
    env: { ...process.env, TSC_TS_AUTO: 'static', TSC_TS_CACHE: '0', ...env },
  });
}

/** Asserts that the scan's run finishes and reports root file `fileName` as the run without the scan does. */
function assertSameDiagnostics(dir, fileName) {
  const scanned = run(dir);
  const plain = run(dir, { TSC_TS_LAZY_LIBS: '0' });
  assert.equal(scanned.signal, null, `${fileName}: the run must not hang or run out of memory`);
  assert.equal(plain.signal, null, `${fileName}: the run without the scan must not hang`);
  assert.equal(scanned.status, plain.status, `${fileName}: exit status`);
  assert.equal(scanned.stdout, plain.stdout, `${fileName}: stdout`);
  assert.equal(scanned.stderr, plain.stderr, `${fileName}: stderr`);
  assert.ok((scanned.stdout + scanned.stderr).includes(fileName), `${fileName}: reported`);
}

test('a FIFO root is not read', { skip: tscTsMissing || (!posix && 'needs mkfifo'), timeout: 60_000 }, () => {
  const dir = project(['main.ts', 'pipe.ts']);
  const fifo = join(dir, 'pipe.ts');
  if (spawnSync('mkfifo', [fifo], { encoding: 'utf8' }).status !== 0) return; // A filesystem without FIFOs.
  assertSameDiagnostics(dir, fifo);
});

test('a link to a device root is not read', { skip: tscTsMissing || !posix || noDevice, timeout: 60_000 }, () => {
  const dir = project(['main.ts', 'zero.ts']);
  const link = join(dir, 'zero.ts');
  symlinkSync('/dev/zero', link);
  assertSameDiagnostics(dir, link);
});

test('a device root is not read', { skip: tscTsMissing || noDevice, timeout: 60_000 }, () => {
  assertSameDiagnostics(project(['main.ts', '/dev/zero']), '/dev/zero');
});
