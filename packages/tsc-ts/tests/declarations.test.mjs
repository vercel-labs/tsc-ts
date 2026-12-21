import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative, sep } from 'node:path';
import { cases, listFiles, materialize, run } from './parser-cases.mjs';
import { baseFlags, buildEmitDriver, emittable, tsgo } from './emit-cases.mjs';
import {
  compareDeclarations,
  declarationFlagSets,
  isolatedDeclarationErrorDivergences,
  summarize,
} from './declaration-cases.mjs';
import { tempDir } from './temp.mjs';

const command = buildEmitDriver();

/** Emits declarations for `files` (name to text) and returns the outputs and stdout. */
async function emit(files, flags = []) {
  const dir = tempDir('tsc-ts-declarations-test-');
  const paths = [];
  for (const [name, text] of Object.entries(files)) {
    const path = join(dir, 'src', name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    paths.push(path);
  }
  const out = join(dir, 'out');
  const args = [...baseFlags, '--declaration', '--emitDeclarationOnly', ...flags, '--rootDir', join(dir, 'src')];
  const result = await run([...command, ...args, '--outDir', out, ...paths]);
  const read = (name) => {
    const path = join(out, name);
    return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
  };
  return { read, stdout: result.stdout.toString() };
}

test('declarations keep exported shapes and drop implementations', async () => {
  const { read } = await emit({
    'a.ts': [
      'import { Foo } from "./foo";',
      'import type { Bar } from "./bar";',
      'interface Hidden { x: number }',
      'export function f(a: Foo, b = 1): Hidden { return null as any; }',
      "export const c = 1, d = 's', e = -1n, h = 0x10, i = `t`;",
      'export let g = { a: 1, b: [1, 2] as const };',
      'export class K { private x = 1; #y = 2; constructor(public p: string, private q?: number) {} get z(): number { return 1 } set z(v) {} m() { return 1 } }',
      'export default function () {}',
      'namespace N { export const x: number = 1; }',
      '/** doc */',
      'export type T<U> = U[];',
      '',
    ].join('\n'),
  });
  assert.equal(
    read('a.d.ts'),
    [
      'import { Foo } from "./foo";',
      'interface Hidden {',
      '    x: number;',
      '}',
      'export declare function f(a: Foo, b?: number): Hidden;',
      'export declare const c = 1, d = "s", e = -1n, h = 16, i = "t";',
      'export declare let g: {',
      '    a: number;',
      '    b: readonly [1, 2];',
      '};',
      'export declare class K {',
      '    #private;',
      '    p: string;',
      '    private q?;',
      '    private x;',
      '    constructor(p: string, q?: number | undefined);',
      '    get z(): number;',
      '    set z(v: number);',
      '    m(): number;',
      '}',
      'export default function (): void;',
      '/** doc */',
      'export type T<U> = U[];',
      'export {};',
      '',
    ].join('\n'),
  );
});

test('declarations stop at a recursive array alias whose type arguments grow', async () => {
  const { read, stdout } = await emit({
    'globals.ts': 'interface Array<T> { length: number; }\n',
    'grow.ts': ['export function f() {', '  type R<T> = R<T[]>[];', '  return null! as R<number>;', '}', ''].join('\n'),
  });
  assert.equal(read('grow.d.ts'), undefined);
  assert.match(stdout, /error TS7056:/);
});

test('declarations write inferred types from the checker', async () => {
  const { read, stdout } = await emit({
    'e.ts': [
      'function make() { return { a: 1, b: "x" }; }',
      'export const made = make();',
      'export function pick(x: number) { return x > 1 ? "a" : 3; }',
      'class Hidden {}',
      'export const hidden = new Hidden();',
      'export const tuple = [1, "s"] as const;',
      '',
    ].join('\n'),
  });
  assert.equal(
    read('e.d.ts'),
    [
      'export declare const made: {',
      '    a: number;',
      '    b: string;',
      '};',
      'export declare function pick(x: number): "a" | 3;',
      'declare class Hidden {',
      '}',
      'export declare const hidden: Hidden;',
      'export declare const tuple: readonly [1, "s"];',
      'export {};',
      '',
    ].join('\n'),
  );
  assert.equal(stdout, '');
});

test('declarations evaluate enums and keep overload signatures', async () => {
  const { read } = await emit({
    'b.ts': [
      'export enum E { A = 1, B, C = A << 2, D = "x".length, F = "s" }',
      'function g(a: string): string;',
      'function g(a: number): number;',
      'function g(a: any) { return a; }',
      'export { g };',
      'export declare namespace M { const z: number; }',
      '',
    ].join('\n'),
  });
  assert.equal(
    read('b.d.ts'),
    [
      'export declare enum E {',
      '    A = 1,',
      '    B = 2,',
      '    C = 4,',
      '    D,',
      '    F = "s"',
      '}',
      'declare function g(a: string): string;',
      'declare function g(a: number): number;',
      'export { g };',
      'export declare namespace M {',
      '    const z: number;',
      '}',
      '',
    ].join('\n'),
  );
});

test('enum members with a negative zero initializer emit 0', async () => {
  const { read } = await emit({
    'e.ts': 'export enum E { A = -0, B = 0, C = -1, D = -0.5, F = -(0) }\n',
  });
  assert.equal(
    read('e.d.ts'),
    ['export declare enum E {', '    A = 0,', '    B = 0,', '    C = -1,', '    D = -0.5,', '    F = 0', '}', ''].join(
      '\n',
    ),
  );
});

test('isolatedDeclarations reports types that need inference and blocks the output', async () => {
  const { read, stdout } = await emit(
    { 'c.ts': 'export function f() { return Math.random(); }\nexport const ok = 1;\n' },
    ['--isolatedDeclarations'],
  );
  assert.equal(read('c.d.ts'), undefined);
  // As tsc: a single return whose type needs inference leaves the signature unannotated.
  assert.match(
    stdout,
    /c\.ts\(1,17\): error TS9007: Function must have an explicit return type annotation with --isolatedDeclarations/,
  );
});

/** Diagnostic lines with the temporary directory's path removed. */
function diagnosticLines(stdout) {
  return stdout
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => line.slice(line.lastIndexOf('/') + 1));
}

