// Which checker checks which file, fixed before checking starts.
//
// Checking a file is not independent of the files its checker checked before: a checker caches the
// types it resolves, so whether a generic type explodes into infinitely circular instantiations
// (TS5115) can depend on what its checker had already resolved when it reached the type. A schedule
// that lets checkers take files from a shared queue in whatever order they finish therefore reports
// a different set of diagnostics from run to run. This assigns every file to a checker before
// checking starts, from the program alone, and each checker checks its files in program order, so a
// run reports the same diagnostics every time.
//
// The assignment is the one tsgo's checker pool makes, with the same weights, constants and tie
// breaks: a weighted adaptation of FENNEL (Tsourakakis et al., "FENNEL: Streaming Graph Partitioning
// for Massive Scale Graphs", WSDM 2014), over the import graph of the program. Files that import
// each other stay with one checker, which resolves their shared declarations once, while the load
// penalty keeps the checkers' estimated work balanced.
import type { Program } from './program.js';
import type { SourceFile } from './ast.js';
import { utf8Length } from './character-codes.js';
import { getDirectoryPath } from './path.js';

/** A file's base weight is its node count plus its text in 100-byte units, at least 1. */
const textWeightDivisor = 100;

/** Declaration-heavy programs at four or more checkers weight source files four times as heavily. */
const sourceFileWeightMultiplier = 4;

/** How strongly the balance penalty outweighs import affinity in the FENNEL score. */
const balancePenaltyMultiplier = 16;

/** The balance penalty where source files are placed first by descending weight. */
const prioritizedSourcePenalty = 12;

/** From this many checkers, declaration-heavy programs use the strong balance penalty. */
const strongBalanceMinCheckerCount = 4;

/** The most checkers a program is spread over, as tsgo's checker pool limits it. */
const maxCheckers = 256;

export interface CheckerAssociation {
  /** The checkers the files are spread over: at most one per file and `maxCheckers`. */
  readonly count: number;
  /** For each program file (index into `getSourceFiles`), the checker that checks it. */
  readonly checkers: Int32Array;
}

interface AssociationPolicy {
  /** Place source files before declarations, by descending weight, and put weight on neither. */
  readonly prioritizeSourceFiles: boolean;
  readonly sourceFileWeightMultiplier: number;
  readonly balancePenaltyMultiplier: number;
}

/**
 * The association of the program's files to `requested` checkers. With one checker every file is
 * checker 0. The association depends only on the program: the same program gives the same result.
 */
export function checkerAssociation(program: Program, requested: number): CheckerAssociation {
  const files = program.getSourceFiles();
  const count = Math.max(Math.min(requested, files.length, maxCheckers), 1);
  const checkers = new Int32Array(files.length);
  if (count <= 1) return { count: 1, checkers };
  const baseWeights: number[] = [];
  const importCounts: number[] = [];
  const isDeclaration: boolean[] = [];
  let totalBaseWeight = 0;
  let declarationBaseWeight = 0;
  for (const file of files) {
    // tsgo weighs the file's text in bytes, not UTF-16 units.
    const weight = Math.max(file.nodeCount + Math.floor(utf8Length(file.text) / textWeightDivisor), 1);
    baseWeights.push(weight);
    importCounts.push(file.imports.length);
    isDeclaration.push(file.isDeclarationFile);
    totalBaseWeight += weight;
    if (file.isDeclarationFile) declarationBaseWeight += weight;
  }
  const policy = associationPolicy(totalBaseWeight, declarationBaseWeight, count);
  if (policy.sourceFileWeightMultiplier !== 1) {
    // Applied before import normalization, so it increases both the source file's own work and the
    // normalized weight of each of its imports.
    for (let i = 0; i < baseWeights.length; i++)
      if (!isDeclaration[i]!) baseWeights[i]! *= policy.sourceFileWeightMultiplier;
  }
  const fileWeights = associationWeights(baseWeights, importCounts);
  const adjacentFiles = importAdjacency(program, files);
  const fileOrder = associationOrder(fileWeights, isDeclaration, policy.prioritizeSourceFiles);
  const associations = associateInOrder(fileWeights, adjacentFiles, fileOrder, count, policy.balancePenaltyMultiplier);
  for (let i = 0; i < associations.length; i++) checkers[i] = associations[i]!;
  return { count, checkers };
}

/**
 * Whether all declaration work is at most half of one average checker's load: source-dominated
 * programs such as VS Code then place source files first, and declaration-heavy ones such as MUI
 * docs, TypeScript and XState keep program order for locality.
 */
