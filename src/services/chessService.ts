import fs from 'node:fs';
import path from 'node:path';
import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    Colors,
    EmbedBuilder,
    StringSelectMenuBuilder,
} from 'discord.js';
import { config } from '../config';
import { logger } from '../logger';

export type ChessColorPreference = 'random' | 'white' | 'black';
export type ApiMatchStatus = 'waiting' | 'active' | 'finished' | 'aborted';
export type ChessSpeed = 'bullet' | 'blitz' | 'rapid' | 'classical';

export interface ChessVariantDefinition {
    slug: string;
    name: string;
    emoji: string;
    aliases: string[];
    summary: string;
}

/** Variants supported by the web app (API.md section 3.1b). */
export const CHESS_VARIANTS: ChessVariantDefinition[] = [
    {
        slug: 'standard',
        name: 'Standard',
        emoji: '♟️',
        aliases: ['chess', 'classic'],
        summary: 'Normal chess.',
    },
    {
        slug: 'kingofthehill',
        name: 'King of the Hill',
        emoji: '⛰️',
        aliases: ['koth', 'kingofthehill'],
        summary: 'A king reaching d4, e4, d5 or e5 wins at once.',
    },
    {
        slug: 'threecheck',
        name: 'Three-check',
        emoji: '3️⃣',
        aliases: ['3check'],
        summary: 'Giving check a third time wins.',
    },
    {
        slug: 'atomic',
        name: 'Atomic',
        emoji: '💥',
        aliases: [],
        summary: 'Captures explode, removing nearby non-pawn pieces. Kings cannot capture.',
    },
    {
        slug: 'antichess',
        name: 'Antichess',
        emoji: '🔄',
        aliases: ['losing', 'losingchess', 'giveaway'],
        summary: 'Captures are forced; lose all your pieces (or get stalemated) to win.',
    },
    {
        slug: 'fogofwar',
        name: 'Fog of War',
        emoji: '🌫️',
        aliases: ['fog', 'fow', 'darkchess'],
        summary: 'You only see squares your pieces can reach. Capture the king to win.',
    },
];

export const CHESS_SPEEDS: ChessSpeed[] = ['bullet', 'blitz', 'rapid', 'classical'];
export const DEFAULT_CHESS_VARIANT = 'standard';
export const DEFAULT_CHESS_SPEED: ChessSpeed = 'rapid';
export const DEFAULT_TIME_CONTROL_LABEL = '10+0';

export interface ChessVariantInfo {
    slug: string;
    name?: string;
    description?: string;
}

export interface TimeControlInfo {
    initialSeconds: number;
    incrementSeconds: number;
    label: string;
    category: ChessSpeed;
}

/** Normalizes a variant name/alias to its slug. Returns undefined for unknown variants. */
export function normalizeVariant(input?: string | null): string | undefined {
    if (input === undefined || input === null || input.trim() === '') {
        return DEFAULT_CHESS_VARIANT;
    }
    const key = input.toLowerCase().replace(/[\s\-_]/g, '');
    const found = CHESS_VARIANTS.find((v) => v.slug === key || v.aliases.includes(key));
    return found?.slug;
}

export function normalizeSpeed(input?: string | null): ChessSpeed | undefined {
    if (input === undefined || input === null || input.trim() === '') {
        return DEFAULT_CHESS_SPEED;
    }
    const key = input.trim().toLowerCase() as ChessSpeed;
    return CHESS_SPEEDS.includes(key) ? key : undefined;
}

export function getVariantDefinition(
    variant?: string | ChessVariantInfo | null,
): ChessVariantDefinition | undefined {
    const raw = typeof variant === 'string' ? variant : variant?.slug;
    const slug = normalizeVariant(raw);
    return CHESS_VARIANTS.find((v) => v.slug === slug);
}

export function getVariantSlug(variant?: string | ChessVariantInfo | null): string {
    return getVariantDefinition(variant)?.slug ?? DEFAULT_CHESS_VARIANT;
}

export function formatVariantName(variant?: string | ChessVariantInfo | null): string {
    if (variant && typeof variant === 'object' && variant.name) {
        return variant.name;
    }
    const def = getVariantDefinition(variant);
    if (def) {
        return def.name;
    }
    return typeof variant === 'string' && variant ? variant : 'Standard';
}

export function formatSpeedName(speed?: string | null): string {
    const s = (speed || DEFAULT_CHESS_SPEED).toLowerCase();
    return s.charAt(0).toUpperCase() + s.slice(1);
}

export function speedCategoryFor(initialSeconds: number, incrementSeconds: number): ChessSpeed {
    const estimate = initialSeconds + 40 * incrementSeconds;
    if (estimate < 180) return 'bullet';
    if (estimate < 480) return 'blitz';
    if (estimate < 1500) return 'rapid';
    return 'classical';
}

function formatMinutes(seconds: number): string {
    const minutes = seconds / 60;
    return Number.isInteger(minutes) ? String(minutes) : String(Number(minutes.toFixed(2)));
}

const TIME_CONTROL_PRESETS: Record<string, [number, number]> = {
    bullet: [60, 0],
    blitz: [300, 0],
    rapid: [600, 0],
    classical: [1800, 0],
};

/**
 * Parses a user-supplied time control (preset, "M+S", or minutes) and validates it against the
 * server limits (initial 30 s - 180 min, increment 0 - 60 s). Untimed games are rejected.
 */
export function parseTimeControl(
    input?: string | null,
): { ok: true; value: TimeControlInfo } | { ok: false; error: string } {
    const raw = (input ?? '').trim().toLowerCase();
    let initialSeconds: number;
    let incrementSeconds: number;

    if (raw === '') {
        [initialSeconds, incrementSeconds] = [600, 0];
    } else if (TIME_CONTROL_PRESETS[raw]) {
        [initialSeconds, incrementSeconds] = TIME_CONTROL_PRESETS[raw];
    } else if (['untimed', 'none', 'unlimited', '0', 'false', '∞'].includes(raw)) {
        return {
            ok: false,
            error: 'Untimed games are not supported. Every match needs a clock (e.g. `10+0`).',
        };
    } else {
        const plus = raw.match(/^(\d+(?:\.\d+)?)\s*(?:\+|\|)\s*(\d+)$/);
        const minutesOnly = raw.match(/^(\d+(?:\.\d+)?)\s*(?:m|min|mins|minutes)?$/);
        if (plus) {
            initialSeconds = Math.round(parseFloat(plus[1]) * 60);
            incrementSeconds = parseInt(plus[2], 10);
        } else if (minutesOnly) {
            initialSeconds = Math.round(parseFloat(minutesOnly[1]) * 60);
            incrementSeconds = 0;
        } else {
            return {
                ok: false,
                error: `Invalid time control \`${input}\`. Use \`minutes+increment\` (e.g. \`3+2\`), minutes (e.g. \`15\`), or a preset: bullet, blitz, rapid, classical.`,
            };
        }
    }

    if (initialSeconds <= 0) {
        return {
            ok: false,
            error: 'Untimed games are not supported. Every match needs a clock (e.g. `10+0`).',
        };
    }
    if (initialSeconds < 30 || initialSeconds > 180 * 60) {
        return {
            ok: false,
            error: 'Initial time must be between 30 seconds (`0.5`) and 180 minutes.',
        };
    }
    if (incrementSeconds < 0 || incrementSeconds > 60) {
        return { ok: false, error: 'Increment must be between 0 and 60 seconds.' };
    }

    return {
        ok: true,
        value: {
            initialSeconds,
            incrementSeconds,
            label: `${formatMinutes(initialSeconds)}+${incrementSeconds}`,
            category: speedCategoryFor(initialSeconds, incrementSeconds),
        },
    };
}

function formatTimeControl(tc?: TimeControlInfo | string | null): string {
    if (!tc) {
        return DEFAULT_TIME_CONTROL_LABEL;
    }
    if (typeof tc === 'string') {
        return tc;
    }
    const label = tc.label || `${formatMinutes(tc.initialSeconds)}+${tc.incrementSeconds}`;
    return tc.category ? `${label} (${formatSpeedName(tc.category)})` : label;
}

function formatVariantWithEmoji(variant?: string | ChessVariantInfo | null): string {
    const def = getVariantDefinition(variant);
    return `${def?.emoji ? `${def.emoji} ` : ''}${formatVariantName(variant)}`;
}

const REASON_LABELS: Record<string, string> = {
    checkmate: 'Checkmate',
    timeout: 'Ran out of time',
    timeout_vs_insufficient_material: 'Timeout vs. insufficient material',
    king_of_the_hill: 'King reached the hill',
    three_checks: 'Third check',
    king_exploded: 'King exploded',
    lost_all_pieces: 'Lost all pieces (wins)',
    stalemated: 'Stalemated (wins)',
    king_captured: 'King captured',
    resignation: 'Resignation',
    resign: 'Resignation',
    agreement: 'Draw by agreement',
    stalemate: 'Stalemate',
    insufficient_material: 'Insufficient material',
    threefold_repetition: 'Threefold repetition',
    fifty_move_rule: 'Fifty-move rule',
    forfeit: 'Forfeit',
    admin: 'Admin decision',
    abandoned: 'Abandoned',
};

