// The command line decodes a source file's bytes as tsc does: a UTF-16 byte order mark selects UTF-16,
// and a UTF-8 one is dropped. A mark left in the text shifts every column of the first line, and a
// UTF-16 file read as UTF-8 looks binary, so each case compares tsc-ts with tsgo (packages/tsgo/dist/tsgo).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { typescriptLib, tscTs, tscTsMissing } from './toolchain.mjs';

const tsgo = resolve('../tsgo/dist/tsgo');
const env = { TSC_TS_LIB_DIR: typescriptLib };
const skip = !existsSync(tsgo) ? 'needs packages/tsgo/dist/tsgo' : tscTsMissing;

/** The two byte orders of `text`, each behind its byte order mark. */
const utf16 = (text, littleEndian) => {
  const bytes = Buffer.from(text, 'utf16le');
  return littleEndian
    ? Buffer.concat([Buffer.from([0xff, 0xfe]), bytes])
    : Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(bytes).swap16()]);
};

function run(command, args, files) {
  const dir = mkdtempSync(join(tmpdir(), 'tsc-ts-cli-encoding-case-'));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return new Promise((done) => {
    execFile(
      command[0],
      [...command.slice(1), ...args],
      { cwd: dir, env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 1 << 26, timeout: 60_000 },
      (error, stdout, stderr) =>
        done({ stdout: stdout.replaceAll(dir, '<cwd>'), stderr, status: error ? error.code : 0 }),
    );
  });
}

// Each source holds one error, on the line whose columns a byte order mark would shift.
const cases = [
  {
    name: 'a UTF-8 byte order mark',
    files: { 'a.ts': '\uFEFFconst a: string = 1;\n' },
    args: ['a.ts', '--ignoreConfig', '--noEmit', '--strict', '--pretty', 'false'],
    expected: "a.ts(1,7): error TS2322: Type 'number' is not assignable to type 'string'.\n",
  },
  {
    name: 'a UTF-8 byte order mark in a code frame',
    files: { 'a.ts': '\uFEFFconst value: string = 1;\n' },
    args: ['a.ts', '--ignoreConfig', '--noEmit', '--strict', '--pretty', 'true'],
    expected: undefined,
  },
  {
    name: 'a UTF-16 little endian file',
    files: { 'a.ts': utf16('const a: string = 1;\nconst b: number = "x";\n', true) },
    args: ['a.ts', '--ignoreConfig', '--noEmit', '--strict', '--pretty', 'false'],
    expected:
      "a.ts(1,7): error TS2322: Type 'number' is not assignable to type 'string'.\n" +
      "a.ts(2,7): error TS2322: Type 'string' is not assignable to type 'number'.\n",
  },
  {
    name: 'a UTF-16 big endian file',
    files: { 'a.ts': utf16('const a: string = 1;\nconst b: number = "x";\n', false) },
    args: ['a.ts', '--ignoreConfig', '--noEmit', '--strict', '--pretty', 'false'],
    expected:
      "a.ts(1,7): error TS2322: Type 'number' is not assignable to type 'string'.\n" +
      "a.ts(2,7): error TS2322: Type 'string' is not assignable to type 'number'.\n",
  },
  {
    name: 'a UTF-16 file in a code frame',
    files: { 'a.ts': utf16('const value: string = 1;\n', true) },
    args: ['a.ts', '--ignoreConfig', '--noEmit', '--strict', '--pretty', 'true'],
    expected: undefined,
  },
  {
    name: 'a UTF-8 byte order mark in a project',
    files: { 'tsconfig.json': '{\n  "include": ["a.ts"]\n}\n', 'a.ts': '\uFEFFconst a: string = 1;\n' },
    args: ['-p', '.', '--noEmit', '--strict', '--pretty', 'false'],
    expected: "a.ts(1,7): error TS2322: Type 'number' is not assignable to type 'string'.\n",
  },
];

test('the command line reads byte order marks and UTF-16 files like tsgo', { skip, timeout: 300_000 }, async () => {
  for (const { name, files, args, expected } of cases) {
    const reference = await run([tsgo], args, files);
    const actual = await run(tscTs, args, files);
    assert.deepEqual({ ...actual, stdout: undefined }, { ...reference, stdout: undefined }, name);
    if (expected === undefined) assert.equal(actual.stdout, reference.stdout, name);
    else assert.equal(actual.stdout, expected, name);
    // The mark is not part of the text, so a code frame writes none.
    assert.doesNotMatch(actual.stdout, /\uFEFF/, name);
  }
});
