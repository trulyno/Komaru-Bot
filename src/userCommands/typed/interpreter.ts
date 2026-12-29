import {
    ArrowExpr,
    AssignTarget,
    Expr,
    FunctionCode,
    LIMITS,
    ModuleRef,
    Needs,
    Program,
    SendKind,
    Stmt,
    TableDefinition,
} from './program';
import { safeExec, safeSplit } from './regexGuard';
import { callStd } from './std';
import {
    checkList,
    checkText,
    CommandRuntimeError,
    describe,
    display,
    EmbedPayload,
    EmbedPicture,
    EmbedValue,
    fail,
    FileValue,
    isPrimitive,
    joinList,
    limited,
    listArg,
    number,
    numberArg,
    ObjectValue,
    RegexValue,
    textArg,
    toText,
    Value,
} from './values';

export interface OutgoingMessage {
    content: string;
    files: string[];
    embeds: EmbedPayload[];
}

/** Code that can run, with what it needs. */
export interface Unit {
    program: Program;
    needs: Needs;
    functions?: FunctionCode[];
}

/** What a command can do in the chat. Endpoints cannot do any of it. */
export interface ChatHost {
    maxInputs: number;
    /** Path of an attached file, by number or name */
    findFile(ref: number | string): string | undefined;
    send(kind: SendKind, message: OutgoingMessage): Promise<void>;
    /** Sends text to the channel, for questions */
    prompt(text: string): Promise<void>;
    /** Waits for the user's next message. Resolves to null if there is none. */
    waitForInput(): Promise<string | null>;
    /** Sends a message with reactions and waits for the user's choice. Resolves to null if there is none. */
    waitForReaction(message: OutgoingMessage, emojis: string[]): Promise<string | null>;
}

/** What the interpreter needs from the bot. */
export interface InterpreterHost {
    /** Built-in values, by name */
    values: Record<string, Value>;
    chat?: ChatHost;
    readStore(scope: 'global' | 'user', key: string): string | number | boolean | undefined;
    writeStore(scope: 'global' | 'user', key: string, value: string | number | boolean): void;
    /** Saves store changes. Called before anything that lets other code run, and at the end. */
    flushStore(): void;
    module(ref: ModuleRef): Unit;
    callEndpoint(name: string, request: Value, state: RunState): Promise<Value>;
    query(table: TableDefinition, method: string, args: Value[]): Promise<Value>;
}

/** Limits that a command shares with all endpoints that it calls, directly or not. */
export class RunState {
    /** Names of the endpoints that are running, from the outside in */
    public endpoints: string[] = [];
    private calls = 0;
    private queries = 0;
    /** Running time used before the last wait for the user */
    private usedMs = 0;
    private resumedAt = performance.now();

    public countCall(): void {
        if (++this.calls > LIMITS.calls) {
            fail(`Commands can call endpoints at most ${LIMITS.calls} times.`);
        }
    }

    public countQuery(): void {
        if (++this.queries > LIMITS.queries) {
            fail(`Commands can use their tables at most ${LIMITS.queries} times.`);
        }
    }

    /** Does not count the time until `wait` is done. */
    public async paused<T>(wait: Promise<T>): Promise<T> {
        this.usedMs += performance.now() - this.resumedAt;
        try {
            return await wait;
        } finally {
            this.resumedAt = performance.now();
        }
    }

    public checkTime(): void {
        if (this.usedMs + performance.now() - this.resumedAt > LIMITS.runMs) {
            fail(`This command ran for more than ${LIMITS.runMs / 1000} seconds.`);
        }
    }
}

/** Ends a command without an error, for example when a question is not answered. */
class StopCommand extends Error {}
/** Ends an endpoint with its answer. */
class Answer extends Error {
    constructor(public value: Value) {
        super('answer');
    }
}

type Effect =
    | { type: 'send'; kind: SendKind; message: OutgoingMessage }
    | { type: 'ask'; question: string; match?: RegExp; retry: string }
    | { type: 'react'; message: OutgoingMessage; emojis: string[] }
    | { type: 'endpoint'; name: string; request: Value; fallback?: { value: Value } }
    | { type: 'query'; table: TableDefinition; method: string; args: Value[] };
type Run<T> = Generator<Effect, T, any>;
/** The result of a `return`, which ends all blocks around it */
type Returned = { value: Value } | undefined;