export function formatResultReason(reason?: string | null): string {
    if (!reason) {
        return 'Completed';
    }
    const known = REASON_LABELS[reason.toLowerCase()];
    if (known) {
        return known;
    }
    const spaced = reason.replace(/_/g, ' ');
    return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export interface DiscordChessUser {
    id: string;
    username: string;
    displayName?: string;
}

export interface PendingChallenge {
    id: string;
    guildId: string;
    channelId: string;
    challengerId: string;
    challengerUsername: string;
    challengerDisplayName: string;
    opponentId: string;
    opponentUsername: string;
    opponentDisplayName: string;
    preferredColor: ChessColorPreference;
    /** Variant slug (defaults to standard for challenges created before variants existed). */
    variant?: string;
    /** Time control as accepted by the API, e.g. `{ initialSeconds: 180, incrementSeconds: 2 }`. */
    timeControl?: TimeControlInfo;
    messageId?: string;
    createdAt: number;
}

export interface ChallengeGameOptions {
    variant?: string;
    timeControl?: TimeControlInfo;
}

export interface TrackedMatchPlayer {
    userId: string;
    username: string;
    displayName?: string;
    code?: string;
    url?: string;
}

export interface TrackedMatch {
    matchId: string;
    guildId: string;
    channelId: string;
    messageId?: string;
    gameUrl: string;
    spectateUrl: string;
    status: ApiMatchStatus;
    white: TrackedMatchPlayer;
    black: TrackedMatchPlayer;
    variant?: string;
    timeControlLabel?: string;
    ratingPool?: string;
    createdAt: string;
    endedAt?: string | null;
    announcedEnd: boolean;
}

export interface ChessStore {
    challenges: PendingChallenge[];
    matches: TrackedMatch[];
}

export interface ApiPlayerStartInfo {
    playerId: string;
    code: string;
    username: string;
    elo: number;
    url: string;
}

export interface StartGameResponse {
    matchId: string;
    game: string;
    status: ApiMatchStatus;
    gameUrl: string;
    spectateUrl: string;
    timeControl?: TimeControlInfo;
    variant?: ChessVariantInfo | string;
    ratingPool?: string;
    players: {
        white: ApiPlayerStartInfo;
        black: ApiPlayerStartInfo;
    };
    createdAt: string;
}

export interface MatchCodesResponse {
    matchId: string;
    game: string;
    gameUrl: string;
    players: {
        white: { username: string; code: string };
        black: { username: string; code: string };
    };
}

export interface ApiPlayerStatusInfo {
    username: string;
    elo?: number;
    eloBefore?: number;
    eloAfter?: number | null;
}

export interface MatchStateSnapshot {
    fen?: string;
    pgn?: string;
    moveCount?: number;
    turn?: 'w' | 'b';
    inCheck?: boolean;
    lastMove?: {
        from: string;
        to: string;
        san: string;
        piece: string;
        color: 'w' | 'b';
    } | null;
}

export interface MatchResultInfo {
    winner?: 'white' | 'black' | 'draw' | 'abort' | null;
    reason?: string | null;
}

export interface MatchStatusResponse {
    matchId: string;
    game: string;
    status: ApiMatchStatus;
    players: {
        white: ApiPlayerStatusInfo;
        black: ApiPlayerStatusInfo;
    };
    state?: MatchStateSnapshot;
    result?: MatchResultInfo | null;
    timeControl?: TimeControlInfo | string;
    variant?: ChessVariantInfo | string;
    ratingPool?: string;
    gameUrl: string;
    spectateUrl: string;
    createdAt: string;
    startedAt?: string | null;
    endedAt?: string | null;
}

export interface BotMatchesResponse {
    matches: MatchStatusResponse[];
}

export interface MatchResultRequest {
    winner?: 'white' | 'black' | 'draw' | 'abort';
    winnerPlayerId?: string;
    winnerUsername?: string;
    reason?: string;
}

export interface LeaderboardEntry {
    rank?: number;
    username: string;
    elo: number;
    peakElo?: number;
    wins?: number;
    losses?: number;
    draws?: number;
    gamesPlayed?: number;
    winRate?: number;
}

export interface LeaderboardResponse {
    variant?: string;
    variantName?: string;
    speed?: string;
    pool?: string;
    total?: number;
    leaderboard?: LeaderboardEntry[];
    players?: LeaderboardEntry[];
    entries?: LeaderboardEntry[];
}

export interface LeaderboardQuery {
    variant?: string;
    speed?: string;
    limit?: number;
    offset?: number;
}

export interface LeaderboardPage {
    entries: LeaderboardEntry[];
    variant: string;
    variantName: string;
    speed: ChessSpeed;
    limit: number;
    offset: number;
    total?: number;
}

export interface PlayerPoolRating {
    pool: string;
    variant: string;
    speed: string;
    elo: number;
    peakElo?: number;
    gamesPlayed?: number;
    wins?: number;
    losses?: number;
    draws?: number;
}

export interface PlayerPoolQuery {
    variant?: string;
    speed?: string;
}

export interface ChessLoginCodeResponse {
    code: string;
    game?: string;
    username: string;
    externalId?: string;
    expiresAt: string;
    sessionTtlDays?: number;
    loginUrl?: string;
}

export interface RevokeSessionsResponse {
    ok: boolean;
    username: string;
    sessionsRevoked: number;
}

export interface PlayerStatsResponse {
    username: string;
    elo: number;
    peakElo?: number;
    highestElo?: number;
    gamesPlayed?: number;
    wins?: number;
    losses?: number;
    draws?: number;
    currentStreak?: number;
    bestStreak?: number;
    variant?: string;
    variantName?: string;
    speed?: string;
    ratings?: PlayerPoolRating[];
    recentMatches?: Array<{
        matchId: string;
        opponent?: string;
        result?: string;
        eloChange?: number;
        endedAt?: string;
    }>;
}

export interface ActiveMatchesResponse {
    matches: MatchStatusResponse[];
}

export class ChessApiError extends Error {
    public readonly status: number;

    constructor(status: number, message: string) {
        super(message);
        this.name = 'ChessApiError';
        this.status = status;
    }
}

export interface EloRoleTier {
    minElo: number;
    roleId: string;
}

export interface GuildChessRoleConfig {
    firstMatchRoleId?: string;
    topPlayerRoleId?: string;
    currentTopPlayerUserId?: string;
    stackEloRoles: boolean;
    eloTiers: EloRoleTier[];
    usernameToUserId: Record<string, string>;
}

export interface ChessRolesStore {
    guilds: Record<string, GuildChessRoleConfig>;
}

const DEFAULT_DATA_DIR = path.resolve(__dirname, '../../data/chess');
const MATCHES_FILE_NAME = 'matches.json';
const ROLES_FILE_NAME = 'roles.json';

let chessDataDir = DEFAULT_DATA_DIR;
let chessMatchesFile = path.join(DEFAULT_DATA_DIR, MATCHES_FILE_NAME);
let chessRolesFile = path.join(DEFAULT_DATA_DIR, ROLES_FILE_NAME);

interface ApiTestOverride {
    baseUrl?: string;
    apiKey?: string;
    fetchImpl?: typeof fetch;
}

let apiOverride: ApiTestOverride | null = null;

export function setChessDataDirForTesting(customDir: string): void {
    chessDataDir = customDir;
    chessMatchesFile = path.join(customDir, MATCHES_FILE_NAME);
    chessRolesFile = path.join(customDir, ROLES_FILE_NAME);
    if (!fs.existsSync(chessDataDir)) {
        fs.mkdirSync(chessDataDir, { recursive: true });
    }
}

export function resetChessDataDir(): void {
    chessDataDir = DEFAULT_DATA_DIR;
    chessMatchesFile = path.join(DEFAULT_DATA_DIR, MATCHES_FILE_NAME);
    chessRolesFile = path.join(DEFAULT_DATA_DIR, ROLES_FILE_NAME);
    if (!fs.existsSync(chessDataDir)) {
        fs.mkdirSync(chessDataDir, { recursive: true });
    }
}

export function setChessApiConfigForTesting(override: ApiTestOverride): void {
    apiOverride = override;
}

export function resetChessApiConfig(): void {
    apiOverride = null;
}

function getApiBaseUrl(): string {
    return (apiOverride?.baseUrl ?? config.env.chessApiBaseUrl).replace(/\/+$/, '');
}

function getBotApiKey(): string | undefined {
    return apiOverride?.apiKey !== undefined ? apiOverride.apiKey : config.env.chessBotApiKey;
}

function getFetchImpl(): typeof fetch {
    return apiOverride?.fetchImpl ?? globalThis.fetch;
}

export function isChessApiConfigured(): boolean {
    return Boolean(getBotApiKey()?.trim());
}

export function loadChessStore(): ChessStore {
    try {
        if (!fs.existsSync(chessDataDir)) {
            fs.mkdirSync(chessDataDir, { recursive: true });
        }
        if (!fs.existsSync(chessMatchesFile)) {
            const initial: ChessStore = { challenges: [], matches: [] };
            fs.writeFileSync(chessMatchesFile, JSON.stringify(initial, null, 2), 'utf-8');
            return initial;
        }
        const raw = fs.readFileSync(chessMatchesFile, 'utf-8');
        const parsed = JSON.parse(raw) as Partial<ChessStore>;
        return {
            challenges: Array.isArray(parsed.challenges) ? parsed.challenges : [],
            matches: Array.isArray(parsed.matches) ? parsed.matches : [],
        };
    } catch (error) {
        logger.error(`Failed to load chess store: ${error}`);
        return { challenges: [], matches: [] };
    }
}

export function saveChessStore(store: ChessStore): void {
    try {
        if (!fs.existsSync(chessDataDir)) {
            fs.mkdirSync(chessDataDir, { recursive: true });
        }
        fs.writeFileSync(chessMatchesFile, JSON.stringify(store, null, 2), 'utf-8');
    } catch (error) {
        logger.error(`Failed to save chess store: ${error}`);
    }
}

async function apiRequest<T>(
    endpoint: string,
    options: { method?: string; body?: unknown; requireAuth?: boolean } = {},
): Promise<T> {
    const requireAuth = options.requireAuth ?? true;
    const apiKey = getBotApiKey();

    if (requireAuth && !apiKey) {
        throw new ChessApiError(
            500,
            'Chess API key is not configured. Set CHESS_BOT_API_KEY in .env.',
        );
    }

    const headers: Record<string, string> = {
        Accept: 'application/json',
    };
    if (options.body !== undefined) {
        headers['Content-Type'] = 'application/json';
    }
    if (requireAuth && apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
    }

    const fetchFn = getFetchImpl();
    const url = `${getApiBaseUrl()}${endpoint.startsWith('/') ? endpoint : `/${endpoint}`}`;

    let response: Response;
    try {
        response = await fetchFn(url, {
            method: options.method ?? 'GET',
            headers,
            body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        });
    } catch (error) {
        throw new ChessApiError(503, `Failed to reach chess API: ${String(error)}`);
    }

    const text = await response.text();
    let parsed: any = null;
    if (text) {
        try {
            parsed = JSON.parse(text);
        } catch {
            parsed = null;
        }
    }

    if (!response.ok) {
        const message =
            parsed?.error || parsed?.message || `Chess API returned HTTP ${response.status}`;
        throw new ChessApiError(response.status, message);
    }

    return (parsed ?? {}) as T;
}

export function createPendingChallenge(
    guildId: string,
    channelId: string,
    challenger: DiscordChessUser,
    opponent: DiscordChessUser,
    preferredColor: ChessColorPreference = 'random',
    gameOptions: ChallengeGameOptions = {},
): { success: boolean; challenge?: PendingChallenge; error?: string } {
    if (challenger.id === opponent.id) {
        return { success: false, error: 'You cannot challenge yourself to a chess match.' };
    }

    const variant = normalizeVariant(gameOptions.variant);
    if (!variant) {
        return {
            success: false,
            error: `Unknown chess variant \`${gameOptions.variant}\`. Available: ${CHESS_VARIANTS.map((v) => v.slug).join(', ')}.`,
        };
    }

    let timeControl = gameOptions.timeControl;
    if (!timeControl) {
        const parsed = parseTimeControl(undefined);
        timeControl = parsed.ok ? parsed.value : undefined;
    }

    const store = loadChessStore();
    const duplicate = store.challenges.find(
        (c) =>
            c.channelId === channelId &&
            ((c.challengerId === challenger.id && c.opponentId === opponent.id) ||
                (c.challengerId === opponent.id && c.opponentId === challenger.id)),
    );

    if (duplicate) {
        return {
            success: false,
            error: 'There is already a pending challenge between you and that player in this channel.',
        };
    }

    const challenge: PendingChallenge = {
        id: `chg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        guildId,
        channelId,
        challengerId: challenger.id,
        challengerUsername: challenger.username,
        challengerDisplayName: challenger.displayName || challenger.username,
        opponentId: opponent.id,
        opponentUsername: opponent.username,
        opponentDisplayName: opponent.displayName || opponent.username,
        preferredColor,
        variant,
        timeControl,
        createdAt: Date.now(),
    };

    store.challenges.push(challenge);
    saveChessStore(store);
    recordPlayerUserMapping(guildId, challenger.id, challenger.username);
    recordPlayerUserMapping(guildId, opponent.id, opponent.username);
    return { success: true, challenge };
}

export function setChallengeMessageId(challengeId: string, messageId: string): void {
    const store = loadChessStore();
    const challenge = store.challenges.find((c) => c.id === challengeId);
    if (challenge) {
        challenge.messageId = messageId;
        saveChessStore(store);
    }
}

export function getPendingChallengeById(challengeId: string): PendingChallenge | undefined {
    const store = loadChessStore();
    return store.challenges.find((c) => c.id === challengeId);
}

export function getPendingChallengeForUser(
    channelId: string,
    opponentId: string,
    challengerId?: string,
): PendingChallenge | undefined {
    const store = loadChessStore();
    const matches = store.challenges.filter(
        (c) =>
            c.channelId === channelId &&
            c.opponentId === opponentId &&
            (!challengerId || c.challengerId === challengerId),
    );
    return matches[matches.length - 1];
}

export function getPendingChallengeByChallenger(
    channelId: string,
    challengerId: string,
): PendingChallenge | undefined {
    const store = loadChessStore();
    const matches = store.challenges.filter(
        (c) => c.channelId === channelId && c.challengerId === challengerId,
    );
    return matches[matches.length - 1];
}

export function cancelPendingChallenge(
    challengeId: string,
    userId: string,
): { success: boolean; challenge?: PendingChallenge; error?: string } {
    const store = loadChessStore();
    const idx = store.challenges.findIndex((c) => c.id === challengeId);
    if (idx === -1) {
        return { success: false, error: 'Pending challenge not found.' };
    }
    const challenge = store.challenges[idx];
    if (challenge.challengerId !== userId) {
        return { success: false, error: 'Only the challenger can cancel this challenge.' };
    }
    store.challenges.splice(idx, 1);
    saveChessStore(store);
    return { success: true, challenge };
}

export function declinePendingChallenge(
    challengeId: string,
    userId: string,
): { success: boolean; challenge?: PendingChallenge; error?: string } {
    const store = loadChessStore();
    const idx = store.challenges.findIndex((c) => c.id === challengeId);
    if (idx === -1) {
        return { success: false, error: 'Pending challenge not found.' };
    }
    const challenge = store.challenges[idx];
    if (challenge.opponentId !== userId) {
        return { success: false, error: 'Only the challenged player can decline this challenge.' };
    }
    store.challenges.splice(idx, 1);
    saveChessStore(store);
    return { success: true, challenge };
}

export function clearChannelChallenges(channelId: string): number {
    const store = loadChessStore();
    const before = store.challenges.length;
    store.challenges = store.challenges.filter((c) => c.channelId !== channelId);
    const removed = before - store.challenges.length;
    if (removed > 0) {
        saveChessStore(store);
    }
    return removed;
}

export async function acceptPendingChallenge(
    challengeId: string,
    userId: string,
): Promise<{
    success: boolean;
    match?: TrackedMatch;
    startResponse?: StartGameResponse;
    error?: string;
}> {
    const store = loadChessStore();
    const idx = store.challenges.findIndex((c) => c.id === challengeId);
    if (idx === -1) {
        return { success: false, error: 'Pending challenge not found or already resolved.' };
    }

    const challenge = store.challenges[idx];
    if (challenge.opponentId !== userId) {
        return {
            success: false,
            error: 'Only the challenged player can accept this challenge.',
        };
    }

    const challengerPlayer = {
        username: challenge.challengerUsername,
        externalId: challenge.challengerId,
    };
    const opponentPlayer = {
        username: challenge.opponentUsername,
        externalId: challenge.opponentId,
    };

    const assignColors = challenge.preferredColor === 'random' ? 'random' : 'ordered';
    const player1 = challenge.preferredColor === 'black' ? opponentPlayer : challengerPlayer;
    const player2 = challenge.preferredColor === 'black' ? challengerPlayer : opponentPlayer;

    let startResponse: StartGameResponse;
    try {
        startResponse = await apiRequest<StartGameResponse>('/games/start', {
            method: 'POST',
            body: {
                game: 'chess',
                player1,
                player2,
                assignColors,
                variant: challenge.variant || DEFAULT_CHESS_VARIANT,
                timeControl: challenge.timeControl
                    ? {
                          initialSeconds: challenge.timeControl.initialSeconds,
                          incrementSeconds: challenge.timeControl.incrementSeconds,
                      }
                    : DEFAULT_TIME_CONTROL_LABEL,
                metadata: {
                    guildId: challenge.guildId,
                    channelId: challenge.channelId,
                },
            },
        });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { success: false, error: message };
    }

    const whiteIsChallenger =
        startResponse.players.white.username.toLowerCase() ===
        challenge.challengerUsername.toLowerCase();

    const whiteUser: TrackedMatchPlayer = whiteIsChallenger
        ? {
              userId: challenge.challengerId,
              username: startResponse.players.white.username,
              displayName: challenge.challengerDisplayName,
              code: startResponse.players.white.code,
              url: startResponse.players.white.url,
          }
        : {
              userId: challenge.opponentId,
              username: startResponse.players.white.username,
              displayName: challenge.opponentDisplayName,
              code: startResponse.players.white.code,
              url: startResponse.players.white.url,
          };

    const blackUser: TrackedMatchPlayer = whiteIsChallenger
        ? {
              userId: challenge.opponentId,
              username: startResponse.players.black.username,
              displayName: challenge.opponentDisplayName,
              code: startResponse.players.black.code,
              url: startResponse.players.black.url,
          }
        : {
              userId: challenge.challengerId,
              username: startResponse.players.black.username,
              displayName: challenge.challengerDisplayName,
              code: startResponse.players.black.code,
              url: startResponse.players.black.url,
          };

    const match: TrackedMatch = {
        matchId: startResponse.matchId,
        guildId: challenge.guildId,
        channelId: challenge.channelId,
        gameUrl: startResponse.gameUrl,
        spectateUrl: startResponse.spectateUrl,
        status: startResponse.status,
        white: whiteUser,
        black: blackUser,
        variant: startResponse.variant
            ? getVariantSlug(startResponse.variant)
            : challenge.variant || DEFAULT_CHESS_VARIANT,
        timeControlLabel:
            startResponse.timeControl?.label ||
            challenge.timeControl?.label ||
            DEFAULT_TIME_CONTROL_LABEL,
        ratingPool: startResponse.ratingPool,
        createdAt: startResponse.createdAt || new Date().toISOString(),
        endedAt: null,
        announcedEnd: false,
    };

    // Reload store before mutating in case concurrent updates happened during the API call
    const freshStore = loadChessStore();
    freshStore.challenges = freshStore.challenges.filter((c) => c.id !== challenge.id);
    freshStore.matches.push(match);
    saveChessStore(freshStore);
    recordPlayerUserMapping(challenge.guildId, whiteUser.userId, whiteUser.username);
    recordPlayerUserMapping(challenge.guildId, blackUser.userId, blackUser.username);

    return { success: true, match, startResponse };
}

export function getTrackedMatchById(matchId: string): TrackedMatch | undefined {
    const store = loadChessStore();
    return store.matches.find((m) => m.matchId === matchId);
}

export function listTrackedMatches(guildId?: string, onlyOpen = false): TrackedMatch[] {
    const store = loadChessStore();
    return store.matches
        .filter((m) => !guildId || m.guildId === guildId)
        .filter((m) => !onlyOpen || m.status === 'waiting' || m.status === 'active')
        .slice()
        .reverse();
}

export function getLatestMatchInChannel(
    channelId: string,
    onlyOpen = false,
): TrackedMatch | undefined {
    const store = loadChessStore();
    const filtered = store.matches.filter(
        (m) =>
            m.channelId === channelId &&
            (!onlyOpen || m.status === 'waiting' || m.status === 'active'),
    );
    return filtered[filtered.length - 1];
}

export function getLatestMatchForUser(
    guildId: string,
    userId: string,
    channelId?: string,
): TrackedMatch | undefined {
    const store = loadChessStore();
    const matches = store.matches.filter(
        (m) =>
            m.guildId === guildId &&
            (!channelId || m.channelId === channelId) &&
            (m.status === 'waiting' || m.status === 'active') &&
            (m.white.userId === userId || m.black.userId === userId),
    );
    if (matches.length > 0) {
        return matches[matches.length - 1];
    }
    if (channelId) {
        const guildMatches = store.matches.filter(
            (m) =>
                m.guildId === guildId &&
                (m.status === 'waiting' || m.status === 'active') &&
                (m.white.userId === userId || m.black.userId === userId),
        );
        return guildMatches[guildMatches.length - 1];
    }
    return undefined;
}

export async function getPlayerCodeForMatch(
    matchId: string,
    userId: string,
): Promise<{
    success: boolean;
    side?: 'white' | 'black';
    code?: string;
    playUrl?: string;
    gameUrl?: string;
    error?: string;
}> {
    const store = loadChessStore();
    const match = store.matches.find((m) => m.matchId === matchId);
    if (!match) {
        return { success: false, error: `Match \`${matchId}\` was not found in bot records.` };
    }

    let side: 'white' | 'black' | undefined;
    if (match.white.userId === userId) {
        side = 'white';
    } else if (match.black.userId === userId) {
        side = 'black';
    }

    if (!side) {
        return { success: false, error: 'You are not a player in this match.' };
    }

    const player = side === 'white' ? match.white : match.black;
    if (player.code) {
        return {
            success: true,
            side,
            code: player.code,
            playUrl: player.url,
            gameUrl: match.gameUrl,
        };
    }

    try {
        const codesRes = await apiRequest<MatchCodesResponse>(`/games/${matchId}/codes`);
        const fetchedCode =
            side === 'white' ? codesRes.players.white.code : codesRes.players.black.code;
        player.code = fetchedCode;
        saveChessStore(store);

        return {
            success: true,
            side,
            code: fetchedCode,
            playUrl: player.url,
            gameUrl: codesRes.gameUrl || match.gameUrl,
        };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { success: false, error: message };
    }
}