test('isolatedDeclarations reports a return type that needs inference on the signature', async () => {
  // A single return whose type the checker infers leaves the signature without a return type, so
  // tsc reports TS9007 on the function or arrow and TS9008 on the method, not the expression.
  const { read, stdout } = await emit(
    {
      'a.ts': [
        'declare const num: number;',
        'export function singleReturn() { return Math.random(); }',
        'export function identifier() { return num; }',
        'export function operator() { return 1 + 1; }',
        'export const arrow = () => Math.random();',
        'export const fnExpression = function inner() { return Math.random(); };',
        'export class C {',
        '  method() { return Math.random(); }',
        '  field = () => Math.random();',
        '  get single() { return Math.random(); }',
        '  set single(value) {}',
        '  get multiple(x: boolean) { if (x) return 1; return 2; }',
        '  set multiple(value) {}',
        '}',
        'export const object = { method() { return Math.random(); } };',
        'export function literal() { return 1; }',
        'export function objectLiteral() { return { a: 1 }; }',
        'export function asserted() { return (1 as number); }',
        '',
      ].join('\n'),
    },
    ['--isolatedDeclarations'],
  );
  // No output for a file with errors.
  assert.equal(read('a.d.ts'), undefined);
  const functionError = (line, column) =>
    `a.ts(${line},${column}): error TS9007: Function must have an explicit return type annotation with --isolatedDeclarations.`;
  const methodError = (line, column) =>
    `a.ts(${line},${column}): error TS9008: Method must have an explicit return type annotation with --isolatedDeclarations.`;
  const accessorError = (line, column) =>
    `a.ts(${line},${column}): error TS9009: At least one accessor must have an explicit type annotation with --isolatedDeclarations.`;
  assert.deepEqual(diagnosticLines(stdout), [
    functionError(2, 17),
    functionError(3, 17),
    functionError(4, 17),
    functionError(5, 22),
    functionError(6, 38),
    methodError(8, 3),
    functionError(9, 11),
    // One TS9009 for the accessors, on the getter, for a single return and for several.
    accessorError(10, 7),
    accessorError(12, 7),
    methodError(15, 25),
  ]);
});

