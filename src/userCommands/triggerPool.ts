import path from 'node:path';
import { logger } from '../logger';
import {
    evaluateBooleanExpr,
    evaluateCalc,
    evaluateChoice,
    evaluateExpression,
    evaluateRandom,
    EvaluationContext,
    executePipeline,
    interpolateString,
} from './evaluator';
import { UserCommandStorage } from './storage';
import { ConfigStore } from './configStore';
import { BudgetError } from './typed/budgets';
import { customEmojiId, emojiKey, toReaction } from './typed/emoji';
import { checkMessageLength, OutgoingMessage, runProgram } from './typed/interpreter';
import { SendKind } from './typed/program';
import { RegexTimeoutError, safeExec, safeExecFirst } from './typed/regexGuard';
import { TypedServices } from './typed/services';
import { CommandRuntimeError, EmbedPayload, EmbedPicture, ObjectValue } from './typed/values';
import {
    ActionType,
    ActionValue,
    CommandPersistenceData,
    ComplexValue,
    DEFAULT_GLOBAL_PERSISTENCE_LIMIT,
    DEFAULT_MAX_USER_INPUTS,
    DEFAULT_PER_USER_PERSISTENCE_LIMIT,
    EmbedData,
    PipelineData,
    PonderData,
    UserCommandAction,
    UserCommandJson,
} from './types';

interface ThoughtGroup {
    texts: string[];
    files: string[];
}

interface ExecutionState {
    actionsRun: number;
    maxActions: number;
    inputsUsed: number;
    stopped: boolean;
    thoughts: Map<string, ThoughtGroup>;
    persistence?: CommandPersistenceData;
    markPersistenceDirty?: () => void;
    setPendingHideInitial?: (
        pending:
            { key: string; scope: 'global' | 'user'; initialValue: string | number } | undefined,
    ) => void;
}

/** The path of a file, or a file under another name */
type SentFile = string | { attachment: string; name: string };
type SentEmbed = Omit<EmbedPayload, 'image' | 'thumbnail'> & {
    image?: { url: string };
    thumbnail?: { url: string };
};

/** A question that waits for one user to pick a reaction */
interface ReactionWait {
    userId: string;
    /** Emojis as written in the command, by their key */
    choices: Map<string, string>;
    done: (choice: string | null) => void;
}

const MAX_WAITS_PER_USER = 3;
const MAX_WAITS = 200;
const BUDGET_NOTICE_MS = 60 * 1000;

export class TriggerPool {
    private commands: Map<string, UserCommandJson> = new Map();
    // Track cooldowns per user per command: commandName -> (userId -> lastTimestamp)
    private cooldowns: Map<string, Map<string, number>> = new Map();
    // Track channel-wide execution cooldowns: channelId -> lastTimestamp
    private channelCooldowns: Map<string, number> = new Map();
    // Track pending user input waiters: `${channelId}:${userId}` -> resolver
    private pendingInputs: Map<string, (content: string | null) => void> = new Map();
    private inputTimeoutMs: number = 60000;
    // Compiled trigger regexes, undefined for invalid ones
    private regexCache: Map<string, RegExp | undefined> = new Map();
    // Questions with reactions, by message ID
    private reactionWaits: Map<string, ReactionWait> = new Map();
    // How many typed commands wait for each user
    private openQuestions: Map<string, number> = new Map();
    private lastBudgetNotice: Map<string, number> = new Map();
    public readonly services: TypedServices;

    constructor(
        private storage: UserCommandStorage,
        private configStore?: ConfigStore,
        options: Partial<ConstructorParameters<typeof TypedServices>[2]> = {},
    ) {
        this.services = new TypedServices(storage, () => [...this.commands.values()], {
            configDir: configStore?.getBaseDir(),
            ...options,
        });
    }

    public setConfigStore(configStore: ConfigStore): void {
        this.configStore = configStore;
    }

    public setInputTimeoutMs(ms: number): void {
        this.inputTimeoutMs = ms;
    }

    public loadFromStorage(): void {
        const loaded = this.storage.loadAllCommands();
        this.commands.clear();
        this.regexCache.clear();
        for (const cmd of loaded) {
            this.commands.set(cmd.metadata.name, cmd);
        }
        // An unreadable folder must not look like everything was deleted
        if (loaded.length) this.services.library.cleanUp();
        logger.info(`TriggerPool initialized with ${this.commands.size} user commands.`);
    }

    public registerCommand(cmd: UserCommandJson): void {
        this.commands.set(cmd.metadata.name, cmd);
        this.services.library.cleanUp();
        logger.info(`Registered user command "${cmd.metadata.name}" in TriggerPool.`);
    }

    public unregisterCommand(name: string): boolean {
        const existed = this.commands.delete(name);
        if (existed) {
            this.services.library.cleanUp();
            logger.info(`Unregistered user command "${name}" from TriggerPool.`);
        }
        return existed;
    }

    public getCommand(name: string): UserCommandJson | undefined {
        return this.commands.get(name);
    }

    public getAllCommands(): UserCommandJson[] {
        return Array.from(this.commands.values());
    }

