# User Commands: Typed Syntax

<!-- prettier-ignore-start -->
<!-- Keeps double quotes in the code examples, matching the tables. -->

Ver 0.3

Status: implemented in `src/userCommands/typed/`, except converting stored commands from the old syntax
(section 9.1, phases 2 to 4). The old language, described in `user_command_system-spec.md` and
`user_command_system_additions-spec.md`, keeps working next to it. Quotas, review, reports and moderation stay
as they were unless this document says otherwise.

## 1. Overview

User commands are written in a small subset of TypeScript. A command is one `command({...})` call that
holds the settings, followed by statements that run from top to bottom.

```ts
command({ trigger: "!hello" });

reply(`Hello ${user}!`);
```

Commands are registered by mentioning the bot with the code in a code block (2.1). For commands that only
send text or files, there is a shortcut without any code: `!qt <trigger>` (2.6).

Goals:

- One-line commands stay one line long. Most stored commands only send a file or some text.
- Anything that is accepted means the same as it does in TypeScript, apart from the exceptions in 5.6.
- Types are optional to write and always checked. Mistakes are reported when the command is registered.
- User code never runs as JavaScript. The bot interprets it.

Not in this version: loops, classes, spread, destructuring, `switch`, `try` and `async`/`await`.

Modules with functions, imports, endpoints, databases, questions with reactions and `caller` were added later. They are
described in `docs/user_command_extensions-spec.md`.

## 2. Writing a command

### 2.1 Registration

The user mentions the bot and puts the command in a code block in the same message:

````md
@Komaru
```ts
command({ trigger: "!hello" });

reply(`Hello ${user}!`);
```
````

The code block is required. A message registers a command only if all of these are true:

- It mentions the bot.
- It has a code block whose first code, after comments, is `command(`. The block's language can be `ts`,
  `typescript`, `js`, `javascript` or left out.
- It has no other text, except `~~~` after the block (2.2). Attached files are fine.

The block runs from the first ` ``` ` in the message to the last one, so the code itself may contain ` ``` `.

| Message that mentions the bot                                  | Result                                            |
| -------------------------------------------------------------- | ------------------------------------------------- |
| `command(` without a code block, or a block that is not closed | Not saved. The reply shows the correct form       |
| A `command(` block with other text around it                   | Not saved. The reply asks to remove the text      |
| Old syntax                                                     | Old parser, while it is still enabled (section 9) |
| Anything else                                                  | Not a command. Ignored here, as today             |

### 2.2 Commands longer than one message

If `~~~` follows the code block, the command continues in the user's next message in the same channel that has a code
block. That message does not need to mention the bot, and it can end with `~~~` as well. The blocks are
joined in order, and files can be attached to any of the messages.

````md
@Komaru
```ts
command({ trigger: "!story" });
say("Part one");
```
~~~
````

````md
```ts
say("Part two");
```
````

Messages without a code block are ignored while the bot waits, so the user can keep chatting. The session
expires after 5 minutes, as it does today.

### 2.3 Settings

`command({...})` must be the first statement and may appear once. Only `trigger` is required.

```ts
command({
    name: "VipAnnouncement",
    description: "VIP command with limits",
    category: "Fun",
    trigger: "!vip",
    onlyMe: true,
    aliases: ["!announce", /^!vip-(\w+)$/],
    coauthors: ["101421780907859968"],
    cooldown: 10,
    roles: ["vip", "admin"],
    channels: ["general"],
    enabled: true,
});

say(`📣 VIP announcement by **${user}** at ${time} UTC!`);
```

| Setting       | Type                   | Default                | Notes                                               |
| ------------- | ---------------------- | ---------------------- | --------------------------------------------------- |
| `trigger`     | `string` or regex      | required               | See 2.4                                             |
| `name`        | `string`               | `Cmd-<timestamp>`      | Unique. See 2.5                                     |
| `description` | `string`               | `User defined command` |                                                     |
| `category`    | `string`               | `General`              | Matched against the registered categories           |
| `onlyMe`      | `boolean`              | `false`                | Only the author and coauthors can trigger it        |
| `aliases`     | list of string / regex | none                   | Extra triggers. Text and regex can be mixed         |
| `coauthors`   | list of user IDs       | none                   | May edit and manage the command                     |
| `cooldown`    | `number` (seconds)     | `5`                    | Per user. Minimum 3, now enforced                   |
| `roles`       | list of names / IDs    | everyone               | `"<@&123>"` also works                              |
| `channels`    | list of names / IDs    | all channels           | `"<#123>"` also works                               |
| `enabled`     | `boolean`              | `true`                 | `false` keeps it off, even after automatic approval |