test('isolatedDeclarations keeps reporting an expression inside a returned type', async () => {
  // A returned type that is written, but has a part that needs inference, reports that part.
  const { read, stdout } = await emit(
    {
      'b.ts': [
        'export function array() { return [1, 2]; }',
        'export function property() { return { a: Math.random() }; }',
        'export function classExpression() { return class {}; }',
        'export function spread() { return { ...{ a: 1 } }; }',
        'export function shorthand() { const a = 1; return { a }; }',
        '',
      ].join('\n'),
    },
    ['--isolatedDeclarations'],
  );
  assert.equal(read('b.d.ts'), undefined);
  assert.deepEqual(diagnosticLines(stdout), [
    'b.ts(1,34): error TS9017: Only const arrays can be inferred with --isolatedDeclarations.',
    "b.ts(2,42): error TS9013: Expression type can't be inferred with --isolatedDeclarations.",
    'b.ts(3,44): error TS9022: Inference from class expressions is not supported with --isolatedDeclarations.',
    "b.ts(4,37): error TS9015: Objects that contain spread assignments can't be inferred with --isolatedDeclarations.",
    "b.ts(5,53): error TS9016: Objects that contain shorthand properties can't be inferred with --isolatedDeclarations.",
  ]);
});

/** TypeScript 5.9's command line, which the port's declaration errors are compared with. */
function tsc59Path() {
  try {
    return join(dirname(createRequire(import.meta.url).resolve('typescript-5.9')), 'tsc.js');
  } catch {
    return 'unresolved-typescript-5.9';
  }
}
const tsc59 = tsc59Path();