    public findConflictingCommand(
        trigger: { type: string; value: string },
        aliases: string[] = [],
        currentCommandName?: string,
    ): UserCommandJson | undefined {
        const newTriggers = [trigger.value.toLowerCase(), ...aliases.map((a) => a.toLowerCase())];

        for (const cmd of this.commands.values()) {
            if (cmd.kind) continue;
            if (
                currentCommandName &&
                cmd.metadata.name.toLowerCase() === currentCommandName.toLowerCase()
            ) {
                continue;
            }

            const existingTriggers = [
                cmd.trigger.value.toLowerCase(),
                ...(cmd.aliases || []).map((a) => a.toLowerCase()),
                ...(cmd.regexAliases || []).map((a) => a.value.toLowerCase()),
            ];

            for (const newT of newTriggers) {
                if (existingTriggers.includes(newT)) {
                    return cmd;
                }
            }
        }
        return undefined;
    }

    public async handleMessage(message: any): Promise<boolean> {
        if (!message || !message.content || message.author?.bot) {
            return false;
        }

        const content = message.content.trim();
        const authorId = message.author.id;
        const channelId = message.channel?.id || 'dm';
        const inputKey = `${channelId}:${authorId}`;

        const pendingResolver = this.pendingInputs.get(inputKey);
        if (pendingResolver) {
            this.pendingInputs.delete(inputKey);
            pendingResolver(message.content);
            return true;
        }

        const found = this.findMatch(content, authorId);
        if (!found) return false;
        const { cmd, matchGroups } = found;

        // Meta Enabled check
        if (cmd.metadata.enabled === false) {
            return false;
        }

        // Check Channel Category Restrictions
        if (this.configStore && message.channel?.id) {
            const chConfig = this.configStore.getChannelConfig(message.channel.id);
            if (chConfig.allowedCategories && chConfig.allowedCategories.length > 0) {
                const isAllAllowed = chConfig.allowedCategories.includes('*');
                if (!isAllAllowed) {
                    const cmdCategory = (cmd.metadata.category || 'General').toLowerCase();
                    const allowed = chConfig.allowedCategories.some(
                        (c) => c.toLowerCase() === cmdCategory,
                    );
                    if (!allowed) {
                        return false;
                    }
                }
            }
        }

        // Check Channel-wide Execution Timeout
        if (this.configStore && message.channel?.id) {
            const chConfig = this.configStore.getChannelConfig(message.channel.id);
            const chTimeoutSec = chConfig.timeoutSeconds ?? 0;
            if (chTimeoutSec > 0) {
                const lastChUsed = this.channelCooldowns.get(message.channel.id) || 0;
                const now = Date.now();
                if (now - lastChUsed < chTimeoutSec * 1000) {
                    const remaining = ((chTimeoutSec * 1000 - (now - lastChUsed)) / 1000).toFixed(
                        1,
                    );
                    if (typeof message.reply === 'function') {
                        await message.reply({
                            content: `⏳ Commands in this channel are on a channel-wide cooldown. Please wait ${remaining}s.`,
                            allowedMentions: { parse: [] },
                        });
                    }
                    return true;
                }
                this.channelCooldowns.set(message.channel.id, now);
            }
        }

        // Meta Channels check
        if (cmd.metadata.channels && cmd.metadata.channels.length > 0) {
            const chName = (message.channel?.name || '').toLowerCase();
            const chId = (message.channel?.id || '').toLowerCase();
            const allowed = cmd.metadata.channels.some((rawC) => {
                const c = rawC
                    .replace(/^<#(\d+)>$/, '$1')
                    .replace(/^["']|["']$/g, '')
                    .trim()
                    .toLowerCase();
                return c === chName || c === chId;
            });
            if (!allowed) return false;
        }

        // Meta Roles check
        if (cmd.metadata.roles && cmd.metadata.roles.length > 0 && message.member?.roles?.cache) {
            const userRoleNames = message.member.roles.cache.map((r: any) =>
                (r.name || '').toLowerCase(),
            );
            const userRoleIds = message.member.roles.cache.map((r: any) =>
                (r.id || '').toLowerCase(),
            );
            const allowed = cmd.metadata.roles.some((rawR) => {
                const r = rawR
                    .replace(/^<@&?(\d+)>$/, '$1')
                    .replace(/^["']|["']$/g, '')
                    .trim()
                    .toLowerCase();
                return userRoleNames.includes(r) || userRoleIds.includes(r);
            });
            if (!allowed) return false;
        }

        // Meta Cooldown check
        const cooldownSec = cmd.metadata.cooldown ?? 5;
        if (cooldownSec > 0) {
            if (!this.cooldowns.has(cmd.metadata.name)) {
                this.cooldowns.set(cmd.metadata.name, new Map());
            }
            const cmdCooldowns = this.cooldowns.get(cmd.metadata.name)!;
            const lastUsed = cmdCooldowns.get(authorId) || 0;
            const now = Date.now();
            if (now - lastUsed < cooldownSec * 1000) {
                const remaining = ((cooldownSec * 1000 - (now - lastUsed)) / 1000).toFixed(1);
                if (typeof message.reply === 'function') {
                    await message.reply({
                        content: `⏳ Command **${cmd.metadata.name}** is on cooldown. Please wait ${remaining}s.`,
                        allowedMentions: { parse: [] },
                    });
                }
                return true;
            }
            cmdCooldowns.set(authorId, now);
        }

        if (cmd.syntax === 2) {
            await this.executeTyped(cmd, message, matchGroups);
            return true;
        }

        const hasAsk = this.containsAskAction(cmd.actions);
        const EXECUTION_TIMEOUT_MS = 5000;
        let timeoutHandle: NodeJS.Timeout | undefined;
        const timeoutPromise = new Promise((_, reject) => {
            timeoutHandle = setTimeout(() => {
                reject(
                    new Error(
                        `Execution of command "${cmd.metadata.name}" timed out after ${EXECUTION_TIMEOUT_MS}ms`,
                    ),
                );
            }, EXECUTION_TIMEOUT_MS);
        });

        try {
            if (hasAsk) {
                await this.executeCommand(cmd, message, matchGroups);
            } else {
                await Promise.race([
                    this.executeCommand(cmd, message, matchGroups),
                    timeoutPromise,
                ]);
            }
            return true;
        } catch (error) {
            logger.error(`Error executing user command "${cmd.metadata.name}": ${error}`);
            return false;
        } finally {
            if (timeoutHandle) {
                clearTimeout(timeoutHandle);
            }
        }
    }

    /**
     * Text triggers are tried first, because every regex needs a time limit and is much slower to run.
     */
    private findMatch(
        content: string,
        authorId: string,
    ): { cmd: UserCommandJson; matchGroups: string[] } | undefined {
        const candidates = this.getAllCommands().filter(
            (cmd) => !cmd.kind && this.isInScope(cmd, authorId),
        );
        const lowered = content.toLowerCase();

        for (const cmd of candidates) {
            const texts = cmd.trigger.type === 'string' ? [cmd.trigger.value] : [];
            // In the old syntax, aliases have the same type as the trigger
            if (cmd.syntax === 2 || cmd.trigger.type === 'string')
                texts.push(...(cmd.aliases || []));
            if (texts.some((t) => t.toLowerCase() === lowered)) {
                return { cmd, matchGroups: [content] };
            }
        }

        const regexes: Array<{ cmd: UserCommandJson; regex: RegExp }> = [];
        for (const cmd of candidates) {
            const sources = [...(cmd.regexAliases || [])];
            if (cmd.trigger.type === 'regex') {
                sources.unshift(cmd.trigger);
                if (cmd.syntax !== 2) {
                    sources.push(...(cmd.aliases || []).map((value) => ({ value })));
                }
            }
            for (const source of sources) {
                const regex = this.triggerRegex(cmd.metadata.name, source);
                if (regex) regexes.push({ cmd, regex });
            }
        }
        return this.firstRegexMatch(regexes, content);
    }

    private firstRegexMatch(
        regexes: Array<{ cmd: UserCommandJson; regex: RegExp }>,
        content: string,
    ): { cmd: UserCommandJson; matchGroups: string[] } | undefined {
        try {
            const found = safeExecFirst(
                regexes.map((r) => r.regex),
                content,
            );
            return found && { cmd: regexes[found.index].cmd, matchGroups: [...found.match] };
        } catch (err) {
            if (!(err instanceof RegexTimeoutError)) throw err;
        }

        // One of them is too slow. Trying them separately skips only that one.
        for (const { cmd, regex } of regexes) {
            try {
                const match = safeExec(regex, content);
                if (match) return { cmd, matchGroups: [...match] };
            } catch (err) {
                if (!(err instanceof RegexTimeoutError)) throw err;
                logger.warn(`Trigger of command "${cmd.metadata.name}" stopped: ${err.message}`);
            }
        }
        return undefined;
    }

    private isInScope(cmd: UserCommandJson, authorId: string): boolean {
        return (
            cmd.trigger.scope !== 'author' ||
            cmd.metadata.author === authorId ||
            Boolean(cmd.coauthors?.includes(authorId))
        );
    }

    private triggerRegex(
        cmdName: string,
        source: { value: string; flags?: string },
    ): RegExp | undefined {
        const flags = `i${source.flags ?? ''}`;
        const key = `${flags}/${source.value}`;
        if (!this.regexCache.has(key)) {
            let compiled: RegExp | undefined;
            try {
                compiled = new RegExp(source.value, flags);
            } catch (err) {
                logger.error(`Invalid regex trigger in command "${cmdName}": ${err}`);
            }
            this.regexCache.set(key, compiled);
        }
        return this.regexCache.get(key);
    }

    /** Runs a command written in the typed syntax. Errors are logged and shown to its authors. */
    private async executeTyped(
        cmd: UserCommandJson,
        message: any,
        matchGroups: Array<string | undefined>,
    ): Promise<void> {
        const { name, author } = cmd.metadata;
        const userId = message.author?.id || '';
        const now = new Date().toISOString();
        const channelId = message.channel?.id || 'dm';

        try {
            await runProgram(this.services.unitOf(cmd), {
                ...this.services.hostFor({
                    cmd,
                    payer: { owner: author, user: userId, command: name },
                }),
                values: {
                    user: resolveUserDisplayNameSync(userId, message),
                    channel: message.channel?.name || 'chat',
                    server: message.guild?.name || 'DM',
                    time: now.slice(11, 19),
                    date: now.slice(0, 10),
                    input: message.content || '',
                    match: [...matchGroups],
                    caller: describeCaller(message),
                },
                chat: {
                    maxInputs: cmd.metadata.maxUserInputs ?? DEFAULT_MAX_USER_INPUTS,
                    findFile: (ref) => {
                        const key = typeof ref === 'number' ? `&${ref}` : ref;
                        return Object.hasOwn(cmd.media, key) ? cmd.media[key].path : undefined;
                    },
                    send: async (kind, outgoing) => {
                        await this.sendTyped(kind, outgoing, message, userId);
                    },
                    prompt: async (text) => {
                        const content = checkMessageLength(text);
                        const outgoing = { content, files: [], embeds: [] };
                        await this.sendTyped('say', outgoing, message, userId);
                    },
                    waitForInput: () =>
                        this.waiting(userId, () => this.waitForUserInput(channelId, userId)),
                    waitForReaction: (outgoing, emojis) =>
                        this.waiting(userId, () =>
                            this.waitForReaction(outgoing, emojis, message, userId),
                        ),
                },
            });
        } catch (err: any) {
            const line = err instanceof CommandRuntimeError ? ` at line ${err.line}` : '';
            logger.warn(`User command "${name}" stopped${line}: ${err?.message ?? err}`);
            if (typeof message.reply !== 'function') return;

            const mayEdit = author === userId || cmd.coauthors?.includes(userId);
            if (err instanceof BudgetError) {
                // Everyone should know why nothing happens, but not after every message
                const last = this.lastBudgetNotice.get(channelId) ?? 0;
                if (Date.now() - last < BUDGET_NOTICE_MS) return;
                this.lastBudgetNotice.set(channelId, Date.now());
            } else if (!mayEdit) {
                return;
            }
            const reason = line ? err.message : 'An unexpected error happened.';
            await message
                .reply({
                    content: `⚠️ **${name}** stopped${line}: ${reason}`,
                    allowedMentions: { parse: [] },
                })
                .catch((e: any) => logger.warn(`Could not report an error in "${name}": ${e}`));
        }
    }

    /** Limits how many questions are open at the same time. */
    private async waiting<T>(userId: string, ask: () => Promise<T>): Promise<T> {
        const own = this.openQuestions.get(userId) ?? 0;
        const total = [...this.openQuestions.values()].reduce((sum, n) => sum + n, 0);
        if (own >= MAX_WAITS_PER_USER || total >= MAX_WAITS) {
            throw new CommandRuntimeError('Too many commands are waiting for an answer.');
        }
        this.openQuestions.set(userId, own + 1);
        try {
            return await ask();
        } finally {
            const left = this.openQuestions.get(userId)! - 1;
            if (left > 0) this.openQuestions.set(userId, left);
            else this.openQuestions.delete(userId);
        }
    }

    private async waitForReaction(
        outgoing: OutgoingMessage,
        emojis: string[],
        message: any,
        userId: string,
    ): Promise<string | null> {
        const { guild } = message;
        // The bot does not receive reactions in direct messages
        if (!guild) throw new CommandRuntimeError('askReaction() only works in servers.');
        for (const emoji of emojis) {
            const id = customEmojiId(emoji);
            if (id && !guild.emojis?.cache?.has(id)) {
                throw new CommandRuntimeError(`The emoji ${emoji} is not from this server.`);
            }
        }

        const sent = await this.sendTyped('say', outgoing, message, userId);
        const messageId: string = sent.id;
        return new Promise((resolve, reject) => {
            const finish = (settle: () => void) => {
                clearTimeout(timer);
                this.reactionWaits.delete(messageId);
                settle();
            };
            const timer = setTimeout(() => finish(() => resolve(null)), this.inputTimeoutMs);
            // Starts to listen before the reactions are added, so that a quick click is not missed
            this.reactionWaits.set(messageId, {
                userId,
                choices: new Map(emojis.map((e) => [emojiKey(e), e])),
                done: (choice) =>
                    finish(() =>
                        choice === null
                            ? reject(new CommandRuntimeError('The question was deleted.'))
                            : resolve(choice),
                    ),
            });
            const addReactions = async () => {
                for (const emoji of emojis) {
                    if (!this.reactionWaits.has(messageId)) return;
                    await sent.react(toReaction(emoji));
                }
            };
            addReactions().catch((err) => {
                // Does nothing if the user has answered already
                const reason = `The reactions could not be added (${err?.message ?? err})`;
                finish(() => reject(new CommandRuntimeError(reason)));
            });
        });
    }

    /** Returns whether the reaction was the answer to a question. */
    public handleReaction(reaction: any, user: any): boolean {
        const wait = this.reactionWaits.get(reaction?.message?.id);
        if (!wait || wait.userId !== user?.id) return false;
        const choice = wait.choices.get(reaction.emoji.id ?? emojiKey(reaction.emoji.name ?? ''));
        if (choice === undefined) return false;
        wait.done(choice);
        return true;
    }

    public handleMessageDelete(messageId: string): void {
        this.reactionWaits.get(messageId)?.done(null);
    }

    private async sendTyped(
        kind: SendKind,
        outgoing: OutgoingMessage,
        message: any,
        userId: string,
    ): Promise<any> {
        const clean = (text: string) => sanitizeMentions(text, message);
        const content = checkMessageLength(await clean(outgoing.content));
        const embeds: SentEmbed[] = [];
        const files: SentFile[] = [...outgoing.files];
        // Files in embeds are attached under a simple name, because Discord changes unusual ones
        const pictures = new Map<string, string>();
        const picture = (source?: EmbedPicture) => {
            if (!source?.path) return source?.url ? { url: source.url } : undefined;
            let name = pictures.get(source.path);
            if (!name) {
                name = `picture-${pictures.size + 1}${path.extname(source.path).toLowerCase()}`;
                pictures.set(source.path, name);
                files.push({ attachment: source.path, name });
            }
            return { url: `attachment://${name}` };
        };
        for (const embed of outgoing.embeds) {
            const { image, thumbnail, ...rest } = embed;
            const fields: SentEmbed['fields'] = [];
            for (const f of embed.fields) {
                fields.push({ ...f, name: await clean(f.name), value: await clean(f.value) });
            }
            embeds.push({
                ...rest,
                title: embed.title && (await clean(embed.title)),
                description: embed.description && (await clean(embed.description)),
                fields,
                ...(image && { image: picture(image) }),
                ...(thumbnail && { thumbnail: picture(thumbnail) }),
            });
        }

        const ctx = { userMention: resolveUserDisplayNameSync(userId, message) };
        try {
            return await this.dispatchOutput(kind, content, files, message, ctx, embeds);
        } catch (err: any) {
            throw new CommandRuntimeError(`The message could not be sent (${err?.message ?? err})`);
        }
    }

    private async executeCommand(
        cmd: UserCommandJson,
        message: any,
        matchGroups: string[],
    ): Promise<void> {
        const variables: Array<string | number> = new Array(10);
        const aliases = cmd.varAliases;

        const now = new Date();
        const userDisplayName =
            message.member?.displayName ||
            message.author?.displayName ||
            message.author?.globalName ||
            message.author?.username ||
            message.author?.tag ||
            'User';

        const persistence = this.storage.loadPersistence(cmd.metadata.name);
        let persistenceDirty = false;
        let pendingHideInitial:
            { key: string; scope: 'global' | 'user'; initialValue: string | number } | undefined;

        const ctx: EvaluationContext = {
            userMention: userDisplayName, // Non-pinging nickname / display name
            username: message.author?.username || message.author?.tag || 'User',
            userId: message.author?.id || '',
            channelName: message.channel?.name || 'chat',
            serverName: message.guild?.name || 'DM',
            timeStr: now.toISOString().split('T')[1].slice(0, 8),
            dateStr: now.toISOString().split('T')[0],
            input: message.content || '',
            matchGroups,
            variables,
            varAliases: aliases,
            resolveUserDisplayName: (id: string) => resolveUserDisplayNameSync(id, message),
            resolveRoleName: (id: string) => resolveRoleName(id, message),
            uncoverValue: (key: string, scope: 'global' | 'user') => {
                if (scope === 'global') {
                    if (key in persistence.global) {
                        return persistence.global[key];
                    }
                } else {
                    const userStore = persistence.users[ctx.userId];
                    if (userStore && key in userStore) {
                        return userStore[key];
                    }
                }
                if (
                    pendingHideInitial &&
                    pendingHideInitial.key === key &&
                    pendingHideInitial.scope === scope
                ) {
                    return pendingHideInitial.initialValue;
                }
                return undefined;
            },
        };

        const state: ExecutionState = {
            actionsRun: 0,
            maxActions: 100,
            inputsUsed: 0,
            stopped: false,
            thoughts: new Map<string, ThoughtGroup>(),
            persistence,
            markPersistenceDirty: () => {
                persistenceDirty = true;
            },
            setPendingHideInitial: (pending) => {
                pendingHideInitial = pending;
            },
        };
        try {
            await this.runActionSequence(cmd.actions, cmd, message, ctx, state);
        } finally {
            if (persistenceDirty) {
                this.storage.savePersistence(cmd.metadata.name, persistence);
            }
        }
    }

    private containsAskAction(actions: UserCommandAction[]): boolean {
        for (const action of actions) {
            if (action.type === 'ask') return true;
            if (action.type === 'ponder') {
                const ponderData = action.value as PonderData;
                if (ponderData?.branches?.some((b) => this.containsAskAction(b.actions))) {
                    return true;
                }
                if (ponderData?.otherwise && this.containsAskAction(ponderData.otherwise)) {
                    return true;
                }
            }
        }
        return false;
    }

    private waitForUserInput(channelId: string, userId: string): Promise<string | null> {
        const inputKey = `${channelId}:${userId}`;
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                if (this.pendingInputs.get(inputKey) === wrappedResolve) {
                    this.pendingInputs.delete(inputKey);
                }
                resolve(null);
            }, this.inputTimeoutMs);

            const wrappedResolve = (val: string | null) => {
                clearTimeout(timer);
                resolve(val);
            };

            this.pendingInputs.set(inputKey, wrappedResolve);
        });
    }

    private async runActionSequence(
        actions: UserCommandAction[],
        cmd: UserCommandJson,
        message: any,
        ctx: EvaluationContext,
        state: ExecutionState = {
            actionsRun: 0,
            maxActions: 100,
            inputsUsed: 0,
            stopped: false,
            thoughts: new Map(),
        },
    ): Promise<void> {
        for (const action of actions) {
            if (state.stopped) {
                return;
            }
            if (state.actionsRun >= state.maxActions) {
                logger.warn(
                    `Command "${cmd.metadata.name}" exceeded maximum action limit (${state.maxActions}). Stopping execution.`,
                );
                return;
            }
            state.actionsRun++;

            switch (action.type) {
                case 'memorize': {
                    const evaluatedValue = this.evaluateActionValue(action.value, ctx);
                    const slot = action.targetSlot ?? 0;
                    if (slot >= 0 && slot < 10) {
                        ctx.variables[slot] = evaluatedValue;
                    }
                    break;
                }
                case 'ask': {
                    const maxInputs = cmd.metadata.maxUserInputs ?? DEFAULT_MAX_USER_INPUTS;
                    if (state.inputsUsed >= maxInputs) {
                        logger.warn(
                            `Command "${cmd.metadata.name}" reached maximum user input limit (${maxInputs}). Stopping execution.`,
                        );
                        state.stopped = true;
                        return;
                    }
                    state.inputsUsed++;

                    const channelId = message.channel?.id || 'dm';
                    const authorId = message.author?.id || '';
                    const slot = action.targetSlot ?? 0;

                    const promptText = await sanitizeMentions(
                        interpolateString(action.askPrompt || '', ctx),
                        message,
                    );
                    if (promptText && message.channel?.send) {
                        await message.channel.send({
                            content: promptText,
                            allowedMentions: { parse: [] },
                        });
                    }

                    const firstReply = await this.waitForUserInput(channelId, authorId);
                    if (firstReply === null) {
                        state.stopped = true;
                        return;
                    }

                    let finalReply = firstReply;
                    if (action.askRegex) {
                        let reg: RegExp | null = null;
                        try {
                            reg = new RegExp(action.askRegex, action.askRegexFlags || '');
                        } catch (err) {
                            logger.error(
                                `Invalid ask validation regex in "${cmd.metadata.name}": ${err}`,
                            );
                        }

                        if (reg && !reg.test(firstReply)) {
                            const retryText = await sanitizeMentions(
                                interpolateString(
                                    action.askRetryMessage || 'Invalid input. Please try again.',
                                    ctx,
                                ),
                                message,
                            );
                            if (retryText && message.channel?.send) {
                                await message.channel.send({
                                    content: retryText,
                                    allowedMentions: { parse: [] },
                                });
                            }

                            const secondReply = await this.waitForUserInput(channelId, authorId);
                            if (secondReply === null || !reg.test(secondReply)) {
                                state.stopped = true;
                                return;
                            }
                            finalReply = secondReply;
                        }
                    }

                    if (slot >= 0 && slot < 10) {
                        ctx.variables[slot] = finalReply;
                    }
                    break;
                }
                case 'hide': {
                    if (state.persistence && action.hideKey) {
                        const scope = action.hideScope || 'global';
                        const key = action.hideKey;
                        const initVal = action.initialValue ?? 0;

                        state.setPendingHideInitial?.({
                            key,
                            scope,
                            initialValue: initVal,
                        });
                        const evaluatedValue = this.evaluateActionValue(action.value, ctx);
                        state.setPendingHideInitial?.(undefined);

                        if (scope === 'global') {
                            const globalLimit =
                                cmd.metadata.persistenceLimits?.global ??
                                DEFAULT_GLOBAL_PERSISTENCE_LIMIT;
                            const exists = key in state.persistence.global;
                            if (
                                !exists &&
                                Object.keys(state.persistence.global).length >= globalLimit
                            ) {
                                logger.warn(
                                    `Command "${cmd.metadata.name}" reached global persistence limit (${globalLimit}); cannot create store "${key}".`,
                                );
                            } else {
                                state.persistence.global[key] = evaluatedValue;
                                state.markPersistenceDirty?.();
                            }
                        } else {
                            const userId = ctx.userId || 'unknown';
                            const perUserLimit =
                                cmd.metadata.persistenceLimits?.perUser ??
                                DEFAULT_PER_USER_PERSISTENCE_LIMIT;

                            if (!state.persistence.users[userId]) {
                                while (state.persistence.userOrder.length >= perUserLimit) {
                                    const oldestUserId = state.persistence.userOrder.shift();
                                    if (oldestUserId) {
                                        delete state.persistence.users[oldestUserId];
                                    }
                                }
                                state.persistence.users[userId] = {};
                                state.persistence.userOrder.push(userId);
                            }

                            state.persistence.users[userId][key] = evaluatedValue;
                            state.markPersistenceDirty?.();
                        }
                    }
                    break;
                }
                case 'think': {
                    const thoughtName = action.thoughtName || '';
                    if (!state.thoughts.has(thoughtName)) {
                        state.thoughts.set(thoughtName, { texts: [], files: [] });
                    }
                    const group = state.thoughts.get(thoughtName)!;
                    const evaluated = this.evaluateActionValue(action.value, ctx);
                    const strVal = String(evaluated);
                    const trimmedRef = strVal.trim();
                    const mediaItem = cmd.media[trimmedRef];
                    if (mediaItem && mediaItem.path) {
                        group.files.push(mediaItem.path);
                    } else if (/^&\d+$/.test(trimmedRef)) {
                        logger.warn(
                            `Media file reference "${trimmedRef}" not found in command "${cmd.metadata.name}"`,
                        );
                    } else {
                        const sanitized = await sanitizeMentions(strVal, message);
                        if (sanitized) {
                            group.texts.push(sanitized);
                        }
                    }
                    break;
                }
                case 'say':
                case 'reply':
                case 'whisper':
                case 'send': {
                    const { content, files } = await this.resolveOutputPayload(
                        action,
                        cmd,
                        message,
                        ctx,
                        state,
                    );
                    await this.dispatchOutput(action.type, content, files, message, ctx);
                    break;
                }
                case 'embed': {
                    const embedData = action.value as EmbedData;
                    if (embedData) {
                        const rawTitle = embedData.title
                            ? interpolateString(embedData.title, ctx)
                            : undefined;
                        const rawDescription = embedData.description
                            ? interpolateString(embedData.description, ctx)
                            : undefined;
                        const title = rawTitle
                            ? await sanitizeMentions(rawTitle, message)
                            : undefined;
                        const description = rawDescription
                            ? await sanitizeMentions(rawDescription, message)
                            : undefined;
                        const colorHex = embedData.color
                            ? parseInt(embedData.color.replace('#', ''), 16)
                            : 0x6a5acd;

                        const fields = await Promise.all(
                            (embedData.fields || []).map(async (f) => ({
                                name: await sanitizeMentions(
                                    interpolateString(f.name, ctx),
                                    message,
                                ),
                                value: await sanitizeMentions(
                                    interpolateString(f.value, ctx),
                                    message,
                                ),
                                inline: f.inline ?? false,
                            })),
                        );

                        await message.channel.send({
                            embeds: [
                                {
                                    title,
                                    description,
                                    color: isNaN(colorHex) ? 0x6a5acd : colorHex,
                                    fields,
                                },
                            ],
                            allowedMentions: { parse: [] },
                        });
                    }
                    break;
                }
                case 'ponder': {
                    const ponderData = action.value as PonderData;
                    if (ponderData && ponderData.branches) {
                        let matchedBranch = false;
                        for (const branch of ponderData.branches) {
                            if (evaluateBooleanExpr(branch.condition, ctx)) {
                                matchedBranch = true;
                                await this.runActionSequence(
                                    branch.actions,
                                    cmd,
                                    message,
                                    ctx,
                                    state,
                                );
                                break;
                            }
                        }
                        if (!matchedBranch && ponderData.otherwise) {
                            await this.runActionSequence(
                                ponderData.otherwise,
                                cmd,
                                message,
                                ctx,
                                state,
                            );
                        }
                    }
                    break;
                }
                case 'pipeline': {
                    const pipeData = action.value as PipelineData;
                    if (pipeData) {
                        executePipeline(pipeData, ctx);
                    }
                    break;
                }
            }
        }
    }

    private async resolveOutputPayload(
        action: UserCommandAction,
        cmd: UserCommandJson,
        message: any,
        ctx: EvaluationContext,
        state: ExecutionState,
    ): Promise<{ content: string; files: string[] }> {
        if (
            typeof action.value === 'object' &&
            action.value !== null &&
            (action.value as ComplexValue).type === 'thought'
        ) {
            const thoughtName = (action.value as ComplexValue).thoughtName || '';
            const group = state.thoughts.get(thoughtName);
            return {
                content: group ? group.texts.join('\n') : '',
                files: group ? [...group.files] : [],
            };
        }

        if (action.files && action.files.length > 0) {
            const files: string[] = [];
            for (const ref of action.files) {
                const fileRef = String(this.evaluateActionValue(ref, ctx)).trim();
                const mediaItem = cmd.media[fileRef];
                if (mediaItem && mediaItem.path) {
                    files.push(mediaItem.path);
                } else {
                    logger.warn(
                        `Media file reference "${fileRef}" not found in command "${cmd.metadata.name}"`,
                    );
                }
            }

            let content = '';
            if (action.value !== '' && action.value !== undefined) {
                const rawContent = String(this.evaluateActionValue(action.value, ctx));
                content = await sanitizeMentions(rawContent, message);
            }
            return { content, files };
        }

        if (action.type === 'send') {
            const fileRef = String(this.evaluateActionValue(action.value, ctx)).trim();
            const mediaItem = cmd.media[fileRef];
            if (mediaItem && mediaItem.path) {
                return { content: '', files: [mediaItem.path] };
            }
            logger.warn(
                `Media file reference "${fileRef}" not found in command "${cmd.metadata.name}"`,
            );
            return { content: '', files: [] };
        }

        const rawContent = String(this.evaluateActionValue(action.value, ctx));
        const content = await sanitizeMentions(rawContent, message);
        return { content, files: [] };
    }

    private async dispatchOutput(
        actionType: ActionType,
        content: string,
        files: SentFile[],
        message: any,
        ctx: Pick<EvaluationContext, 'userMention'>,
        embeds: SentEmbed[] = [],
    ): Promise<any> {
        if (!content && files.length === 0 && embeds.length === 0) {
            return undefined;
        }

        const payload: any = { allowedMentions: { parse: [] } };
        if (content) payload.content = content;
        if (files.length > 0) payload.files = files;
        if (embeds.length > 0) payload.embeds = embeds;

        if (actionType === 'say' || actionType === 'send') {
            return message.channel.send(payload);
        }

        if (actionType === 'reply') {
            return message.reply(payload);
        }

        if (actionType === 'whisper') {
            const isInteraction =
                typeof message.isChatInputCommand === 'function' || Boolean(message.interaction);
            if (isInteraction) {
                try {
                    const ephemeralPayload = { ...payload, ephemeral: true };
                    if (message.replied || message.deferred) {
                        await message.followUp(ephemeralPayload);
                    } else {
                        await message.reply(ephemeralPayload);
                    }
                } catch (err: any) {
                    logger.error(`Could not send ephemeral whisper interaction: ${err}`);
                }
            } else {
                try {
                    await message.author.send(payload);
                } catch (dmError: any) {
                    logger.warn(
                        `Could not send DM whisper to user ${message.author?.id}: ${dmError}`,
                    );
                    await message.channel.send({
                        content: `*(Could not whisper to ${ctx.userMention}: DMs are disabled or blocked in Discord privacy settings)*`,
                        allowedMentions: { parse: [] },
                    });
                }
            }
        }
    }

    private evaluateActionValue(val: ActionValue, ctx: EvaluationContext): string | number {
        if (typeof val === 'string') {
            return interpolateString(val, ctx);
        }

        const complex = val as ComplexValue;
        if (!complex) return '';

        switch (complex.type) {
            case 'choice': {
                const choiceStr = evaluateChoice(complex.value || []);
                return interpolateString(choiceStr, ctx);
            }
            case 'random': {
                return evaluateRandom(complex.min ?? 1, complex.max ?? 10);
            }
            case 'calc': {
                const mathExpr = String(complex.value || '');
                return evaluateCalc(mathExpr, ctx.variables, ctx.varAliases, ctx.uncoverValue);
            }
            case 'remember': {
                const slot = complex.slot ?? 0;
                const v = ctx.variables[slot];
                return v !== undefined ? v : '';
            }
            case 'expr': {
                return evaluateExpression(String(complex.value || ''), ctx);
            }
            case 'literal': {
                return interpolateString(String(complex.value || ''), ctx);
            }
            default:
                return '';
        }
    }
}

/** What a command can know about the person who uses it. Only what every member can see in Discord. */
function describeCaller(message: any): ObjectValue {
    const { author, member } = message;
    const day = (date?: Date | null) => date?.toISOString().slice(0, 10);
    const avatar = member?.displayAvatarURL ?? author?.displayAvatarURL;
    return new ObjectValue(
        new Map([
            ['id', author?.id ?? ''],
            ['name', author?.username ?? 'User'],
            ['displayName', resolveUserDisplayNameSync(author?.id, message)],
            [
                'avatar',
                avatar?.call(member?.displayAvatarURL ? member : author, { size: 256 }) ?? '',
            ],
            ['createdAt', day(author?.createdAt) ?? ''],
            ['joinedAt', day(member?.joinedAt)],
        ]),
    );
}

export function resolveUserDisplayNameSync(userId: string, message?: any): string {
    if (message?.author?.id === userId) {
        return (
            message.member?.displayName ||
            message.author?.displayName ||
            message.author?.globalName ||
            message.author?.username ||
            'User'
        );
    }
    const member =
        message?.guild?.members?.cache?.get?.(userId) || message?.mentions?.members?.get?.(userId);
    if (member?.displayName) {
        return member.displayName;
    }
    const user =
        message?.mentions?.users?.get?.(userId) || message?.client?.users?.cache?.get?.(userId);
    if (user) {
        return user.displayName || user.globalName || user.username || 'User';
    }
    return `User_${userId}`;
}

export async function resolveUserDisplayName(userId: string, message?: any): Promise<string> {
    const syncName = resolveUserDisplayNameSync(userId, message);
    if (syncName && syncName !== `User_${userId}`) {
        return syncName;
    }

    if (message?.guild?.members?.fetch) {
        try {
            const member = await message.guild.members.fetch(userId);
            if (member?.displayName) {
                return member.displayName;
            }
        } catch {
            // Ignore fetch error
        }
    }

    if (message?.client?.users?.fetch) {
        try {
            const user = await message.client.users.fetch(userId);
            if (user) {
                return user.displayName || user.globalName || user.username || 'User';
            }
        } catch {
            // Ignore fetch error
        }
    }

    return syncName || `User_${userId}`;
}

export function resolveRoleName(roleId: string, message?: any): string {
    const role =
        message?.guild?.roles?.cache?.get?.(roleId) || message?.mentions?.roles?.get?.(roleId);
    if (role?.name) {
        return role.name;
    }
    return `Role_${roleId}`;
}

export async function sanitizeMentions(text: string, message?: any): Promise<string> {
    if (!text) return '';

    let sanitized = text.replace(/@everyone/g, '@\u200beveryone').replace(/@here/g, '@\u200bhere');

    const userMentionRegex = /<@!?(\d+)>/g;
    const matches = Array.from(sanitized.matchAll(userMentionRegex));
    for (const match of matches) {
        const fullTag = match[0];
        const userId = match[1];
        const displayName = await resolveUserDisplayName(userId, message);
        sanitized = sanitized.split(fullTag).join(displayName);
    }

    const roleMentionRegex = /<@&(\d+)>/g;
    const roleMatches = Array.from(sanitized.matchAll(roleMentionRegex));
    for (const match of roleMatches) {
        const fullTag = match[0];
        const roleId = match[1];
        const roleName = resolveRoleName(roleId, message);
        sanitized = sanitized.split(fullTag).join(roleName);
    }

    return sanitized;
}
