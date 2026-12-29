export interface HelpEmbed {
    title: string;
    description: string;
    color: number;
    fields: Array<{ name: string; value: string; inline?: boolean }>;
}

export function getHelpTopicEmbed(topicRaw?: string): HelpEmbed {
    const topic = (topicRaw || 'overview').toLowerCase().trim();

    switch (topic) {
        case 'quick':
        case 'qt':
            return {
                title: '⚡ User Commands: Quick Commands (!qt)',
                color: 0x3498db,
                description:
                    'The fastest way to make a command that sends text or files. No mention, quotes or code needed.',
                fields: [
                    {
                        name: 'Text',
                        value: '```text\n!qt ping\nPong! This is a **quick** reply.\n```The rest of the first line is the trigger. Everything below it is the reply.',
                    },
                    {
                        name: 'Files',
                        value: 'Attach them to the message. The text can then be left out.',
                    },
                    {
                        name: 'Only for you',
                        value: '```text\n!qt --me !myintro\nHello everyone! I am ${user}.\n```',
                    },
                    {
                        name: 'More',
                        value: '• `!qt /^h(i|ello)$/` makes a regex trigger\n• `${user}`, `${random(1, 6)}` and other values work in the text\n• To show `${` as text, write `\\${`',
                    },
                ],
            };

        case 'triggers':
        case 'trigger':
        case 'settings':
        case 'meta':
        case 'metadata':
        case 'limits':
            return {
                title: '🎯 User Commands: Triggers & Settings',
                color: 0x2ecc71,
                description:
                    'Every command starts with command({ ... }). Only the trigger is required.',
                fields: [
                    {
                        name: 'All settings',
                        value: '```ts\ncommand({\n    name: "Vip",\n    description: "For VIPs",\n    category: "Fun",\n    trigger: "!vip",\n    onlyMe: true,\n    aliases: ["!v", /^!vip-(\\w+)$/],\n    coauthors: ["101421780907859968"],\n    cooldown: 10,\n    roles: ["vip"],\n    channels: ["general"],\n    enabled: true,\n});\n```',
                    },
                    {
                        name: 'Triggers',
                        value: '• `"text"` must be the whole message\n• `/regex/` can match anywhere. Use `^` and `$` to match the whole message\n• Upper and lower case never matter',
                    },
                    {
                        name: 'Notes',
                        value: '• `onlyMe` limits the command to you and the coauthors\n• `cooldown` is in seconds, per user, and at least 3\n• Values must be written out. Variables do not work here',
                    },
                ],
            };

        case 'values':
        case 'variables':
        case 'variable':
        case 'math':
            return {
                title: '📦 User Commands: Values & Variables',
                color: 0x3498db,
                description: 'Use ${...} inside `backticks` to put values into text.',
                fields: [
                    {
                        name: 'Built-in values',
                        value: '`user`, `channel`, `server`, `time`, `date`, `input` (the whole message), and `match[1]`, `match[2]`... for regex groups',
                    },
                    {
                        name: 'Variables and maths',
                        value: '```ts\nconst roll = random(1, 6);\nlet total = roll * 2;\ntotal += 1;\nreply(`Rolled ${roll}, total ${total}`);\n```',
                    },
                    {
                        name: 'Functions',
                        value: '`random(1, 6)`, `choice(["a", "b"])`, `shuffle(list)`, `Number(text)`, `String(value)`, `Math.floor` / `ceil` / `round` / `abs` / `min` / `max`',
                    },
                    {
                        name: 'Default values',
                        value: '`match[1] ?? "nobody"` is used if the group is missing.',
                    },
                ],
            };

        case 'messages':
        case 'message':
        case 'files':
        case 'embeds':
        case 'embed':
            return {
                title: '💬 User Commands: Messages, Files & Embeds',
                color: 0x9b59b6,
                description:
                    'Commands can send text, attached files and embeds, also in one message.',
                fields: [
                    {
                        name: 'Messages',
                        value: '```ts\nsay("To the channel");\nreply(`Hi ${user}`);\nwhisper("In a DM");\n```',
                    },
                    {
                        name: 'Files',
                        value: '```ts\nsay(file(1));\nreply("Look!", file(1), file("cat.png"));\n```Attach the files to the message that creates the command.',
                    },
                    {
                        name: 'Embeds',
                        value: '```ts\nsay(embed({\n    title: "Info",\n    description: `For ${user}`,\n    color: "#6a5acd",\n    fields: [{ name: "Channel", value: channel, inline: true }],\n}));\n```',
                    },
                    {
                        name: 'In parts',
                        value: '```ts\nconst parts: Part[] = ["First"];\nif (random(1, 2) === 1) parts.push("Lucky", file(1));\nreply(parts);\n```',
                    },
                ],
            };

        case 'if':
        case 'conditions':
        case 'conditionals':
            return {
                title: '🔀 User Commands: Conditions',
                color: 0xe67e22,
                description: 'Do different things depending on a value.',
                fields: [
                    {
                        name: 'Example',
                        value: '```ts\ncommand({ trigger: /!rps (rock|paper)/ });\n\nif (match[1] === "rock") {\n    reply("Paper. I win!");\n} else {\n    reply("Scissors. I win!");\n}\n```',
                    },
                    {
                        name: 'Operators',
                        value: '• `===`, `!==`, `<`, `<=`, `>`, `>=`\n• `&&` (and), `||` (or), `!` (not)\n• `condition ? a : b`\n• `input.includes("x")`, `.startsWith("x")`, `.endsWith("x")`',
                    },
                ],
            };

        case 'text':
        case 'lists':
        case 'list':
            return {
                title: '🛠️ User Commands: Text & Lists',
                color: 0x1abc9c,
                description: 'Change text and work with lists.',
                fields: [
                    {
                        name: 'Example',
                        value: '```ts\nconst words = input\n    .split(" ")\n    .map((w) => w.toUpperCase())\n    .filter((w) => w !== "ROCK")\n    .sort();\nreply(words.join(", "));\n```',
                    },
                    {
                        name: 'Text',
                        value: '`length`, `at`, `includes`, `startsWith`, `endsWith`, `indexOf`, `slice`, `split`, `replace`, `replaceAll`, `trim`, `toLowerCase`, `toUpperCase`',
                    },
                    {
                        name: 'Lists',
                        value: '`length`, `at`, `includes`, `indexOf`, `slice`, `concat`, `join`, `map`, `filter`, `find`, `some`, `every`, `push`, `sort`, `reverse`',
                    },
                ],
            };

        case 'ask':
        case 'store':
        case 'data':
            return {
                title: '💾 User Commands: Questions & Saved Data',
                color: 0x16a085,
                description: 'Ask the user something, and remember values between runs.',
                fields: [
                    {
                        name: 'Questions',
                        value: '```ts\nconst age = Number(\n    ask("How old are you?", {\n        match: /^\\d+$/,\n        retry: "Please send a number",\n    }),\n);\nif (age >= 18) reply("Welcome!");\n```Waits 60 seconds. The answer is always text.',
                    },
                    {
                        name: 'Saved data',
                        value: '```ts\nstore.visits ??= 0;\nstore.visits += 1;\nmyStore.visits ??= 0;\nmyStore.visits += 1;\nreply(`You: ${myStore.visits}, all: ${store.visits}`);\n````store` is shared by everyone, `myStore` is separate for each user.',
                    },
                ],
            };

        case 'reactions':
        case 'reaction':
        case 'caller':
        case 'user':
            return {
                title: '👤 User Commands: Reactions & Caller',
                color: 0xe67e22,
                description: 'Ask with buttons made of reactions, and show who used the command.',
                fields: [
                    {
                        name: 'Reactions',
                        value: '```ts\nconst answer = askReaction("Delete your notes?", ["✅", "❌"]);\nif (answer === "✅") {\n    myStore.notes = "";\n    reply("Deleted.");\n}\n```Only the person who used the command can answer, within 60 seconds. 1 to 10 emojis, also ones of this server. Only works in servers.',
                    },
                    {
                        name: 'Caller',
                        value: '```ts\nsay(embed({\n    title: caller.displayName,\n    description: `Here since ${caller.joinedAt ?? "?"}`,\n    thumbnail: caller.avatar,\n}));\n````id`, `name`, `displayName`, `avatar`, `createdAt`, `joinedAt`. `image` and `thumbnail` of an embed take a link or a `file(...)`.',
                    },
                ],
            };

        case 'modules':
        case 'module':
        case 'import':
        case 'std':
            return {
                title: '📦 User Commands: Modules',
                color: 0x8e44ad,
                description:
                    'Functions that several commands can use. Modules only calculate, they cannot send messages or save data.',
                fields: [
                    {
                        name: 'Write a module',
                        value: '```ts\nmodule({ name: "levels" });\n\nexport function levelFor(points: number): number {\n    return Math.floor(points / 100);\n}\n```Functions need types, and can only call functions written above them.',
                    },
                    {
                        name: 'Use a module',
                        value: '```ts\nimport { levelFor } from "levels";\nimport { progressBar } from "std/format";\n\ncommand({ trigger: "!level" });\n\nreply(`Level ${levelFor(250)} ${progressBar(50, 100)}`);\n```Commands keep the version they were made with. `!cmd_update_imports <name>` moves a command to the newest one.',
                    },
                    {
                        name: 'Standard library',
                        value: '• `std/text` — `repeat`, `padStart`, `padEnd`, `capitalize`, `titleCase`, `truncate`, `countOf`, `escapeMarkdown`\n• `std/lists` — `range`, `sum`, `average`, `unique`, `chunk`, `flatten`, `zip`\n• `std/math` — `clamp`, `roundTo`, `percent`, `sqrt`, `sign`\n• `std/random` — `chance`, `dice`, `sample`, `weighted`\n• `std/time` — `now`, `parseDate`, `formatDate`, `addDays`, `daysBetween`, `timestamp`\n• `std/format` — `thousands`, `ordinal`, `duration`, `progressBar`, `textTable`, `bulletList`',
                    },
                ],
            };

        case 'endpoints':
        case 'endpoint':
        case 'call':
        case 'budget':
        case 'budgets':
            return {
                title: '🔌 User Commands: Endpoints & Budgets',
                color: 0x2980b9,
                description: 'Commands that answer other commands with data.',
                fields: [
                    {
                        name: 'Write an endpoint',
                        value: '```ts\nendpoint({ name: "coins" });\n\ninterface Request { add: number }\ninterface Response { total: number }\n\nstore.total ??= 0;\nstore.total += request.add;\nrespond({ total: store.total });\n```An endpoint has its own `store`. It cannot send messages, and does not learn who called it. `onlyMe: true` keeps it for you.',
                    },
                    {
                        name: 'Call an endpoint',
                        value: '```ts\nconst stats = call("ext/chess-stats", { username: "komaru" }, {\n    fallback: undefined,\n});\nreply(stats ? `Rating: ${stats.elo}` : "Not found.");\n```Without `fallback`, a failed call stops the command. Endpoints of the bot: `ext/chess-stats`, `ext/chess-leaderboard`.',
                    },
                    {
                        name: 'Budgets',
                        value: 'Endpoints, external APIs and databases have daily budgets. The author of the command that was used pays for all of it. One other person can use up to 25% of it per day. See yours with `!budget`.',
                    },
                ],
            };

        case 'database':
        case 'databases':
        case 'table':
        case 'tables':
        case 'userdb':
            return {
                title: '🗄️ User Commands: Databases',
                color: 0x16a085,
                description:
                    'Tables for scores, items and other lists. Ask the bot owner for a database with `/userdb action:request`.',
                fields: [
                    {
                        name: 'Define and use a table',
                        value: '```ts\ncommand({ trigger: "!score", database: "games" });\n\nconst scores = table(\n    "scores",\n    { id: "user", points: "number", title: "text?" },\n    { key: "id", index: ["points"] },\n);\n\nscores.add(caller.id, { points: 1 });\nconst top = scores.find({ orderBy: "points", descending: true, limit: 5 });\nreply(top.map((row) => `${row.points}`).join());\n```Column types: `text`, `number`, `boolean`, `user`. A `?` makes a column optional. Only your own commands can use your tables.',
                    },
                    {
                        name: 'Methods',
                        value: '`get`, `find`, `count`, `insert`, `save`, `update`, `add`, `delete`, `deleteWhere`\nConditions: `{ points: { atLeast: 10 } }`, also `above`, `below`, `atMost`, `in`, `startsWith`.\nUse `add(key, { points: -5 }, { min: 0 })` for money: it returns `false` if there is not enough.',
                    },
                    {
                        name: 'Manage',
                        value: '`/userdb` with `list`, `request`, `add_member`, `remove_member` or `drop_table`',
                    },
                ],
            };

        case 'types':
        case 'type':
            return {
                title: '🔎 User Commands: Types',
                color: 0xf1c40f,
                description:
                    'Types are optional. They help to find mistakes when you create the command.',
                fields: [
                    {
                        name: 'Example',
                        value: '```ts\ntype Move = "rock" | "paper" | "scissors";\n\nconst beats: Record<Move, Move> = {\n    rock: "scissors",\n    paper: "rock",\n    scissors: "paper",\n};\nconst bot: Move = choice(["rock", "paper", "scissors"]);\nreply(`${bot} beats ${beats[bot]}`);\n```',
                    },
                    {
                        name: 'Common mistake',
                        value: '`ask()` and `match[1]` are text, so `ask("Number?") + 1` joins text. Use `Number(ask("Number?")) + 1`.',
                    },
                ],
            };

        case 'old':
        case 'legacy':
            return {
                title: '📜 User Commands: Old Syntax',
                color: 0x95a5a6,
                description:
                    'Commands in the old syntax keep working and can still be created. New commands should use the new syntax.',
                fields: [
                    {
                        name: 'Old and new',
                        value: '• `when someone says "x"` → `command({ trigger: "x" })`\n• `when I say "x"` → add `onlyMe: true`\n• `you say "x"` → `say("x")`\n• `you send &1` → `say(file(1))`\n• `{user}` → `${user}` in `backticks`\n• `{match [1]}` → `${match[1]}`\n• `memorize [0] x` → `const name = x;`\n• `{choice {"a", "b"}}` → `choice(["a", "b"])`\n• `ponder` / `otherwise` → `if` / `else`\n• `scratch pole` → `input.split(" ")`...\n• `hide [k]` / `hide my [k]` → `store.k` / `myStore.k`\n• `# comment` → `// comment`',
                    },
                    {
                        name: 'Old help',
                        value: '`!cmdhelp ponder` and `!cmdhelp pipeline` still explain the old syntax.',
                    },
                ],
            };

        case 'ponder':
            return {
                title: '🔀 User Command System: Conditionals (ponder)',
                color: 0xe67e22,
                description: 'Execute logic conditionally based on boolean evaluations.',
                fields: [
                    {
                        name: 'Conditional Syntax',
                        value: '```md\nponder {(match [1] is "rock")} {\n    you reply "I choose paper! I win!"\n}\nponder again {(match [1] is "paper")} {\n    you reply "I choose scissors! I win!"\n}\notherwise {\n    you reply "I choose rock! I win!"\n}\n```',
                    },
                    {
                        name: 'Boolean Operators',
                        value: '• `is`, `is not` — String / value equality\n• `contains`, `starts with`, `ends with` — Text search\n• `>`, `<`, `>=`, `<=` — Numeric comparisons\n• `and`, `or`, `not` — Logical combinations',
                    },
                ],
            };

        case 'pipeline':
        case 'scratch':
        case 'pole':
            return {
                title: '🛠️ User Command System: String Pipeline (scratch pole)',
                color: 0x1abc9c,
                description: 'Transform, split, filter, and format text strings sequentially.',
                fields: [
                    {
                        name: 'Pipeline Syntax',
                        value: '```md\nscratch pole {input}\n|> split on " "\n|> trim\n|> upper\n|> sort\n|> join on ", "\n|> save [0]\n```',
                    },
                    {
                        name: 'Pipeline Operations',
                        value: '• `split on <delimiter>` — Split string into list\n• `filter <expression>` — Filter array elements\n• `join on <separator>` — Join list to string\n• `save [slot]` — Save result to variable slot\n• `first`, `last`, `trim`, `lower`, `upper`, `sort`, `shuffle`',
                    },
                ],
            };

        case 'utility':
        case 'mycommands':
            return {
                title: '🔧 User Command System: User Utility Commands',
                color: 0x34495e,
                description: 'Manage and inspect your user commands.',
                fields: [
                    {
                        name: 'User Commands',
                        value: '• `/mycommands` — View all commands created by you\n• `/usercommands user: @User` — View user commands created by a specific user\n• `/storage_info` — Check your storage usage & limit\n• `/raw name: <name>` — View raw `.md` command definition\n• `/edit_trigger name: <name> new_trigger: <trig>` — Change command trigger\n• `/add_alias name: <name> alias: <alias>` — Add trigger alias\n• `/delete name: <name>` — Delete command\n• `!cmd_update_imports <name>` — Use the newest modules\n• `!budget` — Your daily budgets\n• `/userdb action:list` — Your databases\n• `/report_command name: <name> reason: <reason>` — Report rule breaking command',
                    },
                ],
            };

        case 'admin':
        case 'moderation':
            return {
                title: '🛡️ User Command System: Admin & Moderation Commands',
                color: 0xe74c3c,
                description: 'Commands for administrators and bot owners.',
                fields: [
                    {
                        name: 'Admin Commands',
                        value: '• `/view_reports` — Inspect open command reports\n• `/dismiss_report report_id: <id>` — Dismiss report\n• `/wipe_user_commands user: @User` — Wipe all commands by user\n• `/restrict_user user: @User` — Restrict user from creating commands\n• `/unrestrict_user user: @User` — Lift creation restriction\n• `/set_public_aliases enabled: <true/false>` — Toggle public alias creation\n• `/view_storage_config` — View role storage limits\n• `/usercmd_budget action:view` — View daily budgets and usage',
                    },
                    {
                        name: 'Bot Owner Commands',
                        value: '• `/set_role_storage role: <role> limit_mb: <mb>` — Adjust extra MB quota for a role\n• `/usercmd_budget action:set` — Daily budget for a role or everyone\n• `/usercmd_budget action:external` — Turn an external endpoint on or off\n• `/userdb action:accept`, `decline`, `limits`, `delete_database` — Databases\n• `/userdb action:forget_user` — Delete the saved data of a person',
                    },
                ],
            };

        case 'overview':
        default:
            return {
                title: '📖 Komaru User Defined Command System: Guide',
                color: 0x5865f2,
                description:
                    'Create your own bot commands in chat. Commands are written in a small, safe subset of TypeScript.',
                fields: [
                    { name: '⚡ Fastest way', value: '```text\n!qt ping\nPong!\n```' },
                    {
                        name: '🚀 Full commands',
                        value: 'Mention the bot and put the command in a code block:\n@Komaru\n\\`\\`\\`ts\ncommand({ trigger: "!hello" });\n\nreply("Hello!");\n\\`\\`\\`',
                    },
                    {
                        name: '📏 Long commands',
                        value: 'Write `~~~` after the code block to continue in your next message, which needs its own code block.',
                    },
                    {
                        name: '📚 Help topics',
                        value: 'Use `/user_command_help topic: <topic>` or `!cmdhelp <topic>`:\n• `quick` — `!qt`, for simple replies\n• `triggers` — Triggers and all settings\n• `values` — Variables, maths and random\n• `messages` — Messages, files and embeds\n• `if` — Conditions\n• `text` — Text and lists\n• `ask` — Questions and saved data\n• `reactions` — Reactions, and who used the command\n• `modules` — Shared functions and the standard library\n• `endpoints` — Data for other commands, and budgets\n• `database` — Tables\n• `types` — Optional types\n• `old` — The old syntax\n• `utility` — Management commands\n• `admin` — Moderation',
                    },
                ],
            };
    }
}
