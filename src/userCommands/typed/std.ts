import { ModuleExport } from './program';
import {
    checkList,
    display,
    fail,
    limited,
    listArg,
    number,
    ObjectValue,
    textArg,
    toText,
    Value,
} from './values';

/** Adds to the steps of the command, for results that are larger than the code that asks for them. */
type Charge = (steps: number) => void;

interface StdFunction {
    /** Parameters and result, as in a TypeScript declaration */
    type: string;
    run: (args: Value[], charge: Charge) => Value;
}

const STEPS_PER_TEXT = 1 / 100;
const DAY_MS = 24 * 60 * 60 * 1000;

const numberOf = (args: Value[], i: number, fallback?: number): number => {
    const value = args[i] === undefined && fallback !== undefined ? fallback : number(args[i]);
    return Number.isFinite(value) ? value : fail(`Expected a number, but got ${value}.`);
};

const wholeOf = (args: Value[], i: number, min: number, max: number, fallback?: number): number => {
    const value = numberOf(args, i, fallback);
    if (Number.isInteger(value) && value >= min && value <= max) return value;
    return fail(`Expected a whole number from ${min} to ${max}, but got ${value}.`);
};

const text = (type: string, run: (args: Value[]) => string): StdFunction => ({
    type,
    run: (args, charge) => {
        const result = limited(run(args));
        charge(Math.ceil(result.length * STEPS_PER_TEXT));
        return result;
    },
});

const list = (type: string, run: (args: Value[]) => Value[]): StdFunction => ({
    type,
    run: (args, charge) => {
        const result = run(args);
        checkList(result.length);
        charge(Math.ceil(result.length / 10));
        return result;
    },
});

const plain = (type: string, run: (args: Value[]) => Value): StdFunction => ({
    type,
    run: (args, charge) => {
        const input = args[0];
        if (Array.isArray(input) || typeof input === 'string') charge(Math.ceil(input.length / 10));
        return run(args);
    },
});

const pad = (atStart: boolean) =>
    text('(text: string, length: number, fill?: string): string', (a) => {
        const length = wholeOf(a, 1, 0, 2000);
        const fill = a[2] === undefined ? ' ' : textArg(a, 2);
        const source = textArg(a, 0);
        return atStart ? source.padStart(length, fill) : source.padEnd(length, fill);
    });

const dateOf = (args: Value[], i: number): Date => {
    const date = new Date(numberOf(args, i));
    return Number.isNaN(date.getTime()) ? fail('This date is not possible.') : date;
};

const pick = (items: Value[]): number => Math.floor(Math.random() * items.length);

