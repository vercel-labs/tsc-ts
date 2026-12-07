# Changelog

## Unreleased

<!-- release:start -->

## 0.2.0

### Highlights

- **scriptc 0.5.1 and strict release builds:** tsc-ts builds with scriptc 0.5.1 and the two-phase profile collected with it. Optimized builds now compile with scriptc's strict mode, which fails on code that runs slower than its types allow: conversions that copy, functions that fall back to the dynamic tier, and other performance findings. The few sites that remain on a runtime boundary carry an explicit `// scriptc-allow` comment with the reason.
- **Less checker work:** an alias's instantiation cache key is built once per instantiation instead of twice, and a checker no longer counts the parser's speculative nodes by creating them.
- **Deterministic diagnostics with several checkers:** files are assigned to checkers from the program's import graph before checking starts, and each checker checks its own files in program order, so a run's diagnostics, their text and their order do not depend on thread timing.
- **Batch API queries:** `getPropertyOfTypes` returns the property of each named type in one request, and `areTypesAssignable` answers many source/target pairs at once. Each answers exactly as the single-query endpoints do.
- **Checker admission within a memory budget:** `--checkers N` is now a maximum. A run admits the checkers its memory estimate fits, never fewer than four, and `--extendedDiagnostics` reports `measured: memory fits X of N`. A pinned count is still a pin for the run's learning rules.
- **API sessions release program memory:** a program an API session no longer keeps is freed, so a long session or several clients stay at a steady size. The command line executable is unaffected and the API server ships as its own executable.
- **Lazier startup:** default library files load when a program first reaches them, so a run starts without reading libraries it does not use. Declaration files that several checkers share are resolved once before checking starts.

### Behavior changes

- `--checkers N` is a maximum; the run reports the count it admitted.
- Diagnostics requests accept `context: false`, which leaves out `startPosition`, `endPosition` and `sourceLines` for clients that read diagnostics without printing them. Without the field the answer is unchanged.
- Type arguments are checked before their constraints, as TypeScript 7 does, which can change which diagnostic a failing constraint reports.
- `TSC_TS_NODE_STORE=1` runs a verification pass that mirrors every node into a columnar store and reports reads that disagree with it. The flag is for development.

<!-- release:end -->

## 0.1.5

### Highlights

- **TypeScript 5.9 where the JavaScript API is used:** the CI test selection, the API and library tests, the docs example check, the benchmark and the exactness tools call TypeScript's JavaScript API, which TypeScript 7 does not ship. They now import it as `typescript-5.9`, an npm alias of `typescript@5.9.3`, so the version they need is named where they use it, while `typescript` stays at 5.9 for `tsc` and the docs build; builds, emitted files and diagnostics are unchanged.

## 0.1.4

### Fixes

- **Default imports from ambient modules:** a `declare module 'foo';` shorthand and a `declare module 'foo' { ... }` with a `default` export merge into one module symbol whose value declaration is the shorthand one, and a default import from that module reported TS1192 (`Module has no default export`). The import now resolves to the `default` export of the declaration with a body.
- **Inference below a recursive property:** a recursive type alias repeats its type identities through its own properties, and inference between two instantiations of the alias below such a property stopped at those identities as if it were circular. The type parameter kept the wider type inferred from another property, and the call with a narrower callback parameter was reported as not assignable (TS2322). Inference now continues between the type arguments of those instantiations.

## 0.1.3

### Fixes

- **Flow analysis:** a check that reaches the flow walk's depth limit reports TS2563 there and stops narrowing in the rest of that body, but the stop stayed set for the files the checker checked next, so those files could miss flow diagnostics such as TS2454 (a variable used before it is assigned). The stop now ends with the body, so a file's diagnostics no longer depend on the files checked before it.
- **Run records:** a run whose check ranges were all empty recorded a redundancy of 0/0, which JSON writes as null, and the next native run that read the record ended with a TypeError. The run now records 0, and a record whose fields have the wrong type is ignored instead of ending the run that reads it.

