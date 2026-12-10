// An API session: snapshots of opened projects, and the handles given to the
// client for symbols, types, signatures and nodes within each snapshot.
import * as backend from './backend.js';
import type { Node, Project, Signature, SourceFile, Symbol, Type } from './backend.js';
import { ApiError, ClientError, InvalidRequestError } from './errors.js';
import type { Reply, Response } from './connection.js';
import type { ClientFileSystem } from './fs.js';
import { normalizeAbsolutePath, toPath, uriToFileName } from './paths.js';
import { literalValueResponse } from './proto.js';
import type * as proto from './proto.js';
import { decodeText } from './protocol.js';
import { escapeAllInternalSymbolNames } from '../compiler/symbol.js';

export interface SessionOptions {
  fs: ClientFileSystem;
  currentDirectory: string;
  defaultLibraryPath: string;
  useCaseSensitiveFileNames: boolean;
  // Keep each source file's encoding after the first getSourceFile, for the clients that follow (`--listen`,
  // where parsed files outlive a client).
  keepEncodings?: boolean;
}

// A project as one snapshot has it. Snapshots share it until it changes, which makes a new one.
interface LoadedProject {
  id: string;
  // The project's lifetime across snapshots, which requests name it by.
  handle: number;
  // The config file, or the inferred project's name.
  configFileName: string;
  inferred: boolean;
  project: Project;
  // The program does not have the changes reported since it was made (fileNotifications), or the inferred project's
  // new roots. A snapshot keeps the old program until a request ensures it (ensurePrograms, or opening the project
  // or one of its files), as tsc 7.1 does.
  dirty: boolean;
  // The paths of those changes, and whether they need the config read again.
  pendingPaths: readonly string[];
  reloadConfig: boolean;
  // The inferred project's roots, when they changed and its program has not yet.
  roots: readonly string[] | undefined;
}

interface OpenFile {
  fileName: string;
  configPath: string | undefined;
}

// The project of open files outside every config file, as in tsgo.
const inferredProjectName = '/dev/null/inferred';

// Types and signatures have per-checker ids, so each project has its own table.
interface Registry {
  types: Map<number, Type>;
  signatures: Map<number, Signature>;
  // The types and signatures replies have carried (proto.TypeReply).
  sentTypes: Set<number>;
  sentSignatures: Set<number>;
}

class SnapshotData {
  // The symbols the snapshot owns (symbolOwnerFile has none) that were returned, and the project each came from first.
  readonly symbols = new Map<number, Symbol>();
  readonly symbolProjects = new Map<number, string>();
  readonly registries = new Map<string, Registry>();
  // The symbols replies have carried (proto.SymbolReply).
  readonly sentSymbols = new Set<number>();

  constructor(
    readonly id: number,
    // The session's files, which name parsed files by their node IDs.
    readonly files: backend.SessionFiles,
    // Configured projects sorted by config file name, then the inferred project.
    readonly projects: readonly LoadedProject[],
    // Config paths the client opened, and the files it opened by path.
    readonly openProjects: ReadonlySet<string>,
    readonly openFiles: ReadonlyMap<string, OpenFile>,
  ) {}

  project(id: string | number | undefined): LoadedProject {
    for (const p of this.projects) if (typeof id === 'number' ? p.handle === id : p.id === id) return p;
    throw new ClientError(`project ${id ?? ''} not found`);
  }

  handle(projectId: string): number {
    for (const p of this.projects) if (p.id === projectId) return p.handle;
    throw new ClientError(`project ${projectId} not found`);
  }

  registry(projectId: string): Registry {
    let registry = this.registries.get(projectId);
    if (registry === undefined) {
      registry = { types: new Map(), signatures: new Map(), sentTypes: new Set(), sentSignatures: new Set() };
      this.registries.set(projectId, registry);
    }
    return registry;
  }
}

// The projects and open files of a snapshot being made, starting from its base snapshot's.
class SnapshotState {
  readonly loaded = new Map<string, LoadedProject>();
  inferred: LoadedProject | undefined = undefined;
  readonly openProjects: Set<string>;
  readonly openFiles: Map<string, OpenFile>;

  constructor(base: SnapshotData | undefined) {
    this.openProjects = new Set(base?.openProjects ?? []);
    this.openFiles = new Map(base?.openFiles ?? []);
    for (const p of base?.projects ?? []) {
      if (p.inferred) this.inferred = p;
      else this.loaded.set(p.id, p);
    }
  }

  get(id: string): LoadedProject | undefined {
    return id === inferredProjectName ? this.inferred : this.loaded.get(id);
  }

  set(p: LoadedProject): void {
    if (p.inferred) this.inferred = p;
    else this.loaded.set(p.id, p);
  }

  all(): LoadedProject[] {
    const projects = [...this.loaded.values()];
    if (this.inferred !== undefined) projects.push(this.inferred);
    return projects;
  }

  projects(): LoadedProject[] {
    const projects = [...this.loaded.values()].sort((a, b) => compareStrings(a.configFileName, b.configFileName));
    if (this.inferred !== undefined) projects.push(this.inferred);
    return projects;
  }
}

// Type flags and object flags that decide which type data is sent.
const enum TypeFlags {
  Freshable = 80896,
  Literal = 15360,
  Object = 1048576,
  UnionOrIntersection = 402653184,
  Index = 2097152,
  IndexedAccess = 33554432,
  Conditional = 67108864,
  Substitution = 16777216,
  TemplateLiteral = 4194304,
  StringMapping = 8388608,
  TypeParameter = 524288,
  Intrinsic = 393983,
  UniqueESSymbol = 1 << 14,
}

const enum ObjectFlags {
  ClassOrInterface = 3,
  Reference = 4,
  Tuple = 8,
}

// TypeFormatFlags.AllowUniqueESSymbolType | UseAliasDefinedOutsideCurrentScope
const defaultTypeFormatFlags = 0x100000 | 0x4000;

interface TimingEntry {
  method: string;
  processingTimeMs: number;
  timestamp: number;
}

interface ServerTiming {
  enabled: boolean;
  totals: { requestCount: number; totalProcessingTimeMs: number };
  recentRequests: TimingEntry[];
}

// A per-request query context: the snapshot and the project it targets.
class Query {
  constructor(
    readonly snapshot: SnapshotData,
    readonly loaded: LoadedProject,
  ) {}

  get project(): Project {
    return this.loaded.project;
  }

  get projectId(): string {
    return this.loaded.id;
  }

  type(id: number | undefined): Type {
    return resolveType(this.snapshot, this.projectId, id);
  }

  /**
   * The symbol a reference names, in this query's checker: a symbol of this snapshot, or of one of the program's
   * source files, which the descriptor must name exactly.
   */
  symbol(ref: proto.SymbolReference | null | undefined): Symbol {
    const reference = ref ?? {};
    const kind = reference.kind ?? 0;
    if (kind === SymbolOwnerKind.Snapshot) {
      if (reference.snapshot !== this.snapshot.id || hasFile(reference)) {
        throw new ClientError('snapshot symbol reference does not match the requested checker');
      }
      return resolveSnapshotSymbol(this.snapshot, reference.id);
    }
    if (kind !== SymbolOwnerKind.File) throw new ClientError(`invalid symbol reference kind ${kind}`);
    const descriptor = reference.file;
    if (!isFileReference(reference) || descriptor === undefined || descriptor === null) {
      throw new ClientError('invalid file symbol reference');
    }
    const file = this.project.sourceFileByPath(descriptor.path ?? '');
    if (file === undefined || !sameDescriptor(sourceFileDescriptor(this.snapshot.files, file), descriptor)) {
      throw new ClientError('source file is not part of the requested program');
    }
    return resolveFileSymbol(file, reference.id, 'symbol handle %d not found in source file');
  }

  signature(id: number | undefined): Signature {
    return resolveSignature(this.snapshot, this.projectId, id);
  }

  node(handle: proto.NodeHandle | undefined): Node {
    return resolveNode(this.project, this.snapshot.files, handle ?? '');
  }

  typeResponse(type: Type | undefined): proto.TypeReply | null {
    return type === undefined ? null : typeResponse(this.snapshot, this.projectId, type);
  }

  typeResponses(types: Type[]): proto.TypeReply[] {
    return types.map((t) => typeResponse(this.snapshot, this.projectId, t));
  }

  symbolResponse(symbol: Symbol | undefined): proto.SymbolReply | null {
    return symbol === undefined ? null : symbolResponse(this.snapshot, symbol, this.projectId);
  }

  symbolResponses(symbols: Symbol[]): proto.SymbolReply[] {
    return symbols.map((s) => symbolResponse(this.snapshot, s, this.projectId));
  }

  // A symbol inside another response object, which is never a bare id.
  symbolData(symbol: Symbol): proto.SymbolResponse {
    return symbolData(this.snapshot, symbol, this.projectId);
  }

  signatureResponse(signature: Signature | undefined): proto.SignatureReply | null {
    return signature === undefined ? null : signatureResponse(this.snapshot, this.projectId, signature);
  }

  sourceFile(file: proto.DocumentIdentifier): SourceFile {
    const sourceFile = this.project.sourceFile(documentFileName(file));
    if (sourceFile === undefined) throw new ClientError(`source file not found: ${documentString(file)}`);
    return sourceFile;
  }
}

export class Session {
  private readonly snapshots = new Map<number, SnapshotData>();
  private nextSnapshotId = 1;
  // A project's lifetime handle, which requests name it by; it stays with the project's id across snapshots.
  private readonly projectHandles = new Map<string, number>();
  private nextProjectHandle = 1;
  // Files the client retained (retainSourceFile), by lease.
  private readonly leases = new Map<number, SourceFile>();
  private nextLeaseId = 1;
  private timing: ServerTiming | undefined;
  // Whether replies name objects the client holds by their ids (proto.InitializeParams).
  private objectReferences = false;
  // The snapshot kept at the end of the last client, for the next client to resume (0: none).
  private retainedSnapshot = 0;
  // Whether the current client has not made a snapshot request yet, so a createSnapshot can drop a retained snapshot it
  // does not resume.
  private clientStart = false;
  // File contents and parsed files kept across snapshots.
  private readonly files: backend.SessionFiles;
  // The projects the live snapshots keep. One no snapshot keeps any more is disposed, which frees its
  // program.
  private readonly liveProjects = new Set<Project>();

  constructor(
    private readonly options: SessionOptions,
    collectTiming: boolean,
  ) {
    this.files = new backend.SessionFiles((fileName) => this.toPath(fileName), options.useCaseSensitiveFileNames);
    if (collectTiming) {
      this.timing = { enabled: true, totals: { requestCount: 0, totalProcessingTimeMs: 0 }, recentRequests: [] };
    }
  }

  // Ends a client's session (`--listen`): keeps the project of its newest snapshot for the next client to resume,
  // frees the projects of older snapshots, and forgets the file contents the client read, so a client that does not
  // resume reads every file again as from a new server. Parsed files stay, so a resuming client's unchanged files keep
  // their syntax trees; it names the kept snapshot in updateSnapshot and sends the changes it made as file
  // notifications.
  retainForNextClient(): void {
    let newest = 0;
    for (const id of this.snapshots.keys()) if (id > newest) newest = id;
    for (const id of this.snapshots.keys()) if (id !== newest) this.snapshots.delete(id);
    // The kept project's linked paths stay, so a change reported by a real path invalidates its linked file. The
    // parsed files stay for the next client whether it resumes the snapshot or not.
    this.files.resetForClient(newest !== 0);
    this.retainFiles(true);
    this.leases.clear();
    this.nextLeaseId = 1;
    this.nextSnapshotId = newest + 1;
    this.retainedSnapshot = newest;
    this.objectReferences = false;
    this.resetServerTiming();
  }

  // Requests name projects by their lifetime handle; handlers name them by the id of the snapshot's project.
  private normalizeProjectHandles(params: unknown): void {
    if (params === null || typeof params !== 'object') return;
    const outer = params as {
      snapshot?: unknown;
      project?: unknown;
      symbol?: { snapshot?: unknown; project?: unknown } | null;
    };
    const snapshot = this.normalizeProjectHandle(outer, outer.snapshot);
    if (outer.symbol !== undefined && outer.symbol !== null)
      this.normalizeProjectHandle(outer.symbol, outer.symbol.snapshot ?? snapshot);
  }

  private normalizeProjectHandle(owner: { project?: unknown }, snapshotId: unknown): unknown {
    if (typeof owner.project !== 'number' || typeof snapshotId !== 'number') return snapshotId;
    const data = this.snapshots.get(snapshotId);
    if (data !== undefined) owner.project = data.project(owner.project).id;
    return snapshotId;
  }

  private projectHandle(id: string): number {
    let handle = this.projectHandles.get(id);
    if (handle === undefined) {
      handle = this.nextProjectHandle++;
      this.projectHandles.set(id, handle);
    }
    return handle;
  }

