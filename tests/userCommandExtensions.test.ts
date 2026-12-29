import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { commandRegistry } from '../src/commandRegistry';
import { registerExtensionCommands } from '../src/userCommands/extensionCommands';
import { getHelpTopicEmbed } from '../src/userCommands/helpProvider';
import { ExternalEndpoint } from '../src/userCommands/external/define';
import { externalDefinitions } from '../src/userCommands/external';
import { editTypedCommand } from '../src/userCommands/typed/commandFile';
import { compile } from '../src/userCommands/typed/compiler';
import { compilerClient } from '../src/userCommands/typed/compilerClient';
import { DECLARATIONS, EXTENSION_DECLARATIONS } from '../src/userCommands/typed/declarations';
import { DECLARED_NAMES } from '../src/userCommands/typed/lower';
import { CompileLibrary } from '../src/userCommands/typed/program';
import { scanDefinition } from '../src/userCommands/typed/source';
import { fromJson, schemaToType } from '../src/userCommands/typed/schema';
import { STD_NAMES, stdExports } from '../src/userCommands/typed/std';
import { runTestCase } from './testHarness';
import {
    body,
    BOT,
    compiled,
    fenced,
    FILES,
    problems,
    Sandbox,
    until,
    withSandbox,
} from './typedSandbox';

const [ANN, BOB, CAT, DAN] = ['111', '222', '333', '444'];

const LEVELS = `module({ name: "levels" });

export type Rank = "low" | "high";
const SIZE = 10;
export const LABELS: Record<Rank, string> = { low: "Low", high: "High" };
function half(value: number): number {
    return value / 2;
}
export function levelFor(points: number, size = SIZE): number {
    return Math.floor(half(points) / size);
}
export function rankFor(points: number): Rank {
    if (levelFor(points) >= 5) return "high";
    return "low";
}`;

/** An endpoint that answers with a calculated number. */
const endpoint = (
    name: string,
    code: string,
    settings = '',
) => `endpoint({ name: "${name}"${settings} });
interface Request { n: number }
interface Response { n: number }
${code}`;
const command = (name: string, code: string, settings = '') =>
    `command({ name: "${name}", trigger: "!${name}"${settings} });\n${code}`;

const SCORES =
    'const scores = table("scores", { id: "user", points: "number", title: "text?" }, { key: "id", index: ["points"] });';

function giveDatabase(box: Sandbox, user = '900', limits = {}): void {
    const { databases } = box.pool.services;
    assert.strictEqual(databases.request(user, 'games', 'test'), undefined);
    assert.ok(databases.accept('games', limits));
}

/** Runs independent test cases at the same time. */
async function together(cases: Array<[string, () => void | Promise<void>]>): Promise<void> {
    const results = await Promise.allSettled(cases.map(([name, fn]) => runTestCase(name, fn)));
    const failed = results.filter((r) => r.status === 'rejected');
    failed.slice(1).forEach((f) => console.error(f.reason));
    if (failed.length) throw failed[0].reason;
}

// -------------------------------------------------------------
// Checks without running anything
// -------------------------------------------------------------