/** A module, or the command itself, during one run. */
interface Instance {
    unit: Unit;
    scope: Scope;
    functions: Map<string, FunctionCode>;
}

class Scope {
    private names = new Map<string, Value>();
    constructor(
        private parent?: Scope,
        private owner?: Instance,
    ) {}

    public get instance(): Instance {
        return this.owner ?? this.parent!.instance;
    }

    public declare(name: string, value: Value): void {
        this.names.set(name, value);
    }

    public find(name: string): Scope | undefined {
        if (this.names.has(name)) return this;
        return this.parent?.find(name);
    }

    public get(name: string): Value {
        return this.names.get(name);
    }
}

/** Runs a command or an endpoint. Resolves to the answer of an endpoint. */
export async function runProgram(
    unit: Unit,
    host: InterpreterHost,
    options: { state?: RunState; onSteps?: (steps: number) => void } = {},
): Promise<Value> {
    const interpreter = new Interpreter(host, options.state ?? new RunState(), options.onSteps);
    try {
        await interpreter.run(unit);
        return undefined;
    } catch (err) {
        if (err instanceof StopCommand) return undefined;
        if (err instanceof Answer) return err.value;
        if (err instanceof CommandRuntimeError) {
            err.line ??= interpreter.line;
            throw err;
        }
        if (err instanceof RangeError || (err as any)?.name === 'RegexTimeoutError') {
            throw new CommandRuntimeError((err as Error).message, interpreter.line);
        }
        throw err;
    } finally {
        host.flushStore();
    }
}

class Interpreter {
    public line = 1;
    private steps = 0;
    private messages = 0;
    private inputs = 0;
    private depth = 0;
    /** Set while code of a module runs, whose lines mean nothing to the author of the command */
    private moduleDepth = 0;
    private modules = new Map<string, Instance>();

    constructor(
        private host: InterpreterHost,
        private state: RunState,
        private onSteps?: (steps: number) => void,
    ) {}

    // ----- Driver -----

    public async run(unit: Unit): Promise<void> {
        const globals = this.instantiate(unit).scope;
        for (const [name, value] of Object.entries(this.host.values)) globals.declare(name, value);

        const execution = this.block(unit.program, globals);
        let step = execution.next();
        while (!step.done) {
            // Other code can run during the wait, so nothing may be left unsaved
            this.host.flushStore();
            step = execution.next(await this.perform(step.value));
            this.state.checkTime();
        }
    }

    private get chat(): ChatHost {
        return this.host.chat ?? fail('This cannot be used here.');
    }

    private async perform(effect: Effect): Promise<Value> {
        switch (effect.type) {
            case 'send':
                this.countMessage();
                await this.chat.send(effect.kind, effect.message);
                return undefined;
            case 'react': {
                this.countInput();
                this.countMessage();
                const chosen = await this.state.paused(
                    this.chat.waitForReaction(effect.message, effect.emojis),
                );
                if (chosen === null) throw new StopCommand();
                return chosen;
            }
            case 'query':
                this.state.countQuery();
                return this.host.query(effect.table, effect.method, effect.args);
            case 'endpoint':
                this.state.countCall();
                try {
                    return await this.host.callEndpoint(effect.name, effect.request, this.state);
                } catch (err) {
                    if (!effect.fallback || !(err instanceof CommandRuntimeError)) throw err;
                    return effect.fallback.value;
                }
            case 'ask':
                return this.ask(effect);
        }
    }

    private async ask(effect: Extract<Effect, { type: 'ask' }>): Promise<Value> {
        this.countInput();
        const first = await this.question(effect.question);
        if (!effect.match || matches(effect.match, first)) return first;
        const second = await this.question(effect.retry);
        if (!matches(effect.match, second)) throw new StopCommand();
        return second;
    }

    private countInput(): void {
        if (++this.inputs > this.chat.maxInputs) {
            fail(`Commands can ask at most ${this.chat.maxInputs} questions.`);
        }
    }

    private async question(text: string): Promise<string> {
        if (text.trim()) {
            this.countMessage();
            await this.chat.prompt(text);
        }
        const answer = await this.state.paused(this.chat.waitForInput());
        if (answer === null) throw new StopCommand();
        return answer;
    }

    private countMessage(): void {
        if (++this.messages > LIMITS.messages) {
            fail(`Commands can send at most ${LIMITS.messages} messages.`);
        }
    }