  // Notes that a new client connected: a createSnapshot from it drops a snapshot kept for resuming, and starts the
  // snapshot ids over, so a client that does not resume gets the ids a new server gives.
  beginClient(): void {
    this.clientStart = true;
  }

  // Drops the snapshot kept for a client that did not resume it, and frees its project.
  private discardRetained(): void {
    if (this.retainedSnapshot === 0) return;
    this.snapshots.delete(this.retainedSnapshot);
    this.retainedSnapshot = 0;
    this.nextSnapshotId = 1;
    // The client opens a project afresh: its linked paths are not the kept project's, but the parsed files stay
    // for the project it opens.
    this.files.resetForClient(false);
    this.retainFiles(true);
  }

  // Handles a request whose payload is its JSON params, or for `echo`, any bytes.
  handle(method: string, payload: Uint8Array): Response {
    if (method === 'getServerTiming') return { ok: true, reply: JSON.stringify(this.serverTiming()) };
    if (method === 'resetServerTiming') {
      this.resetServerTiming();
      return { ok: true, reply: 'null' };
    }
    const start = this.timing === undefined ? 0 : Date.now();
    try {
      // As tsgo, echo returns the payload's bytes as they are, which need not be UTF-8 text.
      if (method === 'echo') return { ok: true, reply: payload.slice() };
      sending = this.objectReferences ? new SentIds() : null;
      const params = parseParams(method, decodeText(payload));
      this.normalizeProjectHandles(params);
      // What a request creates belongs to the region of the project it targets, which its snapshot's
      // release frees (requestProject).
      const project = this.requestProject(params);
      return {
        ok: true,
        reply: project === undefined ? this.dispatch(method, params) : project.run(() => this.dispatch(method, params)),
      };
    } catch (e) {
      sending?.unmark();
      // Classified here: natively, a caught value passed on loses its class.
      // Compiler failures read like Go panics.
      // oxfmt-ignore
      if (e instanceof ApiError) return { ok: false, error: e.message }; // scriptc-allow SC6107 an instanceof check on a runtime value
      if (e instanceof SyntaxError) {
        return {
          ok: false,
          error: new InvalidRequestError(`failed to unmarshal ${method} params: ${e.message}`).message,
        };
      }
      return { ok: false, error: backend.panicMessage(e) };
    } finally {
      sending = null;
      if (this.timing !== undefined) this.record(method, Date.now() - start);
    }
  }

  // oxfmt-ignore
  private dispatch(method: string, params: unknown): Reply { // scriptc-allow SC6107 the request payload is typed at run time
    switch (method) {
      case 'ping':
        return '"pong"';
      case 'initialize':
        return JSON.stringify(this.initialize(params as proto.InitializeParams | null));
      case 'createSnapshot':
        return JSON.stringify(this.createSnapshot(params as proto.SnapshotChangesParams | null));
      case 'updateSnapshot':
        return JSON.stringify(this.updateSnapshot(params as proto.UpdateSnapshotParams | null));
      case 'retainSourceFile':
        return JSON.stringify(this.retainSourceFile(params as proto.RetainSourceFileParams | null));
      case 'releaseSourceFile':
        return JSON.stringify(this.releaseSourceFile(params as proto.ReleaseSourceFileParams | null));
      case 'release':
        return JSON.stringify(this.release(params as proto.ReleaseParams | null));
      case 'parseConfigFile':
        return JSON.stringify(this.parseConfigFile(params as proto.FileParams));
      case 'getDefaultProjectForFile':
        return JSON.stringify(this.defaultProjectForFile(params as proto.SnapshotFileParams));
      case 'getSourceFile':
        return this.sourceFile(params as proto.ProjectFileParams);
      case 'getSourceFileNames':
        return JSON.stringify(this.sourceFileNames(params as proto.ProjectParams));
      case 'getSourceFileMetadata':
        return JSON.stringify(this.sourceFileMetadata(params as proto.ProjectFileParams));
      case 'getSymbolAtPosition':
        return JSON.stringify(this.symbolAtPosition(params as proto.PositionParams));
      case 'getSymbolsAtPositions':
        return JSON.stringify(this.symbolsAtPositions(params as proto.PositionsParams));
      case 'getSymbolAtLocation':
        return JSON.stringify(this.symbolAtLocation(params as proto.LocationParams));
      case 'getSymbolsAtLocations':
        return JSON.stringify(this.symbolsAtLocations(params as proto.LocationsParams));
      case 'getTypeOfSymbol':
        return JSON.stringify(this.typeOfSymbol(params as proto.SymbolParams, false));
      case 'getDeclaredTypeOfSymbol':
        return JSON.stringify(this.typeOfSymbol(params as proto.SymbolParams, true));
      case 'getTypesOfSymbols':
        return JSON.stringify(this.typesOfSymbols(params as proto.SymbolsParams));
      case 'resolveName':
        return JSON.stringify(this.resolveName(params as proto.ResolveNameParams));
      case 'getSignaturesOfTypes':
        return JSON.stringify(this.signaturesOfTypes(params as proto.SignaturesOfTypesParams));
      case 'getSignaturesOfType':
        return JSON.stringify(this.signaturesOfType(params as proto.SignaturesOfTypeParams));
      case 'getResolvedSignature':
        return JSON.stringify(this.resolvedSignature(params as proto.LocationParams));
      case 'getResolvedSignatures':
        return JSON.stringify(this.resolvedSignatures(params as proto.LocationsParams));
      case 'getContextualTypes':
        return JSON.stringify(this.contextualTypes(params as proto.LocationsParams));
      case 'getTypeAtLocation':
        return JSON.stringify(this.typeAtLocation(params as proto.LocationParams));
      case 'getTypeAtLocations':
        return JSON.stringify(this.typeAtLocations(params as proto.LocationsParams));
      case 'getTypeAtPosition':
        return JSON.stringify(this.typeAtPosition(params as proto.PositionParams));
      case 'getTypesAtPositions':
        return JSON.stringify(this.typesAtPositions(params as proto.PositionsParams));
      case 'getParentOfSymbol':
      case 'getExportSymbolOfSymbol':
        return JSON.stringify(this.symbolOfSymbol(method, params as proto.SymbolPropertyParams));
      case 'getMembersOfSymbol':
      case 'getExportsOfSymbol':
        return JSON.stringify(this.symbolTableOfSymbol(method, params as proto.SymbolPropertyParams));
      case 'getSymbolOfType':
      case 'getAliasSymbolOfType':
        return JSON.stringify(this.symbolOfType(method, params as proto.ObjectParams));
      case 'getTargetOfType':
      case 'getFreshTypeOfType':
      case 'getRegularTypeOfType':
      case 'getObjectTypeOfType':
      case 'getIndexTypeOfType':
      case 'getCheckTypeOfType':
      case 'getExtendsTypeOfType':
      case 'getBaseTypeOfType':
      case 'getConstraintOfType':
        return JSON.stringify(this.typeOfType(method, params as proto.ObjectParams));
      case 'getTypesOfType':
      case 'getTypeParametersOfType':
      case 'getOuterTypeParametersOfType':
      case 'getLocalTypeParametersOfType':
      case 'getAliasTypeArgumentsOfType':
        return JSON.stringify(this.typesOfType(method, params as proto.ObjectParams));
      case 'getTypeParametersOfSignature':
        return JSON.stringify(this.typeParametersOfSignature(params as proto.ObjectParams));
      case 'getParametersOfSignature':
        return JSON.stringify(this.parametersOfSignature(params as proto.ObjectParams));
      case 'getThisParameterOfSignature':
        return JSON.stringify(this.thisParameterOfSignature(params as proto.ObjectParams));
      case 'getTargetOfSignature':
        return JSON.stringify(this.targetOfSignature(params as proto.ObjectParams));
      case 'getContextualType':
        return JSON.stringify(this.contextualType(params as proto.LocationParams));
      case 'getBaseTypesOfLiteralTypes':
        return JSON.stringify(this.baseTypesOfLiteralTypes(params as proto.TypesParams));
      case 'getBaseTypeOfLiteralType':
      case 'getWidenedType':
      case 'getBaseConstraintOfType':
        return JSON.stringify(this.checkerTypeOfType(method, params as proto.TypeParams));
      case 'getNonNullableType':
      case 'getApparentType':
      case 'getConstraintOfTypeParameter':
        return JSON.stringify(this.checkerTypeOfObject(method, params as proto.ObjectParams));
      case 'getTypeFromTypeNode':
        return JSON.stringify(this.typeFromTypeNode(params as proto.LocationParams));
      case 'getParameterType':
        return JSON.stringify(this.parameterType(params as proto.ParameterTypeParams));
      case 'isArrayLikeType':
      case 'isArrayType':
        return JSON.stringify(this.typePredicate(method, params as proto.TypeParams));
      case 'isTypeAssignableTo':
        return JSON.stringify(this.isTypeAssignableTo(params as proto.AssignabilityParams));
      case 'areTypesAssignable':
        return JSON.stringify(this.typesAssignable(params as proto.AssignabilityPairsParams));
      case 'getShorthandAssignmentValueSymbol':
        return JSON.stringify(this.shorthandAssignmentValueSymbol(params as proto.LocationParams));
      case 'getTypeOfSymbolAtLocation':
        return JSON.stringify(this.typeOfSymbolAtLocation(params as proto.SymbolAtLocationParams));
      case 'typeToTypeNode':
        return this.typeToTypeNode(params as proto.TypeToTypeNodeParams);
      case 'signatureToSignatureDeclaration':
        return this.signatureToSignatureDeclaration(params as proto.SignatureToDeclarationParams);
      case 'typeToString':
        return JSON.stringify(this.typeToString(params as proto.TypeToTypeNodeParams));
      case 'printNode':
        return JSON.stringify(this.printNode(params as proto.PrintNodeParams));
      case 'isContextSensitive':
        return JSON.stringify(this.isContextSensitive(params as proto.LocationParams));
      case 'getReturnTypeOfSignature':
        return JSON.stringify(this.returnTypeOfSignature(params as proto.ObjectParams));
      case 'getRestTypeOfSignature':
        return JSON.stringify(this.restTypeOfSignature(params as proto.SignatureParams));
      case 'getReturnTypesOfSignatures':
        return JSON.stringify(this.returnTypesOfSignatures(params as proto.SignaturesParams));
      case 'getTypePredicateOfSignature':
        return JSON.stringify(this.typePredicateOfSignature(params as proto.SignatureParams));
      case 'getBaseTypes':
      case 'getTypeArguments':
        return JSON.stringify(this.checkerTypesOfType(method, params as proto.TypeParams));
      case 'getPropertiesOfType':
        return JSON.stringify(this.propertiesOfType(params as proto.TypeParams));
      case 'getPropertiesOfTypes':
        return JSON.stringify(this.propertiesOfTypes(params as proto.TypesParams));
      case 'getPropertyOfType':
        return JSON.stringify(this.propertyOfType(params as proto.NamedTypeParams));
      case 'getPropertyOfTypes':
        return JSON.stringify(this.propertyOfTypes(params as proto.NamedTypesParams));
      case 'getIndexInfosOfType':
        return JSON.stringify(this.indexInfosOfType(params as proto.TypeParams));
      case 'getTrueTypeOfConditionalType':
      case 'getFalseTypeOfConditionalType':
        return JSON.stringify(this.branchOfConditionalType(method, params as proto.ObjectParams));
      case 'getConstantValue':
        return JSON.stringify(this.constantValue(params as proto.LocationParams));
      case 'getConstantValues':
        return JSON.stringify(this.constantValues(params as proto.LocationsParams));
      case 'getSignatureFromDeclaration':
        return JSON.stringify(this.signatureFromDeclaration(params as proto.LocationParams));
      case 'getSignaturesFromDeclarations':
        return JSON.stringify(this.signaturesFromDeclarations(params as proto.LocationsParams));
      case 'getExportSpecifierLocalTargetSymbol':
        return JSON.stringify(this.exportSpecifierLocalTargetSymbol(params as proto.LocationParams));
      case 'getAliasedSymbol':
      case 'getImmediateAliasedSymbol':
        return JSON.stringify(this.aliasedSymbol(method, params as proto.SymbolParams));
      case 'getAliasedSymbols':
        return JSON.stringify(this.aliasedSymbols(params as proto.SymbolsParams));
      case 'getExportsOfModule':
        return JSON.stringify(this.exportsOfModule(params as proto.SymbolParams));
      case 'getMemberInModuleExports':
        return JSON.stringify(this.memberInModuleExports(params as proto.NamedSymbolParams));
      case 'getAnyType':
        return JSON.stringify(this.intrinsicType('any', params as proto.ProjectParams));
      case 'getStringType':
        return JSON.stringify(this.intrinsicType('string', params as proto.ProjectParams));
      case 'getNumberType':
        return JSON.stringify(this.intrinsicType('number', params as proto.ProjectParams));
      case 'getBooleanType':
        return JSON.stringify(this.intrinsicType('boolean', params as proto.ProjectParams));
      case 'getVoidType':
        return JSON.stringify(this.intrinsicType('void', params as proto.ProjectParams));
      case 'getUndefinedType':
        return JSON.stringify(this.intrinsicType('undefined', params as proto.ProjectParams));
      case 'getNullType':
        return JSON.stringify(this.intrinsicType('null', params as proto.ProjectParams));
      case 'getNeverType':
        return JSON.stringify(this.intrinsicType('never', params as proto.ProjectParams));
      case 'getUnknownType':
        return JSON.stringify(this.intrinsicType('unknown', params as proto.ProjectParams));
      case 'getBigIntType':
        return JSON.stringify(this.intrinsicType('bigint', params as proto.ProjectParams));
      case 'getESSymbolType':
        return JSON.stringify(this.intrinsicType('symbol', params as proto.ProjectParams));
      case 'getWellKnownSymbols':
        return JSON.stringify(this.wellKnownSymbols(params as proto.ProjectParams));
      case 'getSyntacticDiagnostics':
        return JSON.stringify(this.fileDiagnostics('syntactic', params as proto.FilesParams));
      case 'getBindDiagnostics':
        return JSON.stringify(this.fileDiagnostics('bind', params as proto.FilesParams));
      case 'getSemanticDiagnostics':
        return JSON.stringify(this.fileDiagnostics('semantic', params as proto.FilesParams));
      case 'getSuggestionDiagnostics':
        return JSON.stringify(this.fileDiagnostics('suggestion', params as proto.FilesParams));
      case 'getDeclarationDiagnostics':
        return JSON.stringify(this.fileDiagnostics('declaration', params as proto.FilesParams));
      case 'getDiagnosticsOfCheckedFiles':
        return JSON.stringify(this.diagnosticsOfCheckedFiles(params as proto.FilesParams));
      case 'getConfigFileParsingDiagnostics':
        return JSON.stringify(this.projectDiagnostics('config', params as proto.DiagnosticsParams));
      case 'getProgramDiagnostics':
        return JSON.stringify(this.projectDiagnostics('program', params as proto.DiagnosticsParams));
      case 'getGlobalDiagnostics':
        return JSON.stringify(this.projectDiagnostics('global', params as proto.DiagnosticsParams));
      case 'getCompletionsAtPosition':
        return JSON.stringify(this.completionsAtPosition(params as proto.CompletionsParams));
      case 'getImportAdderEdits':
        return JSON.stringify(this.importAdderEdits(params as proto.ImportAdderEditsParams));
      case 'getJsDocTags':
        return JSON.stringify(this.jsDocTags(params as proto.SymbolParams));
      case 'getDocumentationComment':
        return JSON.stringify(this.documentationComment(params as proto.SymbolParams));
      case 'getReferencesToSymbolInFile':
        return JSON.stringify(this.referencesToSymbolInFile(params as proto.SymbolFileParams));
      case 'getReferencedSymbolsForNode':
        return JSON.stringify(this.referencedSymbolsForNode(params as proto.ReferencedSymbolsParams));
      case 'getSignatureUsages':
        return JSON.stringify(this.signatureUsages(params as proto.SignatureUsagesParams));
      case 'startCPUProfile':
      case 'stopCPUProfile':
      case 'saveHeapProfile':
        throw new Error(`${method} is not supported`);
    }
    throw new InvalidRequestError(`unknown API method "${method}"`);
  }

