// `getTypeAtLocation` of a name inside a type reference answers the declared type of the symbol it names,
// as tsgo does: an identifier, a qualified name, or a property access naming a class, interface or namespace.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tempDir } from './temp.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
const bundledLibs = join(root, 'upstream/TypeScript/tsc/internal/bundled/libs');
// The Node build (`npm run build -w tsc-ts`), which has the compiler modules the test queries.
const out = resolve(here, '../dist/tsc-ts/src');
const load = (path) => import(pathToFileURL(join(out, path)).href);
const { createNodeSystem } = await load('drivers/node-system.js');
const { executeCommandLine } = await load('compiler/tsc-cli.js');
const { CheckedProgram } = await load('compiler/program-checker.js');
const { getTypeAtLocation } = await load('compiler/checker-services.js');
const { getDeclaredTypeOfSymbol } = await load('compiler/checker-declared-types.js');
const { typeToString } = await load('compiler/type-printer.js');

const dir = tempDir('tsc-ts-type-reference-names-project-');
writeFileSync(
  join(dir, 'tsconfig.json'),
  JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, files: ['a.ts'] }),
);
writeFileSync(join(dir, 'b.ts'), ['export interface Foo { b: string }', ''].join('\n'));
writeFileSync(
  join(dir, 'a.ts'),
  [
    'interface Foo { a: number }',
    'declare namespace NS { interface Bar { b: string } }',
    'export declare let x: Foo;',
    'export declare let y: NS.Bar;',
    'export declare class C implements NS.Bar { b: string }',
    'type Imported = import("./b").Foo;',
    'declare const imported: Imported;',
    'declare class Missing { local: number }',
    'type MissingImport = import("./b").Missing;',
    'declare const missing: MissingImport;',
    '',
  ].join('\n'),
);

function setup() {
  const work = executeCommandLine(createNodeSystem(bundledLibs, ''), ['-p', dir]);
  assert.equal(work.kind, 'compile');
  const file = work.program.getSourceFiles().find((f) => f.fileName.endsWith('/a.ts'));
  return { checker: new CheckedProgram(work.program).createChecker(), file };
}

test('an import type qualifier resolves through the import, not the local scope', () => {
  const { checker, file } = setup();
  const alias = file.statements.nodes.find((n) => n.name?.text === 'Imported');
  const importType = alias.type;
  const qualifier = importType.qualifier;
  // A local Foo exists and would shadow the qualifier if it were resolved by name.
  const imported = getTypeAtLocation(checker, importType);
  assert.equal(typeToString(checker, imported), 'Foo');
  assert.equal(getTypeAtLocation(checker, qualifier), imported);
});

test('a missing export of an import type does not fall back to a local name', () => {
  const { checker, file } = setup();
  const alias = file.statements.nodes.find((n) => n.name?.text === 'MissingImport');
  const importType = alias.type;
  const qualifier = importType.qualifier;
  const local = getDeclaredTypeOfSymbol(checker, file.locals.get('Missing'));
  assert.equal(typeToString(checker, local), 'Missing');
  assert.equal(getTypeAtLocation(checker, qualifier), getTypeAtLocation(checker, importType));
  assert.notEqual(getTypeAtLocation(checker, qualifier), local);
});

test('a name in a type reference has the declared type it names', () => {
  const { checker, file } = setup();
  const declarations = (index) => file.statements.nodes[index].declarationList.declarations.nodes[0].type;
  const fooReference = declarations(2).typeName;
  const barReference = declarations(3).typeName;
  // Heritage elements are type references, so their names resolve the same way.
  const implementsName = file.statements.nodes[4].heritageClauses.nodes[0].types.nodes[0].typeName;

  const fooType = getTypeAtLocation(checker, declarations(2));
  const barType = getTypeAtLocation(checker, declarations(3));
  assert.equal(typeToString(checker, fooType), 'Foo');
  assert.equal(typeToString(checker, barType), 'Bar');
  // The name answers the same type as the whole reference it is part of.
  assert.equal(typeToString(checker, barType), 'Bar');

  assert.equal(getTypeAtLocation(checker, fooReference), fooType);
  assert.equal(getTypeAtLocation(checker, barReference), barType);
  assert.equal(getTypeAtLocation(checker, barReference.right), barType);
  assert.equal(getTypeAtLocation(checker, implementsName), barType);
  assert.equal(getTypeAtLocation(checker, implementsName.right), barType);
});
