# User Command Examples

New commands should use the typed syntax. The full description is in
[user_command_typed_syntax-spec.md](user_command_typed_syntax-spec.md). The [old syntax](#old-syntax) keeps
working.

## Typed syntax

<!-- prettier-ignore-start -->

Quick command, without a mention or code block:

```text
!qt ping
Pong! Here is a quick reply, ${user}.
```

Full command. The code block is required:

````md
@Komaru
```ts
command({ name: "DiceRoll", trigger: "!roll", cooldown: 5 });

const roll = random(1, 6);
reply(`🎲 You rolled a **${roll}**! Double is **${roll * 2}**!`);
```
````

Regex trigger with conditions:

```ts
command({ name: "RPS", trigger: /^!rps (rock|paper|scissors)$/ });

type Move = "rock" | "paper" | "scissors";
const beats: Record<Move, Move> = { rock: "scissors", paper: "rock", scissors: "paper" };

const you = match[1].toLowerCase() as Move;
const bot: Move = choice(["rock", "paper", "scissors"]);

if (you === bot) {
    reply(`We both picked **${bot}**. Draw!`);
} else if (beats[you] === bot) {
    reply(`I picked **${bot}**. You win!`);
} else {
    reply(`I picked **${bot}**. I win!`);
}
```

Question and saved data:

```ts
command({ name: "Guess", trigger: "!guess" });

const secret = random(1, 3);
const guess = Number(ask("Pick 1, 2 or 3", { match: /^[123]$/, retry: "Only 1, 2 or 3" }));

myStore.wins ??= 0;
if (guess === secret) myStore.wins += 1;
reply(`It was ${secret}. You have won ${myStore.wins} times.`);
```

Question with reactions, and the caller's picture:

```ts
command({ name: "Profile", trigger: "!profile" });

const answer = askReaction("Show your profile here?", ["✅", "❌"]);
if (answer === "✅") {
    say(embed({ title: caller.displayName, description: `Joined: ${caller.joinedAt ?? "?"}`, thumbnail: caller.avatar }));
}
```

Standard library:

```ts
import { sum } from "std/lists";
import { dice } from "std/random";

command({ name: "Dice", trigger: "!dice" });

const rolls = dice(3, 6);
reply(`${rolls.join(" + ")} = ${sum(rolls)}`);
```

Modules, endpoints and databases are described with examples in
[user_command_extensions-spec.md](user_command_extensions-spec.md).

<!-- prettier-ignore-end -->

## Old syntax

### 1. Quick Command Creation (`qt`)

Simply mention `@Komaru` and send `qt "trigger"` followed by response text (and optional attached media):

```md
@Komaru
qt "ping"
Pong! Here is a quick message response.
```

Author-scoped quick command (only triggers when you say it):

```md
@Komaru
qt i "!myintro"
Hello everyone! I am {user}.
```

---

### 2. Regex Triggers with Capture Groups (`{match [1]}`)

Capture user inputs directly inside regex patterns:

```md
@Komaru
name "RPS"
description "Rock Paper Scissors Game"
when someone says /!rps (rock|paper|scissors)/
you reply "You chose **{match [1]}**! I choose **{choice {"rock", "paper", "scissors"}}**!"
```

---

### 3. Rich Embeds (`you embed`)

Output custom styled Discord embeds:

```md
@Komaru
name "ServerInfo"
description "Displays server info"
when someone says "!serverinfo"
you embed {
title "Server & User Info"
description "Information for {user}"
color "#6a5acd"
field "Channel" - "{channel}"
field "Server" - "{server}"
field "Date" - "{date} {time}"
}
```

---

### 4. Conditionals (`ponder`, `ponder again`, `otherwise`)

Execute actions based on boolean evaluation:

```md
@Komaru
name "PickGame"
description "Evaluates rock paper scissors choice"
when someone says /!pick (rock|paper|scissors)/
ponder {(match [1] is "rock")} {
you reply "You picked rock! I pick paper. I win!"
}
ponder again {(match [1] is "paper")} {
you reply "You picked paper! I pick scissors. I win!"
}
otherwise {
you reply "You picked scissors! I pick rock. I win!"
}
```

---

### 5. String Processing Pipeline (`scratch pole`)

Transform and process text strings:

```md
@Komaru
name "FormatWords"
description "Splits, trims, uppercase and sorts text"
vars {
0 - formatted
}
when someone says "!format"
scratch pole {input}
|> split on " "
|> trim
|> upper
|> sort
|> join on ", "
|> save [formatted]
you reply "Formatted words: **{remember [formatted]}**"
```

---

### 6. Metadata Limits, Aliases & Co-authors

Configure command metadata, aliases, and co-authors:

```md
@Komaru
name "VipAnnouncement"
description "VIP command with cooldown and role limits"
alias "announcement", "viping"
coauthor "101421780907859968"
meta cooldown 10
meta roles vip, admin
meta channels general
meta enabled true
when someone says "!vip"
you say "📣 VIP Announcement triggered by **{user}** at {time} UTC!"
```

---

### 7. Classic Basic Examples

```md
@Komaru
name "hello"
description "Greets the user"
when someone says "hello bot"
you reply "Hello {user}! Welcome to {server}."
```

```md
@Komaru
name "8Ball"
description "Asks the bot a question"
when someone says "/8ball"
you reply {choice {"Without a doubt", "It is certain", "Yes definitely", "Reply hazy try again", "Ask again later", "Don't count on it", "My reply is no"}}
```

```md
@Komaru
name "DiceRoll"
description "Rolls a die and calculates double"
vars {
0 - roll
1 - double
}
when I say "!roll"
memorize [roll] {random {1, 6}}
memorize [double] {calc {remember [roll] * 2}}
you reply "🎲 You rolled a **{remember [roll]}**! Double is **{remember [double]}**!"
```

```md
@Komaru
name "SecretNote"
when someone says "!secret"
you whisper "Psst... {user}, this is a secret message from Komaru!"
you reply "Done!"
```

---

## Utility Commands

- **Interactive Tutorial & System Help:**
    - Slash command: `/user_command_help topic: ponder`
    - Text command: `!cmdhelp ponder`

- **View Raw Definition:**
    - Slash command: `/raw name: 8Ball`
    - Text command: `!raw 8Ball`

- **Edit Command Trigger:**
    - Slash command: `/edit_trigger name: 8Ball new_trigger: /ask`
    - Text command: `!edit_trigger 8Ball /ask`

- **Delete Command:**
    - Slash command: `/delete name: 8Ball`
    - Text command: `!delete 8Ball`

- **View Your Commands:**
    - Slash command: `/mycommands`
    - Text command: `!mycommands`

- **View Someone's Commands:**
    - Slash command: `/usercommands user: @User`
    - Text command: `!usercommands @User`

- **Check Storage Quota Info:**
    - Slash command: `/storage_info`
    - Text command: `!storage_info`

- **Use the Newest Modules in a Command:**
    - Text command: `!cmd_update_imports 8Ball`

- **View Your Daily Budgets:**
    - Text command: `!budget`

- **Databases (list, request, members, tables):**
    - Slash command: `/userdb action:request name: games reason: Scores for my game`
    - Slash command: `/userdb action:add_member name: games user: @User`

- **Report Rule-Breaking Command:**
    - Slash command: `/report_command name: 8Ball reason: Spam`
    - Text command: `!report_command 8Ball Inappropriate content`

- **Add Alias to Command:**
    - Slash command: `/add_alias name: 8Ball alias: ask8ball`
    - Text command: `!add_alias 8Ball ask8ball`

## Admin Moderation Commands

- **Toggle Public Alias Creation:**
    - Slash command: `/set_public_aliases enabled: true`
    - Text command: `!set_public_aliases true`

- **View Open Reports:**
    - Slash command: `/view_reports`
    - Text command: `!view_reports`

- **Dismiss a Report:**
    - Slash command: `/dismiss_report report_id: rep_12345`
    - Text command: `!dismiss_report rep_12345`

- **Wipe All Commands from a User:**
    - Slash command: `/wipe_user_commands user: @User`
    - Text command: `!wipe_user_commands @User`

- **Restrict / Ban User from Creating Commands:**
    - Slash command: `/restrict_user user: @User`
    - Text command: `!restrict_user @User`

- **Lift User Restriction:**
    - Slash command: `/unrestrict_user user: @User`
    - Text command: `!unrestrict_user @User`

- **View Role Storage Config:**
    - Slash command: `/view_storage_config`
    - Text command: `!view_storage_config`

- **View Budgets and Usage:**
    - Slash command: `/usercmd_budget action:view [user: @User]`

- **Convert Legacy Tags to User Commands:**
    - Slash command: `/convert_legacy_tags [tag: <name>] [overwrite: true/false] [category: <cat>]`
    - Text command: `!convert_legacy_tags [tag] [--overwrite] [--category <cat>]`

## Bot Owner Commands

- **Set Role Storage Quota (Bot Owner Only):**
    - Slash command: `/set_role_storage role: vip limit_mb: 10`
    - Text command: `!set_role_storage vip 10`

- **Set Daily Budgets:**
    - Slash command: `/usercmd_budget action:set budget:external amount:50 [role: @Role]`
    - Slash command: `/usercmd_budget action:external name:ext/chess-stats enabled:False`

- **Hand Out Databases:**
    - Slash command: `/userdb action:accept name:games [size_mb: 20] [tables: 3] [rows: 50000]`
    - Slash command: `/userdb action:forget_user user: @User confirm:True`
