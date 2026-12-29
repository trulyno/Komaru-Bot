import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { commandRegistry } from '../src/commandRegistry';
import chessModule from '../src/modules/chess';
import {
    acceptPendingChallenge,
    buildActiveMatchesEmbed,
    buildChessLoginEmbed,
    buildLeaderboardComponents,
    buildChallengeActionRow,
    buildChallengeEmbed,
    buildChessRolesConfigEmbed,
    buildGameActionRow,
    buildGameStartedEmbed,
    buildLeaderboardEmbed,
    buildMatchEndedEmbed,
    buildMatchStatusEmbed,
    buildPlayerStatsEmbed,
    cancelPendingChallenge,
    clearChannelChallenges,
    createPendingChallenge,
    declinePendingChallenge,
    fetchLeaderboard,
    fetchLeaderboardPage,
    fetchMatchStatus,
    fetchPlayerStats,
    formatResultReason,
    getBestPoolElo,
    getGuildChessRoleConfig,
    getLatestMatchForUser,
    getPendingChallengeForUser,
    getPlayerCodeForMatch,
    getTrackedMatchById,
    getTrackedMatchSide,
    issueChessLoginCode,
    normalizeVariant,
    parseLeaderboardCustomId,
    parseTimeControl,
    pollAndAnnounceEndedMatches,
    revokeWebSessions,
    removeEloRole,
    resetChessApiConfig,
    resetChessDataDir,
    resolveMatchResult,
    setChessApiConfigForTesting,
    setChessDataDirForTesting,
    setEloRoleStacking,
    setFirstMatchRole,
    setTopPlayerRole,
    syncChessRolesAfterMatch,
    upsertEloRole,
} from '../src/services/chessService';
import { runTestCase } from './testHarness';

const testDataDir = path.resolve(__dirname, '../data/test_chess');

function createMockFetch(
    handler: (url: string, init?: RequestInit) => { status?: number; body: unknown },
): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        const res = handler(url, init);
        const status = res.status ?? 200;
        return new Response(JSON.stringify(res.body), {
            status,
            headers: { 'Content-Type': 'application/json' },
        });
    }) as typeof fetch;
}