    private step(line: number): void {
        this.at(line);
        this.charge(1);
        this.state.checkTime();
    }

    private at(line: number): void {
        if (!this.moduleDepth) this.line = line;
    }

    private charge(steps: number): void {
        this.steps += steps;
        if (this.steps > LIMITS.steps) fail('This command does too much work.');
        this.onSteps?.(this.steps);
    }

    // ----- Modules and functions -----

    private instantiate(unit: Unit): Instance {
        const functions = new Map((unit.functions ?? []).map((f) => [f.n, f]));
        const instance = { unit, functions } as Instance;
        instance.scope = new Scope(undefined, instance);
        return instance;
    }

    /** Runs the constants of a module when it is used for the first time in this run. */
    private *load(ref: ModuleRef): Run<Instance> {
        const key = `${ref.name}@${ref.version}`;
        const known = this.modules.get(key);
        if (known) return known;
        const instance = this.instantiate(this.host.module(ref));
        for (const name of ['time', 'date']) instance.scope.declare(name, this.host.values[name]);
        this.modules.set(key, instance);
        this.moduleDepth++;
        yield* this.block(instance.unit.program, instance.scope);
        this.moduleDepth--;
        return instance;
    }

    private *invoke(e: Extract<Expr, { k: 'fn' }>, scope: Scope): Run<Value> {
        const args = yield* this.all(e.args, scope);
        this.at(e.l);
        const { instance } = scope;
        let target = instance;
        if (e.m !== undefined) {
            const ref = instance.unit.needs.modules[e.m];
            if (ref.version === undefined) {
                return callStd(ref.name, e.n, args, (steps) => this.charge(steps));
            }
            target = yield* this.load(ref);
        }
        const fn = target.functions.get(e.n) ?? fail(`Unknown function "${e.n}".`);

        if (++this.depth > LIMITS.functionDepth) fail('Too many functions call each other.');
        const inModule = e.m !== undefined;
        if (inModule) this.moduleDepth++;
        const inner = new Scope(target.scope);
        for (const [i, param] of fn.params.entries()) {
            const useDefault = args[i] === undefined && param.d;
            inner.declare(param.n, useDefault ? yield* this.eval(param.d!, inner) : args[i]);
        }
        const result = yield* this.block(fn.body, inner);
        if (inModule) this.moduleDepth--;
        this.depth--;
        return result?.value;
    }

    // ----- Statements -----

    private *block(statements: Stmt[], scope: Scope): Run<Returned> {
        for (const s of statements) {
            const returned = yield* this.statement(s, scope);
            if (returned) return returned;
        }
        return undefined;
    }

    private *statement(s: Stmt, scope: Scope): Run<Returned> {
        this.step(s.l);
        switch (s.k) {
            case 'decl':
                scope.declare(s.n, s.e ? yield* this.eval(s.e, scope) : undefined);
                return undefined;
            case 'assign':
                yield* this.assign(s.t, s.op, s.e, scope);
                return undefined;
            case 'expr':
                yield* this.eval(s.e, scope);
                return undefined;
            case 'return':
                return { value: yield* this.eval(s.e, scope) };
            case 'block':
                return yield* this.block(s.b, new Scope(scope));
            case 'if':
                for (const branch of s.branches) {
                    if (yield* this.eval(branch.c, scope)) {
                        return yield* this.block(branch.b, new Scope(scope));
                    }
                }
                return s.otherwise ? yield* this.block(s.otherwise, new Scope(scope)) : undefined;
        }
    }