### Behavior changes

- The diagnostics a check reports when a type instantiation reaches the depth limit (TS5115, and TS2344 on the constraint check that stops there) are best effort with more than one checker: they can appear in different files between runs, and a run with one checker can report them where a run with several does not.

## 0.1.2

### Highlights

- **Faster checking:** the grammar checks that need no types run in each file's parse thread, and the checking thread replays the recorded nodes in tree order with the same diagnostics. An intersection finds duplicate types by scanning its list and builds a set only past eight types, and the cross product of an intersection's constituents is no longer copied for each combination. Three checker collections are created only when they get their first entry. On Linux the release build checks 1.2% faster than 0.1.1 at `--checkers 1` and `--checkers 4` and 0.9% faster at `--checkers 16`, measured over nine projects; at `--checkers 1` the T3 server project checks 3.5% faster and VS Code 2.4% faster.
- **macOS and Windows profiles:** `build:native` uses the two-phase profile when the installed scriptc is the version `profiles/tsc-ts.cs.json` records, so macOS and Windows builds are optimized with the same profile as Linux builds instead of the older one-phase profile.
- **`--extendedDiagnostics` counts:** the types, instantiations and transient symbols of every checker thread are added to the main thread's counts, and the resident set is reported as `Memory used`.

### Behavior changes

- `@scriptc/threads` is an optional peer dependency: the command line installs without it, and `tsc-ts/api` needs it installed.

## 0.1.1

### Highlights

- **scriptc 0.4.8:** tsc-ts now builds with scriptc 0.4.8 and the two-phase profile collected with it; the build checks 1.6% faster on VS Code and 3.3% faster on the T3 web project at `--checkers 1`.
- **Faster checking:** on Linux the optimized build passes `--exceptions=rare` to scriptc, so the check's recursive functions propagate an exception by native unwinding instead of testing a status after each of their calls, and the profile is collected from builds with the same option. The union a list of types was reduced to is looked up instead of created again on every call, which makes a Sentry check 2.6% faster at `--checkers 1`. An expression check that repeats a node and mode with no contextual type returns the type its completed check produced, which makes checking tsc-ts itself 2.1% faster at `--checkers 1`. Matching a wildcard module pattern computes the pattern's prefix and suffix once instead of on every call. An identifier refers to an interned name instead of holding its text, so identifiers with the same text share one name and one string.
- **Run configuration:** a run's checker count, result sharing, parse threads and bounded sharing are recorded in one configuration with the source of each value. `--extendedDiagnostics` prints a `Suggestions:` section after the statistics table with each value, where it came from (`pinned: --checkers`, `default`, `automatic: ...`, `learned: check 14% faster over 3 runs`, `exploring`, `control`) and how to pin it, and `--build` prints one section per project. Every count a run decides comes from the whole CPUs the process's cgroup CPU quota allows, so a container is configured as the machine it is.
- **Run records:** a run that checks a program writes one JSON file per project under `~/.cache/tsc-ts/runs-v1/` (`TSC_TS_CACHE_DIR` sets the directory, `TSC_TS_CACHE=0` turns records off) with the program's shape, the configuration the run chose, and the run's parse, check and wall time, CPU time, peak memory and load; the section names the file under `Records:`. A later run adopts a configuration its record's samples show faster than the static choice: by 3% or twice the standard error of the gains each sample makes against the nearest run of the other arm, on three samples of each taken while the machine was not busy. It re-measures the static choice as a control every sixteenth run and in the first run after two weeks, and reverts an adopted configuration whose last three samples all fall behind the controls. A program whose shape changed by more than 15% discards the record's samples.
- **`tsc-ts doctor`:** `tsc-ts doctor [-p <tsconfig>] [--runs N] [--budget SECONDS] [--emit] [--json] [--no-save]` runs the project's check as a child process under the default configuration, with sharing on, with up to 16 checkers, with both, and with half the parse threads, compares the phase times by the rule automatic selection uses, and prints what it recommends with the evidence for it. A configuration that prints other diagnostics or exits otherwise ends the run with status 2 and the first differing lines. Each measured run is a child process and writes what it measured to the file named by `TSC_TS_DOCTOR_REPORT`; unless `--no-save` is given, its samples go into the project's record with role `doctor`. The command is experimental.
- **Automatic result sharing:** at 12 or more checkers a run turns sharing on by itself when 40% of the program's files are declarations or come from `node_modules`, the checkers' ranges mostly resolve the same large libraries, and the count fits memory with the peak sharing adds. A sharing run reads its checkers' counters 300 ms in and stops posting, or posting and translating, when sharing saved less than 1.5 times what it cost or took almost none of the posted results; a stopped run computes what it did not take, so its diagnostics do not change. A checker thread writes a result's records into a shared store and publishes the cursor, and another thread reads a result in place, translating the records it needs, rather than building a record graph on both sides. The heavy cut that feeds the shared queue takes a 128th of the program's estimated cost at every checker count, so at 16 checkers the files that cost between a 32nd and an eighth of a share are checked by whichever checker frees up first.
- **`TSC_TS_SHARE_PRICE`:** `TSC_TS_SHARE_PRICE=<prefix>` writes one log per checker thread with the results it computed, took or could have taken, its translations, the uncached type-operator evaluations a shared evaluation cache would cover, and the interval it checked in; `TSC_TS_SHARE_SUMMARY=1` adds per-kind counters to the summary line. `build-native.mjs --with-share-price` writes the log's code into a copy of the sources and builds that copy; a build without the flag compiles the sources as they are.