export async function fetchMatchStatus(matchId: string): Promise<MatchStatusResponse> {
    return apiRequest<MatchStatusResponse>(`/games/${encodeURIComponent(matchId)}`);
}

export async function fetchActiveMatches(): Promise<ActiveMatchesResponse> {
    return apiRequest<ActiveMatchesResponse>('/games/chess/matches/active', {
        requireAuth: false,
    });
}

function resolvePoolQuery(query: PlayerPoolQuery): { variant: string; speed: ChessSpeed } {
    const variant = normalizeVariant(query.variant);
    if (!variant) {
        throw new ChessApiError(
            400,
            `Unknown chess variant \`${query.variant}\`. Available: ${CHESS_VARIANTS.map((v) => v.slug).join(', ')}.`,
        );
    }
    const speed = normalizeSpeed(query.speed);
    if (!speed) {
        throw new ChessApiError(
            400,
            `Unknown speed \`${query.speed}\`. Available: ${CHESS_SPEEDS.join(', ')}.`,
        );
    }
    return { variant, speed };
}

/** Fetches one page of a rating pool's leaderboard (variant + speed). */
export async function fetchLeaderboardPage(query: LeaderboardQuery = {}): Promise<LeaderboardPage> {
    const { variant, speed } = resolvePoolQuery(query);
    const limit = Math.min(50, Math.max(1, Math.floor(query.limit ?? 10)));
    const offset = Math.max(0, Math.floor(query.offset ?? 0));
    const params = new URLSearchParams({
        variant,
        speed,
        limit: String(limit),
        offset: String(offset),
    });
    const data = await apiRequest<LeaderboardResponse | LeaderboardEntry[]>(
        `/games/chess/leaderboard?${params.toString()}`,
        { requireAuth: false },
    );

    const entries = Array.isArray(data)
        ? data
        : (data.leaderboard ?? data.players ?? data.entries ?? []);
    const meta = Array.isArray(data) ? {} : data;
    const echoedVariant = normalizeVariant(meta.variant) ?? variant;

    return {
        entries,
        variant: echoedVariant,
        variantName: meta.variantName || formatVariantName(echoedVariant),
        speed: normalizeSpeed(meta.speed) ?? speed,
        limit,
        offset,
        total: typeof meta.total === 'number' ? meta.total : undefined,
    };
}

