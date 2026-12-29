import { commandRegistry } from '../commandRegistry';
import { sendAuditLog } from '../services/auditLogService';
import { DEFAULT_DATABASE_LIMITS, DatabaseRecord, MAX_MEMBERS } from './database/databases';
import { UserCommandStorage } from './storage';
import { BUDGET_LABELS, BudgetName, BUDGETS, resetTime } from './typed/budgets';
import { TypedServices } from './typed/services';

interface Options {
    services: TypedServices;
    storage: UserCommandStorage;
    isBotOwner: (userId: string) => boolean;
    isRestricted: (userId: string) => boolean;
    /** Sends a direct message, if possible */
    notify: (userId: string, text: string) => Promise<void>;
    botOwnerId: () => string | undefined;
}

const MAX_DATABASE_MB = 500;
const choices = (values: readonly string[]) => values.map((v) => ({ name: v, value: v }));

export async function describeBudget(services: TypedServices, userId: string): Promise<string> {
    const limits = await services.budgets.limits(userId);
    const { used, top } = services.budgets.usageOf(userId);
    const lines = BUDGETS.map((b) => {
        const label = BUDGET_LABELS[b][0].toUpperCase() + BUDGET_LABELS[b].slice(1);
        return `- **${label}:** ${used[b]} of ${limits[b]} used`;
    });
    if (top.length) {
        lines.push(`- **Used most by:** ${top.map(([n, units]) => `${n} (${units})`).join(', ')}`);
    }
    return `${lines.join('\n')}\nStarts again at ${resetTime()}.`;
}

/** Few commands with many actions, because Discord allows only 100 slash commands. */
export function registerExtensionCommands(options: Options): void {
    registerBudgetCommand(options);
    registerDatabaseCommand(options);
}

function answer(interaction: any): (content: string) => Promise<void> {
    return async (content) => {
        const payload = {
            content: content.slice(0, 2000),
            ephemeral: true,
            allowedMentions: { parse: [] },
        };
        if (interaction.deferred) await interaction.editReply(payload);
        else await interaction.reply(payload);
    };
}

function registerBudgetCommand({ services, isBotOwner }: Options): void {
    const { budgets, external } = services;
    commandRegistry.register({
        name: 'usercmd_budget',
        description: '[Admin] Daily budgets for endpoints, external APIs and databases',
        options: [
            {
                name: 'action',
                description: 'What to do',
                type: 3,
                required: true,
                choices: choices(['view', 'set', 'remove_role', 'external']),
            },
            { name: 'user', description: 'view: whose usage to show', type: 6 },
            {
                name: 'budget',
                description: 'set: which budget',
                type: 3,
                choices: choices(BUDGETS),
            },
            {
                name: 'amount',
                description: 'set: units per day, 0 turns it off',
                type: 4,
                min_value: 0,
                max_value: 1000000,
            },
            {
                name: 'role',
                description: 'set: for this role, or for everyone if left out',
                type: 8,
            },
            {
                name: 'name',
                description: 'external: which endpoint',
                type: 3,
                choices: choices([...external.keys()]),
            },
            { name: 'enabled', description: 'external: turn it on or off', type: 5 },
        ],
        handler: async (interaction: any) => {
            const reply = answer(interaction);
            const { options } = interaction;
            const action = options.getString('action');
            const owner = isBotOwner(interaction.user.id);
            if (!owner && !interaction.memberPermissions?.has?.('Administrator')) {
                return reply('❌ Admin permissions required.');
            }

            if (action === 'view') {
                const user = options.getUser('user');
                if (user) {
                    return reply(
                        `**Budget of <@${user.id}>:**\n${await describeBudget(services, user.id)}`,
                    );
                }
                const { roles, disabledExternal, default: base } = budgets.getConfig();
                const show = (amounts: Partial<Record<BudgetName, number>>) =>
                    BUDGETS.flatMap((b) =>
                        amounts[b] === undefined ? [] : [`${b} ${amounts[b]}`],
                    ).join(', ');
                const defaults = await budgets.limits('0');
                const lines = [
                    `- Everyone: ${show({ ...defaults, ...base })}`,
                    ...Object.entries(roles).map(([id, r]) => `- <@&${id}>: ${show(r)}`),
                    ...[...external.keys()].map(
                        (n) => `- \`${n}\`: ${disabledExternal.includes(n) ? '❌ off' : '✅ on'}`,
                    ),
                ];
                return reply(`**Units per day:**\n${lines.join('\n')}`);
            }

            if (!owner) return reply('❌ Only the bot owner can change budgets.');
            const role = options.getRole('role');
            if (action === 'set') {
                const budget = options.getString('budget') as BudgetName | null;
                const amount = options.getInteger('amount');
                if (!budget || amount === null) {
                    return reply(
                        'Usage: `/usercmd_budget action:set budget:... amount:... [role:...]`',
                    );
                }
                // The role that everyone has is the same as no role
                if (role && role.id !== interaction.guildId) {
                    budgets.setRole(role.id, interaction.guildId, budget, amount);
                    return reply(`✅ <@&${role.id}>: ${amount} ${budget} units per day.`);
                }
                budgets.setDefault(budget, amount);
                return reply(`✅ Everyone: ${amount} ${budget} units per day.`);
            }
            if (action === 'remove_role') {
                if (!role) return reply('Usage: `/usercmd_budget action:remove_role role:...`');
                return reply(
                    budgets.removeRole(role.id)
                        ? `✅ <@&${role.id}> no longer has its own budget.`
                        : 'This role has no budget of its own.',
                );
            }
            const name = options.getString('name');
            const enabled = options.getBoolean('enabled');
            if (!name || !external.has(name) || enabled === null) {
                return reply('Usage: `/usercmd_budget action:external name:... enabled:...`');
            }
            budgets.setExternalEnabled(name, enabled);
            return reply(`✅ \`${name}\` is now ${enabled ? 'on' : 'off'}.`);
        },
    });
}

