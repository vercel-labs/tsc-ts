// What a session's files keep for the next client of a `--listen` server: the node_modules link mappings while a snapshot is kept to resume, so a change reported by a linked package's
// real path invalidates the linked file too.
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import test from 'node:test';

const dist = resolve(dirname(fileURLToPath(import.meta.url)), '../dist/tsc-ts/src');
const skip = !existsSync(resolve(dist, 'api/backend.js')) && 'run npm run build';
const { SessionFiles } = skip ? {} : await import(pathToFileURL(resolve(dist, 'api/backend.js')).href);

const options = { jsx: false, force: false };

test('a kept snapshot keeps the link mapping a real-path change invalidates through', { skip }, () => {
  const files = new SessionFiles((path) => path, true);
  const fake = {
    readFile: () => 'export const linked = 1;\n',
    fileExists: () => true,
    realpath: () => '/pkgs/linked/src/entry.ts',
  };
  const linked = '/proj/node_modules/linked/src/entry.ts';
  files.readFile(fake, linked, linked);
  assert.deepEqual(files.invalidate(['/pkgs/linked/src/entry.ts'], false), ['/pkgs/linked/src/entry.ts', linked]);
  // The client disconnects and the server keeps its newest snapshot for the next client to resume.
  files.resetForClient(true);
  assert.deepEqual(
    files.invalidate(['/pkgs/linked/src/entry.ts'], false),
    ['/pkgs/linked/src/entry.ts', linked],
    'a change to the linked package by its real path still invalidates the linked file',
  );
  // A client that does not resume drops the mapping with the kept project, as a new server has none.
  files.resetForClient(false);
  assert.deepEqual(files.invalidate(['/pkgs/linked/src/entry.ts'], false), ['/pkgs/linked/src/entry.ts']);
});