### Behavior changes

- `--extendedDiagnostics` prints a `Suggestions:` section after the statistics table, and names the run's record under `Records:`.
- A run keeps no record in watch mode, in a `--build` of several projects at once, with `--singleThreaded`, under Node.js, and with `TSC_TS_AUTO=0` or `static`; with `CI` set it reads and adopts a record but never explores.
- `TSC_TS_AUTO=explore` adds an experimental alternative in which one run in eight tries a setting the signals leave uncertain; such a run is slower than the configuration it would have used.

## 0.1.0

### Highlights

- **TypeScript 7.1.0-beta:** tsc-ts now follows TypeScript 7.1.0-beta instead of 7.0.2, and `tsc-ts --version` reports 7.1.0-beta. The port covers the checker (relations, inference, types, statements, grammar, JSDoc and JavaScript), the parser, scanner, binder and program loading, the command line, tsconfig, paths and incremental builds, JavaScript and declaration emit, and the node builder, which now reports cycles and truncation as TypeScript 7.1 does.
- **Faster checking:** tsc-ts is now built with scriptc 0.4.7 and a profile collected in two phases with it. TypeScript 7.1's narrowing fast paths for unions of unrelated primitives and the 7.1 way of inferring alias and reference type arguments once are ported. Repeated contextual return type inference for the same generic call is memoized, and the checker's resolved types, signatures and symbol links are kept in compact pages. Compared with 0.0.10, check-only builds of five of the benchmark projects are 1.16 to 1.21x faster at `--checkers 1` (VS Code 33.2 s to 28.6 s) and 1.08 to 1.19x faster at `--checkers 16` (VS Code 4.30 s to 3.60 s), and peak RSS is the same or up to 0.05 GB lower.
- **Text on 2 MiB pages:** on Linux, the first run of the launcher writes the installed executable again with one write. On file systems with large folios (XFS, and ext4 from Linux 6.16) its code is then mapped with 2 MiB pages, which package managers' chunked writes prevent until the file is read from disk again. The copy is created with mode 0600 under a new name and never opens an existing path, and the executable keeps its mode.
- **Shared checking (experimental):** with `TSC_TS_SHARE=1` and `--checkers` above 1, checker threads share the types of declared variables and properties and the return types of declared functions. A checker that needs a type another checker has computed translates it instead of computing it again. On the T3 server project `--checkers 16` checks 27% faster (3.77 s to 2.77 s); on the other benchmark projects it is within a few percent. Output is the same as with one checker. It is off by default and costs nothing when off.
- **`--watch`:** the first build loads the program on parse threads as a compile does, reads the build info while they parse, and checks what changed on checker threads where that is enough files.
- **API:**
  - `tsc-ts --api` serves TypeScript 7.1's API protocol and encodes source files in its binary AST format.
  - Completions offer auto-imports from the project's files and from packages in `node_modules`, and complete the cases of an exhaustive `switch` over an enum.
  - `getImportAdderEdits` returns the edits that add imports to a file.
  - A client that asks for object references at initialize gets the types, symbols and signatures an earlier reply carried as their ids.

