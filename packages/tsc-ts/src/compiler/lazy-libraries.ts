/**
 * The shipped default libraries as data: the global names lib.dom.d.ts declares, for deciding
 * whether a program that does not parse the file can still need one of its globals, and the helpers
 * that read a file's global-scope declarations.
 */
import {
  Identifier,
  ModuleBlock,
  ModuleDeclaration,
  type NodeList,
  type SourceFile,
  type VariableDeclaration,
  VariableStatement,
} from './ast.js';
import { isGlobalScopeAugmentation } from './ast-utilities.js';
import { getNameOfDeclaration } from './binder-utilities.js';
import { domGlobalNames, libGlobalNames } from './lazy-libraries.generated.js';
import { isSourceFileJS } from './program-utilities.js';

let domNames: Set<string> | undefined = undefined;
let libraryNames: Set<string> | undefined = undefined;
let allowed = true;

/** Disables lazy libraries for the API server, which serves the files' trees and symbols to clients. */
export function setLazyLibrariesAllowed(value: boolean): void {
  allowed = value;
}

/** Whether libraries may be left unparsed (`file-loader.ts`). */
export function lazyLibrariesAllowed(): boolean {
  return allowed;
}

/** The global names the shipped lib.dom.d.ts declares. */
export function domGlobalNameSet(): Set<string> {
  return (domNames ??= new Set(domGlobalNames.split('\n')));
}

/** The global names every shipped library declares. */
export function libGlobalNameSet(): Set<string> {
  return (libraryNames ??= new Set(libGlobalNames.split('\n')));
}

/**
 * Visits the statements of every `global` augmentation in `statements`: one at the file's top level, or
 * nested in an ambient external module declaration (`declare module "x" { global { ... } }`).
 */
function forEachGlobalBlock(statements: NodeList, visit: (statements: NodeList) => void): void {
  for (
    let childIndex = 0, childList = statements, childEnd = childList.length | 0;
    childIndex < childEnd;
    childIndex++
  ) {
    const statement = childList.slots[childList.start + childIndex]!;
    if (!(statement instanceof ModuleDeclaration)) continue;
    const body = statement.body;
    if (isGlobalScopeAugmentation(statement)) {
      if (body instanceof ModuleBlock) visit(body.statements);
    } else if (body instanceof ModuleBlock) forEachGlobalBlock(body.statements, visit);
  }
}

/** Adds the names `file` declares in the global scope to `names`: a script's top level, or its `declare global` blocks. */
export function addGlobalNames(file: SourceFile, names: Set<string>): void {
  if (file.externalModuleIndicator === undefined) addDeclaredNames(file.statements, names);
  forEachGlobalBlock(file.statements, (statements) => addDeclaredNames(statements, names));
}

/** Whether `file` declares, in the global scope, a name of `names`. */
export function globalNamesConflict(file: SourceFile, names: ReadonlySet<string>): boolean {
  if (file.externalModuleIndicator === undefined) {
    // A JavaScript script's JSDoc declarations (`@typedef`, `@callback`) also become globals, and the
    // scan below does not see them: assume they may collide.
    if (isSourceFileJS(file)) return true;
    if (declaresNameIn(file.statements, names)) return true;
  }
  let conflict = false;
  forEachGlobalBlock(file.statements, (statements) => {
    if (!conflict && declaresNameIn(statements, names)) conflict = true;
  });
  return conflict;
}

/** Whether `file` declares any name in the global scope. */
export function hasGlobalNames(file: SourceFile): boolean {
  if (file.externalModuleIndicator === undefined) return true;
  let found = false;
  forEachGlobalBlock(file.statements, () => {
    found = true;
  });
  return found;
}

/** Adds the names `statements` declare at global scope to `names`. */
export function addDeclaredNames(statements: NodeList, names: Set<string>): void {
  for (
    let childIndex = 0, childList = statements, childEnd = childList.length | 0;
    childIndex < childEnd;
    childIndex++
  ) {
    const statement = childList.slots[childList.start + childIndex]!;
    if (statement instanceof VariableStatement) {
      for (
        let childIndex = 0, childList = statement.declarationList.declarations;
        childIndex < childList.length;
        childIndex++
      ) {
        const declaration = childList.slots[childList.start + childIndex]!;
        const name = (declaration as VariableDeclaration).name;
        if (name instanceof Identifier) names.add(name.text);
      }
      continue;
    }
    const name = getNameOfDeclaration(statement);
    if (name instanceof Identifier) names.add(name.text);
  }
}

/** Whether `statements` declare a name of `names`; a binding pattern may declare any of them. */
export function declaresNameIn(statements: NodeList, names: ReadonlySet<string>): boolean {
  for (
    let childIndex = 0, childList = statements, childEnd = childList.length | 0;
    childIndex < childEnd;
    childIndex++
  ) {
    const statement = childList.slots[childList.start + childIndex]!;
    if (statement instanceof VariableStatement) {
      for (
        let childIndex = 0, childList = statement.declarationList.declarations;
        childIndex < childList.length;
        childIndex++
      ) {
        const declaration = childList.slots[childList.start + childIndex]!;
        const name = (declaration as VariableDeclaration).name;
        if (!(name instanceof Identifier) || names.has(name.text)) return true;
      }
      continue;
    }
    const name = getNameOfDeclaration(statement);
    if (name instanceof Identifier && names.has(name.text)) return true;
  }
  return false;
}