Settings are read without running the command, so every value must be written out literally. Variables,
function calls and `${...}` are errors here. A command that needs review stays disabled until it is
approved, whatever `enabled` says.

### 2.4 Triggers

- A text trigger matches when the whole message equals it.
- A regex trigger matches when the regex is found in the message. Use `^` and `$` to match all of it.
- Both ignore upper and lower case, as they do today. For a regex, the `i` flag is implied.
- The only regex flags allowed are `i`, `m`, `s` and `u`.
- If a message matches several commands, text triggers win over regex triggers.

### 2.5 Names

Names become file names, so they must be 1 to 50 characters, must not start with a dot, and must not
contain control characters or any of `/ \ : * ? " < > |`.

Registering a name that already exists replaces that command. Only its author, its coauthors and admins
may do that. Anyone else gets an error. The original author and limits set by admins are kept. This rule and the
ban on slashes in names also apply to the old syntax, so it cannot be used to replace a typed command.

### 2.6 Quick commands: `!qt`

`!qt <trigger>` creates a command that replies with text, files or both. It needs no mention, code block or
quotes. The rest of the first line is the trigger, and everything below it is the reply:

```text
!qt ping
Pong! This is a **quick** reply.
```

Attached files are sent with the reply. With files attached, the text can be left out:

```text
!qt !catpic
```

| First line           | Trigger                                                 |
| -------------------- | ------------------------------------------------------- |
| `!qt good morning`   | The text `good morning`. Spaces are fine                |
| `!qt "ping"`         | Always text, here `ping`. The outer quotes are removed  |
| `!qt /^h(i\|ello)$/` | A regex, because it starts and ends with `/`            |
| `!qt --me !myintro`  | The text `!myintro`, only for the author, like `onlyMe` |

- The reply can use the built-in values and functions with `${...}`:

    ```text
    !qt !roll
    ${user} rolled a **${random(1, 6)}**!
    ```

- An expression in `${...}` cannot contain `}` or a backtick. To show a literal `${`, write `\${`. All other
  text, including code blocks and backslashes, is sent as written.
- A quick command must fit in one message. `~~~` has no special meaning.
- Without a trigger, or with neither text nor files, nothing is saved and the bot replies with the usage.
- The name is `qt-<timestamp>`, and the other settings have their defaults. For anything else, use a full command.
- The usual rules for creating commands apply: allowed channels, restrictions, quotas, trigger conflicts and review.

## 3. Features

### 3.1 Messages

| Function       | Effect                                                                                         |
| -------------- | ---------------------------------------------------------------------------------------------- |
| `say(...)`     | Sends to the channel                                                                           |
| `reply(...)`   | Replies to the message that triggered the command                                              |
| `whisper(...)` | Sends a DM, or an ephemeral reply for interactions. Falls back to a channel notice if it fails |

All three accept any number of parts: text, numbers, booleans, files, embeds, or lists of those. They are
combined into one message: text parts are joined with line breaks, and files and embeds are attached.

```ts
say("pong");
whisper(`Psst, ${user}`);
reply(`Text over
several lines`);
reply("Look!", file(1), file(2));
```

A message with no content is not sent. Mentions are made harmless as they are today: users and roles are
shown by name, and `@everyone` and `@here` do not ping.

### 3.2 Files

`file(1)` is the first attachment of the registration message. `file("cat.png")` finds it by name.

```ts
say(file(1));
say(file("cat.png"));
```

When the argument is a literal, a missing file is reported at registration. Otherwise it is a runtime error.

### 3.3 Built-in values

