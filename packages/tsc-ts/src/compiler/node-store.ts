// The node store: the columnar backing a packed AST will read (DESIGN 2b, step 1). This step changes nothing the
// compiler reads: `Node` keeps its fields, and with `TSC_TS_NODE_STORE` set the store is filled from every node's
// class fields once the program is bound (`mirrorNodes`) and then read back against those fields (`verifyNodes`), so
// a divergence is reported instead of silently accumulating. Without the variable nothing is mirrored or compared.
import { NodeVisitor, type Node, type SourceFile } from './ast.js';

/** Whether the node store is enabled (`TSC_TS_NODE_STORE` set and non-empty). */
export const nodeStoreEnabled = (() => {
  const value = process.env.TSC_TS_NODE_STORE;
  return value !== undefined && value !== '';
})();

/** One growable int32 column, indexed by the node's program-wide id. */
class Column {
  private values = new Int32Array(1 << 16);
  private count = 0;

  get(id: number): number {
    return id < this.values.length ? this.values[id]! : 0;
  }

  set(id: number, value: number): void {
    if (id >= this.values.length) {
      let size = this.values.length;
      while (size <= id) size *= 2;
      const grown = new Int32Array(size);
      grown.set(this.values);
      this.values = grown;
    }
    this.values[id] = value;
    if (id >= this.count) this.count = id + 1;
  }

  get length(): number {
    return this.count;
  }
}

/** The base fields of every node the program constructed, by node id (0 is the null node). */
export class NodeStore {
  readonly kind = new Column();
  readonly flags = new Column();
  readonly pos = new Column();
  readonly end = new Column();
  /** The parent's node id, 0 for none. */
  readonly parent = new Column();
  mirrored = 0;
  compared = 0;
  mismatches = 0;

  /** Records a node's base fields. */
  add(id: number, kind: number, flags: number, pos: number, end: number, parent: number): void {
    this.kind.set(id, kind);
    this.flags.set(id, flags);
    this.pos.set(id, pos);
    this.end.set(id, end);
    this.parent.set(id, parent);
    this.mirrored++;
  }

  /** Reports a read whose store value differs from the class field; the first few are printed. */
  mismatch(field: string, id: number, expected: number, actual: number): void {
    this.mismatches++;
    if (this.mismatches <= 20)
      process.stderr.write(`node-store: mismatch ${field} id=${id} class=${expected} store=${actual}\n`);
  }

  /** The number of nodes mirrored, reads compared and mismatches, for a run's summary. */
  summary(): string {
    return `node-store: ${this.mirrored} nodes mirrored, ${this.compared} reads compared, ${this.mismatches} mismatches`;
  }
}

export const nodeStore = new NodeStore();
if (nodeStoreEnabled) process.on('exit', () => process.stderr.write(nodeStore.summary() + '\n'));

/** The kind of `node`, from the store when it is verifying, else the class field. */
export function kindOf(node: Node): number {
  if (!nodeStoreEnabled) return node.kind;
  const store = nodeStore.kind.get(node.id);
  nodeStore.compared++;
  if (store !== node.kind) nodeStore.mismatch('kind', node.id, node.kind, store);
  return store;
}

/** The flags of `node`, from the store when it is verifying, else the class field. */
export function flagsOf(node: Node): number {
  if (!nodeStoreEnabled) return node.flags;
  const store = nodeStore.flags.get(node.id);
  nodeStore.compared++;
  if (store !== node.flags) nodeStore.mismatch('flags', node.id, node.flags, store);
  return store;
}

/** The start of `node`, from the store when it is verifying, else the class field. */
export function posOf(node: Node): number {
  if (!nodeStoreEnabled) return node.pos;
  const store = nodeStore.pos.get(node.id);
  nodeStore.compared++;
  if (store !== node.pos) nodeStore.mismatch('pos', node.id, node.pos, store);
  return store;
}

/** The end of `node`, from the store when it is verifying, else the class field. */
export function endOf(node: Node): number {
  if (!nodeStoreEnabled) return node.end;
  const store = nodeStore.end.get(node.id);
  nodeStore.compared++;
  if (store !== node.end) nodeStore.mismatch('end', node.id, node.end, store);
  return store;
}

/** The parent id of `node`, 0 for none, from the store when it is verifying. */
export function parentIdOf(node: Node): number {
  const expected = node.parent === undefined ? 0 : node.parent.id;
  if (!nodeStoreEnabled) return expected;
  const store = nodeStore.parent.get(node.id);
  nodeStore.compared++;
  if (store !== expected) nodeStore.mismatch('parent', node.id, expected, store);
  return store;
}

/** Fills the store from a node's class fields and walks its children. */
class MirrorVisitor extends NodeVisitor {
  visitNode(node: Node): boolean {
    nodeStore.add(node.id, node.kind, node.flags, node.pos, node.end, node.parent === undefined ? 0 : node.parent.id);
    node.forEachChild(this);
    return false;
  }
}

/** Reads the store back and compares it with the same node's class fields. */
class VerifyVisitor extends NodeVisitor {
  visitNode(node: Node): boolean {
    kindOf(node);
    flagsOf(node);
    posOf(node);
    endOf(node);
    parentIdOf(node);
    node.forEachChild(this);
    return false;
  }
}

/** Mirrors every node of `files` into the store (a verifying run only). */
export function mirrorNodes(files: readonly SourceFile[]): void {
  if (!nodeStoreEnabled) return;
  const visitor = new MirrorVisitor();
  for (const file of files) visitor.visitNode(file);
}

/** Compares every node of `files` in the store with its class fields (a verifying run only). */
export function verifyNodes(files: readonly SourceFile[]): void {
  if (!nodeStoreEnabled) return;
  const visitor = new VerifyVisitor();
  for (const file of files) visitor.visitNode(file);
}

/** Mirrors and verifies a bound program's nodes; called once per checked program in a verifying run. */
export function verifyNodeStore(program: { getSourceFiles(): readonly SourceFile[] }): void {
  if (!nodeStoreEnabled) return;
  const files = program.getSourceFiles();
  mirrorNodes(files);
  verifyNodes(files);
}
