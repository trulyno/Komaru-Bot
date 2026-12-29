import path from 'node:path';
import { Databases } from '../database/databases';
import { externalDefinitions } from '../external';
import { ExternalEndpoint } from '../external/define';
import { UserCommandStorage } from '../storage';
import { UserCommandJson } from '../types';
import { BudgetError, Budgets, Payer } from './budgets';
import { InterpreterHost, runProgram, RunState, Unit } from './interpreter';
import { EMPTY_NEEDS, Library } from './library';
import { CompileLibrary, LIMITS } from './program';
import { checkedCopy, schemaToType } from './schema';
import { StoreSession } from './storeSession';
import { CommandRuntimeError, fail, Value } from './values';

/** Units that a call costs before it has done any work, and for every 1,000 steps */
const STEPS_PER_UNIT = 1000;

/** What a run may use: everything is paid by `payer`, but data belongs to `cmd`'s own author. */
interface RunOwner {
    cmd: UserCommandJson;
    payer: Payer;
}

/** Everything that typed commands share: modules, endpoints, budgets and databases. */
export class TypedServices {
    public readonly library: Library;
    public readonly budgets: Budgets;
    public readonly databases: Databases;
    public readonly external: Map<string, ExternalEndpoint>;

    constructor(
        private storage: UserCommandStorage,
        private commands: () => UserCommandJson[],
        options: { configDir?: string; databaseDir?: string; external?: ExternalEndpoint[] } = {},
    ) {
        this.library = new Library(path.join(storage.getBaseDir(), 'library'), commands);
        this.budgets = new Budgets(options.configDir);
        this.databases = new Databases(
            options.databaseDir ?? path.resolve(process.cwd(), 'data', 'user_databases'),
            this.budgets,
        );
        const external =
            options.external ?? externalDefinitions.map((d) => new ExternalEndpoint(d));
        this.external = new Map(external.map((e) => [e.definition.name, e]));
        this.library.load();
    }

    public close(): void {
        this.budgets.save();
        this.databases.close();
    }

    // ----- Creating commands -----

    /** What `source` can import and call. Pass `cmd` to keep the module versions that it uses now. */
    public libraryFor(source: string, cmd?: UserCommandJson): CompileLibrary {
        const library = this.library.forCompile(source, cmd?.needs?.modules);
        for (const [name, endpoint] of this.external) {
            if (!source.includes(name)) continue;
            library.endpoints.push({
                name,
                request: schemaToType(endpoint.request),
                response: schemaToType(endpoint.response),
            });
        }
        return library;
    }

    /** Why a command cannot be saved, or undefined. `sender` may be a coauthor or an admin. */
    public problemWith(
        cmd: UserCommandJson,
        existing: UserCommandJson | undefined,
        sender: string,
    ): string | undefined {
        if (existing && existing.kind !== cmd.kind) {
            const kind = existing.kind ?? 'command';
            return `**${existing.metadata.name}** is a ${kind}. Delete it first, or use another name.`;
        }
        const { author } = cmd.metadata;
        const needs = cmd.needs ?? EMPTY_NEEDS;
        if (sender !== author) {
            // The author pays for these, and their tables would be open to others
            const old = existing?.needs ?? EMPTY_NEEDS;
            const isNew =
                needs.calls.some((c) => !old.calls.includes(c)) ||
                (needs.database !== undefined && needs.database !== old.database) ||
                needs.tables.some((t) => !old.tables.some((o) => o.name === t.name));
            if (isNew) {
                return 'Only the author of a command can add endpoint calls, a database or tables to it.';
            }
        }
        for (const name of needs.calls) {
            if (this.external.has(name)) continue;
            try {
                this.checkAccess(this.library.endpoint(name), author);
            } catch (err) {
                if (err instanceof CommandRuntimeError) return err.message;
                throw err;
            }
        }
        return this.library.problemWith(cmd) ?? this.databases.problemWith(needs, author);
    }

    /** Makes an approved command ready for use. Returns why it must stay off, or undefined. */
    public async approve(cmd: UserCommandJson): Promise<string | undefined> {
        const problem =
            this.library.problemWith(cmd) ??
            (await this.databases.createTables(cmd.needs ?? EMPTY_NEEDS, cmd.metadata.author));
        if (!problem) this.library.publish(cmd);
        return problem;
    }

