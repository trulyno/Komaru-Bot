import ts from 'typescript';
import { isEmoji, emojiKey } from './emoji';
import { ImportedName } from './imports';
import {
    ArrowExpr,
    AssignTarget,
    ColumnType,
    Expr,
    FunctionCode,
    LIMITS,
    Program,
    SourceKind,
    Stmt,
    StoreScope,
    TableDefinition,
} from './program';
import { TABLE_METHODS, tableProblem } from './tables';

export const BUILTIN_VALUES = new Set([
    'user',
    'channel',
    'server',
    'time',
    'date',
    'input',
    'match',
    'caller',
    'request',
]);
const SEND_FUNCTIONS = new Set(['say', 'reply', 'whisper']);
const BUILTIN_FUNCTIONS = new Set([
    ...SEND_FUNCTIONS,
    'ask',
    'askReaction',
    'file',
    'embed',
    'random',
    'choice',
    'shuffle',
    'Number',
    'String',
    'command',
    'module',
    'endpoint',
    'respond',
    'call',
    'table',
]);
/** Built-in names that only work in some kinds of commands. All others work everywhere. */
const ONLY_IN = new Map<string, SourceKind[]>([
    ...['user', 'channel', 'server', 'input', 'match', 'myStore', 'file'].map(
        (n) => [n, ['command', 'quick']] as [string, SourceKind[]],
    ),
    ...['say', 'reply', 'whisper', 'ask'].map(
        (n) => [n, ['command', 'quick']] as [string, SourceKind[]],
    ),
    ['caller', ['command']],
    ['askReaction', ['command']],
    ['store', ['command', 'quick', 'endpoint']],
    ['call', ['command', 'endpoint']],
    ['table', ['command', 'endpoint']],
    ['request', ['endpoint']],
    ['respond', ['endpoint']],
]);
const KIND_NAMES: Record<SourceKind, string> = {
    command: 'a command',
    module: 'a module',
    endpoint: 'an endpoint',
    quick: 'a !qt command',
};
const KIND_HINTS: Record<SourceKind, string | undefined> = {
    command: undefined,
    module: 'A module only calculates. Give it values as parameters, and return the result.',
    endpoint: 'An endpoint only gets what is in the request, and answers with respond(...).',
    quick: 'Use a full command, with command({ ... }) in a code block.',
};
/** Cannot be used inside arrow functions */
const NOT_IN_ARROWS = new Set([...SEND_FUNCTIONS, 'ask', 'askReaction', 'call', 'respond']);
const COLUMN_TYPES = new Set(['text', 'number', 'boolean', 'user']);
const STORES = new Map<string, StoreScope>([
    ['store', 'global'],
    ['myStore', 'user'],
]);
const ARROW_METHODS = new Set(['map', 'filter', 'find', 'some', 'every', 'sort']);
const BUILTIN_TYPES = new Set(['Part', 'Embed', 'FileRef']);
/** Interfaces that commands may extend by declaring them again */
const OPEN_INTERFACES = new Map<string, SourceKind[]>([
    ['Store', ['command', 'endpoint']],
    ['MyStore', ['command']],
    ['Request', ['endpoint']],
    ['Response', ['endpoint']],
]);

const BINARY = new Map<ts.SyntaxKind, string>([
    [ts.SyntaxKind.PlusToken, '+'],
    [ts.SyntaxKind.MinusToken, '-'],
    [ts.SyntaxKind.AsteriskToken, '*'],
    [ts.SyntaxKind.SlashToken, '/'],
    [ts.SyntaxKind.PercentToken, '%'],
    [ts.SyntaxKind.AsteriskAsteriskToken, '**'],
    [ts.SyntaxKind.EqualsEqualsEqualsToken, '==='],
    [ts.SyntaxKind.ExclamationEqualsEqualsToken, '!=='],
    [ts.SyntaxKind.LessThanToken, '<'],
    [ts.SyntaxKind.LessThanEqualsToken, '<='],
    [ts.SyntaxKind.GreaterThanToken, '>'],
    [ts.SyntaxKind.GreaterThanEqualsToken, '>='],
]);
const LOGIC = new Map<ts.SyntaxKind, string>([
    [ts.SyntaxKind.AmpersandAmpersandToken, '&&'],
    [ts.SyntaxKind.BarBarToken, '||'],
    [ts.SyntaxKind.QuestionQuestionToken, '??'],
]);
const ASSIGN = new Map<ts.SyntaxKind, string>([
    [ts.SyntaxKind.EqualsToken, ''],
    [ts.SyntaxKind.PlusEqualsToken, '+'],
    [ts.SyntaxKind.MinusEqualsToken, '-'],
    [ts.SyntaxKind.AsteriskEqualsToken, '*'],
    [ts.SyntaxKind.SlashEqualsToken, '/'],
    [ts.SyntaxKind.PercentEqualsToken, '%'],
    [ts.SyntaxKind.AsteriskAsteriskEqualsToken, '**'],
    [ts.SyntaxKind.AmpersandAmpersandEqualsToken, '&&'],
    [ts.SyntaxKind.BarBarEqualsToken, '||'],
    [ts.SyntaxKind.QuestionQuestionEqualsToken, '??'],
]);

