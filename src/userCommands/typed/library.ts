import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../../logger';
import { UserCommandJson } from '../types';
import { Unit } from './interpreter';
import { CompileLibrary, ModuleRef, Needs } from './program';
import { isAssignable, schemaToType } from './schema';
import { fail } from './values';

interface LibraryUnit {
    name: string;
    kind: 'module' | 'endpoint';
    author: string;
    latest: number;
    /** Set by moderators. Stops every version. */
    disabled?: boolean;
    /** Its command was deleted, but others still use it */
    deleted?: boolean;
    versions: Record<string, UserCommandJson>;
}

export const EMPTY_NEEDS: Needs = { modules: [], calls: [], tables: [], links: [] };

const refKey = (ref: ModuleRef) => `${ref.name}@${ref.version ?? ''}`;
const codeOf = (cmd: UserCommandJson) =>
    JSON.stringify([cmd.program, cmd.needs, cmd.module, cmd.endpoint, cmd.coauthors]);

/**
 * The approved versions of modules and endpoints. The command storage has the newest text of each, which may
 * still be waiting for review, so commands only ever run what is in here.
 */
export class Library {
    private units = new Map<string, LibraryUnit>();

    constructor(
        private dir: string,
        private commands: () => UserCommandJson[],
    ) {}

    public load(): void {
        this.units.clear();
        if (!fs.existsSync(this.dir)) return;
        for (const file of fs.readdirSync(this.dir)) {
            if (!file.endsWith('.json')) continue;
            try {
                const text = fs.readFileSync(path.join(this.dir, file), 'utf-8');
                const unit = JSON.parse(text) as LibraryUnit;
                this.units.set(unit.name.toLowerCase(), unit);
            } catch (err) {
                logger.error(`Error reading library file ${file}: ${err}`);
            }
        }
    }

    private find(name: string): LibraryUnit | undefined {
        return this.units.get(name.toLowerCase());
    }

    // ----- For the compiler -----

    /**
     * What a source may use. Names that do not appear in it are left out. `pins` are the versions that an
     * existing command keeps.
     */
    public forCompile(source: string, pins: ModuleRef[] = []): CompileLibrary {
        const library: CompileLibrary = { modules: [], endpoints: [] };
        for (const unit of this.units.values()) {
            if (!source.includes(unit.name)) continue;
            const pinned = pins.find((ref) => ref.name === unit.name);
            if (!pinned && (unit.disabled || unit.deleted)) continue;
            const version = pinned?.version ?? unit.latest;
            const cmd = unit.versions[version];
            if (unit.kind === 'module' && cmd?.module) {
                const depends = this.dependencies(cmd);
                library.modules.push({
                    name: unit.name,
                    version,
                    exports: cmd.module.exports,
                    depends: [...depends],
                });
            } else if (unit.kind === 'endpoint' && cmd?.endpoint) {
                const { request, response } = cmd.endpoint;
                library.endpoints.push({
                    name: unit.name,
                    request: schemaToType(request),
                    response: schemaToType(response),
                });
            }
        }
        return library;
    }

    /** All modules behind a command, as `name@version` */
    private dependencies(cmd: UserCommandJson, found = new Set<string>()): Set<string> {
        for (const ref of cmd.needs?.modules ?? []) {
            if (ref.version === undefined || found.has(refKey(ref))) continue;
            found.add(refKey(ref));
            const inner = this.find(ref.name)?.versions[ref.version];
            if (inner) this.dependencies(inner, found);
        }
        return found;
    }

    // ----- For running commands -----

    public module(ref: ModuleRef): Unit {
        const unit = this.find(ref.name);
        const cmd = ref.version === undefined ? undefined : unit?.versions[ref.version];
        if (unit?.disabled) return fail(`The module "${ref.name}" was disabled by a moderator.`);
        if (!cmd?.module) return fail(`The module "${ref.name}" no longer exists.`);
        return {
            program: cmd.program ?? [],
            needs: cmd.needs ?? EMPTY_NEEDS,
            functions: cmd.module.functions,
        };
    }

    public endpoint(name: string): UserCommandJson {
        const unit = this.find(name);
        const cmd = unit?.versions[unit.latest];
        if (!unit || unit.deleted || !cmd?.endpoint) {
            return fail(`The endpoint "${name}" no longer exists.`);
        }
        if (unit.disabled) return fail(`The endpoint "${name}" was disabled by a moderator.`);
        return cmd;
    }

    // ----- Publishing -----