export async function fetchLeaderboard(
    limit = 10,
    offset = 0,
    pool: PlayerPoolQuery = {},
): Promise<LeaderboardEntry[]> {
    const page = await fetchLeaderboardPage({ ...pool, limit, offset });
    return page.entries;
}

export async function fetchPlayerStats(
    username: string,
    pool: PlayerPoolQuery = {},
): Promise<PlayerStatsResponse> {
    const params = new URLSearchParams();
    if (pool.variant || pool.speed) {
        const resolved = resolvePoolQuery(pool);
        params.set('variant', resolved.variant);
        params.set('speed', resolved.speed);
    }
    const qs = params.toString();
    return apiRequest<PlayerStatsResponse>(
        `/games/chess/players/${encodeURIComponent(username)}/stats${qs ? `?${qs}` : ''}`,
        { requireAuth: false },
    );
}

/**
 * Elo used for Elo-tier role rewards: the player's best current rating across every chess pool
 * they have played, falling back to the rating of the requested pool.
 */
export function getBestPoolElo(stats: PlayerStatsResponse): number | undefined {
    const rated = (stats.ratings ?? []).filter(
        (r) => typeof r.elo === 'number' && (r.gamesPlayed ?? 1) > 0,
    );
    if (rated.length > 0) {
        return Math.max(...rated.map((r) => r.elo));
    }
    return typeof stats.elo === 'number' ? stats.elo : undefined;
}

export function hasPlayedAnyRatedGame(stats: PlayerStatsResponse): boolean {
    if ((stats.gamesPlayed ?? 0) > 0) {
        return true;
    }
    return (stats.ratings ?? []).some((r) => (r.gamesPlayed ?? 0) > 0);
}

/**
 * Issues a one-time site-wide login code (POST /bot/auth/code) whose loginUrl lands on the chess
 * hub, or deep-links into `matchId` to log in and take the seat in one click.
 */
export async function issueChessLoginCode(params: {
    username: string;
    externalId: string;
    matchId?: string;
    ttlSeconds?: number;
}): Promise<ChessLoginCodeResponse> {
    const username = params.username.trim().slice(0, 32);
    if (!username) {
        throw new ChessApiError(400, 'A username is required to issue a login code.');
    }
    const body: Record<string, unknown> = {
        username,
        externalId: params.externalId,
        game: 'chess',
    };
    if (params.matchId) {
        body.matchId = params.matchId;
    }
    if (typeof params.ttlSeconds === 'number') {
        body.ttlSeconds = Math.min(3600, Math.max(60, Math.floor(params.ttlSeconds)));
    }
    return apiRequest<ChessLoginCodeResponse>('/bot/auth/code', { method: 'POST', body });
}

/** Logs a user out of the web app on every device (POST /bot/auth/revoke). */
export async function revokeWebSessions(username: string): Promise<RevokeSessionsResponse> {
    return apiRequest<RevokeSessionsResponse>('/bot/auth/revoke', {
        method: 'POST',
        body: { username: username.trim().slice(0, 32) },
    });
}

/** Returns which side the Discord user plays in a tracked match, if any. */
export function getTrackedMatchSide(
    matchId: string,
    userId: string,
): { match?: TrackedMatch; side?: 'white' | 'black' } {
    const match = getTrackedMatchById(matchId);
    if (!match) {
        return {};
    }
    if (match.white.userId === userId) {
        return { match, side: 'white' };
    }
    if (match.black.userId === userId) {
        return { match, side: 'black' };
    }
    return { match };
}

export async function resolveMatchResult(
    matchId: string,
    payload: MatchResultRequest,
    markAnnounced = true,
): Promise<MatchStatusResponse> {
    const response = await apiRequest<MatchStatusResponse>(
        `/games/${encodeURIComponent(matchId)}/result`,
        {
            method: 'POST',
            body: payload,
        },
    );

    const store = loadChessStore();
    const tracked = store.matches.find((m) => m.matchId === matchId);
    if (tracked) {
        tracked.status = response.status || (payload.winner === 'abort' ? 'aborted' : 'finished');
        tracked.endedAt = response.endedAt || new Date().toISOString();
        if (markAnnounced) {
            tracked.announcedEnd = true;
        }
        saveChessStore(store);
    }

    return response;
}