const LOOP_HINT = 'For lists, use .map() or .filter().';
const UNSUPPORTED = new Map<ts.SyntaxKind, [string, string?]>([
    [ts.SyntaxKind.ForStatement, ['Loops are not supported.', LOOP_HINT]],
    [ts.SyntaxKind.ForOfStatement, ['Loops are not supported.', LOOP_HINT]],
    [ts.SyntaxKind.ForInStatement, ['Loops are not supported.', LOOP_HINT]],
    [ts.SyntaxKind.WhileStatement, ['Loops are not supported.', LOOP_HINT]],
    [ts.SyntaxKind.DoStatement, ['Loops are not supported.', LOOP_HINT]],
    [
        ts.SyntaxKind.FunctionDeclaration,
        ['Functions can only be defined at the top level of a module.'],
    ],
    [
        ts.SyntaxKind.FunctionExpression,
        ['Functions can only be defined at the top level of a module.'],
    ],
    [ts.SyntaxKind.ClassDeclaration, ['Classes are not supported.']],
    [ts.SyntaxKind.ClassExpression, ['Classes are not supported.']],
    [ts.SyntaxKind.SwitchStatement, ['"switch" is not supported.', 'Use if / else if.']],
    [ts.SyntaxKind.TryStatement, ['"try" is not supported.']],
    [ts.SyntaxKind.ThrowStatement, ['"throw" is not supported.']],
    [
        ts.SyntaxKind.ReturnStatement,
        ['"return" only works inside functions of modules.', 'Use if / else.'],
    ],
    [ts.SyntaxKind.ImportDeclaration, ['Imports must be at the start.']],
    [ts.SyntaxKind.ImportEqualsDeclaration, ['Imports are not supported.']],
    [
        ts.SyntaxKind.ExportDeclaration,
        ['This kind of export is not supported.', 'Write export before a function, const or type.'],
    ],
    [ts.SyntaxKind.ExportAssignment, ['Exports are not supported.']],
    [ts.SyntaxKind.EnumDeclaration, ['Enums are not supported.', 'Use a type like "a" | "b".']],
    [ts.SyntaxKind.ModuleDeclaration, ['Namespaces are not supported.']],
    [
        ts.SyntaxKind.AwaitExpression,
        ['"await" is not supported.', 'ask() and call() wait by themselves.'],
    ],
    [ts.SyntaxKind.NewExpression, ['"new" is not supported.']],
    [ts.SyntaxKind.TypeOfExpression, ['"typeof" is not supported.']],
    [ts.SyntaxKind.DeleteExpression, ['"delete" is not supported.']],
    [ts.SyntaxKind.VoidExpression, ['"void" is not supported.']],
    [ts.SyntaxKind.NullKeyword, ['"null" is not supported.', 'Use undefined.']],
    [ts.SyntaxKind.SpreadElement, ['Spread (...) is not supported.', 'Use .concat() for lists.']],
    [ts.SyntaxKind.TaggedTemplateExpression, ['Tagged templates are not supported.']],
    [
        ts.SyntaxKind.NonNullExpression,
        ['"!" after a value is not supported.', 'Use ?? to give a default value.'],
    ],
    [
        ts.SyntaxKind.TypeAssertionExpression,
        ['<Type>value is not supported.', 'Write: value as Type.'],
    ],
]);

export type Report = (node: ts.Node, message: string, hint?: string) => void;

export interface LowerOptions {
    kind: SourceKind;
    files: string[];
    imports: Map<string, ImportedName>;
    /** Endpoints that can be called */
    endpoints: Set<string>;
}

export interface LowerResult {
    program: Program;
    /** The object passed to `command(...)`, `module(...)` or `endpoint(...)` */
    settings?: ts.ObjectLiteralExpression;
    functions: FunctionCode[];
    exports: Array<{ n: string; node: ExportedNode }>;
    tables: TableDefinition[];
    calls: string[];
    links: string[];
    builtLinks: boolean;
}

export type ExportedNode =
    | ts.FunctionDeclaration
    | ts.VariableDeclaration
    | ts.TypeAliasDeclaration
    | ts.InterfaceDeclaration;

/**
 * Checks the syntax against the allowed list and produces the program in the same pass, so nothing can
 * end up in a program without having been checked. Anything unknown is reported.
 */
export function lowerSource(
    file: ts.SourceFile,
    options: LowerOptions,
    report: Report,
): LowerResult {
    return new Lowering(file, options, report).run();
}

/** Stops the lowering of one statement after an error in it was reported. */
class Rejected extends Error {}

class Lowering {
    private depth = 0;
    private inArrow = false;
    private inFunction = false;
    private declaredTypes = new Set<string>();
    /** Names of all functions in the file. Only the ones in `functions` can be called already. */
    private functionNames = new Set<string>();
    private functions: FunctionCode[] = [];
    private exports: LowerResult['exports'] = [];
    /** Places in `tables`, by the name of the constant */
    private tableNames = new Map<string, number>();
    private tables: TableDefinition[] = [];
    private calls = new Set<string>();
    private links = new Set<string>();
    private builtLinks = false;

    constructor(
        private file: ts.SourceFile,
        private options: LowerOptions,
        private report: Report,
    ) {}

    public run(): LowerResult {
        const statements = [...this.file.statements];
        let settings: ts.ObjectLiteralExpression | undefined;

        for (const { node } of this.options.imports.values()) {
            this.attempt(() => {
                this.checkBuiltIn(node);
                if (DECLARED_NAMES.has(node.text)) {
                    this.fail(node, `"${node.text}" is built in. Choose another name with "as".`);
                }
            });
        }
        for (const s of statements) {
            if (ts.isTypeAliasDeclaration(s) || ts.isInterfaceDeclaration(s)) {
                this.declaredTypes.add(s.name.text);
            } else if (ts.isFunctionDeclaration(s) && s.name) {
                this.functionNames.add(s.name.text);
            }
        }

        if (this.options.kind !== 'quick') {
            const first = statements.shift();
            this.attempt(() => {
                settings = this.readSettingsCall(first);
            });
        }
        const program = this.block(statements, true);
        return {
            program,
            settings,
            functions: this.functions,
            exports: this.exports,
            tables: this.tables,
            calls: [...this.calls],
            links: [...this.links],
            builtLinks: this.builtLinks,
        };
    }