### Fixes

- A watch rebuild after a file was written in place no longer fails with "Cannot assign to read only property 'shared'" when the last build checked on checker threads.
- A value import type query with type arguments, such as `typeof import("./factory").fn<string>`, is instantiated with them, and wrong type arguments are reported.
- Calling the `resolve` parameter of a `new Promise` executor without an argument reports TS2794 in TypeScript files and TS2810 in JavaScript files, as tsgo does.
- A type reference directive such as `/// <reference types="./css" />` resolves against its type root as tsgo does, so `.tsbuildinfo` lists missing `package.json` files in tsgo's order.
- Unused locals after a top-level `return` are reported.
- The printer prints a mapped type written without a type (`{ [K in keyof T] }`) as tsgo 7.1 does instead of failing.
- Completions:
  - Completions and auto-import fixes no longer insert declaration or package text as code: exports whose names are not identifiers are not imported, and the exhaustive `switch` snippet is not offered for such names.
  - An opening tag's completions list only names that can be written as tag names.
  - Wildcard export targets of a package are not searched outside it.

## 0.0.10

### Highlights

- **Faster builds with less memory:** compared with 0.0.9, full builds of VS Code at `--checkers 1` are 1.66x faster with `-p` (41.3 s to 24.5 s) and with `-b` (42.7 s to 25.7 s), and peak RSS drops from 4.18 GB to 3.28 GB. Every check, emit and `-b` build of the nine benchmark projects is faster at `--checkers 1` and 16 and uses less peak memory. Output is the same, including every emitted file.
- **Emit on threads at `--checkers 1`:** threads emit JavaScript, and a declaration thread emits declarations, while the main thread checks. This applies to `-p` builds, to incremental programs without build info, and to `-b` projects that emit every file. Files with decorator metadata are emitted on the emit threads with type serialization answers recorded by the checker. Outputs, `.tsbuildinfo` files and diagnostics are the same as with one thread.
- **Declaration thread at 2 to 8 checkers:** with declarations on, the checker threads emit JavaScript and the declaration thread emits declarations while the program is checked, so 2 to 8 checkers take 5 to 7% less wall time. It runs only with a CPU to spare, and 16 checkers run as before.
- **Faster checking:** tsc-ts is now built with scriptc 0.4.5 and a profile collected with it on the current sources. Hot checker paths also skip work whose result is already known: identity checks of types that may simplify compare their normal forms first, and one-property object literals get no name table. Compared with 0.0.9, check-only builds are 7 to 10% faster at `--checkers 1` on four of the nine benchmark projects and at least 10% faster on the other five, and at least 10% faster on seven of them at `--checkers 16`. Output is the same.
- **Shorter work around checker threads:** the main thread plans the check from the imports the loader recorded, and sorts diagnostics by file rank. Checker threads send their diagnostics already formatted. A Sentry check at `--checkers 16` takes 1.8% less wall time. Parse threads publish each file right after binding it, and chunks of files for parse threads are bounded by their text.
- **Faster emit:** the printer skips comment lookups in source ranges that hold no comment, and returns an identifier's text without slicing the source when the two are equal. Output files are written before their directory is created. VS Code's full build at `--checkers 16` takes 2% less wall time, with 11% less emit CPU.
- **API:**
  - `tsc-ts --api --listen <path>` on Linux and macOS serves the API to one client at a time on a Unix socket (mode 0600) and keeps parsed files between clients. Parsed files' encodings are also kept between clients.
  - The server exits after `--idle-exit` seconds without a client (default 60), or when its memory grows past `TSC_TS_LISTEN_MEMORY` megabytes or 2.5 times its size after the first client.
  - `--default-libraries-from-disk` reads the default library files from the server's library directory instead of through `--callbacks`.

