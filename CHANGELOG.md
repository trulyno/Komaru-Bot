# Changelog

All notable changes to Komaru the Cat will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Changelog tracking officially began at version 0.4.0.

## [0.7.0] - 2026-12-29

### Added

- Typed syntax for user commands: a small, safe subset of TypeScript with optional types. Commands are written in a code block after mentioning the bot, are checked when they are created, and report mistakes with line numbers. The old syntax keeps working. See `docs/user_command_typed_syntax-spec.md`.
- `!qt <trigger>` creates a quick text or file command without a mention, code block or quotes. `!qt --me <trigger>` makes one that only works for its author.
- More features for commands in the typed syntax. See `docs/user_command_extensions-spec.md`.
    - Modules: functions that other commands import, with versions, and a standard library (`std/text`, `std/lists`, `std/math`, `std/random`, `std/time`, `std/format`). `!cmd_update_imports <name>` moves a command to the newest versions.
    - Endpoints: commands that answer other commands with data. `ext/chess-stats` and `ext/chess-leaderboard` are part of the bot.
    - Databases: tables in SQLite databases that the bot owner hands out with `/userdb`.
    - `askReaction(...)` asks a question that is answered with a reaction.
    - `caller` has the name, display name, picture and dates of the user. Embeds can have an `image` and a `thumbnail`.
- Daily budgets for endpoints, external APIs and databases, by role. `!budget` shows your own, and `/usercmd_budget` is for admins.
- New `!cmdhelp` topics for the typed syntax, and `!cmdhelp old` for the differences from the old one.

### Changed

- If a message matches several user commands, text triggers now win over regex triggers.
- `/convert_legacy_tags` writes commands in the typed syntax. Text in converted tags is always sent as written.
- `typescript` is now a runtime dependency, because it checks user commands.
- Node.js 22.13 or newer is required, because databases use its built-in SQLite.

### Security

- User commands can only be replaced by their author, coauthors and admins. Previously, anyone could replace a command by registering the same name.
- User command names can no longer contain slashes, which allowed files to be written outside the storage folder.
- Regex triggers are stopped after 50 ms, so that a slow one cannot freeze the bot.
- Storage quotas are matched by role ID only. Previously, a role with the same name in another server also counted.

## [0.6.0] - 2026-12-17

### Added

