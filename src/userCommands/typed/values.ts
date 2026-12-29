import { LIMITS } from './program';

// -------------------------------------------------------------
// Values
// -------------------------------------------------------------

/** Objects from user code. A Map has no inherited properties that could be reached. */
export class ObjectValue {
    constructor(public readonly entries: Map<string, Value>) {}
}
export class RegexValue {
    constructor(public readonly regex: RegExp) {}
}
export class FileValue {
    constructor(public readonly path: string) {}
}
export class EmbedValue {
    constructor(public readonly data: EmbedPayload) {}
}

/** Exactly one of these */
export interface EmbedPicture {
    url?: string;
    /** An attached file */
    path?: string;
}

export interface EmbedPayload {
    title?: string;
    description?: string;
    color: number;
    fields: Array<{ name: string; value: string; inline: boolean }>;
    image?: EmbedPicture;
    thumbnail?: EmbedPicture;
}

export type Primitive = string | number | boolean | undefined;
export type Value = Primitive | Value[] | ObjectValue | RegexValue | FileValue | EmbedValue;

/** An error in the user's command, with the line it happened on. */
export class CommandRuntimeError extends Error {
    constructor(
        message: string,
        public line?: number,
    ) {
        super(message);
    }
}

export const fail = (message: string): never => {
    throw new CommandRuntimeError(message);
};

export function checkText(length: number): void {
    if (length > LIMITS.textLength) {
        fail(`Text can have at most ${LIMITS.textLength} characters.`);
    }
}

export function checkList(length: number): void {
    if (length > LIMITS.listItems) fail(`Lists can have at most ${LIMITS.listItems} items.`);
}

export function isPrimitive(value: Value): value is Primitive {
    return typeof value !== 'object';
}

export function describe(value: Value): string {
    if (value === undefined) return 'a missing value (undefined)';
    if (typeof value === 'string') return 'text';
    if (typeof value === 'number') return 'a number';
    if (typeof value === 'boolean') return 'true/false';
    if (Array.isArray(value)) return 'a list';
    if (value instanceof RegexValue) return 'a regex';
    if (value instanceof FileValue) return 'a file';
    if (value instanceof EmbedValue) return 'an embed';
    return 'an object';
}

/** Same text as JavaScript's String(value). */
export function toText(value: Value, depth = 0): string {
    if (isPrimitive(value)) return String(value);
    if (value instanceof RegexValue) return String(value.regex);
    if (!Array.isArray(value)) return '[object Object]';
    if (depth > 10) return fail('This list is nested too deeply.');
    return joinList(value, ',', depth);
}

export function joinList(list: Value[], separator: string, depth = 0): string {
    let out = '';
    list.forEach((item, i) => {
        out += (i ? separator : '') + (item === undefined ? '' : toText(item, depth + 1));
        checkText(out.length);
    });
    return out;
}

/** Text for messages and `${...}`, where undefined is shown as nothing. */
export function display(value: Value): string {
    return value === undefined ? '' : toText(value);
}

export function number(value: Value): number {
    return isPrimitive(value) ? Number(value) : fail(`Cannot calculate with ${describe(value)}.`);
}

export function textArg(args: Value[], i: number): string {
    const value = args[i];
    return typeof value === 'string' ? value : fail(`Expected text, but got ${describe(value)}.`);
}

export function numberArg(args: Value[], i: number): number | undefined {
    const value = args[i];
    if (value === undefined || typeof value === 'number') return value;
    return fail(`Expected a number, but got ${describe(value)}.`);
}

export const limited = (text: string): string => {
    checkText(text.length);
    return text;
};

export function listArg(args: Value[], name: string): Value[] {
    const list = args[0];
    return Array.isArray(list) ? list : fail(`${name}() needs a list.`);
}
