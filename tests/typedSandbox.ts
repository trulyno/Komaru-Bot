import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { ConfigStore } from '../src/userCommands/configStore';
import { QuotaManager } from '../src/userCommands/quotaManager';
import { SessionManager } from '../src/userCommands/sessionManager';
import { UserCommandStorage } from '../src/userCommands/storage';
import { TriggerPool } from '../src/userCommands/triggerPool';
import { buildTypedCommand } from '../src/userCommands/typed/commandFile';
import { compile } from '../src/userCommands/typed/compiler';
import { CompileLibrary, CompileOutput, LIMITS } from '../src/userCommands/typed/program';
import { UserCommandMetadata } from '../src/userCommands/types';

export const BOT = 'bot123';
export const FENCE = '```';
export const fenced = (code: string, lang = 'ts') => `${FENCE}${lang}\n${code}\n${FENCE}`;
export const FILES = ['cat.png', 'dog.png'];

export function compiled(source: string, files = FILES, library?: CompileLibrary): CompileOutput {
    const result = compile({ kind: 'command', source, files, library });
    assert.ok(result.ok, `${source}\n${JSON.stringify(result)}`);
    return result;
}

export function problems(source: string, files = FILES, library?: CompileLibrary) {
    const result = compile({ kind: 'command', source, files, library });
    assert.ok(!result.ok, `Should have been rejected:\n${source}`);
    return result.errors;
}

/** Compiles statements below a minimal `command(...)` call on line 1. */
export const body = (code: string) => `command({ trigger: "!t" });\n${code}`;

type PoolOptions = ConstructorParameters<typeof TriggerPool>[2];

export class Sandbox {
    public dir = fs.mkdtempSync(path.join(__dirname, 'temp_typed_'));
    public storage = new UserCommandStorage(path.join(this.dir, 'commands'));
    public config = new ConfigStore(path.join(this.dir, 'config'));
    public pool: TriggerPool;
    public sessions: SessionManager;
    /** Everything the bot sent, as `kind:text` */
    public sent: string[] = [];
    public payloads: any[] = [];
    /** Reactions that the bot has added, as `message:emoji` */
    public reactions: string[] = [];
    public onReact = (id: string, emoji: string) => void this.reactions.push(`${id}:${emoji}`);
    private messageCount = 0;

    constructor(options: PoolOptions = {}) {
        this.pool = new TriggerPool(this.storage, this.config, {
            databaseDir: path.join(this.dir, 'databases'),
            ...options,
        });
        const quotas = new QuotaManager(this.config, this.storage);
        this.sessions = new SessionManager(this.storage, this.pool, quotas);
    }

    public add(source: string, meta: Partial<UserCommandMetadata> = {}, name = 'test'): void {
        const library = this.pool.services.libraryFor(source);
        const cmd = buildTypedCommand(compiled(source, FILES, library), source, {
            author: meta.author ?? '900',
            name,
            description: '',
        });
        Object.assign(cmd.metadata, { cooldown: 0, ...meta });
        this.storage.saveCommand(
            cmd,
            source,
            FILES.map((filename) => ({ filename, buffer: Buffer.from(filename) })),
        );
        this.pool.loadFromStorage();
    }

    public message(content: string, extra: any = {}): any {
        const { userId = 'u1', admin = false, attachments = [], channel = 'chan', ...rest } = extra;
        const record = (kind: string) => async (payload: any) => {
            this.payloads.push(payload);
            const files = (payload.files ?? []).map(
                (f: any) => `[${typeof f === 'string' ? path.basename(f) : f.name}]`,
            );
            const text = typeof payload === 'string' ? payload : (payload.content ?? '');
            this.sent.push(`${kind}:${text}${files.join('')}`);
            const id = `m${++this.messageCount}`;
            return { id, react: async (emoji: string) => this.onReact(id, emoji) };
        };
        return {
            content,
            author: { id: userId, bot: false, username: 'Tester', send: record('whisper') },
            member: { displayName: 'Tester', permissions: { has: () => admin } },
            mentions: { has: (id: string) => content.includes(`<@${id}>`) },
            attachments: new Map(attachments.map((a: any, i: number) => [String(i), a])),
            channel: { id: channel, name: 'general', send: record('say') },
            guild: { name: 'Guild', members: { cache: new Map() }, roles: { cache: new Map() } },
            reply: record('reply'),
            ...rest,
        };
    }

    public async trigger(content: string, extra: any = {}): Promise<string[]> {
        this.sent = [];
        this.payloads = [];
        await this.pool.handleMessage(this.message(content, extra));
        return this.sent;
    }

    /** Runs statements and returns what was sent. Errors are shown, because the author runs it. */
    public run(code: string, meta: Partial<UserCommandMetadata> = {}): Promise<string[]> {
        this.add(body(code), meta);
        return this.trigger('!t', { userId: '900' });
    }

    public async register(content: string, extra: any = {}): Promise<string> {
        this.sent = [];
        this.payloads = [];
        await this.sessions.handleMessage(this.message(content, extra), BOT);
        return this.sent.join('\n');
    }

    /** Registers code as someone whose commands are approved at once, and expects it to work. */
    public async publish(source: string, userId = '900'): Promise<string> {
        const answer = await this.register(`<@${BOT}>\n${fenced(source)}`, { userId, admin: true });
        assert.match(answer, /^reply:✅/, source);
        return answer;
    }

    /** Sends a trigger as the author of `publish`, so that errors are shown. Ignores cooldowns. */
    public use(content: string, userId = '900'): Promise<string[]> {
        (this.pool as any).cooldowns.clear();
        return this.trigger(content, { userId });
    }

    public close(): void {
        this.pool.services.close();
        fs.rmSync(this.dir, { recursive: true, force: true });
    }
}

export async function withSandbox(
    fn: (box: Sandbox) => Promise<void>,
    options?: PoolOptions,
): Promise<void> {
    const box = new Sandbox(options);
    try {
        await fn(box);
    } finally {
        box.close();
    }
}

export const until = async (condition: () => boolean) => {
    for (let i = 0; i < 200 && !condition(); i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(condition(), 'Timed out while waiting');
};