    private *assign(target: AssignTarget, op: string, expr: Expr, scope: Scope): Run<void> {
        let value: Value;
        if (op === '') {
            value = yield* this.eval(expr, scope);
        } else {
            const current = this.read(target, scope);
            if (op === '??' && current !== undefined) return;
            if (op === '||' && current) return;
            if (op === '&&' && !current) return;
            const right = yield* this.eval(expr, scope);
            value = ['??', '||', '&&'].includes(op) ? right : binary(op, current, right);
        }
        this.at(target.l);

        if (target.k === 'var') {
            const owner = scope.find(target.n) ?? fail(`Unknown name "${target.n}".`);
            owner.declare(target.n, value);
            return;
        }
        if (typeof value === 'number' && !Number.isFinite(value)) {
            fail(`"${target.key}" cannot be saved: ${value} is not a real number.`);
        }
        if (typeof value === 'string' && value.length > LIMITS.storedLength) {
            fail(`Saved text can have at most ${LIMITS.storedLength} characters.`);
        }
        if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
            fail(`"${target.key}" cannot be saved: only text, numbers and true/false can be.`);
        }
        this.host.writeStore(target.s, target.key, value as string | number | boolean);
    }

    private read(target: AssignTarget, scope: Scope): Value {
        if (target.k === 'store') return this.host.readStore(target.s, target.key);
        const owner = scope.find(target.n) ?? fail(`Unknown name "${target.n}".`);
        return owner.get(target.n);
    }

    // ----- Expressions -----

    private *eval(e: Expr, scope: Scope): Run<Value> {
        const value = yield* this.link(e, scope);
        return value === SKIPPED ? undefined : value;
    }

    /** Like `eval`, but returns SKIPPED if an earlier `?.` in the same chain found nothing. */
    private *link(e: Expr, scope: Scope): Run<Value | typeof SKIPPED> {
        this.step(e.l);
        switch (e.k) {
            case 'lit':
                return e.v;
            case 'undef':
                return undefined;
            case 'regex':
                return new RegexValue(new RegExp(e.src, e.flags));
            case 'var':
            case 'store':
                return this.read(e, scope);
            case 'tpl': {
                let out = '';
                for (const part of e.parts) {
                    out += typeof part === 'string' ? part : display(yield* this.eval(part, scope));
                    checkText(out.length);
                }
                return out;
            }
            case 'list':
                return yield* this.all(e.items, scope);
            case 'obj': {
                const entries = new Map<string, Value>();
                for (const [key, item] of e.entries)
                    entries.set(key, yield* this.eval(item, scope));
                return new ObjectValue(entries);
            }
            case 'bin': {
                const a = yield* this.eval(e.a, scope);
                const b = yield* this.eval(e.b, scope);
                this.at(e.l);
                return binary(e.op, a, b);
            }
            case 'logic': {
                const a = yield* this.eval(e.a, scope);
                const useLeft = e.op === '??' ? a !== undefined : e.op === '||' ? !!a : !a;
                return useLeft ? a : yield* this.eval(e.b, scope);
            }
            case 'un': {
                const a = yield* this.eval(e.a, scope);
                if (e.op === '!') return !a;
                return e.op === '-' ? -number(a) : number(a);
            }
            case 'cond':
                return yield* this.eval((yield* this.eval(e.c, scope)) ? e.a : e.b, scope);
            case 'prop':
            case 'index':
            case 'method': {
                const object = e.chain
                    ? yield* this.link(e.o, scope)
                    : yield* this.eval(e.o, scope);
                if (object === SKIPPED || (e.opt && object === undefined)) return SKIPPED;
                if (e.k === 'method') return yield* this.method(object, e, scope);
                const key = e.k === 'prop' ? e.n : yield* this.eval(e.i, scope);
                this.at(e.l);
                return e.k === 'prop' ? property(object, e.n) : element(object, key);
            }
            case 'fn':
                return yield* this.invoke(e, scope);
            case 'ext': {
                const { scope: names } = yield* this.load(scope.instance.unit.needs.modules[e.m]);
                return names.get(e.n);
            }
            case 'query': {
                const args = yield* this.all(e.args, scope);
                this.at(e.l);
                const table = scope.instance.unit.needs.tables[e.t];
                return yield { type: 'query', table, method: e.n, args };
            }
            case 'call':
                return yield* this.call(e.fn, yield* this.all(e.args, scope), e.l);
        }
    }

    private *all(items: Expr[], scope: Scope): Run<Value[]> {
        const out: Value[] = [];
        for (const item of items) out.push(yield* this.eval(item, scope));
        checkList(out.length);
        return out;
    }

    private *arrow(fn: ArrowExpr, args: Value[], scope: Scope): Run<Value> {
        const inner = new Scope(scope);
        fn.params.forEach((name, i) => inner.declare(name, args[i]));
        return yield* this.eval(fn.body, inner);
    }

    // ----- Methods -----

    private *method(object: Value, e: Extract<Expr, { k: 'method' }>, scope: Scope): Run<Value> {
        const fn = e.args[0]?.k === 'arrow' ? e.args[0] : undefined;
        if (fn) {
            this.at(e.l);
            if (!Array.isArray(object)) return fail(`.${e.n}() only works on lists.`);
            return yield* this.listWithArrow(object, e.n, fn, scope);
        }
        const args = yield* this.all(e.args as Expr[], scope);
        this.at(e.l);

        const table = Array.isArray(object)
            ? LIST_METHODS
            : typeof object === 'string'
              ? TEXT_METHODS
              : typeof object === 'number'
                ? NUMBER_METHODS
                : object instanceof RegexValue
                  ? REGEX_METHODS
                  : undefined;
        const method = table?.get(e.n) as ((o: Value, a: Value[]) => Value) | undefined;
        if (!method) return fail(`.${e.n}() does not work on ${describe(object)}.`);
        return method(object, args);
    }

    private *listWithArrow(list: Value[], name: string, fn: ArrowExpr, scope: Scope): Run<Value> {
        if (name === 'sort') return yield* this.sortWith(list, fn, scope);

        const items = [...list];
        const out: Value[] = [];
        for (let i = 0; i < items.length; i++) {
            const result = yield* this.arrow(fn, [items[i], i], scope);
            if (name === 'map') out.push(result);
            else if (name === 'filter' && result) out.push(items[i]);
            else if (name === 'find' && result) return items[i];
            else if (name === 'some' && result) return true;
            else if (name === 'every' && !result) return false;
        }
        if (name === 'find') return undefined;
        if (name === 'some') return false;
        if (name === 'every') return true;
        return out;
    }

    /** Merge sort, because the comparison has to run in the interpreter. */
    private *sortWith(list: Value[], fn: ArrowExpr, scope: Scope): Run<Value[]> {
        let runs: Value[][] = list.filter((v) => v !== undefined).map((v) => [v]);
        const missing = list.length - runs.length;
        while (runs.length > 1) {
            const merged: Value[][] = [];
            for (let i = 0; i < runs.length; i += 2) {
                const [a, b] = [runs[i], runs[i + 1] ?? []];
                const out: Value[] = [];
                let [x, y] = [0, 0];
                while (x < a.length && y < b.length) {
                    const order = number(yield* this.arrow(fn, [a[x], b[y]], scope));
                    out.push(order > 0 ? b[y++] : a[x++]);
                }
                merged.push([...out, ...a.slice(x), ...b.slice(y)]);
            }
            runs = merged;
        }
        list.splice(0, list.length, ...(runs[0] ?? []), ...new Array(missing).fill(undefined));
        return list;
    }

    // ----- Built-in functions -----

    private *call(name: string, args: Value[], line: number): Run<Value> {
        this.at(line);
        switch (name) {
            case 'say':
            case 'reply':
            case 'whisper': {
                const message = buildMessage(args);
                if (message.content.trim() || message.files.length || message.embeds.length) {
                    yield { type: 'send', kind: name, message };
                }
                return undefined;
            }
            case 'ask': {
                const options = args[1] instanceof ObjectValue ? args[1].entries : undefined;
                const match = options?.get('match');
                const retry = options?.get('retry');
                return yield {
                    type: 'ask',
                    question: display(args[0]),
                    match: match instanceof RegexValue ? match.regex : undefined,
                    retry:
                        retry === undefined ? 'Invalid input. Please try again.' : display(retry),
                };
            }
            case 'askReaction': {
                const parts = Array.isArray(args[0]) ? args[0] : [args[0]];
                const message = buildMessage(parts);
                if (!message.content.trim() && !message.files.length && !message.embeds.length) {
                    fail('askReaction() needs a question.');
                }
                const emojis = listArg(args.slice(1), name).map((e) => textArg([e], 0));
                return yield { type: 'react', message, emojis };
            }
            case 'call': {
                const options = args[2] instanceof ObjectValue ? args[2].entries : undefined;
                return yield {
                    type: 'endpoint',
                    name: textArg(args, 0),
                    request: args[1],
                    ...(options?.has('fallback')
                        ? { fallback: { value: options.get('fallback') } }
                        : {}),
                };
            }
            case 'respond':
                throw new Answer(args[0]);
            case 'file': {
                const ref = args[0];
                const path =
                    typeof ref === 'number' || typeof ref === 'string'
                        ? this.chat.findFile(ref)
                        : undefined;
                return path
                    ? new FileValue(path)
                    : fail(`There is no attached file ${display(ref)}.`);
            }
        }
        const fn = FUNCTIONS.get(name);
        return fn ? fn(args) : fail(`Unknown function "${name}".`);
    }
}