function shouldPrioritizeSourceFiles(totalWeight: number, declarationWeight: number, count: number): boolean {
  return declarationWeight * count * 2 <= totalWeight;
}

function associationPolicy(totalWeight: number, declarationWeight: number, count: number): AssociationPolicy {
  if (shouldPrioritizeSourceFiles(totalWeight, declarationWeight, count))
    return {
      prioritizeSourceFiles: true,
      sourceFileWeightMultiplier: 1,
      balancePenaltyMultiplier: prioritizedSourcePenalty,
    };
  if (count >= strongBalanceMinCheckerCount)
    return {
      prioritizeSourceFiles: false,
      sourceFileWeightMultiplier,
      balancePenaltyMultiplier,
    };
  return { prioritizeSourceFiles: false, sourceFileWeightMultiplier: 1, balancePenaltyMultiplier: 1 };
}

/**
 * The base weights plus one normalized unit per syntactic import: imports collectively weigh as much
 * as the program's syntax, so a file that imports much is placed with the files it imports.
 */
function associationWeights(baseWeights: readonly number[], importCounts: readonly number[]): number[] {
  let totalBaseWeight = 0;
  let totalImports = 0;
  for (let i = 0; i < baseWeights.length; i++) {
    totalBaseWeight += baseWeights[i]!;
    totalImports += importCounts[i]!;
  }
  const importWeight = totalImports > 0 ? Math.max(Math.floor(totalBaseWeight / totalImports), 1) : 0;
  const weights: number[] = [];
  for (let i = 0; i < baseWeights.length; i++) weights.push(baseWeights[i]! + importCounts[i]! * importWeight);
  return weights;
}

/**
 * The undirected import graph as file indices: an edge for each resolved import in the program, in
 * both directions (either file benefits from sharing the other's checker). Unresolved, external and
 * self imports have no edge, and several imports between the same pair of files add several edges.
 */
function importAdjacency(program: Program, files: readonly SourceFile[]): number[][] {
  const indices = new Map<string, number>();
  for (let i = 0; i < files.length; i++) indices.set(files[i]!.path, i);
  const adjacent: number[][] = [];
  for (let i = 0; i < files.length; i++) adjacent.push([]);
  for (let i = 0; i < files.length; i++) {
    for (const resolved of program.resolvedModulesOf(files[i]!)) {
      if (resolved.resolvedFileName === '') continue;
      const imported = program.getSourceFileForResolvedModule(resolved.resolvedFileName);
      if (imported === undefined) continue;
      const k = indices.get(imported.path);
      if (k === undefined || k === i) continue;
      adjacent[i]!.push(k);
      adjacent[k]!.push(i);
    }
  }
  return adjacent;
}

/**
 * The order files are placed in: source files before declarations, each group by descending weight
 * and then by program order, or `undefined` for program order itself.
 */
function associationOrder(
  fileWeights: readonly number[],
  isDeclaration: readonly boolean[],
  prioritizeSourceFiles: boolean,
): number[] | undefined {
  if (!prioritizeSourceFiles) return undefined;
  const order: number[] = [];
  for (let i = 0; i < fileWeights.length; i++) order.push(i);
  order.sort((left, right) => {
    if (isDeclaration[left] !== isDeclaration[right]) return isDeclaration[left]! ? 1 : -1;
    if (fileWeights[left] !== fileWeights[right]) return fileWeights[right]! - fileWeights[left]!;
    return left - right;
  });
  return order;
}

/**
 * Places each file, in `fileOrder`, on the checker where it has the most already-placed import
 * neighbors minus the increase of the checker's load penalty (its weight to the power of 3/2, scaled
 * by alpha), among the checkers that stay under `maxCheckerWeight`; when none can take it, the least
 * loaded checker takes it. Ties go to the lighter checker. The result is deterministic.
 */
