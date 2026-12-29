import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../logger';
import {
    buildAliasIndex,
    LegacyTagEntry,
    LegacyTagNavigationFile,
    LegacyTagStorageFile,
    loadLegacyTagNavigation,
    resolveCanonicalTagName,
} from '../services/legacyTagService';
import { UserCommandStorage } from './storage';
import { TriggerPool } from './triggerPool';
import { buildTypedCommand } from './typed/commandFile';
import { compilerClient } from './typed/compilerClient';
import { UserCommandJson, UserCommandTrigger } from './types';

export interface TagConversionOptions {
    tag?: string;
    overwrite?: boolean;
    category?: string;
    navigationPath?: string;
    legacyStorageDir?: string;
    legacyMediaDir?: string;
    userCommandsStorage?: UserCommandStorage;
    triggerPool?: TriggerPool;
}

export interface TagConversionDetail {
    name: string;
    status: 'converted' | 'overwritten' | 'skipped' | 'error';
    reason?: string;
    mediaCount?: number;
    aliasesCount?: number;
}

export interface TagConversionResult {
    totalScanned: number;
    converted: number;
    overwritten: number;
    skipped: number;
    errors: number;
    details: TagConversionDetail[];
}

export function collectTagAliases(
    tagName: string,
    entry: LegacyTagEntry,
    navigation: LegacyTagNavigationFile,
): string[] {
    const aliasSet = new Set<string>();
    const normalizedName = tagName.trim().toLowerCase();

    for (const a of entry.aliases ?? []) {
        if (a && a.trim().toLowerCase() !== normalizedName) {
            aliasSet.add(a.trim());
        }
    }

    for (const [alias, target] of Object.entries(navigation.aliases ?? {})) {
        if (target && target.trim().toLowerCase() === normalizedName) {
            if (alias && alias.trim().toLowerCase() !== normalizedName) {
                aliasSet.add(alias.trim());
            }
        }
    }

    return Array.from(aliasSet).sort((a, b) => a.localeCompare(b));
}

/** Text as a template string, which keeps line breaks readable. Nothing in it is evaluated. */
function toTemplate(text: string): string {
    return `\`${text.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${')}\``;
}

export function buildCommandSource(options: {
    name: string;
    description: string;
    category: string;
    aliases: string[];
    content?: string;
    mediaCount: number;
}): string {
    const { name, description, category, aliases, content, mediaCount } = options;
    const lines = [
        'command({',
        `    name: ${JSON.stringify(name)},`,
        `    description: ${JSON.stringify(description)},`,
        `    category: ${JSON.stringify(category)},`,
        `    trigger: ${JSON.stringify(name)},`,
        ...(aliases.length > 0 ? [`    aliases: ${JSON.stringify(aliases)},`] : []),
        '});',
        '',
    ];
    if (content) lines.push(`reply(${toTemplate(content)});`);
    for (let i = 1; i <= mediaCount; i++) lines.push(`say(file(${i}));`);
    return lines.join('\n');
}

/** Compiles and saves one tag as a user command. Throws if the tag cannot be a valid command. */
async function saveTag(tag: {
    storage: UserCommandStorage;
    name: string;
    authorId: string;
    category: string;
    aliases: string[];
    content: string;
    media: Array<{ filename: string; buffer: Buffer }>;
    createdAt?: string;
    beforeSave: () => void;
}): Promise<UserCommandJson> {
    const { storage, name, category, aliases, content, media } = tag;
    const description = `Legacy tag: ${name}`;
    const mediaCount = media.length;
    const source = buildCommandSource({
        name,
        description,
        category,
        aliases,
        content,
        mediaCount,
    });
    const files = media.map((m) => m.filename);
    const compiled = await compilerClient.compile({ kind: 'command', source, files });
    if (!compiled.ok) throw new Error(compiled.errors[0].message);

    const cmd = buildTypedCommand(compiled, source, { author: tag.authorId, name, description });
    if (tag.createdAt) cmd.metadata.creation_date = tag.createdAt;
    tag.beforeSave();
    storage.saveCommand(cmd, source, media);
    return cmd;
}

