import ts from 'typescript';
import { DECLARATIONS, EXTENSION_DECLARATIONS } from './declarations';
import { Imports, readImports } from './imports';
import { ExportedNode, LowerResult, lowerSource, splitRegex } from './lower';
import {
    CompiledSettings,
    CompileError,
    CompileLibrary,
    CompileOutput,
    CompileRequest,
    CompileResult,
    EndpointInfo,
    LIMITS,
    ModuleExport,
    Needs,
    RegexSource,
    SourceKind,
    TriggerInput,
} from './program';
import { Schema, schemaToType } from './schema';
import { SchemaError, schemaOf } from './schemaReader';
import { quickBodyToTemplate } from './source';

const OPTIONS: ts.CompilerOptions = {
    noLib: true,
    strict: true,
    noEmit: true,
    types: [],
    target: ts.ScriptTarget.ES2022,
};
const SOURCE_NAME = 'command.ts';
const DECLARATIONS_NAME = 'declarations.d.ts';
const EXTENSIONS_NAME = 'extensions.d.ts';
const IMPORTS_NAME = 'imports.d.ts';
const readDeclarations = (name: string, text: string) =>
    ts.createSourceFile(name, text, OPTIONS.target!, true);
const declarations = readDeclarations(DECLARATIONS_NAME, DECLARATIONS);
const extensions = readDeclarations(EXTENSIONS_NAME, EXTENSION_DECLARATIONS);