export async function pollAndAnnounceEndedMatches(client: any): Promise<number> {
    if (!isChessApiConfigured()) {
        return 0;
    }

    const store = loadChessStore();
    const openMatches = store.matches.filter(
        (m) => !m.announcedEnd && (m.status === 'waiting' || m.status === 'active'),
    );

    if (openMatches.length === 0) {
        return 0;
    }

    const earliestCreatedMs = openMatches.reduce((min, m) => {
        const ts = Date.parse(m.createdAt);
        return Number.isFinite(ts) && ts < min ? ts : min;
    }, Date.now());
    const sinceIso = new Date(Math.max(0, earliestCreatedMs - 60_000)).toISOString();

    let botMatches: MatchStatusResponse[] = [];
    try {
        const res = await apiRequest<BotMatchesResponse>(
            `/bot/matches?status=active,finished,aborted&since=${encodeURIComponent(sinceIso)}&limit=100`,
        );
        botMatches = Array.isArray(res.matches) ? res.matches : [];
    } catch (error) {
        logger.warn(`Chess poll failed: ${error}`);
        return 0;
    }

    const byId = new Map<string, MatchStatusResponse>();
    for (const m of botMatches) {
        byId.set(m.matchId, m);
    }

    let announcedCount = 0;
    let storeDirty = false;

    for (const tracked of openMatches) {
        let summary = byId.get(tracked.matchId);
        if (!summary) {
            try {
                summary = await fetchMatchStatus(tracked.matchId);
            } catch {
                continue;
            }
        }

        if (summary.status !== tracked.status) {
            tracked.status = summary.status;
            storeDirty = true;
        }

        if (summary.status === 'finished' || summary.status === 'aborted') {
            let fullStatus = summary;
            if (!fullStatus.state && !fullStatus.result) {
                try {
                    fullStatus = await fetchMatchStatus(tracked.matchId);
                } catch {
                    // Use summary if detail fetch fails
                }
            }

            try {
                const channel = await client?.channels?.fetch?.(tracked.channelId);
                if (channel && typeof channel.send === 'function') {
                    const embed = buildMatchEndedEmbed(fullStatus, tracked);
                    const row = buildGameLinkOnlyActionRow(
                        fullStatus.gameUrl || tracked.gameUrl,
                        fullStatus.spectateUrl || tracked.spectateUrl,
                    );
                    await channel.send({
                        content: `<@${tracked.white.userId}> <@${tracked.black.userId}> Chess match \`${tracked.matchId}\` has ended.`,
                        embeds: [embed],
                        components: [row],
                    });
                }
            } catch (error) {
                logger.error(
                    `Failed to announce ended chess match ${tracked.matchId} in channel ${tracked.channelId}: ${error}`,
                );
            }

            if (summary.status === 'finished') {
                try {
                    await syncChessRolesAfterMatch(client, tracked.guildId, fullStatus, tracked);
                } catch (error) {
                    logger.error(
                        `Failed to sync chess roles for finished match ${tracked.matchId}: ${error}`,
                    );
                }
            }

            tracked.announcedEnd = true;
            tracked.endedAt = fullStatus.endedAt || new Date().toISOString();
            storeDirty = true;
            announcedCount += 1;
        }
    }

    if (storeDirty) {
        saveChessStore(store);
    }

    return announcedCount;
}

export function buildChallengeEmbed(challenge: PendingChallenge): EmbedBuilder {
    const colorLabel =
        challenge.preferredColor === 'white'
            ? 'White'
            : challenge.preferredColor === 'black'
              ? 'Black'
              : 'Random';

    return new EmbedBuilder()
        .setColor(Colors.Blue)
        .setTitle('Chess Challenge Issued')
        .setDescription(
            `<@${challenge.challengerId}> has challenged <@${challenge.opponentId}> to a chess match.\n\n` +
                `**Challenger:** <@${challenge.challengerId}> (${challenge.challengerDisplayName})\n` +
                `**Opponent:** <@${challenge.opponentId}> (${challenge.opponentDisplayName})\n` +
                `**Challenger Color Preference:** ${colorLabel}\n\n` +
                `Click **Accept** below or run \`/accept\` to start the match and receive your authentication codes.`,
        )
        .addFields(
            {
                name: 'Variant',
                value: formatVariantWithEmoji(challenge.variant),
                inline: true,
            },
            {
                name: 'Time Control',
                value: formatTimeControl(challenge.timeControl),
                inline: true,
            },
            {
                name: 'Rules',
                value: getVariantDefinition(challenge.variant)?.summary ?? 'Normal chess.',
                inline: false,
            },
        )
        .setFooter({ text: `Challenge ID: ${challenge.id}` });
}

export function buildChallengeActionRow(challengeId: string): ActionRowBuilder<ButtonBuilder> {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setCustomId(`chess_accept_${challengeId}`)
            .setLabel('Accept')
            .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
            .setCustomId(`chess_decline_${challengeId}`)
            .setLabel('Decline')
            .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
            .setCustomId(`chess_cancel_${challengeId}`)
            .setLabel('Cancel')
            .setStyle(ButtonStyle.Secondary),
    );
}

export function buildGameStartedEmbed(
    match: TrackedMatch,
    startResponse?: StartGameResponse,
): EmbedBuilder {
    const whiteElo = startResponse?.players.white.elo ?? 1200;
    const blackElo = startResponse?.players.black.elo ?? 1200;
    const variant = startResponse?.variant ?? match.variant;
    const timeControl = startResponse?.timeControl ?? match.timeControlLabel;
    const fogNote =
        getVariantSlug(variant) === 'fogofwar'
            ? '\n🌫️ Fog of War: spectators see an empty board until the game ends.'
            : '';

    return new EmbedBuilder()
        .setColor(Colors.Green)
        .setTitle('Chess Match Created')
        .setURL(match.gameUrl)
        .setDescription(
            `A new chess match is ready on the web app.\n\n` +
                `**White:** <@${match.white.userId}> (${match.white.username}, Elo ${whiteElo})\n` +
                `**Black:** <@${match.black.userId}> (${match.black.username}, Elo ${blackElo})\n` +
                `**Match ID:** \`${match.matchId}\`\n\n` +
                `Players: click **Log In & Play** to be seated automatically (stays logged in for 90 days), or **Get My Code** for a one-off join code.\n` +
                `The clock starts once both players are connected (or 5 minutes after creation).\n` +
                `Spectators: open the game link or spectate link below to watch live.${fogNote}`,
        )
        .addFields(
            { name: 'Variant', value: formatVariantWithEmoji(variant), inline: true },
            { name: 'Time Control', value: formatTimeControl(timeControl), inline: true },
            {
                name: 'Rating Pool',
                value: `\`${startResponse?.ratingPool || match.ratingPool || `chess:${getVariantSlug(variant)}:${typeof timeControl === 'object' && timeControl?.category ? timeControl.category : DEFAULT_CHESS_SPEED}`}\``,
                inline: true,
            },
            { name: 'Game Link', value: match.gameUrl, inline: false },
            { name: 'Spectate Link', value: match.spectateUrl, inline: false },
        )
        .setFooter({ text: 'Komaru Chess • Log in or enter your code on the game page to join' });
}

export function buildGameActionRow(
    matchId: string,
    gameUrl: string,
    spectateUrl: string,
): ActionRowBuilder<ButtonBuilder> {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setLabel('Open Game').setStyle(ButtonStyle.Link).setURL(gameUrl),
        new ButtonBuilder().setLabel('Spectate').setStyle(ButtonStyle.Link).setURL(spectateUrl),
        new ButtonBuilder()
            .setCustomId(`chess_login_${matchId}`)
            .setLabel('Log In & Play')
            .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
            .setCustomId(`chess_code_${matchId}`)
            .setLabel('Get My Code')
            .setStyle(ButtonStyle.Primary),
    );
}

export function buildGameLinkOnlyActionRow(
    gameUrl: string,
    spectateUrl: string,
): ActionRowBuilder<ButtonBuilder> {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setLabel('View Match').setStyle(ButtonStyle.Link).setURL(gameUrl),
        new ButtonBuilder().setLabel('Spectate').setStyle(ButtonStyle.Link).setURL(spectateUrl),
    );
}

function formatEloDelta(before?: number, after?: number | null): string {
    if (typeof before !== 'number' || typeof after !== 'number') {
        return '';
    }
    const delta = after - before;
    const sign = delta >= 0 ? '+' : '';
    return ` (${before} -> ${after}, ${sign}${delta})`;
}