  // Lifecycle

  private initialize(params: proto.InitializeParams | null): proto.InitializeResponse {
    this.objectReferences = params?.objectReferences === true;
    return {
      caseSensitivity: this.options.useCaseSensitiveFileNames ? 1 : 0,
      currentDirectory: this.options.currentDirectory,
      objectReferences: this.objectReferences ? true : undefined,
    };
  }

  // A new snapshot, with nothing opened before it.
  private createSnapshot(params: proto.SnapshotChangesParams | null): proto.SnapshotResponse {
    if (this.clientStart) {
      this.discardRetained();
      this.clientStart = false;
    }
    return this.deriveSnapshot(undefined, params ?? {});
  }

  // A new snapshot from a base snapshot, with changes.
  private updateSnapshot(params: proto.UpdateSnapshotParams | null): proto.SnapshotResponse {
    const base = this.snapshot(params?.snapshot);
    if (this.clientStart) {
      // Resuming the snapshot kept for this client keeps its project; any other base is the client's own.
      this.clientStart = false;
      if (base.id === this.retainedSnapshot) this.retainedSnapshot = 0;
    }
    return this.deriveSnapshot(base, params?.changes ?? {});
  }

  /**
   * Makes a snapshot from the projects and open files of `base`, or from none, with `changes`. A reported file change
   * leaves a project dirty, with its program, until the request ensures it: by opening it or one of its files, or
   * with `ensurePrograms`.
   */
  private deriveSnapshot(base: SnapshotData | undefined, changes: proto.SnapshotChangesParams): proto.SnapshotResponse {
    const cwd = this.options.currentDirectory;
    const state = new SnapshotState(base);
    const ensured = new Set<string>();
    this.applyFileNotifications(state, changes.fileNotifications ?? undefined);
    for (const doc of changes.openProjects ?? []) {
      const loaded = this.loadProject(state, normalizeAbsolutePath(documentFileName(doc), cwd));
      state.openProjects.add(loaded.id);
      ensured.add(loaded.id);
    }
    for (const doc of changes.closeProjects ?? []) state.openProjects.delete(this.toPath(documentFileName(doc)));
    const opened: string[] = [];
    for (const doc of changes.openFiles ?? []) {
      const fileName = normalizeAbsolutePath(documentFileName(doc), cwd);
      this.openFile(state, fileName);
      opened.push(fileName);
    }
    for (const doc of changes.closeFiles ?? []) state.openFiles.delete(this.toPath(documentFileName(doc)));
    unloadUnusedProjects(state);
    // The inferred project's roots are worked out again when the request opens or closes files or projects, as tsc
    // does. tsc adds the file it ensures last to them again, so it is listed twice.
    const opensOrCloses = [changes.openProjects, changes.closeProjects, changes.openFiles, changes.closeFiles].some(
      (documents) => (documents ?? []).length > 0,
    );
    if (opensOrCloses) {
      let lastLooseFile: string | undefined;
      for (const fileName of opened) {
        if (state.openFiles.get(this.toPath(fileName))?.configPath === undefined) lastLooseFile = fileName;
      }
      this.updateInferredProject(state, lastLooseFile);
    }
    for (const fileName of opened)
      ensured.add(state.openFiles.get(this.toPath(fileName))?.configPath ?? inferredProjectName);
    const ensurePrograms = changes.ensurePrograms;
    if (ensurePrograms === true) for (const loaded of state.all()) ensured.add(loaded.id);
    else if (Array.isArray(ensurePrograms)) for (const id of ensurePrograms) ensured.add(id);
    for (const id of ensured) this.ensureProgram(state, id);

    const projects = state.projects();
    const snapshot = new SnapshotData(this.nextSnapshotId++, this.files, projects, state.openProjects, state.openFiles);
    this.snapshots.set(snapshot.id, snapshot);
    this.retainFiles();
    const operation: proto.SnapshotOperationResponse = {};
    if (changes.openFiles !== undefined && changes.openFiles !== null) {
      operation.openedFiles = opened.map((fileName) => ({
        project: defaultProject(snapshot, this.toPath(fileName))!.id,
      }));
    }
    // A project reported by its lifetime, not by the object that holds it: a dirty project is not replaced.
    const added =
      base === undefined ? projects : projects.filter((p) => !base.projects.some((old) => old.handle === p.handle));
    return {
      snapshot: snapshot.id,
      projects: added.map(projectResponse),
      changes: base === undefined ? undefined : snapshotChanges(base, snapshot),
      operation,
    };
  }

  private release(params: proto.ReleaseParams | null): boolean {
    const id = params?.snapshot ?? 0;
    if (id === 0) throw new ClientError('empty handle');
    if (!this.snapshots.has(id)) throw new ClientError(`snapshot ${id} not found`);
    this.snapshots.delete(id);
    this.retainFiles();
    return true;
  }

  /**
   * Keeps the parsed files of the projects of live snapshots, and the leased files. Disposes the projects
   * no live snapshot keeps any more, after dropping the session's files, which would keep their programs
   * alive.
   */
  private retainFiles(keepParsed = false): void {
    const projects = new Set<Project>();
    for (const snapshot of this.snapshots.values()) for (const p of snapshot.projects) projects.add(p.project);
    this.files.retain([...projects], [...this.leases.values()], keepParsed);
    const released: Project[] = [];
    for (const project of this.liveProjects) if (!projects.has(project)) released.push(project);
    // Disposed after the session stops naming them: a reference here would keep the region alive.
    this.liveProjects.clear();
    for (const project of projects) this.liveProjects.add(project);
    this.disposeProjects(released);
  }

  /**
   * Disposes `projects`, and releases each region again once the caller's last reference to the project is gone, so
   * it is freed now rather than at the next release or region creation.
   */
  private disposeProjects(projects: Project[]): void {
    const releases: (() => void)[] = [];
    for (const project of projects) releases.push(project.dispose());
    projects.length = 0;
    for (const release of releases) release();
  }

  /**
   * The project whose region a request's objects belong to: the snapshot's project the request names, or
   * the one a symbol reference in its params names. Undefined for requests that name none.
   */
  // oxfmt-ignore
  private requestProject(params: unknown): Project | undefined { // scriptc-allow SC6107 the request value is read as a class property
    if (typeof params !== 'object' || params === null) return undefined;
    let { snapshot, project } = params as { snapshot?: unknown; project?: unknown };
    if (typeof snapshot !== 'number' || (typeof project !== 'string' && typeof project !== 'number')) {
      const reference = (params as { symbol?: { snapshot?: unknown; project?: unknown } | null }).symbol;
      if (reference === undefined || reference === null) return undefined;
      snapshot = reference.snapshot;
      project = reference.project;
    }
    if (typeof snapshot !== 'number' || (typeof project !== 'string' && typeof project !== 'number')) return undefined;
    const data = this.snapshots.get(snapshot);
    if (data === undefined) return undefined;
    for (const loaded of data.projects)
      if (typeof project === 'number' ? loaded.handle === project : loaded.id === project) return loaded.project;
    return undefined;
  }

  // Loads a configured project unless the snapshot has it.
  private loadProject(state: SnapshotState, configFileName: string): LoadedProject {
    const id = this.toPath(configFileName);
    const existing = state.loaded.get(id);
    if (existing !== undefined) return existing;
    const loaded = newLoadedProject(
      id,
      this.projectHandle(id),
      configFileName,
      false,
      backend.Project.open(this.projectHost(), configFileName),
    );
    state.loaded.set(id, loaded);
    return loaded;
  }

  // Assigns an opened file to the nearest tsconfig.json or jsconfig.json above it that contains it, or to the
  // inferred project. A project it looks in is ensured first.
  private openFile(state: SnapshotState, fileName: string): void {
    const path = this.toPath(fileName);
    if (state.openFiles.has(path)) return;
    const fs = this.options.fs;
    let dir = parentDirectory(fileName);
    for (;;) {
      for (const name of ['tsconfig.json', 'jsconfig.json']) {
        const configFileName = dir === '/' ? '/' + name : dir + '/' + name;
        if (!fs.fileExists(configFileName)) continue;
        const id = this.toPath(configFileName);
        const wasLoaded = state.loaded.has(id);
        this.loadProject(state, configFileName);
        this.ensureProgram(state, id);
        if (containsFile(state.loaded.get(id)!, path)) {
          state.openFiles.set(path, { fileName, configPath: id });
          return;
        }
        if (!wasLoaded) {
          // A project this request made and does not keep: release its program now rather than at a later
          // snapshot.
          let discarded: LoadedProject | undefined = state.loaded.get(id);
          state.loaded.delete(id);
          if (discarded !== undefined) {
            const release = discarded.project.dispose();
            discarded = undefined;
            // The last reference is gone: the second release frees the region now.
            release();
          }
        }
      }
      const parent = parentDirectory(dir);
      if (parent === dir) break;
      dir = parent;
    }
    state.openFiles.set(path, { fileName, configPath: undefined });
  }

  /**
   * Makes the inferred project's roots the open files no config contains, sorted, with `lastLooseFile`, the last
   * loose file the request opened, a second time. Roots changed by opening a file make a new program; roots changed
   * by closing one leave the project dirty, as tsc does.
   */
  private updateInferredProject(state: SnapshotState, lastLooseFile: string | undefined): void {
    const roots: string[] = [];
    for (const file of state.openFiles.values()) if (file.configPath === undefined) roots.push(file.fileName);
    if (roots.length === 0) {
      state.inferred = undefined;
      return;
    }
    if (lastLooseFile !== undefined) roots.push(lastLooseFile);
    roots.sort(compareStrings);
    const current = state.inferred;
    if (current !== undefined && sameStrings(current.roots ?? current.project.rootFiles(), roots)) return;
    if (current === undefined || lastLooseFile !== undefined) {
      state.inferred = newLoadedProject(
        inferredProjectName,
        this.projectHandle(inferredProjectName),
        inferredProjectName,
        true,
        backend.Project.openInferred(this.projectHost(), roots),
      );
      return;
    }
    state.inferred = changedProject(current, current.pendingPaths, current.reloadConfig, roots);
  }

