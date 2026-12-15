import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { compileSources, tempDir } from './temp.mjs';

const root = resolve(import.meta.dirname, '..');
const repo = resolve(root, '../..');
const oracle = resolve(repo, 'packages/tsgo/dist/scan-oracle');

// A pattern that spans a line separator (U+2028) or a paragraph separator (U+2029) is one regular
// expression literal, as it is for the reference scanner, which ends a body only at a line feed or a
// carriage return. A line feed and a carriage return still end it.
const source = [
  'const a = /x\u2028y/;',
  'const b = /x\u2029y/;',
  'const c = /[x\u2028y]/;',
  'const d = /x\u2028y/g;',
  'const e = /x\ny/;',
  'const f = /x\ry/;',
  '',
].join('\n');

function run(argv) {
  return new Promise((done) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'inherit'] });
    const chunks = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.on('close', () => done(Buffer.concat(chunks).toString()));
  });
}

/** The value of each `R/` line, the rescan of a slash as a regular expression. */
function rescannedLiterals(output) {
  return output
    .split('\n')
    .filter((line) => line.startsWith('R/ '))
    .map((line) => line.slice(line.lastIndexOf(' ') + 1));
}

test(
  'a regular expression body spans a line or paragraph separator',
  { skip: !existsSync(oracle) && 'needs upstream sources and the scan oracle' },
  async () => {
    const out = compileSources('tsc-ts-scan-regex-', ['drivers/scan.ts']);
    const driver = [process.execPath, join(out, 'drivers/scan.js')];
    const file = join(tempDir('tsc-ts-scan-regex-case-'), 'case.ts');
    writeFileSync(file, source);
    // Tokens, values, flags and scanner errors, in the modes that rescan a slash token.
    for (const flags of [['--rescan'], ['--rescan', '--full'], ['--rescan', '--trivia']]) {
      const [mine, theirs] = await Promise.all([run([...driver, file, ...flags]), run([oracle, file, ...flags])]);
      assert.equal(mine, theirs, `scan ${flags.join(' ')}`);
    }
    // A separator inside the body leaves the literal whole; a line feed or carriage return ends it.
    const literals = rescannedLiterals(await run([...driver, file, '--rescan', '--full']));
    for (const value of ['"/x\\u2028y/"', '"/x\\u2029y/"', '"/[x\\u2028y]/"', '"/x\\u2028y/g"']) {
      assert.ok(literals.includes(value), `${value} is one literal: ${JSON.stringify(literals)}`);
    }
    assert.equal(
      literals.filter((value) => value === '"/x"').length,
      2,
      `a line feed and a carriage return end the body: ${JSON.stringify(literals)}`,
    );
  },
);