| Name      | Type                | Value                                               |
| --------- | ------------------- | --------------------------------------------------- |
| `user`    | `string`            | Display name of the person using the command        |
| `channel` | `string`            | Channel name                                        |
| `server`  | `string`            | Server name                                         |
| `time`    | `string`            | UTC time, `HH:MM:SS`                                |
| `date`    | `string`            | UTC date, `YYYY-MM-DD`                              |
| `input`   | `string`            | The whole message that triggered the command        |
| `match`   | `readonly string[]` | Regex result. `match[1]` is the first capture group |

Built-in names cannot be reused for variables. If an optional capture group was not used, its value is
`undefined`, so give it a default with `??`:

```ts
command({ trigger: /^!hug(?: +(\w+))?$/ });

const target = match[1] ?? "themselves";
reply(`${user} hugs ${target}`);
```

### 3.4 Variables, maths and randomness

```ts
const roll = random(1, 6);
let total = roll * 2;
total += 1;
reply(`${choice(["Nice", "Wow"])}! Rolled ${roll}, total ${total}`);
```

- `const` cannot be reassigned and `let` can. `var` is not allowed.
- Operators: `+ - * / % **`, their assignment forms such as `+=`, and `++` / `--`.
- `random(min, max)` returns a whole number and includes both ends.
- `choice(list)` returns one item. `shuffle(list)` returns a new list in random order.
- `Math` has `floor`, `ceil`, `round`, `abs`, `min` and `max`.

### 3.5 Conditions

```ts
command({ trigger: /!rps (rock|paper|scissors)/ });

if (match[1] === "rock") {
    reply("Paper. I win!");
} else if (match[1] === "paper" && !input.endsWith("?")) {
    reply("Scissors. I win!");
} else {
    reply("Rock. I win!");
}
```

- Comparisons: `===`, `!==`, `<`, `<=`, `>`, `>=`. `==` and `!=` are errors that suggest `===` and `!==`.
- Logic: `&&`, `||`, `!`, `??`, and `condition ? a : b`.
- `if` can be nested.

### 3.6 Text and lists

```ts
const words = input
    .split(" ")
    .map((w) => w.trim().toUpperCase())
    .filter((w) => w !== "ROCK")
    .sort();
reply(words.join(", "));
```

- **Text:** `length`, `[index]`, `at`, `includes`, `startsWith`, `endsWith`, `indexOf`, `slice`, `split`, `replace`,
  `replaceAll`, `trim`, `toLowerCase`, `toUpperCase`.
- **Lists:** `length`, `[index]`, `at`, `includes`, `indexOf`, `slice`, `concat`, `join`, `map`, `filter`, `find`,
  `some`, `every`, `push`, `sort`, `reverse`.
- **Numbers:** `toFixed`.
- **Regexes:** `test`. The flags `g`, `i`, `m`, `s` and `u` are allowed.
- **Conversion:** `Number(value)`, `String(value)`.

Arrow functions can only be written directly as an argument to `map`, `filter`, `find`, `some`, `every`
or `sort`. They cannot call `say`, `reply`, `whisper` or `ask`, or write to the stores.

### 3.7 Building a message in parts

Collect the parts in a list:

```ts
const parts: Part[] = ["First line"];
if (random(1, 2) === 1) parts.push("Lucky line", file(1));
reply(parts);
```

### 3.8 Embeds

```ts
say(
    embed({
        title: "Server Info",
        description: `Requested by ${user}`,
        color: "#6a5acd",
        fields: [{ name: "Channel", value: channel, inline: true }],
    }),
);
```

All properties are optional, but an embed needs at least a title, a description or a field. The default
colour is `#6a5acd`.

### 3.9 Asking for input

`ask` sends a question, waits for the same user's next message in that channel, and returns it as text.
No `await` is needed.

```ts
const age = Number(
    ask("How old are you?", {
        match: /^\d+$/,
        retry: "That doesn't look like a number, try again",
    }),
);
if (age >= 18) reply("Welcome!");
```

- If the answer does not fit `match`, the bot sends `retry` and waits once more. A second wrong answer
  ends the command.
- No answer within 60 seconds ends the command.
- `ask` can run 5 times per command by default. Admins can change this with the existing setting.

### 3.10 Saved data

`store` is shared by everyone who uses the command. `myStore` is separate for each user. Both survive
restarts and hold text, numbers and booleans.