  // Brings a dirty project's program up to date with the changes reported since it was made.
  private ensureProgram(state: SnapshotState, id: string): void {
    const loaded = state.get(id);
    if (loaded === undefined || !loaded.dirty) return;
    const host = this.projectHost();
    let project: Project;
    if (loaded.inferred && (loaded.roots !== undefined || loaded.reloadConfig)) {
      project = backend.Project.openInferred(host, [...(loaded.roots ?? loaded.project.rootFiles())]);
    } else if (loaded.reloadConfig) {
      project = backend.Project.open(host, loaded.configFileName);
    } else {
      // A change to one program file alone, other than a package.json, updates the program, as tsgo does.
      const paths = loaded.pendingPaths;
      project =
        paths.length === 1 && containsFile(loaded, paths[0]) && !paths[0].endsWith('/package.json')
          ? loaded.project.update(host, paths[0])
          : loaded.project.reload(host);
    }
    state.set(newLoadedProject(loaded.id, loaded.handle, loaded.configFileName, loaded.inferred, project));
  }

  // Forgets the reported files' contents, and leaves the projects they can affect dirty.
  private applyFileNotifications(state: SnapshotState, changes: proto.FileNotifications | undefined): void {
    if (changes === undefined) return;
    const fileNames = (documents: proto.DocumentIdentifier[] | null | undefined): string[] =>
      (documents ?? []).map((d) => normalizeAbsolutePath(documentFileName(d), this.options.currentDirectory));
    if (changes.invalidateAll === true) this.files.invalidateAll();
    const changed = [
      ...this.files.invalidate([...fileNames(changes.changed), ...fileNames(changes.created)], false),
      ...this.files.invalidate(fileNames(changes.deleted), true),
    ];
    const reloadAll = changes.invalidateAll === true || (changes.created ?? []).length > 0;
    if (!reloadAll && changed.length === 0) return;
    // A change affects the projects that read or looked up the file, as their config, an extended config, a source
    // file, a package.json or a module resolution candidate. Without created or deleted files, a project whose
    // config files are unchanged keeps its config.
    for (const loaded of state.all()) {
      const paths = changed.filter((path) => loaded.project.depends(path));
      if (!reloadAll && paths.length === 0) continue;
      const keepsConfig =
        !reloadAll && (changes.deleted ?? []).length === 0 && !paths.some((path) => loaded.project.configDepends(path));
      const pendingPaths = [...loaded.pendingPaths];
      for (const path of paths) if (!pendingPaths.includes(path)) pendingPaths.push(path);
      state.set(changedProject(loaded, pendingPaths, loaded.reloadConfig || !keepsConfig, loaded.roots));
    }
  }

  private parseConfigFile(params: proto.FileParams): proto.ConfigFileResponse {
    const fileName = normalizeAbsolutePath(documentFileName(params.file), this.options.currentDirectory);
    // The config is read again, not taken from the session's files.
    const config = backend.parseConfigFile({ ...this.projectHost(), files: undefined }, fileName);
    if (config === undefined) throw new ClientError(`could not read file "${fileName}"`);
    return configFileResponse(config, undefined);
  }

  private defaultProjectForFile(params: proto.SnapshotFileParams): proto.ProjectResponse | null {
    const loaded = defaultProject(this.snapshot(params.snapshot), this.toPath(documentFileName(params.file)));
    return loaded === undefined ? null : projectResponse(loaded);
  }

  // Source file leases keep a file's symbols resolvable for its references after its snapshots are released.

  private retainSourceFile(params: proto.RetainSourceFileParams | null): proto.RetainSourceFileResponse {
    const file = this.resolveSourceFileDescriptor(params?.file);
    const lease = this.nextLeaseId++;
    this.leases.set(lease, file);
    return { lease };
  }

  private releaseSourceFile(params: proto.ReleaseSourceFileParams | null): boolean {
    const lease = params?.lease ?? 0;
    if (lease === 0) throw new ClientError('empty source file lease');
    if (!this.leases.delete(lease)) throw new ClientError(`source file lease ${lease} not found`);
    this.retainFiles();
    return true;
  }

  /** The parsed file a descriptor names, if the session still has that exact file. */
  private resolveSourceFileDescriptor(descriptor: proto.SourceFileDescriptor | null | undefined): SourceFile {
    const invalid = (reason: string): never => {
      throw new ClientError(`invalid source file descriptor: ${reason}`);
    };
    // A missing descriptor is an empty one.
    const hash = descriptor?.contentHash ?? '';
    if (hash.length !== 32) return invalid('content hash must contain 32 hexadecimal digits');
    for (const half of [hash.slice(0, 16), hash.slice(16)]) {
      if (!/^[0-9a-fA-F]+$/.test(half)) {
        return invalid(`invalid content hash: strconv.ParseUint: parsing ${JSON.stringify(half)}: invalid syntax`);
      }
    }
    const key = descriptor?.parseOptionsKey ?? '';
    const optionsKey = Number(key);
    if (!/^[0-9]+$/.test(key) || (optionsKey & ~3) !== 0)
      return invalid(`invalid parse options key ${JSON.stringify(key)}`);
    const scriptKind = descriptor?.scriptKind ?? 0;
    if (![1, 2, 3, 4, 6].includes(scriptKind)) return invalid(`invalid script kind ${scriptKind}`);
    // Files are kept by name, path, options, text and script kind, and named by their node ID too.
    const file = this.files.cachedSourceFile(
      descriptor?.fileName ?? '',
      descriptor?.path ?? '',
      optionsKey,
      hash.toLowerCase(),
      scriptKind,
    );
    if (file === undefined) throw new ClientError('source file is not available');
    if (
      descriptor === undefined ||
      descriptor === null ||
      !sameDescriptor(sourceFileDescriptor(this.files, file), descriptor)
    ) {
      throw new ClientError('source file descriptor no longer identifies the cached source file');
    }
    return file;
  }

  // Source files

  private sourceFile(params: proto.ProjectFileParams): Reply {
    const loaded = this.snapshot(params.snapshot).project(params.project);
    const file = loaded.project.sourceFile(documentFileName(params.file));
    if (file === undefined) return new Uint8Array(0);
    const nodeId = this.files.nodeId(file);
    return this.options.keepEncodings === true
      ? backend.keptEncodingOf(file, nodeId)
      : backend.encodeSourceFile(file, nodeId);
  }

  private sourceFileNames(params: proto.ProjectParams): string[] {
    const loaded = this.snapshot(params.snapshot).project(params.project);
    return loaded.project.sourceFiles().map(backend.fileName);
  }

  private sourceFileMetadata(params: proto.ProjectFileParams): proto.SourceFileMetadataResponse | null {
    const loaded = this.snapshot(params.snapshot).project(params.project);
    const file = loaded.project.sourceFile(documentFileName(params.file));
    return file === undefined ? null : loaded.project.sourceFileMetadata(file);
  }

  // Symbols and types at locations

  private symbolAtPosition(params: proto.PositionParams): proto.SymbolReply | null {
    const q = this.query(params.project, params.snapshot);
    const node = q.project.nodeAtPosition(q.sourceFile(params.file), params.position ?? 0);
    return node === undefined ? null : q.symbolResponse(q.project.symbolAtLocation(node));
  }

  private symbolsAtPositions(params: proto.PositionsParams): (proto.SymbolReply | null)[] {
    const q = this.query(params.project, params.snapshot);
    const file = q.sourceFile(params.file);
    return (params.positions ?? []).map((position) => {
      const node = q.project.nodeAtPosition(file, position);
      return node === undefined ? null : q.symbolResponse(q.project.symbolAtLocation(node));
    });
  }

  private symbolAtLocation(params: proto.LocationParams): proto.SymbolReply | null {
    const q = this.query(params.project, params.snapshot);
    return q.symbolResponse(q.project.symbolAtLocation(q.node(params.location)));
  }

  private symbolsAtLocations(params: proto.LocationsParams): (proto.SymbolReply | null)[] {
    const q = this.query(params.project, params.snapshot);
    return (params.locations ?? []).map((handle) => q.symbolResponse(q.project.symbolAtLocation(q.node(handle))));
  }

  private typeOfSymbol(params: proto.SymbolParams, declared: boolean): proto.TypeReply | null {
    const q = this.query(params.project, params.snapshot);
    const symbol = q.symbol(params.symbol);
    return q.typeResponse(declared ? q.project.declaredTypeOfSymbol(symbol) : q.project.typeOfSymbol(symbol));
  }

  private typesOfSymbols(params: proto.SymbolsParams): (proto.TypeReply | null)[] {
    const q = this.query(params.project, params.snapshot);
    return (params.symbols ?? []).map((id) => q.typeResponse(q.project.typeOfSymbol(q.symbol(id))));
  }

  private resolveName(params: proto.ResolveNameParams): proto.SymbolReply | null {
    const q = this.query(params.project, params.snapshot);
    let location: Node | undefined;
    if (params.location !== undefined && params.location !== '') {
      location = q.node(params.location);
    } else if (
      params.file !== undefined &&
      params.file !== null &&
      params.position !== undefined &&
      params.position !== null
    ) {
      location = q.project.nodeAtPosition(q.sourceFile(params.file), params.position);
    }
    const symbol = q.project.resolveName(
      params.name ?? '',
      location,
      params.meaning ?? 0,
      params.excludeGlobals === true,
    );
    return q.symbolResponse(symbol);
  }

  private signaturesOfType(params: proto.SignaturesOfTypeParams): (proto.SignatureReply | null)[] {
    const q = this.query(params.project, params.snapshot);
    const kind = params.kind === 1 ? backend.SignatureKind.Construct : backend.SignatureKind.Call;
    return q.project.signaturesOfType(q.type(params.type), kind).map((s) => q.signatureResponse(s));
  }

  private signaturesOfTypes(params: proto.SignaturesOfTypesParams): (proto.SignatureResponse | null)[][] {
    const q = this.query(params.project, params.snapshot);
    const kind = params.kind === 1 ? backend.SignatureKind.Construct : backend.SignatureKind.Call;
    return (params.types ?? []).map((id) =>
      q.project.signaturesOfType(q.type(id), kind).map((s) => signatureData(q.snapshot, q.projectId, s)),
    );
  }

  private resolvedSignature(params: proto.LocationParams): proto.SignatureReply | null {
    const q = this.query(params.project, params.snapshot);
    return q.signatureResponse(q.project.resolvedSignature(q.node(params.location)));
  }

  private resolvedSignatures(params: proto.LocationsParams): (proto.SignatureReply | null)[] {
    const q = this.query(params.project, params.snapshot);
    return (params.locations ?? []).map((handle) => q.signatureResponse(q.project.resolvedSignature(q.node(handle))));
  }

  private contextualTypes(params: proto.LocationsParams): (proto.TypeReply | null)[] {
    const q = this.query(params.project, params.snapshot);
    return (params.locations ?? []).map((handle) => q.typeResponse(q.project.contextualType(q.node(handle))));
  }

  private typeAtLocation(params: proto.LocationParams): proto.TypeReply | null {
    const q = this.query(params.project, params.snapshot);
    return q.typeResponse(q.project.typeAtLocation(q.node(params.location)));
  }

  private typeAtLocations(params: proto.LocationsParams): (proto.TypeReply | null)[] {
    const q = this.query(params.project, params.snapshot);
    return (params.locations ?? []).map((handle) => q.typeResponse(q.project.typeAtLocation(q.node(handle))));
  }

  // The edits that import the actions' symbols into a file, as tsc's getImportAdderEdits writes them.
  private importAdderEdits(params: proto.ImportAdderEditsParams): proto.TextEditResponse[] {
    const q = this.query(params.project, params.snapshot);
    const file = q.sourceFile(params.file ?? '');
    // tsc prepares auto-imports for the request in a snapshot of its own, which takes the next snapshot ID.
    this.nextSnapshotId++;
    const actions = (params.actions ?? []).map((action, i) => {
      if (action.kind !== 'importSymbol') {
        throw new ClientError(`unknown import adder action kind ${JSON.stringify(action.kind ?? '')}`);
      }
      if (action.symbol === undefined || action.symbol === null) {
        throw new ClientError(`import adder action ${i} missing symbol`);
      }
      return { symbol: q.symbol(action.symbol), isValidTypeOnlyUseSite: action.isValidTypeOnlyUseSite ?? true };
    });
    return q.project.importAdderEdits(file, actions).map((e) => ({ pos: e.pos, end: e.end, newText: e.newText }));
  }