const SKIPPED = Symbol('skipped');

// -------------------------------------------------------------
// Operators
// -------------------------------------------------------------

function binary(op: string, a: Value, b: Value): Value {
    switch (op) {
        case '===':
            return a === b;
        case '!==':
            return a !== b;
        case '+': {
            if (typeof a !== 'string' && typeof b !== 'string') return number(a) + number(b);
            const text = toText(a) + toText(b);
            checkText(text.length);
            return text;
        }
        case '-':
            return number(a) - number(b);
        case '*':
            return number(a) * number(b);
        case '/':
            return number(a) / number(b);
        case '%':
            return number(a) % number(b);
        case '**':
            return number(a) ** number(b);
    }
    const [x, y] = typeof a === 'string' && typeof b === 'string' ? [a, b] : [number(a), number(b)];
    if (op === '<') return x < y;
    if (op === '<=') return x <= y;
    if (op === '>') return x > y;
    if (op === '>=') return x >= y;
    return fail(`Unknown operator "${op}".`);
}

function property(object: Value, name: string): Value {
    if (name === 'length' && (typeof object === 'string' || Array.isArray(object))) {
        return object.length;
    }
    if (object instanceof ObjectValue) return object.entries.get(name);
    if (object instanceof FileValue && name === 'kind') return 'file';
    if (object instanceof EmbedValue && name === 'kind') return 'embed';
    return fail(`Cannot read ".${name}" of ${describe(object)}.`);
}

