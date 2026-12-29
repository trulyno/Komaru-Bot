/**
 * Everything a typed user command can use. The type checker sees only this text, so a name that is
 * missing here is an error. Which names can be used also depends on the kind of command, see `lower.ts`.
 * Keep it in step with the interpreter's method tables, with section 10 of
 * docs/user_command_typed_syntax-spec.md, and with section 13 of docs/user_command_extensions-spec.md. It is a string because `tsc` does not copy `.d.ts` files
 * to `dist/`.
 */
export const DECLARATIONS = `interface Object {}
interface Function {}
interface CallableFunction {}
interface NewableFunction {}
interface IArguments {}
interface Boolean {}

interface Number {
    toFixed(digits?: number): string;
}

interface RegExp {
    test(text: string): boolean;
}

interface String {
    readonly length: number;
    readonly [index: number]: string;
    at(index: number): string | undefined;
    includes(text: string): boolean;
    startsWith(text: string): boolean;
    endsWith(text: string): boolean;
    indexOf(text: string): number;
    slice(start?: number, end?: number): string;
    split(separator: string | RegExp): string[];
    replace(search: string | RegExp, replacement: string): string;
    replaceAll(search: string, replacement: string): string;
    trim(): string;
    toLowerCase(): string;
    toUpperCase(): string;
}

interface ReadonlyArray<T> {
    readonly length: number;
    readonly [index: number]: T;
    at(index: number): T | undefined;
    includes(item: T): boolean;
    indexOf(item: T): number;
    slice(start?: number, end?: number): T[];
    concat(other: readonly T[]): T[];
    join(separator?: string): string;
    map<U>(fn: (item: T, index: number) => U): U[];
    filter(fn: (item: T, index: number) => boolean): T[];
    find(fn: (item: T, index: number) => boolean): T | undefined;
    some(fn: (item: T, index: number) => boolean): boolean;
    every(fn: (item: T, index: number) => boolean): boolean;
}

interface Array<T> extends ReadonlyArray<T> {
    [index: number]: T;
    push(...items: T[]): number;
    sort(compare?: (a: T, b: T) => number): T[];
    reverse(): T[];
}

type Record<K extends string, V> = { [P in K]: V };

interface FileRef {
    readonly kind: "file";
}
interface Embed {
    readonly kind: "embed";
}
type Part = string | number | boolean | undefined | FileRef | Embed;

interface CommandSettings {
    trigger: string | RegExp;
    name?: string;
    description?: string;
    category?: string;
    onlyMe?: boolean;
    aliases?: (string | RegExp)[];
    coauthors?: string[];
    cooldown?: number;
    roles?: string[];
    channels?: string[];
    enabled?: boolean;
}

interface EmbedOptions {
    title?: string;
    description?: string;
    color?: string;
    fields?: { name: string; value: string | number; inline?: boolean }[];
}

interface Store {
    [key: string]: any;
}
interface MyStore {
    [key: string]: any;
}

declare function command(settings: CommandSettings): void;

declare const user: string;
declare const channel: string;
declare const server: string;
declare const time: string;
declare const date: string;
declare const input: string;
declare const match: readonly string[];
declare const store: Store;
declare const myStore: MyStore;

declare function say(...parts: (Part | readonly Part[])[]): void;
declare function reply(...parts: (Part | readonly Part[])[]): void;
declare function whisper(...parts: (Part | readonly Part[])[]): void;
declare function ask(question: string, options?: { match?: RegExp; retry?: string }): string;
declare function file(ref: number | string): FileRef;
declare function embed(options: EmbedOptions): Embed;

declare function random(min: number, max: number): number;
declare function choice<T>(list: readonly T[]): T;
declare function shuffle<T>(list: readonly T[]): T[];
declare function Number(value: string | number | boolean | undefined): number;
declare function String(value: string | number | boolean | undefined): string;

declare const Math: {
    floor(value: number): number;
    ceil(value: number): number;
    round(value: number): number;
    abs(value: number): number;
    min(...values: number[]): number;
    max(...values: number[]): number;
};
`;

/** Added for caller data, reactions, modules, endpoints and databases. */
export const EXTENSION_DECLARATIONS = `interface Caller {
    readonly id: string;
    readonly name: string;
    readonly displayName: string;
    readonly avatar: string;
    readonly createdAt: string;
    readonly joinedAt: string | undefined;
}
declare const caller: Caller;

interface EmbedOptions {
    thumbnail?: string | FileRef;
    image?: string | FileRef;
}
interface CommandSettings {
    database?: string;
}

declare function askReaction<const T extends readonly string[]>(
    question: Part | readonly Part[],
    emojis: T,
): T[number];

interface LibrarySettings {
    name: string;
    description?: string;
    category?: string;
    coauthors?: string[];
    enabled?: boolean;
}
interface EndpointSettings extends LibrarySettings {
    onlyMe?: boolean;
    database?: string;
}
declare function module(settings: LibrarySettings): void;
declare function endpoint(settings: EndpointSettings): void;

interface Request {}
interface Response {}
declare const request: Request;
declare function respond(response: Response): never;

type TableColumnType =
    | "text" | "number" | "boolean" | "user"
    | "text?" | "number?" | "boolean?" | "user?";
type TableColumns = { readonly [name: string]: TableColumnType };
type TableWithout<T, U> = T extends U ? never : T;
type TableValue<T> = T extends "text" | "user" | "text?" | "user?"
    ? string
    : T extends "number" | "number?"
      ? number
      : boolean;
type TableOptional<C> = { [K in keyof C]: C[K] extends \`\${string}?\` ? K : never }[keyof C];
type TableRow<C> = { [K in TableWithout<keyof C, TableOptional<C>>]: TableValue<C[K]> } & {
    [K in TableOptional<C>]?: TableValue<C[K]>;
};
type TableCondition<V> =
    | V
    | { above?: V; below?: V; atLeast?: V; atMost?: V; in?: readonly V[]; startsWith?: string };
type TableWhere<C> = { [K in keyof C]?: TableCondition<TableValue<C[K]>> };
type TableNumbers<C> = { [K in keyof C]: C[K] extends "number" | "number?" ? K : never }[keyof C];
type TableKey = string | number;

interface Table<C> {
    get(key: TableKey): TableRow<C> | undefined;
    find(query?: {
        where?: TableWhere<C>;
        orderBy?: keyof C;
        descending?: boolean;
        limit?: number;
    }): TableRow<C>[];
    count(where?: TableWhere<C>): number;
    insert(row: TableRow<C>): boolean;
    save(row: TableRow<C>): void;
    update(key: TableKey, changes: { [K in keyof C]?: TableValue<C[K]> }): boolean;
    add(
        key: TableKey,
        amounts: { [K in TableNumbers<C>]?: number },
        limits?: { min?: number; max?: number },
    ): boolean;
    delete(key: TableKey): boolean;
    deleteWhere(where: TableWhere<C>): number;
}
declare function table<const C extends TableColumns>(
    name: string,
    columns: C,
    options: { key: keyof C; index?: readonly (keyof C)[] },
): Table<C>;

interface EndpointList {}
declare function call<N extends keyof EndpointList, F = never>(
    name: N,
    request: EndpointList[N]["request"],
    options?: { fallback: F },
): EndpointList[N]["response"] | F;
`;