### Behavior changes

- `--checkers` counts only the checkers that check. The declaration thread is added to them where it runs.

### Fixes

- With checker threads, global diagnostics found while emitting declarations, such as TS2589 from serializing a type, are no longer reported, as with one checker. Global diagnostics found while checking files are still reported.

## 0.0.9

### Highlights

- **Faster small checks with library checking:** a declaration file that costs more than a checker's share, such as `lib.dom.d.ts` in a small program, is checked in statement ranges by all checkers. Checking one file with library checking goes from 182 to 112 ms, and peak RSS from 80 to 116 MB. Diagnostics are the same, and projects that plan no ranges are unchanged.
- **Less memory:** speculative parses check tokens instead of building nodes they discard, and parse and loader tasks create their lists on first use. Peak RSS on VS Code is about 120 MB lower with `--checkers 1`, with wall time unchanged.
- **Faster symbol lookups:** the checker probes its merged-symbol map only for symbols that were merged, about 1% faster on VS Code with `--checkers 1`.
- **API:** nine methods answer a batch of locations, signatures, types or symbols in one request, and `getDiagnosticsOfCheckedFiles` checks only the listed files and answers their diagnostics and the global ones.

## 0.0.8

### Highlights

- **Faster checking:** tsc-ts is now built with scriptc 0.4.2 and a profile collected with it, and the checker reads the declarations of single-declaration symbols by index in its hot callers. Compared with 0.0.7 on our project set, checking is 9.2 to 11.1% faster with `--checkers 1` and 6.8 to 15.3% faster with 16 checkers. Output is the same.
- **Less memory:** with scriptc 0.4.2, and with parsed lists collected in scratch arrays and kept at their exact length, peak RSS is 18 to 22% lower with `--checkers 1` and 15 to 22% lower with 16 checkers.
- **Windows:** `tsc-ts --api --pipe \\.\pipe\<name>` serves the API over a named pipe it creates, as `tsc --api --pipe` does, so scriptc under Node.js can check with tsc-ts on Windows. Only the user the server runs as can open the pipe.

## 0.0.7

### Highlights

- **Faster checking:** each import resolves its module specifier once per checker, long target property lists are related through the source's property names, inference contexts are freed by reference counting, and rarely set fields of calls and property assignments live in subclasses. Compared with 0.0.6 on our project set, checking is 0.6 to 6.2% faster with `--checkers 1` and 1.3 to 5.9% faster with 16 checkers, emit is up to 7.7% faster, and `-b` builds are 5.1 to 6.6% faster. Output is the same.
- **Less memory:** empty lists of source files and parsed lists share one array, and long property lists build their name index only when it pays off. Peak RSS is up to 3.3% lower, and no project uses more.
- **API:** `getContextualTypes` and `getResolvedSignatures` answer a batch of locations in one request.

## 0.0.6

### Highlights

- **Faster checking:** tsc-ts is now built with scriptc 0.4.1 and a committed profile of its own type check, and type instantiation skips repeated work. Compared with 0.0.5 on our project set, checking is 23 to 39% faster with `--checkers 1` and 13 to 21% faster with 16 checkers, `-b` builds are 25 to 26% faster, and incremental rebuilds are 8 to 83% faster. Output is the same, and agreement with TypeScript 7.0.2 is unchanged.
- **Less memory:** checker tables keep resolved symbols in compact pages, checkers share their type argument lists, symbols store their value declaration in a bit when it's the first declaration, the loader frees its tasks after loading, and only identifiers that can be references keep a flow node. Peak RSS is 10 to 18% lower with 16 checkers.
- **Loading:** the program's files are loaded as the parse threads return them, files' text lengths come from the parsed source files when planning checks, and the parse threads leave a CPU for the main thread.

