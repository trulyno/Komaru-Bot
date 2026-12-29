import fs from 'node:fs';
import { logger } from '../logger';
import { parseUserCommand } from './parser';
import { QuotaManager } from './quotaManager';
import { UserCommandStorage } from './storage';
import { TriggerPool } from './triggerPool';
import { attachedFiles, buildTypedCommand, formatCompileErrors } from './typed/commandFile';
import { compilerClient } from './typed/compilerClient';
import { CompileRequest, TriggerInput } from './typed/program';
import {
    DefinitionScan,
    isQuickCommand,
    parseQuickCommand,
    scanContinuation,
    scanDefinition,
    stripBotMention,
} from './typed/source';
import { PendingSession, TriggerScope, UserCommandJson } from './types';
import { sendAuditLog, canAdministrate } from '../services/auditLogService';
import { config } from '../config';

interface CodePart {
    code: string;
    attachments: Attachment[];
}

interface Attachment {
    name: string;
    url: string;
    size: number;
}

interface TypedSession {
    parts: CodePart[];
    createdAt: number;
}

interface DownloadedFile {
    filename: string;
    url: string;
    buffer?: Buffer;
}

const COMMAND_EXAMPLE =
    '@Komaru\n\\`\\`\\`ts\ncommand({ trigger: "!hello" });\n\nreply("Hello!");\n\\`\\`\\`';
const QUICK_USAGE =
    'Usage:\n```text\n!qt <trigger>\nThe reply, on one or more lines\n```\nYou can also attach files instead of writing a reply. For a trigger that only works for you, use `!qt --me <trigger>`.';

export class SessionManager {
    private sessions: Map<string, PendingSession> = new Map();
    // Typed commands that continue in another message, by channel and author
    private typedSessions: Map<string, TypedSession> = new Map();
    // Session timeout (5 minutes)
    private readonly SESSION_TIMEOUT_MS = 5 * 60 * 1000;

    constructor(
        private storage: UserCommandStorage,
        private triggerPool: TriggerPool,
        private quotaManager: QuotaManager,
    ) {}

    public async handleMessage(message: any, botId: string): Promise<boolean> {
        if (!message || !message.content || message.author?.bot) {
            return false;
        }

        const authorId = message.author.id;
        const isMentioned =
            message.mentions?.has?.(botId) ||
            message.content.includes(`<@${botId}>`) ||
            message.content.includes(`<@!${botId}>`);
        if (await this.handleTyped(message, botId, isMentioned)) {
            return true;
        }

        const activeSession = this.sessions.get(authorId);

        // If not mentioned and no active session, ignore
        if (!isMentioned && !activeSession) {
            return false;
        }

        // Check if user is restricted
        if (this.quotaManager.isUserRestricted(authorId)) {
            if (isMentioned) {
                await message.reply(
                    '❌ You are currently restricted by an admin from creating user commands.',
                );
            }
            return true;
        }

        // Clean content (strip bot mention if present)
        let cleanedContent = message.content;
        if (isMentioned) {
            cleanedContent = cleanedContent.replace(new RegExp(`<@!?${botId}>`, 'g'), '').trim();
        }

        // Check for session timeout
        if (activeSession && Date.now() - activeSession.createdAt > this.SESSION_TIMEOUT_MS) {
            this.sessions.delete(authorId);
            logger.info(`Expired multi-message command session for user ${authorId}`);
        }

        const session: PendingSession = this.sessions.get(authorId) || {
            authorId,
            lines: [],
            media: [],
            createdAt: Date.now(),
        };

        // Collect attached files from this message if any
        if (message.attachments && message.attachments.size > 0) {
            for (const [, attachment] of message.attachments) {
                try {
                    // Fetch buffer if URL is available or mock in tests
                    const response = await fetch(attachment.url);
                    const arrayBuf = await response.arrayBuffer();
                    const buffer = Buffer.from(arrayBuf);
                    session.media.push({
                        filename: attachment.name || `file_${session.media.length + 1}`,
                        url: attachment.url,
                        buffer,
                    });
                } catch (err) {
                    logger.error(`Failed to download attachment ${attachment.name}: ${err}`);
                }
            }
        }

        // Check if message has multi-message continuation token `~~~`
        const hasContinuation = cleanedContent.includes('~~~');
        const lineContent = cleanedContent.replace(/~~~/g, '').trim();

        const channelId = message.channel?.id || '';
        const channelName = message.channel?.name || '';
        const isOwner = Boolean(config.env.botOwnerId && authorId === config.env.botOwnerId);
        const isAdmin = canAdministrate(message.member);
        const channelAllowed = this.quotaManager
            .getConfigStore()
            .isCreationAllowedInChannel(channelId, channelName);

        if (lineContent) {
            session.lines.push(lineContent);
        }

        if (hasContinuation) {
            if (!isAdmin && !isOwner && !channelAllowed) {
                const allowedList = this.quotaManager
                    .getConfigStore()
                    .formatAllowedCreationChannels();
                await message.reply(
                    `❌ Creating user commands is only allowed in the following channel(s): ${allowedList}.`,
                );
                return true;
            }
            // Store session and wait for next message
            this.sessions.set(authorId, session);
            logger.info(`User ${authorId} started/continued multi-message command session.`);
            return true;
        }

        // Final message in definition session!
        this.sessions.delete(authorId);
        const fullRawDefinition = session.lines.join('\n');

        if (!fullRawDefinition.trim()) {
            return false;
        }

        // Check if full raw definition looks like a command definition (contains 'when ' or starts with 'qt')
        const lowerDef = fullRawDefinition.trim().toLowerCase();
        if (!lowerDef.includes('when ') && !lowerDef.startsWith('qt')) {
            // Normal ping or non-command message, silently ignore per spec
            return false;
        }

        if (!isAdmin && !isOwner && !channelAllowed) {
            const allowedList = this.quotaManager.getConfigStore().formatAllowedCreationChannels();
            await message.reply(
                `❌ Creating user commands is only allowed in the following channel(s): ${allowedList}.`,
            );
            return true;
        }

        try {
            const mediaForParser = session.media.map((m) => ({
                filename: m.filename,
                path: m.url,
            }));

            const cmdJson = parseUserCommand(fullRawDefinition, authorId, mediaForParser);

            // Normalize category against registered categories
            const normalizedCat = this.quotaManager
                .getConfigStore()
                .normalizeCategory(cmdJson.metadata.category);
            cmdJson.metadata.category = normalizedCat;

            return await this.finishRegistration(
                message,
                cmdJson,
                fullRawDefinition,
                session.media,
            );
        } catch (error) {
            logger.error(`Failed to parse/register user command from ping: ${error}`);
            // Do not display errors on invalid pings as per spec
            return false;
        }
    }

