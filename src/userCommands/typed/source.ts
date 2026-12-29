import { TriggerInput } from './program';

/** Matches spaces and comments, so that code can start with a comment. */
const LEADING_TRIVIA = /^(?:\s+|\/\/[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/;
const FENCE = '```';
const CONTINUES = /^\s*~~~\s*$/;

export type DefinitionScan =
    /** Not a typed command */
    | { kind: 'none' }
    /** Looks like one, but not in a valid form */
    | { kind: 'invalid'; reason: 'no-code-block' | 'open-code-block' | 'extra-text' }
    | { kind: 'code'; code: string; continues: boolean };

const IMPORT = /^import\b[^;'"`]*["'][^"'\n]*["'][ \t]*;?/;
const KIND_CALL = /^(?:command\s*\(|(?:module|endpoint)\s*\(\s*\{)/;

/** Whether the first code after comments and imports is `command(`, `module({` or `endpoint({`. */
export function startsWithCommandCall(text: string): boolean {
    let rest = text.replace(LEADING_TRIVIA, '');
    for (let found = IMPORT.exec(rest); found; found = IMPORT.exec(rest)) {
        rest = rest.slice(found[0].length).replace(LEADING_TRIVIA, '');
    }
    return KIND_CALL.test(rest);
}

export function stripBotMention(content: string, botId: string): string {
    return content.replace(new RegExp(`<@!?${botId}>`, 'g'), '');
}

function splitCodeBlock(text: string): { before: string; code: string; after: string } | null {
    const start = text.indexOf(FENCE);
    const end = text.lastIndexOf(FENCE);
    if (start === -1 || end < start + FENCE.length) return null;

    return {
        before: text.slice(0, start),
        code: text
            .slice(start + FENCE.length, end)
            // Discord only reads a language name if the line has nothing else on it
            .replace(/^(?:typescript|ts|javascript|js)?[ \t]*\n/i, '')
            .replace(/\s+$/, ''),
        after: text.slice(end + FENCE.length),
    };
}

/** Reads a message that mentions the bot. The mention must already be removed. */
export function scanDefinition(rawText: string): DefinitionScan {
    const text = rawText.replace(/\r\n?/g, '\n');
    const block = splitCodeBlock(text);

    if (!block) {
        if (startsWithCommandCall(text)) {
            return { kind: 'invalid', reason: 'no-code-block' };
        }
        const open = text.indexOf(FENCE);
        if (open !== -1) {
            const rest = text.slice(open + FENCE.length).replace(/^\w*[ \t]*\n/, '');
            if (startsWithCommandCall(rest)) {
                return { kind: 'invalid', reason: 'open-code-block' };
            }
        }
        return { kind: 'none' };
    }

    if (!startsWithCommandCall(block.code)) {
        return startsWithCommandCall(text)
            ? { kind: 'invalid', reason: 'no-code-block' }
            : { kind: 'none' };
    }
    return finishScan(block);
}

/** Reads a later message of a command that is spread over several messages. */
export function scanContinuation(rawText: string): DefinitionScan {
    const block = splitCodeBlock(rawText.replace(/\r\n?/g, '\n'));
    return block ? finishScan(block) : { kind: 'none' };
}

function finishScan(block: { before: string; code: string; after: string }): DefinitionScan {
    const continues = CONTINUES.test(block.after);
    if (block.before.trim() || (block.after.trim() && !continues)) {
        return { kind: 'invalid', reason: 'extra-text' };
    }
    return { kind: 'code', code: block.code, continues };
}

/** `/.../` is a regex, `"..."` is text without the quotes, and everything else is text. */
export function parseTriggerInput(raw: string): TriggerInput {
    const trimmed = raw.trim();
    if (trimmed.length > 2 && trimmed.startsWith('/') && trimmed.endsWith('/')) {
        return { type: 'regex', value: trimmed.slice(1, -1) };
    }
    if (trimmed.length > 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
        return { type: 'string', value: trimmed.slice(1, -1) };
    }
    return { type: 'string', value: trimmed };
}

function formatTriggerInput(trigger: TriggerInput): string {
    if (trigger.type === 'regex') return `/${trigger.value}/`;
    const plain = parseTriggerInput(trigger.value);
    const isPlain = plain.type === 'string' && plain.value === trigger.value;
    return isPlain && !trigger.value.startsWith('--me') ? trigger.value : `"${trigger.value}"`;
}

export interface QuickCommand {
    trigger: TriggerInput;
    onlyMe: boolean;
    body: string;
    /** How many lines of the message come before `body` */
    bodyOffset: number;
}

export function isQuickCommand(content: string): boolean {
    return /^!qt(?:\s|$)/i.test(content);
}

export function parseQuickCommand(rawContent: string): QuickCommand {
    const lines = rawContent.replace(/\r\n?/g, '\n').split('\n');
    let rest = lines[0].slice('!qt'.length).trim();
    const onlyMe = /^--me(?:\s|$)/i.test(rest);
    if (onlyMe) rest = rest.slice('--me'.length);

    let bodyOffset = 1;
    while (bodyOffset < lines.length && !lines[bodyOffset].trim()) bodyOffset++;

    return {
        trigger: parseTriggerInput(rest),
        onlyMe,
        body: lines.slice(bodyOffset).join('\n').replace(/\s+$/, ''),
        bodyOffset,
    };
}

export function setQuickTrigger(rawContent: string, trigger: TriggerInput): string {
    const { onlyMe } = parseQuickCommand(rawContent);
    const newline = rawContent.indexOf('\n');
    const rest = newline === -1 ? '' : rawContent.slice(newline);
    return `!qt ${onlyMe ? '--me ' : ''}${formatTriggerInput(trigger)}${rest}`;
}

/**
 * Turns the text of a `!qt` command into the inside of a template string. Only `${...}` stays code.
 * Returns the line of the problem if an expression is not closed or contains a backtick.
 */
export function quickBodyToTemplate(
    body: string,
): { ok: true; template: string } | { ok: false; line: number; message: string } {
    let out = '';
    let i = 0;
    while (i < body.length) {
        if (body.startsWith('\\${', i)) {
            out += '\\${';
            i += 3;
            continue;
        }
        if (body.startsWith('${', i)) {
            const end = body.indexOf('}', i);
            const line = body.slice(0, i).split('\n').length;
            if (end === -1) {
                return {
                    ok: false,
                    line,
                    message: 'This "${" is never closed. To show it as text, write "\\${".',
                };
            }
            const expr = body.slice(i, end + 1);
            if (expr.includes('`')) {
                return { ok: false, line, message: 'Backticks cannot be used inside "${...}".' };
            }
            out += expr;
            i = end + 1;
            continue;
        }
        const ch = body[i];
        out += ch === '`' || ch === '\\' ? `\\${ch}` : ch;
        i++;
    }
    return { ok: true, template: out };
}