### Behavior changes

- With `--checkers 1`, files are now also parsed on threads, so a check uses several cores. Wall time drops; CPU time can be higher than in 0.0.5 on incremental rebuilds.

## 0.0.5

### Highlights

- **Programmatic API:** `tsc-ts/api` adds `createProgram`, `Program`, `TypeChecker`, `parseSourceFile`, the node functions (including `getSourceFileOfNode` and `getTextOfNode`), `getPreEmitDiagnostics` and `dispose()`, with tsc-ts's own nodes, symbols, types and signatures. Its node interfaces now declare what tsc-ts's nodes hold: `parent` may be undefined, optional members are `?: T | undefined`, and members that were declared but never set (`modifierFlags`, `tokenFlags`, `phaseModifier`) hold TypeScript 7's values. The API compiles with scriptc, and its native build gives the same answers as the Node build.
- **Composite rebuilds:** An incremental rebuild of a composite program (any project with references) checks and emits the files a change affects on checker threads. Rebuilding TypeScript 5.8 after an edit to `core.ts`: `-p src/compiler` 1.96 s → 0.85 s, `-b src/tsc` 1.01 s → 0.88 s. Outputs, the declaration files written or left unchanged, and the build info are the same.
- **`noEmitOnError` builds:** The main thread takes each file's declaration diagnostics from the checker thread that emitted it instead of running the declaration transform again (typescript-eslint `-b` clean build: 5.39 s → 3.23 s, peak RSS down 20%).
- **Memory:** A parser frees its copy of the file's text as soon as it's done, instead of at the next cycle collection (TypeScript 5.8 `src/compiler`, single-threaded: emit peak 330 MB → 312 MB, check 333 MB → 318 MB).

### Fixes

- **Enums:** A number member of an enum is no longer assignable to a string member of the same enum (`enum M { A, B = 'b' }; const x: M.B = M.A` reports TS2322), as TypeScript 7.0.2 does.
- **Default library files:** With `skipLibCheck` off, the default library files are checked with the checker of the other files, as TypeScript 7.0.2 does. Excalidraw no longer reports TS2430 twice. A one-file program that checks its libraries now takes 0.19 s (0.05 s before; TypeScript 7.0.2: 0.26 s).

### Improvements

- `typeToString` of simple types is about 20% faster in native builds: a node builder creates its tables on first use, and the objects of one call no longer form reference cycles.
- The thread entry moves out of `main.ts`, so a host embedding tsc-ts can start the same parse and checker threads. tsc-ts/api's programs use a file the parse threads prepared only when the host gives the same text for it.

## 0.0.4

### Highlights

- **Programmatic API types:** The `tsc-ts` package exports `tsc-ts/api`, which describes tsc-ts's programs, checkers, nodes, symbols, types and signatures with TypeScript 7's API names and numbering. Its node interfaces are generated from TypeScript 7's AST schema, and its enums and `CompilerOptions` match TypeScript 7's API package. The export has a JavaScript build with declaration files, and the sources under the `source` condition.
- **Watch mode:** In a watch without build info, the first edit of a file rechecks the files that import it only when its declaration output changes, as later edits do. Before, the first edit of each file rechecked all of its importers (first body edits: VS Code 4.18 s → 1.17 s, Sentry 3.91 s → 1.29 s, T3 web 3.12 s → 0.40 s; with `--declaration`, VS Code 4.86 s → 1.09 s). Memory after four edits on VS Code went from 11.2 GB to 7.5 GB.
- **Incremental builds:** Parse threads keep parsing while the main thread reads an incremental program's build info (edit rebuilds: Sentry 15–17% faster, VS Code 10–14% faster).
- **`--api` echo:** `tsc-ts --api` returns an `echo` request's payload bytes unchanged, including a byte order mark and bytes that are not UTF-8 text, as TypeScript 7.0.2 does.
- **`--api` snapshots:** After a change to one file whose imports and references are unchanged, `updateSnapshot` replaces the file in the program instead of loading the program again (Excalidraw: 488 ms → 2.6 ms, TypeORM: 577 ms → 2.7 ms; TypeScript 7.0.2: 2.3 ms and 4.6 ms). Results match TypeScript 7.0.2, including for a changed JSX import source pragma.
- **Parsing:** A parse session and its file loader are freed when the parse threads exit, instead of at the main thread's next full cycle collection (Sentry check: 49 ms faster).