async function runSuite(): Promise<void> {
    if (fs.existsSync(testDataDir)) {
        fs.rmSync(testDataDir, { recursive: true, force: true });
    }
    setChessDataDirForTesting(testDataDir);

    try {
        await runTestCase(
            'module registers /challenge, /accept, /chess and /chess_mod',
            async () => {
                const mockClient = {
                    on: () => {},
                };
                await chessModule.register(mockClient);

                assert.ok(
                    commandRegistry.get('challenge'),
                    'challenge command should be registered',
                );
                assert.ok(commandRegistry.get('accept'), 'accept command should be registered');
                assert.ok(commandRegistry.get('chess'), 'chess command should be registered');
                // Stats and leaderboard are /chess actions now
                assert.strictEqual(commandRegistry.get('chess_stats'), undefined);
                assert.strictEqual(commandRegistry.get('chess_leaderboard'), undefined);
                const chessOptions = commandRegistry.get('chess')?.options ?? [];
                assert.ok(chessOptions.some((o) => o.name === 'page'));
                assert.ok(
                    commandRegistry.get('chess_mod'),
                    'chess_mod command should be registered',
                );
                assert.strictEqual(commandRegistry.get('chess_login'), undefined);
                assert.strictEqual(commandRegistry.get('chess_logout'), undefined);
                // Discord rejects the whole sync above 100 global slash commands
                assert.ok(
                    commandRegistry.getAll().length <= 100,
                    `too many slash commands: ${commandRegistry.getAll().length}`,
                );
            },
        );

        await runTestCase('challenge creation, decline, cancel, and clear', async () => {
            const alice = { id: 'u1', username: 'alice', displayName: 'Alice' };
            const bob = { id: 'u2', username: 'bob', displayName: 'Bob' };

            const selfRes = createPendingChallenge('g1', 'c1', alice, alice);
            assert.strictEqual(selfRes.success, false);

            const created = createPendingChallenge('g1', 'c1', alice, bob, 'white');
            assert.strictEqual(created.success, true);
            assert.ok(created.challenge);

            const dup = createPendingChallenge('g1', 'c1', alice, bob);
            assert.strictEqual(dup.success, false);

            const found = getPendingChallengeForUser('c1', 'u2');
            assert.strictEqual(found?.id, created.challenge.id);

            const embed = buildChallengeEmbed(created.challenge);
            const row = buildChallengeActionRow(created.challenge.id);
            assert.ok(embed.data.title?.includes('Chess Challenge'));
            assert.strictEqual(row.components.length, 3);

            // Wrong user cannot decline
            const wrongDecline = declinePendingChallenge(created.challenge.id, 'u1');
            assert.strictEqual(wrongDecline.success, false);

            // Opponent declines
            const declined = declinePendingChallenge(created.challenge.id, 'u2');
            assert.strictEqual(declined.success, true);

            // Create again and challenger cancels
            const created2 = createPendingChallenge('g1', 'c1', alice, bob, 'random');
            assert.ok(created2.challenge);
            const wrongCancel = cancelPendingChallenge(created2.challenge.id, 'u2');
            assert.strictEqual(wrongCancel.success, false);
            const cancelled = cancelPendingChallenge(created2.challenge.id, 'u1');
            assert.strictEqual(cancelled.success, true);

            // Clear channel
            createPendingChallenge('g1', 'c1', alice, bob);
            assert.strictEqual(clearChannelChallenges('c1'), 1);
        });

        await runTestCase(
            'accepting challenge calls POST /games/start and distributes codes',
            async () => {
                let capturedAuth: string | undefined;
                let capturedBody: any;

                setChessApiConfigForTesting({
                    baseUrl: 'https://games.trulyno.dev/api/v1',
                    apiKey: 'test-secret-key',
                    fetchImpl: createMockFetch((url, init) => {
                        if (url.endsWith('/games/start')) {
                            const headers = init?.headers as Record<string, string>;
                            capturedAuth = headers?.Authorization;
                            capturedBody = JSON.parse(String(init?.body || '{}'));
                            return {
                                status: 201,
                                body: {
                                    matchId: 'k9Xp2_mQ8vR1aB4c',
                                    game: 'chess',
                                    status: 'waiting',
                                    gameUrl:
                                        'https://games.trulyno.dev/game/chess/k9Xp2_mQ8vR1aB4c',
                                    spectateUrl:
                                        'https://games.trulyno.dev/spectate/chess/k9Xp2_mQ8vR1aB4c',
                                    players: {
                                        white: {
                                            playerId: 'A7K9M2P4Q8R3',
                                            code: 'A7K9M2P4Q8R3',
                                            username: 'alice',
                                            elo: 1200,
                                            url: 'https://games.trulyno.dev/play/chess/k9Xp2_mQ8vR1aB4c/A7K9M2P4Q8R3',
                                        },
                                        black: {
                                            playerId: 'B4N6P8T2W5Y9',
                                            code: 'B4N6P8T2W5Y9',
                                            username: 'bob',
                                            elo: 1220,
                                            url: 'https://games.trulyno.dev/play/chess/k9Xp2_mQ8vR1aB4c/B4N6P8T2W5Y9',
                                        },
                                    },
                                    createdAt: '2026-11-20T12:00:00.000Z',
                                },
                            };
                        }
                        return { status: 404, body: { error: 'Not found' } };
                    }),
                });

                const alice = { id: 'u10', username: 'alice', displayName: 'Alice' };
                const bob = { id: 'u20', username: 'bob', displayName: 'Bob' };
                const c = createPendingChallenge('g2', 'c2', alice, bob, 'white');
                assert.ok(c.challenge);

                const accepted = await acceptPendingChallenge(c.challenge.id, 'u20');
                assert.strictEqual(accepted.success, true);
                assert.strictEqual(capturedAuth, 'Bearer test-secret-key');
                assert.strictEqual(capturedBody.assignColors, 'ordered');
                assert.strictEqual(capturedBody.variant, 'standard');
                assert.deepStrictEqual(capturedBody.timeControl, {
                    initialSeconds: 600,
                    incrementSeconds: 0,
                });
                assert.strictEqual(accepted.match?.matchId, 'k9Xp2_mQ8vR1aB4c');
                assert.strictEqual(accepted.match?.white.userId, 'u10');
                assert.strictEqual(accepted.match?.black.userId, 'u20');

                // Both players can retrieve their own auth codes
                const whiteCode = await getPlayerCodeForMatch('k9Xp2_mQ8vR1aB4c', 'u10');
                assert.strictEqual(whiteCode.success, true);
                assert.strictEqual(whiteCode.side, 'white');
                assert.strictEqual(whiteCode.code, 'A7K9M2P4Q8R3');

                const blackCode = await getPlayerCodeForMatch('k9Xp2_mQ8vR1aB4c', 'u20');
                assert.strictEqual(blackCode.success, true);
                assert.strictEqual(blackCode.side, 'black');
                assert.strictEqual(blackCode.code, 'B4N6P8T2W5Y9');

                // Non-player cannot retrieve code
                const outsider = await getPlayerCodeForMatch('k9Xp2_mQ8vR1aB4c', 'u99');
                assert.strictEqual(outsider.success, false);

                // Latest match lookup
                const latest = getLatestMatchForUser('g2', 'u10', 'c2');
                assert.strictEqual(latest?.matchId, 'k9Xp2_mQ8vR1aB4c');

                const startedEmbed = buildGameStartedEmbed(accepted.match!, accepted.startResponse);
                const actionRow = buildGameActionRow(
                    accepted.match!.matchId,
                    accepted.match!.gameUrl,
                    accepted.match!.spectateUrl,
                );
                assert.ok(startedEmbed.data.url?.includes('k9Xp2_mQ8vR1aB4c'));
                assert.strictEqual(actionRow.components.length, 4);
                assert.strictEqual(getTrackedMatchSide('k9Xp2_mQ8vR1aB4c', 'u20').side, 'black');
                assert.strictEqual(getTrackedMatchSide('k9Xp2_mQ8vR1aB4c', 'u99').side, undefined);
            },
        );

        await runTestCase('variant and time control parsing', async () => {
            assert.strictEqual(normalizeVariant(undefined), 'standard');
            assert.strictEqual(normalizeVariant('King-of-the-Hill'), 'kingofthehill');
            assert.strictEqual(normalizeVariant('3check'), 'threecheck');
            assert.strictEqual(normalizeVariant('Three_Check'), 'threecheck');
            assert.strictEqual(normalizeVariant('dark chess'), 'fogofwar');
            assert.strictEqual(normalizeVariant('giveaway'), 'antichess');
            assert.strictEqual(normalizeVariant('crazyhouse'), undefined);

            const def = parseTimeControl(undefined);
            assert.ok(def.ok && def.value.label === '10+0' && def.value.category === 'rapid');
            const tc = parseTimeControl('3+2');
            assert.ok(tc.ok);
            assert.strictEqual(tc.value.initialSeconds, 180);
            assert.strictEqual(tc.value.incrementSeconds, 2);
            assert.strictEqual(tc.value.category, 'blitz'); // 180 + 80 = 260 s
            const half = parseTimeControl('0.5+0');
            assert.ok(
                half.ok && half.value.initialSeconds === 30 && half.value.category === 'bullet',
            );
            const mins = parseTimeControl('15');
            assert.ok(mins.ok && mins.value.label === '15+0' && mins.value.category === 'rapid');
            const preset = parseTimeControl('Classical');
            assert.ok(preset.ok && preset.value.initialSeconds === 1800);
            assert.strictEqual(parseTimeControl('untimed').ok, false);
            assert.strictEqual(parseTimeControl('0').ok, false);
            assert.strictEqual(parseTimeControl('0.25+0').ok, false); // < 30 s
            assert.strictEqual(parseTimeControl('181+0').ok, false);
            assert.strictEqual(parseTimeControl('5+61').ok, false);
            assert.strictEqual(parseTimeControl('fast').ok, false);
        });

        await runTestCase(
            'challenge with variant and time control is sent to the API',
            async () => {
                let capturedBody: any;
                setChessApiConfigForTesting({
                    baseUrl: 'https://games.trulyno.dev/api/v1',
                    apiKey: 'test-secret-key',
                    fetchImpl: createMockFetch((url, init) => {
                        if (url.endsWith('/games/start')) {
                            capturedBody = JSON.parse(String(init?.body || '{}'));
                            return {
                                status: 201,
                                body: {
                                    matchId: 'atomic_1',
                                    game: 'chess',
                                    status: 'waiting',
                                    gameUrl: 'https://games.trulyno.dev/game/chess/atomic_1',
                                    spectateUrl:
                                        'https://games.trulyno.dev/spectate/chess/atomic_1',
                                    timeControl: {
                                        initialSeconds: 180,
                                        incrementSeconds: 2,
                                        label: '3+2',
                                        category: 'blitz',
                                    },
                                    variant: { slug: 'atomic', name: 'Atomic' },
                                    ratingPool: 'chess:atomic:blitz',
                                    players: {
                                        white: {
                                            playerId: 'W',
                                            code: 'W',
                                            username: 'carol',
                                            elo: 1200,
                                            url: 'https://x/w',
                                        },
                                        black: {
                                            playerId: 'B',
                                            code: 'B',
                                            username: 'dave',
                                            elo: 1200,
                                            url: 'https://x/b',
                                        },
                                    },
                                    createdAt: '2026-12-17T12:00:00.000Z',
                                },
                            };
                        }
                        return { status: 404, body: { error: 'Not found' } };
                    }),
                });

                const carol = { id: 'u30', username: 'carol' };
                const dave = { id: 'u40', username: 'dave' };
                const badVariant = createPendingChallenge('g3', 'c3', carol, dave, 'random', {
                    variant: 'crazyhouse',
                });
                assert.strictEqual(badVariant.success, false);

                const tc = parseTimeControl('3+2');
                assert.ok(tc.ok);
                const created = createPendingChallenge('g3', 'c3', carol, dave, 'white', {
                    variant: 'Atomic',
                    timeControl: tc.value,
                });
                assert.ok(created.challenge);
                assert.strictEqual(created.challenge.variant, 'atomic');
                const challengeEmbed = buildChallengeEmbed(created.challenge);
                const fieldText = JSON.stringify(challengeEmbed.data.fields);
                assert.ok(fieldText.includes('Atomic'));
                assert.ok(fieldText.includes('3+2'));

                const accepted = await acceptPendingChallenge(created.challenge.id, 'u40');
                assert.strictEqual(accepted.success, true);
                assert.strictEqual(capturedBody.variant, 'atomic');
                assert.deepStrictEqual(capturedBody.timeControl, {
                    initialSeconds: 180,
                    incrementSeconds: 2,
                });
                assert.strictEqual(accepted.match?.variant, 'atomic');
                assert.strictEqual(accepted.match?.timeControlLabel, '3+2');
                assert.strictEqual(accepted.match?.ratingPool, 'chess:atomic:blitz');
                const startedText = JSON.stringify(
                    buildGameStartedEmbed(accepted.match!, accepted.startResponse).data,
                );
                assert.ok(startedText.includes('chess:atomic:blitz'));
            },
        );

        await runTestCase('Fog of War live status hides the position', async () => {
            const base = {
                matchId: 'fog_1',
                game: 'chess',
                players: { white: { username: 'a' }, black: { username: 'b' } },
                state: {
                    fen: 'secret',
                    pgn: '1. e4 e5',
                    moveCount: 2,
                    turn: 'w' as const,
                    lastMove: { from: 'e7', to: 'e5', san: 'e5', piece: 'p', color: 'b' as const },
                },
                variant: { slug: 'fogofwar', name: 'Fog of War' },
                gameUrl: 'https://x/game',
                spectateUrl: 'https://x/spec',
                createdAt: '2026-12-17T12:00:00.000Z',
            };
            const live = JSON.stringify(
                buildMatchStatusEmbed({ ...base, status: 'active' }).data.fields,
            );
            assert.ok(!live.includes('1. e4 e5'));
            assert.ok(!live.includes('e5 ('));
            const ended = JSON.stringify(
                buildMatchStatusEmbed({ ...base, status: 'finished' }).data.fields,
            );
            assert.ok(ended.includes('1. e4 e5'));
            assert.strictEqual(formatResultReason('king_captured'), 'King captured');
            assert.strictEqual(formatResultReason('some_new_reason'), 'Some new reason');
        });

        await runTestCase('pool leaderboards, per-pool stats, and login codes', async () => {
            const requested: string[] = [];
            let loginBody: any;
            let revokeBody: any;
            setChessApiConfigForTesting({
                baseUrl: 'https://games.trulyno.dev/api/v1',
                apiKey: 'test-secret-key',
                fetchImpl: createMockFetch((url, init) => {
                    requested.push(url);
                    if (url.includes('/games/chess/leaderboard')) {
                        return {
                            status: 200,
                            body: {
                                variant: 'threecheck',
                                variantName: 'Three-check',
                                speed: 'blitz',
                                leaderboard: [
                                    {
                                        rank: 3,
                                        username: 'zed',
                                        elo: 1400,
                                        wins: 3,
                                        losses: 1,
                                        draws: 0,
                                        gamesPlayed: 4,
                                    },
                                    {
                                        rank: 4,
                                        username: 'amy',
                                        elo: 1300,
                                        wins: 1,
                                        losses: 1,
                                        draws: 0,
                                        gamesPlayed: 2,
                                    },
                                ],
                            },
                        };
                    }
                    if (url.includes('/players/zed/stats')) {
                        return {
                            status: 200,
                            body: {
                                username: 'zed',
                                elo: 1400,
                                gamesPlayed: 4,
                                wins: 3,
                                losses: 1,
                                draws: 0,
                                variant: 'threecheck',
                                speed: 'blitz',
                                ratings: [
                                    {
                                        pool: 'chess:threecheck:blitz',
                                        variant: 'threecheck',
                                        speed: 'blitz',
                                        elo: 1400,
                                        gamesPlayed: 4,
                                        wins: 3,
                                        losses: 1,
                                        draws: 0,
                                    },
                                    {
                                        pool: 'chess:atomic:bullet',
                                        variant: 'atomic',
                                        speed: 'bullet',
                                        elo: 1550,
                                        gamesPlayed: 9,
                                        wins: 8,
                                        losses: 1,
                                        draws: 0,
                                    },
                                ],
                            },
                        };
                    }
                    if (url.endsWith('/bot/auth/code')) {
                        loginBody = JSON.parse(String(init?.body || '{}'));
                        return {
                            status: 201,
                            body: {
                                code: 'A7K9M2P4Q8',
                                game: 'chess',
                                username: loginBody.username,
                                externalId: loginBody.externalId,
                                expiresAt: '2026-12-17T12:40:00.000Z',
                                sessionTtlDays: 90,
                                loginUrl: `https://games.trulyno.dev/game/chess/${loginBody.matchId}?loginCode=A7K9M2P4Q8`,
                            },
                        };
                    }
                    if (url.endsWith('/bot/auth/revoke')) {
                        revokeBody = JSON.parse(String(init?.body || '{}'));
                        return {
                            status: 200,
                            body: { ok: true, username: 'zed', sessionsRevoked: 2 },
                        };
                    }
                    return { status: 404, body: { error: 'Not found' } };
                }),
            });

            const page = await fetchLeaderboardPage({
                variant: '3check',
                speed: 'blitz',
                limit: 2,
                offset: 2,
            });
            assert.ok(requested[0].includes('variant=threecheck'));
            assert.ok(requested[0].includes('speed=blitz'));
            assert.ok(requested[0].includes('limit=2'));
            assert.ok(requested[0].includes('offset=2'));
            assert.strictEqual(page.variantName, 'Three-check');
            const lbEmbed = buildLeaderboardEmbed(page.entries, page);
            assert.ok(lbEmbed.data.title?.includes('Three-check'));
            assert.ok(lbEmbed.data.title?.includes('Blitz'));
            assert.ok(lbEmbed.data.description?.includes('🥉 **zed**'));
            assert.ok(lbEmbed.data.description?.includes('`#4` **amy**'));

            const rows = buildLeaderboardComponents({ ...page, entryCount: page.entries.length });
            assert.strictEqual(rows.length, 3);
            const paging = rows[2].toJSON() as any;
            assert.strictEqual(paging.components[0].custom_id, 'chess_lb:threecheck:blitz:0:2');
            assert.strictEqual(paging.components[1].custom_id, 'chess_lb:threecheck:blitz:4:2');
            assert.deepStrictEqual(parseLeaderboardCustomId('chess_lb:threecheck:blitz:4:2'), {
                variant: 'threecheck',
                speed: 'blitz',
                offset: 4,
                limit: 2,
            });
            assert.deepStrictEqual(parseLeaderboardCustomId('chess_lbv:blitz:10', 'atomic'), {
                variant: 'atomic',
                speed: 'blitz',
                offset: 0,
                limit: 10,
            });

            await assert.rejects(() => fetchLeaderboardPage({ variant: 'crazyhouse' }));
            await assert.rejects(() => fetchLeaderboardPage({ speed: 'hyperbullet' }));

            const stats = await fetchPlayerStats('zed', { variant: 'threecheck', speed: 'blitz' });
            assert.ok(requested[requested.length - 1].includes('variant=threecheck'));
            assert.strictEqual(getBestPoolElo(stats), 1550);
            const statsText = JSON.stringify(buildPlayerStatsEmbed(stats).data);
            assert.ok(statsText.includes('All Ratings'));
            assert.ok(statsText.includes('Atomic · Bullet'));

            const login = await issueChessLoginCode({
                username: 'zed',
                externalId: 'u77',
                matchId: 'm1',
            });
            assert.deepStrictEqual(loginBody, {
                username: 'zed',
                externalId: 'u77',
                game: 'chess',
                matchId: 'm1',
            });
            assert.ok(login.loginUrl?.includes('/game/chess/m1?loginCode='));
            const loginEmbed = buildChessLoginEmbed(login, 'm1');
            assert.ok(JSON.stringify(loginEmbed.data).includes('A7K9M2P4Q8'));

            const revoked = await revokeWebSessions('zed');
            assert.deepStrictEqual(revokeBody, { username: 'zed' });
            assert.strictEqual(revoked.sessionsRevoked, 2);
        });

        await runTestCase(
            'polling detects finished match, announces once, and skips thereafter',
            async () => {
                const sentMessages: any[] = [];
                const mockClient = {
                    channels: {
                        fetch: async (_channelId: string) => ({
                            send: async (payload: any) => {
                                sentMessages.push(payload);
                            },
                        }),
                    },
                };

                setChessApiConfigForTesting({
                    baseUrl: 'https://games.trulyno.dev/api/v1',
                    apiKey: 'test-secret-key',
                    fetchImpl: createMockFetch((url) => {
                        if (url.includes('/bot/matches')) {
                            return {
                                status: 200,
                                body: {
                                    matches: [
                                        {
                                            matchId: 'k9Xp2_mQ8vR1aB4c',
                                            game: 'chess',
                                            status: 'finished',
                                            players: {
                                                white: {
                                                    username: 'alice',
                                                    eloBefore: 1200,
                                                    eloAfter: 1216,
                                                },
                                                black: {
                                                    username: 'bob',
                                                    eloBefore: 1220,
                                                    eloAfter: 1204,
                                                },
                                            },
                                            state: { moveCount: 34 },
                                            result: { winner: 'white', reason: 'checkmate' },
                                            gameUrl:
                                                'https://games.trulyno.dev/game/chess/k9Xp2_mQ8vR1aB4c',
                                            spectateUrl:
                                                'https://games.trulyno.dev/spectate/chess/k9Xp2_mQ8vR1aB4c',
                                            createdAt: '2026-11-20T12:00:00.000Z',
                                            endedAt: '2026-11-20T12:25:00.000Z',
                                        },
                                    ],
                                },
                            };
                        }
                        return { status: 404, body: { error: 'Not found' } };
                    }),
                });

                const announced1 = await pollAndAnnounceEndedMatches(mockClient);
                assert.strictEqual(announced1, 1);
                assert.strictEqual(sentMessages.length, 1);
                assert.ok(sentMessages[0].content.includes('k9Xp2_mQ8vR1aB4c'));

                const tracked = getTrackedMatchById('k9Xp2_mQ8vR1aB4c');
                assert.strictEqual(tracked?.status, 'finished');
                assert.strictEqual(tracked?.announcedEnd, true);

                // Second poll should not re-announce
                const announced2 = await pollAndAnnounceEndedMatches(mockClient);
                assert.strictEqual(announced2, 0);
                assert.strictEqual(sentMessages.length, 1);
            },
        );

        await runTestCase(
            'querying match status, leaderboard, stats, and moderation result',
            async () => {
                let postedResultBody: any;

                setChessApiConfigForTesting({
                    baseUrl: 'https://games.trulyno.dev/api/v1',
                    apiKey: 'test-secret-key',
                    fetchImpl: createMockFetch((url, init) => {
                        if (url.endsWith('/games/match_mod_1/result')) {
                            postedResultBody = JSON.parse(String(init?.body || '{}'));
                            return {
                                status: 200,
                                body: {
                                    matchId: 'match_mod_1',
                                    game: 'chess',
                                    status: 'aborted',
                                    players: {
                                        white: {
                                            username: 'alice',
                                            eloBefore: 1200,
                                            eloAfter: 1200,
                                        },
                                        black: { username: 'bob', eloBefore: 1200, eloAfter: 1200 },
                                    },
                                    result: { winner: 'abort', reason: 'timeout' },
                                    gameUrl: 'https://games.trulyno.dev/game/chess/match_mod_1',
                                    spectateUrl:
                                        'https://games.trulyno.dev/spectate/chess/match_mod_1',
                                    createdAt: '2026-11-20T12:00:00.000Z',
                                    endedAt: '2026-11-20T12:10:00.000Z',
                                },
                            };
                        }
                        if (url.endsWith('/games/k9Xp2_mQ8vR1aB4c')) {
                            return {
                                status: 200,
                                body: {
                                    matchId: 'k9Xp2_mQ8vR1aB4c',
                                    game: 'chess',
                                    status: 'active',
                                    players: {
                                        white: { username: 'alice', elo: 1200 },
                                        black: { username: 'bob', elo: 1220 },
                                    },
                                    state: {
                                        pgn: '1. e4 e5',
                                        moveCount: 2,
                                        turn: 'w',
                                        inCheck: false,
                                        lastMove: {
                                            from: 'e7',
                                            to: 'e5',
                                            san: 'e5',
                                            piece: 'p',
                                            color: 'b',
                                        },
                                    },
                                    gameUrl:
                                        'https://games.trulyno.dev/game/chess/k9Xp2_mQ8vR1aB4c',
                                    spectateUrl:
                                        'https://games.trulyno.dev/spectate/chess/k9Xp2_mQ8vR1aB4c',
                                    createdAt: '2026-11-20T12:00:00.000Z',
                                },
                            };
                        }
                        if (url.includes('/games/chess/leaderboard')) {
                            return {
                                status: 200,
                                body: {
                                    leaderboard: [
                                        {
                                            username: 'alice',
                                            elo: 1250,
                                            wins: 5,
                                            losses: 1,
                                            draws: 0,
                                        },
                                        {
                                            username: 'bob',
                                            elo: 1180,
                                            wins: 2,
                                            losses: 4,
                                            draws: 1,
                                        },
                                    ],
                                },
                            };
                        }
                        if (url.includes('/games/chess/players/alice/stats')) {
                            return {
                                status: 200,
                                body: {
                                    username: 'alice',
                                    elo: 1250,
                                    peakElo: 1265,
                                    gamesPlayed: 6,
                                    wins: 5,
                                    losses: 1,
                                    draws: 0,
                                    currentStreak: 3,
                                    bestStreak: 4,
                                },
                            };
                        }
                        return { status: 404, body: { error: 'Not found' } };
                    }),
                });

                const status = await fetchMatchStatus('k9Xp2_mQ8vR1aB4c');
                const statusEmbed = buildMatchStatusEmbed(status);
                assert.ok(statusEmbed.data.title?.includes('k9Xp2_mQ8vR1aB4c'));

                const lb = await fetchLeaderboard(5);
                assert.strictEqual(lb.length, 2);
                const lbEmbed = buildLeaderboardEmbed(lb);
                assert.ok(lbEmbed.data.description?.includes('alice'));

                const stats = await fetchPlayerStats('alice');
                const statsEmbed = buildPlayerStatsEmbed(stats);
                assert.ok(statsEmbed.data.title?.includes('alice'));

                const activeEmbed = buildActiveMatchesEmbed([status]);
                assert.ok(activeEmbed.data.description?.includes('k9Xp2_mQ8vR1aB4c'));

                const modRes = await resolveMatchResult('match_mod_1', {
                    winner: 'abort',
                    reason: 'timeout',
                });
                assert.strictEqual(postedResultBody.winner, 'abort');
                assert.strictEqual(postedResultBody.reason, 'timeout');
                const endedEmbed = buildMatchEndedEmbed(modRes);
                assert.ok(endedEmbed.data.title?.includes('Aborted'));
            },
        );

        await runTestCase(
            'role rewards: first match, Elo tiers (stackable and exclusive), and top player rotation',
            async () => {
                assert.ok(commandRegistry.get('chess_roles'), 'chess_roles command should exist');

                const guildId = 'guild_roles_1';
                setFirstMatchRole(guildId, 'role_first');
                setTopPlayerRole(guildId, 'role_top');
                upsertEloRole(guildId, 1200, 'role_1200');
                upsertEloRole(guildId, 1400, 'role_1400');

                let cfg = getGuildChessRoleConfig(guildId);
                assert.strictEqual(cfg.firstMatchRoleId, 'role_first');
                assert.strictEqual(cfg.topPlayerRoleId, 'role_top');
                assert.strictEqual(cfg.eloTiers.length, 2);

                const configEmbed = buildChessRolesConfigEmbed('Test Guild', cfg);
                assert.ok(configEmbed.data.title?.includes('Test Guild'));

                // Track per-user roles in a mock guild
                const memberRoles: Record<string, Set<string>> = {
                    u10: new Set(['role_top']), // u10 starts with role_top from earlier
                    u20: new Set(),
                };

                const makeMember = (uid: string, username: string) => ({
                    id: uid,
                    user: { username },
                    roles: {
                        cache: {
                            has: (roleId: string) => memberRoles[uid].has(roleId),
                        },
                        add: async (roleId: string) => {
                            memberRoles[uid].add(roleId);
                        },
                        remove: async (roleId: string) => {
                            memberRoles[uid].delete(roleId);
                        },
                    },
                });

                const membersMap: Record<string, any> = {
                    u10: makeMember('u10', 'alice'),
                    u20: makeMember('u20', 'bob'),
                };

                const mockClient = {
                    guilds: {
                        fetch: async (_id: string) => ({
                            members: {
                                fetch: async (uid: string) => membersMap[uid],
                                cache: {
                                    find: (fn: (m: any) => boolean) =>
                                        Object.values(membersMap).find(fn),
                                },
                            },
                            roles: {
                                fetch: async (roleId: string) => {
                                    const holders = new Map<string, any>();
                                    for (const [uid, set] of Object.entries(memberRoles)) {
                                        if (set.has(roleId)) {
                                            holders.set(uid, membersMap[uid]);
                                        }
                                    }
                                    return { members: holders };
                                },
                            },
                        }),
                    },
                };

                // Bob (#1 on leaderboard) beats Alice -> Bob reaches 1410 Elo, Alice has 1190 Elo
                setChessApiConfigForTesting({
                    baseUrl: 'https://games.trulyno.dev/api/v1',
                    apiKey: 'test-secret-key',
                    fetchImpl: createMockFetch((url) => {
                        if (url.includes('/games/chess/leaderboard')) {
                            return {
                                status: 200,
                                body: {
                                    leaderboard: [
                                        { username: 'bob', elo: 1410 },
                                        { username: 'alice', elo: 1190 },
                                    ],
                                },
                            };
                        }
                        return { status: 404, body: { error: 'Not found' } };
                    }),
                });

                const finishedMatchStatus = {
                    matchId: 'm_roles_1',
                    game: 'chess',
                    status: 'finished' as const,
                    players: {
                        white: { username: 'alice', eloBefore: 1210, eloAfter: 1190 },
                        black: { username: 'bob', eloBefore: 1390, eloAfter: 1410 },
                    },
                    result: { winner: 'black' as const, reason: 'checkmate' },
                    gameUrl: 'https://games.trulyno.dev/game/chess/m_roles_1',
                    spectateUrl: 'https://games.trulyno.dev/spectate/chess/m_roles_1',
                    createdAt: '2026-11-23T10:00:00.000Z',
                };

                await syncChessRolesAfterMatch(mockClient, guildId, finishedMatchStatus, {
                    matchId: 'm_roles_1',
                    guildId,
                    channelId: 'c1',
                    gameUrl: finishedMatchStatus.gameUrl,
                    spectateUrl: finishedMatchStatus.spectateUrl,
                    status: 'finished',
                    white: { userId: 'u10', username: 'alice' },
                    black: { userId: 'u20', username: 'bob' },
                    createdAt: finishedMatchStatus.createdAt,
                    announcedEnd: false,
                });

                // Alice gets first-match role, loses top-player role, gets no Elo role (1190 < 1200)
                assert.strictEqual(memberRoles.u10.has('role_first'), true);
                assert.strictEqual(memberRoles.u10.has('role_top'), false);
                assert.strictEqual(memberRoles.u10.has('role_1200'), false);

                // Bob gets first-match role, top-player role, and both 1200 + 1400 Elo roles (stackable)
                assert.strictEqual(memberRoles.u20.has('role_first'), true);
                assert.strictEqual(memberRoles.u20.has('role_top'), true);
                assert.strictEqual(memberRoles.u20.has('role_1200'), true);
                assert.strictEqual(memberRoles.u20.has('role_1400'), true);

                // Now switch to exclusive Elo mode (stack = false) and re-sync
                setEloRoleStacking(guildId, false);
                await syncChessRolesAfterMatch(mockClient, guildId, finishedMatchStatus, {
                    matchId: 'm_roles_1',
                    guildId,
                    channelId: 'c1',
                    gameUrl: finishedMatchStatus.gameUrl,
                    spectateUrl: finishedMatchStatus.spectateUrl,
                    status: 'finished',
                    white: { userId: 'u10', username: 'alice' },
                    black: { userId: 'u20', username: 'bob' },
                    createdAt: finishedMatchStatus.createdAt,
                    announcedEnd: false,
                });

                assert.strictEqual(memberRoles.u20.has('role_1200'), false);
                assert.strictEqual(memberRoles.u20.has('role_1400'), true);

                // Remove an Elo tier
                const rem = removeEloRole(guildId, 1200);
                assert.strictEqual(rem.removed, true);
                cfg = getGuildChessRoleConfig(guildId);
                assert.strictEqual(cfg.eloTiers.length, 1);
            },
        );
    } finally {
        resetChessApiConfig();
        resetChessDataDir();
        if (fs.existsSync(testDataDir)) {
            fs.rmSync(testDataDir, { recursive: true, force: true });
        }
    }
}

runSuite()
    .then(() => {
        console.log('Chess test suite completed successfully.');
    })
    .catch((err) => {
        console.error('Chess test suite failed:', err);
        process.exit(1);
    });
