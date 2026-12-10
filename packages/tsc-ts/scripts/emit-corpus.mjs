// Compares JavaScript emit with tsgo's on TypeScript's test cases, comparing every output file.
// Files are emitted in batches without type checking or resolving other files, targeting
// ESNext unless a set names a target, as ES modules, CommonJS or node16/nodenext, with JSX
// preserved unless a set transforms it. Most sets put each file of a test case in a directory
// of its own; the `packages` sets keep a test case's files together at the paths it gives
// them, so package.json `type` and imports between its files apply.
//
// Usage: node scripts/emit-corpus.mjs [--native BINARY] [--jobs N] [--limit N] [--sets A,B] [DIR|FILE ...]
// A native BINARY needs a large stack for the deeply nested cases: run `ulimit -s unlimited` first.
import { writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { cases, listFiles, materialize } from '../tests/parser-cases.mjs';
import {
  buildEmitDriver,
  compareEmits,
  compareUnitAlone,
  emittable,
  isCommonJSHang,
  materializeGrouped,
} from '../tests/emit-cases.mjs';
import { tempDir } from '../tests/temp.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : fallback;
};
const jobs = Number(option('--jobs', 12));
const limit = Number(option('--limit', Infinity));
const sets = option('--sets', undefined);
const valued = new Set(['--native', '--jobs', '--limit', '--sets']);
const inputs = args.filter((a, i) => !a.startsWith('--') && !valued.has(args[i - 1]));
if (inputs.length === 0) inputs.push(join(cases, 'compiler'), join(cases, 'conformance'));

const native = option('--native', undefined);
const command = native !== undefined ? [resolve(native)] : buildEmitDriver();
const testFiles = inputs.flatMap(listFiles);
const { paths } = materialize(testFiles, 'tsc-ts-emit-cases-');
const units = paths.filter((unit) => emittable.test(unit.path)).slice(0, limit);
const unitsRoot = dirname(dirname(units[0].path));
const unitOf = (path) => path.split('/')[0];
const confirmTimeout = Number(process.env.EMIT_CONFIRM_TIMEOUT ?? 60_000);
const groupedRoot = tempDir('tsc-ts-emit-packages-');
const groupedUnits = materializeGrouped(testFiles, groupedRoot).slice(0, limit);

// Test cases whose emit depends on what only the checker knows, listed rather than counted.
const checkerDependent = new Map([
  // Type-only-ness of a namespace re-export's members, from the checker's alias links.
  ['conformance/externalModules/typeOnly/exportNamespace8.ts', 'type-only re-export chain'],
  ['conformance/externalModules/typeOnly/importEquals1.ts', 'type-only re-export chain'],
  // The default import of an ES module's `module.exports` export from CommonJS.
  ['conformance/node/esmModuleExports3.ts', 'module.exports export of an ES module'],
]);
const checkerDependentReason = (source) => {
  for (const [name, reason] of checkerDependent) if (source.endsWith('/' + name)) return reason;
  return undefined;
};