```ts
store.visits ??= 0;
store.visits += 1;
myStore.visits ??= 0;
myStore.visits += 1;
reply(`You: ${myStore.visits}, everyone: ${store.visits}`);
```

- A key that was never set is `undefined`. Use `??=` to give it a starting value.
- Keys that are not valid names are written as `store["my-key"]`. Keys cannot be computed at runtime.
- The existing limits apply: by default 5 keys in `store`, and data for 25 users in `myStore`, after which
  the user added first is removed. Each user can have 25 keys in `myStore`.
- Each write updates one key in a shared in-memory copy, which is then saved to disk. A command that is
  waiting in `ask` must not overwrite what other runs saved in the meantime.

### 3.11 Comments

`// to the end of the line` and `/* between markers */`.

## 4. Types

### 4.1 Writing types

Types can be left out, because the checker works them out from the values. When they are written, they are
enforced:

```ts
type Move = "rock" | "paper" | "scissors";

const beats: Record<Move, Move> = {
    rock: "scissors",
    paper: "rock",
    scissors: "paper",
};
const bot: Move = choice(["rock", "paper", "scissors"]);
reply(`I pick ${bot}, which beats ${beats[bot]}`);
```

Allowed type syntax:

- `string`, `number`, `boolean`, `undefined`, `any` and `unknown`
- literal types such as `"rock"` or `5`, and unions such as `string | number`
- lists: `string[]` and `readonly string[]`
- object types: `{ name: string; price?: number }`
- `type` and `interface` declarations without type parameters
- `Record<K, V>`, `Part`, `Embed` and `FileRef`
- `value as Type`

Everything else is rejected before type checking starts. That includes generics, intersections, `keyof`,
conditional, mapped and template literal types, `enum`, `namespace` and `declare`. These add little here,
and some can make the type checker run for a very long time.

### 4.2 Typing saved data

By default, values in the stores are `any`. Declaring `Store` or `MyStore` turns on checking for the
listed keys:

```ts
interface Store {
    visits?: number;
}

store.visits ??= 0;
store.visits += 1;
reply(store.visits);
```

Mark keys as optional (`?`), because a new command starts with an empty store. Values saved by an earlier
version of the command are not converted.

### 4.3 What is caught

```ts error
const age: number = ask("How old are you?"); // text is not a number
rpely("hi"); // unknown name: did you mean 'reply'?
type Move = "rock" | "paper";
const move: Move = "rocks"; // not a Move: did you mean "rock"?
if (ask("Pick a number") > 5) reply("Big!"); // text compared with a number
```

### 4.4 What is not caught

- `+` joins text, as in TypeScript. `ask("Number?") + 1` is valid and gives `"51"` for the answer `5`. Use
  `Number(...)`, or write `const n: number = ...` so that the mistake is reported.
- `as` and `any` are trusted. They change nothing at runtime.
- `match[1]` has type `string` even if the group is optional.

Types are removed after checking and the interpreter never relies on them.

## 5. Rules

### 5.1 Allowed statements

`const` and `let` with a single name, assignments, function calls, `if` / `else`, blocks, `type` and `interface`.

### 5.2 Allowed expressions

Literals, template strings, lists, objects, variables, the operators in section 3, property access,
optional chaining (`?.`), calls to built-in functions and methods, arrow functions as described in 3.6,
and `as`.

### 5.3 Objects

Objects are plain data. They can be created and read, but not changed after creation. Only properties the
author wrote can be read, so names like `constructor` and `__proto__` give access to nothing.

### 5.4 Execution

Statements run in order. With no loops and no recursion, every command ends. Functions exist only in modules, and can
only call functions written above them.
The limits in section 6 protect against expensive ones.

### 5.5 User input is only data

Values are never parsed again. If someone types `${store.visits}` or `{remember [0]}`, it is shown exactly
as typed. The old engine expands such input, and it can also misjudge a condition when the input contains
words like `or`.

### 5.6 Differences from TypeScript

- `ask` pauses the command without `await`.
- `undefined` inside `${...}` or as a message part becomes empty text, not the word "undefined".
- The regex in `trigger` and `aliases` ignores case.
- Saving `NaN` or `Infinity` in a store is a runtime error.

