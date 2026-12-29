import { LIMITS, TableDefinition } from './program';

export const TABLE_METHODS = new Set([
    'get',
    'find',
    'count',
    'insert',
    'save',
    'update',
    'add',
    'delete',
    'deleteWhere',
]);

/** Table and column names become part of SQL statements, so nothing else is ever allowed in them. */
export const TABLE_NAME = /^[a-z][A-Za-z0-9_]{0,30}$/;

/** Returns what is wrong with a table, or undefined. The type checker has checked the types already. */
export function tableProblem(table: TableDefinition): string | undefined {
    const { name, columns, key, index } = table;
    for (const n of [name, ...columns.map((c) => c.name)]) {
        if (!TABLE_NAME.test(n)) {
            return `"${n.slice(0, 40)}" is not a valid name. Table and column names start with a small letter and have up to 31 letters, digits and "_".`;
        }
    }
    // SQLite ignores the case of column names
    const names = new Set(columns.map((c) => c.name.toLowerCase()));
    if (names.size !== columns.length) return `"${name}" has the same column twice.`;
    if (columns.length > LIMITS.tableColumns) {
        return `A table can have at most ${LIMITS.tableColumns} columns.`;
    }
    if (index.length > LIMITS.tableIndexes) {
        return `A table can have at most ${LIMITS.tableIndexes} indexes.`;
    }
    const keyColumn = columns.find((c) => c.name === key);
    if (!keyColumn) return `The key "${key}" is not a column of "${name}".`;
    if (keyColumn.optional || keyColumn.type === 'boolean') {
        return 'The key must be a text, number or user column without "?".';
    }
    const unknown = index.find((i) => !columns.some((c) => c.name === i));
    if (unknown !== undefined) return `The index "${unknown}" is not a column of "${name}".`;
    if (new Set(index).size !== index.length) return `"${name}" has the same index twice.`;
    return undefined;
}
