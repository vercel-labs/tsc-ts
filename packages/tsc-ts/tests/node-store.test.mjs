// DESIGN 2b, step 1: the node store mirrors the base fields of every node and a verifying run compares every read
// with the class field (`TSC_TS_NODE_STORE`). These tests run a project under the store and check that nothing
// diverges, and that a divergence is reported.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileSources, tempDir } from './temp.mjs';
import { tscTs, tscTsMissing } from './toolchain.mjs';

process.env.TSC_TS_NODE_STORE = '1';
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
const libs = join(root, 'upstream/TypeScript/tsc/internal/bundled/libs');
const project = join(root, 'packages/tsc-ts/tests/fixtures/tsc-project');

const out = compileSources('tsc-ts-node-store-', ['main.ts']);
const load = (path) => import(pathToFileURL(join(out, path)).href);

const run = (env, args) => {
  const cwd = tempDir('tsc-ts-node-store-');
  cpSync(project, cwd, { recursive: true });
  const result = spawnSync(tscTs[0], [...tscTs.slice(1), ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, TSC_TS_LIB_DIR: libs, ...env },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
};

test(
  'a project checked with the node store verifies every read against the class fields',
  { skip: tscTsMissing, timeout: 600_000 },
  () => {
    const off = run({ TSC_TS_NODE_STORE: '' }, ['-p', '.', '--noEmit']);
    const on = run({ TSC_TS_NODE_STORE: '1' }, ['-p', '.', '--noEmit']);
    assert.equal(on.status, off.status);
    assert.equal(on.stdout, off.stdout);
    const summary = /node-store: (\d+) nodes mirrored, (\d+) reads compared, (\d+) mismatches/.exec(on.stderr);
    assert.ok(summary, on.stderr);
    assert.equal(Number(summary[3]), 0, on.stderr);
    assert.ok(Number(summary[1]) > 1000, `only ${summary[1]} nodes mirrored`);
    assert.ok(Number(summary[2]) > 1000, `only ${summary[2]} reads compared`);
    assert.doesNotMatch(on.stderr, /node-store: mismatch/);
  },
);

test('the store reports a read that differs from its class field', async () => {
  const { nodeStore, kindOf } = await load('compiler/node-store.js');
  const before = nodeStore.mismatches;
  // Node 999 was never mirrored: the store holds 0 and the node says 5.
  assert.equal(kindOf({ id: 999, kind: 5 }), 0);
  assert.equal(nodeStore.mismatches, before + 1);
});