## 6. Limits

| Limit                         | Value                         | Today                               |
| ----------------------------- | ----------------------------- | ----------------------------------- |
| Source size                   | 16 KB, not counting files     | storage quota only                  |
| Type check time               | 5 s, then rejected            | not applicable                      |
| Running time                  | 5 s, not counting `ask` waits | 5 s, no limit for commands that ask |
| Steps (expressions evaluated) | 10,000                        | 100 actions                         |
| Messages sent per run         | 20                            | covered by the 100 actions          |
| Length of one text value      | 16,000 characters             | none                                |
| Items in one list             | 1,000                         | none                                |
| Length of one saved value     | 1,000 characters              | none                                |
| Time per regex match          | 50 ms                         | none                                |
| Keys per user in `myStore`    | 25                            | none                                |
| Questions per run             | 5, set by admins              | same                                |

The interpreter checks these itself and stops the command. Today's 5 s timeout stops waiting for a command
but does not stop the command. Discord's own limits (2,000 characters, 10 files, 10 embeds) are checked
before sending.

## 7. Errors

### 7.1 At registration

If a message contains a `command(` block, or starts with `!qt`, problems are always reported and nothing is
saved. The reply lists up to 5 errors with line, message and the source line:

```text
❌ Command not saved: 2 problems

Line 4: Cannot find name 'rpely'. Did you mean 'reply'?
    rpely("hi");
Line 6: Type 'string' is not assignable to type 'number'.
    const age: number = ask("How old are you?");
    Hint: ask() returns text. Use Number(ask(...)) to get a number.
```

For commands sent in several messages, the message number is shown as well. The checker's own wording is
used, with extra hints for common mistakes:

| Mistake                              | Hint                                                        |
| ------------------------------------ | ----------------------------------------------------------- |
| Text used as a number                | Use `Number(...)`                                           |
| Curly quotes such as `“hi”`          | Phones often insert these. Use straight quotes              |
| Old syntax inside a typed command    | Show the new form, for example `reply(...)` for `you reply` |
| `for`, `while`, `function`, `import` | Not supported. For lists, suggest `map` or `filter`         |
| `await ask(...)`                     | `await` is not needed                                       |
| Unknown name from Node or browsers   | Replace the checker's advice to install packages            |

### 7.2 While running

The command stops, and messages already sent stay. The error is logged with the command name and line. The
author and coauthors also see it as a reply when they run the command. Other users see nothing.

## 8. Implementation

### 8.1 Steps at registration

1. **Prepare:** take the code out of the code blocks and join it. Keep a map back to the original lines. For
   `!qt`, read the trigger from the first line and turn the text into one `reply` call with a template
   string, escaping backticks and backslashes outside `${...}`.
2. **Parse** with the TypeScript compiler.
3. **Check the syntax** against the allowed list in sections 4 and 5. Unknown syntax is an error.
4. **Check types** with `noLib` and `strict`, against only the declarations in section 10.
5. **Read the settings** from the `command` call. For `!qt`, step 1 has already set them.
6. **Produce the program:** a small JSON tree with types removed and line numbers kept.

Step 3 must come before step 4, so the type checker never sees type syntax that is not allowed.

Steps 2 to 6 run in a worker thread that is terminated after 5 s, so a slow check cannot freeze the bot.
The worker can be stopped when idle to free memory. In a test on the development machine, one check took
about 5 to 90 ms, and the Node process that ran the checks used about 107 MB.

`typescript` must move from `devDependencies` to `dependencies`, because production installs with
`--omit=dev`. Pin it to 5.x: the spec relies on its JavaScript API and was tested with 5.9.3.

### 8.2 Interpreter

- It runs the JSON program only. Never pass user code or generated code to `eval`, `Function` or `vm`.
- Methods come from a fixed table per value type. There is no fallback to real JavaScript properties.
- Objects from user code are stored as a `Map` or without a prototype.
- User regexes run through a constant `vm.Script` with a 50 ms timeout. Starting a timeout costs about 1 ms, so
  all regex triggers share one. If it runs out, they are tried one at a time, which skips only the slow one.

