import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../../logger';
import { Budgets, Payer } from '../typed/budgets';
import { Needs, TableDefinition } from '../typed/program';
import { tableProblem } from '../typed/tables';
import { fail, Value } from '../typed/values';
import { DatabaseClient } from './client';
import { DatabaseTable } from './protocol';
import { readOperation, readResult } from './queries';

export const DEFAULT_DATABASE_LIMITS = { maxMb: 20, tablesPerMember: 3, rowsPerTable: 50000 };
export const MAX_MEMBERS = 10;
const DATABASE_NAME = /^[a-z][a-z0-9_-]{1,30}$/;
const BACKUP_DAYS = 7;
const SLOW_TIMEOUT_MS = 10000;
/** More than any query can cost */
const MAX_COST = 1000;
const ROWS_READ_PER_UNIT = 100;
const ROWS_WRITTEN_PER_UNIT = 10;

export interface StoredTable extends TableDefinition {
    owner: string;
}

export interface DatabaseRecord {
    /** Name of the file */
    id: string;
    name: string;
    manager: string;
    members: string[];
    maxMb: number;
    tablesPerMember: number;
    rowsPerTable: number;
    tables: StoredTable[];
}

export interface DatabaseApplication {
    name: string;
    user: string;
    reason: string;
    createdAt: string;
}

interface Registry {
    requests: DatabaseApplication[];
    databases: DatabaseRecord[];
}

type Problem = string | undefined;

/** Hands out databases, creates their tables, and runs the queries of commands. */
export class Databases {
    private registry: Registry = { requests: [], databases: [] };
    private client: DatabaseClient;
    private backupTimer?: NodeJS.Timeout;
    private isBroken = false;

    constructor(
        private dir: string,
        private budgets: Budgets,
    ) {
        this.client = new DatabaseClient(dir);
        const file = path.join(dir, 'databases.json');
        if (!fs.existsSync(file)) return;
        try {
            this.registry = JSON.parse(fs.readFileSync(file, 'utf-8')) as Registry;
        } catch (err) {
            // Saving an empty list over it would lose track of all tables
            this.isBroken = true;
            logger.error(`${file} cannot be read, so user databases are off: ${err}`);
        }
    }

    public close(): void {
        clearInterval(this.backupTimer);
        this.client.close();
    }

    private save(): void {
        if (this.isBroken) throw new Error('The list of databases cannot be read');
        fs.mkdirSync(this.dir, { recursive: true });
        const file = path.join(this.dir, 'databases.json');
        // A crash while writing must not leave half a file
        fs.writeFileSync(`${file}.tmp`, JSON.stringify(this.registry, null, 4), 'utf-8');
        fs.renameSync(`${file}.tmp`, file);
    }

    private fileOf(db: DatabaseRecord): { file: string; maxBytes: number } {
        const file = path.join(fs.realpathSync(this.dir), `${db.id}.db`);
        return { file, maxBytes: db.maxMb * 1024 * 1024 };
    }

    // ----- Requests and members -----

    public list(): readonly DatabaseRecord[] {
        return this.registry.databases;
    }

    public requests(): readonly DatabaseApplication[] {
        return this.registry.requests;
    }

    public find(name: string): DatabaseRecord | undefined {
        return this.registry.databases.find((d) => d.name === name.trim().toLowerCase());
    }

    public request(user: string, rawName: string, reason: string): Problem {
        const name = rawName.trim().toLowerCase();
        if (!DATABASE_NAME.test(name)) {
            return 'Names have 2 to 31 small letters, digits, "-" or "_", and start with a letter.';
        }
        const taken = this.find(name) || this.registry.requests.some((r) => r.name === name);
        if (taken) return `The name "${name}" is already taken.`;
        if (this.registry.requests.some((r) => r.user === user)) {
            return 'You already have an open request.';
        }
        const createdAt = new Date().toISOString();
        this.registry.requests.push({ name, user, reason: reason.slice(0, 500), createdAt });
        this.save();
        return undefined;
    }