    /** Handles `!qt` and commands in the typed syntax. Returns false if the message is neither. */
    private async handleTyped(message: any, botId: string, isMentioned: boolean): Promise<boolean> {
        const text = stripBotMention(message.content, botId).trim();
        const sessionKey = `${message.channel?.id || 'dm'}:${message.author.id}`;

        if (isQuickCommand(text)) {
            if (await this.mayCreate(message)) await this.registerQuick(message, text);
            return true;
        }

        let scan: DefinitionScan = isMentioned ? scanDefinition(text) : { kind: 'none' };
        let session: TypedSession | undefined;
        if (scan.kind === 'none') {
            session = this.typedSessions.get(sessionKey);
            if (session && Date.now() - session.createdAt > this.SESSION_TIMEOUT_MS) {
                this.typedSessions.delete(sessionKey);
                session = undefined;
            }
            if (session) scan = scanContinuation(text);
        }
        if (scan.kind === 'none') return false;
        if (!(await this.mayCreate(message))) return true;

        if (scan.kind === 'invalid') {
            const problem = {
                'no-code-block': 'Commands must be in a code block, like this:',
                'open-code-block': 'The code block is not closed. It must end with ``` like this:',
                'extra-text': 'Remove the text around the code block and send the command again:',
            }[scan.reason];
            await replyQuietly(message, `❌ Command not saved. ${problem}\n${COMMAND_EXAMPLE}`);
            return true;
        }

        session ??= { parts: [], createdAt: Date.now() };
        session.parts.push({ code: scan.code, attachments: readAttachments(message) });
        if (scan.continues) {
            this.typedSessions.set(sessionKey, session);
            return true;
        }
        this.typedSessions.delete(sessionKey);

        const origin = session.parts.flatMap((part, i) =>
            part.code.split('\n').map((line, n) => ({ message: i + 1, line: n + 1, text: line })),
        );
        const source = session.parts.map((p) => p.code).join('\n');
        const attachments = uniqueNames(session.parts.flatMap((p) => p.attachments));
        const files = attachments.map((a) => a.name);
        await this.registerTyped(message, {
            request: {
                kind: 'command',
                source,
                files,
                library: this.triggerPool.services.libraryFor(source),
            },
            raw: source,
            origin,
            attachments,
            defaults: { name: `Cmd-${Date.now()}`, description: 'User defined command' },
        });
        return true;
    }