function element(object: Value, key: Value): Value {
    if (typeof object === 'string' || Array.isArray(object)) {
        return typeof key === 'number'
            ? object[key]
            : fail(`Only numbers can be used in [ ] on ${describe(object)}.`);
    }
    if (object instanceof ObjectValue && (typeof key === 'string' || typeof key === 'number')) {
        return object.entries.get(String(key));
    }
    return fail(`Cannot use [ ] on ${describe(object)}.`);
}

// -------------------------------------------------------------
// Methods. Only what is in these tables can be called.
// -------------------------------------------------------------

const TEXT_METHODS = new Map<string, (s: string, a: Value[]) => Value>([
    ['at', (s, a) => s.at(numberArg(a, 0) ?? 0)],
    ['includes', (s, a) => s.includes(textArg(a, 0))],
    ['startsWith', (s, a) => s.startsWith(textArg(a, 0))],
    ['endsWith', (s, a) => s.endsWith(textArg(a, 0))],
    ['indexOf', (s, a) => s.indexOf(textArg(a, 0))],
    ['slice', (s, a) => s.slice(numberArg(a, 0), numberArg(a, 1))],
    ['split', splitText],
    ['replace', (s, a) => replaceText(s, a[0], textArg(a, 1), false)],
    ['replaceAll', (s, a) => replaceText(s, textArg(a, 0), textArg(a, 1), true)],
    ['trim', (s) => s.trim()],
    ['toLowerCase', (s) => limited(s.toLowerCase())],
    ['toUpperCase', (s) => limited(s.toUpperCase())],
]);

const LIST_METHODS = new Map<string, (l: Value[], a: Value[]) => Value>([
    ['at', (l, a) => l.at(numberArg(a, 0) ?? 0)],
    ['includes', (l, a) => l.includes(a[0])],
    ['indexOf', (l, a) => l.indexOf(a[0])],
    ['slice', (l, a) => l.slice(numberArg(a, 0), numberArg(a, 1))],
    ['join', (l, a) => joinList(l, a[0] === undefined ? ',' : textArg(a, 0))],
    ['reverse', (l) => l.reverse()],
    [
        'concat',
        (l, a) => {
            const other = a[0];
            if (!Array.isArray(other)) return fail(`Expected a list, but got ${describe(other)}.`);
            checkList(l.length + other.length);
            return [...l, ...other];
        },
    ],
    [
        'push',
        (l, a) => {
            checkList(l.length + a.length);
            return l.push(...a);
        },
    ],
    [
        'sort',
        (l) => {
            // Same order as JavaScript: by text, with undefined at the end
            const keyed = l
                .filter((v) => v !== undefined)
                .map((v) => ({ v, key: toText(v) }))
                .sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
            const missing = l.length - keyed.length;
            l.splice(0, l.length, ...keyed.map((x) => x.v), ...new Array(missing).fill(undefined));
            return l;
        },
    ],
]);