export function buildMatchStatusEmbed(
    status: MatchStatusResponse,
    tracked?: TrackedMatch,
): EmbedBuilder {
    const whiteMention = tracked
        ? `<@${tracked.white.userId}> (${status.players.white.username})`
        : status.players.white.username;
    const blackMention = tracked
        ? `<@${tracked.black.userId}> (${status.players.black.username})`
        : status.players.black.username;
    const turnLabel = status.state?.turn === 'b' ? 'Black' : 'White';
    const moveCount = status.state?.moveCount ?? 0;
    const variantSlug = getVariantSlug(status.variant ?? tracked?.variant);
    const isLive = status.status === 'waiting' || status.status === 'active';
    // The bot summary is not masked for Fog of War, so never post a live position.
    const hidePosition = variantSlug === 'fogofwar' && isLive;
    const lastMove = hidePosition ? 'Hidden (Fog of War)' : (status.state?.lastMove?.san ?? 'None');
    const inCheck = status.state?.inCheck ? 'Yes' : 'No';
    const lastMoveValue =
        variantSlug === 'fogofwar' ? lastMove : `${lastMove} (In check: ${inCheck})`;

    const embed = new EmbedBuilder()
        .setColor(
            status.status === 'finished' || status.status === 'aborted'
                ? Colors.Gold
                : Colors.Blurple,
        )
        .setTitle(`Chess Match Status: ${status.matchId}`)
        .setURL(status.gameUrl)
        .addFields(
            { name: 'Status', value: status.status.toUpperCase(), inline: true },
            { name: 'Turn', value: turnLabel, inline: true },
            { name: 'Moves', value: String(moveCount), inline: true },
            {
                name: 'White',
                value: `${whiteMention} | Elo: ${status.players.white.elo ?? status.players.white.eloBefore ?? 1200}`,
                inline: true,
            },
            {
                name: 'Black',
                value: `${blackMention} | Elo: ${status.players.black.elo ?? status.players.black.eloBefore ?? 1200}`,
                inline: true,
            },
            {
                name: variantSlug === 'fogofwar' ? 'Last Move' : 'Last Move / Check',
                value: lastMoveValue,
                inline: true,
            },
            {
                name: 'Variant',
                value: formatVariantWithEmoji(status.variant ?? tracked?.variant),
                inline: true,
            },
            {
                name: 'Time Control',
                value: formatTimeControl(status.timeControl ?? tracked?.timeControlLabel),
                inline: true,
            },
        );

    if (status.result?.winner) {
        embed.addFields({
            name: 'Result',
            value: `${status.result.winner.toUpperCase()}${status.result.reason ? ` (${formatResultReason(status.result.reason)})` : ''}`,
            inline: false,
        });
    }

    const checksGiven = (status.state as any)?.variantInfo?.checksGiven;
    if (variantSlug === 'threecheck' && checksGiven) {
        embed.addFields({
            name: 'Checks Given',
            value: `White ${checksGiven.white ?? 0} / Black ${checksGiven.black ?? 0} (3 to win)`,
            inline: false,
        });
    }

    if (hidePosition) {
        embed.addFields({
            name: 'Position',
            value: '🌫️ Hidden while the Fog of War game is live. Revealed when it ends.',
            inline: false,
        });
    } else if (status.state?.pgn) {
        const pgnPreview =
            status.state.pgn.length > 900
                ? `${status.state.pgn.slice(0, 897)}...`
                : status.state.pgn;
        embed.addFields({ name: 'PGN', value: `\`\`\`\n${pgnPreview}\n\`\`\``, inline: false });
    }

    embed.setFooter({ text: `Game URL: ${status.gameUrl}` });
    return embed;
}

export function buildMatchEndedEmbed(
    status: MatchStatusResponse,
    tracked?: TrackedMatch,
): EmbedBuilder {
    const winner = status.result?.winner;
    const reason = formatResultReason(status.result?.reason);

    let headline = 'Match Ended';
    if (status.status === 'aborted' || winner === 'abort') {
        headline = 'Match Aborted';
    } else if (winner === 'white') {
        headline = `White Wins (${status.players.white.username})`;
    } else if (winner === 'black') {
        headline = `Black Wins (${status.players.black.username})`;
    } else if (winner === 'draw') {
        headline = 'Match Drawn';
    }

    const whiteDelta = formatEloDelta(
        status.players.white.eloBefore,
        status.players.white.eloAfter,
    );
    const blackDelta = formatEloDelta(
        status.players.black.eloBefore,
        status.players.black.eloAfter,
    );

    const whiteLabel = tracked
        ? `<@${tracked.white.userId}> (${status.players.white.username})${whiteDelta}`
        : `${status.players.white.username}${whiteDelta}`;
    const blackLabel = tracked
        ? `<@${tracked.black.userId}> (${status.players.black.username})${blackDelta}`
        : `${status.players.black.username}${blackDelta}`;

    return new EmbedBuilder()
        .setColor(winner === 'draw' || status.status === 'aborted' ? Colors.Grey : Colors.Gold)
        .setTitle(`Chess Result: ${headline}`)
        .setURL(status.gameUrl || tracked?.gameUrl || null)
        .addFields(
            { name: 'Match ID', value: `\`${status.matchId}\``, inline: true },
            { name: 'Reason', value: reason, inline: true },
            { name: 'Moves', value: String(status.state?.moveCount ?? 0), inline: true },
            {
                name: 'Variant',
                value: formatVariantWithEmoji(status.variant ?? tracked?.variant),
                inline: true,
            },
            {
                name: 'Time Control',
                value: formatTimeControl(status.timeControl ?? tracked?.timeControlLabel),
                inline: true,
            },
            {
                name: 'Rating Pool',
                value: `\`${status.ratingPool || tracked?.ratingPool || 'n/a'}\``,
                inline: true,
            },
            { name: 'White', value: whiteLabel, inline: false },
            { name: 'Black', value: blackLabel, inline: false },
        )
        .setFooter({ text: 'Komaru Chess • Standings updated on the web app' });
}

export function buildActiveMatchesEmbed(matches: MatchStatusResponse[]): EmbedBuilder {
    const embed = new EmbedBuilder()
        .setColor(Colors.Blurple)
        .setTitle('Active & Waiting Chess Matches');

    if (matches.length === 0) {
        embed.setDescription('No active or waiting chess matches found right now.');
        return embed;
    }

    const lines = matches.slice(0, 15).map((m) => {
        const moves = m.state?.moveCount ?? 0;
        const tags = [
            formatVariantName(m.variant),
            m.timeControl ? formatTimeControl(m.timeControl) : null,
        ]
            .filter(Boolean)
            .join(' · ');
        return `• \`${m.matchId}\` — **${m.players.white.username}** vs **${m.players.black.username}** [${tags}] (${m.status}, ${moves} moves) — [Open](${m.gameUrl})`;
    });

    embed.setDescription(lines.join('\n'));
    return embed;
}

const RANK_MEDALS = ['🥇', '🥈', '🥉'];

function poolTitle(variant?: string, speed?: string, variantName?: string): string {
    return `${variantName || formatVariantName(variant)} · ${formatSpeedName(speed)}`;
}

export function buildLeaderboardEmbed(
    entries: LeaderboardEntry[],
    meta: Partial<LeaderboardPage> = {},
): EmbedBuilder {
    const variant = meta.variant ?? DEFAULT_CHESS_VARIANT;
    const speed = meta.speed ?? DEFAULT_CHESS_SPEED;
    const offset = meta.offset ?? 0;
    const def = getVariantDefinition(variant);

    const embed = new EmbedBuilder()
        .setColor(Colors.Gold)
        .setTitle(
            `${def?.emoji ?? '♟️'} Chess Leaderboard — ${poolTitle(variant, speed, meta.variantName)}`,
        )
        .setFooter({
            text: `Rating pool chess:${variant}:${speed} • Ratings are separate per variant and speed`,
        });

    if (entries.length === 0) {
        embed.setDescription(
            offset > 0
                ? 'No more ranked players on this page.'
                : 'No ranked players in this rating pool yet. Play a rated game to get on the board!',
        );
        return embed;
    }

    const lines = entries.map((entry, idx) => {
        const rank = entry.rank ?? offset + idx + 1;
        const badge = rank <= 3 ? RANK_MEDALS[rank - 1] : `\`#${rank}\``;
        const w = entry.wins ?? 0;
        const l = entry.losses ?? 0;
        const d = entry.draws ?? 0;
        const games = entry.gamesPlayed ?? w + l + d;
        const winRate =
            typeof entry.winRate === 'number'
                ? entry.winRate <= 1
                    ? Math.round(entry.winRate * 100)
                    : Math.round(entry.winRate)
                : games > 0
                  ? Math.round((w / games) * 100)
                  : 0;
        const peak =
            typeof entry.peakElo === 'number' && entry.peakElo > entry.elo
                ? ` · peak ${entry.peakElo}`
                : '';
        return `${badge} **${entry.username}** — **${entry.elo}**${peak}\n   ${w}W / ${l}L / ${d}D · ${games} game${games === 1 ? '' : 's'} · ${winRate}% wins`;
    });

    embed.setDescription(lines.join('\n'));
    const page = Math.floor(offset / Math.max(1, meta.limit ?? entries.length)) + 1;
    embed.setAuthor({ name: `Page ${page}${meta.total ? ` · ${meta.total} players` : ''}` });
    return embed;
}

/**
 * Interactive controls for a leaderboard message: variant select, speed select, and paging.
 * Custom IDs encode the full query so the buttons survive bot restarts.
 */
export function buildLeaderboardComponents(
    page: Pick<LeaderboardPage, 'variant' | 'speed' | 'limit' | 'offset'> & {
        entryCount: number;
        total?: number;
    },
): Array<ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>> {
    const { variant, speed, limit, offset } = page;

    const variantMenu = new StringSelectMenuBuilder()
        .setCustomId(`chess_lbv:${speed}:${limit}`)
        .setPlaceholder('Variant')
        .addOptions(
            CHESS_VARIANTS.map((v) => ({
                label: v.name,
                value: v.slug,
                emoji: v.emoji,
                description: v.summary.slice(0, 100),
                default: v.slug === variant,
            })),
        );

    const speedMenu = new StringSelectMenuBuilder()
        .setCustomId(`chess_lbs:${variant}:${limit}`)
        .setPlaceholder('Speed')
        .addOptions(
            CHESS_SPEEDS.map((sp) => ({
                label: formatSpeedName(sp),
                value: sp,
                default: sp === speed,
            })),
        );

    const hasNext =
        typeof page.total === 'number' ? offset + limit < page.total : page.entryCount >= limit;
    const paging = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setCustomId(`chess_lb:${variant}:${speed}:${Math.max(0, offset - limit)}:${limit}`)
            .setLabel('◀ Previous')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(offset <= 0),
        new ButtonBuilder()
            .setCustomId(`chess_lb:${variant}:${speed}:${offset + limit}:${limit}`)
            .setLabel('Next ▶')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(!hasNext),
    );

    return [
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(variantMenu),
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(speedMenu),
        paging,
    ];
}