    private fail(node: ts.Node, message: string, hint?: string): never {
        this.report(node, message, hint);
        throw new Rejected();
    }

    private unsupported(node: ts.Node): never {
        const known = UNSUPPORTED.get(node.kind);
        if (known) this.fail(node, known[0], known[1]);
        const text = node.getText(this.file).split('\n')[0].slice(0, 40);
        this.fail(node, `This is not supported in commands: ${text}`);
    }

    private attempt(fn: () => void): void {
        const { depth, inArrow } = this;
        try {
            fn();
        } catch (err) {
            if (!(err instanceof Rejected)) throw err;
            this.depth = depth;
            this.inArrow = inArrow;
        }
    }

    private nested<T>(node: ts.Node, fn: () => T): T {
        if (++this.depth > LIMITS.nesting) {
            this.fail(node, 'This code is nested too deeply.');
        }
        const result = fn();
        this.depth--;
        return result;
    }

    private line(node: ts.Node): number {
        return this.file.getLineAndCharacterOfPosition(node.getStart(this.file)).line + 1;
    }

    // ----- Settings -----

    private readSettingsCall(statement?: ts.Statement): ts.ObjectLiteralExpression {
        const { kind } = this.options;
        const call =
            statement && ts.isExpressionStatement(statement) ? statement.expression : undefined;
        if (
            !call ||
            !ts.isCallExpression(call) ||
            !ts.isIdentifier(call.expression) ||
            call.expression.text !== kind
        ) {
            this.fail(
                statement ?? this.file,
                'The code must start with command({ ... }), module({ ... }) or endpoint({ ... }).',
            );
        }
        const arg = call.arguments[0];
        if (call.arguments.length !== 1 || !ts.isObjectLiteralExpression(arg)) {
            const example = kind === 'command' ? 'trigger: "..."' : 'name: "..."';
            this.fail(call, `${kind}() needs its settings in braces: ${kind}({ ${example} }).`);
        }
        for (const prop of arg.properties) {
            if (!ts.isPropertyAssignment(prop) || !this.staticName(prop.name)) {
                this.fail(prop, 'Settings must be written as name: value.');
            }
            this.checkLiteral(prop.initializer);
        }
        return arg;
    }

    private checkLiteral(node: ts.Expression): void {
        if (ts.isArrayLiteralExpression(node)) {
            node.elements.forEach((e) => this.checkLiteral(e));
            return;
        }
        const isLiteral =
            ts.isStringLiteral(node) ||
            ts.isNoSubstitutionTemplateLiteral(node) ||
            ts.isNumericLiteral(node) ||
            node.kind === ts.SyntaxKind.RegularExpressionLiteral ||
            node.kind === ts.SyntaxKind.TrueKeyword ||
            node.kind === ts.SyntaxKind.FalseKeyword;
        if (!isLiteral) {
            this.fail(
                node,
                'Settings must be written out as plain values.',
                `Variables, calculations and \${...} only work below ${this.options.kind}().`,
            );
        }
    }

    // ----- Statements -----

    private block(statements: readonly ts.Statement[], topLevel = false): Stmt[] {
        const out: Stmt[] = [];
        for (const s of statements) {
            this.attempt(() => {
                const lowered = this.nested(s, () => this.statement(s, topLevel));
                if (lowered) out.push(...lowered);
            });
        }
        return out;
    }

    private statement(node: ts.Statement, topLevel = false): Stmt[] | undefined {
        const l = this.line(node);
        const isModule = this.options.kind === 'module';
        if (topLevel && isModule) this.checkModuleStatement(node);

        if (ts.isVariableStatement(node)) {
            const exported = this.isExported(node, topLevel);
            if (node.modifiers?.length && !exported) {
                this.fail(node, 'Write only const or let here.');
            }
            const table = topLevel ? this.tableStatement(node) : undefined;
            if (table) {
                this.readTable(table.name, table.call);
                return undefined;
            }
            const kind = node.declarationList.flags & ts.NodeFlags.BlockScoped;
            if (kind !== ts.NodeFlags.Const && kind !== ts.NodeFlags.Let) {
                this.fail(node, 'Only const and let can declare variables.');
            }
            return node.declarationList.declarations.map((d) => {
                if (!ts.isIdentifier(d.name)) {
                    this.fail(d, 'Declare one variable at a time, without [ ] or { }.');
                }
                if (d.exclamationToken) this.unsupported(d);
                this.checkNewName(d.name);
                if (d.type) this.checkType(d.type);
                if (exported) this.exports.push({ n: d.name.text, node: d });
                return {
                    k: 'decl',
                    n: d.name.text,
                    ...(d.initializer ? { e: this.expr(d.initializer) } : {}),
                    l: this.line(d),
                };
            });
        }
        if (ts.isExpressionStatement(node)) return [this.expressionStatement(node.expression)];
        if (ts.isIfStatement(node)) return [this.ifStatement(node)];
        if (ts.isBlock(node)) return [{ k: 'block', b: this.block(node.statements), l }];
        if (ts.isEmptyStatement(node)) return undefined;
        if (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) {
            const exported = this.isExported(node, topLevel);
            if (node.modifiers?.length && !exported) {
                this.fail(node, 'Write only type or interface here.');
            }
            this.typeDeclaration(node);
            if (exported) this.exports.push({ n: node.name.text, node });
            return undefined;
        }
        if (ts.isFunctionDeclaration(node) && topLevel && isModule) {
            this.functionDeclaration(node);
            return undefined;
        }
        if (ts.isReturnStatement(node) && this.inFunction) {
            if (!node.expression) this.fail(node, 'Write a value after "return".');
            return [{ k: 'return', e: this.expr(node.expression), l }];
        }
        return this.unsupported(node);
    }