    private async registerQuick(message: any, text: string): Promise<void> {
        const quick = parseQuickCommand(text);
        const attachments = uniqueNames(readAttachments(message));
        if (!quick.trigger.value || (!quick.body && attachments.length === 0)) {
            await replyQuietly(message, `❌ Command not saved. ${QUICK_USAGE}`);
            return;
        }
        if (quick.trigger.type === 'regex') {
            try {
                new RegExp(quick.trigger.value, 'i');
            } catch (err: any) {
                await replyQuietly(message, `❌ Command not saved. ${err.message}`);
                return;
            }
        }
        await this.registerTyped(message, {
            request: {
                kind: 'quick',
                body: quick.body,
                files: attachments.map((a) => a.name),
            },
            raw: text,
            origin: quick.body.split('\n').map((line, i) => ({
                message: 1,
                line: i + 1 + quick.bodyOffset,
                text: line,
            })),
            attachments,
            defaults: { name: `qt-${Date.now()}`, description: 'Quick created command' },
            trigger: { ...quick.trigger, scope: quick.onlyMe ? 'author' : 'everyone' },
        });
    }

    private async registerTyped(
        message: any,
        input: {
            request: CompileRequest;
            raw: string;
            origin: Array<{ message: number; line: number; text: string }>;
            attachments: Attachment[];
            defaults: { name: string; description: string };
            trigger?: TriggerInput & { scope: TriggerScope };
        },
    ): Promise<void> {
        const authorId = message.author.id;
        try {
            const compiled = await compilerClient.compile(input.request);
            if (!compiled.ok) {
                await replyQuietly(message, formatCompileErrors(compiled.errors, input.origin));
                return;
            }
            const cmd = buildTypedCommand(compiled, input.raw, {
                author: authorId,
                ...input.defaults,
            });
            if (input.trigger) cmd.trigger = input.trigger;
            cmd.metadata.category = this.quotaManager
                .getConfigStore()
                .normalizeCategory(cmd.metadata.category);

            // Checked before downloading, so that huge files are never loaded
            const size = input.attachments.reduce((sum, a) => sum + a.size, 0);
            const quota = this.quotaManager.checkQuota(authorId, message.member, size);
            if (!quota.allowed) {
                await replyQuietly(message, `❌ Command not saved: ${quota.reason}`);
                return;
            }
            const media: DownloadedFile[] = [];
            for (const { name, url } of input.attachments) {
                const response = await fetch(url);
                if (!response.ok) throw new Error(`Could not download ${name}`);
                const buffer = Buffer.from(await response.arrayBuffer());
                media.push({ filename: name, url, buffer });
            }
            await this.finishRegistration(message, cmd, input.raw, media);
        } catch (err) {
            logger.error(`Failed to register typed user command: ${err}`);
            await replyQuietly(message, '❌ Command not saved: an unexpected error happened.');
        }
    }

    /** Compiles a command again with the newest version of every module. Returns false if there is none. */
    public async updateImports(message: any, name: string): Promise<boolean> {
        const cmd = this.storage.getCommand(name);
        const source = this.storage.getRawCommand(name);
        if (!cmd || source === null) return false;
        const outdated = cmd.needs?.modules.some(
            (m) =>
                m.version !== undefined &&
                m.version !== this.triggerPool.services.library.latestVersion(m.name),
        );
        if (!outdated) {
            await replyQuietly(
                message,
                `**${cmd.metadata.name}** already uses the newest modules.`,
            );
            return true;
        }
        if (!(await this.mayCreate(message))) return true;

        const compiled = await compilerClient.compile({
            kind: 'command',
            source,
            files: attachedFiles(cmd),
            library: this.triggerPool.services.libraryFor(source),
        });
        if (!compiled.ok) {
            const origin = source.split('\n').map((text, i) => ({ message: 1, line: i + 1, text }));
            await replyQuietly(message, formatCompileErrors(compiled.errors, origin));
            return true;
        }
        const { description } = cmd.metadata;
        const updated = buildTypedCommand(compiled, source, {
            author: message.author.id,
            name: cmd.metadata.name,
            description,
        });
        updated.metadata.name = cmd.metadata.name;
        updated.metadata.category = cmd.metadata.category;
        const media = attachedFiles(cmd).map((filename) => ({
            filename,
            url: '',
            buffer: fs.readFileSync(cmd.media[filename].path),
        }));
        await this.finishRegistration(message, updated, source, media);
        return true;
    }

