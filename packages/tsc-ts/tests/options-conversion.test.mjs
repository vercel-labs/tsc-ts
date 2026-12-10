// The API's CompilerOptions conversions carry every option both ways; keep the 7.1 additions from
// being dropped, which would make a setting reachable from the command line but not from the API.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '..');
const modulePath = join(root, 'dist/tsc-ts/src/library/options.js');
const skip = !existsSync(modulePath) && 'run npm run build';

test('the API option conversions keep disableDynamicImportExtensionRewriting', { skip }, async () => {
  const { compilerOptionsOf, compilerOptionsFromApi } = await import(pathToFileURL(modulePath).href);
  for (const value of [true, false]) {
    assert.equal(
      compilerOptionsOf({ disableDynamicImportExtensionRewriting: value }).disableDynamicImportExtensionRewriting,
      value,
    );
    assert.equal(
      compilerOptionsFromApi({ disableDynamicImportExtensionRewriting: value }).disableDynamicImportExtensionRewriting,
      value,
    );
  }
  assert.equal(compilerOptionsOf({}).disableDynamicImportExtensionRewriting, undefined);
  assert.equal(compilerOptionsFromApi({}).disableDynamicImportExtensionRewriting, undefined);
});