    /** The parts of a command that a moderator should look at, one per line. */
    public describeNeeds(cmd: UserCommandJson): string {
        const { modules, calls, database, tables, links, builtLinks } = cmd.needs ?? EMPTY_NEEDS;
        const names = (list: string[]) => list.map((n) => `\`${n}\``).join(', ');
        const lines = [
            modules.length &&
                `Modules: ${names(modules.map((m) => (m.version ? `${m.name} v${m.version}` : m.name)))}`,
            calls.length && `Endpoints: ${names(calls)}`,
            database &&
                `Database: ${names([database])}, tables: ${names(tables.map((t) => t.name))}`,
            links.length && `Links to: ${names(links)}`,
            builtLinks && '⚠️ Puts link addresses together while it runs',
        ];
        return lines.filter(Boolean).join('\n').slice(0, 1000);
    }

    // ----- Running commands -----

    /** The parts of an interpreter host that are the same for commands and endpoints. */
    public hostFor(
        owner: RunOwner,
    ): Pick<
        InterpreterHost,
        'module' | 'callEndpoint' | 'query' | 'readStore' | 'writeStore' | 'flushStore'
    > {
        const { cmd, payer } = owner;
        const { name, author } = cmd.metadata;
        const store = new StoreSession(this.storage, cmd, payer.user, () =>
            this.commands().some((c) => c.metadata.name === name),
        );
        return {
            readStore: (scope, key) => store.read(scope, key),
            writeStore: (scope, key, value) => store.write(scope, key, value),
            flushStore: () => store.flush(),
            module: (ref) => this.library.module(ref),
            callEndpoint: (target, request, state) =>
                target.startsWith('ext/')
                    ? this.callExternal(target, request, payer)
                    : this.callEndpoint(target, request, state, owner),
            query: (table, method, args) =>
                this.databases.query(cmd.needs ?? EMPTY_NEEDS, payer, author, table, method, args),
        };
    }

    public unitOf(cmd: UserCommandJson): Unit {
        return { program: cmd.program ?? [], needs: cmd.needs ?? EMPTY_NEEDS };
    }

    private checkAccess(endpoint: UserCommandJson, author: string): void {
        const { metadata, coauthors = [] } = endpoint;
        const mayUse = metadata.author === author || coauthors.includes(author);
        if (endpoint.endpoint!.onlyMe && !mayUse) {
            fail(`The endpoint "${metadata.name}" can only be used by its author and coauthors.`);
        }
    }

    private async callExternal(name: string, request: Value, payer: Payer): Promise<Value> {
        const endpoint = this.external.get(name);
        if (!endpoint) return fail(`The endpoint "${name}" no longer exists.`);
        if (!this.budgets.isExternalEnabled(name)) {
            return fail(`The endpoint "${name}" is turned off at the moment.`);
        }
        const { cost } = endpoint.definition;
        return endpoint.call(request, () => this.budgets.reserve(payer, 'external', cost));
    }

    private async callEndpoint(
        name: string,
        rawRequest: Value,
        state: RunState,
        from: RunOwner,
    ): Promise<Value> {
        const cmd = this.library.endpoint(name);
        this.checkAccess(cmd, from.cmd.metadata.author);
        if (state.endpoints.includes(name)) fail(`The endpoint "${name}" calls itself.`);
        if (state.endpoints.length >= LIMITS.callDepth) {
            fail(`Endpoints can only call each other ${LIMITS.callDepth} levels deep.`);
        }
        const { request, response } = cmd.endpoint!;
        const checked = checkedCopy(request, rawRequest, `The request to "${name}"`);

        const { payer } = from;
        // Paid step by step, because endpoints that this one calls need the rest of the budget
        const reserved = await this.budgets.reserve(payer, 'endpoints', 1);
        let paidSteps = STEPS_PER_UNIT;
        const now = new Date().toISOString();
        state.endpoints.push(name);
        try {
            const answer = await runProgram(
                this.unitOf(cmd),
                {
                    ...this.hostFor({ cmd, payer }),
                    values: { request: checked, time: now.slice(11, 19), date: now.slice(0, 10) },
                },
                {
                    state,
                    onSteps: (steps) => {
                        while (steps >= paidSteps) {
                            reserved.more(1);
                            paidSteps += STEPS_PER_UNIT;
                        }
                    },
                },
            );
            if (answer === undefined) return fail('it ended without respond(...).');
            return checkedCopy(response, answer, `The answer of "${name}"`);
        } catch (err) {
            if (!(err instanceof CommandRuntimeError) || err instanceof BudgetError) throw err;
            // The line is one of the endpoint, not of the command that called it
            const line = err.line ? ` (line ${err.line})` : '';
            return fail(`"${name}" failed: ${err.message}${line}`);
        } finally {
            state.endpoints.pop();
        }
    }
}
