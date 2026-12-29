import { checkedCopy, fromJson, Schema, SchemaProperty, stableText } from '../typed/schema';
import { CommandRuntimeError, fail, ObjectValue, Value } from '../typed/values';

const TIMEOUT_MS = 4000;
const MAX_BYTES = 256 * 1024;
const MAX_TEXT = 500;
const MAX_CACHED = 200;

/** The only way for an external endpoint to reach its API. */
export interface ApiClient {
    /** Reads JSON. Every part of the path is escaped. */
    get(path: string[], query?: Record<string, string | number | undefined>): Promise<unknown>;
}

export interface ExternalDefinition {
    /** Must start with `ext/` */
    name: string;
    description: string;
    /** Which service gets the data of a request. Shown in the help. */
    service: string;
    /** Address in front of every path. Read again for each call, because it can come from the settings. */
    baseUrl: () => string;
    /** Units of the owner's budget. Answers from the cache are free. */
    cost: number;
    cacheSeconds: number;
    /** For the whole bot */
    callsPerMinute: number;
    request: SchemaProperty[];
    response: SchemaProperty[];
    /** Gets a request that fits `request`. Everything it returns that is not in `response` is dropped. */
    run(request: Record<string, any>, api: ApiClient): Promise<unknown>;
}

export type ApiFetch = typeof fetch;

/** An error of the API that the author of a command can do something about. */
export class ApiError extends Error {
    constructor(
        message: string,
        public status?: number,
    ) {
        super(message);
    }
}

export class ExternalEndpoint {
    public readonly request: Schema;
    public readonly response: Schema;
    private cache = new Map<string, { until: number; answer: Promise<Value> }>();
    private recentCalls: number[] = [];

    constructor(
        public readonly definition: ExternalDefinition,
        private fetchImpl: ApiFetch = (...args) => fetch(...args),
    ) {
        if (!definition.name.startsWith('ext/')) throw new Error(`Invalid name ${definition.name}`);
        this.request = { t: 'object', props: definition.request };
        this.response = { t: 'object', props: definition.response };
    }

    /** `pay` is called before the API is used, but not for answers from the cache. */
    public async call(rawRequest: Value, pay: () => Promise<unknown>): Promise<Value> {
        const { name, cacheSeconds } = this.definition;
        const request = checkedCopy(this.request, rawRequest, `The request to "${name}"`);
        const key = stableText(request);
        const known = this.cache.get(key);
        let answer = known && known.until > Date.now() ? known.answer : undefined;
        if (!answer) {
            await pay();
            this.checkRate();
            answer = this.fetchAnswer(request as ObjectValue);
            this.cache.delete(key);
            this.cache.set(key, { until: Date.now() + cacheSeconds * 1000, answer });
            if (this.cache.size > MAX_CACHED) this.cache.delete(this.cache.keys().next().value!);
            answer.catch(() => this.cache.delete(key));
        }
        // Each run gets a copy, so that it cannot change the cached answer
        return checkedCopy(this.response, await answer, `The answer of "${name}"`);
    }

    private checkRate(): void {
        const now = Date.now();
        this.recentCalls = this.recentCalls.filter((t) => t > now - 60000);
        if (this.recentCalls.length >= this.definition.callsPerMinute) {
            fail(`"${this.definition.name}" is used too much right now. Try again in a minute.`);
        }
        this.recentCalls.push(now);
    }

    private async fetchAnswer(request: ObjectValue): Promise<Value> {
        const { name, run } = this.definition;
        try {
            const plain = Object.fromEntries(request.entries);
            const result = await run(plain, { get: (path, query) => this.get(path, query) });
            return checkedCopy(this.response, fromJson(shorten(result)), `The answer of "${name}"`);
        } catch (err) {
            if (err instanceof CommandRuntimeError) throw err;
            // Other messages could contain an address or a key
            const reason = err instanceof ApiError ? err.message : 'The service did not answer.';
            return fail(`"${name}" failed: ${reason}`);
        }
    }

    private async get(
        path: string[],
        query: Record<string, string | number | undefined> = {},
    ): Promise<unknown> {
        // ".." would leave the fixed part of the address
        if (path.some((part) => !part || /^\.+$/.test(part)))
            throw new ApiError('Invalid request.');
        const base = this.definition.baseUrl();
        const url = new URL(`${base}/${path.map(encodeURIComponent).join('/')}`);
        for (const [key, value] of Object.entries(query)) {
            if (value !== undefined) url.searchParams.set(key, String(value));
        }
        if (url.protocol !== 'https:') throw new Error('Only https is allowed');

        const response = await this.fetchImpl(url, {
            headers: { Accept: 'application/json' },
            redirect: 'error',
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!response.ok) {
            await response.body?.cancel();
            const found =
                response.status === 404 ? 'Nothing was found.' : 'The service had an error.';
            throw new ApiError(found, response.status);
        }
        return JSON.parse(await readLimited(response));
    }
}

async function readLimited(response: Response): Promise<string> {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
        size += chunk.length;
        // Leaving the loop also closes the connection
        if (size > MAX_BYTES) throw new ApiError('The answer was too large.');
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf-8');
}

function shorten(data: unknown): unknown {
    if (typeof data === 'string') return data.slice(0, MAX_TEXT);
    if (Array.isArray(data)) return data.map(shorten);
    if (data && typeof data === 'object') {
        return Object.fromEntries(Object.entries(data).map(([k, v]) => [k, shorten(v)]));
    }
    return data;
}
