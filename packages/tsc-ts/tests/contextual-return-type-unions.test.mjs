// Inferring from a generic contextual return type keeps the literal types of the inferred argument, and a
// contextual type instantiated to `never` is not used: `ok([])` inside `Ok<string[]> | Err<string>` infers `[]`
// rather than the union members separately (microsoft/TypeScript#65617).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tempDir } from './temp.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
const bundledLibs = join(root, 'upstream/TypeScript/tsc/internal/bundled/libs');
const out = resolve(here, '../dist/tsc-ts/src');
const load = (path) => import(pathToFileURL(join(out, path)).href);

const { createNodeSystem } = await load('drivers/node-system.js');
const { executeCommandLine } = await load('compiler/tsc-cli.js');
const { CheckedProgram } = await load('compiler/program-checker.js');
const { getTypeOfSymbol } = await load('compiler/checker-symbol-types.js');
const { typeToString } = await load('compiler/type-printer.js');

const dir = tempDir('tsc-ts-contextual-return-');
writeFileSync(
  join(dir, 'tsconfig.json'),
  JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], target: 'es2015' }, files: ['a.ts'] }),
);
writeFileSync(
  join(dir, 'a.ts'),
  [
    "type Signs = { kind: 'a'; a: 3; } | { kind: 'b'; b: 2; } | { kind: 'c'; c: 1; };",
    'interface Opts<T> { low?: number; sign?: T }',
    'interface Wrapper<T> {}',
    'declare function sepsis<T extends Signs>(opts: Opts<T>): Wrapper<T>;',
    'declare function unwrap<T>(w: Wrapper<T>): T;',
    "export const yone = unwrap(sepsis({ low: 1, sign: { kind: 'a', a: 3 }}));",
    'type Ok<T> = { ok: true; value: T };',
    'type Err<E> = { ok: false; value: E };',
    'declare function ok<const T>(value: T): Ok<T>;',
    'export function f(): Ok<string[]> | Err<string> { return ok([]); }',
    '',
  ].join('\n'),
);

function setup() {
  const work = executeCommandLine(createNodeSystem(bundledLibs, ''), ['-p', dir]);
  assert.equal(work.kind, 'compile');
  const file = work.program.getSourceFiles().find((f) => f.fileName.endsWith('/a.ts'));
  const checker = new CheckedProgram(work.program).createChecker();
  assert.ok(file.locals.get('yone'));
  return { checker, file };
}

test('contextually typed return inference keeps literal types', () => {
  const { checker, file } = setup();
  assert.equal(typeToString(checker, getTypeOfSymbol(checker, file.locals.get('yone'))), '{ kind: "a"; a: 3; }');
});
