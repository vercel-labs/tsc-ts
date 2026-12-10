// An enum member and the plain literal with the same value intersect to the enum member
// (`A.One & 1` is `A.One`), while different values stay `never` (microsoft/TypeScript#65658).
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
const { getTypeFromTypeNode } = await load('compiler/checker-type-nodes.js');
const { typeToString } = await load('compiler/type-printer.js');

const dir = tempDir('tsc-ts-enum-intersections-');
writeFileSync(
  join(dir, 'tsconfig.json'),
  JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, files: ['a.ts'] }),
);
writeFileSync(
  join(dir, 'a.ts'),
  [
    'enum A {',
    '  One = 1,',
    '  Two = "2",',
    '}',
    'type Same1 = A.One & 1;',
    'type Same2 = A.Two & "2";',
    'type Either1 = A & 1;',
    'type Either2 = A & "2";',
    'type Different = A.One & "2";',
    '',
  ].join('\n'),
);

function setup() {
  const work = executeCommandLine(createNodeSystem(bundledLibs, ''), ['-p', dir]);
  assert.equal(work.kind, 'compile');
  const file = work.program.getSourceFiles().find((f) => f.fileName.endsWith('/a.ts'));
  const checker = new CheckedProgram(work.program).createChecker();
  const typeOf = (name) =>
    typeToString(checker, getTypeFromTypeNode(checker, file.statements.nodes.find((n) => n.name?.text === name).type));
  return { typeOf };
}

test('an enum member intersects with its plain literal', () => {
  const { typeOf } = setup();
  assert.equal(typeOf('Same1'), 'A.One');
  assert.equal(typeOf('Same2'), 'A.Two');
  assert.equal(typeOf('Either1'), 'A.One');
  assert.equal(typeOf('Either2'), 'A.Two');
  assert.equal(typeOf('Different'), 'never');
});