    /** Takes an open request off the list. */
    private takeRequest(name: string): DatabaseApplication | undefined {
        const index = this.registry.requests.findIndex((r) => r.name === name.trim().toLowerCase());
        return index === -1 ? undefined : this.registry.requests.splice(index, 1)[0];
    }

    public accept(
        name: string,
        limits: Partial<typeof DEFAULT_DATABASE_LIMITS> = {},
    ): DatabaseRecord | undefined {
        const request = this.takeRequest(name);
        if (!request) return undefined;
        const db: DatabaseRecord = {
            id: randomUUID(),
            name: request.name,
            manager: request.user,
            members: [],
            ...DEFAULT_DATABASE_LIMITS,
            ...limits,
            tables: [],
        };
        this.registry.databases.push(db);
        this.save();
        return db;
    }

    public decline(name: string): DatabaseApplication | undefined {
        const request = this.takeRequest(name);
        if (request) this.save();
        return request;
    }

    public setLimits(db: DatabaseRecord, limits: Partial<typeof DEFAULT_DATABASE_LIMITS>): void {
        Object.assign(db, limits);
        this.save();
    }

    public addMember(db: DatabaseRecord, user: string): Problem {
        if (this.isMember(db, user)) return 'This user is already a member.';
        if (db.members.length >= MAX_MEMBERS) return `At most ${MAX_MEMBERS} members are possible.`;
        db.members.push(user);
        this.save();
        return undefined;
    }

    public removeMember(db: DatabaseRecord, user: string): Problem {
        if (!db.members.includes(user)) return 'This user is not a member.';
        db.members = db.members.filter((m) => m !== user);
        this.save();
        return undefined;
    }

    public isMember(db: DatabaseRecord, user: string): boolean {
        return db.manager === user || db.members.includes(user);
    }

    // ----- Tables -----

    /**
     * The tables that a command of `owner` needs, combined with the ones that exist. A command may leave out
     * optional columns that a newer command has added.
     */
    private plan(
        needs: Needs,
        owner: string,
    ): { db: DatabaseRecord; tables: StoredTable[] } | string {
        const db = this.find(needs.database ?? '');
        if (!db) {
            return `There is no database "${needs.database}". Ask for one with /userdb action:request.`;
        }
        if (!this.isMember(db, owner)) {
            return `The owner of this command is not a member of the database "${db.name}".`;
        }

        const tables: StoredTable[] = [];
        for (const wanted of needs.tables) {
            const stored = this.tableOf(db, owner, wanted.name);
            const combined = stored ? combine(stored, wanted) : { ...wanted, owner };
            const problem = typeof combined === 'string' ? combined : tableProblem(combined);
            if (problem) return problem;
            tables.push(combined as StoredTable);
        }
        const own = db.tables.filter((t) => t.owner === owner);
        const added = tables.filter((t) => !this.tableOf(db, owner, t.name));
        if (own.length + added.length > db.tablesPerMember) {
            return `You can have at most ${db.tablesPerMember} tables in "${db.name}", and have ${own.length} already.`;
        }
        return { db, tables };
    }

    private tableOf(db: DatabaseRecord, owner: string, name: string): StoredTable | undefined {
        // SQLite ignores the case of table names
        const wanted = name.toLowerCase();
        return db.tables.find((t) => t.owner === owner && t.name.toLowerCase() === wanted);
    }

    public problemWith(needs: Needs, owner: string): Problem {
        if (!needs.database) return undefined;
        const plan = this.plan(needs, owner);
        return typeof plan === 'string' ? plan : undefined;
    }