test(
  'isolatedDeclarations matches tsc 5.9 on inferred return types',
  { skip: !existsSync(tsc59) && 'needs typescript-5.9' },
  async () => {
    // Every shape of function that can leave its return type to the checker, and the returned
    // types that are written with the parts that need inference reported instead.
    const files = {
      'a.ts': [
        'declare const num: number;',
        'declare const flag: boolean;',
        'export function call() { return Math.random(); }',
        'export function identifier() { return num; }',
        'export function operator() { return 1 + 1; }',
        'export function conditional() { return flag ? 1 : 2; }',
        'export function returned() { return (1 as number); }',
        'export function literal() { return 1; }',
        'export function objectLiteral() { return { a: 1 }; }',
        'export function array() { return [1, 2]; }',
        'export function arrayConst() { return [1, 2] as const; }',
        'export function member() { return { a: Math.random() }; }',
        'export function classExpression() { return class {}; }',
        'export function multiple(x: boolean) { if (x) return 1; return 2; }',
        'export function none() { return; }',
        'export async function asyncReturn() { return 1; }',
        'export const arrow = () => Math.random();',
        'export const named = function inner() { return Math.random(); };',
        'export class C {',
        '  method() { return Math.random(); }',
        '  field = () => Math.random();',
        '  get accessor() { return Math.random(); }',
        '  get pair() { return Math.random(); }',
        '  set pair(value) {}',
        '  get pairs(x: boolean) { if (x) return 1; return 2; }',
        '  set pairs(value) {}',
        '}',
        'export const object = { method() { return Math.random(); } };',
        '',
      ].join('\n'),
    };
    const dir = tempDir('tsc-ts-declarations-tsc59-');
    const sources = [];
    for (const [name, text] of Object.entries(files)) {
      const path = join(dir, 'src', name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
      sources.push(path);
    }
    // `--allowJs` can't be combined with `--isolatedDeclarations` in tsc 5.9, and the fixture is TypeScript.
    const settings = [
      '--noCheck',
      '--noResolve',
      '--noLib',
      '--target',
      'esnext',
      '--module',
      'esnext',
      '--jsx',
      'preserve',
    ];
    const [mine, theirs] = await Promise.all([
      run([
        ...command,
        ...baseFlags,
        '--declaration',
        '--emitDeclarationOnly',
        '--isolatedDeclarations',
        '--rootDir',
        join(dir, 'src'),
        '--outDir',
        join(dir, 'mine'),
        ...sources,
      ]),
      run([
        process.execPath,
        tsc59,
        ...settings,
        '--declaration',
        '--emitDeclarationOnly',
        '--isolatedDeclarations',
        '--rootDir',
        join(dir, 'src'),
        '--outDir',
        join(dir, 'theirs'),
        ...sources,
      ]),
    ]);
    // Only the declaration errors: tsc also reports the globals --noLib takes away.
    const declarationErrors = (result) =>
      result.stdout
        .toString()
        .split('\n')
        .filter((line) => /error TS9\d{3}: /.test(line))
        .map((line) => line.slice(line.lastIndexOf('/') + 1));
    const expected = declarationErrors(theirs);
    assert.ok(expected.length >= 10, `tsc 5.9 reports the errors: ${JSON.stringify(expected)}`);
    assert.deepEqual(declarationErrors(mine), expected);
  },
);

test('stripInternal removes @internal declarations', async () => {
  const { read } = await emit(
    {
      'd.ts':
        'export interface I {\n    /** @internal */ hidden: string;\n    shown: number;\n}\n/** @internal */\nexport function f(): void {}\n',
    },
    ['--stripInternal'],
  );
  assert.equal(read('d.d.ts'), 'export interface I {\n    shown: number;\n}\n');
});

test(
  'expando assignments with late-bound names in a script match tsgo',
  { skip: !existsSync(tsgo) && 'needs packages/tsgo/dist/tsgo' },
  async () => {
    // Without type checking, nothing has bound the host functions' members before declaration emit.
    // tsgo needs JavaScript output here: with --emitDeclarationOnly it panics.
    const dir = tempDir('tsc-ts-declarations-expando-');
    const source = join(dir, 'a.ts');
    writeFileSync(
      source,
      [
        'const t = "test" as const;',
        'const k = "key";',
        'const f = () => {};',
        'f[t] = true;',
        'function g() {}',
        'g[t] = "s";',
        'const h = function () {};',
        'h[k] = 1;',
        'h[k] = 2;',
        'h.other = f[t];',
        '',
      ].join('\n'),
    );
    const args = [...baseFlags, '--declaration', '--rootDir', dir];
    const [theirs, mine] = await Promise.all([
      run([tsgo, ...args, '--outDir', join(dir, 'expected'), source]),
      run([...command, ...args, '--outDir', join(dir, 'actual'), source]),
    ]);
    assert.equal(mine.stderr.toString(), '');
    // The emit driver doesn't report the missing global types --noLib causes.
    const errors = (r) =>
      r.stdout
        .toString()
        .split('\n')
        .filter((line) => line !== '' && !line.includes('TS2318'));
    assert.deepEqual(errors(mine), errors(theirs));
    const expected = readFileSync(join(dir, 'expected/a.d.ts'), 'utf8');
    assert.match(expected, /declare namespace f \{\n {4}var test: boolean;\n\}/);
    assert.equal(readFileSync(join(dir, 'actual/a.d.ts'), 'utf8'), expected);
  },
);

/** Emits declarations for `files` (name to lines) with tsgo and tsc-ts, and returns both outputs of `name`. */
async function emitBoth(files, name, flags) {
  const dir = tempDir('tsc-ts-declarations-undefined-');
  const sources = Object.entries(files).map(([file, lines]) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), [...lines, ''].join('\n'));
    return join(dir, file);
  });
  const args = [...flags, '--declaration', '--emitDeclarationOnly', '--rootDir', dir];
  const [, mine] = await Promise.all([
    run([tsgo, ...args, '--outDir', join(dir, 'expected'), ...sources]),
    run([...command, ...args, '--outDir', join(dir, 'actual'), ...sources]),
  ]);
  assert.equal(mine.stderr.toString(), '');
  const read = (out) => readFileSync(join(dir, out, name), 'utf8');
  return { expected: read('expected'), actual: read('actual') };
}

/**
 * Emits declarations for `files` with tsc-ts and returns the file `name`, for cases where tsc-ts
 * prints what TypeScript 7.1 prints and tsc 7.0.2 printed otherwise.
 */
async function emitTscTs(files, name, flags) {
  const dir = tempDir('tsc-ts-declarations-undefined-');
  const sources = Object.entries(files).map(([file, lines]) => {
    writeFileSync(join(dir, file), [...lines, ''].join('\n'));
    return join(dir, file);
  });
  const args = [...flags, '--declaration', '--emitDeclarationOnly', '--rootDir', dir];
  const result = await run([...command, ...args, '--outDir', join(dir, 'actual'), ...sources]);
  assert.equal(result.stderr.toString(), '');
  return readFileSync(join(dir, 'actual', name), 'utf8');
}

