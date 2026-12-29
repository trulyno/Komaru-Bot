import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { logger } from '../../logger';
import { CompileRequest, CompileResult, LIMITS } from './program';

const START_TIMEOUT_MS = 30000;
const IDLE_MS = 60000;

/**
 * Runs the compiler in a worker thread, one command at a time, so that a slow check can be stopped and
 * never blocks the bot. The worker is closed when it has been idle, because the compiler needs a lot of
 * memory.
 */
export class CompilerClient {
    private worker?: Worker;
    private idleTimer?: NodeJS.Timeout;
    private queue: Promise<unknown> = Promise.resolve();

    public compile(request: CompileRequest): Promise<CompileResult> {
        const job = this.queue.then(() => this.run(request));
        this.queue = job.catch(() => undefined);
        return job;
    }

    public close(): void {
        clearTimeout(this.idleTimer);
        void this.worker?.terminate();
        this.worker = undefined;
    }

    private async run(request: CompileRequest): Promise<CompileResult> {
        clearTimeout(this.idleTimer);
        const fail = (message: string): CompileResult => {
            this.close();
            return { ok: false, errors: [{ line: 1, message }] };
        };

        try {
            const worker = this.worker ?? (await this.start());
            worker.ref();
            const answer = this.next(worker, LIMITS.compileMs);
            worker.postMessage(request);
            const result = (await answer) as CompileResult | undefined;
            if (!result) return fail('This command is too complex to check. Make it simpler.');

            worker.unref();
            this.idleTimer = setTimeout(() => this.close(), IDLE_MS);
            this.idleTimer.unref();
            return result;
        } catch (err) {
            logger.error(`User command compiler failed: ${err}`);
            return fail('This command could not be checked. Please try again or make it simpler.');
        }
    }

    private async start(): Promise<Worker> {
        const file = path.join(__dirname, `worker${path.extname(__filename)}`);
        const resourceLimits = { maxOldGenerationSizeMb: 512 };
        // Under ts-node, the worker has to load ts-node itself before it can read the .ts file
        const worker = file.endsWith('.ts')
            ? new Worker(
                  `const { tsNode, file, cwd } = require('node:worker_threads').workerData;
                  require(tsNode).register({ transpileOnly: true, cwd });
                  require(file);`,
                  {
                      eval: true,
                      workerData: { tsNode: require.resolve('ts-node'), file, cwd: __dirname },
                      resourceLimits,
                  },
              )
            : new Worker(file, { resourceLimits });
        this.worker = worker;
        // Without a listener, a crash between two jobs would take the bot down
        worker.on('error', () => {
            if (this.worker === worker) this.worker = undefined;
        });
        if (!(await this.next(worker, START_TIMEOUT_MS))) {
            throw new Error('The worker did not start in time');
        }
        return worker;
    }

    /** Waits for one message. Resolves to undefined after the timeout. */
    private next(worker: Worker, timeoutMs: number): Promise<unknown> {
        return new Promise((resolve, reject) => {
            const done = (finish: () => void) => {
                clearTimeout(timer);
                worker.off('message', onMessage);
                worker.off('error', onError);
                worker.off('exit', onExit);
                finish();
            };
            const onMessage = (value: unknown) => done(() => resolve(value));
            const onError = (err: Error) => done(() => reject(err));
            const onExit = () => done(() => reject(new Error('The worker stopped')));
            const timer = setTimeout(() => done(() => resolve(undefined)), timeoutMs);
            worker.on('message', onMessage);
            worker.on('error', onError);
            worker.on('exit', onExit);
        });
    }
}

export const compilerClient = new CompilerClient();
