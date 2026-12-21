// A class or interface keeps its members in a shared `MemberLayout`. Two structures can grow with the
// program if they are built eagerly: the layout's name positions, and the instantiated member slots
// kept beside the materialized properties. Neither is needed until a member is read, and the slots
// are redundant once every property is materialized in layout order.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileSources, tempDir } from './temp.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
const bundledLibs = join(root, 'upstream/TypeScript/tsc/internal/bundled/libs');

const out = compileSources('tsc-ts-member-layout-memory-', ['main.ts']);
const load = (path) => import(pathToFileURL(join(out, path)).href);
const { createNodeSystem } = await load('drivers/node-system.js');
const { executeCommandLine } = await load('compiler/tsc-cli.js');
const { CheckedProgram } = await load('compiler/program-checker.js');
const { LazyLayoutMembers, getPropertiesOfType, getPropertyOfType, resolveStructuredTypeMembers } =
  await load('compiler/checker-members.js');
const { getTypeOfSymbol } = await load('compiler/checker-symbol-types.js');

const dir = tempDir('tsc-ts-member-layout-memory-project-');
const wide = Array.from({ length: 20 }, (_, i) => `p${i}: number;`).join(' ');
const base = Array.from({ length: 12 }, (_, i) => `b${i}: number;`).join(' ');
writeFileSync(
  join(dir, 'tsconfig.json'),
  JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, files: ['a.ts'] }),
);
writeFileSync(
  join(dir, 'a.ts'),
  [
    `export interface Wide { ${wide} }`,
    `export interface Base { ${base} }`,
    'export interface Derived extends Base { own: number; }',
    'export interface G<T> { x: T; y: T; }',
    'export declare const wide: Wide;',
    'export declare const base: Base;',
    'export declare const derived: Derived;',
    'export declare const a: G<string>;',
    'export declare const b: G<number>;',
    '',
  ].join('\n'),
);

function setup() {
  const work = executeCommandLine(createNodeSystem(bundledLibs, ''), ['-p', dir]);
  assert.equal(work.kind, 'compile');
  const checker = new CheckedProgram(work.program).createChecker();
  const file = work.program.getSourceFiles().find((f) => f.fileName.endsWith('/a.ts'));
  assert.deepEqual(checker.getDiagnostics(file), []);
  return { checker, exports: file.symbol.exports };
}

function lazyMembers(c, t) {
  const resolved = resolveStructuredTypeMembers(c, t);
  assert.ok(resolved.pendingMembers instanceof LazyLayoutMembers, 'members are a LazyLayoutMembers');
  return resolved.pendingMembers;
}

test('a layout builds its name positions only when a name is looked up, and scans small layouts', async () => {
  const { MemberLayout } = await load('compiler/checker-types.js');
  const make = (names) =>
    new MemberLayout(
      1,
      names.map((name) => ({ name })),
      new Int32Array(names.length).fill(-1),
      true,
    );
  const wide = make(Array.from({ length: 20 }, (_, i) => `p${i}`));
  // The map lives in `positionsValue`; `positions` builds it on first use.
  assert.equal(wide.positionsValue, undefined, 'a layout builds no positions eagerly');
  assert.equal(wide.find('p7'), 7, 'the first lookup builds the positions and finds the member');
  assert.ok(wide.positionsValue !== undefined, 'the lookup built the positions');
  assert.equal(wide.find('missing'), -1);
  const small = make(['a', 'b', 'c']);
  assert.equal(small.find('b'), 1);
  assert.equal(small.positionsValue, undefined, 'a small layout never builds positions');
});

test('materialized properties replace the slots, and a position is its layout position', () => {
  const { checker, exports } = setup();
  const t = getTypeOfSymbol(checker, exports.get('derived'));
  const lazy = lazyMembers(checker, t);
  const properties = getPropertiesOfType(checker, t);
  assert.deepEqual(
    properties.map((p) => p.name),
    ['own', ...Array.from({ length: 12 }, (_, i) => `b${i}`)],
  );
  assert.equal(lazy.properties, properties, 'the properties are readable at their layout positions');
  assert.equal(lazy.slots, undefined, 'slots dropped once every member is materialized');
  // A lookup after materialization reads the property at its layout position, the same symbol.
  const own = getPropertyOfType(checker, t, 'own');
  assert.equal(own, properties[lazy.layout.find('own')]);
  assert.equal(getPropertyOfType(checker, t, 'b3'), properties[lazy.layout.find('b3')]);
});

test('instantiations with the same source share one layout', () => {
  const { checker, exports } = setup();
  const a = lazyMembers(checker, getTypeOfSymbol(checker, exports.get('a')));
  const b = lazyMembers(checker, getTypeOfSymbol(checker, exports.get('b')));
  assert.equal(a.layout, b.layout, 'G<string> and G<number> share the layout of G');
  assert.equal(a.layout.id, b.layout.id);
});

test('an inherited property is the base layout member', () => {
  const { checker, exports } = setup();
  const derived = getTypeOfSymbol(checker, exports.get('derived'));
  const baseType = getTypeOfSymbol(checker, exports.get('base'));
  const property = getPropertyOfType(checker, derived, 'b0');
  assert.equal(property.name, 'b0');
  assert.equal(property, getPropertyOfType(checker, baseType, 'b0'), 'the base has the same symbol');
  // The base's own layout has the member at the same position the derived layout records for it.
  const derivedLayout = lazyMembers(checker, derived).layout;
  assert.equal(derivedLayout.baseIndices[derivedLayout.find('b0')], 0);
});