const NUMBER_METHODS = new Map<string, (n: number, a: Value[]) => Value>([
    ['toFixed', (n, a) => n.toFixed(numberArg(a, 0))],
]);

const REGEX_METHODS = new Map<string, (r: RegexValue, a: Value[]) => Value>([
    ['test', (r, a) => safeExec(r.regex, textArg(a, 0)) !== null],
]);

function matches(regex: RegExp, text: string): boolean {
    regex.lastIndex = 0;
    return safeExec(regex, text) !== null;
}

function splitText(text: string, args: Value[]): Value[] {
    const separator = args[0];
    const limit = LIMITS.listItems + 1;
    const parts =
        separator instanceof RegexValue
            ? safeSplit(separator.regex, text, limit)
            : text.split(textArg(args, 0), limit);
    checkList(parts.length);
    return parts;
}

/** `replace` and `replaceAll`, checking the length while the result is built. */
function replaceText(text: string, search: Value, replacement: string, all: boolean): string {
    const regex = search instanceof RegexValue ? search.regex : undefined;
    const needle = regex ? '' : textArg([search], 0);
    const repeat = all || !!regex?.global;
    if (regex) regex.lastIndex = 0;

    let out = '';
    let copied = 0;
    let from = 0;
    while (from <= text.length) {
        let index: number;
        let found: Array<string | undefined>;
        let groups: Record<string, string> | undefined;
        if (regex) {
            const m = safeExec(regex, text);
            if (!m) break;
            index = m.index;
            found = [...m];
            groups = m.groups;
            // An empty match would otherwise be found again at the same place
            if (m[0] === '') regex.lastIndex++;
            from = regex.lastIndex;
        } else {
            index = text.indexOf(needle, from);
            if (index === -1) break;
            found = [needle];
            from = index + Math.max(needle.length, 1);
        }
        out += text.slice(copied, index);
        checkText(out.length);
        out = expandReplacement(out, replacement, text, index, found, groups);
        copied = index + found[0]!.length;
        if (!repeat) break;
    }
    return limited(out + text.slice(copied));
}

