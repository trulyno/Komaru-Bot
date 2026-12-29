import { UserCommandTrigger } from '../types';
import { Schema } from './schema';

/**
 * The small JSON tree that the compiler produces and the interpreter runs. Types are removed, and every
 * node keeps the line it came from (`l`) for error messages.
 */
export type SendKind = 'say' | 'reply' | 'whisper';
export type StoreScope = 'global' | 'user';

export type AssignTarget =
    { k: 'var'; n: string; l: number } | { k: 'store'; s: StoreScope; key: string; l: number };

export type ArrowExpr = { k: 'arrow'; params: string[]; body: Expr; l: number };

export type Expr =
    | { k: 'lit'; v: string | number | boolean; l: number }
    | { k: 'undef'; l: number }
    | { k: 'regex'; src: string; flags: string; l: number }
    | { k: 'tpl'; parts: Array<string | Expr>; l: number }
    | { k: 'list'; items: Expr[]; l: number }
    | { k: 'obj'; entries: Array<[string, Expr]>; l: number }
    | AssignTarget
    | { k: 'bin'; op: string; a: Expr; b: Expr; l: number }
    | { k: 'logic'; op: string; a: Expr; b: Expr; l: number }
    | { k: 'un'; op: string; a: Expr; l: number }
    | { k: 'cond'; c: Expr; a: Expr; b: Expr; l: number }
    // `opt` marks `?.`, `chain` marks every later link that is skipped with it
    | { k: 'prop'; o: Expr; n: string; opt?: boolean; chain?: boolean; l: number }
    | { k: 'index'; o: Expr; i: Expr; opt?: boolean; chain?: boolean; l: number }
    | {
          k: 'method';
          o: Expr;
          n: string;
          args: Array<Expr | ArrowExpr>;
          opt?: boolean;
          chain?: boolean;
          l: number;
      }
    | { k: 'call'; fn: string; args: Expr[]; l: number }
    // A function of this module (`m` is missing) or of an imported one. `m` is a place in `needs.modules`.
    | { k: 'fn'; m?: number; n: string; args: Expr[]; l: number }
    // A value from an imported module
    | { k: 'ext'; m: number; n: string; l: number }
    // A method of a table. `t` is a place in `needs.tables`.
    | { k: 'query'; t: number; n: string; args: Expr[]; l: number };

export type Stmt =
    | { k: 'decl'; n: string; e?: Expr; l: number }
    // `op` is the operator before `=`, so `+=` is '+' and `=` is ''
    | { k: 'assign'; t: AssignTarget; op: string; e: Expr; l: number }
    | { k: 'expr'; e: Expr; l: number }
    | { k: 'if'; branches: Array<{ c: Expr; b: Stmt[] }>; otherwise?: Stmt[]; l: number }
    | { k: 'block'; b: Stmt[]; l: number }
    // Only inside functions of modules
    | { k: 'return'; e: Expr; l: number };

export type Program = Stmt[];

/** What the first call in the code says it is. `quick` is the text of a `!qt` command. */
export type SourceKind = 'command' | 'module' | 'endpoint' | 'quick';

export interface ModuleRef {
    name: string;
    /** Missing for the standard library, which always has one version */
    version?: number;
}

export type ColumnType = 'text' | 'number' | 'boolean' | 'user';

export interface TableDefinition {
    name: string;
    columns: Array<{ name: string; type: ColumnType; optional?: boolean }>;
    key: string;
    index: string[];
}

/** Everything outside of its own code that a command uses. Shown to moderators and checked at runtime. */
export interface Needs {
    modules: ModuleRef[];
    /** Names of the endpoints it calls */
    calls: string[];
    database?: string;
    tables: TableDefinition[];
    /** Sites in links */
    links: string[];
    /** Whether an address is put together while the command runs */
    builtLinks?: boolean;
}

export interface FunctionCode {
    n: string;
    params: Array<{ n: string; d?: Expr }>;
    body: Stmt[];
}

/** One name that a module offers. `type` is the part after the name in a TypeScript declaration. */
export interface ModuleExport {
    n: string;
    kind: 'function' | 'const' | 'type';
    type: string;
}

export interface ModuleCode {
    functions: FunctionCode[];
    exports: ModuleExport[];
}

export interface EndpointInfo {
    onlyMe: boolean;
    request: Schema;
    response: Schema;
}

/** The parts of the library that the compiler needs to check one source. */
export interface CompileLibrary {
    modules: Array<{
        name: string;
        version?: number;
        exports: ModuleExport[];
        /** Every module that it imports, directly or not, as `name@version` */
        depends: string[];
    }>;
    endpoints: Array<{ name: string; request: string; response: string }>;
}

export interface RegexSource {
    value: string;
    flags?: string;
}

export interface CompiledSettings {
    trigger: UserCommandTrigger;
    name?: string;
    description?: string;
    category?: string;
    aliases: string[];
    regexAliases: RegexSource[];
    coauthors: string[];
    cooldown?: number;
    roles?: string[];
    channels?: string[];
    enabled: boolean;
}

export interface CompileError {
    /** Line in the submitted code, starting at 1 */
    line: number;
    message: string;
    hint?: string;
}

export interface CompileOutput {
    ok: true;
    kind: SourceKind;
    settings: CompiledSettings;
    /** For a module, only its constants */
    program: Program;
    needs: Needs;
    module?: ModuleCode;
    endpoint?: EndpointInfo;
    /** The source the program was built from. Differs from the input only after an edit. */
    source: string;
}

export type CompileResult = CompileOutput | { ok: false; errors: CompileError[] };

export type TriggerInput = { type: 'string' | 'regex'; value: string };

export type CompileRequest =
    | { kind: 'command'; source: string; files: string[]; library?: CompileLibrary }
    /** `body` is the text of a `!qt` command */
    | { kind: 'quick'; body: string; files: string[] }
    /** Changes one setting in existing source, then compiles the result */
    | {
          kind: 'edit';
          source: string;
          files: string[];
          library?: CompileLibrary;
          setTrigger?: TriggerInput;
          addAlias?: TriggerInput;
      };

export const LIMITS = {
    sourceBytes: 16 * 1024,
    compileMs: 5000,
    runMs: 5000,
    steps: 10000,
    messages: 20,
    textLength: 16000,
    listItems: 1000,
    storedLength: 1000,
    storeKeysPerUser: 25,
    regexMs: 50,
    nesting: 200,
    minCooldown: 3,
    messageLength: 2000,
    messageFiles: 10,
    messageEmbeds: 10,
    functionDepth: 100,
    modules: 10,
    calls: 10,
    callDepth: 3,
    /** Text length of an endpoint's request or answer */
    dataLength: 16 * 1024,
    queries: 20,
    tables: 5,
    tableColumns: 16,
    tableIndexes: 3,
    columnText: 2000,
    reactions: 10,
} as const;