    /** Creates or extends the tables of an approved command. */
    public async createTables(needs: Needs, owner: string): Promise<Problem> {
        if (!needs.database || !needs.tables.length) return this.problemWith(needs, owner);
        return this.client.exclusive(async () => {
            const plan = this.plan(needs, owner);
            if (typeof plan === 'string') return plan;
            const { db, tables } = plan;
            await this.client.send(
                { op: 'create', ...this.fileOf(db), tables: tables.map(physical) },
                SLOW_TIMEOUT_MS,
            );
            const names = new Set(tables.map((t) => t.name.toLowerCase()));
            const others = db.tables.filter(
                (t) => t.owner !== owner || !names.has(t.name.toLowerCase()),
            );
            db.tables = [...others, ...tables];
            this.save();
            return undefined;
        });
    }

    // ----- Queries -----

    public async query(
        needs: Needs,
        payer: Payer,
        owner: string,
        table: TableDefinition,
        method: string,
        args: Value[],
    ): Promise<Value> {
        const operation = readOperation(table, method, args);
        return this.client.exclusive(async () => {
            const db = this.find(needs.database ?? '');
            if (!db) return fail(`The database "${needs.database}" no longer exists.`);
            if (!this.isMember(db, owner)) {
                return fail(`The owner of "${table.name}" is no longer a member of "${db.name}".`);
            }
            const stored = this.tableOf(db, owner, table.name);
            const combined = stored && combine(stored, table);
            if (!stored || typeof combined === 'string') {
                return fail(`The table "${table.name}" was removed or changed.`);
            }
            if (combined!.columns.length !== stored.columns.length) {
                return fail(`The table "${table.name}" does not have all columns yet.`);
            }
            const index = stored.index.filter((i) => table.columns.some((c) => c.name === i));

            // Nothing else can spend this budget now, because all queries wait for each other
            const reserved = await this.budgets.reserve(payer, 'database', MAX_COST, 1);
            let cost = 1;
            try {
                const { result, read, written } = await this.client.send({
                    ...operation,
                    ...this.fileOf(db),
                    table: physical({ ...table, index, owner }),
                    maxRows: db.rowsPerTable,
                    maxRead: reserved.amount * ROWS_READ_PER_UNIT - 1,
                });
                cost +=
                    Math.floor(read / ROWS_READ_PER_UNIT) +
                    Math.floor(written / ROWS_WRITTEN_PER_UNIT);
                return readResult(table, method, result);
            } finally {
                reserved.settle(cost);
            }
        });
    }

    // ----- Administration -----

    public countRows(db: DatabaseRecord, table: StoredTable): Promise<number> {
        return this.client.exclusive(async () => {
            const { result } = await this.client.send({
                op: 'count',
                where: [],
                ...this.fileOf(db),
                table: physical(table),
                maxRows: 0,
                maxRead: Number.MAX_SAFE_INTEGER,
            });
            return result as number;
        });
    }

    public dropTable(db: DatabaseRecord, table: StoredTable): Promise<void> {
        return this.client.exclusive(async () => {
            const target = { ...this.fileOf(db), table: physical(table), maxRows: 0, maxRead: 0 };
            await this.client.send({ op: 'drop', ...target }, SLOW_TIMEOUT_MS);
            db.tables = db.tables.filter((t) => t !== table);
            this.save();
        });
    }

    public async tablesOf(
        user: string,
    ): Promise<Array<{ db: DatabaseRecord; table: StoredTable }>> {
        return this.registry.databases.flatMap((db) =>
            db.tables.filter((t) => t.owner === user).map((table) => ({ db, table })),
        );
    }

    /** Removes every row with this person in a `user` column. Returns the number of rows. */
    public async forget(user: string): Promise<number> {
        let removed = 0;
        for (const db of this.registry.databases) {
            for (const table of db.tables) {
                removed += await this.client.exclusive(async () => {
                    const target = { ...this.fileOf(db), table: physical(table) };
                    const { result } = await this.client.send(
                        { op: 'forget', user, ...target, maxRows: 0, maxRead: 0 },
                        SLOW_TIMEOUT_MS,
                    );
                    return result as number;
                });
            }
        }
        return removed;
    }