const MODULES: Record<string, Record<string, StdFunction>> = {
    'std/text': {
        repeat: text('(text: string, times: number): string', (a) => {
            const source = textArg(a, 0);
            const times = wholeOf(a, 1, 0, 2000);
            // Checked first, so that a huge text is never created
            if (source.length * times > 2000)
                fail('Repeated text can have at most 2000 characters.');
            return source.repeat(times);
        }),
        padStart: pad(true),
        padEnd: pad(false),
        capitalize: text('(text: string): string', (a) => {
            const [first = '', ...rest] = textArg(a, 0);
            return first.toUpperCase() + rest.join('');
        }),
        titleCase: text('(text: string): string', (a) =>
            textArg(a, 0).replace(/\p{L}[\p{L}\p{M}'’]*/gu, (w) => {
                const [first, ...rest] = w;
                return first.toUpperCase() + rest.join('').toLowerCase();
            }),
        ),
        truncate: text('(text: string, length: number, ending?: string): string', (a) => {
            const source = textArg(a, 0);
            const length = wholeOf(a, 1, 0, 100000);
            const ending = a[2] === undefined ? '…' : textArg(a, 2);
            if (source.length <= length) return source;
            return source.slice(0, Math.max(0, length - ending.length)) + ending.slice(0, length);
        }),
        countOf: plain('(text: string, search: string): number', (a) => {
            const search = textArg(a, 1);
            return search ? textArg(a, 0).split(search).length - 1 : 0;
        }),
        escapeMarkdown: text('(text: string): string', (a) =>
            textArg(a, 0).replace(/[\\*_~`|>#\-[\]()]/g, '\\$&'),
        ),
    },
    'std/lists': {
        range: list('(first: number, last: number, step?: number): number[]', (a) => {
            const [first, last, step] = [numberOf(a, 0), numberOf(a, 1), numberOf(a, 2, 1)];
            if (step <= 0) fail('The step of range() must be more than 0.');
            const length = Math.floor(Math.abs(last - first) / step) + 1;
            checkList(length);
            const direction = last < first ? -step : step;
            return Array.from({ length }, (_, i) => first + i * direction);
        }),
        sum: plain('(numbers: readonly number[]): number', (a) =>
            listArg(a, 'sum').reduce<number>((total, n) => total + number(n), 0),
        ),
        average: plain('(numbers: readonly number[]): number', (a) => {
            const items = listArg(a, 'average');
            return items.length
                ? items.reduce<number>((t, n) => t + number(n), 0) / items.length
                : 0;
        }),
        unique: list('<T>(list: readonly T[]): T[]', (a) => [...new Set(listArg(a, 'unique'))]),
        chunk: list('<T>(list: readonly T[], size: number): T[][]', (a) => {
            const items = listArg(a, 'chunk');
            const size = wholeOf(a, 1, 1, 1000);
            const out: Value[] = [];
            for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
            return out;
        }),
        flatten: list('<T>(lists: readonly (readonly T[])[]): T[]', (a) => {
            const out: Value[] = [];
            for (const item of listArg(a, 'flatten')) {
                const inner = listArg([item], 'flatten');
                checkList(out.length + inner.length);
                out.push(...inner);
            }
            return out;
        }),
        zip: list('<A, B>(first: readonly A[], second: readonly B[]): [A, B][]', (a) => {
            const [first, second] = [listArg(a, 'zip'), listArg(a.slice(1), 'zip')];
            const length = Math.min(first.length, second.length);
            return first.slice(0, length).map((item, i) => [item, second[i]]);
        }),
    },
    'std/math': {
        clamp: plain('(value: number, min: number, max: number): number', (a) =>
            Math.min(Math.max(numberOf(a, 0), numberOf(a, 1)), numberOf(a, 2)),
        ),
        roundTo: plain('(value: number, digits: number): number', (a) =>
            Number(numberOf(a, 0).toFixed(wholeOf(a, 1, 0, 10))),
        ),
        percent: plain('(part: number, whole: number, digits?: number): number', (a) => {
            const whole = numberOf(a, 1);
            const value = whole === 0 ? 0 : (numberOf(a, 0) / whole) * 100;
            return Number(value.toFixed(wholeOf(a, 2, 0, 10, 0)));
        }),
        sqrt: plain('(value: number): number', (a) => {
            const value = numberOf(a, 0);
            return value < 0
                ? fail('sqrt() needs a number that is not negative.')
                : Math.sqrt(value);
        }),
        sign: plain('(value: number): number', (a) => Math.sign(numberOf(a, 0))),
    },
    'std/random': {
        chance: plain('(percent: number): boolean', (a) => Math.random() * 100 < numberOf(a, 0)),
        dice: list('(count: number, sides: number): number[]', (a) => {
            const sides = wholeOf(a, 1, 1, 1000000);
            const roll = () => Math.floor(Math.random() * sides) + 1;
            return Array.from({ length: wholeOf(a, 0, 0, 1000) }, roll);
        }),
        sample: list('<T>(list: readonly T[], count: number): T[]', (a) => {
            const items = [...listArg(a, 'sample')];
            const count = Math.min(wholeOf(a, 1, 0, 1000), items.length);
            return Array.from({ length: count }, () => items.splice(pick(items), 1)[0]);
        }),
        weighted: plain('<T>(options: readonly { item: T; weight: number }[]): T', (a) => {
            const options = listArg(a, 'weighted').map((o) => {
                if (!(o instanceof ObjectValue)) return fail('weighted() needs { item, weight }.');
                const weight = number(o.entries.get('weight'));
                if (!(weight >= 0 && weight < Infinity)) fail('Weights cannot be negative.');
                return { item: o.entries.get('item'), weight };
            });
            const total = options.reduce((t, o) => t + o.weight, 0);
            if (!total) fail('weighted() needs at least one weight above 0.');
            let left = Math.random() * total;
            const possible = options.filter((o) => o.weight > 0);
            return (possible.find((o) => (left -= o.weight) < 0) ?? possible.at(-1)!).item;
        }),
    },
    'std/time': {
        now: plain('(): number', () => Date.now()),
        parseDate: plain('(text: string): number | undefined', (a) => {
            const m = /^(\d{4}-\d\d-\d\d)(?:[ T](\d\d:\d\d(?::\d\d)?))?$/.exec(
                textArg(a, 0).trim(),
            );
            const time = m ? Date.parse(`${m[1]}T${m[2] ?? '00:00'}Z`) : NaN;
            // JavaScript turns "2026-02-31" into March
            if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== m![1]) {
                return undefined;
            }
            return time;
        }),
        formatDate: text('(date: number, format?: string): string', (a) => {
            const [day, clock] = dateOf(a, 0).toISOString().split('T');
            const [year, month, date] = day.replace(/^\+/, '').split('-');
            const [hours, minutes, seconds] = clock.split(/[:.]/);
            const parts: Record<string, string> = {
                YYYY: year,
                MM: month,
                DD: date,
                HH: hours,
                mm: minutes,
                ss: seconds,
            };
            const format = a[1] === undefined ? 'YYYY-MM-DD' : textArg(a, 1);
            return format.replace(/YYYY|MM|DD|HH|mm|ss/g, (key) => parts[key]);
        }),
        addDays: plain('(date: number, days: number): number', (a) =>
            dateOf([numberOf(a, 0) + numberOf(a, 1) * DAY_MS], 0).getTime(),
        ),
        daysBetween: plain('(from: number, to: number): number', (a) =>
            Math.floor((dateOf(a, 1).getTime() - dateOf(a, 0).getTime()) / DAY_MS),
        ),
        timestamp: text(
            '(date: number, style?: "t" | "T" | "d" | "D" | "f" | "F" | "R"): string',
            (a) => {
                const style = a[1] === undefined ? 'f' : textArg(a, 1);
                if (!/^[tTdDfFR]$/.test(style))
                    fail(`"${style.slice(0, 20)}" is not a time style.`);
                return `<t:${Math.floor(dateOf(a, 0).getTime() / 1000)}:${style}>`;
            },
        ),
    },
    'std/format': {
        thousands: text('(value: number): string', (a) =>
            numberOf(a, 0).toLocaleString('en-US', { maximumFractionDigits: 10 }),
        ),
        ordinal: text('(value: number): string', (a) => {
            const n = numberOf(a, 0);
            const [tens, ones] = [Math.abs(n) % 100, Math.abs(n) % 10];
            const special = tens >= 11 && tens <= 13;
            return `${n}${special ? 'th' : (['th', 'st', 'nd', 'rd'][ones] ?? 'th')}`;
        }),
        duration: text('(seconds: number): string', (a) => {
            let left = Math.floor(Math.abs(numberOf(a, 0)));
            const parts: string[] = [];
            for (const [unit, size] of [
                ['d', 86400],
                ['h', 3600],
                ['m', 60],
                ['s', 1],
            ] as const) {
                const n = Math.floor(left / size);
                left -= n * size;
                if (n) parts.push(`${n}${unit}`);
            }
            return parts.join(' ') || '0s';
        }),
        progressBar: text('(value: number, max: number, length?: number): string', (a) => {
            const length = wholeOf(a, 2, 1, 100, 10);
            const max = numberOf(a, 1);
            const share = max > 0 ? Math.min(Math.max(numberOf(a, 0) / max, 0), 1) : 0;
            const full = Math.round(share * length);
            return '█'.repeat(full) + '░'.repeat(length - full);
        }),
        textTable: text(
            '(rows: readonly (readonly (string | number | boolean | undefined)[])[]): string',
            (a) => {
                const rows = listArg(a, 'textTable').map((row) =>
                    listArg([row], 'textTable').map((cell) => display(cell)),
                );
                const widths: number[] = [];
                let size = 0;
                for (const row of rows) {
                    checkList(row.length);
                    row.forEach((cell, i) => (widths[i] = Math.max(widths[i] ?? 0, cell.length)));
                }
                const total = widths.reduce((t, w) => t + w + 2, 0);
                return rows
                    .map((row) => {
                        size += total;
                        if (size > 16000) fail('This table is too large.');
                        return row
                            .map((cell, i) => cell.padEnd(widths[i]))
                            .join('  ')
                            .trimEnd();
                    })
                    .join('\n');
            },
        ),
        bulletList: text(
            '(items: readonly (string | number | boolean | undefined)[], bullet?: string): string',
            (a) => {
                const bullet = a[1] === undefined ? '•' : textArg(a, 1).slice(0, 10);
                return listArg(a, 'bulletList')
                    .map((item) => `${bullet} ${toText(item)}`)
                    .join('\n');
            },
        ),
    },
};

export const STD_NAMES = Object.keys(MODULES);

export function stdExports(name: string): ModuleExport[] | undefined {
    if (!Object.hasOwn(MODULES, name)) return undefined;
    return Object.entries(MODULES[name]).map(([n, { type }]) => ({ n, kind: 'function', type }));
}

export function callStd(module: string, name: string, args: Value[], charge: Charge): Value {
    const functions = Object.hasOwn(MODULES, module) ? MODULES[module] : undefined;
    if (!functions || !Object.hasOwn(functions, name)) {
        return fail(`Unknown function "${name}" in "${module}".`);
    }
    return functions[name].run(args, charge);
}
