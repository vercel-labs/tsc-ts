// Compiles small projects with --singleThreaded, where the non-deferred path loads default
// libraries lazily, through tsgo and tsc-ts and compares output and emitted declarations. A global
// script can observe the global object's full shape through `this` without naming a DOM member
// (`var g = this; type K = keyof typeof g`), so it must parse dom eagerly like tsgo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './temp.mjs';
import { tscTs, tscTsMissing } from './toolchain.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
const tsgo = join(root, 'packages/tsgo/dist/tsgo');
const bundledLibs = join(root, 'upstream/TypeScript/tsc/internal/bundled/libs');
const skip = (!existsSync(tsgo) && 'needs packages/tsgo/dist/tsgo') || tscTsMissing;

const projects = [
  [
    'global script reading the global object through this',
    'var g = this;\ntype K = keyof typeof g;\nvar k: K = "docu\\x6dent";\n',
  ],
  ['global script without this', 'var n: number = 1;\n'],
  ['module without DOM use', 'export const n: number = 1;\n'],
  ['module using DOM', 'const el = document.getElementById("x");\nexport { el };\n'],
];

function emitted(dir, folder) {
  const out = new Map();
  const base = join(dir, folder);
  const walk = (path) => {
    for (const name of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, name.name);
      if (name.isDirectory()) walk(child);
      else out.set(child.slice(base.length + 1), readFileSync(child, 'utf8'));
    }
  };
  if (existsSync(base)) walk(base);
  return out;
}

function run(command, dir, extra) {
  return spawnSync(command[0], [...command.slice(1), ...extra], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, TSC_TS_LIB_DIR: bundledLibs, TSC_TS_AUTO: 'static', TSC_TS_CACHE: '0' },
  });
}

test('single-threaded startup loads libraries as tsgo does', { skip }, () => {
  for (const [name, source] of projects) {
    const dir = tempDir('tsc-ts-serial-lazy-');
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'main.ts'), source);
    writeFileSync(
      join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { declaration: true, emitDeclarationOnly: true, types: [] },
        include: ['src'],
      }),
    );
    const ours = run(tscTs, dir, ['-p', '.', '--singleThreaded', '--pretty', 'false', '--outDir', 'out-ours']);
    const reference = run([tsgo], dir, ['-p', '.', '--pretty', 'false', '--outDir', 'out-tsgo']);
    assert.equal(ours.status, reference.status, `${name}: exit status`);
    assert.equal(ours.stdout, reference.stdout, `${name}: stdout`);
    assert.equal(ours.stderr, reference.stderr, `${name}: stderr`);
    assert.deepEqual(emitted(dir, 'out-ours'), emitted(dir, 'out-tsgo'), `${name}: emitted files`);
  }
});