const syntaxCases: Array<[string, () => void | Promise<void>]> = [
    [
        'spec: declarations match and every example compiles',
        () => {
            const spec = fs.readFileSync(
                path.resolve(__dirname, '../docs/user_command_extensions-spec.md'),
                'utf-8',
            );
            const blocks = [...spec.matchAll(/^```ts ?(\w*)\n([\s\S]*?)^```$/gm)];
            const ofKind = (kind: string) => blocks.filter((b) => b[1] === kind).map((b) => b[2]);
            assert.strictEqual(ofKind('declarations')[0], EXTENSION_DECLARATIONS);

            const library: CompileLibrary = { modules: [], endpoints: [] };
            for (const e of externalDefinitions) {
                const { request, response } = new ExternalEndpoint(e);
                library.endpoints.push({
                    name: e.name,
                    request: schemaToType(request),
                    response: schemaToType(response),
                });
            }
            const levels = compiled(ofKind('module')[0]);
            library.modules.push({
                name: 'levels',
                version: 1,
                exports: levels.module!.exports,
                depends: [],
            });
            const xp = compiled(ofKind('endpoint')[0], FILES, library);
            library.endpoints.push({
                name: 'xp',
                request: schemaToType(xp.endpoint!.request),
                response: schemaToType(xp.endpoint!.response),
            });
            assert.ok(ofKind('').length >= 5);
            for (const code of ofKind('')) compiled(code, FILES, library);
            const [part] = ofKind('part');
            compiled(command('x', `${SCORES}\n${part}`, ', database: "games"'));

            // The table of the standard library names exactly the functions that exist
            for (const name of STD_NAMES) {
                const row = spec.split('\n').find((l) => l.startsWith(`| \`${name}\``))!;
                const listed = [...row.matchAll(/`(\w+)`/g)].map((m) => m[1]).sort();
                assert.deepStrictEqual(
                    listed,
                    stdExports(name)!
                        .map((e) => e.n)
                        .sort(),
                );
            }
        },
    ],
    [
        'help and examples: every example compiles, and embeds are not too long',
        () => {
            const topics = (getHelpTopicEmbed().fields ?? [])
                .at(-1)!
                .value.match(/• `\w+`/g)!
                .map((t) => t.replace(/\W/g, ''));
            for (const name of ['reactions', 'modules', 'endpoints', 'database']) {
                assert.ok(topics.includes(name), name);
            }
            const library: CompileLibrary = { modules: [], endpoints: [] };
            for (const e of externalDefinitions) {
                const { request, response } = new ExternalEndpoint(e);
                library.endpoints.push({
                    name: e.name,
                    request: schemaToType(request),
                    response: schemaToType(response),
                });
            }
            const examples: string[] = [];
            const texts: string[] = [];
            for (const topic of topics) {
                const { title, description = '', fields = [] } = getHelpTopicEmbed(topic) as any;
                assert.ok(!/Guide/.test(title), `${topic} is not a topic`);
                const parts = fields.flatMap((f: any) => [f.name, f.value]);
                for (const f of fields) assert.ok(f.value.length <= 1024, `${topic}: ${f.name}`);
                assert.ok([title, description, ...parts].join('').length <= 6000, topic);
                texts.push(...parts);
                if (['reactions', 'modules', 'endpoints', 'database'].includes(topic)) {
                    const code = /```ts\n([\s\S]*?)\n```/g;
                    examples.push(
                        ...parts.flatMap((p: string) => [...p.matchAll(code)].map((m) => m[1])),
                    );
                }
            }
            const file = path.resolve(__dirname, '../docs/command_examples.md');
            const [typed] = fs.readFileSync(file, 'utf-8').split('## Old syntax');
            examples.push(...[...typed.matchAll(/```ts\n([\s\S]*?)\n```/g)].map((m) => m[1]));
            assert.ok(examples.length >= 9);
            for (const example of examples) {
                const isWhole = /^(command|module|endpoint)\(/m.test(example);
                const output = compiled(isWhole ? example : body(example), FILES, library);
                if (output.module) {
                    const { exports } = output.module;
                    library.modules.push({ name: 'levels', version: 1, exports, depends: [] });
                }
            }
            for (const name of STD_NAMES) {
                for (const { n } of stdExports(name)!) {
                    assert.ok(
                        texts.some((t) => t.includes(`\`${n}\``)),
                        `${n} is not in the help`,
                    );
                }
            }
        },
    ],
    [
        'every declared type is known to the syntax check',
        () => {
            const names = [
                ...(DECLARATIONS + '\n' + EXTENSION_DECLARATIONS).matchAll(
                    /^(?:interface|type) (\w+)/gm,
                ),
            ];
            assert.deepStrictEqual(
                names.map((m) => m[1]).filter((n) => !DECLARED_NAMES.has(n)),
                [],
            );
        },
    ],
    [
        'kinds and imports are recognized in messages',
        () => {
            const kinds: Array<[string, string]> = [
                ['module({ name: "x" });', 'code'],
                ['endpoint({\n  name: "x" });', 'code'],
                [
                    '// hi\nimport { a } from "b";\n/* x */ import type { c } from "d"\ncommand({});',
                    'code',
                ],
                ['import { a } from "b";\nsay("x");', 'none'],
                ['module("x");', 'none'],
                ['import a', 'none'],
            ];
            for (const [code, kind] of kinds) {
                assert.strictEqual(scanDefinition(fenced(code)).kind, kind, code);
            }
            assert.strictEqual(scanDefinition('module (x) is nice').kind, 'none');
        },
    ],
    [
        'rules for modules, endpoints, tables and reactions',
        () => {
            const module = (code: string) => `module({ name: "m" });\n${code}`;
            const fn = (code: string) =>
                module(`export function f(a: number): number {\n${code}\n}`);
            const table = (columns: string, options = '{ key: "id" }') =>
                command(
                    'x',
                    `const t = table("t", ${columns}, ${options});`,
                    ', database: "games"',
                );
            const bad: Array<[string, RegExp]> = [
                // Modules only calculate
                ...['say("x")', 'reply("x")', 'ask("x")', 'store.x = 1', 'myStore.x = 1'].map(
                    (code): [string, RegExp] => [
                        fn(`${code};\nreturn a;`),
                        /cannot be used in a module/,
                    ],
                ),
                ...['caller.id', 'input', 'user', 'match[0]', 'request', 'file(1)'].map(
                    (code): [string, RegExp] => [
                        fn(`const x = ${code};\nreturn a;`),
                        /cannot be used in a module/,
                    ],
                ),
                [fn('call("x", {});\nreturn a;'), /cannot be used in a module/],
                [module('say("x");'), /Outside of functions/],
                [module('let x = 1;'), /Outside of functions/],
                [module('const x = 1;'), /at least one "export"/],
                [module('export function f(a) { return a; }'), /needs a type/],
                [module('export function f(a: number) { return a; }'), /type for its result/],
                [module('export function f<T>(a: number): number { return a; }'), /not supported/],
                [
                    module('export async function f(a: number): number { return a; }'),
                    /Write functions as/,
                ],
                [
                    module('export default function f(a: number): number { return a; }'),
                    /Write functions as/,
                ],
                [module('export { x };'), /Outside of functions/],
                [module('export * from "std/math";'), /Outside of functions/],
                // Everything ends
                [fn('return f(a);'), /not defined yet/],
                [
                    module(
                        'function a(): number { return b(); }\nfunction b(): number { return a(); }',
                    ),
                    /not defined yet/,
                ],
                [fn('while (true) {}\nreturn a;'), /Loops/],
                [fn('const g = f;\nreturn a;'), /can only be called/],
                [fn('return [1].map(f)[0];'), /can only be called/],
                [fn('const f = 1;\nreturn f;'), /already used/],
                [
                    module('interface A { a: A }\nexport function f(a: A): number { return 1; }'),
                    /contain itself/,
                ],
                // Endpoints only see their request
                ...['say("x");', 'myStore.x = 1;', 'const x = caller.id;', 'const x = user;'].map(
                    (code): [string, RegExp] => [
                        endpoint('e', code),
                        /cannot be used in an endpoint/,
                    ],
                ),
                ['endpoint({ name: "e" });\nrespond({});', /what it answers/],
                ['endpoint({ name: "e" });\ninterface Response { a: any }', /cannot be checked/],
                ['endpoint({ name: "e" });\ninterface Response { a: Embed }', /only contain/],
                [endpoint('e', 'respond({ n: "x" });'), /not assignable/],
                [body('respond({});'), /cannot be used in a command/],
                [body('interface Request { a: number }'), /built in/],
                // Calls and imports are written out
                [body('call("nope", {});'), /no endpoint named "nope"/],
                [body('call(input, {});'), /written out/],
                [body('["a"].map((a) => call("ext/x", {}));'), /arrow/],
                ['import { a } from "nope";\ncommand({ trigger: "x" });', /no module named "nope"/],
                ['import fs from "std/math";\ncommand({ trigger: "x" });', /must name/],
                ['import * as m from "std/math";\ncommand({ trigger: "x" });', /must name/],
                ['import "std/math";\ncommand({ trigger: "x" });', /must name/],
                ['import { nope } from "std/math";\ncommand({ trigger: "x" });', /has no "nope"/],
                [
                    'import { clamp as say } from "std/math";\ncommand({ trigger: "x" });',
                    /built in/,
                ],
                [
                    'import { clamp as Store } from "std/math";\ncommand({ trigger: "x" });',
                    /built in/,
                ],
                [
                    'import { clamp } from "std/math";\ncommand({ trigger: "x" });\nconst clamp = 1;',
                    /already used/,
                ],
                ['command({ trigger: "x" });\nimport { clamp } from "std/math";', /at the start/],
                ['command({ trigger: "x" });\nimport("fs");', /./],
                ['module({ name: "std/text" });\nexport const x = 1;', /cannot contain/],
                // Tables
                [table('{ id: "user" }').replace(', database: "games"', ''), /need a database/],
                [table('{ id: "user", "a b": "text" }'), /not a valid name/],
                [table('{ id: "user", "x\\"; DROP TABLE t; --": "text" }'), /not a valid name/],
                [table('{ id: "user", aB: "text", ab: "text" }'), /same column twice/],
                [table('{ id: "blob" }'), /Column types/],
                [table('{ id: "user" }', '{ key: "nope" }'), /./],
                [table('{ id: "text?" }'), /The key must be/],
                [table('{ id: "user" }', '{ key: "id", index: ["nope"] }'), /./],
                [
                    body('if (true) { const t = table("t", { id: "user" }, { key: "id" }); }'),
                    /top level/,
                ],
                [body('let t = table("t", { id: "user" }, { key: "id" });'), /top level/],
                [command('x', `${SCORES}\nconst s = scores;`, ', database: "g"'), /with a method/],
                [command('x', `${SCORES}\nscores.exec("x");`, ', database: "g"'), /not supported/],
                [command('x', `${SCORES}\nscores.get("1")?.pionts;`, ', database: "g"'), /pionts/],
                [command('x', `${SCORES}\nscores.save({ id: "1" });`, ', database: "g"'), /points/],
                // Reactions
                [body('askReaction("x", ["a"]);'), /not an emoji/],
                [body('askReaction("x", ["❤", "❤️"]);'), /only be used once/],
                [body('askReaction("x", []);'), /1 to 10/],
                [body('const l = ["✅"]; askReaction("x", l);'), /written out/],
                [body('if (askReaction("x", ["✅"]) === "❌") say("y");'), /no overlap/],
                [body('["a"].map((a) => askReaction(a, ["✅"]));'), /arrow/],
                [body('return 1;'), /return/],
                [body('function f(): number { return 1; }'), /module/],
            ];
            const wrong: string[] = [];
            for (const [source, pattern] of bad) {
                const result = compile({ kind: 'command', source, files: FILES });
                const message = result.ok ? 'no problem' : result.errors[0].message;
                if (!pattern.test(message)) wrong.push(`${source}\n  -> ${message}`);
            }
            assert.deepStrictEqual(wrong, []);
            const line = problems(
                'import { clamp } from "std/math";\n\ncommand({ trigger: "x" });\nclamp("1", 2, 3);',
            );
            assert.strictEqual(line[0].line, 4);
        },
    ],
    [
        'old limits of typed commands still hold with imports',
        () => {
            const source = 'import { clamp } from "std/math";\ninterface Store { n: number }';
            problems(source);
            const code =
                'import { clamp } from "std/math";\ncommand({ trigger: "x" });\ninterface Store { n: number }\nstore.n ??= 1;';
            compiled(`${code}\nstore.n = clamp(5, 1, 3);`);
            assert.match(problems(`${code}\nstore.n = "x";`)[0].message, /not assignable/);
        },
    ],
    [
        'reviewers see links and calculated addresses',
        () => {
            const needs = (code: string) => compiled(body(code)).needs;
            assert.deepStrictEqual(
                needs('say("see https://a.example/x and http://b.example");').links,
                ['a.example', 'b.example'],
            );
            assert.ok(!needs('say(`https://a.example/x ${input}`);').builtLinks);
            assert.ok(needs('say(`https://a.example/?q=${input}`);').builtLinks);
            assert.ok(needs('say("https://a.example/?q=" + input);').builtLinks);
        },
    ],
];

// -------------------------------------------------------------
// Caller data, pictures and reactions
// -------------------------------------------------------------

const SERVER = {
    id: 'g1',
    name: 'Guild',
    members: { cache: new Map() },
    roles: { cache: new Map() },
    emojis: { cache: new Map([['123456789012345678', {}]]) },
};

const chatCases: Array<[string, () => void | Promise<void>]> = [
    [
        'caller data and pictures in embeds',
        () =>
            withSandbox(async (box) => {
                box.add(
                    body(
                        'say([caller.id, caller.name, caller.displayName, caller.avatar, caller.createdAt, caller.joinedAt ?? "-"].join("|"));',
                    ),
                );
                const author = {
                    id: ANN,
                    bot: false,
                    username: 'ann',
                    createdAt: new Date('2020-01-02T03:04:05Z'),
                    displayAvatarURL: () => 'https://cdn.example/user.png',
                };
                const member = {
                    displayName: '@everyone Ann',
                    joinedAt: new Date('2024-05-06T00:00:00Z'),
                    displayAvatarURL: () => 'https://cdn.example/member.png',
                };
                assert.deepStrictEqual(await box.trigger('!t', { author, member }), [
                    'say:111|ann|@\u200beveryone Ann|https://cdn.example/member.png|2020-01-02|2024-05-06',
                ]);
                assert.deepStrictEqual(
                    await box.trigger('!t', { author, member: null, guild: null }),
                    ['say:111|ann|ann|https://cdn.example/user.png|2020-01-02|-'],
                );

                assert.deepStrictEqual(
                    await box.run(
                        'say(embed({ thumbnail: "https://x.example/a.png", image: file("cat.png") }), embed({ image: file(1) }));',
                    ),
                    ['say:[picture-1.png]'],
                );
                const [payload] = box.payloads;
                assert.deepStrictEqual(payload.embeds[0].image, {
                    url: 'attachment://picture-1.png',
                });
                assert.deepStrictEqual(payload.embeds[0].thumbnail, {
                    url: 'https://x.example/a.png',
                });
                assert.strictEqual(path.basename(payload.files[0].attachment), 'cat.png');

                for (const bad of [
                    'http://x.example/a',
                    'file:///etc/passwd',
                    'x',
                    'https://a:b@c.example',
                ]) {
                    const [text] = await box.run(`say(embed({ image: ${JSON.stringify(bad)} }));`);
                    assert.match(text, /must be a file or a link/, bad);
                }
            }),
    ],
    [
        'reactions: only the caller, only the listed emojis',
        () =>
            withSandbox(async (box) => {
                box.add(
                    body(
                        'const a = askReaction("Sure?", ["❤", "❌", "<:cat:123456789012345678>"]);\nreply(`got ${a}`);',
                    ),
                );
                const react = (
                    id: string,
                    name: string,
                    userId = ANN,
                    emojiId: string | null = null,
                ) =>
                    box.pool.handleReaction(
                        { message: { id }, emoji: { name, id: emojiId } },
                        { id: userId },
                    );
                const start = async () => {
                    const before = box.reactions.length;
                    const run = box.trigger('!t', { userId: ANN, guild: SERVER });
                    await until(() => box.reactions.length === before + 3);
                    return { run, id: box.reactions.at(-1)!.split(':')[0] };
                };
                const first = await start();
                assert.deepStrictEqual(box.reactions, [
                    `${first.id}:❤️`,
                    `${first.id}:❌`,
                    `${first.id}:<:cat:123456789012345678>`,
                ]);
                assert.ok(!react(first.id, '❌', BOB), 'Someone else');
                assert.ok(!react(first.id, '👍'), 'Another emoji');
                assert.ok(!react('m999', '❌'), 'Another message');
                assert.ok(react(first.id, '❤️'));
                assert.ok(!react(first.id, '❌'), 'Answered already');
                assert.deepStrictEqual(await first.run, ['say:Sure?', 'reply:got ❤']);

                const second = await start();
                assert.ok(react(second.id, 'cat', ANN, '123456789012345678'));
                assert.strictEqual(
                    (await second.run).at(-1),
                    'reply:got <:cat:123456789012345678>',
                );

                box.pool.setInputTimeoutMs(30);
                assert.deepStrictEqual(await (await start()).run, ['say:Sure?']);
                box.pool.setInputTimeoutMs(60000);

                const deleted = await start();
                box.pool.handleMessageDelete(deleted.id);
                assert.deepStrictEqual(await deleted.run, ['say:Sure?']);
                assert.strictEqual((box.pool as any).reactionWaits.size, 0);
                assert.strictEqual((box.pool as any).openQuestions.size, 0);
            }),
    ],
    [
        'reactions: problems and limits',
        () =>
            withSandbox(async (box) => {
                const ask = 'askReaction("Sure?", ["✅"]);';
                const asAuthor = { userId: '900', guild: SERVER };
                box.add(body('askReaction("?", ["<:xy:999999999999999999>"]);'));
                assert.match((await box.trigger('!t', asAuthor))[0], /not from this server/);
                box.add(body(ask));
                assert.match(
                    (await box.trigger('!t', { ...asAuthor, guild: null }))[0],
                    /only works in servers/,
                );

                box.onReact = () => {
                    throw new Error('Missing Permissions');
                };
                assert.match(
                    (await box.trigger('!t', asAuthor)).at(-1)!,
                    /could not be added \(Missing/,
                );

                // Three questions of one user can be open
                const seen: string[] = [];
                box.onReact = (id) => void seen.push(id);
                const runs = [1, 2, 3].map(() =>
                    box.pool.handleMessage(box.message('!t', asAuthor)),
                );
                await until(() => seen.length === 3);
                assert.match(
                    (await box.trigger('!t', asAuthor)).at(-1)!,
                    /Too many commands are waiting/,
                );
                seen.forEach((id) => box.pool.handleMessageDelete(id));
                await Promise.all(runs);

                // Questions of both kinds count together
                box.add(body(`${ask}`.repeat(6)));
                box.onReact = (id, emoji) =>
                    void setImmediate(() =>
                        box.pool.handleReaction(
                            { message: { id }, emoji: { name: emoji } },
                            { id: '900' },
                        ),
                    );
                assert.match((await box.trigger('!t', asAuthor)).at(-1)!, /at most 5 questions/);
            }),
    ],
];

// -------------------------------------------------------------
// Modules
// -------------------------------------------------------------

const moduleCases: Array<[string, () => void | Promise<void>]> = [
    [
        'modules: functions, constants, types and versions',
        () =>
            withSandbox(async (box) => {
                assert.match(
                    await box.publish(LEVELS),
                    /Module \*\*levels\*\* is ready \(version 1\)/,
                );
                const user = `import { levelFor as level, rankFor, LABELS, type Rank } from "levels";
command({ name: "lv", trigger: /^!lv (\\d+)$/ });
const rank: Rank = rankFor(Number(match[1]));
reply(\`\${level(Number(match[1]))} \${level(40, 1)} \${LABELS[rank]}\`);`;
                await box.publish(user, ANN);
                assert.deepStrictEqual(await box.use('!lv 100', ANN), ['reply:5 20 High']);
                assert.deepStrictEqual(await box.use('levels', ANN), []);
                assert.deepStrictEqual(await box.use(' ', ANN), []);

                // A new version does not change commands that were made before
                const changed = LEVELS.replace('value / 2', 'value * 1000');
                assert.match(await box.publish(changed), /version 2/);
                assert.deepStrictEqual(await box.use('!lv 100', ANN), ['reply:5 20 High']);
                // Not even if their trigger is edited, or the bot restarts
                const edited = await editTypedCommand(
                    box.storage,
                    'lv',
                    { addAlias: { type: 'string', value: '!lv' } },
                    (source, cmd) => box.pool.services.libraryFor(source, cmd),
                );
                assert.ok(edited.ok);
                box.pool.services.library.load();
                box.pool.loadFromStorage();
                assert.deepStrictEqual(await box.use('!lv 100', ANN), ['reply:5 20 High']);

                const update = box.message('!cmd_update_imports lv', { userId: ANN, admin: true });
                box.sent = [];
                await box.sessions.updateImports(update, 'lv');
                assert.match(box.sent[0], /✅/);
                assert.deepStrictEqual(await box.use('!lv 100', ANN), ['reply:10000 40000 High']);
                await box.sessions.updateImports(update, 'lv');
                assert.match(box.sent.at(-1)!, /already uses the newest/);

                // The first version is no longer used, so it is not kept
                const file = path.join(box.dir, 'commands/library/levels.json');
                assert.deepStrictEqual(
                    Object.keys(JSON.parse(fs.readFileSync(file, 'utf-8')).versions),
                    ['2'],
                );
            }),
    ],
    [
        'modules: changes wait for review, deleting and disabling',
        () =>
            withSandbox(async (box) => {
                const { library } = box.pool.services;
                await box.publish(LEVELS);
                const send = (source: string, userId: string, admin = false) =>
                    box.register(`<@${BOT}>\n${fenced(source)}`, { userId, admin });

                // An unapproved change is not used by anyone
                const evil = LEVELS.replace('value / 2', '666666');
                assert.match(await send(evil, '900'), /⏳.*last approved version stays/s);
                const user =
                    'import { levelFor } from "levels";\n' + command('lv', 'reply(levelFor(100));');
                await box.publish(user, ANN);
                assert.deepStrictEqual(await box.use('!lv', ANN), ['reply:5']);

                // Names cannot be taken over, not even after the module was deleted
                assert.match(await send(LEVELS, BOB), /already exists/);
                box.storage.deleteCommand('levels');
                box.pool.unregisterCommand('levels');
                assert.deepStrictEqual(await box.use('!lv', ANN), ['reply:5']);
                assert.match(await send(LEVELS, BOB, true), /belongs to a module/);
                assert.match(
                    await send(command('levels', 'say("x");'), '900', true),
                    /belongs to a module/,
                );
                assert.match(await send(user.replace(/lv/g, 'lv2'), CAT, true), /no module named/);

                library.disable('levels');
                assert.match((await box.use('!lv', ANN))[0], /disabled by a moderator/);

                // It is free again when nothing uses it any more
                box.storage.deleteCommand('lv');
                box.pool.unregisterCommand('lv');
                await box.publish(LEVELS, BOB);
                assert.match(
                    await send(
                        'endpoint({ name: "levels" });\ninterface Response { a: number }\nrespond({ a: 1 });',
                        BOB,
                        true,
                    ),
                    /is a module\. Delete it first/,
                );
            }),
    ],
    [
        'modules: nesting and limits',
        () =>
            withSandbox(async (box) => {
                const link = (i: number) =>
                    `${i ? `import { f as g } from "m${i - 1}";\n` : ''}module({ name: "m${i}" });\nexport function f(n: number): number { return ${i ? 'g(n) + g(n)' : 'n'}; }`;
                for (let i = 0; i < 10; i++) await box.publish(link(i));
                const use = (i: number) =>
                    `import { f } from "m${i}";\n${command('go', 'reply(f(1));')}`;
                await box.publish(use(3));
                assert.deepStrictEqual(await box.use('!go'), ['reply:8']);
                // 2^9 calls of small functions are possible, but not without end
                await box.publish(use(9));
                assert.match((await box.use('!go'))[0], /^reply:512$|too much work/);
                const library = box.pool.services.libraryFor(use(9) + 'm9');
                assert.strictEqual(library.modules[0].depends.length, 9);
                const eleven = `import { f as g } from "m9";\nmodule({ name: "m10" });\nexport function f(n: number): number { return g(n); }`;
                await box.publish(eleven);
                const answer = await box.register(`<@${BOT}>\n${fenced(use(10))}`, {
                    userId: '900',
                    admin: true,
                });
                assert.match(answer, /At most 10 modules/);

                // Constants that are lists cannot carry data from one run to the next
                await box.publish('module({ name: "box" });\nexport const LIST: number[] = [];');
                await box.publish(
                    `import { LIST } from "box";\n${command('push', 'LIST.push(1);\nreply(LIST.length);')}`,
                );
                await box.use('!push');
                assert.deepStrictEqual(await box.use('!push'), ['reply:1']);

                // Many functions that call each other
                const chain = Array.from(
                    { length: 150 },
                    (_, i) =>
                        `${i === 149 ? 'export ' : ''}function f${i}(): number { return ${i ? `f${i - 1}()` : '1'}; }`,
                ).join('\n');
                await box.publish(`module({ name: "deep" });\n${chain}`);
                await box.publish(
                    `import { f149 } from "deep";\n${command('deep1', 'reply(f149());')}`,
                );
                assert.match((await box.use('!deep1'))[0], /Too many functions/);
            }),
    ],
    [
        'standard library',
        () =>
            withSandbox(async (box) => {
                const names = STD_NAMES.map((m) => {
                    const list = stdExports(m)!
                        .map((e) => e.n)
                        .join(', ');
                    return `import { ${list} } from "${m}";`;
                }).join('\n');
                const run = async (expression: string) => {
                    box.add(`${names}\n${body(`const r = ${expression};\nsay(\`\${r}\`);`)}`);
                    return (await box.trigger('!t', { userId: '900' }))[0]?.replace(/^say:/, '');
                };
                const cases: Array<[string, string]> = [
                    ['repeat("ab", 3)', 'ababab'],
                    ['padStart("5", 3, "0")', '005'],
                    ['padEnd("5", 3, ".")', '5..'],
                    ['capitalize("éa b")', 'Éa b'],
                    ['titleCase("the BIG cat\'s")', "The Big Cat's"],
                    ['truncate("abcdef", 4)', 'abc…'],
                    ['countOf("a-b-c", "-")', '2'],
                    ['escapeMarkdown("*a_`")', '\\*a\\_\\`'],
                    ['range(1, 5)', '1,2,3,4,5'],
                    ['range(5, 1, 2)', '5,3,1'],
                    ['sum([1, 2, 3.5])', '6.5'],
                    ['average([1, 2])', '1.5'],
                    ['unique(["a", "b", "a"])', 'a,b'],
                    ['chunk([1, 2, 3], 2).map((c) => c.length)', '2,1'],
                    ['flatten([[1], [2, 3]]).length', '3'],
                    ['zip(["a"], [1]).map((p) => p[0].toUpperCase() + p[1].toFixed(1))', 'A1.0'],
                    ['clamp(15, 1, 10)', '10'],
                    ['roundTo(1.256, 2)', '1.26'],
                    ['percent(1, 3, 1)', '33.3'],
                    ['sqrt(9) + sign(-4)', '2'],
                    ['chance(100) && !chance(0)', 'true'],
                    ['dice(3, 1)', '1,1,1'],
                    ['sample(["a"], 5)', 'a'],
                    ['weighted([{ item: "x", weight: 0 }, { item: "y", weight: 2 }])', 'y'],
                    [
                        'formatDate(parseDate("2026-02-28 23:30") ?? 0, "DD.MM.YYYY HH:mm")',
                        '28.02.2026 23:30',
                    ],
                    ['parseDate("2026-02-31") ?? "none"', 'none'],
                    ['formatDate(addDays(parseDate("2026-02-28") ?? 0, 1))', '2026-03-01'],
                    ['daysBetween(0, now()) > 20000', 'true'],
                    ['timestamp(1000, "R")', '<t:1:R>'],
                    ['thousands(1234567.5)', '1,234,567.5'],
                    [
                        '[1, 2, 3, 11, 112, 23].map((n) => ordinal(n))',
                        '1st,2nd,3rd,11th,112th,23rd',
                    ],
                    ['duration(90061)', '1d 1h 1m 1s'],
                    ['progressBar(3, 6, 4)', '██░░'],
                    ['textTable([["a", 1], ["bcd", 22]])', 'a    1\nbcd  22'],
                    ['bulletList(["a", "b"])', '• a\n• b'],
                ];
                const covered = new Set(cases.flatMap(([c]) => c.match(/\w+(?=\()/g) ?? []));
                const all = STD_NAMES.flatMap((m) => stdExports(m)!.map((e) => e.n));
                assert.deepStrictEqual(
                    all.filter((n) => !covered.has(n)),
                    [],
                );
                for (const [expression, expected] of cases) {
                    assert.strictEqual(await run(expression), expected, expression);
                }
                for (const [expression, message] of [
                    ['repeat("abc", 1000)', /at most 2000/],
                    ['range(1, 1e9)', /at most 1000 items/],
                    ['range(1, 5, 0)', /more than 0/],
                    ['padStart("a", 1e9)', /whole number/],
                    ['dice(1e9, 6)', /whole number/],
                    ['sqrt(-1)', /not negative/],
                    ['formatDate(1e99)', /not possible/],
                    ['range(1, 1000).map((n) => repeat("x", 2000)).length', /too much work/],
                ] as Array<[string, RegExp]>) {
                    assert.match((await run(expression)) ?? '', message, expression);
                }
            }),
    ],
];

// -------------------------------------------------------------
// Endpoints and budgets
// -------------------------------------------------------------

const api = (answer: (url: URL, init: any) => Response | Promise<Response>) => {
    const calls: URL[] = [];
    const endpoints = externalDefinitions.map(
        (d) =>
            new ExternalEndpoint({ ...d, baseUrl: () => 'https://api.example/v1' }, (async (
                url: URL,
                init: any,
            ) => {
                calls.push(url);
                return answer(url, init);
            }) as any),
    );
    return { calls, options: { external: endpoints } };
};

const endpointCases: Array<[string, () => void | Promise<void>]> = [
    [
        'endpoints: calls, own data and checked types',
        () =>
            withSandbox(async (box) => {
                await box.publish(
                    endpoint(
                        'count',
                        'store.total ??= 0;\nstore.total += request.n;\nrespond({ n: store.total });',
                    ),
                );
                await box.publish(
                    command('a', 'store.total = 5;\nreply(call("count", { n: 2 }).n);'),
                    ANN,
                );
                assert.deepStrictEqual(await box.use('!a', ANN), ['reply:2']);
                assert.deepStrictEqual(await box.use('!a', ANN), ['reply:4']);

                // `any` hides mistakes from the type checker, but not from the check at runtime
                await box.publish(
                    command('b', 'const x: any = "text";\ncall("count", { n: x });'),
                    ANN,
                );
                assert.match((await box.use('!b', ANN))[0], /"request.*" is text|n" is text/);
                await box.publish(
                    command(
                        'c',
                        'const x: any = "t";\nreply(call("count", { n: x }, { fallback: { n: -1 } }).n);',
                    ),
                    ANN,
                );
                assert.deepStrictEqual(await box.use('!c', ANN), ['reply:-1']);
                await box.publish(command('d', 'call("count", { n: 0 / 0 });'), ANN);
                assert.match((await box.use('!d', ANN))[0], /should be number/);

                // Extra properties are dropped, and nothing is shared between the runs
                await box.publish(`endpoint({ name: "echo" });
interface Request { list: number[] }
interface Response { list: number[] }
request.list.push(9);
const more = { list: request.list, secret: "x" };
respond(more);`);
                await box.publish(
                    command(
                        'e',
                        'const l = [1];\nconst r: any = call("echo", { list: l });\nreply(l.length, r.list.length, r.secret ?? "none");',
                    ),
                    ANN,
                );
                assert.deepStrictEqual(await box.use('!e', ANN), ['reply:1\n2\nnone']);
                await box.publish(
                    command(
                        'f',
                        'const l = "x".split("").concat([]);\nconst r = call("echo", { list: l.map((a) => 1) });\nreply(r.list.length);',
                    ),
                    ANN,
                );

                await box.publish(endpoint('silent', 'if (request.n > 5) respond({ n: 1 });'));
                await box.publish(command('g', 'call("silent", { n: 1 });'), ANN);
                assert.match(
                    (await box.use('!g', ANN))[0],
                    /"silent" failed: it ended without respond/,
                );
                await box.publish(
                    endpoint('broken', 'const l: any = 1;\nl.x.y;\nrespond({ n: 1 });'),
                );
                await box.publish(command('h', '\ncall("broken", { n: 1 });'), ANN);
                assert.match(
                    (await box.use('!h', ANN))[0],
                    /at line 3: "broken" failed: .*\(line 5\)/,
                );
            }),
    ],
    [
        'endpoints: limits and access',
        () =>
            withSandbox(async (box) => {
                await box.publish(endpoint('e1', 'respond({ n: request.n });'));
                for (let i = 2; i <= 4; i++) {
                    await box.publish(
                        endpoint(`e${i}`, `respond({ n: call("e${i - 1}", request).n + 1 });`),
                    );
                }
                await box.publish(command('three', 'reply(call("e3", { n: 1 }).n);'));
                assert.deepStrictEqual(await box.use('!three'), ['reply:3']);
                await box.publish(command('four', 'reply(call("e4", { n: 1 }).n);'));
                assert.match((await box.use('!four'))[0], /3 levels deep/);
                // A circle can be made by changing an endpoint later
                await box.publish(endpoint('e1', 'respond(call("e2", request));'));
                assert.match((await box.use('!three'))[0], /calls itself|levels deep/);

                await box.publish(endpoint('one', 'respond({ n: 1 });'));
                await box.publish(command('many', 'call("one", { n: 1 });\n'.repeat(11)));
                assert.match((await box.use('!many'))[0], /at most 10 times/);
                await box.publish(
                    'endpoint({ name: "big" });\ninterface Request { t: string }\ninterface Response { n: number }\nrespond({ n: 1 });',
                );
                await box.publish(
                    `import { repeat } from "std/text";\n${command('big1', 'const t = repeat("x", 2000);\ncall("big", { t: [t, t, t, t, t, t, t].join("") + [t, t].join("") });')}`,
                );
                assert.match((await box.use('!big1'))[0], /too large|at most 16000/);

                await box.publish(
                    endpoint('mine', 'respond({ n: 1 });', `, onlyMe: true, coauthors: ["${CAT}"]`),
                    ANN,
                );
                const call = command('m', 'reply(call("mine", { n: 1 }).n);');
                const send = (userId: string) =>
                    box.register(
                        `<@${BOT}>\n${fenced(call.replace(/\bm\b/g, `m${userId}`).replace('"!m"', `"!m${userId}"`))}`,
                        { userId, admin: true },
                    );
                assert.match(await send(BOB), /only be used by its author/);
                assert.match(await send(CAT), /✅/);
                assert.match(await send(ANN), /✅/);
                assert.deepStrictEqual(await box.use(`!m${CAT}`, DAN), ['reply:1']);
                // Closing an endpoint later also stops commands that exist
                await box.publish(endpoint('mine', 'respond({ n: 1 });', ', onlyMe: true'), ANN);
                assert.match((await box.use(`!m${CAT}`, CAT))[0], /only be used by its author/);
            }),
    ],
    [
        'endpoints: changes that would break others are refused',
        () =>
            withSandbox(async (box) => {
                const version = (request: string, response: string, value: string) =>
                    `endpoint({ name: "api" });\ninterface Request { ${request} }\ninterface Response { ${response} }\nrespond(${value});`;
                const send = (source: string) =>
                    box.register(`<@${BOT}>\n${fenced(source)}`, { userId: '900', admin: true });
                await box.publish(version('a: number', 'b: number', '{ b: 1 }'));
                await box.publish(command('own', 'call("api", { a: 1 });'));
                await box.publish(version('a: string', 'b: number', '{ b: 1 }'));
                await box.publish(command('x', 'call("api", { a: "1" });').replace('x', 'x'), ANN);

                assert.match(
                    await send(version('a: number', 'b: number', '{ b: 1 }')),
                    /would break them/,
                );
                assert.match(
                    await send(version('a: string; c: string', 'b: number', '{ b: 1 }')),
                    /would break/,
                );
                assert.match(
                    await send(version('a: string', 'b?: number', '{ b: 1 }')),
                    /would break/,
                );
                assert.match(
                    await send(version('a: string', 'b: number | string', '{ b: 1 }')),
                    /would break/,
                );
                await box.publish(
                    version(
                        'a: string | number; c?: string',
                        'b: 1 | 2; d: string',
                        '{ b: 1, d: "x" }',
                    ),
                );
            }),
    ],
    [
        'budgets: the owner of the command pays, and one person cannot use all of it',
        () =>
            withSandbox(async (box) => {
                const { budgets } = box.pool.services;
                await box.publish(endpoint('inner', 'respond({ n: 1 });'), CAT);
                await box.publish(endpoint('outer', 'respond(call("inner", request));'), BOB);
                await box.publish(command('pay', 'call("outer", { n: 1 });\nreply("ok");'), ANN);
                budgets.setDefault('endpoints', 40);

                assert.deepStrictEqual(await box.use('!pay', DAN), ['reply:ok']);
                assert.strictEqual(budgets.usageOf(ANN).used.endpoints, 2);
                assert.deepStrictEqual(budgets.usageOf(ANN).top, [['pay', 2]]);
                for (const id of [BOB, CAT, DAN])
                    assert.strictEqual(budgets.usageOf(id).used.endpoints, 0);

                // 25% of 40 is 10, so five uses
                for (let i = 0; i < 4; i++)
                    assert.deepStrictEqual(await box.use('!pay', DAN), ['reply:ok']);
                assert.match((await box.use('!pay', DAN))[0], /your share.*<t:\d+:t>/);
                assert.deepStrictEqual(
                    await box.use('!pay', DAN),
                    [],
                    'Only one notice per minute',
                );
                assert.deepStrictEqual(await box.use('!pay', BOB), ['reply:ok']);
                for (let i = 0; i < 14; i++)
                    assert.deepStrictEqual(await box.use('!pay', ANN), ['reply:ok']);
                (box.pool as any).lastBudgetNotice.clear();
                assert.match(
                    (await box.use('!pay', CAT))[0],
                    /used up its owner's endpoint budget/,
                );
                assert.strictEqual(budgets.usageOf(ANN).used.endpoints, 40);

                // Survives a restart, but not midnight
                budgets.save();
                const again = new (budgets.constructor as any)(path.join(box.dir, 'config'));
                assert.strictEqual(again.usageOf(ANN).used.endpoints, 40);
                again.usage.day = '2020-01-01';
                assert.strictEqual(again.usageOf(ANN).used.endpoints, 0);
            }),
    ],
    [
        'budgets: long endpoints cost more, and stop when nothing is left',
        () =>
            withSandbox(async (box) => {
                const { budgets } = box.pool.services;
                const work = 'range(1, 1000).map((n) => n + request.n);';
                await box.publish(
                    `import { range } from "std/lists";\n${endpoint('long', `${work}\n${work}\nrespond({ n: 1 });`)}`,
                );
                await box.publish(command('l', 'reply(call("long", { n: 1 }).n);'), ANN);
                assert.deepStrictEqual(await box.use('!l', ANN), ['reply:1']);
                const cost = budgets.usageOf(ANN).used.endpoints;
                assert.ok(cost >= 3 && cost <= 11, `Cost ${cost}`);
                budgets.setDefault('endpoints', cost + 2);
                assert.match((await box.use('!l', ANN))[0], /used up its owner's endpoint budget/);
                assert.strictEqual(budgets.usageOf(ANN).used.endpoints, cost + 2);
                // `fallback` also covers this
                await box.publish(
                    command('l2', 'reply(call("long", { n: 1 }, { fallback: { n: -1 } }).n);'),
                    ANN,
                );
                assert.deepStrictEqual(await box.use('!l2', ANN), ['reply:-1']);
            }),
    ],
    [
        'budgets: runs at the same time cannot overspend, and roles count by ID',
        () =>
            withSandbox(async (box) => {
                const { budgets } = box.pool.services;
                budgets.setDefault('external', 10);
                const payer = { owner: ANN, user: ANN, command: 'x' };
                const results = await Promise.allSettled(
                    Array.from({ length: 30 }, () => budgets.reserve(payer, 'external', 1)),
                );
                assert.strictEqual(results.filter((r) => r.status === 'fulfilled').length, 10);

                const part = await budgets.reserve(
                    { ...payer, owner: BOB, user: BOB },
                    'external',
                    100,
                    1,
                );
                assert.strictEqual(part.amount, 10);
                part.settle(3);
                assert.strictEqual(budgets.usageOf(BOB).used.external, 3);

                const asked: string[] = [];
                budgets.findRoles = async (guild, user) => {
                    asked.push(`${guild}:${user}`);
                    if (user === DAN) throw new Error('Not a member');
                    return user === CAT ? ['r1', 'r2'] : ['vip'];
                };
                budgets.setRole('r1', 'g1', 'external', 50);
                budgets.setRole('r2', 'g1', 'external', 80);
                budgets.setRole('r2', 'g1', 'database', 0);
                assert.deepStrictEqual(await budgets.limits(CAT), {
                    endpoints: 100,
                    external: 80,
                    database: 0,
                });
                assert.strictEqual((await budgets.limits(ANN)).external, 10);
                assert.strictEqual((await budgets.limits(DAN)).external, 10);
                await budgets.limits(CAT);
                assert.strictEqual(
                    asked.filter((a) => a === `g1:${CAT}`).length,
                    1,
                    'Roles are remembered',
                );
                await assert.rejects(
                    budgets.reserve({ owner: CAT, user: CAT, command: 'x' }, 'database', 5, 1),
                    /cannot use the database budget/,
                );

                // Storage quotas: a role of another server with the same name gives nothing
                box.config.setRoleQuota('12345', 100);
                box.config.setRoleQuota('vip', 100);
                const quotas = (box.sessions as any).quotaManager;
                const member = (id: string, name: string) => ({
                    roles: { cache: new Map([[id, { id, name }]]) },
                });
                const mb = (m: any) => quotas.getUserMaxStorageBytes(m) / 1024 / 1024;
                assert.strictEqual(mb(member('999', 'vip')), 5);
                assert.strictEqual(mb(member('999', '12345')), 5);
                assert.strictEqual(mb(member('12345', 'x')), 105);
            }),
    ],
    [
        'external endpoints: fixed address, checked and cached answers',
        () => {
            const player = {
                username: 'a',
                elo: 1300,
                peakElo: 1400,
                gamesPlayed: 3,
                wins: 1,
                losses: 1,
                draws: 1,
                secret: 'token',
            };
            const { calls, options } = api((url) => {
                if (url.pathname.endsWith('/nobody/stats'))
                    return new Response('{}', { status: 404 });
                if (url.pathname.endsWith('/wrong/stats')) return Response.json({ elo: 'many' });
                if (url.pathname.endsWith('/huge/stats'))
                    return new Response('x'.repeat(300 * 1024));
                if (url.pathname.endsWith('/down/stats'))
                    throw new Error('connect https://api.example key=SECRET');
                return Response.json(
                    url.pathname.endsWith('leaderboard') ? { players: [player] } : player,
                );
            });
            return withSandbox(async (box) => {
                const { budgets } = box.pool.services;
                const stats = (name: string) =>
                    `const r: any = call("ext/chess-stats", { username: ${JSON.stringify(name)} });\nreply(r.elo, r.secret ?? "hidden");`;
                const run = async (code: string) => {
                    await box.publish(command('api', code));
                    return (await box.use('!api'))[0];
                };
                assert.strictEqual(
                    await run(stats('a b/c'.replace('/', '&'))),
                    'reply:1300\nhidden',
                );
                assert.strictEqual(
                    calls[0].href,
                    'https://api.example/v1/games/chess/players/a%20b%26c/stats',
                );
                assert.strictEqual(await run(stats('a b&c')), 'reply:1300\nhidden');
                assert.strictEqual(calls.length, 1, 'The second answer came from the cache');
                assert.strictEqual(budgets.usageOf('900').used.external, 1);

                for (const name of ['..', '.', '', 'a/b', '../../bot/auth', 'x'.repeat(33)]) {
                    assert.match(
                        await run(stats(name)),
                        /not a valid username|Invalid request/,
                        name,
                    );
                }
                assert.strictEqual(calls.length, 1, 'None of these were sent');
                assert.match(await run(stats('nobody')), /Nothing was found/);
                assert.match(
                    await run(stats('wrong')),
                    /answer of "ext\/chess-stats" is not valid/,
                );
                assert.match(await run(stats('huge')), /too large/);
                const down = await run(stats('down'));
                assert.match(down, /did not answer/);
                assert.ok(!/SECRET|https/.test(down));

                assert.strictEqual(
                    await run(
                        'const l = call("ext/chess-leaderboard", { limit: 3, speed: "blitz" });\nreply(l.players.map((p) => `${p.username} ${p.elo}`).join());',
                    ),
                    'reply:a 1300',
                );
                assert.strictEqual(calls.at(-1)!.search, '?speed=blitz&limit=3');

                budgets.setExternalEnabled('ext/chess-stats', false);
                assert.match(await run(stats('a')), /turned off/);
                budgets.setExternalEnabled('ext/chess-stats', true);
                budgets.setDefault('external', 0);
                assert.match(await run(stats('new')), /cannot use the external API budget/);

                const send = (name: string) =>
                    box.register(`<@${BOT}>\n${fenced(endpoint(name, 'respond({ n: 1 });'))}`, {
                        userId: '900',
                        admin: true,
                    });
                assert.match(await send('ext/chess-stats'), /cannot contain/);
            }, options);
        },
    ],
    [
        'external endpoints: options of the request and the limit for the whole bot',
        async () => {
            const inits: any[] = [];
            const { options } = api((_, init) => {
                inits.push(init);
                return Response.json({
                    elo: 1,
                    peakElo: 1,
                    gamesPlayed: 1,
                    wins: 1,
                    losses: 1,
                    draws: 1,
                });
            });
            const [stats] = options.external;
            const ask = (username: string) =>
                stats.call(fromJson({ username }), async () => undefined);
            await ask('a');
            assert.strictEqual(inits[0].redirect, 'error');
            assert.ok(inits[0].signal instanceof AbortSignal);
            assert.deepStrictEqual(Object.keys(inits[0].headers), ['Accept']);
            for (let i = 1; i < 20; i++) await ask(`p${i}`);
            await assert.rejects(ask('one-more'), /used too much right now/);
            await ask('a');
            await assert.rejects(
                new ExternalEndpoint({
                    ...externalDefinitions[0],
                    baseUrl: () => 'http://api.example',
                }).call(fromJson({ username: 'a' }), async () => undefined),
                /did not answer/,
            );
        },
    ],
];

// -------------------------------------------------------------
// Databases
// -------------------------------------------------------------

const GAMES = ', database: "games"';

const databaseCases: Array<[string, () => void | Promise<void>]> = [
    [
        'databases: every query method',
        () =>
            withSandbox(async (box) => {
                giveDatabase(box);
                box.pool.services.budgets.setDefault('database', 100000);
                const run = async (code: string) => {
                    await box.publish(command('q', `${SCORES}\n${code}`, GAMES));
                    return (await box.use('!q')).join('\n').replace(/^reply:/, '');
                };
                assert.strictEqual(
                    await run(
                        `reply(scores.insert({ id: "1", points: 5 }), scores.insert({ id: "1", points: 9 }), scores.get("1")?.points, scores.get("2")?.points ?? "none");`,
                    ),
                    'true\nfalse\n5\nnone',
                );
                assert.strictEqual(
                    await run(
                        `scores.save({ id: "1", points: 6, title: "x" });\nscores.save({ id: "2", points: 7 });\nscores.save({ id: "1", points: 6 });\nreply(scores.get("1")?.title ?? "gone", scores.count());`,
                    ),
                    'gone\n2',
                );
                assert.strictEqual(
                    await run(
                        `reply(scores.update("2", { title: "T'; DROP TABLE scores; --" }), scores.update("9", { points: 1 }), scores.get("2")?.title);`,
                    ),
                    "true\nfalse\nT'; DROP TABLE scores; --",
                );
                assert.strictEqual(
                    await run(
                        `reply(scores.add("3", { points: 10 }), scores.add("3", { points: -4 }, { min: 0 }), scores.add("3", { points: -7 }, { min: 0 }), scores.add("4", { points: -1 }, { min: 0 }), scores.add("3", { points: 1 }, { max: 6 }), scores.get("3")?.points, scores.count());`,
                    ),
                    'true\ntrue\nfalse\nfalse\nfalse\n6\n3',
                );
                const list = (query: string) =>
                    run(`reply(scores.find(${query}).map((r) => r.id).join());`);
                assert.strictEqual(
                    await list('{ orderBy: "points", descending: true, limit: 1 }'),
                    '2',
                );
                assert.strictEqual(
                    await list('{ where: { points: { atLeast: 6, below: 7 } }, orderBy: "id" }'),
                    '1,3',
                );
                assert.strictEqual(await list('{ where: { points: { above: 6 } } }'), '2');
                assert.strictEqual(
                    await list('{ where: { points: { atMost: 6 }, id: { in: ["3", "2"] } } }'),
                    '3',
                );
                assert.strictEqual(await list('{ where: { title: { startsWith: "T\'" } } }'), '2');
                assert.strictEqual(await list('{ where: { title: { startsWith: "%" } } }'), '');
                assert.strictEqual(
                    await list('{ orderBy: "title" }'),
                    '2,1,3',
                    'Missing values come last',
                );
                assert.strictEqual(
                    await run(
                        `reply(scores.count({ points: 6 }), scores.delete("1"), scores.delete("1"), scores.deleteWhere({ points: { above: 6 } }), scores.count());`,
                    ),
                    '2\ntrue\nfalse\n1\n1',
                );

                const errors: Array<[string, RegExp]> = [
                    ['const x: any = undefined;\nscores.deleteWhere({ id: x });', /missing value/],
                    ['const x: any = {};\nscores.deleteWhere(x);', /at least one condition/],
                    ['scores.deleteWhere({ points: {} });', /is empty/],
                    [
                        'const x: any = undefined;\nscores.deleteWhere({ points: { above: x } });',
                        /missing/,
                    ],
                    [
                        'const x: any = undefined;\nscores.find({ where: x });',
                        /conditions in braces/,
                    ],
                    [
                        'const x: any = { "1=1; --": 1 };\nscores.find({ where: x });',
                        /no column "1=1; --"/,
                    ],
                    [
                        'const x: any = "points; DROP TABLE x";\nscores.find({ orderBy: x });',
                        /no column/,
                    ],
                    [
                        'const x: any = { points: { "= 1 OR 1": 1 } };\nscores.count(x);',
                        /not a condition/,
                    ],
                    ['scores.find({ limit: 101 });', /1 to 100/],
                    ['scores.save({ id: "abc", points: 1 });', /ID of a user/],
                    ['scores.save({ id: "1", points: 1 / 0 });', /not a real number/],
                    [
                        'const x: any = "5";\nscores.save({ id: "1", points: x });',
                        /must be a number/,
                    ],
                    [
                        'const x: any = { id: "1", points: 1, extra: 1 };\nscores.save(x);',
                        /no column "extra"/,
                    ],
                    ['scores.update("3", { id: "4" });', /cannot be changed/],
                    ['scores.count();\n'.repeat(21), /at most 20 times/],
                ];
                for (const [code, message] of errors) assert.match(await run(code), message, code);
                assert.strictEqual(await run('reply(scores.count());'), '1', 'Nothing was lost');
            }),
    ],
    [
        'databases: approval creates tables, and only members have them',
        () =>
            withSandbox(async (box) => {
                const { services } = box.pool;
                const { databases } = services;
                const send = (source: string, userId: string, admin = true) =>
                    box.register(`<@${BOT}>\n${fenced(source)}`, { userId, admin });
                const save = command(
                    's',
                    `${SCORES}\nscores.add(caller.id, { points: 1 });\nreply(scores.count());`,
                    GAMES,
                );
                assert.match(await send(save, ANN), /no database "games"/);
                giveDatabase(box, ANN, { tablesPerMember: 2 });
                assert.match(await send(save, BOB), /not a member/);

                // Nothing is created before the review
                assert.match(await send(save, ANN, false), /⏳/);
                assert.strictEqual(databases.list()[0].tables.length, 0);
                const pending = box.storage.getCommand('s')!;
                assert.strictEqual(pending.metadata.enabled, false);
                assert.match(
                    services.describeNeeds(pending),
                    /Database: `games`, tables: `scores`/,
                );
                assert.strictEqual(await services.approve(pending), undefined);
                assert.strictEqual(databases.list()[0].tables.length, 1);
                await box.publish(save, ANN);
                assert.deepStrictEqual(await box.use('!s', DAN), ['reply:1']);

                // A table with the same name of someone else is another table
                assert.strictEqual(databases.addMember(databases.find('games')!, BOB), undefined);
                await box.publish(save.replace(/"s"/, '"s2"').replace('"!s"', '"!s2"'), BOB);
                await box.use('!s', CAT);
                assert.deepStrictEqual(await box.use('!s2', CAT), ['reply:1']);
                assert.deepStrictEqual(await box.use('!s', DAN), ['reply:2']);

                // Coauthors and admins cannot reach the tables or the budget of the author
                const plain = command('p', 'say("x");', `, coauthors: ["${BOB}"]`);
                await box.publish(plain, ANN);
                const spy = command(
                    'p',
                    `${SCORES}\nsay(scores.count());`,
                    `, coauthors: ["${BOB}"]${GAMES}`,
                );
                assert.match(await send(spy, BOB, false), /Only the author/);
                assert.match(await send(spy, CAT, true), /Only the author/);
                assert.match(await send(spy, ANN), /✅/);

                // Limits and changes
                const other = (n: number) =>
                    command(
                        `t${n}`,
                        `const t = table("t${n}", { id: "user" }, { key: "id" });`,
                        GAMES,
                    );
                await box.publish(other(1), ANN);
                assert.match(await send(other(2), ANN), /at most 2 tables/);
                const changed = (columns: string) =>
                    command(
                        'c',
                        `const t = table("scores", ${columns}, { key: "id" });\nreply(t.count());`,
                        GAMES,
                    );
                assert.match(
                    await send(changed('{ id: "user", points: "text" }'), ANN),
                    /column points: "number"/,
                );
                assert.match(await send(changed('{ id: "user" }'), ANN), /has the column points/);
                assert.match(
                    await send(changed('{ id: "user", points: "number", x: "text" }'), ANN),
                    /must be optional/,
                );
                assert.match(
                    await send(changed('{ id: "user", points: "number", pOints: "text?" }'), ANN),
                    /same column twice/,
                );
                await box.publish(
                    changed('{ id: "user", points: "number", extra: "boolean?" }'),
                    ANN,
                );
                assert.deepStrictEqual(await box.use('!c', DAN), ['reply:2']);
                assert.deepStrictEqual(
                    await box.use('!s', DAN),
                    ['reply:2'],
                    'The older definition still works',
                );

                // Losing access, and removing a table
                const db = databases.find('games')!;
                databases.removeMember(db, BOB);
                assert.match((await box.use('!s2', BOB))[0], /no longer a member/);
                await databases.dropTable(
                    db,
                    db.tables.find((t) => t.owner === ANN && t.name === 'scores')!,
                );
                assert.match((await box.use('!s', ANN))[0], /removed or changed/);
                await databases.deleteDatabase(db);
                assert.match((await box.use('!s', ANN))[0], /no longer exists/);
                assert.deepStrictEqual(fs.readdirSync(path.join(box.dir, 'databases')), [
                    'databases.json',
                ]);
            }),
    ],
    [
        'databases: size, rows, budget and slow queries',
        () =>
            withSandbox(async (box) => {
                const { databases, budgets } = box.pool.services;
                giveDatabase(box, '900', { rowsPerTable: 1500, maxMb: 1 });
                budgets.setDefault('database', 1000000);
                await box.publish(
                    command('n', `${SCORES}\nreply(scores.count({ title: "x" }));`, GAMES),
                );
                const [db] = databases.list();
                const file = path.join(box.dir, 'databases', `${db.id}.db`);
                const { DatabaseSync } = require('node:sqlite');
                const fill = (rows: number, text: string) => {
                    const direct = new DatabaseSync(file);
                    direct.exec('DELETE FROM "900.scores"');
                    direct
                        .prepare(
                            'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) INSERT INTO "900.scores" (id, points, title) SELECT i, i, ? FROM n',
                        )
                        .run(rows, text);
                    // The plans that the costs rely on
                    const plan = (sql: string) =>
                        direct
                            .prepare(`EXPLAIN QUERY PLAN SELECT * FROM "900.scores" ${sql}`)
                            .all()
                            .map((r: any) => r.detail)
                            .join();
                    assert.match(
                        plan('ORDER BY "points" DESC LIMIT 5'),
                        /^SCAN 900.scores USING INDEX 900.scores.points$/,
                    );
                    assert.match(
                        plan('WHERE "points" > 1 ORDER BY "points" LIMIT 5'),
                        /^SEARCH .*USING INDEX 900.scores.points/,
                    );
                    assert.match(plan('WHERE "id" = 1'), /^SEARCH .*PRIMARY KEY/);
                    direct.close();
                };
                const used = () => budgets.usageOf('900').used.database;
                const cost = async (code: string) => {
                    await box.publish(command('n', `${SCORES}\n${code}`, GAMES));
                    const before = used();
                    const [answer] = await box.use('!n');
                    return [used() - before, answer] as const;
                };

                fill(1500, 'x');
                assert.deepStrictEqual(await cost('reply(scores.count({ title: "y" }));'), [
                    16,
                    'reply:0',
                ]);
                assert.deepStrictEqual(
                    await cost('reply(scores.find({ orderBy: "points", limit: 5 }).length);'),
                    [1, 'reply:5'],
                );
                assert.deepStrictEqual(
                    await cost('reply(scores.find({ orderBy: "title", limit: 5 }).length);'),
                    [16, 'reply:5'],
                );
                assert.deepStrictEqual(await cost('reply(scores.get("7")?.points);'), [
                    1,
                    'reply:7',
                ]);
                assert.match(
                    (await cost('scores.insert({ id: "5000", points: 1 });'))[1],
                    /is full/,
                );
                assert.strictEqual(
                    (await cost('scores.save({ id: "7", points: 1 });'))[1],
                    undefined,
                );
                assert.match(
                    (
                        await cost(
                            'reply(scores.deleteWhere({ points: { above: 0 } }), scores.count());',
                        )
                    )[1],
                    /^reply:1000\n500$/,
                );

                // A query that the budget cannot pay for does not run
                budgets.setDefault('database', used() + 6);
                assert.match((await cost('reply(scores.count({ title: "y" }));'))[1], /^reply:0$/);
                fill(1500, 'x');
                budgets.setDefault('database', used() + 5);
                assert.match(
                    (await cost('reply(scores.count({ title: "y" }));'))[1],
                    /has to look at all 1500 rows/,
                );
                budgets.setDefault('database', 1000000);

                // The file cannot grow above its size
                fill(10, 'y'.repeat(2000));
                await box.publish(
                    `import { repeat } from "std/text";\ncommand({ name: "grow", trigger: /^!grow (\\d+)$/${GAMES} });\n${SCORES}\nscores.save({ id: match[1], points: 1, title: repeat("z", 2000) });`,
                );
                let full = '';
                for (let i = 1; i < 700 && !full; i++)
                    full = (await box.use(`!grow ${i}`))[0] ?? '';
                assert.match(full, /The database is full/);
                assert.ok(fs.statSync(file).size <= 1024 * 1024);

                // A query that takes too long is stopped, and the next one works
                const { client } = databases as any;
                await client.exclusive(async () => {
                    await client.send({ op: 'ping' });
                    const { child } = client;
                    process.kill(child.pid, 'SIGSTOP');
                    await assert.rejects(client.send({ op: 'ping' }), /took too long/);
                    await until(() => child.signalCode === 'SIGKILL');
                });
                assert.strictEqual((await cost('reply(scores.count() > 0);'))[1], 'reply:true');

                const jobs = Array.from({ length: 60 }, () => client.exclusive(async () => 1));
                const refused = (await Promise.allSettled(jobs)).filter(
                    (j) => j.status === 'rejected',
                );
                assert.strictEqual(refused.length, 10);
            }),
    ],
    [
        'databases: requests, a separate process, backups and deleting a person',
        () =>
            withSandbox(async (box) => {
                const { databases, budgets } = box.pool.services;
                for (const name of ['../x', 'a b', 'X/', 'a', '1a', 'x'.repeat(40)]) {
                    assert.match(databases.request(ANN, name, 'r') ?? '', /Names have/, name);
                }
                giveDatabase(box);
                assert.match(databases.request(ANN, 'games', 'r')!, /already taken/);
                assert.strictEqual(databases.request(ANN, 'mine', 'r'), undefined);
                assert.match(databases.request(BOB, 'mine', 'r')!, /already taken/);
                assert.match(databases.request(ANN, 'two', 'r')!, /open request/);
                assert.strictEqual(databases.decline('mine')?.user, ANN);
                assert.strictEqual(databases.accept('mine'), undefined);

                await box.publish(
                    command(
                        'v',
                        `${SCORES}\nscores.save({ id: caller.id, points: 1 });\nmyStore.x = 1;\nreply(scores.count());`,
                        GAMES,
                    ),
                );
                await box.use('!v', ANN);
                await box.use('!v', BOB);

                // The process has no secrets and no other files
                const { client } = databases as any;
                const { child } = client;
                const environment = fs.readFileSync(`/proc/${child.pid}/environ`, 'utf-8');
                assert.ok(!/TOKEN|KEY|PATH=/.test(environment), environment);
                const outside = path.join(box.dir, 'outside.db');
                await assert.rejects(
                    client.exclusive(() =>
                        client.send({
                            op: 'backup',
                            file: `${databases.list()[0].id}.db`,
                            maxBytes: 1e6,
                            target: '/proc/nope/x',
                        }),
                    ),
                    /unexpected error/,
                );
                assert.ok(!fs.existsSync(outside));

                await databases.backup('2026-01-01');
                const dir = path.join(box.dir, 'databases/backups');
                assert.strictEqual(fs.readdirSync(dir).length, 1);
                await databases.backup('2026-01-02');
                assert.strictEqual(fs.readdirSync(dir).length, 1, 'Nothing has changed since');
                await new Promise((r) => setTimeout(r, 20));
                await box.use('!v', CAT);
                await databases.backup('2026-01-20');
                assert.deepStrictEqual(
                    fs.readdirSync(dir).map((f) => f.split('.')[1]),
                    ['2026-01-20'],
                );

                assert.strictEqual(await databases.forget(ANN), 1);
                assert.strictEqual(box.storage.forgetUser(ANN), 1);
                assert.deepStrictEqual(Object.keys(box.storage.loadPersistence('v').users).sort(), [
                    BOB,
                    CAT,
                ]);
                assert.strictEqual(budgets.usageOf('900').used.endpoints, 0);

                // An unreadable list must not be replaced by an empty one
                const list = path.join(box.dir, 'databases/databases.json');
                fs.writeFileSync(list, '{ broken');
                const broken = new (databases.constructor as any)(
                    path.join(box.dir, 'databases'),
                    budgets,
                );
                assert.throws(() => broken.request(DAN, 'new-one', 'r'), /cannot be read/);
                assert.strictEqual(fs.readFileSync(list, 'utf-8'), '{ broken');
            }),
    ],
];

// -------------------------------------------------------------
// Slash commands
// -------------------------------------------------------------

const OWNER = '999';

/** Registers the slash commands, and returns a function that uses them and gives the answer. */
function slashCommands(box: Sandbox, messages: string[] = []) {
    registerExtensionCommands({
        services: box.pool.services,
        storage: box.storage,
        isBotOwner: (id) => id === OWNER,
        isRestricted: (id) => id === DAN,
        botOwnerId: () => OWNER,
        notify: async (id, text) => void messages.push(`${id}: ${text}`),
    });
    const [budget, userdb] = ['usercmd_budget', 'userdb'].map((n) => commandRegistry.get(n)!);
    return async (user: string, command: string, values: Record<string, any>, admin = false) => {
        const get = (name: string) => values[name] ?? null;
        const answers: any[] = [];
        const interaction: any = {
            user: { id: user },
            guildId: 'g1',
            guild: null,
            memberPermissions: { has: () => admin },
            options: {
                getString: get,
                getInteger: get,
                getBoolean: get,
                getRole: (n: string) => get(n) && { id: get(n) },
                getUser: (n: string) => get(n) && { id: get(n), bot: get(n) === BOT },
            },
            deferReply: async () => void (interaction.deferred = true),
            reply: async (payload: any) => void answers.push(payload),
            editReply: async (payload: any) => void answers.push(payload),
        };
        await (command === 'userdb' ? userdb : budget).handler(interaction);
        assert.strictEqual(answers.length, 1);
        assert.strictEqual(answers[0].ephemeral, true);
        assert.deepStrictEqual(answers[0].allowedMentions, { parse: [] });
        return answers[0].content as string;
    };
}

// They share one command registry, so they are parts of one test
const adminCases: Array<[string, () => void | Promise<void>]> = [
    [
        'slash commands: definitions, permissions and effects',
        () =>
            withSandbox(async (box) => {
                const { budgets, databases } = box.pool.services;
                const messages: string[] = [];
                const use = slashCommands(box, messages);
                for (const name of ['usercmd_budget', 'userdb']) {
                    const { description, options } = commandRegistry.get(name)! as any;
                    assert.ok(options.length <= 25);
                    const optional = options.findIndex((o: any) => !o.required);
                    assert.ok(options.slice(optional).every((o: any) => !o.required));
                    for (const text of [description, ...options.map((o: any) => o.description)]) {
                        assert.ok(text.length >= 1 && text.length <= 100, text);
                    }
                }

                // Budgets
                const b = 'usercmd_budget';
                const set = { action: 'set', budget: 'external', amount: 7 };
                assert.match(await use(ANN, b, { action: 'view' }), /Admin permissions/);
                assert.match(await use(ANN, b, set), /Admin permissions/);
                assert.match(await use(ANN, b, set, true), /Only the bot owner/);
                assert.match(await use(OWNER, b, { action: 'set' }), /Usage/);
                assert.match(await use(OWNER, b, set), /Everyone: 7 external/);
                await use(OWNER, b, { ...set, amount: 9, role: 'r1' });
                await use(OWNER, b, { ...set, amount: 8, role: 'g1' });
                assert.deepStrictEqual(budgets.getConfig().roles, {
                    r1: { guildId: 'g1', external: 9 },
                });
                await use(OWNER, b, {
                    action: 'external',
                    name: 'ext/chess-stats',
                    enabled: false,
                });
                const view = await use(ANN, b, { action: 'view' }, true);
                assert.match(view, /Everyone: endpoints 100, external 8, database 300/);
                assert.match(view, /<@&r1>: external 9/);
                assert.match(view, /`ext\/chess-stats`: ❌ off/);
                assert.match(await use(ANN, b, { action: 'view', user: ANN }, true), /0 of 8 used/);
                assert.match(
                    await use(OWNER, b, { action: 'remove_role', role: 'r1' }),
                    /no longer/,
                );
                assert.match(
                    await use(OWNER, b, { action: 'remove_role', role: 'r1' }),
                    /no budget/,
                );

                // Databases
                const db = (user: string, action: string, more = {}, admin = false) =>
                    use(user, 'userdb', { action, name: 'games', ...more }, admin);
                assert.match(await db(DAN, 'request', { reason: 'x' }), /restricted/);
                assert.match(await db(ANN, 'request'), /Usage/);
                assert.match(await db(ANN, 'request', { reason: 'My game' }), /✅/);
                assert.match(
                    messages[0],
                    /^999: <@111> asks for the database \*\*games\*\*: My game/,
                );
                for (const action of [
                    'accept',
                    'decline',
                    'limits',
                    'forget_user',
                    'delete_database',
                ]) {
                    const more = { user: ANN, confirm: true };
                    assert.match(await db(ANN, action, more, true), /Only the bot owner/, action);
                }
                assert.match(await db(BOB, 'list'), /You have no databases/);
                assert.match(
                    await db(OWNER, 'accept', { size_mb: 5, tables: 2 }),
                    /5 MB, 2 tables/,
                );
                assert.match(messages[1], /^111: ✅ Your database/);
                assert.match(
                    await db(BOB, 'add_member', { user: BOB }),
                    /no database with this name/,
                );
                assert.match(await db(ANN, 'add_member', { user: BOT }), /Bots/);
                assert.match(await db(ANN, 'add_member', { user: BOB }), /✅/);
                assert.match(await db(BOB, 'add_member', { user: CAT }), /Only the manager/);
                assert.match(await db(BOB, 'remove_member', { user: ANN }), /Only the manager/);
                assert.match(await db(BOB, 'list'), /managed by <@111>/);

                const save = command(
                    's',
                    `${SCORES}\nscores.save({ id: caller.id, points: 1 });`,
                    GAMES,
                );
                await box.publish(save, ANN);
                await box.use('!s', CAT);
                const table = { table: 'scores', confirm: true };
                assert.match(
                    await db(BOB, 'drop_table', { ...table, user: ANN }),
                    /<@222> has no table/,
                );
                assert.match(
                    await db(ANN, 'drop_table', { table: 'scores' }),
                    /its 1 rows.*confirm/,
                );
                assert.match(await db(OWNER, 'forget_user', { user: CAT }), /confirm:True/);
                assert.match(
                    await db(OWNER, 'forget_user', { user: CAT, confirm: true }),
                    /Deleted 1 rows/,
                );
                assert.match(await db(ANN, 'drop_table', { table: 'scores' }), /its 0 rows/);
                assert.match(await db(ANN, 'drop_table', table), /✅/);
                assert.match(await db(BOB, 'remove_member', { user: BOB }), /✅/);
                assert.match(
                    await db(OWNER, 'limits', { rows: 200 }),
                    /5 MB, 2 tables per member, 200/,
                );
                assert.match(await db(OWNER, 'delete_database'), /confirm:True/);
                assert.match(await db(OWNER, 'delete_database', { confirm: true }), /✅/);
                assert.deepStrictEqual(databases.list(), []);

                await use(CAT, 'userdb', { action: 'request', name: 'other', reason: 'x' });
                assert.match(
                    await use(OWNER, 'userdb', { action: 'decline', name: 'other', reason: 'No' }),
                    /✅/,
                );
                assert.match(messages.at(-1)!, /^333: .*declined\. Reason: No/);
            }),
    ],
];

const GROUPS: Record<string, Array<[string, () => void | Promise<void>]>> = {
    syntax: syntaxCases,
    chat: chatCases,
    modules: moduleCases,
    endpoints: endpointCases,
    databases: databaseCases,
    admin: adminCases,
};

async function runTests() {
    console.log('--- Starting User Command Extension Tests ---');
    const only =
        process.argv[2] && GROUPS[process.argv[2]] ? [process.argv[2]] : Object.keys(GROUPS);
    try {
        for (const group of only) await together(GROUPS[group]);
    } finally {
        compilerClient.close();
    }
    console.log('--- User Command Extension Tests Passed ---');
}

runTests().catch((err) => {
    console.error('Test failed:', err);
    process.exit(1);
});
