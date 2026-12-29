import { config } from '../../config';
import { Schema, SchemaProperty } from '../typed/schema';
import { ApiError, ExternalDefinition } from './define';

const oneOf = (values: string[]): Schema => ({
    t: 'union',
    of: values.map((v): Schema => ({ t: 'literal', v })),
});
const VARIANTS = ['standard', 'kingofthehill', 'threecheck', 'atomic', 'antichess', 'fogofwar'];
const POOL: SchemaProperty[] = [
    { n: 'variant', s: oneOf(VARIANTS), optional: true },
    { n: 'speed', s: oneOf(['bullet', 'blitz', 'rapid', 'classical']), optional: true },
];
const RESULT: SchemaProperty[] = ['elo', 'gamesPlayed', 'wins', 'losses', 'draws'].map((n) => ({
    n,
    s: { t: 'number' },
}));

const common = {
    service: 'the chess website of this bot',
    baseUrl: () => config.env.chessApiBaseUrl,
    cost: 1,
    cacheSeconds: 60,
    callsPerMinute: 20,
};

/** Both read public pages of the API, so they never send the API key of the bot. */
export const chessEndpoints: ExternalDefinition[] = [
    {
        ...common,
        name: 'ext/chess-stats',
        description: 'Rating and results of a chess player',
        request: [{ n: 'username', s: { t: 'text' } }, ...POOL],
        response: [...RESULT, { n: 'peakElo', s: { t: 'number' } }],
        run: ({ username, variant, speed }, api) => {
            if (!/^[^\p{Cc}/\\]{1,32}$/u.test(username)) {
                throw new ApiError('This is not a valid username.');
            }
            return api.get(['games', 'chess', 'players', username, 'stats'], { variant, speed });
        },
    },
    {
        ...common,
        name: 'ext/chess-leaderboard',
        description: 'The best chess players',
        request: [{ n: 'limit', s: { t: 'number' }, optional: true }, ...POOL],
        response: [
            {
                n: 'players',
                s: {
                    t: 'list',
                    of: { t: 'object', props: [{ n: 'username', s: { t: 'text' } }, ...RESULT] },
                },
            },
        ],
        run: ({ limit = 10, variant, speed }, api) => {
            if (!Number.isInteger(limit) || limit < 1 || limit > 25) {
                throw new ApiError('The limit must be a whole number from 1 to 25.');
            }
            return api.get(['games', 'chess', 'leaderboard'], { variant, speed, limit });
        },
    },
];