    /** Checks whether the author can create commands in this channel, and says so if not. */
    private async mayCreate(message: any): Promise<boolean> {
        const authorId = message.author.id;
        if (this.quotaManager.isUserRestricted(authorId)) {
            await replyQuietly(
                message,
                '❌ You are currently restricted by an admin from creating user commands.',
            );
            return false;
        }
        const configStore = this.quotaManager.getConfigStore();
        const isOwner = Boolean(config.env.botOwnerId && authorId === config.env.botOwnerId);
        const { id = '', name = '' } = message.channel ?? {};
        if (
            isOwner ||
            canAdministrate(message.member) ||
            configStore.isCreationAllowedInChannel(id, name)
        ) {
            return true;
        }
        const allowed = configStore.formatAllowedCreationChannels();
        await replyQuietly(
            message,
            `❌ Creating user commands is only allowed in the following channel(s): ${allowed}.`,
        );
        return false;
    }

    /** Checks and saves a parsed command of either syntax. Always replies. */
    private async finishRegistration(
        message: any,
        cmdJson: UserCommandJson,
        raw: string,
        media: DownloadedFile[],
    ): Promise<boolean> {
        const authorId = message.author.id;
        const isOwner = Boolean(config.env.botOwnerId && authorId === config.env.botOwnerId);
        const isAdmin = canAdministrate(message.member);
        const isTyped = cmdJson.syntax === 2;
        const reply = (content: string) =>
            isTyped ? replyQuietly(message, content) : message.reply(content);

        // Names become file names, so they must stay inside the storage folder
        if (/[/\\]/.test(cmdJson.metadata.name)) {
            await reply('❌ Command names cannot contain slashes.');
            return true;
        }

        // Only people who may edit a command can replace it
        const newName = cmdJson.metadata.name.toLowerCase();
        const existing = this.triggerPool
            .getAllCommands()
            .find((c) => c.metadata.name.toLowerCase() === newName);
        if (existing) {
            const { author, name, persistenceLimits, maxUserInputs } = existing.metadata;
            const mayEdit = author === authorId || existing.coauthors?.includes(authorId);
            if (!mayEdit && !isAdmin && !isOwner) {
                await reply(
                    `❌ Cannot register command **${name}**: a command with this name already exists. Only its author, its coauthors and admins can replace it.`,
                );
                return true;
            }
            // Keeps the author and what admins have set
            Object.assign(cmdJson.metadata, { author, name, raw: `${name}.md` });
            if (persistenceLimits) cmdJson.metadata.persistenceLimits = persistenceLimits;
            if (maxUserInputs !== undefined) cmdJson.metadata.maxUserInputs = maxUserInputs;
        }

        const { services } = this.triggerPool;
        const label = { module: 'Module', endpoint: 'Endpoint', command: 'Command' }[
            cmdJson.kind ?? 'command'
        ];
        const problem = services.problemWith(cmdJson, existing, authorId);
        if (problem) {
            await reply(`❌ ${label} **${cmdJson.metadata.name}** not saved: ${problem}`);
            return true;
        }

        // Check trigger / alias collision with existing commands
        const conflictingCmd = cmdJson.kind
            ? undefined
            : this.triggerPool.findConflictingCommand(
                  cmdJson.trigger,
                  [...(cmdJson.aliases || []), ...(cmdJson.regexAliases || []).map((a) => a.value)],
                  cmdJson.metadata.name,
              );
        if (
            conflictingCmd &&
            conflictingCmd.metadata.name.toLowerCase() !== cmdJson.metadata.name.toLowerCase()
        ) {
            await reply(
                `❌ Cannot register command **${cmdJson.metadata.name}**: trigger or alias \`${cmdJson.trigger.value}\` is already used by command **${conflictingCmd.metadata.name}**.`,
            );
            return true;
        }

        // Calculate incoming bytes (raw text + json text + media buffers)
        const rawBytes = Buffer.byteLength(raw, 'utf-8');
        const jsonBytes = Buffer.byteLength(JSON.stringify(cmdJson), 'utf-8');
        const mediaBytes = media.reduce((acc, m) => acc + (m.buffer ? m.buffer.length : 0), 0);
        const incomingBytes = rawBytes + jsonBytes + mediaBytes;

        // Check quota
        const quotaCheck = this.quotaManager.checkQuota(authorId, message.member, incomingBytes);
        if (!quotaCheck.allowed) {
            await reply(
                `❌ Cannot register command **${cmdJson.metadata.name}**: ${quotaCheck.reason}`,
            );
            return true;
        }

        // Determine if creator is approved or admin
        const isApproved = this.quotaManager.getConfigStore().isApprovedCreator(authorId);
        const autoApprove = isOwner || isAdmin || isApproved;

        const wanted = !isTyped || cmdJson.metadata.enabled !== false;
        cmdJson.metadata.enabled = autoApprove && wanted;
        const setupProblem = cmdJson.metadata.enabled ? await services.approve(cmdJson) : undefined;
        if (setupProblem) cmdJson.metadata.enabled = false;
        const usesText = services.describeNeeds(cmdJson);
        const uses = usesText ? [{ name: 'Uses', value: usesText }] : [];
        const trigger = cmdJson.kind
            ? { name: 'Type', value: label }
            : { name: 'Trigger', value: `\`${cmdJson.trigger.value}\` (${cmdJson.trigger.type})` };

        // Save command and attachments
        const mediaBuffers = media
            .filter((m) => m.buffer)
            .map((m) => ({ filename: m.filename, buffer: m.buffer! }));

        this.storage.saveCommand(cmdJson, raw, mediaBuffers);
        this.triggerPool.registerCommand(cmdJson);

        if (autoApprove) {
            await sendAuditLog(
                message.guild,
                'User Command Created (Auto-Approved)',
                `User command **${cmdJson.metadata.name}** was created by an approved creator / admin.`,
                [
                    { name: 'Command', value: `**${cmdJson.metadata.name}**` },
                    { name: 'Category', value: cmdJson.metadata.category || 'General' },
                    { name: 'Author', value: `<@${authorId}> (${authorId})` },
                    trigger,
                    ...uses,
                    {
                        name: 'Status',
                        value: setupProblem
                            ? `⚠️ Off: ${setupProblem}`
                            : wanted
                              ? '✅ Enabled'
                              : '⏸️ Disabled by its author',
                    },
                ],
            );
            if (setupProblem) {
                await reply(
                    `⚠️ ${label} **${cmdJson.metadata.name}** was saved, but is off: ${setupProblem}`,
                );
                return true;
            }
            const version = cmdJson.kind && services.library.latestVersion(cmdJson.metadata.name);
            if (cmdJson.kind && wanted) {
                await reply(
                    `✅ ${label} **${cmdJson.metadata.name}** is ready (version ${version}).${cmdJson.kind === 'module' ? ' Commands that already use it keep their version until you update them with `!cmd_update_imports <name>`.' : ''}`,
                );
                return true;
            }
            await reply(
                `✅ ${label} **${cmdJson.metadata.name}** [${cmdJson.metadata.category}] ${wanted ? 'registered and enabled successfully!' : 'registered. It is disabled, as set in its settings.'}`,
            );
        } else {
            await sendAuditLog(
                message.guild,
                'User Command Submitted (Pending Review)',
                `A new user command **${cmdJson.metadata.name}** was submitted and requires admin review.`,
                [
                    { name: 'Command', value: `**${cmdJson.metadata.name}**` },
                    { name: 'Category', value: cmdJson.metadata.category || 'General' },
                    { name: 'Author', value: `<@${authorId}> (${authorId})` },
                    trigger,
                    ...uses,
                    { name: 'Status', value: '⏳ Disabled (Pending Review)' },
                    {
                        name: 'Action',
                        value: `Use \`/usercmd_enable name:${cmdJson.metadata.name}\` to enable, or \`/usercmd_delete name:${cmdJson.metadata.name}\` to reject.`,
                    },
                ],
            );
            await reply(
                `⏳ ${label} **${cmdJson.metadata.name}** [${cmdJson.metadata.category}] submitted and queued for admin review before it can be used.${cmdJson.kind && services.library.latestVersion(cmdJson.metadata.name) ? ' The last approved version stays in use until then.' : ''}`,
            );
        }

        return true;
    }
}

/** Replies without notifying anyone, because these replies repeat text written by users. */
async function replyQuietly(message: any, content: string): Promise<void> {
    await message.reply({ content, allowedMentions: { parse: [] } });
}

function readAttachments(message: any): Attachment[] {
    return Array.from(message.attachments?.values?.() ?? []).map((a: any) => ({
        name: a.name || 'file',
        url: a.url,
        size: a.size ?? 0,
    }));
}

/** Discord often gives pasted images the same name, and names must be unique and safe on disk. */
function uniqueNames(attachments: Attachment[]): Attachment[] {
    const used = new Set<string>();
    return attachments.map((a) => {
        const safe = a.name.replace(/[/\\\p{Cc}]/gu, '_').replace(/^[.&]+/, '') || 'file';
        const dot = safe.lastIndexOf('.');
        const [base, ext] = dot > 0 ? [safe.slice(0, dot), safe.slice(dot)] : [safe, ''];
        let name = safe;
        for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base}-${i}${ext}`;
        used.add(name.toLowerCase());
        return { ...a, name };
    });
}
