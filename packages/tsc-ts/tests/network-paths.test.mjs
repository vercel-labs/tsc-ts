// Network paths are never accessed: a command-line root (a response file can carry one) must not
// reach SMB, which on Windows would authenticate to the host it names. The serial lazy-library
// pre-scan reads its roots through the system for the same reason, and a UNC root reports as a
// missing file instead of being probed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileSources, tempDir } from './temp.mjs';
import { tscTs, tscTsMissing } from './toolchain.mjs';

const out = compileSources('tsc-ts-network-paths-', ['drivers/node-system.ts']);
const { createNodeSystem } = await import(pathToFileURL(join(out, 'drivers/node-system.js')).href);

const uncRoot = '\\\\host\\share\\x.ts';

test('the system refuses network paths for reads and sizes', () => {
  const sys = createNodeSystem(process.cwd(), '');
  assert.equal(sys.readFile(uncRoot), undefined);
  assert.equal(sys.fileSize(uncRoot), undefined);
  const dir = tempDir('tsc-ts-network-paths-');
  const file = join(dir, 'a.ts');
  const text = 'export const a = 1;\n';
  writeFileSync(file, text);
  assert.equal(sys.readFile(file), text);
  assert.equal(sys.fileSize(file), Buffer.byteLength(text));
});

test('a UNC root is reported missing, not probed', { skip: tscTsMissing, timeout: 30_000 }, () => {
  const dir = tempDir('tsc-ts-unc-root-');
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { noEmit: true, noLib: true, types: [] }, files: [uncRoot] }),
  );
  const result = spawnSync(tscTs[0], [...tscTs.slice(1), '--singleThreaded', '-p', '.'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 20_000,
    env: { ...process.env, TSC_TS_AUTO: 'static', TSC_TS_CACHE: '0' },
  });
  assert.equal(result.signal, null, 'the run must not hang on the UNC root');
  assert.ok(result.status === 1 || result.status === 2, `exit status ${result.status}`);
  assert.match(result.stdout + result.stderr, /x\.ts/);
});
