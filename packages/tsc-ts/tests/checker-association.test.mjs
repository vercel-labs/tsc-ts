// Which checker checks which file is fixed before checking starts (checker-association.ts): the same
// program gives the same association and the same per-checker order, so a run's diagnostics do not
// depend on which checker finishes first. The weights are tsgo's: a file's node count plus its text in
// 100-byte units, plus one normalized unit per syntactic import.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileSources } from './temp.mjs';

const out = compileSources('tsc-ts-checker-association-', ['main.ts']);
const load = (path) => import(pathToFileURL(join(out, path)).href);
const { checkerAssociation } = await load('compiler/checker-association.js');
const { parseSourceFile } = await load('compiler/parser.js');

/** A program of files that only the association reads: `imports` are paths its files resolve to. */
function program(entries) {
  const files = [];
  const byPath = new Map();
  for (const [path, size, imported = [], declaration = false] of entries) {
    const file = {
      path,
      fileName: path,
      text: 'x'.repeat(size),
      nodeCount: Math.max(1, Math.round(size / 20)),
      imports: imported.map(() => ({})),
      isDeclarationFile: declaration,
      resolvedModules: imported.map((target) => ({ resolvedFileName: target })),
    };
    files.push(file);
    byPath.set(path, file);
  }
  return {
    getSourceFiles: () => files,
    resolvedModulesOf: (file) => file.resolvedModules,
    getSourceFileForResolvedModule: (name) => byPath.get(name),
  };
}

// Two files that import each other, twelve leaves, and a large declaration file.
const entries = [
  ['/lib.d.ts', 200000, [], true],
  ['/src/shared.ts', 20000, []],
  ['/src/big.ts', 60000, []],
  ...Array.from({ length: 8 }, (_, i) => [`/src/f${i}.ts`, 5000 + i * 1000, ['/src/shared.ts']]),
];

test('the association is the same on every call', () => {
  const project = program(entries);
  const first = checkerAssociation(project, 4);
  const second = checkerAssociation(project, 4);
  assert.deepEqual([...second.checkers], [...first.checkers]);
});

test('every file gets a checker, and every checker gets files', () => {
  const association = checkerAssociation(program(entries), 4);
  assert.equal(association.checkers.length, entries.length);
  const counts = [0, 0, 0, 0];
  for (const checker of association.checkers) {
    assert.ok(checker >= 0 && checker < 4);
    counts[checker]++;
  }
  assert.ok(counts.every((count) => count > 0));
});

test('the placement is the weighted FENNEL one, with the same tie breaks every run', () => {
  // Pinned so that a change to the weights, the policy or the penalty is visible.
  assert.deepEqual([...checkerAssociation(program(entries), 2).checkers], [0, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0]);
  assert.deepEqual([...checkerAssociation(program(entries), 3).checkers], [0, 1, 2, 1, 1, 1, 1, 2, 2, 2, 0]);
  assert.deepEqual([...checkerAssociation(program(entries), 4).checkers], [0, 1, 2, 3, 1, 3, 1, 0, 2, 3, 1]);
});

test('one checker, or more checkers than files, leaves a checker per file', () => {
  const one = checkerAssociation(program(entries), 1);
  assert.deepEqual(
    [...one.checkers],
    entries.map(() => 0),
  );
  const many = checkerAssociation(program(entries), 1000);
  assert.equal(many.count, entries.length);
  assert.deepEqual(
    [...many.checkers],
    entries.map((_, i) => i),
  );
});

test("a return type's identifier counts as a node, as tsgo counts it", () => {
  // The type predicate speculation parses the identifier of a possible type predicate and rewinds it
  // (`parseTypeOrTypePredicate`), so a return type that starts with an identifier-like token costs one
  // more node; `void` is a reserved word, so it does not.
  const number = parseSourceFile('/p/a.ts', 'declare function f(): number;\n');
  const voidType = parseSourceFile('/p/b.ts', 'declare function f(): void;\n');
  assert.equal(number.nodeCount, 7);
  assert.equal(voidType.nodeCount, 6);
  // A type annotation that is not a return type parses no such identifier.
  assert.equal(parseSourceFile('/p/c.ts', 'declare const x: number;\n').nodeCount, 8);
});
