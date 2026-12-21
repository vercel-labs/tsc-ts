// `typesVersions` keys and `types@` conditions in `exports` are semver ranges the compiler matches its own version
// against, which is 7.1.1-rc: `<=7.0` and `~7.0` do not include it, and `>=7.1` does. Matching them against another
// version resolves a package to another declaration file, so an import gets another type.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileSources, tempDir } from './temp.mjs';
import { typescriptLib, tscTs, tscTsMissing } from './toolchain.mjs';

const tsgo = resolve('../tsgo/dist/tsgo');
const env = { TSC_TS_LIB_DIR: typescriptLib };
const skip = !existsSync(tsgo) ? 'needs packages/tsgo/dist/tsgo' : tscTsMissing;

function run(command, args, files) {
  const dir = tempDir('tsc-ts-types-versions-case-');
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  return new Promise((done) => {
    execFile(
      command[0],
      [...command.slice(1), ...args],
      { cwd: dir, env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 1 << 26, timeout: 120_000 },
      (error, stdout, stderr) =>
        done({ stdout: stdout.replaceAll(dir, '<cwd>'), stderr, status: error ? error.code : 0 }),
    );
  });
}

/** A package `pkg` whose `package.json` is `packageJson`, with a declaration file for each of `types`. */
function packageFiles(packageJson, types) {
  const files = {
    'node_modules/pkg/package.json': JSON.stringify({ name: 'pkg', version: '1.0.0', ...packageJson }, null, 2),
  };
  for (const [name, content] of Object.entries(types)) files[join('node_modules/pkg', name)] = content;
  return files;
}

const modern = 'export declare const v: number;\n';
const legacy = 'export declare const v: string;\n';

const cases = [
  {
    name: 'a typesVersions key a 7.0 compiler matches but 7.1.1-rc does not',
    args: ['--noEmit', '--module', 'commonjs', 'index.ts'],
    files: {
      'index.ts': `import { v } from 'pkg';\nexport const x: string = v;\n`,
      ...packageFiles(
        { types: 'modern/index.d.ts', typesVersions: { '<=7.0': { '*': ['legacy/index.d.ts'] } } },
        { 'modern/index.d.ts': modern, 'legacy/index.d.ts': legacy },
      ),
    },
    // The modern types make the import a number, which a string does not accept.
    expected: "index.ts(2,14): error TS2322: Type 'number' is not assignable to type 'string'.\n",
    status: 2,
  },
  {
    name: 'a tilde typesVersions key',
    args: ['--traceResolution', '--noEmit', '--module', 'commonjs', 'index.ts'],
    files: {
      'index.ts': `import { v } from 'pkg';\nexport const x = v;\n`,
      ...packageFiles(
        { types: 'modern/index.d.ts', typesVersions: { '~7.0': { '*': ['legacy/index.d.ts'] } } },
        { 'modern/index.d.ts': modern, 'legacy/index.d.ts': legacy },
      ),
    },
    resolved: 'modern/index.d.ts',
  },
  {
    name: 'a types@ condition from 7.1 on',
    args: ['--traceResolution', '--noEmit', '--module', 'nodenext', 'index.ts'],
    files: {
      'index.ts': `import { v } from 'pkg';\nexport const x = v;\n`,
      ...packageFiles(
        { exports: { '.': { 'types@>=7.1': './new.d.ts', types: './old.d.ts', default: './index.js' } } },
        { 'new.d.ts': modern, 'old.d.ts': legacy, 'index.js': 'export const v = 1;\n' },
      ),
    },
    resolved: 'new.d.ts',
  },
  {
    name: 'a types@ condition before 7.1',
    args: ['--traceResolution', '--noEmit', '--module', 'nodenext', 'index.ts'],
    files: {
      'index.ts': `import { v } from 'pkg';\nexport const x = v;\n`,
      ...packageFiles(
        { exports: { '.': { 'types@<7.1': './old.d.ts', types: './new.d.ts', default: './index.js' } } },
        { 'new.d.ts': modern, 'old.d.ts': legacy, 'index.js': 'export const v = 1;\n' },
      ),
    },
    resolved: 'new.d.ts',
  },
];

test('versionRangeIncludesTypeScript compares the compiler version including prerelease', async () => {
  const out = compileSources('tsc-ts-types-versions-unit-', ['compiler/package-json.ts']);
  const { versionRangeIncludesTypeScript } = await import(pathToFileURL(join(out, 'compiler/package-json.js')).href);
  assert.equal(versionRangeIncludesTypeScript('<=7.0'), false);
  assert.equal(versionRangeIncludesTypeScript('~7.0'), false);
  assert.equal(versionRangeIncludesTypeScript('>=7.1'), true);
  assert.equal(versionRangeIncludesTypeScript('<7.1'), false);
  assert.equal(versionRangeIncludesTypeScript('>=7.1.1-rc'), true);
  assert.equal(versionRangeIncludesTypeScript('>7.1.1-rc'), false);
  assert.equal(versionRangeIncludesTypeScript('=7.1.1'), false);
  assert.equal(versionRangeIncludesTypeScript('=7.1.1-rc'), true);
});

test(
  'typesVersions keys and types@ conditions match the compiler version like tsgo',
  { skip, timeout: 300_000 },
  async () => {
    for (const { name, args, files, expected, status, resolved } of cases) {
      const reference = await run([tsgo], args, files);
      const actual = await run(tscTs, args, files);
      assert.deepEqual({ ...actual, stdout: undefined }, { ...reference, stdout: undefined }, name);
      assert.equal(actual.stdout, reference.stdout, name);
      if (resolved !== undefined) {
        // The trace names the file it resolved, using the platform's separator.
        const segments = ['node_modules', 'pkg', ...resolved.split('/')].map((s) => s.replaceAll('.', '\\.'));
        assert.match(actual.stdout, new RegExp(`resolved to '<cwd>[/\\\\]${segments.join('[/\\\\]')}'`), name);
      }
      if (expected !== undefined) assert.equal(actual.stdout, expected, name);
      if (status !== undefined) assert.equal(actual.status, status, name);
    }
  },
);
