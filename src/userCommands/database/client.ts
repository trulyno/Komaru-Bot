import { ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../../logger';
import { CommandRuntimeError } from '../typed/values';
import { BudgetError } from '../typed/budgets';
import { DatabaseAnswer, DatabaseRequest } from './protocol';

const START_TIMEOUT_MS = 10000;
const QUERY_TIMEOUT_MS = 500;
const IDLE_MS = 5 * 60 * 1000;
const MAX_WAITING = 50;

/** Text of `process.ts` as JavaScript. The process gets it as text, so it needs no access to the bot's files. */
function processCode(): string {
    const file = path.join(__dirname, `process${path.extname(__filename)}`);
    const code = fs.readFileSync(file, 'utf-8');
    if (!file.endsWith('.ts')) return code;
    const ts = require('typescript') as typeof import('typescript');
    const { CommonJS } = ts.ModuleKind;
    const compilerOptions = { module: CommonJS, target: ts.ScriptTarget.ES2022 };
    return ts.transpileModule(code, { compilerOptions }).outputText;
}

/**
 * Runs queries in a separate process, one after the other. A thread would not be enough: SQLite cannot be stopped
 * inside of one, and it would share the bot's token and files.
 */
export class DatabaseClient {
    private child?: ChildProcess;
    private idleTimer?: NodeJS.Timeout;
    private queue: Promise<unknown> = Promise.resolve();
    private waiting = 0;
    private nextId = 1;

    constructor(private dir: string) {}

    /** Runs `job` when all earlier ones are done. Nothing else uses the database during that time. */
    public exclusive<T>(job: () => Promise<T>): Promise<T> {
        if (this.waiting >= MAX_WAITING) {
            const error = new CommandRuntimeError('The databases are busy. Try again in a moment.');
            return Promise.reject(error);
        }
        this.waiting++;
        const result = this.queue.then(job).finally(() => this.waiting--);
        this.queue = result.catch(() => undefined);
        return result;
    }

    /** Must only be called inside of `exclusive`. */
    public async send(
        request: DatabaseRequest,
        timeoutMs = QUERY_TIMEOUT_MS,
    ): Promise<Extract<DatabaseAnswer, { ok: true }>> {
        clearTimeout(this.idleTimer);
        const child = this.child ?? (await this.start());
        const id = this.nextId++;
        const answer = this.next(child, timeoutMs);
        child.send({ id, request });
        const result = (await answer) as DatabaseAnswer | undefined;
        if (!result || result.id !== id) {
            this.close();
            throw new CommandRuntimeError('This query took too long.');
        }
        this.idleTimer = setTimeout(() => this.close(), IDLE_MS);
        this.idleTimer.unref();

        if (result.ok) return result;
        if (result.budget) throw new BudgetError(result.message);
        if (result.known) throw new CommandRuntimeError(result.message);
        logger.error(`Database query failed: ${result.message}`);
        throw new CommandRuntimeError('The database had an unexpected error.');
    }

    /** SQLite undoes a write that was cut off, so this is safe at any time. */
    public close(): void {
        clearTimeout(this.idleTimer);
        this.child?.kill('SIGKILL');
        this.child = undefined;
    }

    private async start(): Promise<ChildProcess> {
        fs.mkdirSync(this.dir, { recursive: true });
        // The permissions are checked against the real path
        const dir = fs.realpathSync(this.dir);
        const child = spawn(
            process.execPath,
            [
                '--permission',
                `--allow-fs-read=${dir}`,
                `--allow-fs-write=${dir}`,
                '--disable-warning=ExperimentalWarning',
                '--max-old-space-size=128',
                '--input-type=commonjs',
                '-e',
                processCode(),
            ],
            { env: {}, cwd: dir, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
        );
        this.child = child;
        child.stderr!.on('data', (text) =>
            logger.error(`Database process: ${String(text).trim()}`),
        );
        child.on('error', (err) => logger.error(`Database process: ${err}`));
        child.on('exit', () => {
            if (this.child === child) this.child = undefined;
        });
        // The bot can stop while this is idle
        child.unref();
        (child.stderr as unknown as { unref(): void }).unref();

        if ((await this.next(child, START_TIMEOUT_MS)) !== 'ready') {
            this.close();
            throw new Error('The database process did not start');
        }
        return child;
    }

    /** Waits for one message. Resolves to undefined after the timeout. */
    private next(child: ChildProcess, timeoutMs: number): Promise<unknown> {
        return new Promise((resolve, reject) => {
            child.channel?.ref();
            const done = (finish: () => void) => {
                clearTimeout(timer);
                child.off('message', onMessage);
                child.off('exit', onExit);
                child.off('error', onExit);
                child.channel?.unref();
                finish();
            };
            const onMessage = (value: unknown) => done(() => resolve(value));
            const onExit = () => done(() => reject(new Error('The database process stopped')));
            const timer = setTimeout(() => done(() => resolve(undefined)), timeoutMs);
            child.on('message', onMessage);
            child.on('exit', onExit);
            child.on('error', onExit);
        });
    }
}