const NAME_FORBIDDEN = /[/\\:*?"<>|\p{Cc}]/u;

export function compile(request: CompileRequest): CompileResult {
    try {
        if (request.kind === 'quick') return compileQuick(request.body, request.files);
        const source = request.kind === 'edit' ? editSource(request) : request.source;
        const library = request.library ?? { modules: [], endpoints: [] };
        return compileSource(source, request.files, library);
    } catch (err) {
        if (err instanceof EditError) {
            return { ok: false, errors: [{ line: 1, message: err.message }] };
        }
        if (err instanceof RangeError) {
            return { ok: false, errors: [{ line: 1, message: 'This code is nested too deeply.' }] };
        }
        throw err;
    }
}

function compileQuick(body: string, files: string[]): CompileResult {
    const template = quickBodyToTemplate(body);
    if (!template.ok) {
        return { ok: false, errors: [{ line: template.line, message: template.message }] };
    }
    const parts = files.map((_, i) => `file(${i + 1})`);
    if (body) parts.unshift(`\`${template.template}\``);

    const checked = check(`reply(${parts.join(', ')});`, 'quick', files);
    if (!checked.ok) return checked;
    if (checked.lowered.program.length !== 1) {
        return { ok: false, errors: [{ line: 1, message: 'A "${...}" contains invalid code.' }] };
    }
    return {
        ok: true,
        kind: 'quick',
        program: checked.lowered.program,
        needs: readNeeds(checked),
        source: body,
        // The caller knows the trigger, which is not part of the code
        settings: {
            trigger: { ...NO_TRIGGER },
            aliases: [],
            regexAliases: [],
            coauthors: [],
            enabled: true,
        },
    };
}

/** Finds out from the first call which kind of command the code is. */
function kindOf(file: ts.SourceFile): SourceKind {
    const first = file.statements.find((s) => !ts.isImportDeclaration(s));
    const call = first && ts.isExpressionStatement(first) ? first.expression : undefined;
    const callee = call && ts.isCallExpression(call) ? call.expression : undefined;
    const name = callee && ts.isIdentifier(callee) ? callee.text : undefined;
    return name === 'module' || name === 'endpoint' ? name : 'command';
}

function compileSource(source: string, files: string[], library: CompileLibrary): CompileResult {
    const kind = kindOf(parse(source));
    const checked = check(source, kind, files, library);
    if (!checked.ok) return checked;
    const { file, lowered, checker } = checked;

    const errors: CompileError[] = [];
    const report: Fail = (node, message, hint) =>
        errors.push({ line: lineOf(file, node), message, hint });
    const settings = readSettings(lowered.settings!, kind, report);
    const needs = readNeeds(checked, readText(lowered.settings!, 'database'));
    if (needs.tables.length && !needs.database) {
        report(
            lowered.settings!,
            'Tables need a database.',
            `Add it to the settings: ${kind}({ ..., database: "name" })`,
        );
    }

    const output: CompileOutput = {
        ok: true,
        kind,
        settings,
        program: lowered.program,
        needs,
        source,
    };
    if (kind === 'module') {
        const exports = readExports(checker, lowered.exports, report);
        if (!errors.length && !exports.length) {
            report(lowered.settings!, 'A module needs at least one "export".');
        }
        output.module = { functions: lowered.functions, exports };
    }
    if (kind === 'endpoint') {
        output.endpoint = readEndpoint(checked, lowered.settings!, report);
    }
    return errors.length ? { ok: false, errors: onePerLine(errors) } : output;
}

function readNeeds({ lowered, imports }: CheckedSource, database?: string): Needs {
    return {
        modules: imports.modules,
        calls: lowered.calls,
        ...(database ? { database } : {}),
        tables: lowered.tables,
        links: lowered.links,
        ...(lowered.builtLinks ? { builtLinks: true } : {}),
    };
}

/** Writes out the types of everything that a module exports, so that they no longer depend on its code. */
function readExports(
    checker: ts.TypeChecker,
    exported: Array<{ n: string; node: ExportedNode }>,
    report: Fail,
): ModuleExport[] {
    const type = (t: ts.Type) => schemaToType(schemaOf(checker, t));
    return exported.flatMap(({ n, node }): ModuleExport[] => {
        try {
            if (ts.isFunctionDeclaration(node)) {
                const signature = checker.getSignatureFromDeclaration(node)!;
                const params = signature.parameters.map((p, i) => {
                    const { questionToken, initializer } = node.parameters[i];
                    const optional = questionToken || initializer ? '?' : '';
                    return `${p.name}${optional}: ${type(checker.getTypeOfSymbol(p))}`;
                });
                const result = type(signature.getReturnType());
                return [{ n, kind: 'function', type: `(${params.join(', ')}): ${result}` }];
            }
            if (ts.isVariableDeclaration(node)) {
                return [{ n, kind: 'const', type: type(checker.getTypeAtLocation(node.name)) }];
            }
            return [{ n, kind: 'type', type: type(checker.getTypeAtLocation(node.name)) }];
        } catch (err) {
            if (!(err instanceof SchemaError)) throw err;
            report(node.name ?? node, `"${n}" cannot be exported: ${err.message}`);
            return [];
        }
    });
}

function readEndpoint(
    { file, checker }: CheckedSource,
    settings: ts.ObjectLiteralExpression,
    report: Fail,
): EndpointInfo {
    const read = (name: string): Schema | undefined => {
        const node = file.statements.find(
            (s): s is ts.InterfaceDeclaration =>
                ts.isInterfaceDeclaration(s) && s.name.text === name,
        );
        if (!node) return undefined;
        try {
            return schemaOf(checker, checker.getTypeAtLocation(node.name), true);
        } catch (err) {
            if (!(err instanceof SchemaError)) throw err;
            report(node.name, `"${name}" cannot be used by an endpoint: ${err.message}`);
            return EMPTY;
        }
    };
    const response = read('Response');
    if (!response) {
        report(
            settings,
            'An endpoint must say what it answers with.',
            'For example: interface Response { points: number; }',
        );
    }
    return {
        onlyMe: readFlag(settings, 'onlyMe') ?? false,
        request: read('Request') ?? EMPTY,
        response: response ?? EMPTY,
    };
}

const EMPTY: Schema = { t: 'object', props: [] };
const NO_TRIGGER = { type: 'string', value: '', scope: 'everyone' } as const;

function lineOf(file: ts.SourceFile, node: ts.Node): number {
    return file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
}

function parse(source: string): ts.SourceFile {
    const file = ts.createSourceFile(SOURCE_NAME, source, OPTIONS.target!, true);
    // Comments must not be able to load files or turn checks off
    Object.assign(file, {
        referencedFiles: [],
        typeReferenceDirectives: [],
        libReferenceDirectives: [],
        commentDirectives: undefined,
        checkJsDirective: undefined,
    });
    return file;
}

function createProgram(file: ts.SourceFile, imported: string): ts.Program {
    const files: Record<string, ts.SourceFile> = {
        [SOURCE_NAME]: file,
        [DECLARATIONS_NAME]: declarations,
        [EXTENSIONS_NAME]: extensions,
        [IMPORTS_NAME]: readDeclarations(IMPORTS_NAME, imported),
    };
    return ts.createProgram(Object.keys(files), OPTIONS, {
        getSourceFile: (name) => files[name],
        fileExists: (name) => name in files,
        readFile: () => undefined,
        writeFile: () => undefined,
        getDefaultLibFileName: () => DECLARATIONS_NAME,
        getCurrentDirectory: () => '',
        getCanonicalFileName: (name) => name,
        useCaseSensitiveFileNames: () => true,
        getNewLine: () => '\n',
    });
}

interface CheckedSource {
    ok: true;
    file: ts.SourceFile;
    lowered: LowerResult;
    imports: Imports;
    checker: ts.TypeChecker;
}
type Checked = CheckedSource | { ok: false; errors: CompileError[] };

function check(
    source: string,
    kind: SourceKind,
    files: string[],
    library: CompileLibrary = { modules: [], endpoints: [] },
): Checked {
    if (Buffer.byteLength(source, 'utf-8') > LIMITS.sourceBytes) {
        const kb = LIMITS.sourceBytes / 1024;
        return { ok: false, errors: [{ line: 1, message: `Commands can be ${kb} KB at most.` }] };
    }

    const original = parse(source);
    const parseErrors = createProgram(original, '').getSyntacticDiagnostics(original);
    if (parseErrors.length) {
        return { ok: false, errors: describe(original, parseErrors) };
    }

    const errors: CompileError[] = [];
    const report: Fail = (node, message, hint) =>
        errors.push({ line: lineOf(original, node), message, hint });
    const imports = readImports(original, library, report);
    const endpoints = library.endpoints.map(
        (e) => `${JSON.stringify(e.name)}: { request: ${e.request}; response: ${e.response} };`,
    );
    const file = parse(imports.source);
    const program = createProgram(
        file,
        `${imports.declarations}\ninterface EndpointList { ${endpoints.join('\n')} }`,
    );

    // The type checker must only ever see syntax that passed this step
    const options = {
        kind,
        files,
        imports: imports.names,
        endpoints: new Set(library.endpoints.map((e) => e.name)),
    };
    // Imported names belong to the original file, where every line is at the same place
    const lowered = lowerSource(file, options, (node, message, hint) =>
        errors.push({ line: lineOf(node.getSourceFile() ?? file, node), message, hint }),
    );
    if (errors.length) return { ok: false, errors: onePerLine(errors) };

    const typeErrors = program.getSemanticDiagnostics(file);
    if (typeErrors.length) return { ok: false, errors: describe(file, typeErrors) };
    return { ok: true, file, lowered, imports, checker: program.getTypeChecker() };
}

// -------------------------------------------------------------
// Error messages
// -------------------------------------------------------------

const OLD_SYNTAX: Array<[RegExp, string]> = [
    [/^\s*(?:you\s+)?(say|reply|whisper)\s+(?!\()/i, '$1("...")'],
    [/^\s*(?:you\s+)?send\s/i, 'say(file(1))'],
    [/^\s*(?:you\s+)?embed\s*\{/i, 'say(embed({ ... }))'],
    [/^\s*(?:you\s+)?ask\s*\{/i, 'const answer = ask("...")'],
    [/^\s*when\s+(?:I|someone)\s+says?\s/i, 'command({ trigger: "..." })'],
    [/^\s*ponder\b/i, 'if (...) { ... }'],
    [/^\s*otherwise\b/i, 'else { ... }'],
    [/^\s*memorize\b/i, 'const name = ...'],
    [/^\s*scratch\s+pole\b/i, 'input.split(" ")'],
    [/^\s*(?:you\s+)?hide\b/i, 'store.name = ...'],
    [/^\s*meta\s/i, 'a setting in command({ ... })'],
];

function describe(file: ts.SourceFile, diagnostics: readonly ts.Diagnostic[]): CompileError[] {
    const lines = file.text.split('\n');
    return onePerLine(
        diagnostics.map((d) => {
            const line = file.getLineAndCharacterOfPosition(d.start ?? 0).line + 1;
            // Long explanations are cut to the one part that is useful in a chat message
            const parts = ts.flattenDiagnosticMessageText(d.messageText, '\n').split('\n');
            const full = parts.find((p) => /^\s*Property .* is missing/.test(p)) ?? parts[0];
            const message = full
                .trim()
                .replace(/^(Cannot find name '[^']*'\.) Do you need.*$/, '$1');
            return { line, message, hint: hintFor(d.code, message, lines[line - 1] ?? '') };
        }),
    );
}

function hintFor(code: number, message: string, text: string): string | undefined {
    if (/[\u201c\u201d\u201e\u2018\u2019]/.test(text) && code < 2000) {
        return 'Use straight quotes (" or \'). Phones often insert curly ones.';
    }
    if (code < 2000 || code === 2304) {
        const old = OLD_SYNTAX.find(([pattern]) => pattern.test(text));
        if (old) {
            const word = old[0].exec(text)?.[1]?.toLowerCase() ?? '';
            return `This looks like the old syntax. Now: ${old[1].replace('$1', word)}`;
        }
    }
    if (/type 'string' is not assignable to type 'number'/i.test(message)) {
        return /\bask\s*\(/.test(text)
            ? 'ask() returns text. Use Number(ask(...)) to get a number.'
            : 'Use Number(...) to turn text into a number.';
    }
    if (/Operator .* cannot be applied to types .*(string.*number|number.*string)/.test(message)) {
        return 'Use Number(...) to turn text into a number.';
    }
    if (code === 2362 || code === 2363) return 'Use Number(...) to turn text into a number.';
    return undefined;
}

function onePerLine(errors: CompileError[]): CompileError[] {
    const seen = new Set<number>();
    return errors
        .filter((e) => !seen.has(e.line) && seen.add(e.line))
        .sort((a, b) => a.line - b.line);
}

// -------------------------------------------------------------
// Settings
// -------------------------------------------------------------

type Fail = (node: ts.Node, message: string, hint?: string) => void;

export function commandNameProblem(name: string): string | undefined {
    if (name.length < 1 || name.length > 50) return 'Names must have 1 to 50 characters.';
    if (name.startsWith('.') || name !== name.trim()) {
        return 'Names cannot start with a dot, or start or end with a space.';
    }
    if (NAME_FORBIDDEN.test(name)) return 'Names cannot contain / \\ : * ? " < > |';
    return undefined;
}

// Types were checked already, so these only read the values
function settingsOf(object: ts.ObjectLiteralExpression): Map<string, ts.Expression> {
    const props = new Map<string, ts.Expression>();
    for (const p of object.properties) {
        if (ts.isPropertyAssignment(p)) props.set((p.name as ts.Identifier).text, p.initializer);
    }
    return props;
}

function readText(object: ts.ObjectLiteralExpression, key: string): string | undefined {
    const node = settingsOf(object).get(key);
    return node && ts.isStringLiteralLike(node) ? node.text.trim() : undefined;
}

function readFlag(object: ts.ObjectLiteralExpression, key: string): boolean | undefined {
    const kind = settingsOf(object).get(key)?.kind;
    return kind === undefined ? undefined : kind === ts.SyntaxKind.TrueKeyword;
}

function readSettings(
    object: ts.ObjectLiteralExpression,
    kind: SourceKind,
    fail: Fail,
): CompiledSettings {
    const props = settingsOf(object);
    const text = (key: string) => readText(object, key);
    const flag = (key: string) => readFlag(object, key);
    const items = (key: string) => {
        const node = props.get(key);
        return node && ts.isArrayLiteralExpression(node) ? [...node.elements] : undefined;
    };
    const texts = (key: string, mention: RegExp) =>
        items(key)
            ?.map((n) => (n as ts.StringLiteral).text.trim().replace(mention, '$1'))
            .filter((v) => v.length > 0);

    const triggerNode = props.get('trigger');
    // Only commands have a trigger, and the type checker makes sure that they do
    const trigger = kind === 'command' ? readTrigger(triggerNode!, fail) : NO_TRIGGER;

    const name = text('name');
    const nameProblem = name === undefined ? undefined : commandNameProblem(name);
    if (nameProblem) fail(props.get('name')!, nameProblem);

    const aliases: string[] = [];
    const regexAliases: RegexSource[] = [];
    for (const node of items('aliases') ?? []) {
        const { type, ...alias } = readTrigger(node, fail);
        if (type === 'regex') regexAliases.push(alias);
        else aliases.push(alias.value);
    }

    const coauthors = texts('coauthors', /^<@!?(\d+)>$/) ?? [];
    if (coauthors.some((id) => !/^\d+$/.test(id))) {
        fail(
            props.get('coauthors')!,
            'Coauthors must be user IDs.',
            'In Discord, turn on developer mode, right-click the user and copy their ID.',
        );
    }

    const cooldownNode = props.get('cooldown');
    const cooldown = cooldownNode ? Number((cooldownNode as ts.NumericLiteral).text) : undefined;
    if (cooldownNode && !(cooldown! >= LIMITS.minCooldown)) {
        fail(cooldownNode, `The cooldown must be at least ${LIMITS.minCooldown} seconds.`);
    }

    return {
        trigger: {
            ...trigger,
            scope: kind === 'command' && flag('onlyMe') ? 'author' : 'everyone',
        },
        name,
        description: text('description'),
        category: text('category'),
        aliases,
        regexAliases,
        coauthors,
        cooldown,
        roles: texts('roles', /^<@&?(\d+)>$/),
        channels: texts('channels', /^<#(\d+)>$/),
        enabled: flag('enabled') ?? true,
    };
}

function readTrigger(
    node: ts.Expression,
    fail: Fail,
): { type: 'string' | 'regex'; value: string; flags?: string } {
    if (ts.isRegularExpressionLiteral(node)) {
        const { value, flags } = splitRegex(node);
        if (/[^imsu]/.test(flags)) fail(node, 'Triggers can only use the flags i, m, s and u.');
        else {
            try {
                new RegExp(value, flags);
            } catch (err: any) {
                fail(node, String(err.message));
            }
        }
        const extra = flags.replace('i', '');
        return { type: 'regex', value, ...(extra ? { flags: extra } : {}) };
    }
    const value = ts.isStringLiteralLike(node) ? node.text.trim() : '';
    if (!value) fail(node, 'A trigger cannot be empty.');
    return { type: 'string', value };
}

// -------------------------------------------------------------
// Editing existing source
// -------------------------------------------------------------

class EditError extends Error {}

function triggerLiteral(input: TriggerInput): string {
    if (input.type === 'string') return JSON.stringify(input.value);
    try {
        // `source` escapes slashes, so the value cannot end the literal early
        return `/${new RegExp(input.value).source}/`;
    } catch (err: any) {
        throw new EditError(String(err.message));
    }
}

/** Replaces only the text of one setting, so comments and formatting stay as they are. */
function editSource(request: Extract<CompileRequest, { kind: 'edit' }>): string {
    const { source, setTrigger, addAlias } = request;
    const file = parse(source);
    const statement = file.statements.find((s) => !ts.isImportDeclaration(s));
    const call =
        statement &&
        ts.isExpressionStatement(statement) &&
        ts.isCallExpression(statement.expression)
            ? statement.expression
            : undefined;
    const settings = call?.arguments[0];
    if (!settings || !ts.isObjectLiteralExpression(settings)) {
        throw new EditError('The settings of this command could not be read.');
    }
    const find = (key: string) =>
        settings.properties.find(
            (p): p is ts.PropertyAssignment =>
                ts.isPropertyAssignment(p) && (p.name as ts.Identifier).text === key,
        );
    const trigger = find('trigger');
    if (!setTrigger && !addAlias) return source;
    if (!trigger) throw new EditError('Only commands have a trigger, not modules or endpoints.');
    const splice = (start: number, end: number, text: string) =>
        source.slice(0, start) + text + source.slice(end);

    if (setTrigger) {
        const { initializer } = trigger;
        return splice(initializer.getStart(file), initializer.end, triggerLiteral(setTrigger));
    }
    if (!addAlias) return source;

    const literal = triggerLiteral(addAlias);
    const aliases = find('aliases')?.initializer;
    if (aliases && ts.isArrayLiteralExpression(aliases)) {
        const last = aliases.elements.at(-1);
        return last
            ? splice(last.end, last.end, `, ${literal}`)
            : splice(aliases.getStart(file), aliases.end, `[${literal}]`);
    }
    const start = trigger.getStart(file);
    const lineStart = source.lastIndexOf('\n', start - 1) + 1;
    const before = source.slice(lineStart, start);
    const separator = lineStart > 0 && !before.trim() ? `,\n${before}` : ', ';
    return splice(trigger.end, trigger.end, `${separator}aliases: [${literal}]`);
}