test(
  'a literal that subtype reduction drops gives no property to a missing name',
  { skip: !existsSync(tsgo) && 'needs packages/tsgo/dist/tsgo' },
  async () => {
    // The return type drops the third literal, whose widened type is the first one's, so the second
    // literal's `after?: undefined` and `text?: undefined` take the first literal's properties and come
    // before its own (the third literal's would come after them).
    const { expected, actual } = await emitBoth(
      {
        'a.ts': [
          'export enum E { A, B, C }',
          'export function rule(x: number) {',
          "  if (x === 0) return { before: 'a', after: 'b', action: { kind: E.C, text: ' * ' } };",
          "  if (x === 1) return { previous: 'c', before: 'd', action: { kind: E.B } };",
          "  return { before: 'e', after: 'f', action: { kind: E.C, text: '\\t' } };",
          '}',
        ],
      },
      'a.d.ts',
      baseFlags,
    );
    assert.match(expected, /\| \{\n {4}after\?: undefined;\n {4}previous: string;/);
    assert.match(expected, /action: \{\n {8}text\?: undefined;\n {8}kind: E;/);
    assert.equal(actual, expected);
  },
);

test(
  'a JavaScript static member with JSDoc @private declares private static',
  { skip: !existsSync(tsgo) && 'needs packages/tsgo/dist/tsgo' },
  async () => {
    const { expected, actual } = await emitBoth(
      {
        'a.js': ['export class C {', '  /** @private */', '  static x = 1;', '}'],
      },
      'a.d.ts',
      baseFlags,
    );
    assert.match(expected, /private static x;/);
    assert.equal(actual, expected);
  },
);

test('literals are dropped by widened type only where the syntax shows it', async () => {
  // TypeScript 7.1's output. tsc 7.0.2 put merged's first `b?: undefined` before `a`, as the
  // first `b` property its checker widened.
  const actual = await emitTscTs(
    {
      'e.ts': ['export enum E { A, B, C }'],
      'a.ts': [
        "import { E } from './e';",
        "type K = { kind: 'x' | 'y'; t?: string; u?: number };",
        // Different members of an imported enum widen to the enum: the third literal is the first's.
        'export function rule(x: number) {',
        "  if (x === 0) return { before: 'a', after: 'b', action: { kind: E.C, text: ' * ' } };",
        "  if (x === 1) return { previous: 'c', before: 'd', action: { kind: E.B } };",
        "  return { before: 'e', after: 'f', action: { kind: E.A, text: '\\t' } };",
        '}',
        // The same reference narrowed to other types: the third literal stays.
        'export function narrowed(v: string | number, x: number) {',
        "  if (typeof v === 'string') return { a: v, b: 1 };",
        "  if (x === 1) return { c: 'c', a: 1 };",
        '  return { a: v, b: 2 };',
        '}',
        // `satisfies` keeps the literal types of the properties: the third literal stays.
        'export function kept(x: number) {',
        "  if (x === 0) return { kind: 'x', t: 'a' } satisfies K;",
        "  if (x === 1) return { kind: 'y', u: 1 } satisfies K;",
        "  return { kind: 'y', t: 'b' } satisfies K;",
        '}',
        // A namespace merged with an enum exports other values: the third literal stays.
        'export enum N { A, B }',
        "export namespace N { export const text = 'x'; export const count = 1; }",
        'export function merged(x: number) {',
        '  if (x === 0) return { a: 1, v: N.text };',
        "  if (x === 1) return { b: 'b', v: N.A };",
        '  return { a: 2, v: N.count };',
        '}',
      ],
    },
    'a.d.ts',
    baseFlags,
  );
  assert.equal(
    actual,
    `import { E } from './e';
export declare function rule(x: number): {
    before: string;
    after: string;
    action: {
        kind: E;
        text: string;
    };
    previous?: undefined;
} | {
    after?: undefined;
    previous: string;
    before: string;
    action: {
        text?: undefined;
        kind: E;
    };
};
export declare function narrowed(v: string | number, x: number): {
    a: string;
    b: number;
    c?: undefined;
} | {
    c: string;
    a: number;
    b?: undefined;
} | {
    c?: undefined;
    a: number;
    b: number;
};
export declare function kept(x: number): {
    kind: "x";
    t: string;
    u?: undefined;
} | {
    kind: "y";
    u: number;
    t?: undefined;
} | {
    u?: undefined;
    kind: "y";
    t: string;
};
export declare enum N {
    A = 0,
    B = 1
}
export declare namespace N {
    const text = "x";
    const count = 1;
}
export declare function merged(x: number): {
    a: number;
    v: string;
    b?: undefined;
} | {
    b: string;
    v: N;
    a?: undefined;
} | {
    b?: undefined;
    a: number;
    v: number;
};
`,
  );
});

test('optional undefined properties of widened object literals are ordered by the sibling property', async () => {
  // A property added for a sibling literal takes the declarations of the sibling's property, and is
  // ordered by them, as in TypeScript 7.1: g2's `a?: undefined` follows its `b`. tsc 7.0.2 kept one
  // such property per name, so g2's took g1's `a` and came first.
  const actual = await emitTscTs(
    {
      'a.ts': [
        'export const o = { a: 1, d: 1 };',
        'export function g1(x: boolean) {',
        '  if (x) return { b: 1 };',
        '  return { a: 1, b: 2 };',
        '}',
        'export function g2(x: boolean) {',
        '  if (x) return { b: 1 };',
        '  return { b: 2, a: 1 };',
        '}',
        'export function g3(x: boolean) {',
        '  if (x) return { b: 1, c: 1 };',
        '  return { a: 1, c: 2, d: 3, b: 2 };',
        '}',
        'export const g4 = (x: boolean) => (x ? [{ e: { f: 1 } }, { e: {} }] : { e: { g: 1, f: 2 } });',
      ],
    },
    'a.d.ts',
    baseFlags,
  );
  assert.equal(
    actual,
    `export declare const o: {
    a: number;
    d: number;
};
export declare function g1(x: boolean): {
    b: number;
    a?: undefined;
} | {
    a: number;
    b: number;
};
export declare function g2(x: boolean): {
    b: number;
    a?: undefined;
} | {
    b: number;
    a: number;
};
export declare function g3(x: boolean): {
    b: number;
    c: number;
    a?: undefined;
    d?: undefined;
} | {
    a: number;
    c: number;
    d: number;
    b: number;
};
export declare const g4: (x: boolean) => {
    e: {
        g: number;
        f: number;
    };
} | {};
`,
  );
});

test(
  'optional undefined properties of widened object literals skip array literals without the global Array type',
  { skip: !existsSync(tsgo) && 'needs packages/tsgo/dist/tsgo' },
  async () => {
    // With --noLib, an array literal is an empty object type, so `[...][0]` widens no union and y's
    // `b?: undefined` takes y's own `b`.
    const { expected, actual } = await emitBoth(
      {
        'a.ts': [
          'export const x = [{ a: 0 }, { a: 1, b: "x" }][0];',
          'export const y = true ? { a: 0, b: 0 } : { c: 1 };',
        ],
      },
      'a.d.ts',
      baseFlags,
    );
    assert.match(expected, /\} \| \{\n {4}a\?: undefined;\n {4}b\?: undefined;\n {4}c: number;\n\};/);
    assert.equal(actual, expected);
  },
);

test(
  'optional undefined properties of widened object literals follow the functions a returned call infers first',
  { skip: !existsSync(tsgo) && 'needs packages/tsgo/dist/tsgo' },
  async () => {
    // g2's and g3's `a?: undefined` follow their literals' `b` and `c`, whichever function f1's
    // return type infers first. R.get returns this.later() first, so later's `z` comes first.
    const { expected, actual } = await emitBoth(
      {
        'a.ts': [
          'export function f1(x: boolean) {',
          '  return g3(x);',
          '}',
          'export function g2(x: boolean) {',
          '  if (x) return { b: 1 };',
          '  return { b: 2, a: 1 };',
          '}',
          'export function g3(x: boolean) {',
          '  if (x) return { c: 1 };',
          '  return { c: 2, a: 1 };',
          '}',
          'export class R {',
          '  get = (x: boolean) => {',
          '    if (x) return this.later();',
          '    return this.earlier();',
          '  };',
          '  earlier = () => [{ s: 1 }, { s: 2, z: 0 }];',
          '  later = () => [{ t: 1 }, { t: 2, z: 0 }];',
          '}',
        ],
      },
      'a.d.ts',
      baseFlags,
    );
    assert.match(expected, /g3\(x: boolean\): \{\n {4}c: number;\n {4}a\?: undefined;/);
    assert.equal(actual, expected);
  },
);

test('optional undefined properties of widened object literals do not depend on the order functions are inferred in', async () => {
  // As in TypeScript 7.1, g3's `a?: undefined` follows its `c` however the file reaches g3: through a
  // parameter that shadows it, after another initializer infers g2, or behind a type parameter and
  // a type alias of the same names. tsc 7.0.2 ordered it by the first `a` its checker widened.
  const g2g3 = [
    'export function g2(x: boolean) {',
    '  if (x) return { b: 1 };',
    '  return { b: 2, a: 1 };',
    '}',
    'export function g3(x: boolean) {',
    '  if (x) return { c: 1 };',
    '  return { c: 2, a: 1 };',
    '}',
  ];
  const g3 = /g3\(x: boolean\): \{\n {4}c: number;\n {4}a\?: undefined;\n\} \| \{\n {4}c: number;\n {4}a: number;\n\};/;
  for (const lines of [
    ['export function f1(g3: (x: boolean) => { c: number }) {', '  return g3(true);', '}'],
    ['export const v = g2(true);', 'export function f1(x: boolean) {', '  return g3(x);', '}'],
    ['export function f1<g3>(x: boolean) {', '  type g2 = number;', '  return g3(x);', '}'],
  ])
    assert.match(await emitTscTs({ 'a.ts': [...lines, ...g2g3] }, 'a.d.ts', baseFlags), g3);
});

test('optional undefined properties of widened object literals keep their order when an importer infers a later function first', async () => {
  // b.ts imports a.ts, which imports b.ts, so b.ts comes first and its declarations infer g2 before
  // g1. TypeScript 7.1 prints g2's `a?: undefined` after its `b` either way; tsc 7.0.2 put it first.
  const actual = await emitTscTs(
    {
      'a.ts': [
        'import { r } from "./b";',
        'export function g1(x: boolean) {',
        '  if (x) return { b: 1 };',
        '  return { a: 1, b: 2 };',
        '}',
        'export function g2(x: boolean) {',
        '  if (x) return { b: 1 };',
        '  return { b: 2, a: 1 };',
        '}',
        'export const q = r;',
      ],
      'b.ts': ['import { g2 } from "./a";', 'export const r = g2(true);'],
    },
    'a.d.ts',
    baseFlags.filter((flag) => flag !== '--noResolve'),
  );
  assert.equal(
    actual,
    `export declare function g1(x: boolean): {
    b: number;
    a?: undefined;
} | {
    a: number;
    b: number;
};
export declare function g2(x: boolean): {
    b: number;
    a?: undefined;
} | {
    b: number;
    a: number;
};
export declare const q: {
    b: number;
    a?: undefined;
} | {
    b: number;
    a: number;
};
`,
  );
});

// Every 25th test case.
function sample() {
  return [...listFiles(join(cases, 'compiler')), ...listFiles(join(cases, 'conformance'))].filter(
    (_, i) => i % 25 === 0,
  );
}

test(
  'declarations match tsgo on test cases',
  { skip: (!existsSync(tsgo) || !existsSync(cases)) && 'needs upstream sources and tsgo' },
  async () => {
    const units = materialize(sample(), 'tsc-ts-declarations-test-').paths.filter((unit) => emittable.test(unit.path));
    const root = dirname(dirname(units[0].path));
    const paths = units.map((unit) => unit.path);
    // Units whose declaration errors follow tsc where tsgo's differ, by test case and unit file.
    const followsTsc = new Set(
      units
        .filter((unit) =>
          isolatedDeclarationErrorDivergences.has(`${relative(cases, unit.source)}#${basename(unit.path)}`),
        )
        .map((unit) => relative(root, unit.path).split(sep)[0]),
    );
    for (const [label, flags] of declarationFlagSets) {
      const s = summarize(await compareDeclarations(command, root, paths, flags, 8));
      assert.ok(s.compared > 500, `${label}: enough units`);
      assert.ok(s.matched >= s.compared * 0.97, `${label}: ${s.matched}/${s.compared} match: ${s.failures.join(', ')}`);
      // Only --isolatedDeclarations reports these errors, so only that option set is exempt from them.
      const exempt = (unit) => label === 'isolatedDeclarations' && followsTsc.has(unit);
      const compared = s.compared - s.errorFailures.filter(exempt).length;
      assert.ok(
        s.errorsMatched >= compared * 0.98,
        `${label}: ${s.errorsMatched}/${compared} declaration errors match tsgo: ${s.errorFailures
          .filter((unit) => !exempt(unit))
          .join(', ')}`,
      );
    }
  },
);

test(
  'declarations name a type through the modules that re-export it',
  { skip: !existsSync(tsgo) && 'needs packages/tsgo/dist/tsgo' },
  async () => {
    // TypeScript 7.1's declarationEmitAlternativeContainingModules: index.ts imports none of the
    // modules that export the types, so each is named through the first module in the program that
    // exports it, or through its own module.
    const model = ['Named', 'Aliased', 'Assigned', 'Ordered', 'Unlisted'];
    const { expected, actual } = await emitBoth(
      {
        'internal/deep/model.ts': [
          ...model.map((name) => `export interface ${name} { value: string; }`),
          ...model.map((name) => `export function make${name}(): ${name} { return { value: "" }; }`),
        ],
        'internal/deep/starred.ts': [
          'export interface Starred { value: string; }',
          'export function makeStarred(): Starred { return { value: "" }; }',
        ],
        'factory.ts': [
          'export { makeNamed, makeAliased, makeAssigned, makeOrdered, makeUnlisted } from "./internal/deep/model";',
          'export { makeStarred } from "./internal/deep/starred";',
        ],
        'named.ts': ['export { Named } from "./internal/deep/model";'],
        'aliased.ts': ['export { Aliased as Alias } from "./internal/deep/model";'],
        'star.ts': ['export * from "./internal/deep/starred";'],
        'assigned.ts': ['import { Assigned } from "./internal/deep/model";', 'export = Assigned;'],
        'orderedFirst.ts': ['export { Ordered } from "./internal/deep/model";'],
        'orderedSecond.ts': ['export { Ordered } from "./internal/deep/model";'],
        'index.ts': [
          'import { makeNamed, makeAliased, makeStarred, makeAssigned, makeOrdered, makeUnlisted } from "./factory";',
          'export const named = makeNamed();',
          'export const repeated = makeNamed();',
          'export const aliased = makeAliased();',
          'export const starred = makeStarred();',
          'export const assigned = makeAssigned();',
          'export const ordered = makeOrdered();',
          'export const unlisted = makeUnlisted();',
        ],
      },
      'index.d.ts',
      ['--ignoreConfig', '--noLib', '--strict', '--module', 'commonjs', '--target', 'esnext'],
    );
    assert.equal(
      expected,
      [
        'export declare const named: import("./named").Named;',
        'export declare const repeated: import("./named").Named;',
        'export declare const aliased: import("./aliased").Alias;',
        'export declare const starred: import("./star").Starred;',
        'export declare const assigned: import("./assigned");',
        'export declare const ordered: import("./orderedFirst").Ordered;',
        'export declare const unlisted: import("./internal/deep/model").Unlisted;',
        '',
      ].join('\n'),
    );
    assert.equal(actual, expected);
  },
);

test(
  'declaration maps leave reused and checker-written types unmapped, as tsgo does',
  { skip: !existsSync(tsgo) && 'needs packages/tsgo/dist/tsgo' },
  async () => {
    const files = {
      // The second declaration reuses the type serialized for the first.
      'chained.js': ['/** @param {number} n */', 'exports.f = exports.g = function fg(n) { return n + 1; };'],
      'binding.ts': [
        'export const { fn1 = (x: number) => 0, fn2 = fn1 } = { fn1: (x: number) => x + 1, fn2: (x: any) => x };',
      ],
      // The checker's type of the returned literal is not the one rechecked for its syntax.
      'computed.ts': ['export const thing = {', '  doit() {', '    return { [this.a]: "" };', '  },', '};'],
    };
    const flags = [...baseFlags, '--declarationMap'];
    for (const name of ['chained.d.ts.map', 'binding.d.ts.map', 'computed.d.ts', 'computed.d.ts.map']) {
      const { expected, actual } = await emitBoth(files, name, flags);
      assert.equal(actual, expected, name);
    }
  },
);
