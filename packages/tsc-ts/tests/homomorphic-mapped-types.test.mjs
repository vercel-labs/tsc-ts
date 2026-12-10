// A mapped type is homomorphic when its constraint names a type variable, even when the constraint is a
// substitution type: `keyof infer K extends PropertyKey` must keep the optional and readonly modifiers of the
// source type, as tsgo does (microsoft/TypeScript#63905).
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
const { getDeclaredTypeOfSymbol } = await load('compiler/checker-declared-types.js');
const { getTypeOfSymbol } = await load('compiler/checker-symbol-types.js');
const { typeToString } = await load('compiler/type-printer.js');

const dir = tempDir('tsc-ts-homomorphic-mapped-');
writeFileSync(
  join(dir, 'tsconfig.json'),
  JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, files: ['a.ts'] }),
);
writeFileSync(
  join(dir, 'a.ts'),
  [
    'type KeyMap<T> = keyof T extends PropertyKey ? { [K in keyof T]: K } : never;',
    'type X = KeyMap<number>;',
    'type U = { a?: number; b: string } | { b: string; readonly c: boolean };',
    'type MapStringOnly<T> = keyof T extends string ? { [K in keyof T]: [T[K]] } : never;',
    'type Y = MapStringOnly<U>;',
    'type SharedUnionFieldsDeep2<T> = [T] extends [unknown[]]',
    '  ? 1 extends T["length"] ? [T[0]] : T',
    '  : keyof T extends infer CommonKeys',
    '  ? ([CommonKeys] extends [never] ? true : false) extends false',
    '    ? keyof T extends infer Keys extends PropertyKey',
    '      ? { [Key in Keys]: SharedUnionFieldsDeep2<T[Key & keyof T]> }',
    '      : never',
    '    : {}',
    '  : T;',
    'declare const actual2: SharedUnionFieldsDeep2<{ tuple: [number] } | { tuple: [number, string] }>;',
    '',
  ].join('\n'),
);

function setup() {
  const work = executeCommandLine(createNodeSystem(bundledLibs, ''), ['-p', dir]);
  assert.equal(work.kind, 'compile');
  const file = work.program.getSourceFiles().find((f) => f.fileName.endsWith('/a.ts'));
  return { checker: new CheckedProgram(work.program).createChecker(), file };
}

test('a homomorphic mapped type over a keyof-infer constraint keeps optional and readonly modifiers', () => {
  const { checker, file } = setup();
  // `KeyMap<number>` is `number`, not `never`.
  assert.equal(typeToString(checker, getDeclaredTypeOfSymbol(checker, file.locals.get('X'))), 'number');
  // The mapped type keeps `?` and `readonly` per union member.
  assert.equal(
    typeToString(checker, getDeclaredTypeOfSymbol(checker, file.locals.get('Y'))),
    '{ a?: [number | undefined] | undefined; b: [string]; } | { b: [string]; readonly c: [boolean]; }',
  );
  // The `keyof infer Keys extends PropertyKey` mapped type does not distribute over the union.
  assert.equal(typeToString(checker, getTypeOfSymbol(checker, file.locals.get('actual2'))), '{ tuple: [number]; }');
});