function describeDatabase(db: DatabaseRecord): string {
    const members = db.members.map((m) => `<@${m}>`).join(', ') || 'none';
    const tables = db.tables.map((t) => `\`${t.name}\` (<@${t.owner}>)`).join(', ') || 'none';
    return [
        `**${db.name}**: managed by <@${db.manager}>`,
        `- Members: ${members}`,
        `- Limits: ${db.maxMb} MB, ${db.tablesPerMember} tables per member, ${db.rowsPerTable} rows per table`,
        `- Tables: ${tables}`,
    ].join('\n');
}

const OWNER_ACTIONS = ['accept', 'decline', 'limits', 'forget_user', 'delete_database'];

function registerDatabaseCommand(context: Options): void {
    const { services, storage, isBotOwner, isRestricted, notify, botOwnerId } = context;
    const { databases } = services;

    commandRegistry.register({
        name: 'userdb',
        description: 'Databases for user commands: ask for one, manage members and tables',
        options: [
            {
                name: 'action',
                description: 'What to do. The last five are for the bot owner.',
                type: 3,
                required: true,
                choices: choices([
                    'list',
                    'request',
                    'add_member',
                    'remove_member',
                    'drop_table',
                    ...OWNER_ACTIONS,
                ]),
            },
            { name: 'name', description: 'Name of the database', type: 3, max_length: 31 },
            {
                name: 'reason',
                description: 'request, decline: why',
                type: 3,
                max_length: 500,
            },
            {
                name: 'user',
                description: 'add_member, remove_member, forget_user, drop_table: which user',
                type: 6,
            },
            { name: 'table', description: 'drop_table: which table', type: 3, max_length: 31 },
            {
                name: 'size_mb',
                description: `accept, limits: size (default ${DEFAULT_DATABASE_LIMITS.maxMb})`,
                type: 4,
                min_value: 1,
                max_value: MAX_DATABASE_MB,
            },
            {
                name: 'tables',
                description: `accept, limits: tables per member (default ${DEFAULT_DATABASE_LIMITS.tablesPerMember})`,
                type: 4,
                min_value: 1,
                max_value: 50,
            },
            {
                name: 'rows',
                description: `accept, limits: rows per table (default ${DEFAULT_DATABASE_LIMITS.rowsPerTable})`,
                type: 4,
                min_value: 100,
                max_value: 1000000,
            },
            { name: 'confirm', description: 'Needed to delete something', type: 5 },
        ],
        handler: async (interaction: any) => {
            const reply = answer(interaction);
            const { options } = interaction;
            const userId: string = interaction.user.id;
            const owner = isBotOwner(userId);
            const action: string = options.getString('action');
            const name: string = options.getString('name') ?? '';
            const target = options.getUser('user');
            const confirmed = options.getBoolean('confirm') === true;
            const limits = {
                ...(options.getInteger('size_mb') ? { maxMb: options.getInteger('size_mb') } : {}),
                ...(options.getInteger('tables')
                    ? { tablesPerMember: options.getInteger('tables') }
                    : {}),
                ...(options.getInteger('rows') ? { rowsPerTable: options.getInteger('rows') } : {}),
            };
            const log = (title: string, text: string) =>
                sendAuditLog(interaction.guild, title, text, []);

            if (OWNER_ACTIONS.includes(action) && !owner) {
                return reply('❌ Only the bot owner can do this.');
            }

            if (action === 'list') {
                const visible = databases
                    .list()
                    .filter((d) => owner || databases.isMember(d, userId))
                    .map(describeDatabase);
                const requests = databases
                    .requests()
                    .filter((r) => owner || r.user === userId)
                    .map((r) => `- ⏳ **${r.name}** for <@${r.user}>: ${r.reason}`);
                const text = [
                    ...visible,
                    ...(requests.length ? ['**Requests:**', ...requests] : []),
                ];
                return reply(
                    text.join('\n') ||
                        'You have no databases. Ask for one with `/userdb action:request name:... reason:...`.',
                );
            }
            if (action === 'request') {
                const reason: string = options.getString('reason') ?? '';
                if (!name || !reason.trim()) {
                    return reply('Usage: `/userdb action:request name:... reason:...`');
                }
                if (isRestricted(userId)) {
                    return reply('❌ You are currently restricted from creating user commands.');
                }
                const problem = databases.request(userId, name, reason);
                if (problem) return reply(`❌ ${problem}`);
                const ownerId = botOwnerId();
                if (ownerId) {
                    await notify(
                        ownerId,
                        `<@${userId}> asks for the database **${name}**: ${reason}\nAnswer with \`/userdb action:accept name:${name}\` or \`action:decline\`.`,
                    );
                }
                return reply(`✅ You asked for the database **${name}**. The bot owner decides.`);
            }
            if (action === 'accept') {
                const db = databases.accept(name, limits);
                if (!db) return reply('There is no open request with this name.');
                await notify(
                    db.manager,
                    `✅ Your database **${db.name}** is ready. Use it with \`database: "${db.name}"\` in your commands. You can add up to ${MAX_MEMBERS} members with \`/userdb action:add_member\`.`,
                );
                await log(
                    'User Database Created',
                    `**${db.name}** was created for <@${db.manager}>.`,
                );
                return reply(`✅ Created.\n${describeDatabase(db)}`);
            }
            if (action === 'decline') {
                const request = databases.decline(name);
                if (!request) return reply('There is no open request with this name.');
                const reason = options.getString('reason');
                await notify(
                    request.user,
                    `Your request for the database **${request.name}** was declined.${reason ? ` Reason: ${reason}` : ''}`,
                );
                return reply(`✅ Declined the request for **${request.name}**.`);
            }
            if (action === 'forget_user') {
                if (!target)
                    return reply('Usage: `/userdb action:forget_user user:... confirm:True`');
                if (!confirmed) {
                    return reply(
                        `This deletes every table row with <@${target.id}> in a \`user\` column, and what commands have saved for them. Add \`confirm:True\` to do it.`,
                    );
                }
                await interaction.deferReply?.({ ephemeral: true });
                const rows = await databases.forget(target.id);
                const commands = storage.forgetUser(target.id);
                return reply(`✅ Deleted ${rows} rows, and saved values in ${commands} commands.`);
            }

            // Everything below is about one database
            const db = databases.find(name);
            if (!db || (!owner && !databases.isMember(db, userId))) {
                return reply('You have no database with this name. See `/userdb action:list`.');
            }
            if (action === 'limits') {
                databases.setLimits(db, limits);
                return reply(`✅ Saved.\n${describeDatabase(db)}`);
            }
            if (action === 'add_member' || action === 'remove_member') {
                if (!target) return reply(`Usage: \`/userdb action:${action} name:... user:...\``);
                // Everyone may leave
                const leaves = action === 'remove_member' && target.id === userId;
                if (!owner && db.manager !== userId && !leaves) {
                    return reply('❌ Only the manager of this database can change its members.');
                }
                if (target.bot) return reply('Bots cannot be members.');
                const problem =
                    action === 'add_member'
                        ? databases.addMember(db, target.id)
                        : databases.removeMember(db, target.id);
                return reply(problem ? `❌ ${problem}` : `✅ Saved.\n${describeDatabase(db)}`);
            }
            if (action === 'drop_table') {
                // Only the bot owner can choose tables of someone else
                const tableOwner = owner && target ? target.id : userId;
                const wanted = options.getString('table');
                const table = db.tables.find((t) => t.owner === tableOwner && t.name === wanted);
                if (!table) return reply(`<@${tableOwner}> has no table "${wanted ?? ''}" there.`);
                if (!confirmed) {
                    const rows = await databases.countRows(db, table);
                    return reply(
                        `This deletes **${table.name}** and its ${rows} rows. Commands that use it will stop working. Add \`confirm:True\` to do it.`,
                    );
                }
                await databases.dropTable(db, table);
                await log(
                    'User Table Deleted',
                    `The table **${table.name}** of <@${tableOwner}> in **${db.name}** was deleted by <@${userId}>.`,
                );
                return reply(`✅ Deleted the table **${table.name}**.`);
            }
            if (!confirmed) {
                return reply(
                    `This deletes **${db.name}** with its ${db.tables.length} tables. Add \`confirm:True\` to do it.`,
                );
            }
            await databases.deleteDatabase(db);
            await log('User Database Deleted', `**${db.name}** was deleted.`);
            return reply(`✅ Deleted the database **${db.name}**.`);
        },
    });
}
