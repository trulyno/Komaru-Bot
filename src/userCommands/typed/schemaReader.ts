import ts from 'typescript';
import { LIMITS } from './program';
import { Schema } from './schema';

export class SchemaError extends Error {}

const SIMPLE: Array<
    [ts.TypeFlags, Exclude<Schema['t'], 'literal' | 'list' | 'record' | 'object' | 'union'>]
> = [
    [ts.TypeFlags.Any, 'any'],
    [ts.TypeFlags.Unknown, 'unknown'],
    [ts.TypeFlags.String, 'text'],
    [ts.TypeFlags.Number, 'number'],
    [ts.TypeFlags.Boolean, 'boolean'],
    [ts.TypeFlags.Undefined, 'missing'],
];
const MAX_PARTS = 500;

/**
 * Writes out a type as plain data. With `dataOnly`, values of the type can also be checked at runtime, which
 * rules out `any`, files and embeds.
 */
export function schemaOf(checker: ts.TypeChecker, root: ts.Type, dataOnly = false): Schema {
    let parts = 0;

    const read = (type: ts.Type, outer: ts.Type[]): Schema => {
        if (outer.includes(type)) throw new SchemaError('a type cannot contain itself.');
        if (outer.length > 20 || ++parts > MAX_PARTS) {
            throw new SchemaError('its type is too complex.');
        }
        const inner = (t: ts.Type) => read(t, [...outer, type]);

        for (const [flag, t] of SIMPLE) {
            if (!(type.flags & flag)) continue;
            if (dataOnly && (t === 'any' || t === 'unknown')) {
                throw new SchemaError(`"${t}" cannot be checked. Write the exact type.`);
            }
            return { t };
        }
        if (type.isStringLiteral() || type.isNumberLiteral()) {
            return { t: 'literal', v: type.value };
        }
        if (type.flags & ts.TypeFlags.BooleanLiteral) {
            return { t: 'literal', v: checker.typeToString(type) === 'true' };
        }
        if (type.isUnion()) return { t: 'union', of: type.types.map(inner) };
        if (type.flags & ts.TypeFlags.Object) return readObject(type, inner);
        throw new SchemaError(`this type is not supported: ${checker.typeToString(type)}`);
    };

    const readObject = (type: ts.Type, inner: (t: ts.Type) => Schema): Schema => {
        const { symbol } = type;
        if (checker.isArrayType(type)) {
            const of = inner(checker.getTypeArguments(type as ts.TypeReference)[0]);
            return {
                t: 'list',
                of,
                ...(symbol.name === 'ReadonlyArray' ? { readonly: true } : {}),
            };
        }
        const builtIn = symbol?.declarations?.some((d) => d.getSourceFile().isDeclarationFile);
        if (builtIn && (symbol.name === 'FileRef' || symbol.name === 'Embed')) {
            if (dataOnly)
                throw new SchemaError('it can only contain text, numbers and other data.');
            return { t: symbol.name === 'Embed' ? 'embed' : 'file' };
        }
        const isPlain =
            !checker.isTupleType(type) &&
            !type.getCallSignatures().length &&
            !['RegExp', 'Function', 'Object', 'Table'].includes(builtIn ? symbol.name : '');
        if (!isPlain) {
            throw new SchemaError(`this type is not supported: ${checker.typeToString(type)}`);
        }

        const [index] = checker.getIndexInfosOfType(type);
        const properties = checker.getPropertiesOfType(type);
        if (index) {
            if (properties.length) throw new SchemaError('it mixes fixed names and any name.');
            return { t: 'record', of: inner(index.type) };
        }
        return {
            t: 'object',
            props: properties.map((p) => {
                const optional = !!(p.flags & ts.SymbolFlags.Optional);
                const s = inner(checker.getTypeOfSymbol(p));
                return {
                    n: p.name,
                    s: optional ? withoutMissing(s) : s,
                    ...(optional ? { optional } : {}),
                };
            }),
        };
    };

    const schema = read(root, []);
    if (JSON.stringify(schema).length > LIMITS.sourceBytes) {
        throw new SchemaError('its type is too complex.');
    }
    return schema;
}

function withoutMissing(schema: Schema): Schema {
    if (schema.t !== 'union') return schema;
    const of = schema.of.filter((s) => s.t !== 'missing');
    return of.length === 1 ? of[0] : { t: 'union', of };
}
