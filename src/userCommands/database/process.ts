/**
 * Runs in a process of its own, started by `client.ts` from the text of this file. It has no environment
 * variables and can only open files in the database folder, so it must not import other files of the bot.
 *
 * All SQL is built here. Names of tables and columns were checked when the table was defined and are quoted.
 * Everything that comes from a command while it runs is passed as a parameter.
 */
import type { DatabaseRequest, DatabaseTable, Row, SqlValue, WhereCondition } from './protocol';

interface Statement {
    all(...params: SqlValue[]): Row[];
    get(...params: SqlValue[]): Row | undefined;
    run(...params: SqlValue[]): { changes: number | bigint };
    iterate(...params: SqlValue[]): Iterable<Row>;
}
interface Database {
    exec(sql: string): void;
    prepare(sql: string): Statement;
    close(): void;
}

// The types of Node 20, which this project uses, do not have this module yet
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (file: string) => Database };

const MAX_RESULT_TEXT = 256 * 1024;
const MAX_DELETED = 1000;
const PAGE_SIZE = 4096;
const SQL_TYPES = { text: 'TEXT', user: 'TEXT', number: 'REAL', boolean: 'INTEGER' };

/** An error that is meant for the author of the command */
class QueryError extends Error {
    constructor(
        message: string,
        public budget = false,
    ) {
        super(message);
    }
}

const open = new Map<string, Database>();

function connect(file: string, maxBytes: number): Database {
    let db = open.get(file);
    if (!db) {
        db = new DatabaseSync(file);
        db.exec(
            'PRAGMA trusted_schema = OFF; PRAGMA temp_store = MEMORY; PRAGMA synchronous = NORMAL',
        );
        open.set(file, db);
    }
    // Only applies to this connection, so it is set again every time in case the limit has changed
    db.exec(`PRAGMA max_page_count = ${Math.floor(maxBytes / PAGE_SIZE)}`);
    return db;
}

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

function defineColumn(c: DatabaseTable['columns'][number], isNew: boolean): string {
    const check = c.type === 'boolean' ? ` CHECK (${quote(c.name)} IN (0, 1))` : '';
    // Columns that are added later are always optional
    return `${quote(c.name)} ${SQL_TYPES[c.type]}${c.optional || !isNew ? '' : ' NOT NULL'}${check}`;
}

/** Creates tables, or adds missing columns and indexes. All of it happens or none. */
function createTables(db: Database, tables: DatabaseTable[]): void {
    db.exec('BEGIN IMMEDIATE');
    try {
        for (const table of tables) {
            const name = quote(table.physical);
            const existing = db.prepare(`PRAGMA table_info(${name})`).all();
            if (!existing.length) {
                const columns = table.columns.map((c) => defineColumn(c, true));
                db.exec(
                    `CREATE TABLE ${name} (${columns.join(', ')}, PRIMARY KEY (${quote(table.key)})) STRICT, WITHOUT ROWID`,
                );
            }
            for (const c of table.columns) {
                if (!existing.length || existing.some((e) => e.name === c.name)) continue;
                db.exec(`ALTER TABLE ${name} ADD COLUMN ${defineColumn(c, false)}`);
            }
            for (const column of table.index) {
                const index = quote(`${table.physical}.${column}`);
                db.exec(`CREATE INDEX IF NOT EXISTS ${index} ON ${name} (${quote(column)})`);
            }
        }
        db.exec('COMMIT');
    } catch (err) {
        db.exec('ROLLBACK');
        throw err;
    }
}

const COMPARE = { is: '=', above: '>', below: '<', atLeast: '>=', atMost: '<=' };

function buildWhere(where: WhereCondition[]): { sql: string; params: SqlValue[] } {
    if (!where.length) return { sql: '', params: [] };
    const params: SqlValue[] = [];
    const parts = where.map(({ column, op, value }) => {
        const name = quote(column);
        if (op === 'in') {
            const values = value as SqlValue[];
            params.push(...values);
            return `${name} IN (${values.map(() => '?').join(', ')})`;
        }
        params.push(value as SqlValue);
        if (op === 'startsWith') {
            params.push(value as SqlValue);
            return `substr(${name}, 1, length(?)) = ?`;
        }
        return `${name} ${COMPARE[op]} ?`;
    });
    return { sql: ` WHERE ${parts.join(' AND ')}`, params };
}