### Fixes

- **`--api` file deletion:** A file the client reports deleted stays out of the session until it is reported changed or created, or until `invalidateAll`, and a `created` report reads the file again, as in TypeScript 7.0.2. Before, a file reported deleted and then created kept its old contents.
- **`--api` type nodes:** With a location, `typeToTypeNode` and `signatureToSignatureDeclaration` reuse the type nodes written in the declarations, with their positions encoded as UTF-8 offsets, as TypeScript 7.0.2 does (for example, `b?: string` returns `string`).
- **Errors that were missing:** tsc-ts now reports TS2536 for invalid indexes inside the true branch of a conditional type that checks the same indexed access, as TypeScript 7.0.2 does.

### Improvements

- When a program has syntactic, option or other program errors, checker threads emit its files without checking them, as one checker and TypeScript 7.0.2 do (rxjs with its option error: 1.5 s → 0.15 s; TypeScript 7.0.2: 0.73 s).
- The check for a mapped type with a `keyof` constraint reads the constraint as a type operator node, the node type it has. No change in output.
- Adds a project test for callbacks of generic JSX components whose props type is conditional (#210).

## 0.0.3

### Fixes

- **Conditional type inference:** Conditional types that infer a spread, such as `[...args: infer A, cb: C]`, no longer resolve to `never`. This was a regression in 0.0.2.
- **Watch mode:** `tsc-ts -w` no longer exits with "Cannot assign to read only property 'id'" when a config edit turns checker threads on after the first build ran with `"checkers": 1` or `"singleThreaded": true`.
- **Errors that were missing:** tsc-ts now reports, as TypeScript 7.0.2 does:
  - Values of UMD globals (`export as namespace`) referenced from modules, including JSX's implicit `React` under `"jsx": "react"` (TS2686, fixing #219).
  - Value imports that share their name with a global value the file uses, under `isolatedModules` (TS2866).
  - Unused labels under `allowUnusedLabels: false` (TS7028).
  - Declaration emit errors under `noEmit`, also when there are other errors (such as TS2883).
  - JSDoc `@type` tags on class methods without a matching call signature (TS8030).
  - Implicit `any` for the `null` and `undefined` in a function's inferred return, yield and next types without `strictNullChecks` (TS7010, TS7011, TS7025, TS7055).
- **Module and emit checks:** Errors now match TypeScript 7.0.2 for:
  - ESM imports and exports in CommonJS files under `verbatimModuleSyntax`.
  - Enum members, namespaces, ambient const enums and decorated signatures under `isolatedModules`.
  - `<T>expr` type assertions under `erasableSyntaxOnly`, which no longer checks JavaScript files.
  - Missing `tslib` helpers under `importHelpers`.
  - Declarations named `require`, `exports`, `Promise` and other names that the emitted code uses.
  - JSON modules imported into ES modules under `node16` to `nodenext`, which now have only a default export.
  - Deferred imports, `export * as "name"` and BigInt literals under module kinds and targets that don't support them.
  - Type-only exports (`export { type X }`, `import type` re-exports and `export type *`), which are no longer values of a module's namespace object.
- **Type checking:** Errors now match TypeScript 7.0.2 for:
  - `exactOptionalPropertyTypes` (on VS Code, the lines that differ from TypeScript 7.0.2 went from 1,506 to 2).
  - Narrowing of element accesses, union discrimination and loop variables.
  - Conditional types whose extends check fails on a fixed type argument.
  - Element compound assignments and used-before-assigned variables under `noUncheckedIndexedAccess`.
  - Property initializers that reference constructor locals, and static properties that conflict with `Function` properties.
  - Type arguments of untyped JSX elements and contextual types of JSX attributes and children.
  - Namespaced JSX attributes such as `q:slot`, which no longer match template literal index signatures.
  - Unannotated `this` parameters, which now take the contextual `this` type, as in object literal methods.
  - The type of a `satisfies` expression, which is now checked like other type annotations.
  - Type arguments of references whose other arguments are unresolved, of references to unresolved types, and of import types such as `import("./m").G<number>`.
  - Missing type arguments in JavaScript, which are `any` where the type parameter's default is `unknown` or `{}`.
  - The yield type of generators with `yield` expressions in a class's `extends` clause.
  - Unused identifiers, which are now reported only in code the checker checks.
  - Global errors such as a missing `Disposable`, which are now reported at position 0, and unreachable code that starts at a missing statement.
- **Declaration emit:** Union members are written to `.d.ts` files in the same order in every run and with any number of checker threads. Error messages list union members in the union's order, and widened object literal types order their optional `undefined` properties as TypeScript 7.0.2 does.

### Improvements

- The first build of `tsc-ts -w`, and rebuilds that affect many files, run on checker threads (VS Code's first watch build: 56.9 s → 6.7 s).
- Watch rebuilds after a body edit recheck fewer files. In projects without `declaration`, `incremental` or `composite`, an edit no longer rechecks the edited file's importers (four body edits on VS Code: 48.5 s → 15.6 s). An edit that keeps a file's declaration signature rechecks only that file (VS Code: 1.40 s → 1.07 s).
- Incremental rebuilds compare and write build info faster (VS Code rebuilds 16–21% faster), and compare unchanged files' references on checker threads (another 9–11% on VS Code rebuilds).
- `tsc-ts --api` keeps file contents and parsed files across snapshots, so `updateSnapshot` after a file change is 4–9x faster and the server uses about half the memory. `getSourceFile` is faster on large files.
- Checking is 2–4% faster on large projects, and faster on long chains of conditions, large tuple spreads, recursive conditional types and files with many unresolved names.
- Lower peak memory on large projects: mapped types, type references and pending member tables are stored more compactly (each change lowers peak memory by 1.4–2.2% on the T3 Code apps).
- Build with scriptc 0.3.6, which lowers check wall time by about 6% and peak memory by 3–7%.
- The watch tests no longer fail intermittently, and the project tests run again after a merge had left their file empty.

## 0.0.2

### Fixes

- **Linux glibc compatibility:** ARM64 and x64 packages now target glibc 2.34 and newer, fixing startup failures on distributions such as Debian 12.

### Improvements

- Emit files skipped by type checking, such as `// @ts-nocheck` files, while checker threads check other files.
- Batch diagnostic output and reuse each file's relative path during formatting.
- Flatten the documentation sidebar into a single level.
- Publish GitHub releases with changelog notes and all eight npm package archives after npm publishing succeeds.

## 0.0.1

Initial release of **tsc-ts**, a Vercel Labs experiment: the TypeScript 7.0.2 compiler ported to TypeScript and compiled to native code with [scriptc](https://scriptc.dev).

### Features

- **The `tsc-ts` command line** type-checks projects and emits JavaScript and declaration files using `tsconfig.json`, with support for incremental builds, project references, and watch mode.
- **The `--api` server** provides the TypeScript 7.0.2 compiler API over stdin and stdout for tools that use `tsc --api`.
- **Native npm packages** support macOS ARM64 and x64, Linux ARM64 and x64 with glibc or musl, and Windows x64. The `tsc-ts` launcher selects the package for the host platform.

### Installation

```sh
npm install --save-dev tsc-ts
npx tsc-ts -p tsconfig.json
```