/** Parses leaderboard component custom IDs back into a query. */
export function parseLeaderboardCustomId(
    customId: string,
    selectedValue?: string,
): LeaderboardQuery | undefined {
    const parts = customId.split(':');
    if (parts[0] === 'chess_lb' && parts.length === 5) {
        return {
            variant: parts[1],
            speed: parts[2],
            offset: parseInt(parts[3], 10) || 0,
            limit: parseInt(parts[4], 10) || 10,
        };
    }
    if (parts[0] === 'chess_lbv' && parts.length === 3 && selectedValue) {
        return {
            variant: selectedValue,
            speed: parts[1],
            offset: 0,
            limit: parseInt(parts[2], 10) || 10,
        };
    }
    if (parts[0] === 'chess_lbs' && parts.length === 3 && selectedValue) {
        return {
            variant: parts[1],
            speed: selectedValue,
            offset: 0,
            limit: parseInt(parts[2], 10) || 10,
        };
    }
    return undefined;
}

export function buildPlayerStatsEmbed(stats: PlayerStatsResponse): EmbedBuilder {
    const peak = stats.peakElo ?? stats.highestElo ?? stats.elo;
    const wins = stats.wins ?? 0;
    const losses = stats.losses ?? 0;
    const draws = stats.draws ?? 0;
    const games = stats.gamesPlayed ?? wins + losses + draws;
    const pool = poolTitle(stats.variant, stats.speed, stats.variantName);

    const embed = new EmbedBuilder()
        .setColor(Colors.Blue)
        .setTitle(`Chess Stats: ${stats.username}`)
        .setDescription(
            games > 0
                ? `Showing the **${pool}** rating pool.`
                : `No rated games in the **${pool}** pool yet (unrated default 1200).`,
        )
        .addFields(
            { name: 'Elo', value: String(stats.elo), inline: true },
            { name: 'Peak Elo', value: String(peak), inline: true },
            { name: 'Games Played', value: String(games), inline: true },
            { name: 'Record (W/L/D)', value: `${wins} / ${losses} / ${draws}`, inline: true },
            { name: 'Current Streak', value: String(stats.currentStreak ?? 0), inline: true },
            { name: 'Best Streak', value: String(stats.bestStreak ?? 0), inline: true },
        );

    const ratings = (stats.ratings ?? []).filter((r) => (r.gamesPlayed ?? 1) > 0);
    if (ratings.length > 0) {
        const lines = ratings
            .slice()
            .sort((a, b) => b.elo - a.elo)
            .slice(0, 15)
            .map((r) => {
                const def = getVariantDefinition(r.variant);
                const record = `${r.wins ?? 0}W/${r.losses ?? 0}L/${r.draws ?? 0}D`;
                const peakText =
                    typeof r.peakElo === 'number' && r.peakElo > r.elo ? `, peak ${r.peakElo}` : '';
                return `${def?.emoji ?? '♟️'} ${formatVariantName(r.variant)} · ${formatSpeedName(r.speed)} — **${r.elo}**${peakText} (${r.gamesPlayed ?? 0} games, ${record})`;
            });
        embed.addFields({
            name: 'All Ratings',
            value: lines.join('\n').slice(0, 1024),
            inline: false,
        });
    }

    const recent = (stats.recentMatches ?? []).slice(0, 5);
    if (recent.length > 0) {
        const lines = recent.map((m) => {
            const delta =
                typeof m.eloChange === 'number'
                    ? ` (${m.eloChange >= 0 ? '+' : ''}${m.eloChange})`
                    : '';
            return `• ${m.result ?? '?'} vs ${m.opponent ?? 'unknown'}${delta}`;
        });
        embed.addFields({ name: 'Recent Matches', value: lines.join('\n'), inline: false });
    }

    return embed;
}

export function buildChessLoginEmbed(data: ChessLoginCodeResponse, matchId?: string): EmbedBuilder {
    const expiresMs = Date.parse(data.expiresAt);
    const expiryText = Number.isFinite(expiresMs)
        ? `<t:${Math.floor(expiresMs / 1000)}:R>`
        : data.expiresAt;
    const sessionDays = data.sessionTtlDays ?? 90;

    return new EmbedBuilder()
        .setTitle('Chess Login Code')
        .setColor(Colors.Blurple)
        .setDescription(
            (matchId
                ? `Click **Log In & Play** to log in and take your seat in match \`${matchId}\` in one click.`
                : 'Click **Log In** to log in on the chess hub, or type the code into the login box there or on a match page.') +
                `\n\nOnce logged in you are seated automatically in your matches (no per-match code needed) and stay logged in for ${sessionDays} days of activity. The login also works for GregTower.`,
        )
        .addFields(
            { name: 'Username', value: data.username, inline: true },
            { name: 'One-Time Code', value: `\`${data.code}\``, inline: true },
            { name: 'Expires', value: expiryText, inline: true },
        )
        .setFooter({ text: 'Single-use code. Do not share this code or link with anyone.' });
}

export function buildChessLoginActionRow(
    loginUrl: string,
    matchId?: string,
): ActionRowBuilder<ButtonBuilder> {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setLabel(matchId ? 'Log In & Play' : 'Log In')
            .setStyle(ButtonStyle.Link)
            .setURL(loginUrl),
    );
}

function createDefaultGuildRoleConfig(): GuildChessRoleConfig {
    return {
        stackEloRoles: true,
        eloTiers: [],
        usernameToUserId: {},
    };
}

export function loadChessRolesStore(): ChessRolesStore {
    try {
        if (!fs.existsSync(chessDataDir)) {
            fs.mkdirSync(chessDataDir, { recursive: true });
        }
        if (!fs.existsSync(chessRolesFile)) {
            const initial: ChessRolesStore = { guilds: {} };
            fs.writeFileSync(chessRolesFile, JSON.stringify(initial, null, 2), 'utf-8');
            return initial;
        }
        const raw = fs.readFileSync(chessRolesFile, 'utf-8');
        const parsed = JSON.parse(raw) as Partial<ChessRolesStore>;
        return {
            guilds: parsed.guilds && typeof parsed.guilds === 'object' ? parsed.guilds : {},
        };
    } catch (error) {
        logger.error(`Failed to load chess roles store: ${error}`);
        return { guilds: {} };
    }
}

export function saveChessRolesStore(store: ChessRolesStore): void {
    try {
        if (!fs.existsSync(chessDataDir)) {
            fs.mkdirSync(chessDataDir, { recursive: true });
        }
        fs.writeFileSync(chessRolesFile, JSON.stringify(store, null, 2), 'utf-8');
    } catch (error) {
        logger.error(`Failed to save chess roles store: ${error}`);
    }
}

export function getGuildChessRoleConfig(guildId: string): GuildChessRoleConfig {
    const store = loadChessRolesStore();
    const existing = store.guilds[guildId];
    if (!existing) {
        return createDefaultGuildRoleConfig();
    }
    return {
        firstMatchRoleId: existing.firstMatchRoleId,
        topPlayerRoleId: existing.topPlayerRoleId,
        currentTopPlayerUserId: existing.currentTopPlayerUserId,
        stackEloRoles: existing.stackEloRoles ?? true,
        eloTiers: Array.isArray(existing.eloTiers)
            ? existing.eloTiers.slice().sort((a, b) => a.minElo - b.minElo)
            : [],
        usernameToUserId:
            existing.usernameToUserId && typeof existing.usernameToUserId === 'object'
                ? existing.usernameToUserId
                : {},
    };
}

function mutateGuildRoleConfig(
    guildId: string,
    mutator: (cfg: GuildChessRoleConfig) => void,
): GuildChessRoleConfig {
    const store = loadChessRolesStore();
    const cfg = getGuildChessRoleConfig(guildId);
    mutator(cfg);
    cfg.eloTiers.sort((a, b) => a.minElo - b.minElo);
    store.guilds[guildId] = cfg;
    saveChessRolesStore(store);
    return cfg;
}

export function recordPlayerUserMapping(guildId: string, userId: string, username: string): void {
    const key = username.trim().toLowerCase();
    if (!key || !userId) {
        return;
    }
    mutateGuildRoleConfig(guildId, (cfg) => {
        cfg.usernameToUserId[key] = userId;
    });
}

export function setFirstMatchRole(guildId: string, roleId?: string): GuildChessRoleConfig {
    return mutateGuildRoleConfig(guildId, (cfg) => {
        cfg.firstMatchRoleId = roleId;
    });
}

export function setTopPlayerRole(guildId: string, roleId?: string): GuildChessRoleConfig {
    return mutateGuildRoleConfig(guildId, (cfg) => {
        cfg.topPlayerRoleId = roleId;
        if (!roleId) {
            cfg.currentTopPlayerUserId = undefined;
        }
    });
}

export function upsertEloRole(
    guildId: string,
    minElo: number,
    roleId: string,
): GuildChessRoleConfig {
    return mutateGuildRoleConfig(guildId, (cfg) => {
        const existingIdx = cfg.eloTiers.findIndex((t) => t.minElo === minElo);
        if (existingIdx >= 0) {
            cfg.eloTiers[existingIdx] = { minElo, roleId };
        } else {
            cfg.eloTiers.push({ minElo, roleId });
        }
    });
}

export function removeEloRole(
    guildId: string,
    minElo?: number,
    roleId?: string,
): { removed: boolean; config: GuildChessRoleConfig } {
    let removed = false;
    const updated = mutateGuildRoleConfig(guildId, (cfg) => {
        const before = cfg.eloTiers.length;
        cfg.eloTiers = cfg.eloTiers.filter((t) => {
            if (typeof minElo === 'number' && t.minElo === minElo) {
                return false;
            }
            if (roleId && t.roleId === roleId) {
                return false;
            }
            return true;
        });
        removed = cfg.eloTiers.length < before;
    });
    return { removed, config: updated };
}

