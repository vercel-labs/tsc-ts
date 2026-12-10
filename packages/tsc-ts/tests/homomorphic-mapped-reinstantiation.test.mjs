// Re-instantiating a homomorphic mapped type for the same constituent returns the same type, so a
// union of `(Options | string)[]` doesn't grow duplicate `Partial<...>` members
// (microsoft/TypeScript#65562).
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
const { getSymbolAtLocation } = await load('compiler/checker-services.js');
const { typeToString } = await load('compiler/type-printer.js');

const dir = tempDir('tsc-ts-homomorphic-reinstantiation-');
writeFileSync(
  join(dir, 'tsconfig.json'),
  JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, files: ['a.ts', 'b.ts'] }),
);
writeFileSync(
  join(dir, 'a.ts'),
  [
    'declare function either<A, B>(a: A, b: B): A | B;',
    'type Options = Partial<{ verbose: boolean }>;',
    'declare const options: (Options | string)[];',
    'const r1 = either(options[0], options.map(value => value)[0]);',
    'type ReadonlyOptions = Readonly<{ verbose: boolean }>;',
    'declare const readonlyOptions: (ReadonlyOptions | string)[];',
    'const r2 = either(readonlyOptions[0], readonlyOptions.map(value => value)[0]);',
    'type Nullable<T> = { [K in keyof T]: T[K] | null };',
    'type NullableOptions = Nullable<{ verbose: boolean }>;',
    'declare const nullableOptions: (NullableOptions | string)[];',
    'const r3 = either(nullableOptions[0], nullableOptions.map(value => value)[0]);',
    'declare const unionOptions: (Partial<{ a: boolean } | { b: string }> | string)[];',
    'const r4 = either(unionOptions[0], unionOptions.map(value => value)[0]);',
    'type AliasedUnionOptions = Partial<{ a: boolean } | { b: string }>;',
    'declare const aliasedUnionOptions: (AliasedUnionOptions | string)[];',
    'const r5 = either(aliasedUnionOptions[0], aliasedUnionOptions.map(value => value)[0]);',
    'type Named = { verbose: boolean };',
    'type A1 = Partial<Named>;',
    'type A2 = Partial<Named>;',
    'declare const a1: A1, a2: A2, a3: Partial<Named>;',
    'const r6 = either(a1, a2);',
    'const r7 = either(a1, a3);',
    '',
  ].join('\n'),
);
writeFileSync(
  join(dir, 'b.ts'),
  [
    'type X = { x: 1 };',
    'type R<T, U> = { [K in keyof T]: { rec: R<U, U | X>; direct: R<U | X, U | X> } };',
    'declare const r: R<{ a: 1 }, { b: 2 }>;',
    'const r1 = r.a.rec;',
    'const r2 = r.a.direct;',
    '',
  ].join('\n'),
);

function setup() {
  const work = executeCommandLine(createNodeSystem(bundledLibs, ''), ['-p', dir]);
  assert.equal(work.kind, 'compile');
  const checker = new CheckedProgram(work.program).createChecker();
  const fileOf = (name) => work.program.getSourceFiles().find((f) => f.fileName.endsWith('/' + name));
  const typeOf = (file, name) => {
    const declaration = file.statements.nodes
      .flatMap((s) => s.declarationList?.declarations?.nodes ?? [])
      .find((d) => d.name?.text === name);
    return getTypeOfSymbol(checker, getSymbolAtLocation(checker, declaration.name));
  };
  return { checker, typeOf, fileOf };
}

test('a homomorphic mapped type constituent is instantiated once', () => {
  const { checker, typeOf, fileOf } = setup();
  const a = fileOf('a.ts');
  const type = (name) => typeToString(checker, typeOf(a, name));
  assert.equal(type('r1'), 'string | Partial<{ verbose: boolean; }>');
  assert.equal(type('r2'), 'string | Readonly<{ verbose: boolean; }>');
  assert.equal(type('r3'), 'string | Nullable<{ verbose: boolean; }>');
  assert.equal(type('r4'), 'string | Partial<{ a: boolean; } | { b: string; }>');
  assert.equal(type('r5'), 'string | AliasedUnionOptions');
  // The same constituent twice is one type, not a union of two duplicates.
  assert.equal(typeOf(a, 'r6'), typeOf(a, 'r7'));
});

test('self-referential mapped types with overlapping parameters keep their declared form', () => {
  const { checker, typeOf, fileOf } = setup();
  const b = fileOf('b.ts');
  assert.equal(typeToString(checker, typeOf(b, 'r1')), 'R<X | { b: 2; }, X | { b: 2; }>');
  assert.equal(typeToString(checker, typeOf(b, 'r2')), 'R<X | { b: 2; }, X | { b: 2; }>');
});
