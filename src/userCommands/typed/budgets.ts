import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../../logger';
import { CommandRuntimeError } from './values';

export const BUDGETS = ['endpoints', 'external', 'database'] as const;
export type BudgetName = (typeof BUDGETS)[number];

export const DEFAULT_BUDGETS: Record<BudgetName, number> = {
    endpoints: 100,
    external: 20,
    database: 300,
};
/** How much of an owner's daily budget one other person can use */
const SHARE_PER_USER = 0.25;
const ROLE_CACHE_MS = 10 * 60 * 1000;
const SAVE_DELAY_MS = 60 * 1000;

export const BUDGET_LABELS: Record<BudgetName, string> = {
    endpoints: 'endpoint',
    external: 'external API',
    database: 'database',
};

/** Who pays for a run: the owner of the command that `user` triggered. */
export interface Payer {
    owner: string;
    user: string;
    command: string;
}

export interface Reservation {
    /** May be less than asked for */
    amount: number;
    /** Gives back what was not needed. Must be called exactly once. */
    settle(used: number): void;
    /** Takes exactly this many units on top, which `settle` does not give back. Throws if they are not left. */
    more(units: number): void;
}

/** Shown to everyone, unlike other errors, because the author cannot do anything about it. */
export class BudgetError extends CommandRuntimeError {}

interface BudgetConfig {
    default: Partial<Record<BudgetName, number>>;
    /** By role ID, never by name: anyone can create a role with any name in a server of their own. */
    roles: Record<string, { guildId: string } & Partial<Record<BudgetName, number>>>;
    disabledExternal: string[];
}

interface OwnerUsage {
    used: Partial<Record<BudgetName, number>>;
    users: Record<string, Partial<Record<BudgetName, number>>>;
    commands: Record<string, number>;
}

interface Usage {
    day: string;
    owners: Record<string, OwnerUsage>;
}

const today = () => new Date().toISOString().slice(0, 10);

/** Daily limits for work that costs the bot a lot. They start again at 00:00 UTC. */
export class Budgets {
    private config: BudgetConfig = { default: {}, roles: {}, disabledExternal: [] };
    private usage: Usage = { day: today(), owners: {} };
    private saveTimer?: NodeJS.Timeout;
    private rolesOf = new Map<string, { roles: string[]; until: number }>();
    /** Finds the role IDs of a member. Set when the bot is connected. */
    public findRoles?: (guildId: string, userId: string) => Promise<string[]>;

    constructor(private dir?: string) {
        this.config = { ...this.config, ...this.read<BudgetConfig>('budgets.json') };
        const saved = this.read<Usage>('budget_usage.json');
        if (saved?.day === today()) this.usage = saved;
    }

    private read<T>(file: string): T | undefined {
        const full = this.dir && path.join(this.dir, file);
        if (!full || !fs.existsSync(full)) return undefined;
        try {
            return JSON.parse(fs.readFileSync(full, 'utf-8')) as T;
        } catch (err) {
            logger.error(`Error loading ${file}: ${err}`);
            return undefined;
        }
    }

    private write(file: string, data: unknown): void {
        if (!this.dir) return;
        fs.mkdirSync(this.dir, { recursive: true });
        fs.writeFileSync(path.join(this.dir, file), JSON.stringify(data, null, 4), 'utf-8');
    }

    // ----- Settings -----

    public getConfig(): Readonly<BudgetConfig> {
        return this.config;
    }

    public setDefault(budget: BudgetName, amount: number): void {
        this.config.default[budget] = amount;
        this.write('budgets.json', this.config);
    }

    public setRole(roleId: string, guildId: string, budget: BudgetName, amount: number): void {
        this.config.roles[roleId] = { ...this.config.roles[roleId], guildId, [budget]: amount };
        this.write('budgets.json', this.config);
    }

    public removeRole(roleId: string): boolean {
        if (!Object.hasOwn(this.config.roles, roleId)) return false;
        delete this.config.roles[roleId];
        this.write('budgets.json', this.config);
        return true;
    }

    public isExternalEnabled(name: string): boolean {
        return !this.config.disabledExternal.includes(name);
    }

    public setExternalEnabled(name: string, enabled: boolean): void {
        const others = this.config.disabledExternal.filter((n) => n !== name);
        this.config.disabledExternal = enabled ? others : [...others, name];
        this.write('budgets.json', this.config);
    }

    // ----- Limits -----

