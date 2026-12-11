// A legacy-decorated class cannot have static private members: the grammar walk of a parse thread reports
// the class decorator that made the combination invalid.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileSources } from './temp.mjs';

const out = compileSources('tsc-ts-grammar-decorators-', ['main.ts']);
const load = (path) => import(pathToFileURL(join(out, path)).href);
const { ParseOptions } = await load('compiler/ast.js');
const { checkGrammarSourceFileInParseThread } = await load('compiler/checker-grammar.js');
const { messageTexts } = await load('compiler/diagnostic-messages.js');
const { SourceFileMetadata } = await load('compiler/program-utilities.js');
const { parseSourceFile } = await load('compiler/parser.js');

// A diagnostic's message is its index in the generated table of messages.
const messages = messageTexts.split('\n');

/** Parses `text` as `/p/a.ts` and runs the grammar walk of a parse thread with `options`. */
function check(text, options) {
  const fileName = '/p/a.ts';
  const file = parseSourceFile(fileName, text, new ParseOptions(fileName, 0, { jsx: false, force: false }));
  // A declaration file in no package: the metadata `FileLoader` would hand the walk.
  checkGrammarSourceFileInParseThread(file, options, new SourceFileMetadata('', '', 0));
  return file.grammarDiagnostics.map((d) => messages[d.message]);
}

test('a legacy-decorated class with a static private member reports the decorator error', () => {
  const text = [
    'function decorator(value: any): any { return value; }',
    '@decorator',
    'class C {',
    '  static #x = 1;',
    '}',
    '',
  ].join('\n');
  assert.deepEqual(check(text, { experimentalDecorators: true }), [
    "Class decorators can't be used with static private identifier. Consider removing the experimental decorator.",
  ]);
});

test('the error does not depend on where the decorator sits among the modifiers', () => {
  const text = [
    'function decorator(value: any): any { return value; }',
    'export @decorator class C {',
    '  static #x = 1;',
    '}',
    '',
  ].join('\n');
  assert.deepEqual(check(text, { experimentalDecorators: true }), [
    "Class decorators can't be used with static private identifier. Consider removing the experimental decorator.",
  ]);
});

test('without legacy decorators a static private member is allowed with a decorator', () => {
  const text = [
    'function decorator(value: any): any { return value; }',
    '@decorator',
    'class C {',
    '  static #x = 1;',
    '}',
    '',
  ].join('\n');
  assert.deepEqual(check(text, {}), []);
});