function associateInOrder(
  fileWeights: readonly number[],
  adjacentFiles: readonly (readonly number[])[],
  fileOrder: readonly number[] | undefined,
  count: number,
  penaltyMultiplier: number,
): Int32Array {
  const n = fileWeights.length;
  const associations = new Int32Array(n).fill(-1);
  if (n === 0) return associations;
  let totalWeight = 0;
  let maxFileWeight = 0;
  let edgeCount = 0;
  for (let i = 0; i < n; i++) {
    totalWeight += fileWeights[i]!;
    maxFileWeight = Math.max(maxFileWeight, fileWeights[i]!);
    edgeCount += adjacentFiles[i]!.length;
  }
  const checkerWeights: number[] = [];
  for (let checker = 0; checker < count; checker++) checkerWeights.push(0);
  const averageCheckerWeight = Math.floor((totalWeight + count - 1) / count);
  const maxCheckerWeight = Math.max(maxFileWeight, averageCheckerWeight + Math.floor(averageCheckerWeight / 100));
  // alpha = m * sqrt(k) / W^(3/2): the penalty at which one more unit of work on a checker weighs
  // as much as one import edge, with m the number of edges and W the total weight.
  const alpha =
    (penaltyMultiplier * Math.floor(edgeCount / 2) * Math.sqrt(count)) / (totalWeight * Math.sqrt(totalWeight));
  const neighborCounts: number[] = [];
  for (let checker = 0; checker < count; checker++) neighborCounts.push(0);
  for (let position = 0; position < n; position++) {
    const fileIndex = fileOrder === undefined ? position : fileOrder[position]!;
    neighborCounts.fill(0);
    for (const adjacent of adjacentFiles[fileIndex]!) {
      const checker = associations[adjacent]!;
      if (checker >= 0) neighborCounts[checker]!++;
    }
    const fileWeight = fileWeights[fileIndex]!;
    let best = -1;
    let bestScore = -Infinity;
    for (let checker = 0; checker < count; checker++) {
      const weight = checkerWeights[checker]!;
      if (weight + fileWeight > maxCheckerWeight) continue;
      const newWeight = weight + fileWeight;
      const penalty = alpha * (newWeight * Math.sqrt(newWeight) - weight * Math.sqrt(weight));
      const score = neighborCounts[checker]! - penalty;
      if (score > bestScore || (score === bestScore && (best < 0 || weight < checkerWeights[best]!))) {
        best = checker;
        bestScore = score;
      }
    }
    if (best < 0) {
      best = 0;
      for (let checker = 1; checker < count; checker++)
        if (checkerWeights[checker]! < checkerWeights[best]!) best = checker;
    }
    associations[fileIndex] = best;
    checkerWeights[best]! += fileWeight;
  }
  return associations;
}

/** Packs expensive import groups first, favoring queues that already contain their siblings or use their dependencies. */
export function clusteredCheckerQueues(
  files: readonly SourceFile[],
  order: readonly number[],
  cost: readonly number[],
  imports: readonly (readonly number[])[],
  libraryCost: readonly number[],
  groups: readonly number[][],
  count: number,
): number[][] {
  const grouped = new Set<number>();
  const entries: number[][] = groups.slice();
  for (const group of groups) for (const i of group) grouped.add(i);
  let total = 0;
  for (const i of order) {
    total += cost[i]!;
    if (!grouped.has(i)) entries.push([i]);
  }
  const entryCost = (entry: readonly number[]): number => {
    let sum = 0;
    for (const i of entry) sum += cost[i]!;
    return sum;
  };
  entries.sort((a, b) => entryCost(b) - entryCost(a) || a[0]! - b[0]!);
  const ceiling = (total / count) * 1.25;
  const queues: number[][] = [];
  const loads: number[] = [];
  const dirs: Set<string>[] = [];
  const used: Set<number>[] = [];
  for (let c = 0; c < count; c++) {
    queues.push([]);
    loads.push(0);
    dirs.push(new Set<string>());
    used.push(new Set<number>());
  }
  for (const entry of entries) {
    const weight = entryCost(entry);
    const directories = new Set<string>();
    const dependencies = new Set<number>();
    for (const i of entry) {
      directories.add(getDirectoryPath(files[i]!.path));
      dependencies.add(i);
      for (const dependency of imports[i]!) dependencies.add(dependency);
    }
    let least = 0;
    let best = -1;
    let bestScore = Infinity;
    for (let c = 0; c < count; c++) {
      const load = loads[c]!;
      if (load < loads[least]!) least = c;
      if (load + weight > ceiling) continue;
      let directoryAffinity = 0;
      let importAffinity = 0;
      for (const directory of directories) if (dirs[c]!.has(directory)) directoryAffinity += weight / directories.size;
      for (const dependency of dependencies)
        if (used[c]!.has(dependency)) importAffinity += libraryCost[dependency]! + cost[dependency]!;
      const score = load - 2 * directoryAffinity - Math.min(weight, importAffinity);
      if (score < bestScore || (score === bestScore && load < loads[best]!)) {
        best = c;
        bestScore = score;
      }
    }
    const owner = best < 0 ? least : best;
    loads[owner]! += weight;
    for (const i of entry) queues[owner]!.push(i);
    for (const directory of directories) dirs[owner]!.add(directory);
    for (const dependency of dependencies) used[owner]!.add(dependency);
  }
  for (const queue of queues) queue.sort((a, b) => cost[b]! - cost[a]! || a - b);
  return queues;
}