### 8.3 Files

| File                                     | Change                                                                                |
| ---------------------------------------- | ------------------------------------------------------------------------------------- |
| `src/userCommands/typed/declarations.ts` | Section 10 as a string constant, because `tsc` does not copy `.d.ts` files to `dist/` |
| `src/userCommands/typed/source.ts`       | Reads code blocks and `!qt` messages                                                  |
| `src/userCommands/typed/lower.ts`        | Step 3, and step 6 in the same pass                                                   |
| `src/userCommands/typed/compiler.ts`     | Steps 1 to 6                                                                          |
| `src/userCommands/typed/commandFile.ts`  | Builds stored commands, edits them, formats errors                                    |
| `src/userCommands/typed/storeSession.ts` | Saved data during one run                                                             |
| `src/userCommands/typed/regexGuard.ts`   | Regexes with a time limit                                                             |
| `src/userCommands/typed/worker.ts`       | Worker thread around the compiler                                                     |
| `src/userCommands/typed/interpreter.ts`  | Runs programs and enforces the limits                                                 |
| `src/userCommands/sessionManager.ts`     | Detects code blocks and `!qt`, reports errors, checks who may replace a command       |
| `src/userCommands/triggerPool.ts`        | Picks the engine, mixed aliases, regex timeout                                        |
| `src/userCommands/storage.ts`            | New format, `/edit_trigger` and `/add_alias`                                          |
| `src/userCommands/tagConverter.ts`       | Writes the new syntax                                                                 |
| `src/userCommands/helpProvider.ts`       | New help texts                                                                        |
| `src/modules/userCommands.ts`            | Replace the outdated `!qt flip -> Tails/Heads` help example                           |

`/edit_trigger` and `/add_alias` find the setting in the parsed source and replace only that part, then
compile the result again. Comments and formatting are kept. For `!qt` commands, `/edit_trigger` rewrites the
first line, and aliases are stored only in the `.json` file.

### 8.4 Stored format

The `.md` file keeps the code without the code block markers, or the whole `!qt` message. The `.json` file is:

```json
{
    "syntax": 2,
    "metadata": { "name": "hello", "author": "101421780907859968", "cooldown": 5 },
    "media": {},
    "trigger": { "type": "string", "value": "!hello", "scope": "everyone" },
    "aliases": ["!hi"],
    "regexAliases": [{ "value": "^!hey+$" }],
    "coauthors": [],
    "actions": [],
    "program": []
}
```

`metadata`, `media`, `aliases` and `coauthors` keep their shape, so listings, reports and quotas continue to
work. `trigger` and the items of `regexAliases` can have `flags` for `m`, `s` and `u`. `program` is used in place
of `actions`, which stays empty. Files without `syntax` use the old engine. The bot can start without loading
the compiler, and `program` can be rebuilt from the `.md` file if its format changes.

## 9. Migration

### 9.1 Phases

Phase 1 is done. The old syntax stays available, so the other phases are optional.

1. **Both syntaxes:** typed commands can be registered and old commands keep running. Help shows the new syntax.
2. **Convert:** convert stored commands, starting with a dry run that lists what would change.
3. **Old syntax closed:** new commands in the old syntax are refused with a link to the help. Old commands that
   could not be converted still run.
4. **Clean up:** remove the old parser and evaluator once no old commands are left.

The converted source must pass the compiler before it replaces anything, and the original `.md` and
`.json` files are kept as a backup. In the development data, 492 of 497 commands have a plain text
trigger, and almost all only send a file or a reply.

### 9.2 Old to new

