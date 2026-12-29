# User Commands: Modules, Endpoints, Databases and More

<!-- prettier-ignore-start -->
<!-- Keeps double quotes in the code examples, matching the tables. -->

Ver 0.4

Status: implemented in `src/userCommands/`. Extends `user_command_typed_syntax-spec.md` ("the typed spec"). Everything here
is only for the typed syntax. The old syntax and `!qt` do not change.

## 1. Overview

| Feature            | What it adds                                                               | Section |
| ------------------ | -------------------------------------------------------------------------- | ------- |
| Caller data        | `caller.avatar`, `caller.name`, `caller.displayName` and more              | 3       |
| Reactions as input | `askReaction(...)` waits for the user to react                             | 4       |
| Modules            | Functions that other commands can import, and a standard library           | 5       |
| Endpoints          | Commands that other commands call for data, written by users or in the bot | 6       |
| Budgets            | Limits on how much endpoints and databases can be used, by role            | 7       |
| Databases          | Tables in SQLite databases that the bot owner hands out                    | 8       |

### 1.1 Safety rules

Every feature follows these rules. Section 9 lists the attacks they stop.

1. **No new way to run code.** Everything still goes through the allowed syntax, the type checker and the
   interpreter.
2. **No raw access.** Commands never see a URL, an SQL string, a file path, a token or a Discord object. They
   pass data to a fixed set of functions.
3. **Data from outside is only data.** Endpoint answers, database rows and user names are checked, cut to size and
   made harmless in messages, like user input is today.
4. **Every run still ends.** There are no loops and no recursion, and all code in one run shares the same limits.
5. **Somebody pays.** Work that is expensive for the bot has a budget, and one user cannot use up another
   user's budget.
6. **Approval covers what runs.** Code that was not reviewed never replaces code that was.

## 2. Kinds of commands

The first statement decides the kind. Imports may come before it.

| First statement   | Can be triggered | Can be used by commands | Can send messages or ask |
| ----------------- | ---------------- | ----------------------- | ------------------------ |
| `command({...})`  | Yes              | No                      | Yes                      |
| `module({...})`   | No               | Yes, with `import`      | No                       |
| `endpoint({...})` | No               | Yes, with `call()`      | No                       |

All three are registered the same way: mention the bot and send a code block. They share one list of names, and
quotas, reports and review apply to all of them. To support this, a code block now counts as a command if its first
code after comments and imports is one of the three calls.

`module` and `endpoint` have the settings `name`, `description`, `category`, `coauthors` and `enabled` from the
typed spec. `name` is required. `endpoint` also has `onlyMe`, which limits it to commands owned by its author and
coauthors.

The review list and the approval message show what each command uses: modules, endpoints, tables and saved data.
It also lists the sites that a command links to. Moderators can then see what they are approving.

## 3. Caller data

`caller` describes the person who used the command. `user` stays as it is, and equals `caller.displayName`.

```ts
command({ name: "Me", trigger: "!me" });

say(
    embed({
        title: caller.displayName,
        description: `@${caller.name}, on Discord since ${caller.createdAt}`,
        thumbnail: caller.avatar,
        fields: [{ name: "Joined", value: caller.joinedAt ?? "unknown" }],
    }),
);
```

| Property             | Type                  | Value                                                   |
| -------------------- | --------------------- | ------------------------------------------------------- |
| `caller.id`          | `string`              | User ID                                                 |
| `caller.name`        | `string`              | Account name                                            |
| `caller.displayName` | `string`              | Name shown in this server                               |
| `caller.avatar`      | `string`              | Link to the server picture, or else the profile picture |
| `caller.createdAt`   | `string`              | Date the account was created, `YYYY-MM-DD`              |
| `caller.joinedAt`    | `string \| undefined` | Date the user joined this server, `undefined` in DMs    |

Embeds get two new properties, `thumbnail` and `image`. Both take a file or an `https://` link. Discord loads the
pictures itself, so the author of a command does not get the IP addresses of the people who see them.

**Limits on purpose:**

- Only the caller. A command cannot look up other people.
- Only what every member of the server can already see. Roles, permissions, status and activity are not included.
- Modules and endpoints do not have `caller`. A command has to pass on what they need, so it is visible in its code.
- Names are chosen by users. They are treated as input, and never ping.

