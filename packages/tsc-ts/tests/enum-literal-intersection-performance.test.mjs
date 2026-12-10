// An intersection of one enum member with many distinct literals that don't match it reduces to
// never. Matching the literals against the enum member must not scan the accumulated intersection for
// every literal, and must stop once the intersection is known to be empty: a hostile .ts or .d.ts can
// otherwise make the checker spend quadratic time on a single type.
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

const sizes = [4000, 8000, 16000];
const dir = tempDir('tsc-ts-enum-intersection-perf-');
writeFileSync(
  join(dir, 'tsconfig.json'),
  JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, files: ['a.ts'] }),
);
writeFileSync(
  join(dir, 'a.ts'),
  [
    'enum E { A = -1 }',
    ...sizes.map((n) => `type T${n} = E.A & ${Array.from({ length: n }, (_, i) => i).join(' & ')};`),
    '',
  ].join('\n'),
);

function setup() {
  const work = executeCommandLine(createNodeSystem(bundledLibs, ''), ['-p', dir]);
  assert.equal(work.kind, 'compile');
  const file = work.program.getSourceFiles().find((f) => f.fileName.endsWith('/a.ts'));
  const checker = new CheckedProgram(work.program).createChecker();
  const typeNode = (name) => file.statements.nodes.find((n) => n.name?.text === name).type;
  return { checker, typeNode };
}

test('a hostile enum/literal intersection resolves in linear time', () => {
  const { checker, typeNode } = setup();
  const times = [];
  for (const n of sizes) {
    const node = typeNode('T' + n);
    // The first resolution does the work; later ones hit the checker's cache.
    const start = performance.now();
    const type = getTypeFromTypeNode(checker, node);
    times.push(performance.now() - start);
    assert.equal(typeToString(checker, type), 'never');
  }
  // Quadratic matching would grow about 16x from 1k to 4k literals; linear stays near 4x.
  assert.ok(times[2] < times[0] * 8, `intersection time grew superlinearly: ${times.join(', ')}ms`);
  assert.ok(times[2] < 2000, `intersection took ${times[2]}ms`);
});