export async function convertLegacyTags(
    options: TagConversionOptions = {},
): Promise<TagConversionResult> {
    const navigationPath =
        options.navigationPath ?? path.resolve(process.cwd(), 'data', 'tag_navigation.json');
    const legacyStorageDir =
        options.legacyStorageDir ??
        path.resolve(process.cwd(), 'data', 'legacy_tags', 'tag_storage');
    const legacyMediaDir =
        options.legacyMediaDir ?? path.resolve(process.cwd(), 'data', 'legacy_tags', 'tag_media');

    const storage = options.userCommandsStorage ?? new UserCommandStorage();
    const triggerPool = options.triggerPool;
    const overwrite = options.overwrite ?? false;
    const category = options.category ?? 'General';

    const result: TagConversionResult = {
        totalScanned: 0,
        converted: 0,
        overwritten: 0,
        skipped: 0,
        errors: 0,
        details: [],
    };

    if (!fs.existsSync(navigationPath)) {
        result.errors = 1;
        result.details.push({
            name: options.tag ?? 'all',
            status: 'error',
            reason: `Navigation file not found at ${navigationPath}`,
        });
        return result;
    }

    const navigation = loadLegacyTagNavigation(navigationPath);
    const aliasIndex = buildAliasIndex(navigation);

    let targetTagNames: string[] = [];

    if (options.tag && options.tag.trim().toLowerCase() !== 'all') {
        const canonical = resolveCanonicalTagName(options.tag, navigation, aliasIndex);
        if (!canonical) {
            result.totalScanned = 1;
            result.errors = 1;
            result.details.push({
                name: options.tag,
                status: 'error',
                reason: `Tag "${options.tag}" was not found in legacy tags navigation.`,
            });
            return result;
        }
        targetTagNames = [canonical];
    } else {
        targetTagNames = Object.keys(navigation.tags ?? {});
    }

    result.totalScanned = targetTagNames.length;
    const storageCache = new Map<string, LegacyTagStorageFile>();

    for (const tagName of targetTagNames) {
        try {
            const entry = navigation.tags?.[tagName];
            if (!entry) {
                result.errors++;
                result.details.push({
                    name: tagName,
                    status: 'error',
                    reason: `No entry found in navigation tags for "${tagName}".`,
                });
                continue;
            }

            const existingCmd = storage.getCommand(tagName);
            const isOverwrite = Boolean(existingCmd);

            if (isOverwrite && !overwrite) {
                result.skipped++;
                result.details.push({
                    name: tagName,
                    status: 'skipped',
                    reason: `Command "${tagName}" already exists. Use overwrite option to replace.`,
                });
                continue;
            }

            const aliases = collectTagAliases(tagName, entry, navigation);
            const dummyTrigger: UserCommandTrigger = {
                type: 'string',
                value: tagName,
                scope: 'everyone',
            };

            let replaced: string | undefined;
            if (triggerPool) {
                const conflict = triggerPool.findConflictingCommand(dummyTrigger, aliases, tagName);
                if (conflict && conflict.metadata.name.toLowerCase() !== tagName.toLowerCase()) {
                    if (!overwrite) {
                        result.skipped++;
                        result.details.push({
                            name: tagName,
                            status: 'skipped',
                            reason: `Trigger or alias conflicts with existing command "${conflict.metadata.name}".`,
                        });
                        continue;
                    } else {
                        // Only once the new command is known to be valid
                        replaced = conflict.metadata.name;
                    }
                }
            }

            const beforeSave = () => {
                if (!replaced) return;
                storage.deleteCommand(replaced);
                triggerPool?.unregisterCommand(replaced);
            };

            let authorId = '0';
            if (entry.file) {
                const match = entry.file.match(/user_(\d+)\.json/i);
                if (match) {
                    authorId = match[1];
                }
            }
            if (authorId === '0' && entry.owner) {
                authorId = String(entry.owner);
            }

            if (entry.type?.toLowerCase() === 'logic') {
                const content = 'Logic tags are not supported in this read-only legacy tag system.';
                const cmdJson = await saveTag({
                    storage,
                    name: tagName,
                    authorId,
                    category,
                    aliases,
                    content,
                    media: [],
                    beforeSave,
                });
                if (triggerPool) {
                    triggerPool.registerCommand(cmdJson);
                }

                if (isOverwrite) {
                    result.overwritten++;
                    result.details.push({
                        name: tagName,
                        status: 'overwritten',
                        aliasesCount: aliases.length,
                        mediaCount: 0,
                    });
                } else {
                    result.converted++;
                    result.details.push({
                        name: tagName,
                        status: 'converted',
                        aliasesCount: aliases.length,
                        mediaCount: 0,
                    });
                }
                continue;
            }

            const storageFile = entry.file ? path.resolve(legacyStorageDir, entry.file) : null;
            if (!storageFile || !fs.existsSync(storageFile)) {
                result.errors++;
                result.details.push({
                    name: tagName,
                    status: 'error',
                    reason: `Storage file "${entry.file}" does not exist.`,
                });
                continue;
            }

            let storageData = storageCache.get(storageFile);
            if (!storageData) {
                try {
                    storageData = JSON.parse(
                        fs.readFileSync(storageFile, 'utf-8'),
                    ) as LegacyTagStorageFile;
                    storageCache.set(storageFile, storageData);
                } catch (readErr) {
                    result.errors++;
                    result.details.push({
                        name: tagName,
                        status: 'error',
                        reason: `Failed to read storage file: ${readErr}`,
                    });
                    continue;
                }
            }

            const normalizedTagKey = tagName.toLowerCase();
            const storedTag = Object.entries(storageData.tags ?? {}).find(
                ([name]) => name.toLowerCase() === normalizedTagKey,
            )?.[1];

            if (!storedTag) {
                result.errors++;
                result.details.push({
                    name: tagName,
                    status: 'error',
                    reason: `Tag "${tagName}" not found in storage file "${entry.file}".`,
                });
                continue;
            }

            const content = (storedTag.content ?? '').trim();
            const mediaFileNames = (storedTag.media_files ?? []).filter(Boolean) as string[];

            const mediaBuffers: Array<{ filename: string; buffer: Buffer }> = [];
            for (const mf of mediaFileNames) {
                const mfPath = path.resolve(legacyMediaDir, mf);
                if (fs.existsSync(mfPath)) {
                    try {
                        const buffer = fs.readFileSync(mfPath);
                        mediaBuffers.push({ filename: mf, buffer });
                    } catch (mErr) {
                        logger.warn(`Failed to read legacy media file ${mfPath}: ${mErr}`);
                    }
                } else {
                    logger.warn(`Legacy media file ${mf} does not exist at ${mfPath}`);
                }
            }

            const cmdJson = await saveTag({
                storage,
                name: tagName,
                authorId,
                category,
                aliases,
                content:
                    content || mediaBuffers.length > 0
                        ? content
                        : `Tag **${tagName}** exists but has no content or media.`,
                media: mediaBuffers,
                createdAt: storedTag.created_at,
                beforeSave,
            });

            if (triggerPool) {
                triggerPool.registerCommand(cmdJson);
            }

            if (isOverwrite) {
                result.overwritten++;
                result.details.push({
                    name: tagName,
                    status: 'overwritten',
                    aliasesCount: aliases.length,
                    mediaCount: mediaBuffers.length,
                });
            } else {
                result.converted++;
                result.details.push({
                    name: tagName,
                    status: 'converted',
                    aliasesCount: aliases.length,
                    mediaCount: mediaBuffers.length,
                });
            }
        } catch (err) {
            result.errors++;
            result.details.push({
                name: tagName,
                status: 'error',
                reason: `Unexpected error: ${err}`,
            });
            logger.error(`Error converting legacy tag "${tagName}": ${err}`);
        }
    }

    return result;
}