export function setEloRoleStacking(guildId: string, stack: boolean): GuildChessRoleConfig {
    return mutateGuildRoleConfig(guildId, (cfg) => {
        cfg.stackEloRoles = stack;
    });
}

function hasAnyRoleRewardConfigured(cfg: GuildChessRoleConfig): boolean {
    return Boolean(cfg.firstMatchRoleId || cfg.topPlayerRoleId || cfg.eloTiers.length > 0);
}

export async function resolveDiscordUserIdForUsername(
    guild: any,
    guildId: string,
    username: string,
): Promise<string | undefined> {
    const key = username.trim().toLowerCase();
    if (!key) {
        return undefined;
    }

    const roleCfg = getGuildChessRoleConfig(guildId);
    if (roleCfg.usernameToUserId[key]) {
        return roleCfg.usernameToUserId[key];
    }

    const matches = listTrackedMatches(guildId, false);
    for (const m of matches) {
        if (m.white.username.toLowerCase() === key && m.white.userId) {
            return m.white.userId;
        }
        if (m.black.username.toLowerCase() === key && m.black.userId) {
            return m.black.userId;
        }
    }

    const cachedMember = guild?.members?.cache?.find?.(
        (member: any) => member.user?.username?.toLowerCase() === key,
    );
    if (cachedMember?.id) {
        recordPlayerUserMapping(guildId, cachedMember.id, username);
        return cachedMember.id;
    }

    return undefined;
}

export async function syncRolesForPlayer(
    guild: any,
    roleConfig: GuildChessRoleConfig,
    userId: string,
    elo: number | undefined,
    grantFirstMatch: boolean,
): Promise<string[]> {
    let member: any;
    try {
        member = await guild?.members?.fetch?.(userId);
    } catch {
        return [];
    }
    if (!member?.roles) {
        return [];
    }

    const addedRoleIds: string[] = [];

    if (grantFirstMatch && roleConfig.firstMatchRoleId) {
        if (!member.roles.cache?.has?.(roleConfig.firstMatchRoleId)) {
            try {
                await member.roles.add(roleConfig.firstMatchRoleId);
                addedRoleIds.push(roleConfig.firstMatchRoleId);
            } catch (error) {
                logger.warn(
                    `Failed to add first-match chess role ${roleConfig.firstMatchRoleId} to ${userId}: ${error}`,
                );
            }
        }
    }

    if (roleConfig.eloTiers.length > 0 && typeof elo === 'number') {
        const eligible = roleConfig.eloTiers.filter((t) => elo >= t.minElo);

        if (roleConfig.stackEloRoles) {
            for (const tier of eligible) {
                if (!member.roles.cache?.has?.(tier.roleId)) {
                    try {
                        await member.roles.add(tier.roleId);
                        addedRoleIds.push(tier.roleId);
                    } catch (error) {
                        logger.warn(
                            `Failed to add Elo role ${tier.roleId} (${tier.minElo}) to ${userId}: ${error}`,
                        );
                    }
                }
            }
        } else {
            const highest = eligible.length > 0 ? eligible[eligible.length - 1] : undefined;
            const protectedIds = new Set<string>(
                [roleConfig.firstMatchRoleId, roleConfig.topPlayerRoleId].filter(
                    (id): id is string => Boolean(id),
                ),
            );

            for (const tier of roleConfig.eloTiers) {
                if (
                    tier.roleId !== highest?.roleId &&
                    !protectedIds.has(tier.roleId) &&
                    member.roles.cache?.has?.(tier.roleId)
                ) {
                    try {
                        await member.roles.remove(tier.roleId);
                    } catch (error) {
                        logger.warn(
                            `Failed to remove Elo role ${tier.roleId} from ${userId}: ${error}`,
                        );
                    }
                }
            }

            if (highest && !member.roles.cache?.has?.(highest.roleId)) {
                try {
                    await member.roles.add(highest.roleId);
                    addedRoleIds.push(highest.roleId);
                } catch (error) {
                    logger.warn(
                        `Failed to add Elo role ${highest.roleId} (${highest.minElo}) to ${userId}: ${error}`,
                    );
                }
            }
        }
    }

    return addedRoleIds;
}

export async function syncTopPlayerRoleForGuild(
    guild: any,
    guildId: string,
): Promise<{ topUsername?: string; topUserId?: string }> {
    const roleConfig = getGuildChessRoleConfig(guildId);
    if (!roleConfig.topPlayerRoleId) {
        return {};
    }

    let entries: LeaderboardEntry[] = [];
    try {
        entries = await fetchLeaderboard(5, 0);
    } catch (error) {
        logger.warn(`Failed to fetch leaderboard for top-player role sync: ${error}`);
        return {};
    }

    if (entries.length === 0) {
        return {};
    }

    let topUserId: string | undefined;
    let topUsername: string | undefined;
    for (const entry of entries) {
        const resolved = await resolveDiscordUserIdForUsername(guild, guildId, entry.username);
        if (resolved) {
            topUserId = resolved;
            topUsername = entry.username;
            break;
        }
    }

    const topRoleId = roleConfig.topPlayerRoleId;

    // Remove top player role from anyone who is no longer the top player
    try {
        const role = await guild?.roles?.fetch?.(topRoleId);
        if (role?.members) {
            for (const [memberId, member] of role.members) {
                if (memberId !== topUserId) {
                    try {
                        await member.roles.remove(topRoleId);
                    } catch (error) {
                        logger.warn(
                            `Failed to remove top player role ${topRoleId} from ${memberId}: ${error}`,
                        );
                    }
                }
            }
        } else if (
            roleConfig.currentTopPlayerUserId &&
            roleConfig.currentTopPlayerUserId !== topUserId
        ) {
            const prevMember = await guild?.members
                ?.fetch?.(roleConfig.currentTopPlayerUserId)
                .catch(() => null);
            if (prevMember?.roles?.cache?.has?.(topRoleId)) {
                await prevMember.roles.remove(topRoleId).catch(() => {});
            }
        }
    } catch (error) {
        logger.warn(`Failed to inspect top player role ${topRoleId}: ${error}`);
    }

    if (topUserId) {
        try {
            const topMember = await guild?.members?.fetch?.(topUserId);
            if (topMember && !topMember.roles?.cache?.has?.(topRoleId)) {
                await topMember.roles.add(topRoleId);
            }
        } catch (error) {
            logger.warn(`Failed to assign top player role ${topRoleId} to ${topUserId}: ${error}`);
        }
    }

    mutateGuildRoleConfig(guildId, (cfg) => {
        cfg.currentTopPlayerUserId = topUserId;
    });

    return { topUsername, topUserId };
}

export async function syncChessRolesAfterMatch(
    client: any,
    guildId: string,
    status: MatchStatusResponse,
    tracked?: TrackedMatch,
): Promise<void> {
    if (status.status !== 'finished') {
        return;
    }

    const roleConfig = getGuildChessRoleConfig(guildId);
    if (!hasAnyRoleRewardConfigured(roleConfig)) {
        return;
    }

    let guild: any;
    try {
        guild = await client?.guilds?.fetch?.(guildId);
    } catch {
        return;
    }
    if (!guild) {
        return;
    }

    const sides: Array<{
        info: ApiPlayerStatusInfo;
        trackedUserId?: string;
    }> = [
        { info: status.players.white, trackedUserId: tracked?.white.userId },
        { info: status.players.black, trackedUserId: tracked?.black.userId },
    ];

    for (const side of sides) {
        const userId =
            side.trackedUserId ||
            (await resolveDiscordUserIdForUsername(guild, guildId, side.info.username));
        if (!userId) {
            continue;
        }

        // Ratings are per variant + speed pool; Elo tiers use the player's best pool rating.
        let elo: number | undefined = side.info.eloAfter ?? side.info.elo;
        if (roleConfig.eloTiers.length > 0) {
            try {
                const stats = await fetchPlayerStats(side.info.username);
                const best = getBestPoolElo(stats);
                if (typeof best === 'number') {
                    elo = typeof elo === 'number' ? Math.max(elo, best) : best;
                }
            } catch {
                // Fall back to the Elo reported for this match
            }
        }

        await syncRolesForPlayer(guild, roleConfig, userId, elo, true);
    }

    await syncTopPlayerRoleForGuild(guild, guildId);
}

export function buildChessRolesConfigEmbed(
    guildName: string,
    cfg: GuildChessRoleConfig,
): EmbedBuilder {
    const firstMatchText = cfg.firstMatchRoleId ? `<@&${cfg.firstMatchRoleId}>` : 'Not set';
    const topPlayerText = cfg.topPlayerRoleId ? `<@&${cfg.topPlayerRoleId}>` : 'Not set';
    const eloTiersText =
        cfg.eloTiers.length > 0
            ? cfg.eloTiers.map((t) => `• **${t.minElo}+ Elo** -> <@&${t.roleId}>`).join('\n')
            : 'No Elo role tiers configured.';

    return new EmbedBuilder()
        .setColor(Colors.Blurple)
        .setTitle(`Chess Role Rewards: ${guildName}`)
        .addFields(
            { name: 'First Match Role', value: firstMatchText, inline: true },
            { name: 'Top Player Role (#1)', value: topPlayerText, inline: true },
            {
                name: 'Elo Role Mode',
                value: cfg.stackEloRoles ? 'Stackable (keep all reached)' : 'Highest tier only',
                inline: true,
            },
            { name: 'Elo Thresholds', value: eloTiersText, inline: false },
        )
        .setFooter({ text: 'Use /chess_roles to configure or sync role rewards' });
}