  private completionsAtPosition(params: proto.CompletionsParams): proto.CompletionInfoResponse | null {
    const q = this.query(params.project, params.snapshot);
    const file = q.project.sourceFile(documentFileName(params.file));
    if (file === undefined) return null;
    let list: backend.CompletionList | undefined;
    try {
      // As tsc, a request without symbols prepares auto-imports; one with symbols uses only those prepared.
      let prepared = false;
      list = q.project.completionsAtPosition(
        file,
        params.position ?? 0,
        params.triggerCharacter,
        params.includeSymbol === true,
        params.includeSymbol !== true,
        () => {
          // tsc prepares auto-imports in a snapshot of their own, which takes the next snapshot ID.
          if (params.includeSymbol !== true && !prepared) {
            prepared = true;
            this.nextSnapshotId++;
          }
        },
      );
    } catch (e) {
      if (e instanceof backend.NeedsAutoImports) {
        // tsc prepares auto-imports for a request without symbols; with them, it reports that it has not.
        if (params.includeSymbol === true) {
          throw new ClientError(`snapshot is not prepared for auto-imports for ${documentString(params.file)}`);
        }
        throw new ApiError(e.message);
      }
      throw e;
    }
    if (list === undefined) return null;
    return {
      isIncomplete: list.isIncomplete,
      entries: list.entries.map((entry) => {
        const response: proto.CompletionEntryResponse = { name: entry.name, kind: entry.kind };
        response.sortText = entry.sortText;
        if (entry.insertText !== undefined) response.insertText = entry.insertText;
        if (entry.filterText !== undefined) response.filterText = entry.filterText;
        if (entry.detail !== undefined) response.detail = entry.detail;
        if (entry.labelDetails !== undefined) response.labelDetails = entry.labelDetails;
        if (entry.symbol !== undefined) response.symbol = q.symbolData(entry.symbol);
        return response;
      }),
    };
  }

  private typeAtPosition(params: proto.PositionParams): proto.TypeReply | null {
    const q = this.query(params.project, params.snapshot);
    const node = q.project.nodeAtPosition(q.sourceFile(params.file), params.position ?? 0);
    return node === undefined ? null : q.typeResponse(q.project.typeAtLocation(node));
  }

  private typesAtPositions(params: proto.PositionsParams): (proto.TypeReply | null)[] {
    const q = this.query(params.project, params.snapshot);
    const file = q.sourceFile(params.file);
    return (params.positions ?? []).map((position) => {
      const node = q.project.nodeAtPosition(file, position);
      return node === undefined ? null : q.typeResponse(q.project.typeAtLocation(node));
    });
  }

  // Properties of symbols, types and signatures

  /**
   * The symbol a reference names, without a checker: a symbol of a source file the session keeps, or of a live
   * snapshot, with the snapshot and the project it was first returned from.
   */
  private resolveSymbolReference(ref: proto.SymbolReference | null | undefined): {
    symbol: Symbol;
    snapshot: SnapshotData | undefined;
    projectId: string;
  } {
    const reference = ref ?? {};
    const kind = reference.kind ?? 0;
    if (kind === SymbolOwnerKind.File) {
      if (!isFileReference(reference)) throw new ClientError('invalid file symbol reference');
      const file = this.resolveSourceFileDescriptor(reference.file);
      const symbol = resolveFileSymbol(file, reference.id, 'symbol %d not found in source file');
      return { symbol, snapshot: undefined, projectId: '' };
    }
    if (kind === SymbolOwnerKind.Snapshot) {
      if (hasFile(reference) || (reference.snapshot ?? 0) === 0 || (reference.project ?? '') === '') {
        throw new ClientError('invalid snapshot symbol reference');
      }
      const snapshot = this.snapshot(reference.snapshot);
      return {
        symbol: resolveSnapshotSymbol(snapshot, reference.id),
        snapshot,
        projectId: reference.project as string,
      };
    }
    throw new ClientError(`invalid symbol reference kind ${kind}`);
  }

  private symbolOfSymbol(method: string, params: proto.SymbolPropertyParams | null): proto.SymbolReply | null {
    const { symbol, snapshot, projectId } = this.resolveSymbolReference(params?.symbol);
    const result = method === 'getParentOfSymbol' ? backend.symbolParent(symbol) : backend.symbolExportSymbol(symbol);
    if (result === undefined) return null;
    return snapshot === undefined
      ? fileSymbolResponse(this.files, result)
      : symbolResponse(snapshot, result, projectId);
  }

  /**
   * A symbol's members or exports. A file's symbol's table has symbols of that file alone, sorted by their first
   * declaration's position (those without one last), then name, then id. A snapshot's symbol's table is sorted in
   * the checker's order of the project the symbol was first returned from.
   */
  private symbolTableOfSymbol(method: string, params: proto.SymbolPropertyParams | null): proto.SymbolReply[] {
    const ref = params?.symbol;
    const { symbol, snapshot, projectId } = this.resolveSymbolReference(ref);
    const symbols = method === 'getMembersOfSymbol' ? backend.symbolMembers(symbol) : backend.symbolExports(symbol);
    if (snapshot === undefined) return sortFileSymbols(symbols).map((s) => fileSymbolResponse(this.files, s));
    if (symbols.length <= 1) return symbols.map((s) => symbolResponse(snapshot, s, projectId));
    const q = this.query(ref?.project, ref?.snapshot);
    return q.symbolResponses(q.project.sortSymbols(symbols));
  }

  private symbolOfType(method: string, params: proto.ObjectParams): proto.SymbolReply | null {
    const snapshot = this.snapshot(params.snapshot);
    const projectId = params.project ?? '';
    const type = resolveType(snapshot, projectId, params.objectId);
    const result = method === 'getSymbolOfType' ? backend.typeSymbol(type) : backend.aliasSymbol(type);
    return result === undefined ? null : symbolResponse(snapshot, result, projectId);
  }

  private typeOfType(method: string, params: proto.ObjectParams): proto.TypeReply | null {
    const snapshot = this.snapshot(params.snapshot);
    const projectId = params.project ?? '';
    const type = resolveType(snapshot, projectId, params.objectId);
    const result = typeProperty(method, type);
    return result === undefined ? null : typeResponse(snapshot, projectId, result);
  }

  private typesOfType(method: string, params: proto.ObjectParams): proto.TypeReply[] {
    const snapshot = this.snapshot(params.snapshot);
    const projectId = params.project ?? '';
    const type = resolveType(snapshot, projectId, params.objectId);
    return typeListProperty(method, type).map((t) => typeResponse(snapshot, projectId, t));
  }

  private signatureOf(params: proto.ObjectParams): { snapshot: SnapshotData; projectId: string; signature: Signature } {
    const snapshot = this.snapshot(params.snapshot);
    const projectId = params.project ?? '';
    return { snapshot, projectId, signature: resolveSignature(snapshot, projectId, params.objectId) };
  }

  private typeParametersOfSignature(params: proto.ObjectParams): proto.TypeReply[] {
    const { snapshot, projectId, signature } = this.signatureOf(params);
    return backend.signatureTypeParameters(signature).map((t) => typeResponse(snapshot, projectId, t));
  }

  private parametersOfSignature(params: proto.ObjectParams): proto.SymbolReply[] {
    const { snapshot, projectId, signature } = this.signatureOf(params);
    return backend.signatureParameters(signature).map((s) => symbolResponse(snapshot, s, projectId));
  }

  private thisParameterOfSignature(params: proto.ObjectParams): proto.SymbolReply | null {
    const { snapshot, projectId, signature } = this.signatureOf(params);
    const symbol = backend.signatureThisParameter(signature);
    return symbol === undefined ? null : symbolResponse(snapshot, symbol, projectId);
  }

  private targetOfSignature(params: proto.ObjectParams): proto.SignatureReply | null {
    const { snapshot, projectId, signature } = this.signatureOf(params);
    const target = backend.signatureTarget(signature);
    return target === undefined ? null : signatureResponse(snapshot, projectId, target);
  }

  // Checker queries

  private contextualType(params: proto.LocationParams): proto.TypeReply | null {
    const q = this.query(params.project, params.snapshot);
    return q.typeResponse(q.project.contextualType(q.node(params.location)));
  }

  private checkerTypeOfType(method: string, params: proto.TypeParams): proto.TypeReply | null {
    const q = this.query(params.project, params.snapshot);
    const type = q.type(params.type);
    const project = q.project;
    switch (method) {
      case 'getBaseTypeOfLiteralType':
        return q.typeResponse(project.baseTypeOfLiteralType(type));
      case 'getWidenedType':
        return q.typeResponse(project.widenedType(type));
    }
    return q.typeResponse(project.baseConstraintOfType(type));
  }

  // The checker methods that name their type `objectId`.
  private checkerTypeOfObject(method: string, params: proto.ObjectParams): proto.TypeReply | null {
    const q = this.query(params.project, params.snapshot);
    const type = q.type(params.objectId);
    const project = q.project;
    switch (method) {
      case 'getNonNullableType':
        return q.typeResponse(project.nonNullableType(type));
      case 'getApparentType':
        return q.typeResponse(project.apparentType(type));
    }
    return q.typeResponse(project.constraintOfTypeParameter(type));
  }

  private baseTypesOfLiteralTypes(params: proto.TypesParams): (proto.TypeReply | null)[] {
    const q = this.query(params.project, params.snapshot);
    return (params.types ?? []).map((id) => q.typeResponse(q.project.baseTypeOfLiteralType(q.type(id))));
  }

  private typeFromTypeNode(params: proto.LocationParams): proto.TypeReply | null {
    const q = this.query(params.project, params.snapshot);
    return q.typeResponse(q.project.typeFromTypeNode(q.node(params.location)));
  }

  private parameterType(params: proto.ParameterTypeParams): proto.TypeReply | null {
    const q = this.query(params.project, params.snapshot);
    const signature = q.signature(params.signature);
    const index = params.index ?? 0;
    if (index < 0) throw new ClientError('invalid parameter index');
    return q.typeResponse(q.project.typeAtPosition(signature, index));
  }

  private typePredicate(method: string, params: proto.TypeParams): boolean {
    const q = this.query(params.project, params.snapshot);
    const type = q.type(params.type);
    return method === 'isArrayLikeType' ? q.project.isArrayLikeType(type) : q.project.isArrayType(type);
  }

  private isTypeAssignableTo(params: proto.AssignabilityParams): boolean {
    const q = this.query(params.project, params.snapshot);
    return q.project.isTypeAssignableTo(q.type(params.source), q.type(params.target));
  }

  private shorthandAssignmentValueSymbol(params: proto.LocationParams): proto.SymbolReply | null {
    const q = this.query(params.project, params.snapshot);
    return q.symbolResponse(q.project.shorthandAssignmentValueSymbol(q.node(params.location)));
  }

  private typeOfSymbolAtLocation(params: proto.SymbolAtLocationParams): proto.TypeReply | null {
    const q = this.query(params.project, params.snapshot);
    const symbol = q.symbol(params.symbol);
    return q.typeResponse(q.project.typeOfSymbolAtLocation(symbol, q.node(params.location)));
  }

  private typeToTypeNode(params: proto.TypeToTypeNodeParams): Reply {
    const q = this.query(params.project, params.snapshot);
    const type = q.type(params.type);
    const enclosing = optionalNode(q, params.location);
    return q.project.typeToTypeNode(type, enclosing, params.flags ?? 0) ?? 'null';
  }

  private signatureToSignatureDeclaration(params: proto.SignatureToDeclarationParams): Reply {
    const q = this.query(params.project, params.snapshot);
    const signature = q.signature(params.signature);
    const enclosing = optionalNode(q, params.location);
    const data = q.project.signatureToSignatureDeclaration(signature, params.kind ?? 0, enclosing, params.flags ?? 0);
    return data ?? 'null';
  }

  private typeToString(params: proto.TypeToTypeNodeParams): string {
    const q = this.query(params.project, params.snapshot);
    const type = q.type(params.type);
    const enclosing = optionalNode(q, params.location);
    const flags = params.flags !== undefined && params.flags !== 0 ? params.flags : defaultTypeFormatFlags;
    return q.project.typeToString(type, enclosing, flags);
  }

  private printNode(params: proto.PrintNodeParams): string {
    const data = decodeBase64(params.data ?? '');
    if (!data.ok) throw new ClientError(`invalid base64 data: illegal base64 data at input byte ${data.offset}`);
    let node: Node;
    try {
      node = backend.decodeNode(data.bytes);
    } catch (e) {
      throw new ClientError(`failed to decode AST: ${e instanceof Error ? e.message : String(e)}`);
    }
    return backend.printNode(
      node,
      params.preserveSourceNewlines === true,
      params.neverAsciiEscape === true,
      params.terminateUnterminatedLiterals === true,
    );
  }