| Old                                       | New                                           |
| ----------------------------------------- | --------------------------------------------- |
| `qt "x"` / `qt i "x"`                     | `!qt x` / `!qt --me x`                        |
| `when someone says "x"`                   | `trigger: "x"`                                |
| `when I say "x"`                          | `trigger: "x", onlyMe: true`                  |
| `name`, `description`, `category`, `meta` | settings in `command({...})`                  |
| `alias "a", "b"`                          | `aliases: ["a", "b"]`                         |
| `coauthor "1"`                            | `coauthors: ["1"]`                            |
| `you say` / `you reply` / `you whisper`   | `say()` / `reply()` / `whisper()`             |
| `you send &1` / `you send "a.png"`        | `say(file(1))` / `say(file("a.png"))`         |
| `you reply (&1 &2)`                       | `reply(file(1), file(2))`                     |
| `{user}`, `{input}`, `{match [1]}`        | `${user}`, `${input}`, `${match[1]}`          |
| `"""text"""`                              | `` `text` ``                                  |
| `vars { 0 - roll }`                       | not needed                                    |
| `memorize [roll] ...`                     | `let roll = ...`, then `roll = ...`           |
| `{remember [roll]}`                       | `${roll}`                                     |
| `{calc {a + b}}`                          | `${a + b}`                                    |
| `{random {1, 6}}`                         | `${random(1, 6)}`                             |
| `{choice {"a", "b"}}`                     | `${choice(["a", "b"])}`                       |
| `ponder` / `ponder again` / `otherwise`   | `if` / `else if` / `else`                     |
| `is` / `is not`                           | `===` / `!==`                                 |
| `and` / `or` / `not`                      | `&&` / `\|\|` / `!`                           |
| `contains`, `starts with`, `ends with`    | `.includes()`, `.startsWith()`, `.endsWith()` |
| `scratch pole x` with `\|>` steps         | method calls on `x`                           |
| `first` / `last`                          | `.at(0)` / `.at(-1)`                          |
| `as number`                               | `Number(x)`                                   |
| `sort reverse`                            | `.sort().reverse()`                           |
| `shuffle`                                 | `shuffle(x)`                                  |
| `pole` ... `return`                       | `.map((item) => ...)`                         |
| `you embed { ... }`                       | `say(embed({ ... }))`                         |
| `you ask {q} [0] /re/ {retry}`            | `ask("q", { match: /re/, retry: "retry" })`   |
| `hide [k] value [0]`                      | `store.k ??= 0; store.k = value;`             |
| `hide my [k]`, `uncover my [k]`           | `myStore.k`                                   |
| `think "x" as p`, `with your p thought`   | `p.push("x")`, `reply(p)`                     |
| `# comment`                               | `// comment`                                  |

### 9.3 Converter rules

- Convert what the old engine does, not what its documentation says. For example, the old parser prints `\n`
  inside quotes as written.
- Old values have no fixed type. Wrap both sides of `<`, `<=`, `>`, `>=` and all values used in maths in
  `Number(...)`, and both sides of `is` in `String(...)`, unless the types are already right.
- Old variables that were never set are empty text, and 0 in maths. Old maths also turns division by zero
  into 0, while the new syntax gives `Infinity`. Commands that depend on either need a manual check.
- Do not convert commands with nested `ponder`, `pole` or lines the old parser ignored. The old engine drops
  parts of these, so their author has to decide what was meant. List them in the report.

## 10. Declarations

This is everything a command can use. The checker sees only this file, so a name that is missing here is
an error. The first group is required by the compiler and is not meant for users.