    /** Everything that uses other units: all commands, and all approved versions. */
    private holders(): UserCommandJson[] {
        const versions = [...this.units.values()].flatMap((u) => Object.values(u.versions));
        return [...this.commands(), ...versions];
    }

    /** Why this command cannot use its name or its interface, or undefined. */
    public problemWith(cmd: UserCommandJson): string | undefined {
        for (const ref of cmd.needs?.modules ?? []) {
            if (ref.version !== undefined && !this.find(ref.name)?.versions[ref.version]) {
                return `The module "${ref.name}" has just changed. Please send this again.`;
            }
        }
        const { name, author } = cmd.metadata;
        const unit = this.find(name);
        if (!unit) return undefined;
        if (unit.author !== author || unit.kind !== cmd.kind) {
            return `The name "${unit.name}" belongs to a ${unit.kind} that other commands use.`;
        }

        const old = unit.versions[unit.latest]?.endpoint;
        if (!old || !cmd.endpoint) return undefined;
        const usedByOthers = this.holders().some(
            (c) => c.metadata.author !== author && c.needs?.calls.includes(unit.name),
        );
        const fits =
            isAssignable(old.request, cmd.endpoint.request) &&
            isAssignable(cmd.endpoint.response, old.response);
        return usedByOthers && !fits
            ? 'Commands of other people use this endpoint, and this change would break them. You can add optional properties to Request, and properties to Response. For anything else, create an endpoint with a new name.'
            : undefined;
    }

    /**
     * Makes the current code of a module or endpoint available to commands. Old versions are cleaned up when the
     * caller registers the command, because until then a new one looks like it was deleted.
     */
    public publish(cmd: UserCommandJson): void {
        if (!cmd.kind) return;
        const { name, author } = cmd.metadata;
        const unit: LibraryUnit = this.find(name) ?? {
            name,
            kind: cmd.kind,
            author,
            latest: 0,
            versions: {},
        };
        delete unit.disabled;
        delete unit.deleted;
        const latest = unit.versions[unit.latest];
        if (!latest || codeOf(latest) !== codeOf(cmd)) {
            unit.latest++;
            unit.versions[unit.latest] = structuredClone(cmd);
        }
        this.units.set(name.toLowerCase(), unit);
        this.save(unit);
    }

    public latestVersion(name: string): number | undefined {
        return this.find(name)?.latest;
    }

    public disable(name: string): void {
        const unit = this.find(name);
        if (!unit) return;
        unit.disabled = true;
        this.save(unit);
    }

    /** Removes versions that nothing uses, and units whose command was deleted. */
    public cleanUp(): void {
        const live = new Set(
            this.commands().flatMap((c) => (c.kind ? [c.metadata.name.toLowerCase()] : [])),
        );
        const used = new Set<string>();
        const called = new Set<string>();
        const follow = (cmd: UserCommandJson | undefined) => {
            for (const name of cmd?.needs?.calls ?? []) called.add(name.toLowerCase());
            for (const ref of cmd?.needs?.modules ?? []) {
                if (ref.version === undefined || used.has(refKey(ref))) continue;
                used.add(refKey(ref));
                follow(this.find(ref.name)?.versions[ref.version]);
            }
        };
        this.commands().forEach(follow);
        for (const [key, unit] of this.units) {
            if (live.has(key)) follow(unit.versions[unit.latest]);
        }

        for (const [key, unit] of [...this.units]) {
            const before = JSON.stringify([unit.deleted, Object.keys(unit.versions)]);
            const isLive = live.has(key);
            if (isLive) delete unit.deleted;
            else unit.deleted = true;
            for (const version of Object.keys(unit.versions)) {
                const isLatest = Number(version) === unit.latest;
                const keep = isLatest && (isLive || called.has(key));
                if (!keep && !used.has(`${unit.name}@${version}`)) delete unit.versions[version];
            }
            if (!isLive && Object.keys(unit.versions).length === 0) {
                this.units.delete(key);
                fs.rmSync(this.fileOf(unit), { force: true });
            } else if (before !== JSON.stringify([unit.deleted, Object.keys(unit.versions)])) {
                this.save(unit);
            }
        }
    }

    private fileOf(unit: LibraryUnit): string {
        return path.join(this.dir, `${unit.name}.json`);
    }

    private save(unit: LibraryUnit): void {
        fs.mkdirSync(this.dir, { recursive: true });
        fs.writeFileSync(this.fileOf(unit), JSON.stringify(unit), 'utf-8');
    }
}
