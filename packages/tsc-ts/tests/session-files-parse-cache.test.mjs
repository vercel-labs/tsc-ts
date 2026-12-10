// What a session's files keep for the next client of a `--listen` server: the parsed files, so a project opened afresh reuses the syntax trees of files whose text is unchanged.
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import test from 'node:test';

const dist = resolve(dirname(fileURLToPath(import.meta.url)), '../dist/tsc-ts/src');
const skip = !existsSync(resolve(dist, 'api/backend.js')) && 'run npm run build';
const { SessionFiles } = skip ? {} : await import(pathToFileURL(resolve(dist, 'api/backend.js')).href);

const options = { jsx: false, force: false };

test('an unkept client project still leaves its parsed files for the next project', { skip }, () => {
  const files = new SessionFiles((path) => path, true);
  const first = files.sourceFile('/proj/a.ts', '/proj/a.ts', options, 'export const a = 1;\n');
  // The next client does not resume the kept snapshot: its project is freed, the parse cache is not.
  files.resetForClient(false);
  files.retain([], [], true);
  const again = files.sourceFile('/proj/a.ts', '/proj/a.ts', options, 'export const a = 1;\n');
  assert.equal(again, first, 'the unchanged file keeps its parsed syntax tree');
  // A different text is parsed: the cache is keyed by the text it was parsed from.
  const edited = files.sourceFile('/proj/a.ts', '/proj/a.ts', options, 'export const a = 2;\n');
  assert.notEqual(edited, first);
});