  private isContextSensitive(params: proto.LocationParams): boolean {
    const q = this.query(params.project, params.snapshot);
    return q.project.isContextSensitive(q.node(params.location));
  }

  private returnTypeOfSignature(params: proto.ObjectParams): proto.TypeReply | null {
    const q = this.query(params.project, params.snapshot);
    return q.typeResponse(q.project.returnTypeOfSignature(q.signature(params.objectId)));
  }

  private restTypeOfSignature(params: proto.SignatureParams): proto.TypeReply | null {
    const q = this.query(params.project, params.snapshot);
    return q.typeResponse(q.project.restTypeOfSignature(q.signature(params.signature)));
  }

  private returnTypesOfSignatures(params: proto.SignaturesParams): (proto.TypeReply | null)[] {
    const q = this.query(params.project, params.snapshot);
    return (params.signatures ?? []).map((id) => q.typeResponse(q.project.returnTypeOfSignature(q.signature(id))));
  }

  private typePredicateOfSignature(params: proto.SignatureParams): proto.TypePredicateResponse | null {
    const q = this.query(params.project, params.snapshot);
    const predicate = q.project.typePredicateOfSignature(q.signature(params.signature));
    if (predicate === undefined) return null;
    return {
      kind: predicate.kind,
      parameterIndex: predicate.parameterIndex,
      parameterName: predicate.parameterName === '' ? undefined : predicate.parameterName,
      type: predicate.type === undefined ? undefined : typeData(q.snapshot, q.projectId, predicate.type),
    };
  }

  private checkerTypesOfType(method: string, params: proto.TypeParams): proto.TypeReply[] {
    const q = this.query(params.project, params.snapshot);
    const type = q.type(params.type);
    return q.typeResponses(method === 'getBaseTypes' ? q.project.baseTypes(type) : q.project.typeArguments(type));
  }

  private propertiesOfType(params: proto.TypeParams): proto.SymbolReply[] {
    const q = this.query(params.project, params.snapshot);
    return q.symbolResponses(q.project.propertiesOfType(q.type(params.type)));
  }

  private propertiesOfTypes(params: proto.TypesParams): proto.SymbolResponse[][] {
    const q = this.query(params.project, params.snapshot);
    return (params.types ?? []).map((id) => q.project.propertiesOfType(q.type(id)).map((s) => q.symbolData(s)));
  }

  /** getPropertyOfType for each (type, name) pair, in order; each element is the property or null,
   * exactly as the single query answers it. */
  private propertyOfTypes(params: proto.NamedTypesParams): (proto.SymbolReply | null)[] {
    const q = this.query(params.project, params.snapshot);
    const types = params.types ?? [];
    const names = params.names ?? [];
    return types.map((id, i) => q.symbolResponse(q.project.propertyOfType(q.type(id), names[i] ?? '')));
  }

  /** isTypeAssignableTo for each (source, target) pair, in order. */
  private typesAssignable(params: proto.AssignabilityPairsParams): boolean[] {
    const q = this.query(params.project, params.snapshot);
    const sources = params.sources ?? [];
    const targets = params.targets ?? [];
    return sources.map((id, i) => q.project.isTypeAssignableTo(q.type(id), q.type(targets[i] ?? 0)));
  }

  private propertyOfType(params: proto.NamedTypeParams): proto.SymbolReply | null {
    const q = this.query(params.project, params.snapshot);
    return q.symbolResponse(q.project.propertyOfType(q.type(params.type), params.name ?? ''));
  }

  private indexInfosOfType(params: proto.TypeParams): proto.IndexInfoResponse[] {
    const q = this.query(params.project, params.snapshot);
    return q.project.indexInfosOfType(q.type(params.type)).map((info) => ({
      keyType: typeData(q.snapshot, q.projectId, info.keyType),
      valueType: typeData(q.snapshot, q.projectId, info.valueType),
      isReadonly: info.isReadonly,
      declaration: info.declaration === undefined ? undefined : nodeHandle(q.snapshot.files, info.declaration),
    }));
  }

  private branchOfConditionalType(method: string, params: proto.ObjectParams): proto.TypeReply | null {
    const q = this.query(params.project, params.snapshot);
    const type = q.type(params.objectId);
    return q.typeResponse(
      method === 'getTrueTypeOfConditionalType'
        ? q.project.trueTypeOfConditionalType(type)
        : q.project.falseTypeOfConditionalType(type),
    );
  }

  private constantValue(params: proto.LocationParams): proto.ConstantValueResponse {
    const q = this.query(params.project, params.snapshot);
    return constantValueResponse(q.project.constantValue(q.node(params.location)));
  }

  private constantValues(params: proto.LocationsParams): proto.ConstantValueResponse[] {
    const q = this.query(params.project, params.snapshot);
    return (params.locations ?? []).map((handle) => constantValueResponse(q.project.constantValue(q.node(handle))));
  }

  private signatureFromDeclaration(params: proto.LocationParams): proto.SignatureReply | null {
    const q = this.query(params.project, params.snapshot);
    return q.signatureResponse(q.project.signatureFromDeclaration(q.node(params.location)));
  }

  private signaturesFromDeclarations(params: proto.LocationsParams): (proto.SignatureReply | null)[] {
    const q = this.query(params.project, params.snapshot);
    return (params.locations ?? []).map((handle) =>
      q.signatureResponse(q.project.signatureFromDeclaration(q.node(handle))),
    );
  }

  private exportSpecifierLocalTargetSymbol(params: proto.LocationParams): proto.SymbolReply | null {
    const q = this.query(params.project, params.snapshot);
    return q.symbolResponse(q.project.exportSpecifierLocalTargetSymbol(q.node(params.location)));
  }

  private aliasedSymbol(method: string, params: proto.SymbolParams): proto.SymbolReply | null {
    const q = this.query(params.project, params.snapshot);
    const symbol = q.symbol(params.symbol);
    return q.symbolResponse(
      method === 'getAliasedSymbol' ? q.project.aliasedSymbol(symbol) : q.project.immediateAliasedSymbol(symbol),
    );
  }

  private aliasedSymbols(params: proto.SymbolsParams): (proto.SymbolReply | null)[] {
    const q = this.query(params.project, params.snapshot);
    return (params.symbols ?? []).map((id) => q.symbolResponse(q.project.aliasedSymbol(q.symbol(id))));
  }

  private exportsOfModule(params: proto.SymbolParams): proto.SymbolReply[] {
    const q = this.query(params.project, params.snapshot);
    return q.symbolResponses(q.project.exportsOfModule(q.symbol(params.symbol)));
  }

  private memberInModuleExports(params: proto.NamedSymbolParams): proto.SymbolReply | null {
    const q = this.query(params.project, params.snapshot);
    return q.symbolResponse(q.project.memberInModuleExports(q.symbol(params.symbol), params.name ?? ''));
  }

  private jsDocTags(params: proto.SymbolParams): proto.JSDocTagInfo[] {
    const q = this.query(params.project, params.snapshot);
    const tags = q.project.jsDocTags(q.symbol(params.symbol));
    return tags.map((t) => (t.text === '' ? { name: t.name } : { name: t.name, text: t.text }));
  }

  private documentationComment(params: proto.SymbolParams): string {
    const q = this.query(params.project, params.snapshot);
    return q.project.documentationComment(q.symbol(params.symbol));
  }

  private referencesToSymbolInFile(params: proto.SymbolFileParams): proto.NodeHandle[] {
    const q = this.query(params.project, params.snapshot);
    const symbol = q.symbol(params.symbol);
    return q.project
      .referencesToSymbolInFile(q.sourceFile(params.file), symbol)
      .map((n) => nodeHandle(q.snapshot.files, n));
  }

  private referencedSymbolsForNode(params: proto.ReferencedSymbolsParams): proto.ReferencedSymbolEntry[] {
    const q = this.query(params.project, params.snapshot);
    const node = q.node(params.node);
    return q.project.referencedSymbolsForNode(node, params.position ?? 0).map((entry) => {
      const response: proto.ReferencedSymbolEntry = { definition: nodeHandle(q.snapshot.files, entry.definition) };
      if (entry.symbol !== undefined) response.symbol = q.symbolData(entry.symbol);
      response.references = entry.references.map((n) => nodeHandle(q.snapshot.files, n));
      return response;
    });
  }

  private signatureUsages(params: proto.SignatureUsagesParams): proto.SignatureUsageResponse[] {
    const q = this.query(params.project, params.snapshot);
    return q.project.signatureUsages(q.node(params.signatureDecl)).map((usage) =>
      usage.call === undefined
        ? { name: nodeHandle(q.snapshot.files, usage.name) }
        : {
            name: nodeHandle(q.snapshot.files, usage.name),
            call: nodeHandle(q.snapshot.files, usage.call),
          },
    );
  }

  private intrinsicType(name: backend.IntrinsicTypeName, params: proto.ProjectParams): proto.TypeReply | null {
    const q = this.query(params.project, params.snapshot);
    return q.typeResponse(q.project.intrinsicType(name));
  }

  private wellKnownSymbols(params: proto.ProjectParams): proto.WellKnownSymbolsResponse {
    const q = this.query(params.project, params.snapshot);
    return {
      unknown: registerSymbol(q.snapshot, q.project.unknownSymbol(), q.projectId),
      undefined: registerSymbol(q.snapshot, q.project.undefinedSymbol(), q.projectId),
      arguments: registerSymbol(q.snapshot, q.project.argumentsSymbol(), q.projectId),
    };
  }

  // Diagnostics

  // The diagnostics of each of `files`, one list after another, or of the whole program without `files`.
  private fileDiagnostics(kind: backend.DiagnosticKind, params: proto.FilesParams): proto.DiagnosticResponse[] {
    const q = this.query(params.project, params.snapshot);
    const context = includeFormattingContext(params);
    if (params.files === undefined || params.files === null) {
      return q.project.diagnostics(kind, undefined, context).map((d) => diagnosticResponse(d, context));
    }
    const files = params.files.map((file) => q.sourceFile(file));
    return files
      .flatMap((file) => q.project.diagnostics(kind, file, context))
      .map((d) => diagnosticResponse(d, context));
  }

  private diagnosticsOfCheckedFiles(params: proto.FilesParams): proto.CheckedFileDiagnosticsResponse {
    const q = this.query(params.project, params.snapshot);
    const context = includeFormattingContext(params);
    const result = q.project.checkedFileDiagnostics(
      (params.files ?? []).map((file) => q.sourceFile(file)),
      context,
    );
    return {
      files: result.files.map((list) => list.map((d) => diagnosticResponse(d, context))),
      global: result.global.map((d) => diagnosticResponse(d, context)),
    };
  }

  private projectDiagnostics(
    kind: backend.DiagnosticKind,
    params: proto.DiagnosticsParams,
  ): proto.DiagnosticResponse[] {
    const q = this.query(params.project, params.snapshot);
    const context = includeFormattingContext(params);
    return q.project.diagnostics(kind, undefined, context).map((d) => diagnosticResponse(d, context));
  }

  // Timing

  private serverTiming(): ServerTiming {
    return this.timing ?? { enabled: false, totals: { requestCount: 0, totalProcessingTimeMs: 0 }, recentRequests: [] };
  }

  private resetServerTiming(): void {
    if (this.timing === undefined) return;
    this.timing.totals = { requestCount: 0, totalProcessingTimeMs: 0 };
    this.timing.recentRequests = [];
  }

  private record(method: string, ms: number): void {
    const timing = this.timing!;
    timing.totals.requestCount++;
    timing.totals.totalProcessingTimeMs += ms;
    timing.recentRequests.push({ method, processingTimeMs: ms, timestamp: Date.now() });
    if (timing.recentRequests.length > 5) timing.recentRequests.shift();
  }

  // Helpers

  private snapshot(id: number | undefined): SnapshotData {
    const snapshot = this.snapshots.get(id ?? 0);
    if (snapshot === undefined) throw new ClientError(`snapshot ${id ?? 0} not found`);
    return snapshot;
  }

  private query(project: string | number | undefined, snapshot: number | undefined): Query {
    const state = this.snapshot(snapshot);
    return new Query(state, state.project(project));
  }

  private projectHost(): backend.ProjectHost {
    return {
      fs: this.options.fs,
      currentDirectory: this.options.currentDirectory,
      defaultLibraryPath: this.options.defaultLibraryPath,
      useCaseSensitiveFileNames: this.options.useCaseSensitiveFileNames,
      files: this.files,
    };
  }

  private toPath(fileName: string): string {
    return toPath(fileName, this.options.currentDirectory, this.options.useCaseSensitiveFileNames);
  }
}

// Registries

// Registers a symbol its snapshot owns (symbolOwnerFile has none) under the project it was first returned from.
function registerSymbol(snapshot: SnapshotData, symbol: Symbol, projectId: string): number {
  const id = backend.symbolId(symbol);
  if (!snapshot.symbols.has(id)) snapshot.symbols.set(id, symbol);
  if (!snapshot.symbolProjects.has(id)) snapshot.symbolProjects.set(id, projectId);
  return id;
}