    public async limits(ownerId: string): Promise<Record<BudgetName, number>> {
        const roles = Object.entries(this.config.roles);
        const guilds = [...new Set(roles.map(([, r]) => r.guildId))];
        const own = new Set((await Promise.all(guilds.map((g) => this.roles(g, ownerId)))).flat());
        const limits = { ...DEFAULT_BUDGETS, ...this.config.default };
        for (const budget of BUDGETS) {
            const amounts = roles.flatMap(([id, r]) =>
                own.has(id) && r[budget] !== undefined ? [r[budget]] : [],
            );
            if (amounts.length) limits[budget] = Math.max(...amounts);
        }
        return limits;
    }

    private async roles(guildId: string, userId: string): Promise<string[]> {
        const key = `${guildId}:${userId}`;
        const known = this.rolesOf.get(key);
        if (known && known.until > Date.now()) return known.roles;
        // Someone who left the server has no roles there
        const roles = (await this.findRoles?.(guildId, userId).catch(() => [])) ?? [];
        if (this.rolesOf.size > 5000) this.rolesOf.clear();
        this.rolesOf.set(key, { roles, until: Date.now() + ROLE_CACHE_MS });
        return roles;
    }

    // ----- Usage -----

    private owner(id: string): OwnerUsage {
        if (this.usage.day !== today()) this.usage = { day: today(), owners: {} };
        return (this.usage.owners[id] ??= { used: {}, users: {}, commands: {} });
    }

    /**
     * Takes up to `wanted` units before the work starts, so that runs at the same time cannot use more than there
     * is. Fails if fewer than `least` are left.
     */
    public async reserve(
        payer: Payer,
        budget: BudgetName,
        wanted: number,
        least = wanted,
    ): Promise<Reservation> {
        const limit = (await this.limits(payer.owner))[budget];
        const first = this.take(payer, budget, limit, wanted, least);
        return { ...first, more: (units) => void this.take(payer, budget, limit, units, units) };
    }

    private take(
        payer: Payer,
        budget: BudgetName,
        limit: number,
        wanted: number,
        least: number,
    ): Omit<Reservation, 'more'> {
        const usage = this.owner(payer.owner);
        const own = (usage.users[payer.user] ??= {});
        const left = limit - (usage.used[budget] ?? 0);
        const share =
            payer.user === payer.owner
                ? left
                : Math.max(1, Math.floor(limit * SHARE_PER_USER)) - (own[budget] ?? 0);

        const label = BUDGET_LABELS[budget];
        if (left < least) {
            throw new BudgetError(
                limit === 0
                    ? `The owner of this command cannot use the ${label} budget.`
                    : `This command has used up its owner's ${label} budget for today. It works again after ${resetTime()}.`,
            );
        }
        if (share < least) {
            throw new BudgetError(
                `You have used up your share of this owner's ${label} budget for today. It works again for you after ${resetTime()}.`,
            );
        }

        const amount = Math.min(wanted, left, share);
        const add = (n: number) => {
            usage.used[budget] = (usage.used[budget] ?? 0) + n;
            own[budget] = (own[budget] ?? 0) + n;
            usage.commands[payer.command] = (usage.commands[payer.command] ?? 0) + n;
            this.saveSoon();
        };
        add(amount);
        return { amount, settle: (used) => add(Math.min(used, amount) - amount) };
    }

    public usageOf(ownerId: string): { used: Record<BudgetName, number>; top: [string, number][] } {
        const { used, commands } = this.owner(ownerId);
        const top = Object.entries(commands).filter(([, n]) => n > 0);
        return {
            used: { endpoints: 0, external: 0, database: 0, ...used },
            top: top.sort(([, a], [, b]) => b - a).slice(0, 5),
        };
    }

    private saveSoon(): void {
        if (this.saveTimer || !this.dir) return;
        this.saveTimer = setTimeout(() => this.save(), SAVE_DELAY_MS);
        this.saveTimer.unref();
    }

    /** Also called when the bot stops, so that a restart does not give everyone a new budget. */
    public save(): void {
        if (!this.saveTimer) return;
        clearTimeout(this.saveTimer);
        this.saveTimer = undefined;
        this.write('budget_usage.json', this.usage);
    }
}

/** Shown by Discord in everyone's own time zone */
export function resetTime(): string {
    const next = Date.parse(`${today()}T00:00:00Z`) + 24 * 60 * 60 * 1000;
    return `<t:${next / 1000}:t>`;
}