/**
 * Whether SQLite only has to look at the rows that it returns. True if the conditions and the order use one
 * column that has an index.
 */
function isDirect(table: DatabaseTable, where: WhereCondition[], orderBy?: string): boolean {
    const columns = new Set(where.map((w) => w.column));
    if (orderBy) columns.add(orderBy);
    if (columns.size === 0) return true;
    const [column] = columns;
    const isOptional = table.columns.find((c) => c.name === column)?.optional;
    return (
        columns.size === 1 &&
        (column === table.key || table.index.includes(column)) &&
        where.every((w) => w.op !== 'startsWith') &&
        !(orderBy && isOptional)
    );
}

function run(request: DatabaseRequest): { result: unknown; read: number; written: number } {
    const { op } = request;
    if (op === 'ping') return { result: true, read: 0, written: 0 };
    const db = connect(request.file, request.maxBytes);
    if (op === 'create') {
        createTables(db, request.tables);
        return { result: true, read: 0, written: 0 };
    }
    if (op === 'backup') {
        db.prepare('VACUUM INTO ?').run(request.target);
        return { result: true, read: 0, written: 0 };
    }
    if (op === 'close') {
        db.close();
        open.delete(request.file);
        return { result: true, read: 0, written: 0 };
    }

    const { table } = request;
    const name = quote(table.physical);
    const key = quote(table.key);
    const total = () => Number(db.prepare(`SELECT count(*) AS n FROM ${name}`).get()!.n);
    const done = (result: unknown, read: number, written: number) => ({ result, read, written });
    const changes = (sql: string, params: SqlValue[]) =>
        Number(db.prepare(sql).run(...params).changes);

    /** The rows that a query has to look at. Checked before it runs. */
    const checkReads = (where: WhereCondition[], orderBy?: string): number | undefined => {
        if (isDirect(table, where, orderBy)) return undefined;
        const rows = total();
        if (rows > request.maxRead) {
            throw new QueryError(
                `This query has to look at all ${rows} rows of "${table.name}", which is more than what is left of the budget. An index can help.`,
                true,
            );
        }
        return rows;
    };
    const checkSpace = () => {
        if (total() >= request.maxRows) {
            throw new QueryError(`"${table.name}" is full. It can have ${request.maxRows} rows.`);
        }
    };
    const exists = (value: SqlValue) =>
        !!db.prepare(`SELECT 1 AS n FROM ${name} WHERE ${key} = ?`).get(value);
    const insert = (row: Row) => {
        checkSpace();
        const columns = Object.keys(row);
        const marks = columns.map(() => '?').join(', ');
        changes(
            `INSERT INTO ${name} (${columns.map(quote).join(', ')}) VALUES (${marks})`,
            Object.values(row),
        );
    };

    switch (op) {
        case 'find': {
            const { where, orderBy, descending, limit } = request;
            const read = checkReads(where, orderBy);
            const filter = buildWhere(where);
            const columns = table.columns.map((c) => quote(c.name)).join(', ');
            const last = table.columns.find((c) => c.name === orderBy)?.optional
                ? ' NULLS LAST'
                : '';
            const order = orderBy
                ? ` ORDER BY ${quote(orderBy)} ${descending ? 'DESC' : 'ASC'}${last}`
                : '';
            const rows: Row[] = [];
            let size = 0;
            for (const row of db
                .prepare(`SELECT ${columns} FROM ${name}${filter.sql}${order} LIMIT ?`)
                .iterate(...filter.params, limit)) {
                for (const value of Object.values(row)) {
                    size += typeof value === 'string' ? value.length : 8;
                }
                if (size > MAX_RESULT_TEXT) {
                    throw new QueryError('This result is too large. Use a smaller limit.');
                }
                rows.push({ ...row });
            }
            return done(rows, read ?? rows.length, 0);
        }
        case 'count': {
            const { where } = request;
            const filter = buildWhere(where);
            const read = checkReads(where);
            const n = Number(
                db.prepare(`SELECT count(*) AS n FROM ${name}${filter.sql}`).get(...filter.params)!
                    .n,
            );
            return done(n, read ?? (where.length ? n : 1), 0);
        }
        case 'insert': {
            if (exists(request.row[table.key])) return done(false, 1, 0);
            insert(request.row);
            return done(true, 1, 1);
        }
        case 'save': {
            const { [table.key]: id, ...values } = request.row;
            if (!exists(id)) {
                insert(request.row);
            } else if (Object.keys(values).length) {
                const set = Object.keys(values).map((c) => `${quote(c)} = ?`);
                changes(`UPDATE ${name} SET ${set.join(', ')} WHERE ${key} = ?`, [
                    ...Object.values(values),
                    id,
                ]);
            }
            return done(true, 1, 1);
        }
        case 'update': {
            const set = Object.keys(request.changes).map((c) => `${quote(c)} = ?`);
            const n = changes(`UPDATE ${name} SET ${set.join(', ')} WHERE ${key} = ?`, [
                ...Object.values(request.changes),
                request.key,
            ]);
            return done(n > 0, 1, n);
        }
        case 'add': {
            const { amounts, min, max } = request;
            const columns = Object.keys(amounts);
            const next = (c: string) => `coalesce(${quote(c)}, 0) + ?`;
            const limits: string[] = [];
            const params: SqlValue[] = [...Object.values(amounts), request.key];
            for (const c of columns) {
                // Without limits, this still keeps a number from becoming infinite
                limits.push(`${next(c)} BETWEEN ? AND ?`);
                params.push(amounts[c], min ?? -1e300, max ?? 1e300);
            }
            const set = columns.map((c) => `${quote(c)} = ${next(c)}`).join(', ');
            const n = changes(
                `UPDATE ${name} SET ${set} WHERE ${key} = ? AND ${limits.join(' AND ')}`,
                params,
            );
            if (n > 0) return done(true, 1, 1);
            if (exists(request.key)) return done(false, 1, 0);

            const missing = table.columns.find(
                (c) => !c.optional && c.name !== table.key && !Object.hasOwn(amounts, c.name),
            );
            if (missing) {
                throw new QueryError(
                    `"${table.name}" has no row with this key, and add() cannot create it without "${missing.name}". Use insert() first.`,
                );
            }
            const fits = Object.values(amounts).every(
                (v) => (v as number) >= (min ?? -1e300) && (v as number) <= (max ?? 1e300),
            );
            if (!fits) return done(false, 1, 0);
            insert({ [table.key]: request.key, ...amounts });
            return done(true, 1, 1);
        }
        case 'delete': {
            const n = changes(`DELETE FROM ${name} WHERE ${key} = ?`, [request.key]);
            return done(n > 0, 1, n);
        }
        case 'deleteWhere': {
            const read = checkReads(request.where);
            const filter = buildWhere(request.where);
            const n = changes(
                `DELETE FROM ${name} WHERE ${key} IN (SELECT ${key} FROM ${name}${filter.sql} LIMIT ?)`,
                [...filter.params, MAX_DELETED],
            );
            return done(n, read ?? n, n);
        }
        case 'forget': {
            const columns = table.columns.filter((c) => c.type === 'user');
            if (!columns.length) return done(0, 0, 0);
            const n = changes(
                `DELETE FROM ${name} WHERE ${columns.map((c) => `${quote(c.name)} = ?`).join(' OR ')}`,
                columns.map(() => request.user),
            );
            return done(n, 0, n);
        }
        case 'drop':
            db.exec(`DROP TABLE IF EXISTS ${name}`);
            return done(true, 0, 0);
    }
}

process.on('message', ({ id, request }: { id: number; request: DatabaseRequest }) => {
    try {
        process.send!({ id, ok: true, ...run(request) });
    } catch (err: any) {
        const isFull = /database or disk is full/.test(String(err?.message));
        const known = err instanceof QueryError || isFull;
        process.send!({
            id,
            ok: false,
            known,
            budget: err instanceof QueryError && err.budget,
            message: isFull ? 'The database is full.' : String(err?.message ?? err),
        });
    }
});
process.on('disconnect', () => process.exit(0));
process.send!('ready');