function resolveSnapshotSymbol(snapshot: SnapshotData, id: number | undefined): Symbol {
  if (id === undefined || id === 0) throw new ClientError('empty symbol handle');
  const symbol = snapshot.symbols.get(id);
  if (symbol === undefined) throw new ClientError(`symbol handle ${id} not found in snapshot registry`);
  return symbol;
}

// A file's symbol by id, from the file's index.
function resolveFileSymbol(file: SourceFile, id: number | undefined, notFound: string): Symbol {
  const symbol = backend.fileSymbolIndex(file).get(id ?? 0);
  if (symbol === undefined) throw new ClientError(notFound.replace('%d', String(id ?? 0)));
  return symbol;
}

// SymbolReference kinds: a source file's symbol, or a snapshot's.
const enum SymbolOwnerKind {
  File = 0,
  Snapshot = 1,
}

function hasFile(ref: proto.SymbolReference): boolean {
  return ref.file !== undefined && ref.file !== null;
}

// A file reference names a file, and no snapshot or project.
function isFileReference(ref: proto.SymbolReference): boolean {
  return hasFile(ref) && (ref.snapshot ?? 0) === 0 && (ref.project ?? '') === '';
}

// A file's symbols in the order of their first declarations, those without one last, then by name and id.
function sortFileSymbols(symbols: Symbol[]): Symbol[] {
  return symbols.slice().sort((a, b) => {
    const left = backend.symbolDeclarations(a);
    const right = backend.symbolDeclarations(b);
    if (left.length > 0 !== right.length > 0) return left.length > 0 ? -1 : 1;
    if (left.length > 0) {
      const order = backend.nodePos(left[0]) - backend.nodePos(right[0]);
      if (order !== 0) return order;
    }
    const names = compareStrings(backend.symbolName(a), backend.symbolName(b));
    return names !== 0 ? names : backend.symbolId(a) - backend.symbolId(b);
  });
}

function sourceFileDescriptor(files: backend.SessionFiles, file: SourceFile): proto.SourceFileDescriptor {
  return {
    fileName: backend.fileName(file),
    path: backend.filePath(file),
    contentHash: backend.sourceFileHash(file),
    parseOptionsKey: String(backend.sourceFileParseOptionsKey(file)),
    scriptKind: backend.sourceFileScriptKind(file),
    nodeId: String(files.nodeId(file)),
  };
}

function sameDescriptor(a: proto.SourceFileDescriptor, b: proto.SourceFileDescriptor): boolean {
  return (
    a.fileName === b.fileName &&
    a.path === b.path &&
    a.contentHash === b.contentHash &&
    a.parseOptionsKey === b.parseOptionsKey &&
    a.scriptKind === b.scriptKind &&
    a.nodeId === b.nodeId
  );
}

function resolveType(snapshot: SnapshotData, projectId: string, id: number | undefined): Type {
  if (id === undefined || id === 0) throw new ClientError('empty type handle');
  if (projectId === '') throw new ClientError(`empty project ID for type handle ${id}`);
  const registry = snapshot.registries.get(projectId);
  if (registry === undefined) {
    throw new ClientError(`type handle ${id} not found (no registry for project ${projectId})`);
  }
  const type = registry.types.get(id);
  if (type === undefined) throw new ClientError(`type handle ${id} not found in project registry`);
  return type;
}

function resolveSignature(snapshot: SnapshotData, projectId: string, id: number | undefined): Signature {
  if (id === undefined || id === 0) throw new ClientError('empty signature handle');
  if (projectId === '') throw new ClientError(`empty project ID for signature handle ${id}`);
  const registry = snapshot.registries.get(projectId);
  if (registry === undefined) {
    throw new ClientError(`signature handle ${id} not found (no registry for project ${projectId})`);
  }
  const signature = registry.signatures.get(id);
  if (signature === undefined) throw new ClientError(`signature handle ${id} not found in project registry`);
  return signature;
}

// Node handles are `index.kind.path`, with index into the file's node table.

// A node's handle: its index and kind in its file, the file's own node id, and the file's path, as tsc names it.
function nodeHandle(files: backend.SessionFiles, node: Node): proto.NodeHandle {
  const file = backend.sourceFileOfNode(node);
  return `${backend.nodeIndex(node)}.${backend.nodeKind(node)}.#${files.nodeId(file)}.${backend.filePath(file)}`;
}

function resolveNode(project: Project, files: backend.SessionFiles, handle: proto.NodeHandle): Node {
  const first = handle.indexOf('.');
  if (first < 0) throw new ClientError(`invalid node handle ${JSON.stringify(handle)}`);
  const indexText = handle.slice(0, first);
  const index = Number(indexText);
  if (!/^[0-9]+$/.test(indexText) || index > 0xffffffff) {
    throw new ClientError(`invalid node handle ${JSON.stringify(handle)}: invalid syntax`);
  }
  let rest = handle.slice(first + 1);
  if (rest.startsWith('#')) {
    const third = rest.indexOf('.');
    if (third < 0) {
      // The request form: `index.#sourceFileID`.
      const idText = rest.slice(1);
      const id = Number(idText);
      if (!/^[0-9]+$/.test(idText) || id === 0) throw new ClientError(`invalid node handle ${JSON.stringify(handle)}`);
      const sourceFile = project.sourceFiles().find((file) => files.nodeId(file) === id);
      const node = sourceFile === undefined ? undefined : backend.nodeAtIndex(sourceFile, index);
      if (node === undefined)
        throw new ClientError(
          `node handle ${JSON.stringify(handle)} could not be resolved (file may not be loaded or handle may be stale)`,
        );
      return node;
    }
    rest = rest.slice(third + 1);
  }
  const file = project.sourceFileByPath(rest);
  const node = file === undefined ? undefined : backend.nodeAtIndex(file, index);
  if (node === undefined) {
    throw new ClientError(
      `node handle ${JSON.stringify(handle)} could not be resolved (file may not be loaded or handle may be stale)`,
    );
  }
  return node;
}

function optionalNode(q: Query, handle: proto.NodeHandle | undefined): Node | undefined {
  return handle === undefined || handle === '' ? undefined : q.node(handle);
}

// Responses

// The ids the request being handled marked as sent, when the client asked for object references.
let sending: SentIds | null = null;

// The ids a reply marks as sent: kept when the reply is sent, unmarked when the request fails.
class SentIds {
  private readonly sets: Set<number>[] = [];
  private readonly ids: number[] = [];

  // Whether an earlier reply carried the object; marks it as carried otherwise.
  held(sent: Set<number>, id: number): boolean {
    if (sent.has(id)) return true;
    sent.add(id);
    this.sets.push(sent);
    this.ids.push(id);
    return false;
  }

  unmark(): void {
    for (let i = 0; i < this.ids.length; i++) this.sets[i]!.delete(this.ids[i]!);
  }
}

function symbolResponse(snapshot: SnapshotData, symbol: Symbol, projectId: string): proto.SymbolReply {
  if (sending !== null) {
    const id = backend.symbolId(symbol);
    if (sending.held(snapshot.sentSymbols, id)) return id;
  }
  return symbolData(snapshot, symbol, projectId);
}

function typeResponse(snapshot: SnapshotData, projectId: string, type: Type): proto.TypeReply {
  if (sending !== null) {
    const id = backend.typeId(type);
    if (sending.held(snapshot.registry(projectId).sentTypes, id)) return id;
  }
  return typeData(snapshot, projectId, type);
}

function signatureResponse(snapshot: SnapshotData, projectId: string, signature: Signature): proto.SignatureReply {
  if (sending !== null) {
    const id = backend.signatureId(signature);
    if (sending.held(snapshot.registry(projectId).sentSignatures, id)) return id;
  }
  return signatureData(snapshot, projectId, signature);
}

// A symbol's reference names its source file and its id there, or, for a symbol its snapshot owns, the snapshot and
// the project it was first returned from.
function symbolData(snapshot: SnapshotData, symbol: Symbol, projectId: string): proto.SymbolResponse {
  if (backend.symbolOwnerFile(symbol) !== undefined) return fileSymbolResponse(snapshot.files, symbol);
  const id = registerSymbol(snapshot, symbol, projectId);
  const project = snapshot.symbolProjects.get(id) ?? projectId;
  const reference: proto.SymbolReference = {
    kind: SymbolOwnerKind.Snapshot,
    snapshot: snapshot.id,
    project: snapshot.handle(project),
    id,
  };
  return buildSymbolResponse(snapshot.files, symbol, reference);
}

// The response for a symbol a source file owns, which registers nothing.
function fileSymbolResponse(files: backend.SessionFiles, symbol: Symbol): proto.SymbolResponse {
  const file = sourceFileDescriptor(files, backend.symbolOwnerFile(symbol)!);
  return buildSymbolResponse(files, symbol, { kind: SymbolOwnerKind.File, file, id: backend.symbolId(symbol) });
}

function buildSymbolResponse(
  files: backend.SessionFiles,
  symbol: Symbol,
  reference: proto.SymbolReference,
): proto.SymbolResponse {
  const declarations = backend.symbolDeclarations(symbol);
  const valueDeclaration = backend.symbolValueDeclaration(symbol);
  return {
    reference,
    name: backend.symbolName(symbol),
    flags: backend.symbolFlags(symbol),
    checkFlags: backend.symbolCheckFlags(symbol) || undefined,
    declarations: declarations.length > 0 ? declarations.map((n) => nodeHandle(files, n)) : undefined,
    valueDeclaration: valueDeclaration === undefined ? undefined : nodeHandle(files, valueDeclaration),
    parent: compactReference(files, backend.symbolParent(symbol)),
    exportSymbol: compactReference(files, backend.symbolExportSymbol(symbol)),
  };
}

// A link to a symbol, which registers nothing: its id, and its file's node id for a file's symbol.
function compactReference(
  files: backend.SessionFiles,
  symbol: Symbol | undefined,
): proto.CompactSymbolReference | undefined {
  if (symbol === undefined) return undefined;
  const owner = backend.symbolOwnerFile(symbol);
  const reference: proto.CompactSymbolReference = { id: backend.symbolId(symbol) };
  if (owner !== undefined) reference.file = String(files.nodeId(owner));
  return reference;
}

