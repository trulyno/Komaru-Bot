import ts from 'typescript';
import { CompileLibrary, LIMITS, ModuleExport, ModuleRef } from './program';
import { STD_NAMES, stdExports } from './std';

type Report = (node: ts.Node, message: string, hint?: string) => void;

export interface ImportedName {
    /** Place in `modules` */
    m: number;
    n: string;
    kind: ModuleExport['kind'];
    node: ts.Identifier;
}

export interface Imports {
    /** The source without its imports. Every other character stays at the same place. */
    source: string;
    modules: ModuleRef[];
    names: Map<string, ImportedName>;
    /** Describes the imported names to the type checker */
    declarations: string;
}

const refKey = (ref: ModuleRef) => `${ref.name}@${ref.version ?? ''}`;

/**
 * Reads the imports and takes them out of the source. TypeScript would otherwise treat the file as a module,
 * where `interface Store` no longer adds to the built-in one.
 */
export function readImports(file: ts.SourceFile, library: CompileLibrary, report: Report): Imports {
    const modules: ModuleRef[] = [];
    const names = new Map<string, ImportedName>();
    const declarations: string[] = [];
    const used = new Set<string>();
    let { text: source } = file;

    const readModule = (node: ts.ImportDeclaration) => {
        const specifier = node.moduleSpecifier as ts.StringLiteral;
        const name = specifier.text;
        const std = stdExports(name);
        const own = library.modules.find((m) => m.name === name);
        const exports = std ?? own?.exports;
        if (!exports) {
            const hint = name.startsWith('std')
                ? `The standard modules are ${STD_NAMES.join(', ')}.`
                : undefined;
            report(specifier, `There is no module named "${name.slice(0, 50)}".`, hint);
            return;
        }

        const clause = node.importClause;
        const bindings = clause?.namedBindings;
        if (
            !clause ||
            clause.name ||
            node.attributes ||
            !bindings ||
            !ts.isNamedImports(bindings)
        ) {
            report(
                node,
                'Imports must name what they need.',
                `Write: import { ${exports[0]?.n ?? 'name'} } from "${name}";`,
            );
            return;
        }
        let m = modules.findIndex((ref) => ref.name === name);
        if (m === -1) {
            m = modules.push(std ? { name } : { name, version: own!.version }) - 1;
            if (own && !std) [refKey(own), ...own.depends].forEach((key) => used.add(key));
        }

        for (const element of bindings.elements) {
            const wanted = (element.propertyName ?? element.name).text;
            const local = element.name.text;
            const found = exports.find((e) => e.n === wanted);
            if (!found) {
                report(element, `The module "${name}" has no "${wanted}".`, offer(exports));
                continue;
            }
            if (names.has(local)) {
                report(element, `"${local}" is imported twice.`, `Write: ${wanted} as otherName`);
                continue;
            }
            names.set(local, { m, n: wanted, kind: found.kind, node: element.name });
            declarations.push(
                {
                    function: `declare function ${local}${found.type};`,
                    const: `declare const ${local}: ${found.type};`,
                    type: `type ${local} = ${found.type};`,
                }[found.kind],
            );
        }
    };

    let codeStarted = false;
    for (const statement of file.statements) {
        if (!ts.isImportDeclaration(statement)) {
            codeStarted = true;
            continue;
        }
        if (codeStarted) report(statement, 'Imports must be at the start.');
        else readModule(statement);
        const start = statement.getStart(file);
        const blank = source.slice(start, statement.end).replace(/[^\n]/g, ' ');
        source = source.slice(0, start) + blank + source.slice(statement.end);
    }
    if (used.size > LIMITS.modules) {
        report(
            file.statements[0],
            `At most ${LIMITS.modules} modules can be used, counting the ones that modules import.`,
        );
    }
    return { source, modules, names, declarations: declarations.join('\n') };
}

function offer(exports: ModuleExport[]): string {
    const all = exports.map((e) => e.n).join(', ');
    return `It has: ${all.length > 150 ? `${all.slice(0, 150)}...` : all}`;
}