/** Adds the replacement to `out`, with `$1`, `$&` and the other JavaScript patterns filled in. */
function expandReplacement(
    out: string,
    replacement: string,
    text: string,
    index: number,
    found: Array<string | undefined>,
    groups?: Record<string, string>,
): string {
    for (const token of replacement.match(/\$(?:[$&`']|\d{1,2}|<[^>]*>)|[^$]+|\$/g) ?? []) {
        let part = token;
        if (token === '$$') part = '$';
        else if (token === '$&') part = found[0]!;
        else if (token === '$`') part = text.slice(0, index);
        else if (token === "$'") part = text.slice(index + found[0]!.length);
        else if (/^\$\d/.test(token)) {
            const two = Number(token.slice(1));
            const one = Number(token[1]);
            if (two >= 1 && two < found.length) part = found[two] ?? '';
            else if (one >= 1 && one < found.length) part = (found[one] ?? '') + token.slice(2);
        } else if (token.startsWith('$<') && groups) {
            const name = token.slice(2, -1);
            part = Object.hasOwn(groups, name) ? (groups[name] ?? '') : '';
        }
        out += part;
        checkText(out.length);
    }
    return out;
}

// -------------------------------------------------------------
// Functions without effects
// -------------------------------------------------------------

const FUNCTIONS = new Map<string, (args: Value[]) => Value>([
    ['Number', (a) => number(a[0])],
    ['String', (a) => limited(toText(a[0]))],
    ['embed', (a) => new EmbedValue(buildEmbed(a[0]))],
    [
        'random',
        (a) => {
            const [x, y] = [number(a[0]), number(a[1])];
            const min = Math.ceil(Math.min(x, y));
            const max = Math.floor(Math.max(x, y));
            if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) {
                return fail('random() needs two numbers with a whole number between them.');
            }
            return Math.floor(Math.random() * (max - min + 1)) + min;
        },
    ],
    [
        'choice',
        (a) => {
            const list = listArg(a, 'choice');
            if (!list.length) return fail('choice() needs at least one item.');
            return list[Math.floor(Math.random() * list.length)];
        },
    ],
    [
        'shuffle',
        (a) => {
            const list = [...listArg(a, 'shuffle')];
            for (let i = list.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [list[i], list[j]] = [list[j], list[i]];
            }
            return list;
        },
    ],
    ['Math.floor', (a) => Math.floor(number(a[0]))],
    ['Math.ceil', (a) => Math.ceil(number(a[0]))],
    ['Math.round', (a) => Math.round(number(a[0]))],
    ['Math.abs', (a) => Math.abs(number(a[0]))],
    ['Math.min', (a) => Math.min(...a.map(number))],
    ['Math.max', (a) => Math.max(...a.map(number))],
]);

// -------------------------------------------------------------
// Messages
// -------------------------------------------------------------

function buildMessage(args: Value[]): OutgoingMessage {
    const texts: string[] = [];
    const files: string[] = [];
    const embeds: EmbedPayload[] = [];

    for (const part of args.flat() as Value[]) {
        if (part instanceof FileValue) files.push(part.path);
        else if (part instanceof EmbedValue) embeds.push(part.data);
        else if (isPrimitive(part)) texts.push(display(part));
        else fail(`Messages cannot contain ${describe(part)}.`);
    }
    const pictures = embeds.flatMap((e) => [e.image, e.thumbnail]);
    const attached = new Set(pictures.flatMap((p) => (p?.path ? [p.path] : [])));
    if (files.length + attached.size > LIMITS.messageFiles) {
        fail(`Messages can have at most ${LIMITS.messageFiles} files, with the ones in embeds.`);
    }
    if (embeds.length > LIMITS.messageEmbeds) {
        fail(`Messages can have at most ${LIMITS.messageEmbeds} embeds.`);
    }
    return { content: checkMessageLength(joinList(texts, '\n')), files, embeds };
}

export function checkMessageLength(content: string): string {
    if (content.length > LIMITS.messageLength) {
        fail(`Messages can have at most ${LIMITS.messageLength} characters.`);
    }
    return content;
}

function buildEmbed(raw: Value): EmbedPayload {
    if (!(raw instanceof ObjectValue)) return fail('embed() needs its content in braces.');
    const text = (from: ObjectValue, key: string, max: number): string | undefined => {
        const value = from.entries.get(key);
        if (value === undefined) return undefined;
        const out = display(value);
        return out.length > max ? fail(`An embed ${key} can have at most ${max} characters.`) : out;
    };

    const rawFields = raw.entries.get('fields') ?? [];
    if (!Array.isArray(rawFields)) return fail('The fields of an embed must be a list.');
    if (rawFields.length > 25) return fail('Embeds can have at most 25 fields.');
    const fields = rawFields.map((f) => {
        if (!(f instanceof ObjectValue)) return fail('An embed field must be { name, value }.');
        const name = text(f, 'name', 256);
        const value = text(f, 'value', 1024);
        if (!name?.trim() || !value?.trim()) return fail('Embed fields need a name and a value.');
        return { name, value, inline: f.entries.get('inline') === true };
    });

    const title = text(raw, 'title', 256);
    const description = text(raw, 'description', 4096);
    const image = readPicture(raw.entries.get('image'), 'image');
    const thumbnail = readPicture(raw.entries.get('thumbnail'), 'thumbnail');
    if (!title?.trim() && !description?.trim() && !fields.length && !image && !thumbnail) {
        return fail('An embed needs a title, a description, a field or a picture.');
    }

    const color = display(raw.entries.get('color') ?? '#6a5acd');
    if (!/^#?[0-9a-f]{6}$/i.test(color)) {
        return fail(`"${color.slice(0, 20)}" is not a color. Use a form like "#6a5acd".`);
    }
    return {
        title,
        description,
        color: parseInt(color.replace('#', ''), 16),
        fields,
        ...(image ? { image } : {}),
        ...(thumbnail ? { thumbnail } : {}),
    };
}

function readPicture(value: Value, name: string): EmbedPicture | undefined {
    if (value === undefined) return undefined;
    if (value instanceof FileValue) return { path: value.path };
    const address = typeof value === 'string' ? value : '';
    const url = URL.canParse(address) ? new URL(address) : undefined;
    if (url?.protocol !== 'https:' || url.username || url.password || address.length > 2000) {
        return fail(`The ${name} of an embed must be a file or a link that starts with https://`);
    }
    return { url: url.href };
}