    private isExported(node: ts.Statement, topLevel: boolean): boolean {
        const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
        const found = modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
        if (!found) return false;
        if (this.options.kind !== 'module' || !topLevel) {
            this.fail(node, '"export" only works at the top level of a module.');
        }
        return modifiers!.length === 1;
    }

    private checkModuleStatement(node: ts.Statement): void {
        const isConst =
            ts.isVariableStatement(node) &&
            (node.declarationList.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const;
        const allowed =
            isConst ||
            ts.isFunctionDeclaration(node) ||
            ts.isTypeAliasDeclaration(node) ||
            ts.isInterfaceDeclaration(node) ||
            ts.isEmptyStatement(node);
        if (!allowed) {
            this.fail(
                node,
                'Outside of functions, a module can only have const, type, interface and function.',
            );
        }
    }

    private functionDeclaration(node: ts.FunctionDeclaration): void {
        const { name, body } = node;
        const exported = this.isExported(node, true);
        if (!name || !body || (node.modifiers?.length && !exported) || node.asteriskToken) {
            this.fail(node, 'Write functions as: function name(value: type): type { ... }');
        }
        if (node.typeParameters) this.fail(node, 'Functions with <...> are not supported.');
        this.checkBuiltIn(name);
        if (!node.type) {
            this.fail(
                name,
                `The function "${name.text}" needs a type for its result.`,
                FUNCTION_HINT,
            );
        }
        this.checkType(node.type);
        const params = node.parameters.map((p) => {
            if (!ts.isIdentifier(p.name) || p.dotDotDotToken || p.modifiers?.length) {
                this.fail(p, 'Functions can only have plain names as parameters.');
            }
            this.checkNewName(p.name);
            if (p.type) this.checkType(p.type);
            else if (!p.initializer) {
                this.fail(p, `The parameter "${p.name.text}" needs a type.`, FUNCTION_HINT);
            }
            return {
                n: p.name.text,
                ...(p.initializer ? { d: this.expr(p.initializer) } : {}),
            };
        });
        this.inFunction = true;
        const code = this.block(body.statements);
        this.inFunction = false;
        this.functions.push({ n: name.text, params, body: code });
        if (exported) this.exports.push({ n: name.text, node });
    }

    // ----- Tables -----

    private tableStatement(
        node: ts.VariableStatement,
    ): { name: ts.Identifier; call: ts.CallExpression } | undefined {
        const [d, ...others] = node.declarationList.declarations;
        const call = d?.initializer;
        const isConst =
            (node.declarationList.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const;
        const isTable =
            call &&
            ts.isCallExpression(call) &&
            ts.isIdentifier(call.expression) &&
            call.expression.text === 'table';
        if (!isTable || others.length || !isConst || d.type || !ts.isIdentifier(d.name)) {
            return undefined;
        }
        return { name: d.name, call };
    }

    private readTable(name: ts.Identifier, call: ts.CallExpression): void {
        this.checkKind(call.expression, 'table');
        this.checkNewName(name);
        const [title, columns, options] = call.arguments;
        const plain = (node: ts.Expression): string =>
            ts.isStringLiteral(node)
                ? node.text
                : this.fail(node, 'Tables must be written out with plain text values.');
        const entries = (node?: ts.Expression): Array<[string, ts.Expression]> => {
            if (!node || !ts.isObjectLiteralExpression(node)) {
                return this.fail(
                    node ?? call,
                    'A table needs a name, its columns and its key.',
                    'For example: table("scores", { id: "user", points: "number" }, { key: "id" })',
                );
            }
            return node.properties.map((p) => {
                const key = ts.isPropertyAssignment(p) ? this.staticName(p.name) : undefined;
                return ts.isPropertyAssignment(p) && key !== undefined
                    ? [key, p.initializer]
                    : this.fail(p, 'Tables must be written as name: value.');
            });
        };
        if (call.typeArguments || !title || call.arguments.length > 3) entries(undefined);

        const settings = new Map(entries(options));
        const index = settings.get('index');
        const table: TableDefinition = {
            name: plain(title),
            columns: entries(columns).map(([n, node]) => {
                const type = plain(node);
                const base = type.replace(/\?$/, '');
                if (!COLUMN_TYPES.has(base)) {
                    this.fail(node, 'Column types are "text", "number", "boolean" and "user".');
                }
                return {
                    name: n,
                    type: base as ColumnType,
                    ...(type.endsWith('?') ? { optional: true } : {}),
                };
            }),
            key: settings.has('key')
                ? plain(settings.get('key')!)
                : this.fail(options, 'A table needs a key: { key: "id" }.'),
            index: !index
                ? []
                : ts.isArrayLiteralExpression(index)
                  ? index.elements.map(plain)
                  : this.fail(index, 'The index must be a list: { index: ["points"] }.'),
        };
        const problem = tableProblem(table);
        if (problem) this.fail(call, problem);
        if (this.tables.some((t) => t.name.toLowerCase() === table.name.toLowerCase())) {
            this.fail(call, `The table "${table.name}" is defined twice.`);
        }
        if (this.tables.length >= LIMITS.tables) {
            this.fail(call, `A command can use at most ${LIMITS.tables} tables.`);
        }
        this.tableNames.set(name.text, this.tables.push(table) - 1);
    }

    private ifStatement(node: ts.IfStatement): Stmt {
        const branches: Array<{ c: Expr; b: Stmt[] }> = [];
        let otherwise: Stmt[] | undefined;
        let current: ts.Statement | undefined = node;
        while (current) {
            if (!ts.isIfStatement(current)) {
                otherwise = this.body(current);
                break;
            }
            branches.push({
                c: this.expr(current.expression),
                b: this.body(current.thenStatement),
            });
            current = current.elseStatement;
        }
        return { k: 'if', branches, ...(otherwise ? { otherwise } : {}), l: this.line(node) };
    }

    private body(node: ts.Statement): Stmt[] {
        return this.block(ts.isBlock(node) ? node.statements : [node]);
    }

    private expressionStatement(raw: ts.Expression): Stmt {
        const node = skipParentheses(raw);
        const l = this.line(node);

        if (ts.isBinaryExpression(node) && ASSIGN.has(node.operatorToken.kind)) {
            return {
                k: 'assign',
                t: this.target(node.left),
                op: ASSIGN.get(node.operatorToken.kind)!,
                e: this.expr(node.right),
                l,
            };
        }
        if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
            const { operator } = node;
            if (
                operator === ts.SyntaxKind.PlusPlusToken ||
                operator === ts.SyntaxKind.MinusMinusToken
            ) {
                return {
                    k: 'assign',
                    t: this.target(node.operand),
                    op: operator === ts.SyntaxKind.PlusPlusToken ? '+' : '-',
                    e: { k: 'lit', v: 1, l },
                    l,
                };
            }
        }
        return { k: 'expr', e: this.expr(node), l };
    }

    private target(raw: ts.Expression): AssignTarget {
        const node = skipParentheses(raw);
        const stored = this.storeRef(node);
        if (stored) return stored;
        if (ts.isIdentifier(node)) {
            if (this.isReserved(node.text)) {
                this.fail(node, `"${node.text}" is built in and cannot be changed.`);
            }
            return { k: 'var', n: node.text, l: this.line(node) };
        }
        return this.fail(
            node,
            'Only variables and saved data can be changed.',
            'Lists and objects cannot be changed with "=". Use .push() or make a new one.',
        );
    }

    // ----- Expressions -----

    private expr(node: ts.Expression): Expr {
        return this.nested(node, () => this.exprInner(node));
    }

    private exprInner(node: ts.Expression): Expr {
        const l = this.line(node);

        if (ts.isParenthesizedExpression(node)) return this.expr(node.expression);
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
            this.noteLinks(node.text);
            return { k: 'lit', v: node.text, l };
        }
        if (ts.isNumericLiteral(node)) return { k: 'lit', v: Number(node.text), l };
        if (node.kind === ts.SyntaxKind.TrueKeyword) return { k: 'lit', v: true, l };
        if (node.kind === ts.SyntaxKind.FalseKeyword) return { k: 'lit', v: false, l };
        if (ts.isRegularExpressionLiteral(node)) return this.regex(node);
        if (ts.isIdentifier(node)) return this.identifier(node);
        if (ts.isTemplateExpression(node)) {
            const parts: Array<string | Expr> = [node.head.text];
            this.noteLinks(node.head.text, true);
            for (const span of node.templateSpans) {
                this.noteLinks(span.literal.text, !ts.isTemplateTail(span.literal));
                parts.push(this.expr(span.expression), span.literal.text);
            }
            return { k: 'tpl', parts: parts.filter((p) => p !== ''), l };
        }
        if (ts.isArrayLiteralExpression(node)) {
            return { k: 'list', items: node.elements.map((e) => this.expr(e)), l };
        }
        if (ts.isObjectLiteralExpression(node)) return this.object(node);
        if (ts.isConditionalExpression(node)) {
            return {
                k: 'cond',
                c: this.expr(node.condition),
                a: this.expr(node.whenTrue),
                b: this.expr(node.whenFalse),
                l,
            };
        }
        if (ts.isAsExpression(node)) {
            this.checkType(node.type);
            return this.expr(node.expression);
        }
        if (ts.isBinaryExpression(node)) return this.binary(node);
        if (ts.isPrefixUnaryExpression(node)) {
            const op = { [ts.SyntaxKind.MinusToken]: '-', [ts.SyntaxKind.PlusToken]: '+' }[
                node.operator as number
            ];
            if (op) return { k: 'un', op, a: this.expr(node.operand), l };
            if (node.operator === ts.SyntaxKind.ExclamationToken) {
                return { k: 'un', op: '!', a: this.expr(node.operand), l };
            }
        }
        if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
            if (node.operator === ts.SyntaxKind.TildeToken) this.unsupported(node);
            this.fail(node, 'Use ++ and -- on a line of their own.');
        }
        if (ts.isPropertyAccessExpression(node)) return this.property(node);
        if (ts.isElementAccessExpression(node)) return this.element(node);
        if (ts.isCallExpression(node)) return this.call(node);
        if (ts.isArrowFunction(node)) {
            this.fail(
                node,
                'Arrow functions only work inside .map(), .filter(), .find(), .some(), .every() and .sort().',
            );
        }
        return this.unsupported(node);
    }

    private identifier(node: ts.Identifier): Expr {
        const name = node.text;
        const l = this.line(node);
        if (name === 'undefined') return { k: 'undef', l };
        this.checkKind(node, name);
        if (STORES.has(name)) {
            this.fail(node, `Use "${name}" with a key, such as ${name}.score.`);
        }
        if (BUILTIN_FUNCTIONS.has(name) || name === 'Math') {
            this.fail(node, `"${name}" can only be called, as in ${name}(...).`);
        }
        const imported = this.options.imports.get(name);
        if (this.functionNames.has(name) || imported?.kind === 'function') {
            this.fail(node, `"${name}" can only be called, as in ${name}(...).`);
        }
        if (this.tableNames.has(name)) {
            this.fail(node, `Use "${name}" with a method, such as ${name}.get(...).`);
        }
        if (imported?.kind === 'const') return { k: 'ext', m: imported.m, n: imported.n, l };
        return { k: 'var', n: name, l };
    }

    private regex(node: ts.RegularExpressionLiteral): Expr {
        const { value, flags } = splitRegex(node);
        if (/[^gimsu]/.test(flags)) {
            this.fail(node, 'Regexes can only use the flags g, i, m, s and u.');
        }
        try {
            new RegExp(value, flags);
        } catch (err: any) {
            this.fail(node, String(err.message));
        }
        return { k: 'regex', src: value, flags, l: this.line(node) };
    }

    private object(node: ts.ObjectLiteralExpression): Expr {
        const entries: Array<[string, Expr]> = [];
        for (const prop of node.properties) {
            if (ts.isShorthandPropertyAssignment(prop)) {
                entries.push([prop.name.text, this.identifier(prop.name)]);
                continue;
            }
            const name = ts.isPropertyAssignment(prop) ? this.staticName(prop.name) : undefined;
            if (!ts.isPropertyAssignment(prop) || name === undefined) {
                this.fail(prop, 'Objects can only contain name: value.');
            }
            entries.push([name, this.expr(prop.initializer)]);
        }
        return { k: 'obj', entries, l: this.line(node) };
    }

    private staticName(name: ts.PropertyName): string | undefined {
        return ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)
            ? name.text
            : undefined;
    }

    private binary(node: ts.BinaryExpression): Expr {
        const kind = node.operatorToken.kind;
        const l = this.line(node.operatorToken);

        const logic = LOGIC.get(kind);
        if (logic) {
            return { k: 'logic', op: logic, a: this.expr(node.left), b: this.expr(node.right), l };
        }
        const op = BINARY.get(kind);
        if (op) {
            const left = skipParentheses(node.left);
            if (op === '+' && ts.isStringLiteralLike(left)) this.noteLinks(left.text, true);
            return { k: 'bin', op, a: this.expr(node.left), b: this.expr(node.right), l };
        }

        if (kind === ts.SyntaxKind.EqualsEqualsToken) {
            this.fail(node, 'Use "===" to compare, not "==".');
        }
        if (kind === ts.SyntaxKind.ExclamationEqualsToken) {
            this.fail(node, 'Use "!==" to compare, not "!=".');
        }
        if (ASSIGN.has(kind)) {
            this.fail(
                node,
                'Values can only be assigned on a line of their own.',
                'Use "===" to compare.',
            );
        }
        return this.fail(node, `"${node.operatorToken.getText(this.file)}" is not supported.`);
    }

    /** Reads `store.key` and `store["key"]`. */
    private storeRef(node: ts.Expression): AssignTarget | undefined {
        if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) {
            return undefined;
        }
        const object = skipParentheses(node.expression);
        const scope = ts.isIdentifier(object) ? STORES.get(object.text) : undefined;
        if (!ts.isIdentifier(object) || !scope) return undefined;
        this.checkKind(object, object.text);

        let key: string;
        if (ts.isPropertyAccessExpression(node)) {
            key = node.name.text;
        } else {
            const arg = node.argumentExpression;
            if (!ts.isStringLiteral(arg)) {
                this.fail(arg, `Keys must be written out, as in ${object.text}["my-key"].`);
            }
            key = arg.text;
        }
        if (!key || key.length > 50 || key === '__proto__') {
            this.fail(node, 'Keys must have 1 to 50 characters.');
        }
        return { k: 'store', s: scope, key, l: this.line(node) };
    }

    private chainFlags(node: ts.PropertyAccessExpression | ts.ElementAccessExpression): {
        opt?: boolean;
        chain?: boolean;
    } {
        return {
            ...(node.questionDotToken ? { opt: true } : {}),
            ...(ts.isOptionalChain(node) ? { chain: true } : {}),
        };
    }

    private property(node: ts.PropertyAccessExpression): Expr {
        const stored = this.storeRef(node);
        if (stored) return stored;
        if (!ts.isIdentifier(node.name)) this.unsupported(node);
        return {
            k: 'prop',
            o: this.expr(node.expression),
            n: node.name.text,
            ...this.chainFlags(node),
            l: this.line(node.name),
        };
    }

    private element(node: ts.ElementAccessExpression): Expr {
        const stored = this.storeRef(node);
        if (stored) return stored;
        return {
            k: 'index',
            o: this.expr(node.expression),
            i: this.expr(node.argumentExpression),
            ...this.chainFlags(node),
            l: this.line(node.argumentExpression),
        };
    }

    private call(node: ts.CallExpression): Expr {
        const l = this.line(node);
        if (node.typeArguments) {
            this.fail(node, 'Types in <...> are not supported.', 'Put the type on the variable.');
        }
        if (node.questionDotToken) this.unsupported(node);
        const callee = node.expression;

        if (ts.isIdentifier(callee)) {
            const name = callee.text;
            if (name === 'command' || name === 'module' || name === 'endpoint') {
                this.fail(node, `${name}() can only be used once, at the start.`);
            }
            this.checkKind(callee, name);
            if (this.inArrow && NOT_IN_ARROWS.has(name)) {
                this.fail(node, `${name}() cannot be used inside an arrow function.`);
            }
            if (name === 'file') this.checkFile(node);
            if (name === 'askReaction') this.checkReactions(node);
            if (name === 'call') this.checkEndpointCall(node);
            if (name === 'table') {
                this.fail(
                    node,
                    'table() can only be used at the top level, as in: const scores = table(...);',
                );
            }
            const imported = this.options.imports.get(name);
            if (imported?.kind === 'function') {
                const args = node.arguments.map((a) => this.expr(a));
                return { k: 'fn', m: imported.m, n: imported.n, args, l };
            }
            if (this.functionNames.has(name)) {
                if (!this.functions.some((f) => f.n === name)) {
                    this.fail(
                        node,
                        `"${name}" is not defined yet. Functions can only call functions above them.`,
                    );
                }
                return { k: 'fn', n: name, args: node.arguments.map((a) => this.expr(a)), l };
            }
            return { k: 'call', fn: name, args: node.arguments.map((a) => this.expr(a)), l };
        }

        if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.name)) {
            const method = callee.name.text;
            const object = callee.expression;
            if (ts.isIdentifier(object) && object.text === 'Math') {
                const args = node.arguments.map((a) => this.expr(a));
                return { k: 'call', fn: `Math.${method}`, args, l };
            }
            const t = ts.isIdentifier(object) ? this.tableNames.get(object.text) : undefined;
            if (t !== undefined) {
                if (!TABLE_METHODS.has(method) || callee.questionDotToken) this.unsupported(node);
                return {
                    k: 'query',
                    t,
                    n: method,
                    args: node.arguments.map((a) => this.expr(a)),
                    l,
                };
            }
            const o = this.expr(object);
            const args = node.arguments.map((a) =>
                ts.isArrowFunction(a) && ARROW_METHODS.has(method) ? this.arrow(a) : this.expr(a),
            );
            return {
                k: 'method',
                o,
                n: method,
                args,
                ...this.chainFlags(callee),
                l: this.line(callee.name),
            };
        }
        return this.unsupported(node);
    }

    private checkFile(node: ts.CallExpression): void {
        const arg = node.arguments[0];
        if (!arg) return;
        const { files } = this.options;
        const attached = files.length
            ? `Attached: ${files.map((f, i) => `${i + 1} = ${f}`).join(', ')}.`
            : 'Attach files to the message that creates the command.';
        if (ts.isNumericLiteral(arg)) {
            const n = Number(arg.text);
            if (!Number.isInteger(n) || n < 1 || n > files.length) {
                this.fail(node, `There is no attached file number ${arg.text}.`, attached);
            }
        } else if (ts.isStringLiteral(arg) && !files.includes(arg.text)) {
            this.fail(node, `There is no attached file named "${arg.text}".`, attached);
        }
    }

    private checkReactions(node: ts.CallExpression): void {
        const list = node.arguments[1];
        if (!list) return;
        if (!ts.isArrayLiteralExpression(list) || !list.elements.every(ts.isStringLiteral)) {
            this.fail(list, 'The emojis must be written out, as in ["✅", "❌"].');
        }
        const emojis = list.elements.map((e) => (e as ts.StringLiteral).text);
        if (emojis.length < 1 || emojis.length > LIMITS.reactions) {
            this.fail(list, `askReaction() needs 1 to ${LIMITS.reactions} emojis.`);
        }
        const wrong = emojis.find((e) => !isEmoji(e));
        if (wrong !== undefined) {
            this.fail(
                list,
                `"${wrong.slice(0, 40)}" is not an emoji.`,
                'Write one emoji per text. Emojis of this server look like <:name:123456789012345678>.',
            );
        }
        if (new Set(emojis.map(emojiKey)).size !== emojis.length) {
            this.fail(list, 'Every emoji can only be used once.');
        }
    }

    private checkEndpointCall(node: ts.CallExpression): void {
        const name = node.arguments[0];
        if (!name || !ts.isStringLiteral(name)) {
            this.fail(
                node,
                'The name of the endpoint must be written out, as in call("xp", { ... }).',
            );
        }
        if (!this.options.endpoints.has(name.text)) {
            this.fail(name, `There is no endpoint named "${name.text.slice(0, 50)}".`);
        }
        this.calls.add(name.text);
    }

    /** Remembers the sites of links in a text. `continues` means that a calculated part comes after it. */
    private noteLinks(text: string, continues = false): void {
        for (const [, site] of text.matchAll(/https?:\/\/([^\s/?#"'`<>()[\]]*)/gi)) {
            if (site) this.links.add(site.toLowerCase().slice(0, 100));
        }
        if (continues && /https?:\/\/\S*$/i.test(text)) this.builtLinks = true;
    }

    private arrow(node: ts.ArrowFunction): ArrowExpr {
        if (node.modifiers?.length || node.typeParameters) this.unsupported(node);
        const params = node.parameters.map((p) => {
            if (!ts.isIdentifier(p.name) || p.dotDotDotToken || p.initializer || p.questionToken) {
                this.fail(p, 'Arrow functions can only have plain names as parameters.');
            }
            this.checkNewName(p.name);
            if (p.type) this.checkType(p.type);
            return p.name.text;
        });
        if (node.type) this.checkType(node.type);
        if (ts.isBlock(node.body)) {
            this.fail(
                node.body,
                'Arrow functions can only have a single value after "=>".',
                'Write (w) => w.trim(), without { } and return.',
            );
        }
        const outer = this.inArrow;
        this.inArrow = true;
        const body = this.expr(node.body);
        this.inArrow = outer;
        return { k: 'arrow', params, body, l: this.line(node) };
    }

    // ----- Names and types -----

    private isReserved(name: string): boolean {
        return (
            BUILTIN_VALUES.has(name) ||
            BUILTIN_FUNCTIONS.has(name) ||
            STORES.has(name) ||
            name === 'Math' ||
            name === 'undefined'
        );
    }

    private checkBuiltIn(name: ts.Identifier): void {
        if (this.isReserved(name.text)) {
            this.fail(name, `"${name.text}" is built in. Choose another name.`);
        }
    }

    private checkNewName(name: ts.Identifier): void {
        this.checkBuiltIn(name);
        const { text } = name;
        // These are not variables at runtime, so a variable must never hide them
        if (
            this.options.imports.has(text) ||
            this.functionNames.has(text) ||
            this.tableNames.has(text)
        ) {
            this.fail(name, `"${text}" is already used. Choose another name.`);
        }
    }

    private checkKind(node: ts.Node, name: string): void {
        const { kind } = this.options;
        const kinds = ONLY_IN.get(name);
        if (kinds && !kinds.includes(kind)) {
            this.fail(node, `"${name}" cannot be used in ${KIND_NAMES[kind]}.`, KIND_HINTS[kind]);
        }
    }

    private typeDeclaration(node: ts.TypeAliasDeclaration | ts.InterfaceDeclaration): void {
        if (node.typeParameters) this.fail(node, 'Types with <...> are not supported.');
        const { text } = node.name;
        if (ts.isTypeAliasDeclaration(node)) {
            this.checkType(node.type);
            return;
        }
        if (node.heritageClauses) this.fail(node, '"extends" is not supported.');
        if (DECLARED_NAMES.has(text) && !OPEN_INTERFACES.get(text)?.includes(this.options.kind)) {
            this.fail(node.name, `"${text}" is built in. Choose another name.`);
        }
        this.checkMembers(node.members);
    }

    private checkMembers(members: readonly ts.TypeElement[]): void {
        for (const m of members) {
            if (!ts.isPropertySignature(m) || !m.type || !this.staticName(m.name)) {
                this.fail(m, 'Object types can only contain name: type.');
            }
            this.checkType(m.type);
        }
    }

    private checkType(node: ts.TypeNode): void {
        this.nested(node, () => this.checkTypeInner(node));
    }

    private checkTypeInner(node: ts.TypeNode): void {
        switch (node.kind) {
            case ts.SyntaxKind.StringKeyword:
            case ts.SyntaxKind.NumberKeyword:
            case ts.SyntaxKind.BooleanKeyword:
            case ts.SyntaxKind.UndefinedKeyword:
            case ts.SyntaxKind.AnyKeyword:
            case ts.SyntaxKind.UnknownKeyword:
                return;
        }
        if (ts.isLiteralTypeNode(node)) {
            if (node.literal.kind !== ts.SyntaxKind.NullKeyword) return;
            this.unsupported(node.literal);
        }
        if (ts.isUnionTypeNode(node)) return node.types.forEach((t) => this.checkType(t));
        if (ts.isArrayTypeNode(node)) return this.checkType(node.elementType);
        if (ts.isParenthesizedTypeNode(node)) return this.checkType(node.type);
        if (ts.isTypeOperatorNode(node) && node.operator === ts.SyntaxKind.ReadonlyKeyword) {
            return this.checkType(node.type);
        }
        if (ts.isTypeLiteralNode(node)) return this.checkMembers(node.members);
        if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
            const name = node.typeName.text;
            if (name === 'Record' && node.typeArguments?.length === 2) {
                return node.typeArguments.forEach((t) => this.checkType(t));
            }
            if (!node.typeArguments) {
                // Unknown names are left to the type checker, which can suggest a similar one
                const internal = DECLARED_NAMES.has(name) && !BUILTIN_TYPES.has(name);
                if (this.declaredTypes.has(name) || !internal) {
                    if (name !== 'const') return;
                }
            }
            if (name === 'Array') {
                this.fail(node, 'Array<...> is not supported.', 'Write string[] instead.');
            }
        }
        const text = node.getText(this.file).split('\n')[0].slice(0, 40);
        this.fail(node, `This kind of type is not supported: ${text}`);
    }
}

const FUNCTION_HINT = 'For example: function double(value: number): number { return value * 2; }';

/** Types that exist in the declarations */
export const DECLARED_NAMES = new Set([
    'Object',
    'Function',
    'CallableFunction',
    'NewableFunction',
    'IArguments',
    'Boolean',
    'Number',
    'RegExp',
    'String',
    'ReadonlyArray',
    'Array',
    'Record',
    'FileRef',
    'Embed',
    'Part',
    'CommandSettings',
    'EmbedOptions',
    'Store',
    'MyStore',
    'Caller',
    'LibrarySettings',
    'EndpointSettings',
    'Request',
    'Response',
    'TableColumnType',
    'TableColumns',
    'TableWithout',
    'TableValue',
    'TableOptional',
    'TableRow',
    'TableCondition',
    'TableWhere',
    'TableNumbers',
    'TableKey',
    'Table',
    'EndpointList',
]);

function skipParentheses(node: ts.Expression): ts.Expression {
    let current = node;
    while (ts.isParenthesizedExpression(current)) current = current.expression;
    return current;
}

export function splitRegex(node: ts.RegularExpressionLiteral): { value: string; flags: string } {
    const end = node.text.lastIndexOf('/');
    return { value: node.text.slice(1, end), flags: node.text.slice(end + 1) };
}
