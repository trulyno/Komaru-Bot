import assert from 'node:assert';
import fs from 'node:fs';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { buildTypedCommand, editTypedCommand } from '../src/userCommands/typed/commandFile';
import { compile } from '../src/userCommands/typed/compiler';
import { compilerClient } from '../src/userCommands/typed/compilerClient';
import { DECLARATIONS } from '../src/userCommands/typed/declarations';
import { LIMITS } from '../src/userCommands/typed/program';
import { parseQuickCommand, setQuickTrigger } from '../src/userCommands/typed/source';
import { runTestCase } from './testHarness';
import {
    body,
    BOT,
    compiled,
    FENCE,
    fenced,
    FILES,
    problems,
    until,
    withSandbox,
} from './typedSandbox';

async function withLimit(
    name: 'compileMs' | 'runMs',
    value: number,
    fn: () => Promise<void>,
): Promise<void> {
    const limits = LIMITS as unknown as Record<string, number>;
    const before = limits[name];
    limits[name] = value;
    try {
        await fn();
    } finally {
        limits[name] = before;
    }
}

async function runTests() {
    console.log('--- Starting Typed User Command Tests ---');

    await runTestCase('spec: declarations match and every example compiles', () => {
        const spec = fs.readFileSync(
            path.resolve(__dirname, '../docs/user_command_typed_syntax-spec.md'),
            'utf-8',
        );
        const blocks = [...spec.matchAll(/^```ts ?(\w*)\n([\s\S]*?)^```$/gm)];
        const byKind = (kind: string) => blocks.filter((b) => b[1] === kind).map((b) => b[2]);

        assert.strictEqual(byKind('declarations')[0], DECLARATIONS);
        assert.ok(byKind('').length >= 15);
        for (const code of byKind('')) {
            compiled(code.includes('command({') ? code : body(code));
        }

        const marked = byKind('error')[0].split('\n');
        const expected = marked.flatMap((l, i) => (l.includes('//') ? [i + 2] : []));
        assert.deepStrictEqual(
            problems(body(marked.join('\n'))).map((e) => e.line),
            expected,
        );
    });

    await runTestCase('settings are read from the command call', () => {
        const { settings } = compiled(`// a comment first
command({
    name: "Vip", description: "d", category: "Fun", trigger: /^!vip (\\w+)$/s, onlyMe: true,
    aliases: ["!a", /^!b$/], coauthors: ["<@123>"], cooldown: 10,
    roles: ["vip", "<@&5>"], channels: ["<#6>"], enabled: false,
});`);
        assert.deepStrictEqual(settings, {
            trigger: { type: 'regex', value: '^!vip (\\w+)$', flags: 's', scope: 'author' },
            name: 'Vip',
            description: 'd',
            category: 'Fun',
            aliases: ['!a'],
            regexAliases: [{ type: undefined, value: '^!b$' }].map(({ value }) => ({ value })),
            coauthors: ['123'],
            cooldown: 10,
            roles: ['vip', '5'],
            channels: ['6'],
            enabled: false,
        });

        const bad: Array<[string, RegExp]> = [
            ['command({ name: "x" });', /trigger/],
            ['command({ trigger: "" });', /empty/],
            ['command({ trigger: "x", cooldown: 2 });', /at least 3/],
            ['command({ trigger: "x", cooldwon: 5 });', /cooldown/],
            ['command({ trigger: "x", cooldown: "5" });', /number/],
            ['command({ trigger: "x", name: "../../oops" });', /cannot/],
            ['command({ trigger: "x", name: "a/b" });', /cannot contain/],
            ['command({ trigger: "x", coauthors: ["bob"] });', /user IDs/],
            ['command({ trigger: `a${1}` });', /plain values/],
            ['command({ trigger: /a/g });', /flags/],
            ['command({ trigger: /(/ });', /./],
            ['reply("x");', /start with command/],
            ['command({ trigger: "x" });\ncommand({ trigger: "y" });', /once/],
        ];
        for (const [source, pattern] of bad) {
            assert.match(problems(source)[0].message, pattern, source);
        }
    });

    await runTestCase('mistakes are reported with the line and a hint', () => {
        const cases: Array<[string, RegExp, RegExp?]> = [
            ['rpely("x");', /Did you mean 'reply'/],
            ['const n: number = ask("x");', /not assignable/, /Number\(ask/],
            ['if (ask("x") > 5) say("y");', /cannot be applied/, /Number\(/],
            ['reply(“hi”);', /Invalid character/, /straight quotes/],
            ['you reply "Hello"', /./, /old syntax.*reply\("\.\.\."\)/],
            ['ponder {input is "x"} {', /./, /old syntax.*if/],
            ['for (const a of ["x"]) say(a);', /Loops/, /map/],
            ['while (true) {}', /Loops/],
            ['function f() {}', /Functions/],
            ['import x from "fs";', /Imports/],
            ['const a = await ask("x");', /await/, /wait by themselves/],
            ['if (input == "x") say("y");', /===/],
            ['process.exit();', /^Cannot find name 'process'\.$/],
            ['say(file(3));', /no attached file number 3/, /1 = cat\.png/],
            ['say(file("x.png"));', /no attached file named/],
            ['const user = "x";', /built in/],
            ['var x = 1;', /const and let/],
            ['const x = 1;\nx = 2;', /constant/],
        ];
        for (const [code, message, hint] of cases) {
            const [first] = problems(body(code));
            assert.match(first.message, message, code);
            if (hint) assert.match(first.hint ?? '', hint, code);
            assert.strictEqual(first.line, code.includes('\n') ? 3 : 2, code);
        }
    });

    await runTestCase('syntax outside the allowed list is rejected', () => {
        const rejected = [
            'reply("a".constructor);',
            'reply("a".constructor("x"));',
            'const f: any = {}; f.__proto__.x = 1;',
            'const o = { __proto__: 1, ...{} };',
            'eval("1");',
            'globalThis.process;',
            'new Function("x")();',
            'const { a } = { a: 1 };',
            'const [a] = ["x"];',
            'const f = (x: string) => x;',
            '["a"].map((w) => { say(w); });',
            '["a"].map((w) => say(w));',
            '["a"].map((w) => ask(w));',
            '["a"].map((input) => input);',
            '["a"].map(String);',
            'const x = store;',
            'store[input] = 1;',
            'store.__proto__ = 1;',
            'let a = 1; reply(a = 2);',
            'let a = 1; reply(a++);',
            'reply(typeof input);',
            'reply(1 & 2);',
            'reply(1, (2, 3));',
            'reply(null);',
            'reply(match[1]!);',
            'reply(<string>input);',
            'reply(choice<string>(["a"]));',
            'type T<A> = A;',
            'type T = keyof Store;',
            'type T = { a: 1 } & { b: 2 };',
            'type T = "a" extends "b" ? 1 : 2;',
            'type T = `a${string}`;',
            'type T = { [K in "a"]: 1 };',
            'type T = ReturnType<any>;',
            'type T = Array<string>;',
            'type T = Array;',
            'interface A extends Store {}',
            'interface String { evil(): string }',
            'enum E { A }',
            'declare const x: string;',
            'export const x = 1;',
            'namespace N {}',
            '// @ts-ignore\nconst n: number = "x";',
            '// @ts-nocheck\nconst n: number = "x";',
            `reply(${'('.repeat(300)}1${')'.repeat(300)});`,
            `reply(${'!'.repeat(100000)}true);`,
        ];
        for (const code of rejected) problems(body(code));
        problems('/// <reference path="/etc/passwd" />\ncommand({ trigger: "x" });\nrpely("x");');
    });

    await runTestCase('messages, files, values and mentions', () =>
        withSandbox(async (box) => {
            assert.deepStrictEqual(
                await box.run(
                    'say("a"); reply("b", 1, true); whisper("c"); say(file(1)); reply("x", file("dog.png"), file(1));',
                ),
                [
                    'say:a',
                    'reply:b\n1\ntrue',
                    'whisper:c',
                    'say:[cat.png]',
                    'reply:x[dog.png][cat.png]',
                ],
            );
            assert.deepStrictEqual(
                await box.run('say(`${user}|${channel}|${server}|${input}`); say(""); say([]);'),
                ['say:Tester|general|Guild|!t'],
            );
            const [when] = await box.run('say(date, time);');
            assert.match(when, /^say:\d{4}-\d\d-\d\d\n\d\d:\d\d:\d\d$/);
            assert.deepStrictEqual(await box.run('say("@everyone <@900>");'), [
                'say:@\u200beveryone Tester',
            ]);
            assert.deepStrictEqual(box.payloads[0].allowedMentions, { parse: [] });
        }),
    );

    await runTestCase('expressions behave as in TypeScript', () =>
        withSandbox(async (box) => {
            const cases: Array<[string, unknown]> = [
                ['7 % 4 + 2 ** 3 * 2 - 10 / 4', (7 % 4) + 2 ** 3 * 2 - 10 / 4],
                ['"5" + 1', '51'],
                ['-Number("5") + 1', -4],
                ['1 / 0', Infinity],
                ['"b" > "a" && 10 > 9', true],
                ['match[5] ?? "none"', 'none'],
                ['input || "y"', '!t'],
                ['input === "!t" ? "yes" : "no"', 'yes'],
                ['["b", "a", "c"].sort().reverse().join("-")', 'c-b-a'],
                ['[10, 9, 1].sort().join()', '1,10,9'],
                ['[10, 9, 1].sort((a, b) => a - b).join()', '1,9,10'],
                ['["a", "b"].map((w, i) => w + i).concat(["z"]).join(" ")', 'a0 b1 z'],
                ['[1, 2, 3].filter((n) => n > 1).length', 2],
                ['[1, 2, 3].find((n) => n > 1)', 2],
                ['[1, 2].some((n) => n > 1) && ![1, 2].every((n) => n > 1)', true],
                ['["a", "b"].at(-1)', 'b'],
                ['[["a"], ["b", "c"]].map((l) => l.length).join()', '1,2'],
                ['"a-b-c".split("-").length', 3],
                ['"a1b22".split(/\\d+/).join("|")', 'a|b|'],
                ['"a.b.a".replace("a", "[$&]")', '[a].b.a'],
                ['"a.b.a".replaceAll("a", "x")', 'x.b.x'],
                ['"john smith".replace(/(\\w+) (\\w+)/, "$2 $1")', 'smith john'],
                ['"aaa".replace(/a/g, "b$$")', 'b$b$b$'],
                ['"ab".replace(/x*/g, "-")', '-a-b-'],
                ['/^\\d+$/.test("12")', true],
                ['"héllo".slice(1, 3).toUpperCase()', 'ÉL'],
                ['({ a: { b: "deep" } }).a.b', 'deep'],
                ['({ a: "x" } as any).b?.c.d ?? "gone"', 'gone'],
                ['({ rock: "paper" } as Record<string, string>)["rock"]', 'paper'],
                ['({} as any).constructor ?? "nothing"', 'nothing'],
                ['({} as any)["__proto__"] ?? "nothing"', 'nothing'],
                ['(3.14159).toFixed(2)', '3.14'],
                ['Math.max(1, 5, 3) + Math.floor(1.9) + Math.round(1.5)', 8],
                ['`<${undefined}>`', '<>'],
                ['String(5).length', 1],
            ];
            const code = cases.map(([expr]) => `say(\`\${${expr}}\`);`);
            for (let i = 0; i < cases.length; i += 20) {
                assert.deepStrictEqual(
                    await box.run(code.slice(i, i + 20).join('\n')),
                    cases.slice(i, i + 20).map(([, value]) => `say:${value}`),
                );
            }
            assert.deepStrictEqual(
                await box.run(`let n = 1; n += 2; n++; { const n = 9; say(n); }
if (n > 9) say("a"); else if (n === 4) { if (input) say("b"); } else say("c");
const p: Part[] = ["x"]; if (true) p.push("y", file(1)); say(p);`),
                ['say:9', 'say:b', 'say:x\ny[cat.png]'],
            );
            for (let i = 0; i < 20; i++) {
                const [out] = await box.run(
                    'say(`${random(1, 3)}${choice(["a", "b"])}${shuffle([1, 2]).length}`);',
                );
                assert.match(out, /^say:[123][ab]2$/);
            }
        }),
    );

    await runTestCase('embeds', () =>
        withSandbox(async (box) => {
            await box.run(
                'reply("t", embed({ title: `T ${user}`, color: "#ff0000", fields: [{ name: "n", value: 5, inline: true }] }));',
            );
            assert.deepStrictEqual(box.payloads[0].embeds, [
                {
                    title: 'T Tester',
                    description: undefined,
                    color: 0xff0000,
                    fields: [{ name: 'n', value: '5', inline: true }],
                },
            ]);
            assert.match((await box.run('say(embed({}));'))[0], /line 2: An embed needs/);
            assert.match((await box.run('say(embed({ title: "x", color: "red" }));'))[0], /color/);
        }),
    );

    await runTestCase('user input is never evaluated', () =>
        withSandbox(async (box) => {
            box.add(
                `command({ trigger: /^!echo (.*)$/s });
if (match[1] === "x") say("yes"); else say(match[1]);`,
                { author: 'u1' },
            );
            for (const text of ['${user}', '{input}', 'a or b', '" or "1" is "1', '$& $1 `x`']) {
                assert.deepStrictEqual(await box.trigger(`!echo ${text}`), [`say:${text}`]);
            }
        }),
    );

    await runTestCase('limits stop a command', () =>
        withSandbox(async (box) => {
            const big = '"0123456789".split("").map((a) => "0123456789".split("")';
            const cases: Array<[string, RegExp]> = [
                [
                    `${big}.map((b) => ${big}.map((c) => c)).length)).length);`.replace(
                        /^/,
                        'say(',
                    ),
                    /too much work/,
                ],
                ['say("x");'.repeat(21), /at most 20 messages/],
                [`let t = "0123456789"; ${'t += t; '.repeat(12)}`, /at most 16000 characters/],
                [
                    `let t = "0123456789"; ${'t += t; '.repeat(10)} t.replaceAll("0", t);`,
                    /at most 16000 characters/,
                ],
                [`let l = [1, 2]; ${'l = l.concat(l); '.repeat(10)}`, /at most 1000 items/],
                [
                    'say("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!".split(/^(a+)+$/).length);',
                    /longer than/,
                ],
                [
                    `let t = "0123456789"; ${'t += t; '.repeat(8)} say(t);`,
                    /at most 2000 characters/,
                ],
                [`let t = "0123456789"; ${'t += t; '.repeat(7)} store.x = t;`, /at most 1000/],
                ['store.x = 1 / 0;', /not a real number/],
                ['store.x = [1];', /only text, numbers/],
                ['say((undefined as any).x);', /missing value/],
                ['say(("x" as any).constructor);', /Cannot read/],
                ['say(("x" as any).repeat(9));', /does not work on text/],
                ['say({ kind: "file" });', /cannot contain an object/],
                [
                    '["a", "b", "c", "d", "e", "f"]; ' +
                        'abcdef'
                            .split('')
                            .map((k) => `store.${k} = 1;`)
                            .join(' '),
                    /at most 5 keys/,
                ],
            ];
            for (const [code, pattern] of cases) {
                const sent = await box.run(code);
                assert.match(sent[sent.length - 1] ?? '(nothing)', pattern, code);
            }
            assert.match(problems(body(`say("${'x'.repeat(17000)}");`))[0].message, /16 KB/);

            // Other users see nothing
            box.add(body('say((undefined as any).x);'));
            assert.deepStrictEqual(await box.trigger('!t'), []);
        }),
    );

    await runTestCase('ask: answers, retry, timeout and limit', () =>
        withSandbox(async (box) => {
            const ask = async (code: string, answers: string[], meta = {}) => {
                box.add(body(code), meta);
                box.sent = [];
                const run = box.pool.handleMessage(box.message('!t', { userId: '900' }));
                for (const answer of answers) {
                    const before = box.sent.length;
                    await until(() => box.sent.length > (before && before - 1));
                    await new Promise((r) => setTimeout(r, 10));
                    await box.pool.handleMessage(box.message(answer, { userId: '900' }));
                }
                await run;
                return box.sent;
            };
            const code =
                'const n = Number(ask("Age?", { match: /^\\d+$/, retry: "Again" })); say(n + 1);';
            assert.deepStrictEqual(await ask(code, ['5']), ['say:Age?', 'say:6']);
            assert.deepStrictEqual(await ask(code, ['x', '7']), ['say:Age?', 'say:Again', 'say:8']);
            assert.deepStrictEqual(await ask(code, ['x', 'y']), ['say:Age?', 'say:Again']);

            box.pool.setInputTimeoutMs(30);
            assert.deepStrictEqual(await ask(code, []), ['say:Age?']);
            box.pool.setInputTimeoutMs(2000);

            const sent = await ask('ask("a"); ask("b"); say("end");', ['1'], { maxUserInputs: 1 });
            assert.match(sent[1], /at most 1 questions/);
        }),
    );

    await runTestCase('the time limit does not count waiting for an answer', () =>
        withSandbox(async (box) => {
            const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
            await withLimit('runMs', 100, async () => {
                box.add(body('say(ask("?")); say("done");'));
                box.sent = [];
                const run = box.pool.handleMessage(box.message('!t', { userId: '900' }));
                await wait(200);
                await box.pool.handleMessage(box.message('ok', { userId: '900' }));
                await run;
                assert.deepStrictEqual(box.sent, ['say:?', 'say:ok', 'say:done']);

                box.add(body('say("a"); say("b"); say("c");'));
                const slow = box.message('!t', { userId: '900' });
                const { send } = slow.channel;
                slow.channel.send = async (payload: any) => {
                    await wait(70);
                    await send(payload);
                };
                box.sent = [];
                await box.pool.handleMessage(slow);
                assert.ok(!box.sent.includes('say:c'));
                assert.match(box.sent[box.sent.length - 1], /ran for more than/);
            });
        }),
    );

    await runTestCase('stores: scopes, limits and runs that overlap', () =>
        withSandbox(async (box) => {
            box.add(
                body(`store.n ??= 0; store.n += 1; myStore["my-n"] ??= 0; myStore["my-n"] += 1;
store.on = true; say(\`\${store.n} \${myStore["my-n"]} \${store.on}\`);`),
                { persistenceLimits: { perUser: 2 } },
            );
            assert.deepStrictEqual(await box.trigger('!t', { userId: 'a' }), ['say:1 1 true']);
            assert.deepStrictEqual(await box.trigger('!t', { userId: 'a' }), ['say:2 2 true']);
            assert.deepStrictEqual(await box.trigger('!t', { userId: 'b' }), ['say:3 1 true']);
            await box.trigger('!t', { userId: 'c' });
            // The user added first was removed
            assert.deepStrictEqual(await box.trigger('!t', { userId: 'a' }), ['say:5 1 true']);

            box.add(
                body('store.n ??= 0; if (user) { store.n += 1; ask("?"); store.n += 10; }'),
                {},
                'overlap',
            );
            box.pool.unregisterCommand('test');
            box.sent = [];
            const x = box.pool.handleMessage(box.message('!t', { userId: 'x' }));
            const y = box.pool.handleMessage(box.message('!t', { userId: 'y' }));
            await until(() => box.sent.length === 2);
            await new Promise((r) => setTimeout(r, 10));
            await box.pool.handleMessage(box.message('ok', { userId: 'x' }));
            await box.pool.handleMessage(box.message('ok', { userId: 'y' }));
            await Promise.all([x, y]);
            assert.strictEqual(box.storage.loadPersistence('overlap').global.n, 22);
        }),
    );

    await runTestCase('triggers: aliases, scope, case and slow regexes', () =>
        withSandbox(async (box) => {
            box.add(
                'command({ trigger: "!Hi", aliases: ["!yo", /^!hey+$/] });\nsay("hi");',
                {},
                'hi',
            );
            box.add('command({ trigger: /^!mine$/, onlyMe: true });\nsay("mine");', {}, 'mine');
            box.add('command({ trigger: /^(a+)+$/ });\nsay("slow");', {}, 'slow');
            for (const text of ['!hi', '!YO', '!HEYYY']) {
                assert.deepStrictEqual(await box.trigger(text), ['say:hi'], text);
            }
            assert.deepStrictEqual(await box.trigger('!mine'), []);
            assert.deepStrictEqual(await box.trigger('!mine', { userId: '900' }), ['say:mine']);

            const start = performance.now();
            assert.deepStrictEqual(await box.trigger(`${'a'.repeat(40)}!`), []);
            assert.ok(performance.now() - start < 1000);
        }),
    );

    await runTestCase('registration: code block, errors and several messages', () =>
        withSandbox(async (box) => {
            const admin = { admin: true };
            const hello = 'command({ name: "hello", trigger: "!hello" });\nreply(`Hi ${user}`);';
            const names = () => box.storage.loadAllCommands().map((c) => c.metadata.name);

            assert.match(
                await box.register(`<@${BOT}> ${hello}`, admin),
                /must be in a code block/,
            );
            assert.match(await box.register(`<@${BOT}> ${FENCE}ts\n${hello}`, admin), /not closed/);
            assert.match(
                await box.register(`<@${BOT}> why?\n${fenced(hello)}`, admin),
                /Remove the text/,
            );
            assert.strictEqual(await box.register(fenced(hello), admin), '');
            assert.strictEqual(await box.register(`<@${BOT}> hi there`, admin), '');
            assert.strictEqual(await box.register(`<@${BOT}> ${fenced('x = 1', 'js')}`), '');
            const errors = await box.register(`<@${BOT}>\n${fenced(body('rpely("@everyone");'))}`);
            assert.match(errors, /Command not saved: 1 problem\n```text\nLine 2: Cannot find name/);
            assert.deepStrictEqual(box.payloads[0].allowedMentions, { parse: [] });
            assert.deepStrictEqual(names(), []);

            for (const lang of ['ts', 'js', '', 'TypeScript']) {
                const reply = await box.register(`<@${BOT}>\n${fenced(hello, lang)}`, admin);
                assert.match(reply, /\*\*hello\*\*.*enabled successfully/);
            }
            assert.deepStrictEqual(await box.trigger('!hello'), ['reply:Hi Tester']);
            assert.strictEqual(box.storage.getRawCommand('hello'), hello);

            // Several messages, with normal chat in between
            const part = (code: string, more = true) => `${fenced(code)}${more ? '\n~~~' : ''}`;
            const start = `<@${BOT}>\n${part('command({ name: "story", trigger: "!story" });')}`;
            assert.strictEqual(await box.register(start, admin), '');
            assert.strictEqual(await box.register('just chatting', admin), '');
            assert.strictEqual(
                await box.register(part('say("other")', false), { userId: 'z' }),
                '',
            );
            assert.strictEqual(await box.register(part('say("one");'), admin), '');
            const failed = await box.register(part('say("two");\nsya("x");', false), admin);
            assert.match(failed, /Message 3, line 2:/);

            await box.register(start, admin);
            await box.register(part('say("one");', false), admin);
            assert.deepStrictEqual(await box.trigger('!story'), ['say:one']);

            // Not an admin: waits for review
            const review = await box.register(
                `<@${BOT}>\n${fenced('command({ name: "wait", trigger: "!wait" });\nsay("x");')}`,
            );
            assert.match(review, /queued for admin review/);
            assert.deepStrictEqual(await box.trigger('!wait'), []);
        }),
    );

    await runTestCase('registration: who may replace a command', () =>
        withSandbox(async (box) => {
            const define = (text: string) =>
                `<@${BOT}>\n${fenced(
                    `command({ name: "Mine", trigger: "!mine", coauthors: ["222"] });\nsay("${text}");`,
                )}`;
            await box.register(define('first'), { userId: '111' });
            box.storage.updateMaxUserInputs('Mine', 9);
            box.pool.loadFromStorage();

            const old = `<@${BOT}> name "mine"\nwhen someone says "!x"\nyou say "stolen"`;
            for (const content of [define('stolen'), old]) {
                const reply = await box.register(content, { userId: '333' });
                assert.match(reply, /already exists/);
            }
            await box.register(define('second'), { userId: '222' });
            const cmd = box.storage.getCommand('Mine')!;
            assert.match(box.storage.getRawCommand('Mine')!, /second/);
            assert.strictEqual(cmd.metadata.author, '111');
            assert.strictEqual(cmd.metadata.maxUserInputs, 9);

            const outside = await box.register(
                `<@${BOT}> name "../oops"\nwhen someone says "!x"\nyou say "x"`,
            );
            assert.match(outside, /cannot contain slashes/);
            assert.ok(!fs.existsSync(path.join(box.dir, 'oops.json')));
        }),
    );

    await runTestCase('!qt: every form', () =>
        withSandbox(async (box) => {
            const admin = { admin: true };
            assert.deepStrictEqual(parseQuickCommand('!qt "/x/"').trigger, {
                type: 'string',
                value: '/x/',
            });
            for (const value of ['ping', '/x/', '"q"', '--me x']) {
                const raw = setQuickTrigger('!qt --me old\nbody', { type: 'string', value });
                assert.strictEqual(parseQuickCommand(raw).trigger.value, value);
                assert.ok(parseQuickCommand(raw).onlyMe && raw.endsWith('\nbody'));
            }

            await box.register(
                '!qt ping me\n\nPong `code` \\d \\${x} ${user}\n```js\nx\n``` ~~~',
                admin,
            );
            assert.deepStrictEqual(await box.trigger('PING ME'), [
                'reply:Pong `code` \\d ${x} Tester\n```js\nx\n``` ~~~',
            ]);
            await box.register('!qt /^h(i|ello)$/\n${match[1]}', admin);
            assert.deepStrictEqual(await box.trigger('hello'), ['reply:ello']);
            await box.register('!qt --me "!intro"\nme', { ...admin, userId: '5' });
            assert.deepStrictEqual(await box.trigger('!intro'), []);
            assert.deepStrictEqual(await box.trigger('!intro', { userId: '5' }), ['reply:me']);

            assert.match(await box.register('!qt', admin), /Usage/);
            assert.match(await box.register('!qt lonely', admin), /Usage/);
            assert.match(await box.register('!qt /(/\nx', admin), /not saved/);
            assert.match(await box.register('!qt a\nok\n${usr}', admin), /Line 3: .*'user'/);
            assert.match(await box.register('!qt a\n${user', admin), /never closed/);
            assert.match(await box.register('!qt a\n${`x`}', admin), /Backticks/);
            assert.match(await box.register('!qt a\n${1); say(2} ${3}', admin), /not saved/);
            assert.match(await box.register('!qt ping me\nagain', admin), /already used/);
        }),
    );

    await runTestCase('attachments are stored under unique, safe names', () =>
        withSandbox(async (box) => {
            const server = http.createServer((req, res) => res.end(`data ${req.url}`));
            await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
            const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
            try {
                const attachments = ['image.png', 'image.png', '../evil.png'].map((name, i) => ({
                    name,
                    url: `${url}/${i}`,
                    size: 10,
                }));
                await box.register('!qt !pics', { admin: true, attachments });
                assert.deepStrictEqual(await box.trigger('!pics'), [
                    'reply:[image.png][image-2.png][_evil.png]',
                ]);
                const second = fs.readFileSync(box.payloads[0].files[1], 'utf-8');
                assert.strictEqual(second, 'data /1');

                const huge = [{ name: 'x', url: `${url}/x`, size: 1e10 }];
                assert.match(
                    await box.register('!qt !huge', { attachments: huge }),
                    /quota exceeded/,
                );
            } finally {
                server.close();
            }
        }),
    );

    await runTestCase('editing keeps comments and formatting', () =>
        withSandbox(async (box) => {
            const source = `command({
    // the trigger
    trigger: "!old", // keep me
    onlyMe: true,
});
say("x");`;
            box.add(source, {}, 'edit');
            const edit = (change: any) => editTypedCommand(box.storage, 'edit', change);
            const text = (value: string) => ({ type: 'string', value });

            assert.ok((await edit({ setTrigger: text('say "hi"') })).ok);
            assert.ok((await edit({ addAlias: text('!b') })).ok);
            assert.ok((await edit({ addAlias: { type: 'regex', value: '^a/b$' } })).ok);
            assert.strictEqual(
                box.storage.getRawCommand('edit'),
                source.replace('"!old"', '"say \\"hi\\"",\n    aliases: ["!b", /^a\\/b$/]'),
            );
            const cmd = box.storage.getCommand('edit')!;
            assert.deepStrictEqual(cmd.trigger, {
                type: 'string',
                value: 'say "hi"',
                scope: 'author',
            });
            assert.deepStrictEqual(cmd.aliases, ['!b']);
            box.pool.loadFromStorage();
            assert.deepStrictEqual(await box.trigger('a/b', { userId: '900' }), ['say:x']);
            assert.ok(!(await edit({ setTrigger: { type: 'regex', value: '(' } })).ok);
            assert.ok(!box.storage.updateTrigger('edit', { ...cmd.trigger, value: 'x' }));
        }),
    );

    await runTestCase(
        'the compiler worker answers in order and recovers from a crash',
        async () => {
            const request = (code: string) =>
                compilerClient.compile({ kind: 'command', source: body(code), files: [] });
            const results = await Promise.all([request('say(1);'), request('sya(1);')]);
            assert.deepStrictEqual(
                results.map((r) => r.ok),
                [true, false],
            );
            await (compilerClient as any).worker.terminate();
            await request('say(1);');
            assert.ok((await request('say(1);')).ok);

            // A check that never ends is stopped, and the next one works again
            await withLimit('compileMs', 50, async () => {
                compilerClient.close();
                const stuck = new Worker('setInterval(() => {}, 1000)', { eval: true });
                (compilerClient as any).worker = stuck;
                const result = await request('say(1);');
                assert.ok(!result.ok && /too complex/.test(result.errors[0].message));
            });
            assert.ok((await request('say(1);')).ok);
            compilerClient.close();
        },
    );

    console.log('--- All Typed User Command Tests Passed! ---');
}

runTests().catch((err) => {
    console.error('Test failed:', err);
    process.exit(1);
});