## 4. Reactions as input

`askReaction` sends a message, adds the given reactions to it, and waits until the caller clicks one. It returns that
emoji.

```ts
command({ name: "Reset", trigger: "!reset" });

const answer = askReaction("Delete your score?", ["✅", "❌"]);
if (answer === "✅") {
    myStore.score = 0;
    reply("Done.");
} else {
    reply("Nothing was changed.");
}
```

- The question can be text, an embed, or a list of parts, like in `say`.
- The second argument is a written-out list of 1 to 10 different emojis. The checker knows them, so comparing with an
  emoji that is not in the list is an error.
- Custom emojis are written as `<:name:id>` and must be from the server where the command runs.
- No reaction within 60 seconds ends the command, like in `ask`.
- It cannot be used in arrow functions, modules or endpoints.

**Rules:**

- Only the caller's reaction on this one message counts, and only emojis from the list. All others are ignored.
- The bot starts listening before it adds the reactions, so that a quick click is not missed.
- `ask` and `askReaction` share the limit of 5 questions per run. Each question counts as one of the 20 messages.
- A user can have 3 commands waiting at the same time, and the bot 200. More are refused with a message.
- If the message is deleted, or the bot may not add reactions there, the command stops with an error.
- It only works in servers, because the bot does not receive reactions in DMs. The needed intent for servers is
  already on.

## 5. Modules

### 5.1 Writing a module

A module is a set of functions, constants and types. It has no trigger.

```ts module
import { clamp } from "std/math";

module({ name: "levels", description: "Turns points into levels" });

export type Rank = "bronze" | "silver" | "gold";

const POINTS_PER_LEVEL = 100;

export function levelFor(points: number): number {
    return clamp(Math.floor(points / POINTS_PER_LEVEL), 1, 99);
}

export function rankFor(points: number): Rank {
    const level = levelFor(points);
    if (level >= 50) return "gold";
    if (level >= 20) return "silver";
    return "bronze";
}
```

Modules add this syntax. Commands and endpoints cannot define functions, only import them.

- `function` with typed parameters and a typed result. Parameters can be optional or have a default value.
- `return`, together with `const`, `let` and `if` inside functions.
- `export` before a function, `const` or `type`. Everything else stays private.
- At the top level, only `import`, `const`, `type` and `function`. A module has no state of its own.

**A function can only call functions written above it, and a module can only import modules that already exist.**
Neither can therefore call itself, directly or in a circle, and every run still ends.

Modules only calculate. They cannot use `say`, `reply`, `whisper`, `ask`, `askReaction`, `call`, tables, the stores,
`caller`, `input` or `match`. What a module knows comes in as arguments, and what it does comes out as a result. A
module can return embeds, for example, and the command sends them. Importing a module can never make a command
post something, or read or change its data.

### 5.2 Using a module

```ts
import { levelFor, rankFor as rank } from "levels";
import type { Rank } from "levels";
import { ordinal } from "std/format";

command({ name: "Level", trigger: /^!level (\d+)$/ });

const points = Number(match[1]);
const mine: Rank = rank(points);
reply(`You are in your ${ordinal(levelFor(points))} level. Rank: ${mine}`);
```

- Imports come first and name what they need. `import * as` and default imports are not supported.
- A command can import from 10 modules, counting the ones those modules import.
- Module code uses up the steps and time of the command that runs it.

### 5.3 Versions

Every approved change to a module gets a new version number: 1, 2, 3 and so on. **A command keeps the version it was
registered with.** The author of a module can therefore not change what other people's approved commands do.

- `!cmd_update_imports <name>` moves a command to the newest versions. It is checked again, and needs review like any
  other change.
- While a change waits for review, the last approved version stays in use, also for new imports.
- Deleting a module hides it from new imports. Versions that are still in use stay, so other commands do not break.
- If a moderator disables a module, all its versions stop at once, also when only its newest change was waiting for
  review. Commands that use it end with a clear message. Endpoints work the same way.

### 5.4 Standard library