- Chess variants and time controls: `/challenge` accepts `variant` (Standard, King of the Hill, Three-check, Atomic, Antichess, Fog of War) and `time_control` (`M+S`, minutes, or a bullet/blitz/rapid/classical preset, validated against the server's 30 s-180 min / 0-60 s limits). Challenge, match, status, result, and active-match embeds show the variant, clock, and rating pool.
- Chess web-app login: `/chess action:login [match_id]` issues an ephemeral one-time login code/link that seats players automatically in their matches for a 90-day session, a **Log In & Play** button on new matches deep-links players into their seat, and `/chess action:logout` revokes all web sessions.
- Per-pool chess leaderboards and stats: `/chess action:leaderboard` and `/chess action:stats` take `variant` and `speed`; leaderboards add `page`, medals, win rates, and interactive variant/speed menus with previous/next paging; stats list every rated pool.

### Changed

- Live Fog of War matches no longer expose the position, PGN, or last move in `/chess action:status`.
- A failed slash command sync at startup (for example Discord's 100 global command limit) is now logged instead of crashing the bot.
- Elo-tier role rewards use the player's best current rating across all variant/speed pools; the #1 top-player role follows the Standard · Rapid leaderboard.

### Removed

- Duplicate slash commands, to stay under Discord's 100 global slash command limit (now 92):
    - `/chess_stats` and `/chess_leaderboard`: use `/chess action:stats` and `/chess action:leaderboard` (which gains a `page` option).
    - `/login`: use `/gregtower action:login` (or `/chess action:login`; one login covers the whole site).
    - `/legacy_tags`: use `/tags`.
    - `/synccommands`, `/cleancommands`, `/restartbot` and `/stopbot`: use the `!synccommands`, `!cleancommands`, `!restartbot` and `!stopbot` text commands.

### Security

- The `!synccommands`, `!cleancommands`, `!restartbot` and `!stopbot` text commands are now restricted to the bot owner and server Administrators. Previously any member could run them.

## [0.5.1] - 2026-11-26

### Added

- GregTower integration (`gregtower` module) with `/login` and `/gregtower` (`login`, `lobby`, `leaderboard`) commands for issuing ephemeral one-time Discord login codes, creating public or private co-op lobbies, and viewing the Tower Hall of Fame leaderboard via the GregTower API (`GREGTOWER_API_BASE_URL`, `GREGTOWER_BOT_API_KEY`, `GREGTOWER_LOGIN_TTL_SECONDS`).
- Custom Komaru nicknames via `/komaru_nickname` and conversational nickname requests, unlocking at Trusted Friend (20 affinity) so users can set, view, or clear how Komaru addresses them.
- New `/komaru_interact` actions (`belly_rub`, `boop`, `brush`, `cuddle`, `box`) with dedicated mood, happiness, affinity, and overstimulation handling.

### Changed

- Expanded `komaruChat` intent recognition and mood-aware response pools with additional conversational intents (`pspsps`, `rate_thing`, `work_study`, `human_food`, `sing_dance`, `secret_knock`, and new interaction triggers).

## [0.5.0] - 2026-11-23

### Added

- Rule-based Komaru the Cat conversational chatbot (`komaruChat` module) with mood, energy, hunger, and user bond tracking, passive chat triggers, and `/chat`, `/komaru_mood`, `/komaru_interact`, and `/komaru_channel` commands.
- Automatic chess role rewards (`/chess_roles`) supporting first-match roles, #1 top player roles, configurable Elo tier roles (stacked or highest-only), and manual/post-match role syncing.
- Persistence actions (`hide` for global/per-user persistent state, `think` for ephemeral variables, and `expr` for expressions) and interactive user input (`ask` with regex validation and retry prompts) in user commands, along with `/usercmd_persistence_limits` and `/usercmd_input_limit` admin commands.
- Message and media group support in user commands for grouping multiple outputs and attachments.
- Audit log attachment handling: deleted, ghost-pinged, and duplicate-spam messages now include source channel fields, attachment metadata, image previews, and re-uploaded attachments (within size/count limits).
- Support for `<owner/repo#number>` link-only GitHub reference syntax and richer status colors/labels (draft, merged, closed, duplicate, not planned) in GitHub reference embeds.

### Changed

- Reworked the chess module (`/challenge`, `/accept`, `/chess`, `/chess_stats`, `/chess_leaderboard`, `/chess_mod`) to integrate with the external chess web app API (`CHESS_API_BASE_URL`, `CHESS_BOT_API_KEY`, `CHESS_POLL_INTERVAL_SECONDS`) with match polling and web app auth codes.
- Allowed moderators (in addition to administrators and the bot owner) to enable and disable user commands via `/usercmd_enable`, `/usercmd_disable`, `!enable_cmd`, and `!disable_cmd`.
- Updated `scripts/deploy.ts` and `.gitignore` to exclude runtime state and guild-specific configs (`chess`, `tickets`, `reaction_roles`, `color_of_the_day`, `larp_jar`, `komaru_chat`, `user_commands_config`, `modules_config.json`, `github_reference_prefixes.json`, `timezones.json`, `pass_the_tuna` state/config, and `test_*` files) from production sync and git tracking.

## [0.4.0] - 2026-11-13

### Added

- Changelog system and `/changelog` slash & prefix command (`!changelog`) allowing users to inspect the current bot version and query changes from previous versions.
- Legacy tag conversion system (`/convert_legacy_tags`) with full AST/token parsing and migration engine converting legacy tags into modern user commands.
- Automated production deployment pipeline (`scripts/deploy.ts`, `deploy.sh`, `run-prod.sh`) with strict linting, typechecking, test suite verification, and build artifact validation.

### Changed

- Production deployment pipeline configured to strictly exclude dev and test environment user commands from production targets.
- Updated slash command registration and runtime diagnostics.

### Removed

- Deprecated Google Drive backup module and associated services.
