// The grammar walk of a parse thread reports the import attribute errors of a type-only import or export,
// as tsc does: a type-only import or export may carry only a `resolution-mode` attribute, so any other
// attribute reports the type-only error, the module option error or the CommonJS `require` call error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileSources } from './temp.mjs';

const out = compileSources('tsc-ts-grammar-import-attributes-', ['main.ts']);
const load = (path) => import(pathToFileURL(join(out, path)).href);
const { ParseOptions } = await load('compiler/ast.js');
const { checkGrammarSourceFileInParseThread } = await load('compiler/checker-grammar.js');
const { messageTexts } = await load('compiler/diagnostic-messages.js');
const { SourceFileMetadata } = await load('compiler/program-utilities.js');
const { parseSourceFile } = await load('compiler/parser.js');

// A diagnostic's message is its index in the generated table of messages.
const messages = messageTexts.split('\n');
const typeOnlyError = 'Import attributes cannot be used with type-only imports or exports.';
const moduleError =
  "Import attributes are only supported when the '--module' option is set to 'esnext', 'node18', 'node20', 'nodenext', or 'preserve'.";
const commonJSError = "Import attributes are not allowed on statements that compile to CommonJS 'require' calls.";
const resolutionModeValueError = '`resolution-mode` should be either `require` or `import`.';
const resolutionModeTypeOnlyError = '`resolution-mode` can only be set for type-only imports.';

/**
 * Parses `text` as `/p/a.ts` and runs the grammar walk of a parse thread with `options`.
 * `format` is the file's implied node format, as `FileLoader` finds it: `ESNext` (99), `CommonJS` (1)
 * or `None` (0), the 0 a file in no package has. `ModuleKind` is a const enum, so these are its numbers.
 */
function check(text, options, format = 0) {
  const fileName = '/p/a.ts';
  const file = parseSourceFile(fileName, text, new ParseOptions(fileName, 0, { jsx: false, force: false }));
  checkGrammarSourceFileInParseThread(file, options, new SourceFileMetadata('', '', format));
  return file.grammarDiagnostics.map((d) => [d.code, messages[d.message]]);
}

/** The codes and messages of a source that is a module of `moduleKind` in a file of `format`. */
const esnext = { module: 99 };

test('a type-only import or export reports attributes that are not resolution-mode', () => {
  const text = [
    'import type { A } from "./a" with { type: "json" };',
    'import type B from "./b" with { type: "json" };',
    'import type * as C from "./c" with { type: "json" };',
    'export type { D } from "./d" with { type: "json" };',
    'export type * as E from "./e" with { type: "json" };',
    '',
  ].join('\n');
  assert.deepEqual(
    check(text, esnext),
    Array.from({ length: 5 }, () => [2857, typeOnlyError]),
  );
});

test('a type-only specifier is not a type-only import', () => {
  const text = [
    'import { type A } from "./a" with { type: "json" };',
    'export { type B } from "./b" with { type: "json" };',
    '',
  ].join('\n');
  assert.deepEqual(check(text, esnext), []);
});

test('a resolution-mode attribute is the only one a type-only import may carry', () => {
  const text = [
    'import type { A } from "./a" with { "resolution-mode": "import" };',
    'export type { B } from "./b" with { "resolution-mode": "require" };',
    '',
  ].join('\n');
  assert.deepEqual(check(text, esnext), []);
});

test('a resolution-mode attribute with another key still reports the type-only error', () => {
  const text = [
    'import type { A } from "./a" with { "resolution-mode": "import", type: "json" };',
    'import type { B } from "./b" with { type: "json", "resolution-mode": "require" };',
    '',
  ].join('\n');
  // tsc reports its own key-count error before this one; the ported diagnostics have no `with` wording of it.
  assert.deepEqual(
    check(text, esnext),
    Array.from({ length: 2 }, () => [2857, typeOnlyError]),
  );
});

test('a resolution-mode value that is neither require nor import reports both errors', () => {
  const text = ['import type { A } from "./a" with { "resolution-mode": "bogus" };', ''].join('\n');
  assert.deepEqual(check(text, esnext), [
    [1453, resolutionModeValueError],
    [2857, typeOnlyError],
  ]);
});

test('a quoted attribute name other than resolution-mode reports the type-only error', () => {
  const text = ['import type { A } from "./a" with { "type": "json" };', ''].join('\n');
  // tsc reports its key error next to this one; the ported diagnostics have no `with` wording of it.
  assert.deepEqual(check(text, esnext), [[2857, typeOnlyError]]);
});

test('an import type reports only its malformed resolution-mode', () => {
  const text = [
    'type A = import("./a", { with: { "resolution-mode": "bogus" } });',
    'type B = import("./b", { with: { type: "json" } });',
    'type C = import("./c", { with: { "resolution-mode": "import" } });',
    '',
  ].join('\n');
  assert.deepEqual(check(text, esnext), [[1453, resolutionModeValueError]]);
});

test('a type-only import under a module option without attributes support reports it', () => {
  const text = ['import type { A } from "./a" with { type: "json" };', ''].join('\n');
  // `ES2015` is 5.
  assert.deepEqual(check(text, { module: 5 }), [[2823, moduleError]]);
});

test('a type-only import that compiles to a require call reports it', () => {
  const text = ['import type { A } from "./a" with { type: "json" };', ''].join('\n');
  // `NodeNext` is 199, and format 1 is the CommonJS format of a `.cts` file.
  assert.deepEqual(check(text, { module: 199 }, 1), [[2856, commonJSError]]);
});

test('resolution-mode on an import that is not type-only reports it', () => {
  const text = ['import { A } from "./a" with { "resolution-mode": "import" };', 'export { A };', ''].join('\n');
  assert.deepEqual(check(text, esnext), [[1454, resolutionModeTypeOnlyError]]);
  // A second key makes it no `resolution-mode` override at all, as in tsc.
  const two = ['import { A } from "./a" with { "resolution-mode": "import", type: "json" };', 'export { A };', ''].join(
    '\n',
  );
  assert.deepEqual(check(two, esnext), []);
});