function typeData(snapshot: SnapshotData, projectId: string, type: Type): proto.TypeResponse {
  const id = backend.typeId(type);
  const registry = snapshot.registry(projectId);
  if (!registry.types.has(id)) registry.types.set(id, type);
  const flags = backend.typeFlags(type);
  const symbol = backend.typeSymbol(type);
  const aliasSymbol = backend.aliasSymbol(type);
  const escapedName =
    (flags & TypeFlags.UniqueESSymbol) !== 0 ? escapeAllInternalSymbolNames(backend.uniqueSymbolName(type)) : undefined;
  const conditionalRootNode = (flags & TypeFlags.Conditional) !== 0 ? backend.conditionalRootNode(type) : undefined;
  // Every field is listed so the JSON keeps tsc's field order.
  const r: proto.TypeResponse = {
    id,
    flags,
    // Like tsc's omitzero fields, a zero is left out.
    objectFlags: undefined,
    isTupleType: undefined,
    value: undefined,
    escapedName,
    target: undefined,
    typeParameters: undefined,
    outerTypeParameters: undefined,
    localTypeParameters: undefined,
    elementFlags: undefined,
    fixedLength: undefined,
    readonly: undefined,
    labeledElementDeclarations: undefined,
    objectType: undefined,
    indexType: undefined,
    checkType: undefined,
    extendsType: undefined,
    conditionalRootNode:
      conditionalRootNode === undefined ? undefined : nodeHandle(snapshot.files, conditionalRootNode),
    baseType: undefined,
    substConstraint: undefined,
    typeParameter: undefined,
    constraintType: undefined,
    nameType: undefined,
    templateType: undefined,
    texts: undefined,
    freshType: undefined,
    regularType: undefined,
    isThisType: undefined,
    thisType: undefined,
    intrinsicName: undefined,
    aliasTypeArguments: typeIds(backend.aliasTypeArguments(type)),
    aliasSymbol: compactReference(snapshot.files, aliasSymbol),
    symbol: compactReference(snapshot.files, symbol),
  };
  if (flags & TypeFlags.Freshable) {
    if (flags & TypeFlags.Literal) r.value = literalValueResponse(backend.literalTypeValue(type)) ?? undefined;
    r.freshType = optionalTypeId(backend.freshType(type));
    r.regularType = optionalTypeId(backend.regularType(type));
  } else if (flags & TypeFlags.Object) {
    const objectFlags = backend.objectFlags(type);
    r.objectFlags = objectFlags === 0 ? undefined : objectFlags;
    if (backend.isTupleType(type)) r.isTupleType = true;
    if (objectFlags & ObjectFlags.Reference) {
      if (objectFlags & ObjectFlags.Tuple) {
        const tuple = backend.tupleInfo(type);
        r.elementFlags = tuple.elementFlags.length > 0 ? tuple.elementFlags : undefined;
        r.fixedLength = tuple.fixedLength;
        r.readonly = tuple.readonly;
      }
      r.target = optionalTypeId(backend.referenceTarget(type));
    }
    if (objectFlags & ObjectFlags.ClassOrInterface) {
      r.typeParameters = typeIds(backend.typeParameters(type));
      r.outerTypeParameters = typeIds(backend.outerTypeParameters(type));
      r.localTypeParameters = typeIds(backend.localTypeParameters(type));
      r.thisType = optionalTypeId(backend.interfaceThisType(type));
    }
  } else if (flags & TypeFlags.UnionOrIntersection) {
    // Member types are fetched with getTypesOfType.
  } else if (flags & TypeFlags.Index) {
    r.target = optionalTypeId(backend.typeTarget(type));
  } else if (flags & TypeFlags.IndexedAccess) {
    r.objectType = optionalTypeId(backend.indexedAccessObjectType(type));
    r.indexType = optionalTypeId(backend.indexedAccessIndexType(type));
  } else if (flags & TypeFlags.Conditional) {
    r.checkType = optionalTypeId(backend.conditionalCheckType(type));
    r.extendsType = optionalTypeId(backend.conditionalExtendsType(type));
  } else if (flags & TypeFlags.Substitution) {
    r.baseType = optionalTypeId(backend.substitutionBaseType(type));
    r.substConstraint = optionalTypeId(backend.substitutionConstraint(type));
  } else if (flags & TypeFlags.TemplateLiteral) {
    const texts = backend.templateLiteralTexts(type);
    r.texts = texts.length > 0 ? texts : undefined;
  } else if (flags & TypeFlags.StringMapping) {
    r.target = optionalTypeId(backend.typeTarget(type));
  } else if (flags & TypeFlags.TypeParameter) {
    if (backend.isThisType(type)) r.isThisType = true;
  } else if (flags & TypeFlags.Intrinsic) {
    const name = backend.intrinsicName(type);
    r.intrinsicName = name === '' ? undefined : name;
  }
  // Data registered with the type: a mapped type's components, and a tuple type's labeled elements.
  if (backend.isMappedType(type)) {
    const components = snapshot.project(projectId).project.mappedTypeComponents(type);
    r.typeParameter = registeredTypeId(snapshot, projectId, components.typeParameter);
    r.constraintType = registeredTypeId(snapshot, projectId, components.constraintType);
    r.nameType = registeredTypeId(snapshot, projectId, components.nameType);
    r.templateType = registeredTypeId(snapshot, projectId, components.templateType);
  }
  if (backend.isTupleTypeTarget(type)) {
    const declarations = backend.tupleLabeledDeclarations(type);
    if (declarations.some((d) => d !== undefined)) {
      r.labeledElementDeclarations = declarations.map((d) => (d === undefined ? '' : nodeHandle(snapshot.files, d)));
    }
  }
  return r;
}

function registeredTypeId(snapshot: SnapshotData, projectId: string, type: Type | undefined): number | undefined {
  if (type === undefined) return undefined;
  const registry = snapshot.registry(projectId);
  const id = backend.typeId(type);
  if (!registry.types.has(id)) registry.types.set(id, type);
  return id;
}

function signatureData(snapshot: SnapshotData, projectId: string, signature: Signature): proto.SignatureResponse {
  const id = backend.signatureId(signature);
  const registry = snapshot.registry(projectId);
  if (!registry.signatures.has(id)) registry.signatures.set(id, signature);
  const declaration = backend.signatureDeclaration(signature);
  const parameters = backend.signatureParameters(signature);
  const thisParameter = backend.signatureThisParameter(signature);
  const target = backend.signatureTarget(signature);
  return {
    id,
    flags: backend.signatureFlags(signature) || undefined,
    declaration: declaration === undefined ? undefined : nodeHandle(snapshot.files, declaration),
    typeParameters: typeIds(backend.signatureTypeParameters(signature)),
    parameters: parameters.length > 0 ? parameters.map((p) => compactReference(snapshot.files, p)!) : undefined,
    thisParameter: compactReference(snapshot.files, thisParameter),
    target: target === undefined ? undefined : backend.signatureId(target),
  };
}

function constantValueResponse(value: backend.LiteralValue): proto.ConstantValueResponse {
  return { isNumber: typeof value === 'number', value: literalValueResponse(value) };
}

function typeIds(types: Type[]): number[] | undefined {
  return types.length > 0 ? types.map(backend.typeId) : undefined;
}

function optionalTypeId(type: Type | undefined): number | undefined {
  return type === undefined ? undefined : backend.typeId(type);
}

// The single-type properties of a type that the get*OfType methods return.
function typeProperty(method: string, type: Type): Type | undefined {
  switch (method) {
    case 'getTargetOfType':
      return backend.typeTarget(type);
    case 'getFreshTypeOfType':
      return backend.freshType(type);
    case 'getRegularTypeOfType':
      return backend.regularType(type);
    case 'getObjectTypeOfType':
      return backend.indexedAccessObjectType(type);
    case 'getIndexTypeOfType':
      return backend.indexedAccessIndexType(type);
    case 'getCheckTypeOfType':
      return backend.conditionalCheckType(type);
    case 'getExtendsTypeOfType':
      return backend.conditionalExtendsType(type);
    case 'getBaseTypeOfType':
      return backend.substitutionBaseType(type);
  }
  return backend.substitutionConstraint(type);
}

function typeListProperty(method: string, type: Type): Type[] {
  switch (method) {
    case 'getTypesOfType':
      return backend.typesOfType(type);
    case 'getTypeParametersOfType':
      return backend.typeParameters(type);
    case 'getOuterTypeParametersOfType':
      return backend.outerTypeParameters(type);
    case 'getLocalTypeParametersOfType':
      return backend.localTypeParameters(type);
  }
  return backend.aliasTypeArguments(type);
}

function newLoadedProject(
  id: string,
  handle: number,
  configFileName: string,
  inferred: boolean,
  project: Project,
): LoadedProject {
  return {
    id,
    handle,
    configFileName,
    inferred,
    project,
    dirty: false,
    pendingPaths: [],
    reloadConfig: false,
    roots: undefined,
  };
}

// A project left dirty by changes its program does not have yet.
function changedProject(
  loaded: LoadedProject,
  pendingPaths: readonly string[],
  reloadConfig: boolean,
  roots: readonly string[] | undefined,
): LoadedProject {
  return {
    id: loaded.id,
    handle: loaded.handle,
    configFileName: loaded.configFileName,
    inferred: loaded.inferred,
    project: loaded.project,
    dirty: true,
    pendingPaths,
    reloadConfig,
    roots,
  };
}

// Drops the configured projects that no open project or open file uses.
function unloadUnusedProjects(state: SnapshotState): void {
  const used = new Set(state.openProjects);
  for (const file of state.openFiles.values()) if (file.configPath !== undefined) used.add(file.configPath);
  for (const id of Array.from(state.loaded.keys())) if (!used.has(id)) state.loaded.delete(id);
}

// The project a file belongs to: the first configured project that has it, else the inferred project if it has it.
function defaultProject(snapshot: SnapshotData, path: string): LoadedProject | undefined {
  for (const p of snapshot.projects) if (containsFile(p, path)) return p;
  return undefined;
}

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function projectResponse(p: LoadedProject): proto.ProjectResponse {
  return {
    id: p.id,
    handle: p.handle,
    configFileName: p.inferred ? undefined : p.configFileName,
    currentDirectory: p.project.currentDirectory(),
    dirty: p.dirty,
    parsedCommandLine: configFileResponse(p.project.configFileData(), p.roots),
  };
}

function configFileResponse(
  data: backend.ConfigFileData,
  fileNames: readonly string[] | undefined,
): proto.ConfigFileResponse {
  return {
    fileNames: [...(fileNames ?? data.fileNames)],
    options: data.options,
    projectReferences: data.projectReferences.length > 0 ? data.projectReferences : undefined,
    typeAcquisition: data.typeAcquisition,
    compileOnSave: data.compileOnSave,
    raw: data.raw,
    errors: data.errors.map((d) => diagnosticResponse(d)),
  };
}

/** Whether a diagnostics answer carries the context that renders the diagnostic (see proto.DiagnosticsParams). */
function includeFormattingContext(params: proto.DiagnosticsParams): boolean {
  return params.context !== false;
}

function diagnosticResponse(d: backend.Diagnostic, context = true): proto.DiagnosticResponse {
  return {
    fileName: d.fileName === '' ? undefined : d.fileName,
    pos: d.pos,
    end: d.end,
    startPosition: context ? d.startPosition : undefined,
    endPosition: context ? d.endPosition : undefined,
    sourceLines:
      context && d.sourceLines.length > 0 ? d.sourceLines.map((l) => ({ line: l.line, text: l.text })) : undefined,
    code: d.code,
    category: d.category,
    text: d.text,
    reportsUnnecessary: d.reportsUnnecessary ? true : undefined,
    reportsDeprecated: d.reportsDeprecated ? true : undefined,
    messageChain: d.messageChain.length > 0 ? d.messageChain.map((c) => diagnosticResponse(c, context)) : undefined,
    relatedInformation:
      d.relatedInformation.length > 0 ? d.relatedInformation.map((c) => diagnosticResponse(c, context)) : undefined,
  };
}

// Reports which files changed in projects present in both snapshots, and
// which projects were removed.
function snapshotChanges(previous: SnapshotData, next: SnapshotData): proto.SnapshotChanges | undefined {
  let changedProjects: Record<string, proto.ProjectFileChanges> | undefined;
  const removedProjects: string[] = [];
  for (const old of previous.projects) {
    const current = next.projects.find((p) => p.id === old.id);
    if (current === undefined) {
      removedProjects.push(old.id);
      continue;
    }
    if (current.project === old.project) continue;
    const changedFiles: string[] = [];
    const deletedFiles: string[] = [];
    for (const file of old.project.sourceFiles()) {
      const path = backend.filePath(file);
      const updated = current.project.sourceFileByPath(path);
      if (updated === undefined) deletedFiles.push(path);
      else if (!backend.sameFileContent(file, updated)) changedFiles.push(path);
    }
    if (changedFiles.length === 0 && deletedFiles.length === 0) continue;
    changedProjects ??= {};
    changedProjects[current.id] = {
      changedFiles: changedFiles.length > 0 ? changedFiles : undefined,
      deletedFiles: deletedFiles.length > 0 ? deletedFiles : undefined,
    };
  }
  // An empty change set is omitted.
  if (changedProjects === undefined && removedProjects.length === 0) return undefined;
  return { changedProjects, removedProjects: removedProjects.length > 0 ? removedProjects : undefined };
}

// Documents

// A request's params: its JSON payload. `ping` and `initialize` take none, and a method that takes
// params keeps reporting an empty payload as the unmarshal failure it always has been.
function parseParams(method: string, text: string): unknown {
  if (text === '') {
    if (method === 'ping' || method === 'initialize') return null;
    JSON.parse(text);
  }
  return JSON.parse(text);
}

function documentFileName(doc: proto.DocumentIdentifier): string {
  return typeof doc === 'string' ? doc : uriToFileName(doc.uri);
}

function documentString(doc: proto.DocumentIdentifier): string {
  return typeof doc === 'string' ? doc : doc.uri;
}

function containsFile(loaded: LoadedProject, path: string): boolean {
  return loaded.project.sourceFileByPath(path) !== undefined;
}

function parentDirectory(path: string): string {
  const i = path.lastIndexOf('/');
  return i <= 0 ? '/' : path.slice(0, i);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const base64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

type Base64Result = { ok: true; bytes: Uint8Array } | { ok: false; offset: number };

// Decodes standard padded base64, reporting where malformed input starts.
function decodeBase64(text: string): Base64Result {
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  const end = text.length - padding;
  for (let i = 0; i < end; i++) if (base64Alphabet.indexOf(text[i]) < 0) return { ok: false, offset: i };
  if (text.length % 4 !== 0) return { ok: false, offset: text.length - (text.length % 4) };
  const bytes = new Uint8Array((text.length / 4) * 3 - padding);
  let at = 0;
  for (let i = 0; i < text.length; i += 4) {
    let chunk = 0;
    for (let j = 0; j < 4; j++) chunk = (chunk << 6) | (i + j < end ? base64Alphabet.indexOf(text[i + j]) : 0);
    if (at < bytes.length) bytes[at++] = chunk >>> 16;
    if (at < bytes.length) bytes[at++] = (chunk >>> 8) & 0xff;
    if (at < bytes.length) bytes[at++] = chunk & 0xff;
  }
  return { ok: true, bytes };
}
