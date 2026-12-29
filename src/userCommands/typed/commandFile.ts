import { UserCommandStorage } from '../storage';
import { UserCommandJson } from '../types';
import { compilerClient } from './compilerClient';
import { CompileError, CompileLibrary, CompileOutput, TriggerInput } from './program';
import { isQuickCommand, setQuickTrigger } from './source';

export function buildTypedCommand(
    compiled: CompileOutput,
    raw: string,
    defaults: { author: string; name: string; description: string },
): UserCommandJson {
    const { settings, program, kind, needs, module, endpoint } = compiled;
    const name = settings.name ?? defaults.name;
    return {
        syntax: 2,
        metadata: {
            author: defaults.author,
            storage_used: Buffer.byteLength(raw, 'utf-8'),
            creation_date: new Date().toISOString(),
            name,
            description: settings.description || defaults.description,
            category: settings.category || 'General',
            raw: `${name}.md`,
            cooldown: settings.cooldown ?? 5,
            roles: settings.roles,
            channels: settings.channels,
            enabled: settings.enabled,
        },
        media: {},
        trigger: settings.trigger,
        aliases: settings.aliases,
        regexAliases: settings.regexAliases,
        coauthors: settings.coauthors,
        // Kept empty, so that code for the old syntax can always read it
        actions: [],
        program,
        needs,
        ...(kind === 'module' || kind === 'endpoint' ? { kind } : {}),
        ...(module ? { module } : {}),
        ...(endpoint ? { endpoint } : {}),
    };
}

/** Names of the attached files, in order */
export function attachedFiles(cmd: UserCommandJson): string[] {
    const byIndex = new Map(Object.values(cmd.media).map((m) => [m.index, m.filename]));
    return [...byIndex.entries()].sort(([a], [b]) => a - b).map(([, filename]) => filename);
}

/**
 * Changes the trigger or adds an alias, both in the stored source and in the compiled command.
 * Returns the problem if the change is not possible.
 */
export async function editTypedCommand(
    storage: UserCommandStorage,
    name: string,
    change: { setTrigger?: TriggerInput; addAlias?: TriggerInput },
    libraryFor?: (source: string, cmd: UserCommandJson) => CompileLibrary,
): Promise<{ ok: true } | { ok: false; error: string }> {
    const cmd = storage.getCommand(name);
    const raw = storage.getRawCommand(name);
    if (!cmd || raw === null) return { ok: false, error: 'The command was not found.' };

    if (cmd.kind) return { ok: false, error: `This is a ${cmd.kind}, which has no trigger.` };

    const { setTrigger, addAlias } = change;
    for (const input of [setTrigger, addAlias]) {
        if (input && !input.value) return { ok: false, error: 'A trigger cannot be empty.' };
        if (input?.type !== 'regex') continue;
        try {
            new RegExp(input.value, 'i');
        } catch (err: any) {
            return { ok: false, error: String(err.message) };
        }
    }

    if (isQuickCommand(raw)) {
        if (setTrigger) cmd.trigger = { ...setTrigger, scope: cmd.trigger.scope };
        if (addAlias?.type === 'regex') {
            cmd.regexAliases = [...(cmd.regexAliases ?? []), { value: addAlias.value }];
        } else if (addAlias) {
            cmd.aliases = [...(cmd.aliases ?? []), addAlias.value];
        }
        storage.saveCommand(cmd, setTrigger ? setQuickTrigger(raw, setTrigger) : raw);
        return { ok: true };
    }

    const files = attachedFiles(cmd);
    const result = await compilerClient.compile({
        kind: 'edit',
        source: raw,
        files,
        library: libraryFor?.(raw, cmd),
        ...change,
    });
    if (!result.ok) return { ok: false, error: result.errors[0].message };

    cmd.trigger = result.settings.trigger;
    cmd.aliases = result.settings.aliases;
    cmd.regexAliases = result.settings.regexAliases;
    cmd.program = result.program;
    cmd.needs = result.needs;
    cmd.metadata.storage_used = Buffer.byteLength(result.source, 'utf-8');
    storage.saveCommand(cmd, result.source);
    return { ok: true };
}

/**
 * The reply for a command that was not saved. `origin` gives the message, line and text that belong to
 * each line of the compiled source.
 */
export function formatCompileErrors(
    errors: CompileError[],
    origin: Array<{ message: number; line: number; text: string }>,
): string {
    const several = origin.some((o) => o.message > 1);
    const shown = errors.slice(0, 5).map(({ line, message, hint }) => {
        const from = origin[line - 1];
        const place = !from
            ? ''
            : `${several ? `Message ${from.message}, line` : 'Line'} ${from.line}: `;
        const code = from?.text.trim().slice(0, 100);
        return [
            `${place}${message.slice(0, 250)}`,
            ...(code ? [`    ${code}`] : []),
            ...(hint ? [`    Hint: ${hint.slice(0, 200)}`] : []),
        ].join('\n');
    });
    if (errors.length > shown.length) shown.push(`... and ${errors.length - shown.length} more`);

    const count = `${errors.length} problem${errors.length === 1 ? '' : 's'}`;
    let text = shown.join('\n');
    // Leaves room for the first line within Discord's 2000 characters
    if (text.length > 1850) text = `${text.slice(0, 1850)}...`;
    // The user's own code must not be able to close the code block
    text = text.replace(/```/g, "'''");
    return `❌ Command not saved: ${count}\n\`\`\`text\n${text}\n\`\`\``;
}