    /** Deletes a database. Its backups stay until they are too old. */
    public deleteDatabase(db: DatabaseRecord): Promise<void> {
        return this.client.exclusive(async () => {
            const target = this.fileOf(db);
            await this.client.send({ op: 'close', ...target });
            for (const suffix of ['', '-journal']) fs.rmSync(target.file + suffix, { force: true });
            this.registry.databases = this.registry.databases.filter((d) => d !== db);
            this.save();
        });
    }

    // ----- Backups -----

    public startBackups(): void {
        const run = () =>
            void this.backup().catch((err) => logger.error(`Database backup failed: ${err}`));
        clearInterval(this.backupTimer);
        this.backupTimer = setInterval(run, 60 * 60 * 1000);
        this.backupTimer.unref();
        run();
    }

    /** Copies every database that has changed, once per day. */
    public async backup(day = new Date().toISOString().slice(0, 10)): Promise<void> {
        if (!this.registry.databases.length) return;
        const dir = path.join(fs.realpathSync(this.dir), 'backups');
        fs.mkdirSync(dir, { recursive: true });
        for (const db of [...this.registry.databases]) {
            const { file } = this.fileOf(db);
            const target = path.join(dir, `${db.id}.${day}.db`);
            const [latest] = fs
                .readdirSync(dir)
                .filter((f) => f.startsWith(`${db.id}.`))
                .sort()
                .reverse();
            const isCurrent = () =>
                latest && fs.statSync(path.join(dir, latest)).mtimeMs >= fs.statSync(file).mtimeMs;
            if (!fs.existsSync(file) || fs.existsSync(target) || isCurrent()) continue;
            await this.client.exclusive(async () => {
                try {
                    await this.client.send(
                        { op: 'backup', ...this.fileOf(db), target },
                        SLOW_TIMEOUT_MS,
                    );
                } catch (err) {
                    // Half a copy must not count as today's backup
                    fs.rmSync(target, { force: true });
                    throw err;
                }
            });
        }
        this.removeOldBackups(dir, day);
    }

    private removeOldBackups(dir: string, day: string): void {
        const oldest = new Date(Date.parse(day) - BACKUP_DAYS * 24 * 60 * 60 * 1000);
        const files = fs.readdirSync(dir).filter((f) => /\.\d{4}-\d\d-\d\d\.db$/.test(f));
        for (const file of files.sort()) {
            const [id, date] = file.split('.');
            const isOnly = !files.some((f) => f > file && f.startsWith(`${id}.`));
            const exists = this.registry.databases.some((d) => d.id === id);
            if (date >= oldest.toISOString().slice(0, 10) || (isOnly && exists)) continue;
            fs.rmSync(path.join(dir, file), { force: true });
        }
    }
}

function physical(table: StoredTable): DatabaseTable {
    // Neither part can contain a dot, so two tables never get the same name
    if (!/^\d+$/.test(table.owner)) throw new Error('Table owners must be user IDs');
    const { name, columns, key, index } = table;
    return { name, columns, key, index, physical: `${table.owner}.${name}` };
}

/** Returns the table with the columns and indexes of both, or why they do not fit together. */
function combine(stored: StoredTable, wanted: TableDefinition): StoredTable | string {
    const changed = `The table "${wanted.name}" already exists and is different`;
    if (stored.name !== wanted.name) return `${changed}: its name is written "${stored.name}".`;
    if (stored.key !== wanted.key) return `${changed}: its key is "${stored.key}".`;
    for (const c of stored.columns) {
        const same = wanted.columns.find((w) => w.name === c.name);
        if (same ? same.type !== c.type || !same.optional !== !c.optional : !c.optional) {
            return `${changed}: it has the column ${c.name}: "${c.type}${c.optional ? '?' : ''}".`;
        }
    }
    const added = wanted.columns.filter((w) => !stored.columns.some((c) => c.name === w.name));
    const required = added.find((c) => !c.optional);
    if (required) return `${changed}: the new column "${required.name}" must be optional.`;
    return {
        ...stored,
        columns: [...stored.columns, ...added],
        index: [...new Set([...stored.index, ...wanted.index])],
    };
}
