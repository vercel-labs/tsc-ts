// The installed scriptc platform package, the reference tsc that tsc-ts is compared with, and the tsc-ts
// under test.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const scope = resolve('../../node_modules/@scriptc');
const platform = existsSync(scope) ? readdirSync(scope).find((name) => name.startsWith('cli-')) : undefined;

export const scriptcDist = platform === undefined ? undefined : join(scope, platform, 'dist');
/**
 * TypeScript's tsc at the pinned upstream with its lib files next to it, as its npm package has them
 * (`npm run build:oracle` builds it into packages/tsgo/dist/typescript).
 */
export const typescriptLib = resolve('../tsgo/dist/typescript');

/**
 * Why the API tests that compare responses with the reference tsc --api skip, when the pinned reference
 * is TypeScript 7.1.1-rc: its session protocol types project handles and changed some reply shapes,
 * which the API step ports. The library and Node/native API tests that do not talk to the reference
 * still run.
 */
const pinnedUpstream = JSON.parse(readFileSync(resolve('../../upstream.json'), 'utf8')).commit;
export const apiProtocolSkip =
  pinnedUpstream === '75280642094620aaa7fa01077be1f456d0178655'
    ? 'needs the 7.1.1-rc API session protocol (API step)'
    : undefined;

/**
 * Why the scriptc build test skips when scriptc bundles a different TypeScript than the pinned upstream:
 * scriptc's checker client decodes the API's binary AST with the SyntaxKind table of the TypeScript it
 * ships, so when the pinned upstream renumbers kinds (7.1.1-rc removed ImmediateKeyword and split
 * CaseOrDefaultClause) it rejects tsc-ts's root file as "not a source file". The comparison is only
 * meaningful when both sides speak the same AST, so skip until scriptc ships the pinned upstream.
 */
const bundled = scriptcDist === undefined ? undefined : join(scriptcDist, 'lib/typescript/package.json');
const bundledTypescript =
  bundled !== undefined && existsSync(bundled)
    ? JSON.parse(readFileSync(bundled, 'utf8'))
    : undefined;
export const scriptcProtocolSkip =
  bundledTypescript !== undefined && bundledTypescript.gitHead !== pinnedUpstream
    ? `needs a scriptc release built against TypeScript ${pinnedUpstream.slice(0, 7)} (installed scriptc bundles ${bundledTypescript.version} at ${String(bundledTypescript.gitHead).slice(0, 7)})`
    : undefined;

// TSC_TS_BIN names a native tsc-ts executable, relative to the repository
// root; otherwise tests run the Node build.
const main = resolve('dist/tsc-ts/src/main.js');
const bin = process.env.TSC_TS_BIN ? resolve('../..', process.env.TSC_TS_BIN) : undefined;

export const tscTs = bin === undefined ? [process.execPath, '--stack-size=16000', main] : [bin];
export const tscTsMissing =
  bin === undefined
    ? !existsSync(main) && 'run npm run build'
    : !existsSync(bin) && `${process.env.TSC_TS_BIN} does not exist`;
