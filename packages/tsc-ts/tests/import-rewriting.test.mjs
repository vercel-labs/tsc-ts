// With rewriteRelativeImportExtensions, disableDynamicImportExtensionRewriting leaves non-literal
// import()/require() arguments alone while literal ones are still rewritten, and without the disable
// both kinds go through the runtime helper. Everything is compared byte for byte with tsgo.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { tempDir } from './temp.mjs';
import { tscTs, tscTsMissing } from './toolchain.mjs';

const root = resolve(import.meta.dirname, '../../..');
const tsgo = join(root, 'packages/tsgo/dist/tsgo');
const bundledLibs = join(root, 'upstream/TypeScript/tsc/internal/bundled/libs');
const skip = (!existsSync(tsgo) && 'needs packages/tsgo/dist/tsgo') || tscTsMissing;

const files = {
  'x.ts': 'export const x: number = 1;\n',
  'a.ts': [
    'export async function literal() { return import("./x.ts"); }',
    'export async function nonliteral(name: string) { return import(name); }',
    'export async function template() { return import(`./x.ts`); }',
    '',
  ].join('\n'),
  'b.js': [
    'const literal = require("./x.ts");',
    'function nonliteral(name) { return require(name); }',
    'module.exports = { literal, nonliteral };',
    '',
  ].join('\n'),
};

function run(command, cwd) {
  return spawnSync(command[0], command.slice(1), {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, TSC_TS_BUNDLED_LIBS: bundledLibs, NO_COLOR: '1' },
  });
}

for (const [module, disable] of [
  ['commonjs', true],
  ['commonjs', false],
  ['esnext', true],
  ['esnext', false],
]) {
  test(
    `non-literal import()/require() with rewriteRelativeImportExtensions and disable=${disable} (${module})`,
    { skip },
    () => {
      const project = (compiler) => {
        const dir = tempDir('tsc-ts-import-rewrite-');
        for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
        writeFileSync(
          join(dir, 'tsconfig.json'),
          JSON.stringify({
            compilerOptions: {
              rewriteRelativeImportExtensions: true,
              disableDynamicImportExtensionRewriting: disable,
              module,
              target: 'es2020',
              outDir: 'out',
              allowJs: true,
              checkJs: false,
            },
            files: ['a.ts', 'b.js', 'x.ts'],
          }),
        );
        const dirname = join(dir, 'out');
        const result = run(compiler, dir);
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.ok(existsSync(dirname));
        return {
          a: readFileSync(join(dirname, 'a.js'), 'utf8'),
          b: readFileSync(join(dirname, 'b.js'), 'utf8'),
          x: readFileSync(join(dirname, 'x.js'), 'utf8'),
        };
      };
      const ours = project(tscTs);
      const theirs = project([tsgo]);
      assert.deepEqual(ours, theirs);
      if (disable) {
        assert.doesNotMatch(ours.a, /__rewriteRelativeImportExtension/);
        assert.doesNotMatch(ours.b, /__rewriteRelativeImportExtension/);
        assert.match(ours.a, /\.\/x\.js/);
        if (module === 'esnext') assert.match(ours.a, /import\(name\)/);
      } else {
        assert.match(ours.a, /__rewriteRelativeImportExtension\(name\)/);
        if (module === 'commonjs') assert.match(ours.b, /__rewriteRelativeImportExtension\(name\)/);
      }
    },
  );
}