These modules are part of the bot. Names with a slash are reserved for the bot, and users cannot register them.
They are written in the bot's own code as fixed functions, like `Math` is today, which allows things the language
cannot do, such as repeating text. They check the size of a result before they create it, and larger results count as
more steps.

| Module       | Functions                                                                                          |
| ------------ | -------------------------------------------------------------------------------------------------- |
| `std/text`   | `repeat`, `padStart`, `padEnd`, `capitalize`, `titleCase`, `truncate`, `countOf`, `escapeMarkdown` |
| `std/lists`  | `range`, `sum`, `average`, `unique`, `chunk`, `flatten`, `zip`                                     |
| `std/math`   | `clamp`, `roundTo`, `percent`, `sqrt`, `sign`                                                      |
| `std/random` | `chance`, `dice`, `sample`, `weighted`                                                             |
| `std/time`   | `now`, `parseDate`, `formatDate`, `addDays`, `daysBetween`, `timestamp` (Discord's `<t:...>`)      |
| `std/format` | `thousands`, `ordinal`, `duration`, `progressBar`, `textTable`, `bulletList`                       |

The standard library belongs to the bot and is not pinned. Its functions may only change in ways that do not break
existing commands.

## 6. Endpoints

An endpoint is a command that answers other commands with data. Use a module for calculations. Use an endpoint if
the code needs its own saved data, a database, or something outside of Discord.

|              | Module                          | Internal endpoint                 | External endpoint             |
| ------------ | ------------------------------- | --------------------------------- | ----------------------------- |
| Written by   | Anyone, or in the bot           | Anyone                            | Only in the bot's code        |
| Runs         | Inside the command              | By itself, with its author's data | In the bot, using a real API  |
| Has a budget | No                              | Yes                               | Yes, a separate one           |
| Updates      | When the command's author wants | At once, if compatible (6.3)      | With a new version of the bot |

### 6.1 Internal endpoints

```ts endpoint
import { levelFor } from "levels";

endpoint({ name: "xp", description: "Adds points to a user", database: "games" });

interface Request {
    id: string;
    add?: number;
}
interface Response {
    points: number;
    level: number;
}

const players = table("players", { id: "user", points: "number" }, { key: "id" });

if (request.add) players.add(request.id, { points: request.add }, { min: 0 });
const points = players.get(request.id)?.points ?? 0;
respond({ points, level: levelFor(points) });
```

- `Request` and `Response` describe the data. They can contain text, numbers, booleans, lists and objects. `any` and
  `unknown` are not allowed here, because the bot checks real data against these types.
- `request` is what the caller sent. `respond(...)` answers and ends the endpoint. Ending without an answer is an
  error.
- Endpoints can use modules, tables, their own `store`, and other endpoints. They cannot send messages, ask
  questions, or use `myStore`, `caller`, `input` and `match`.
- An endpoint does not learn who called it. The command has to send that, if it wants to.

### 6.2 Calling an endpoint

```ts
command({ name: "Work", trigger: "!work", cooldown: 60 });

const result = call("xp", { id: caller.id, add: random(5, 10) });
reply(`You now have ${result.points} points (level ${result.level}).`);

const rating = call("ext/chess-stats", { username: caller.name }, { fallback: undefined });
if (rating) say(`Your chess rating is ${rating.elo}.`);
```

- The name must be written out, so that the checker knows the types and reviewers can see it.
- `call` waits for the answer. No `await` is needed.
- If the call fails, the command stops with an error. With `fallback`, it continues with that value.
- `call` cannot be used in arrow functions or modules.

**Limits:** 10 calls per run, 16 KB per request or answer, and 3 levels of endpoints that call endpoints. An endpoint
that is already running in the same run cannot be called again, which rules out circles. All endpoints of a run share
the 5 seconds of the command, and each has its own 10,000 steps.

**Checks at runtime:** requests and answers are checked against the types in both directions, because `any` can hide
mistakes from the type checker. Properties that are not in the types are removed.

### 6.3 Changing an endpoint

Callers always use the newest approved version, because an endpoint and its data belong together. A change is refused
if commands of other people use the endpoint and it would break them. These changes are always possible:

- adding an optional property to `Request`
- adding a property to `Response`
- changing the code

For everything else, create an endpoint with a new name.

### 6.4 External endpoints

External endpoints call real APIs. They are files in `src/userCommands/external/`, they are reviewed and deployed like
any other code of the bot, and nothing in Discord can create or change one. Their names start with `ext/`.

```text
{
    name: 'ext/chess-stats',
    description: 'Rating and results of a chess player',
    service: 'the chess website of this bot',
    baseUrl: () => config.env.chessApiBaseUrl,
    cost: 1,
    cacheSeconds: 60,
    callsPerMinute: 20,
    request: [{ n: 'username', s: { t: 'text' } }],
    response: [{ n: 'elo', s: { t: 'number' } }, { n: 'gamesPlayed', s: { t: 'number' } }],
    run: ({ username }, api) => api.get(['games', 'chess', 'players', username, 'stats']),
}
```

Every external endpoint must follow these rules. The shared code in `external/` enforces them:

- **Fixed address.** The host is fixed in the code and only `https` is used. A command can never choose an address, a
  header or a method. Redirects are not followed.
- **Keys stay hidden.** Keys come from `.env` and are never in answers, errors or logs.
- **Only listed properties are returned.** Everything else in the API's answer is dropped, and text is cut to size.
- **Small and quick.** Answers above 256 KB or slower than 4 seconds are stopped.
- **Bot-wide limit.** Each API has a limit per minute for the whole bot, independent of budgets. Equal requests are
  answered from a cache.
- **Read only.** An endpoint that changes something in another service needs a separate design.
- **No personal data by itself.** An external endpoint only gets what is in the request. Its description must say
  which service receives it.
- **Off switch.** The bot owner can turn each one off with `/usercmd_budget`.

The first ones are `ext/chess-stats` and `ext/chess-leaderboard`, because the bot already uses that API.

## 7. Budgets

### 7.1 Who pays

**The owner of the command that a user triggered pays for everything in that run**, including endpoints that call other
endpoints, and their database queries. The owner is the author, not a coauthor and not the person who typed the
trigger.

The other options are open to abuse. If the author of an endpoint paid for the calls it makes, anyone could use up that
author's budget by calling it. If the person who typed the trigger paid, a command could waste its users' budgets.

### 7.2 What it costs

There are three budgets. They count per day and start again at 00:00 UTC.

| Budget      | Used by                     | Cost                                                              | Default per day |
| ----------- | --------------------------- | ----------------------------------------------------------------- | --------------- |
| `endpoints` | Calls to internal endpoints | 1, plus 1 for every 1,000 steps                                   | 100             |
| `external`  | Calls to external endpoints | Set by each endpoint, 1 for both. Answers from the cache are free | 20              |
| `database`  | Queries                     | 1, plus 1 for every 100 rows read and 1 for every 10 rows written | 300             |

- Nothing runs before it is paid. Queries reserve what they may need and get the unused part back. Endpoints pay 1
  at the start and 1 more at every 1,000 steps. Many runs at the same time can therefore not overspend.
- Failed calls cost the same as successful ones.
- One person can use at most 25% of an owner's daily budget. A single user can then not block a popular command for
  everyone. The owner's own use is not limited this way.
- Usage is saved every minute and when the bot stops, so a restart does not give anyone a new budget.

### 7.3 Roles

The bot owner sets budgets per role. If a user has several of these roles, the highest value counts for each budget.
0 turns a budget off.

If none of the user's roles has a budget, the default applies.

Roles are stored **by ID, never by name**. Anyone can create a server with a role called "VIP", but nobody can copy a
role ID. The roles of an owner are looked up in the server that the role belongs to, and remembered for 10 minutes. If
the owner has left that server, the default applies.

Storage quotas now work the same way. Before, they also compared role names.

### 7.4 When it runs out

The command stops, or uses its `fallback`. The user sees when it will work again, at most once per minute and channel.
The owner can check everything with `!budget`, which shows what is left and which commands used the most.

### 7.5 Commands

The bot has about 92 slash commands and Discord allows 100, so there is only one new slash command for this:

| Command                                           | Who       | Effect                                |
| ------------------------------------------------- | --------- | ------------------------------------- |
| `!budget`                                         | Everyone  | Shows the user's own budgets          |
| `/usercmd_budget action:view [user]`              | Admins    | Shows the settings, or a user's usage |
| `/usercmd_budget action:set budget amount [role]` | Bot owner | Sets a budget, for a role or everyone |
| `/usercmd_budget action:remove_role role`         | Bot owner | Removes the budgets of a role         |
| `/usercmd_budget action:external name enabled`    | Bot owner | Turns an external endpoint on or off  |

## 8. Databases

### 8.1 Getting a database

1. A user asks with `/userdb action:request name:games reason:...`. One open request per user is possible.
2. The bot owner accepts with `/userdb action:accept`, and can set the limits, or declines with a reason. Until then,
   nothing is created.
3. The requester becomes the manager of the database, and can add up to 10 members with `/userdb action:add_member`.
   The bot owner can change the limits later with `/userdb action:limits`, and delete a database with
   `action:delete_database`.

Only members can write commands that use the database. A user who is removed keeps their tables, but their commands
can no longer use them.

| Limit                           | Default | Set by                  |
| ------------------------------- | ------- | ----------------------- |
| Size of a database              | 20 MB   | Bot owner, per database |
| Tables per member, per database | 3       | Bot owner, per database |
| Rows per table                  | 50,000  | Bot owner, per database |
| Columns / indexes per table     | 16 / 3  | Fixed                   |
| Length of one text              | 2,000   | Fixed                   |

### 8.2 Defining tables

```ts
command({ name: "Score", trigger: "!score", database: "games" });

const scores = table(
    "scores",
    { id: "user", points: "number", title: "text?" },
    { key: "id", index: ["points"] },
);

scores.add(caller.id, { points: 1 });
const top = scores.find({ orderBy: "points", descending: true, limit: 5 });
reply(top.map((row, i) => `${i + 1}. ${row.title ?? "Player"}: ${row.points}`).join("\n"));
```

- `database` in the settings chooses the database. A command or endpoint can use one.
- Tables are defined at the top level with written-out values. A command can define several.
- Column types are `text`, `number`, `boolean` and `user` (a user ID). A `?` makes a column optional.
- `key` is the column that identifies a row. `index` lists columns that are often searched or sorted.
- The checker knows the columns, so `row.pionts` is an error at registration.

**Tables are created when the command is approved**, at registration for approved creators and otherwise when a
moderator enables it. Creating tables is free. If it is not possible, for example because the table limit is reached,
the command stays off and the reason is shown.

**A table belongs to the author of the command.** All commands and endpoints of that author can use it by defining it
again in the same way. Nobody else can, even in the same database. To share data, write an endpoint, which can decide
what others may read and change.

**Changing a table:** adding an optional column or an index happens on approval. Removing a column or changing its type
is refused. Deleting a command keeps its tables. Their author removes them with `/userdb action:drop_table`, which needs
`confirm:True`. The bot owner can do it for others with `user`.

### 8.3 Queries

There is no SQL in commands. All queries go through these methods:

| Method                                        | Effect                                                                                                                                                     |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get(key)`                                    | One row, or `undefined`                                                                                                                                    |
| `find({ where, orderBy, descending, limit })` | A list of rows. 25 by default, 100 at most                                                                                                                 |
| `count(where?)`                               | Number of rows                                                                                                                                             |
| `insert(row)`                                 | Adds a row. Returns `false` if the key exists                                                                                                              |
| `save(row)`                                   | Adds a row, or replaces the one with this key                                                                                                              |
| `update(key, changes)`                        | Changes some columns. Returns `false` if there is no such row                                                                                              |
| `add(key, amounts, { min, max })`             | Adds to numbers in one step. Creates the row if needed and possible. Returns `false`, and changes nothing, if a result would be outside of `min` and `max` |
| `delete(key)`                                 | Removes one row. Returns `false` if there is none                                                                                                          |
| `deleteWhere(where)`                          | Removes up to 1,000 rows and returns how many                                                                                                              |

`where` compares columns with a value, or with `above`, `below`, `atLeast`, `atMost`, `in` or `startsWith`. All
conditions must be true.

```ts part
const rich = scores.find({ where: { points: { atLeast: 100 } }, limit: 10 });
const paid = scores.add(caller.id, { points: -50 }, { min: 0 });
if (!paid) reply("You need 50 points.");
```

- Use `add` for scores and money. Reading a number and saving it again can lose changes when two people use a command
  at the same moment. `add` cannot.
- **A missing value in `where` is an error.** Otherwise `deleteWhere({ id: undefined })` would match everything. An
  empty `where` is only allowed in `find` and `count`.
- Each method is done completely or not at all, but several calls are not one unit. If a command stops between two
  `add` calls, only the first one counts.
- Rows without a value in an optional column cannot be searched by that column. When sorting, they come last.
- `add` cannot create a row if the table has other required columns. That is an error, so use `insert` first.
- A run can make 20 queries.
- Queries that cannot use the key or an index have to look at every row, and cost accordingly.

### 8.4 Keeping it separate

Tests with the installed Node.js 22.23.3 and its built-in `node:sqlite` module showed:

| Test                                                       | Result                                                    |
| ---------------------------------------------------------- | --------------------------------------------------------- |
| Stopping an endless query by ending its worker thread      | Does not work, it was still running after 5 seconds       |
| Stopping it by ending a separate process                   | Works, in 9 ms                                            |
| Data after ending the process in the middle of a write     | Saved data complete, unfinished write undone, file intact |
| `ATTACH` to a file outside the folder Node.js may write to | **Works**. SQLite ignores Node's permission system        |
| A way to forbid single SQL features (authorizer)           | Not available in this version                             |
| Limiting the size of a database (`max_page_count`)         | Works                                                     |

This leads to the following design:

- **No raw SQL, ever.** Because of `ATTACH`, one SQL string from a user could read or write any file the bot can
  access. The bot builds every statement from the approved table definition. Values are only passed as parameters.
  Table and column names are checked against `^[a-z][A-Za-z0-9_]{0,30}$` when the table is defined, are quoted, and
  never come from data.
- **One separate process** runs all queries. It gets no environment variables, so it has no tokens, and starts with
  Node's `--permission` option and access to the database folder only. This is a second line of defence, not the first.
- **500 ms per query.** If a query takes longer, the process is ended and started again, which took about 50 ms.
  Commands that were waiting get an error.
- **One file per database**, in `data/user_databases/`, named by a generated ID and not by the user's text. Its size is
  limited with `max_page_count`, and tables use SQLite's `STRICT` mode.
- **Few at once.** One query per run and 50 waiting queries in total. More are refused.

`node:sqlite` needs no new dependency, but is still marked as experimental in Node 22. It is used in one file only, so
that it can be replaced. Update Node.js only after running the database tests.

### 8.5 Looking after the data

- **Backups:** a copy of each database that has changed, once per day and kept for 7 days, in
  `data/user_databases/backups/`.
- **Deployment:** `data/user_databases/` is in `.gitignore` and in the excluded folders of `scripts/deploy.ts`.
  Without that, development databases would be copied to production.
- **Deleting a person's data:** columns of type `user` show where IDs are stored. `/userdb action:forget_user`
  lets the bot owner remove all rows of one person in every table, and their values in `myStore`. IDs saved in
  `text` columns are not found, so reviewers should ask for `user`.
- **Wiping:** `/wipe_user_commands` lists the tables that the user still has, and does not delete them.

`/userdb` is the second and last new slash command. It leaves room for about 6 more.

## 9. Possible attacks

| Attack                                                                    | Protection                                                                   |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Get a harmless module approved, then change it                            | Commands keep their version, and changes are reviewed (5.3)                  |
| Register `std/text` or `ext/...` to replace a trusted one                 | Slashes are reserved for the bot (5.4)                                       |
| A module that sends messages or reads the command's data                  | Modules can only calculate (5.1)                                             |
| Endless loops with functions, modules or endpoints that call each other   | Only earlier functions, only existing modules, no circles (5.1, 6.2)         |
| Use up someone's budget through their endpoint                            | The owner of the triggered command pays (7.1)                                |
| Spam a command to use up its owner's budget                               | Cooldown, and 25% per person (7.2)                                           |
| Start many runs at the same moment to overspend                           | Nothing runs before it is paid (7.2)                                         |
| Get a high budget with a role of the same name in another server          | Roles are compared by ID (7.3)                                               |
| Make the bot open internal or harmful addresses                           | Commands cannot choose addresses (6.4)                                       |
| Find out an API key                                                       | Keys are never in answers, errors or logs (6.4)                              |
| SQL injection, or reading files through the database                      | No raw SQL (8.4)                                                             |
| Read or change another user's tables                                      | Tables belong to their author (8.2)                                          |
| Fill the disk                                                             | Limits for size, rows, tables and members (8.1)                              |
| Block the bot with slow queries                                           | Separate process, 500 ms, costs by rows read (8.4, 7.2)                      |
| Delete everything by accident with a missing value                        | Missing values in `where` are errors (8.3)                                   |
| Get free points by using a command twice at the same moment               | `add` with `min` (8.3)                                                       |
| React to someone else's question                                          | Only the caller counts (4)                                                   |
| Keep thousands of questions open                                          | 3 per user and 200 for the bot (4)                                           |
| Collect data about people                                                 | Only the caller's public data, and endpoints are not told who calls (3, 6.1) |
| Use a coauthor's rights to spend the author's budget or read their tables | See below                                                                    |

**Coauthors:** a command always runs with its author's budget and tables. A coauthor may change the code, but cannot
add a `database`, a table or a `call` that was not in the approved version. Only the author can do that. The same is
true for admins who replace a command, unless they take over as its author.

**What remains:**

- A moderator can approve a harmful command by mistake. The list of what a command uses (section 2) helps, and disabling
  it stops it at once.
- The author of an endpoint sees everything that is sent to it. Only send what is needed.
- A command can store what users type. That is true today as well.
- A command can put data into a link or picture address, for example `https://example.com/?text=...`. Discord opens it to
  show a preview, so the owner of that site receives the data. Links in messages can already do this today. The approval
  message therefore lists the sites that a command links to, and says if an address is put together at runtime.

## 10. Changes in the code

| Part                                           | Change                                                                    |
| ---------------------------------------------- | ------------------------------------------------------------------------- |
| `typed/source.ts`                              | Recognize the three kinds, and imports before them                        |
| `typed/lower.ts`, `typed/program.ts`           | Imports, functions, `return`, tables, new built-ins, allowed per kind     |
| `typed/compiler.ts`                            | Add declarations per command (see below), read types for runtime checks   |
| `typed/interpreter.ts`                         | Functions, nested endpoint runs, waiting for calls, queries and reactions |
| `typed/std.ts` (new)                           | Standard library: declarations and functions                              |
| `typed/services.ts` (new)                      | Brings modules, endpoints, budgets and databases together                 |
| `typed/schema.ts` (new)                        | Checking data against types at runtime                                    |
| `typed/library.ts` (new)                       | Versions of modules and endpoints, and who uses them                      |
| `typed/budgets.ts` (new)                       | Paying, daily reset, roles, usage                                         |
| `external/` (new)                              | External endpoints and the shared rules                                   |
| `database/` (new)                              | Process, table definitions, building queries, requests                    |
| `extensionCommands.ts` (new)                   | `/usercmd_budget` and `/userdb`                                           |
| `sessionManager.ts`, `modules/userCommands.ts` | Approval creates tables and versions, new text commands                   |

**Type checking:** a file with `import` is a module for TypeScript, and then `interface Store` would no longer extend
the built-in one. The compiler therefore reads the imports itself, replaces them with spaces, so that line numbers stay
correct, and adds a declaration for each imported name. In the same way, it lists the endpoints that the command uses in
`EndpointList`, which gives `call` its types. The declarations come from exported
functions, whose types must be written out.

**Existing guarantee:** the typed spec says that every command ends because there are no functions. The rules in 5.1
replace that reason.

## 11. Order of work

The parts were built in this order:

1. **Caller data and embed pictures.** Small, no new risks.
2. **Reactions as input.**
3. **Modules and the standard library**, including versions.
4. **Budgets and internal endpoints.** Budgets come first, together with role IDs for storage quotas.
5. **External endpoints**, starting with two for chess.
6. **Databases.** Last, because they need budgets, approval and the most testing.

The tests for all of it, including the attacks in section 9, are in `tests/userCommandExtensions.test.ts`.

## 12. Decisions

Made by the bot owner:

1. The owner of the triggered command pays for everything in a run (7.1).
2. Budgets count per day and are small, because commands are not used that often: 100 / 20 / 300, and 25% per person (7.2).
3. Commands use query methods, never raw SQL (8.3, 8.4).
4. Commands keep their module versions until their author updates them (5.3).
5. Tables are private to their author, also within a shared database (8.2).
6. Moderators can approve commands that create tables, because only the bot owner hands out databases (8.1).
7. The first external endpoints are for chess (6.4).

## 13. New declarations

These are added to the declarations in the typed spec. Which of them a command can use depends on its kind (sections 3
to 8).

```ts declarations
interface Caller {
    readonly id: string;
    readonly name: string;
    readonly displayName: string;
    readonly avatar: string;
    readonly createdAt: string;
    readonly joinedAt: string | undefined;
}
declare const caller: Caller;

interface EmbedOptions {
    thumbnail?: string | FileRef;
    image?: string | FileRef;
}
interface CommandSettings {
    database?: string;
}

declare function askReaction<const T extends readonly string[]>(
    question: Part | readonly Part[],
    emojis: T,
): T[number];

interface LibrarySettings {
    name: string;
    description?: string;
    category?: string;
    coauthors?: string[];
    enabled?: boolean;
}
interface EndpointSettings extends LibrarySettings {
    onlyMe?: boolean;
    database?: string;
}
declare function module(settings: LibrarySettings): void;
declare function endpoint(settings: EndpointSettings): void;

interface Request {}
interface Response {}
declare const request: Request;
declare function respond(response: Response): never;

type TableColumnType =
    | "text" | "number" | "boolean" | "user"
    | "text?" | "number?" | "boolean?" | "user?";
type TableColumns = { readonly [name: string]: TableColumnType };
type TableWithout<T, U> = T extends U ? never : T;
type TableValue<T> = T extends "text" | "user" | "text?" | "user?"
    ? string
    : T extends "number" | "number?"
      ? number
      : boolean;
type TableOptional<C> = { [K in keyof C]: C[K] extends `${string}?` ? K : never }[keyof C];
type TableRow<C> = { [K in TableWithout<keyof C, TableOptional<C>>]: TableValue<C[K]> } & {
    [K in TableOptional<C>]?: TableValue<C[K]>;
};
type TableCondition<V> =
    | V
    | { above?: V; below?: V; atLeast?: V; atMost?: V; in?: readonly V[]; startsWith?: string };
type TableWhere<C> = { [K in keyof C]?: TableCondition<TableValue<C[K]>> };
type TableNumbers<C> = { [K in keyof C]: C[K] extends "number" | "number?" ? K : never }[keyof C];
type TableKey = string | number;

interface Table<C> {
    get(key: TableKey): TableRow<C> | undefined;
    find(query?: {
        where?: TableWhere<C>;
        orderBy?: keyof C;
        descending?: boolean;
        limit?: number;
    }): TableRow<C>[];
    count(where?: TableWhere<C>): number;
    insert(row: TableRow<C>): boolean;
    save(row: TableRow<C>): void;
    update(key: TableKey, changes: { [K in keyof C]?: TableValue<C[K]> }): boolean;
    add(
        key: TableKey,
        amounts: { [K in TableNumbers<C>]?: number },
        limits?: { min?: number; max?: number },
    ): boolean;
    delete(key: TableKey): boolean;
    deleteWhere(where: TableWhere<C>): number;
}
declare function table<const C extends TableColumns>(
    name: string,
    columns: C,
    options: { key: keyof C; index?: readonly (keyof C)[] },
): Table<C>;

interface EndpointList {}
declare function call<N extends keyof EndpointList, F = never>(
    name: N,
    request: EndpointList[N]["request"],
    options?: { fallback: F },
): EndpointList[N]["response"] | F;
```

`EndpointList` is empty here. The compiler adds the request and answer types of each endpoint that a command uses.

<!-- prettier-ignore-end -->