let failed = false;
for (const [label, flags] of [
  ['sourceMap', ['--sourceMap']],
  ['removeComments', ['--removeComments']],
  ['inline', ['--inlineSourceMap', '--inlineSources', '--newLine', 'crlf', '--emitBOM']],
  ['roots', ['--sourceMap', '--sourceRoot', 'https://example.com/src', '--mapRoot', 'maps']],
  ['commonjs', ['--module', 'commonjs', '--sourceMap']],
  ['commonjsHelpers', ['--module', 'commonjs', '--importHelpers', '--removeComments']],
  ['node16', ['--module', 'node16']],
  ['nodenext', ['--module', 'nodenext', '--sourceMap']],
  ['preserve', ['--module', 'preserve']],
  ['commonjsPackages', ['--module', 'commonjs']],
  ['node16Packages', ['--module', 'node16']],
  ['nodenextPackages', ['--module', 'nodenext', '--sourceMap']],
  ['es2015', ['--target', 'es2015']],
  ['es2015Commonjs', ['--target', 'es2015', '--module', 'commonjs']],
  ['es2015Helpers', ['--target', 'es2015', '--module', 'commonjs', '--importHelpers', '--removeComments']],
  ['es2016', ['--target', 'es2016', '--sourceMap']],
  ['es2017', ['--target', 'es2017', '--sourceMap']],
  ['es2018', ['--target', 'es2018']],
  ['es2019', ['--target', 'es2019']],
  ['es2020', ['--target', 'es2020', '--sourceMap']],
  ['es2021', ['--target', 'es2021']],
  ['es2021Define', ['--target', 'es2021', '--useDefineForClassFields', 'true']],
  ['es2022', ['--target', 'es2022', '--sourceMap']],
  ['es2022NoDefine', ['--target', 'es2022', '--useDefineForClassFields', 'false']],
  ['esnextNoDefine', ['--target', 'esnext', '--useDefineForClassFields', 'false']],
  ['es2017Helpers', ['--target', 'es2017', '--module', 'commonjs', '--importHelpers']],
  ['legacyDecorators', ['--experimentalDecorators', '--sourceMap']],
  ['legacyDecoratorsCommonjs', ['--experimentalDecorators', '--module', 'commonjs', '--importHelpers']],
  ['decoratorMetadata', ['--experimentalDecorators', '--emitDecoratorMetadata']],
  [
    'decoratorMetadataCommonjs',
    ['--experimentalDecorators', '--emitDecoratorMetadata', '--module', 'commonjs', '--sourceMap'],
  ],
  ['legacyDecoratorsES2015', ['--experimentalDecorators', '--target', 'es2015']],
  ['esDecoratorsNoDefine', ['--useDefineForClassFields', 'false', '--module', 'commonjs']],
  ['react', ['--jsx', 'react', '--sourceMap']],
  ['reactCommonjs', ['--jsx', 'react', '--module', 'commonjs']],
  ['reactJsx', ['--jsx', 'react-jsx']],
  ['reactJsxCommonjs', ['--jsx', 'react-jsx', '--module', 'commonjs', '--sourceMap']],
  ['reactJsxDev', ['--jsx', 'react-jsxdev']],
  ['reactNative', ['--jsx', 'react-native']],
  ['reactEs2017', ['--jsx', 'react', '--target', 'es2017']],
]) {
  if (sets !== undefined && !sets.split(',').includes(label)) continue;
  const commonJS = flags.includes('--module');
  const grouped = label.endsWith('Packages');
  const root = grouped ? groupedRoot : unitsRoot;
  const setUnits = (grouped ? groupedUnits : units).filter((u) => !commonJS || !isCommonJSHang(u));
  const result = await compareEmits(
    command,
    root,
    setUnits.map((u) => u.path),
    flags,
    jobs,
  );
  const byUnit = new Map(setUnits.map((u) => [u.path.slice(root.length + 1).split('/')[0], u.source]));
  const failures = result.failures.filter((unit) => checkerDependentReason(byUnit.get(unit)) === undefined);
  const dependent = result.failures.filter((unit) => checkerDependentReason(byUnit.get(unit)) !== undefined);
  // Confirm every failed unit with both compilers alone: a shared batch process can change the output,
  // and a unit that never finishes is a hang rather than a difference.
  const setUnitsByUnit = new Map();
  for (const unit of setUnits) {
    const key = unitOf(relative(root, unit.path));
    const list = setUnitsByUnit.get(key);
    if (list === undefined) setUnitsByUnit.set(key, [unit.path]);
    else list.push(unit.path);
  }
  const differing = [];
  let batchOnly = 0;
  let timedOut = 0;
  let crashed = 0;
  for (const unit of failures) {
    const outcome = await compareUnitAlone(command, root, setUnitsByUnit.get(unit), flags, confirmTimeout);
    if (outcome === 'match') batchOnly++;
    else if (outcome === 'timeout') timedOut++;
    else if (outcome === 'crash') crashed++;
    else differing.push(unit);
  }
  const compared = result.units - result.unsupported - dependent.length - result.crashes.length;
  console.log(
    `${label}: ${compared - differing.length - timedOut - crashed}/${compared} match (${result.unsupported} units use unsupported syntax, ${dependent.length} need the checker, ${result.crashes.length} crash tsgo, ${batchOnly} differ only in a batch, ${timedOut} timed out, ${crashed} crashed)`,
  );
  for (const unit of dependent)
    console.log(`  needs the checker (${checkerDependentReason(byUnit.get(unit))}): ${byUnit.get(unit)}`);
  if (process.env.EMIT_FAILURES !== undefined)
    writeFileSync(process.env.EMIT_FAILURES + '.' + label, differing.map((unit) => byUnit.get(unit)).join('\n') + '\n');
  for (const unit of differing.slice(0, 15)) console.log(`  ${byUnit.get(unit)} > ${join(root, unit)}`);
  if (differing.length > 0 || timedOut > 0 || crashed > 0) failed = true;
}
process.exitCode = failed ? 1 : 0;
