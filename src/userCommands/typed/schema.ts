import { LIMITS } from './program';
import { describe, fail, ObjectValue, Value } from './values';

/** A data type as plain JSON, so that it can be saved and checked while commands run. */
export type Schema =
    | { t: 'text' | 'number' | 'boolean' | 'missing' | 'any' | 'unknown' | 'file' | 'embed' }
    | { t: 'literal'; v: string | number | boolean }
    | { t: 'list'; of: Schema; readonly?: boolean }
    | { t: 'record'; of: Schema }
    | { t: 'object'; props: SchemaProperty[] }
    | { t: 'union'; of: Schema[] };

export interface SchemaProperty {
    n: string;
    s: Schema;
    optional?: boolean;
}

const TYPE_NAMES = {
    text: 'string',
    number: 'number',
    boolean: 'boolean',
    missing: 'undefined',
    any: 'any',
    unknown: 'unknown',
    file: 'FileRef',
    embed: 'Embed',
};

/** Writes a schema as a TypeScript type. */
export function schemaToType(schema: Schema): string {
    switch (schema.t) {
        case 'literal':
            return JSON.stringify(schema.v);
        case 'list':
            return `${schema.readonly ? 'readonly ' : ''}(${schemaToType(schema.of)})[]`;
        case 'record':
            return `{ [key: string]: ${schemaToType(schema.of)} }`;
        case 'object': {
            const props = schema.props.map(
                (p) => `${JSON.stringify(p.n)}${p.optional ? '?' : ''}: ${schemaToType(p.s)};`,
            );
            return `{ ${props.join(' ')} }`;
        }
        case 'union':
            return schema.of.map((s) => `(${schemaToType(s)})`).join(' | ');
        default:
            return TYPE_NAMES[schema.t];
    }
}

const BASE = new Map<string, Schema['t']>([
    ['string', 'text'],
    ['number', 'number'],
    ['boolean', 'boolean'],
]);

/** Whether every value of type `from` can be used where `to` is expected. */
export function isAssignable(from: Schema, to: Schema): boolean {
    if (from.t === 'union') return from.of.every((s) => isAssignable(s, to));
    if (to.t === 'union') {
        if (to.of.some((s) => isAssignable(from, s))) return true;
        const both = [true, false].map((v): Schema => ({ t: 'literal', v }));
        return from.t === 'boolean' && both.every((v) => isAssignable(v, to));
    }
    if (from.t === 'literal') {
        return to.t === 'literal' ? from.v === to.v : BASE.get(typeof from.v) === to.t;
    }
    if (from.t === 'list') return to.t === 'list' && isAssignable(from.of, to.of);
    if (from.t === 'record') return to.t === 'record' && isAssignable(from.of, to.of);
    if (from.t === 'object') {
        if (to.t === 'record') return from.props.every((p) => isAssignable(p.s, to.of));
        if (to.t !== 'object') return false;
        return to.props.every((wanted) => {
            const given = from.props.find((p) => p.n === wanted.n);
            if (!given) return !!wanted.optional;
            return (!given.optional || !!wanted.optional) && isAssignable(given.s, wanted.s);
        });
    }
    return from.t === to.t;
}

/**
 * Checks a value and copies it, so that two runs never share a list or an object. Properties that are not in
 * the schema are left out.
 */
export function checkedCopy(schema: Schema, value: Value, what: string): Value {
    let size = 0;
    const count = (n: number) => {
        size += n;
        if (size > LIMITS.dataLength) {
            fail(`${what} is too large. It can have at most ${LIMITS.dataLength} characters.`);
        }
    };

    const copy = (s: Schema, v: Value, path: string): { v: Value } | undefined => {
        count(1);
        switch (s.t) {
            case 'missing':
                return v === undefined ? { v } : undefined;
            case 'text':
                if (typeof v !== 'string') return undefined;
                count(v.length);
                return { v };
            case 'number':
                return typeof v === 'number' && Number.isFinite(v) ? { v } : undefined;
            case 'boolean':
                return typeof v === 'boolean' ? { v } : undefined;
            case 'literal':
                return v === s.v ? { v } : undefined;
            case 'list':
                if (!Array.isArray(v)) return undefined;
                return { v: v.map((item, i) => required(s.of, item, `${path}[${i}]`)) };
            case 'record': {
                if (!(v instanceof ObjectValue)) return undefined;
                const entries = new Map<string, Value>();
                for (const [key, item] of v.entries) {
                    count(key.length);
                    entries.set(key, required(s.of, item, `${path}.${key.slice(0, 30)}`));
                }
                return { v: new ObjectValue(entries) };
            }
            case 'object': {
                if (!(v instanceof ObjectValue)) return undefined;
                const entries = new Map<string, Value>();
                for (const prop of s.props) {
                    const item = v.entries.get(prop.n);
                    if (item === undefined && prop.optional) continue;
                    entries.set(prop.n, required(prop.s, item, `${path}.${prop.n}`));
                }
                return { v: new ObjectValue(entries) };
            }
            case 'union':
                for (const option of s.of) {
                    try {
                        const found = copy(option, v, path);
                        if (found) return found;
                    } catch (err) {
                        // Another option may still fit, but not if the value is too large
                        if (size > LIMITS.dataLength) throw err;
                    }
                }
                return undefined;
            default:
                return undefined;
        }
    };
    const required = (s: Schema, v: Value, path: string): Value => {
        const found = copy(s, v, path);
        if (found) return found.v;
        const type = schemaToType(s);
        const expected = type.length > 60 ? 'something else' : type;
        return fail(
            `${what} is not valid: "${path}" is ${describe(v)}, but should be ${expected}.`,
        );
    };
    return required(schema, value, what.split(' ').at(-1)!);
}

/** Turns parsed JSON into a value. `null` counts as missing. */
export function fromJson(json: unknown): Value {
    if (typeof json === 'string' || typeof json === 'number' || typeof json === 'boolean') {
        return json;
    }
    if (Array.isArray(json)) return json.map(fromJson);
    if (json && typeof json === 'object') {
        return new ObjectValue(new Map(Object.entries(json).map(([k, v]) => [k, fromJson(v)])));
    }
    return undefined;
}

/** Text that is the same for equal data, whatever the order of its properties is. */
export function stableText(value: Value): string {
    if (Array.isArray(value)) return `[${value.map(stableText).join(',')}]`;
    if (value instanceof ObjectValue) {
        const keys = [...value.entries.keys()].sort();
        const parts = keys.map((k) => `${JSON.stringify(k)}:${stableText(value.entries.get(k))}`);
        return `{${parts.join(',')}}`;
    }
    return value === undefined ? '' : JSON.stringify(value);
}