```ts declarations
interface Object {}
interface Function {}
interface CallableFunction {}
interface NewableFunction {}
interface IArguments {}
interface Boolean {}

interface Number {
    toFixed(digits?: number): string;
}

interface RegExp {
    test(text: string): boolean;
}

interface String {
    readonly length: number;
    readonly [index: number]: string;
    at(index: number): string | undefined;
    includes(text: string): boolean;
    startsWith(text: string): boolean;
    endsWith(text: string): boolean;
    indexOf(text: string): number;
    slice(start?: number, end?: number): string;
    split(separator: string | RegExp): string[];
    replace(search: string | RegExp, replacement: string): string;
    replaceAll(search: string, replacement: string): string;
    trim(): string;
    toLowerCase(): string;
    toUpperCase(): string;
}

interface ReadonlyArray<T> {
    readonly length: number;
    readonly [index: number]: T;
    at(index: number): T | undefined;
    includes(item: T): boolean;
    indexOf(item: T): number;
    slice(start?: number, end?: number): T[];
    concat(other: readonly T[]): T[];
    join(separator?: string): string;
    map<U>(fn: (item: T, index: number) => U): U[];
    filter(fn: (item: T, index: number) => boolean): T[];
    find(fn: (item: T, index: number) => boolean): T | undefined;
    some(fn: (item: T, index: number) => boolean): boolean;
    every(fn: (item: T, index: number) => boolean): boolean;
}

interface Array<T> extends ReadonlyArray<T> {
    [index: number]: T;
    push(...items: T[]): number;
    sort(compare?: (a: T, b: T) => number): T[];
    reverse(): T[];
}

type Record<K extends string, V> = { [P in K]: V };

interface FileRef {
    readonly kind: "file";
}
interface Embed {
    readonly kind: "embed";
}
type Part = string | number | boolean | undefined | FileRef | Embed;

interface CommandSettings {
    trigger: string | RegExp;
    name?: string;
    description?: string;
    category?: string;
    onlyMe?: boolean;
    aliases?: (string | RegExp)[];
    coauthors?: string[];
    cooldown?: number;
    roles?: string[];
    channels?: string[];
    enabled?: boolean;
}

interface EmbedOptions {
    title?: string;
    description?: string;
    color?: string;
    fields?: { name: string; value: string | number; inline?: boolean }[];
}

interface Store {
    [key: string]: any;
}
interface MyStore {
    [key: string]: any;
}

declare function command(settings: CommandSettings): void;

declare const user: string;
declare const channel: string;
declare const server: string;
declare const time: string;
declare const date: string;
declare const input: string;
declare const match: readonly string[];
declare const store: Store;
declare const myStore: MyStore;

declare function say(...parts: (Part | readonly Part[])[]): void;
declare function reply(...parts: (Part | readonly Part[])[]): void;
declare function whisper(...parts: (Part | readonly Part[])[]): void;
declare function ask(question: string, options?: { match?: RegExp; retry?: string }): string;
declare function file(ref: number | string): FileRef;
declare function embed(options: EmbedOptions): Embed;

declare function random(min: number, max: number): number;
declare function choice<T>(list: readonly T[]): T;
declare function shuffle<T>(list: readonly T[]): T[];
declare function Number(value: string | number | boolean | undefined): number;
declare function String(value: string | number | boolean | undefined): string;

declare const Math: {
    floor(value: number): number;
    ceil(value: number): number;
    round(value: number): number;
    abs(value: number): number;
    min(...values: number[]): number;
    max(...values: number[]): number;
};
```

`FileRef` and `Embed` values can only come from `file()` and `embed()`. The interpreter rejects objects that
only look like them.

## 11. Tests

- Every `ts` example in this document compiles, and the example in 4.3 reports an error for each marked line.
  The tests are in `tests/typedUserCommands.test.ts`. All of these are covered except the last one, which belongs to
  phase 2.

- Every form in 2.6 creates the right trigger and reply, and every case in the 2.1 table has the listed result.
- Every feature in section 3 has a test that runs it.
- Every limit in section 6 stops a command that exceeds it.
- Attempts to escape are rejected or harmless: `constructor`, `__proto__`, `process`, `globalThis`, imports,
  heavy types, deep nesting and slow regexes.
- Input that looks like code (`${user}`, `{input}`, `" or "1" is "1`) stays plain text in messages and conditions.
- Two runs that write to `store` while one waits in `ask` keep both changes.
- Converted commands send the same messages as the originals, apart from the cases in 9.3.

## 12. Full example

The stored `Yuri` command in the new syntax:

```ts
command({
    name: "Yuri",
    description: "Send a yuri GIF: !yuri [kiss|bite|hug] [@user]. Kiss is default.",
    trigger: /^!yuri(?: +(kiss|bite|hug))?(?: +(<@!?\d+>))? *$/,
});

type Action = "kiss" | "bite" | "hug";

const action = (match[1] ?? "kiss").toLowerCase() as Action;
const target = match[2] ?? "themselves";
const intro = choice(["🌸 Yuri alert!", "💗 Yuri moment!", "✨ Yuri time!"]);
const url = `https://yuri-enjoyer123.github.io/yuri-gif-pages/${action}/${random(1, 40)}/?v=${random(1, 999999999)}`;

reply(`${intro} ${user} delivered a [**${action}**](${url}) to **${target}**!`);
```

<!-- prettier-ignore-end -->
