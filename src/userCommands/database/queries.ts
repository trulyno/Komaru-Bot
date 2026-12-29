import { LIMITS, TableDefinition } from '../typed/program';
import { describe, fail, ObjectValue, Value } from '../typed/values';
import { Row, SqlValue, TableOperation, WhereCondition } from './protocol';

type Column = TableDefinition['columns'][number];

const DEFAULT_ROWS = 25;
const MAX_ROWS = 100;
const MAX_VALUES = 100;
const USER_ID = /^\d{1,25}$/;
const CONDITIONS = new Set<string>(['above', 'below', 'atLeast', 'atMost', 'in', 'startsWith']);

/**
 * Turns a call such as `scores.find({ ... })` into an operation. Everything is checked here again, because
 * `any` can hide mistakes from the type checker.
 */
export function readOperation(
    table: TableDefinition,
    method: string,
    args: Value[],
): TableOperation {
    const column = (name: string): Column =>
        table.columns.find((c) => c.name === name) ??
        fail(`"${table.name}" has no column "${name.slice(0, 40)}".`);
    const object = (value: Value, what: string): Map<string, Value> =>
        value instanceof ObjectValue
            ? value.entries
            : fail(`.${method}() needs ${what} in braces, but got ${describe(value)}.`);
    const key = () => toSql(column(table.key), args[0]);

    const where = (value: Value): WhereCondition[] =>
        [...object(value, 'conditions')].flatMap(([name, wanted]): WhereCondition[] => {
            const c = column(name);
            // Without this, a missing value would match far more than intended
            if (wanted === undefined) {
                return fail(`The condition for "${name}" is a missing value (undefined).`);
            }
            if (!(wanted instanceof ObjectValue)) {
                return [{ column: name, op: 'is', value: toSql(c, wanted) }];
            }
            if (!wanted.entries.size) return fail(`The condition for "${name}" is empty.`);
            return [...wanted.entries].map(([op, limit]) => readCondition(c, op, limit));
        });

    const row = (): Row => {
        const values = object(args[0], 'a row');
        [...values.keys()].forEach(column);
        const out: Row = {};
        for (const c of table.columns) out[c.name] = toSql(c, values.get(c.name));
        return out;
    };

    switch (method) {
        case 'get': {
            const condition: WhereCondition = { column: table.key, op: 'is', value: key() };
            return { op: 'find', where: [condition], limit: 1 };
        }
        case 'find': {
            const query = args[0] === undefined ? new Map() : object(args[0], 'its options');
            const limit = query.get('limit') ?? DEFAULT_ROWS;
            if (!Number.isInteger(limit) || limit < 1 || limit > MAX_ROWS) {
                return fail(`The limit must be a whole number from 1 to ${MAX_ROWS}.`);
            }
            const orderBy = query.get('orderBy');
            return {
                op: 'find',
                where: query.has('where') ? where(query.get('where')) : [],
                ...(orderBy === undefined ? {} : { orderBy: column(String(orderBy)).name }),
                descending: query.get('descending') === true,
                limit,
            };
        }
        case 'count':
            return { op: 'count', where: args.length ? where(args[0]) : [] };
        case 'deleteWhere': {
            const conditions = where(args[0]);
            if (!conditions.length) return fail('.deleteWhere() needs at least one condition.');
            return { op: 'deleteWhere', where: conditions };
        }
        case 'insert':
        case 'save':
            return { op: method, row: row() };
        case 'update': {
            const changes: Row = {};
            for (const [name, value] of object(args[1], 'the changes')) {
                if (name === table.key)
                    return fail(`The key "${name}" of a row cannot be changed.`);
                changes[name] = toSql(column(name), value);
            }
            if (!Object.keys(changes).length) return fail('.update() needs at least one change.');
            return { op: 'update', key: key(), changes };
        }
        case 'add': {
            const amounts: Row = {};
            for (const [name, value] of object(args[1], 'the amounts')) {
                const c = column(name);
                if (c.type !== 'number' || name === table.key) {
                    return fail(`.add() only works on number columns, not on "${name}".`);
                }
                amounts[name] = toSql({ ...c, optional: false }, value);
            }
            if (!Object.keys(amounts).length) return fail('.add() needs at least one amount.');
            const limits = args[2] === undefined ? new Map() : object(args[2], 'its limits');
            const limit = (name: string): number | undefined => {
                if (!limits.has(name)) return undefined;
                const value = limits.get(name);
                return typeof value === 'number' && Number.isFinite(value)
                    ? value
                    : fail(`"${name}" must be a number, but is ${describe(value)}.`);
            };
            return { op: 'add', key: key(), amounts, min: limit('min'), max: limit('max') };
        }
        case 'delete':
            return { op: 'delete', key: key() };
    }
    return fail(`Tables have no method "${method}".`);
}

function readCondition(c: Column, op: string, value: Value): WhereCondition {
    if (!CONDITIONS.has(op)) return fail(`"${op.slice(0, 40)}" is not a condition.`);
    if (op === 'in') {
        if (!Array.isArray(value) || value.length > MAX_VALUES) {
            return fail(`"in" needs a list with at most ${MAX_VALUES} values.`);
        }
        const values = value.map((v) => toSql({ ...c, optional: false }, v));
        return { column: c.name, op, value: values };
    }
    if (op === 'startsWith') {
        if (typeof value !== 'string' || (c.type !== 'text' && c.type !== 'user')) {
            return fail('"startsWith" only works with text.');
        }
        return { column: c.name, op, value };
    }
    const compared = toSql({ ...c, optional: false }, value);
    return { column: c.name, op: op as WhereCondition['op'], value: compared };
}

function toSql(c: Column, value: Value): SqlValue {
    if (value === undefined) {
        return c.optional ? null : fail(`"${c.name}" is missing.`);
    }
    if (c.type === 'boolean' && typeof value === 'boolean') return Number(value);
    if (c.type === 'number' && typeof value === 'number') {
        return Number.isFinite(value)
            ? value
            : fail(`"${c.name}" is not a real number (${value}).`);
    }
    if ((c.type === 'text' || c.type === 'user') && typeof value === 'string') {
        if (value.length > LIMITS.columnText) {
            return fail(`"${c.name}" can have at most ${LIMITS.columnText} characters.`);
        }
        if (c.type === 'user' && !USER_ID.test(value)) {
            return fail(`"${c.name}" must be the ID of a user, such as caller.id.`);
        }
        return value;
    }
    const types = { text: 'text', user: 'a user ID', number: 'a number', boolean: 'true/false' };
    return fail(`"${c.name}" must be ${types[c.type]}, but is ${describe(value)}.`);
}

export function readResult(table: TableDefinition, method: string, result: unknown): Value {
    if (method !== 'get' && method !== 'find') return result as Value;
    const rows = (result as Row[]).map((row) => {
        const entries = new Map<string, Value>();
        for (const c of table.columns) {
            const value = row[c.name];
            if (value === null) continue;
            entries.set(c.name, c.type === 'boolean' ? value === 1 : value);
        }
        return new ObjectValue(entries);
    });
    return method === 'get' ? rows[0] : rows;
}
