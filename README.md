# shed

Your `CLAUDE.md` and skills folder only ever grow. Shed runs your coding agent without them, then helps you add back the parts a real session shows you need.

It works with **Claude Code**, **Codex**, **OpenCode** and **Pi**.

1. **Strip.** `shed claude` starts Claude Code without your instruction files and skills. Your MCP servers stay, and none of your files are changed.
2. **Review.** When you close the session, a reviewer reads it in the background and looks for what went wrong without them.
3. **Decide.** It suggests at most three things to add, each tied to the turns that show the need. You accept or reject each one.

What you accept loads in your next `shed` session, in all four CLIs.

## What it looks like

You ask for the tests to be run. The agent tries `npm`, the project uses `pnpm`, and the rule that says so was stripped. After you close the session, `shed decide` shows:

```text
Use pnpm here  989bf8 · pending
Restore your instructions: ~/.claude/CLAUDE.md#Commands · this project

The agent ran npm first.

  turn 3: use pnpm

  from ~/.claude/CLAUDE.md
  │ ## Commands
  │ 
  │ Use pnpm, never npm.

[a] accept  [g] accept for every project  [e] edit  [r] reject  [s] skip  [q] quit >
```

Accept it and that one section comes back. The rest of the file stays out until a session shows you need it.

## Before you try it

- **It is new.** Starting, stripping and reviewing a short session was checked in the real CLIs (Claude Code 2.1.354, Codex 0.162.1, OpenCode 2.5.1, Pi 1.0.0) against a fake model. How good the suggestions are with a real model is not measured yet.
- **Reviews cost tokens.** Every session you close after getting a reply is reviewed, with the same CLI and account. Skip one with `shed --no-review claude`, or turn reviews off with `shed config reviewer.enabled false`.
- **The reviewer can read other sessions.** That includes subagents and sessions this one worked with, even from other projects. Turn it off with `shed config reviewer.linkedSessions false`.
- **macOS and Linux only.** Windows is not supported.

## Install

You need Git, [Node](https://nodejs.org) 22.18 or later, and at least one of the four CLIs.

```bash
git clone https://github.com/brianjmeier/shed.git
cd shed
npm link
```

`npm link` puts `shed` on your PATH and runs it from this folder, so keep the folder. `git pull` updates it. Installing it with `npm install -g` does not work, because Node does not run TypeScript from inside `node_modules`.

To remove it, run `npm rm -g shed` and delete `~/.shed`.

## Your first session

```bash
cd your-project
shed plan claude    # shows what would be stripped, and starts nothing
shed claude         # work as usual, then quit
shed decide         # go through the suggestions
```

The first launch asks what to strip. Change it later with `shed init`.

Anything after the CLI's name goes to that CLI unchanged, so `shed claude --resume` and `shed codex exec "fix the build"` work as you would expect. To go back to your full setup, run `claude` without `shed`.

## Commands

| Command | What it does |
| --- | --- |
| `shed claude` | Start a stripped session. Also `codex`, `opencode` and `pi` |
| `shed --strip skills,mcps codex` | Strip something different, this time only |
| `shed --no-review pi` | Skip the review, this time only |
| `shed plan claude` | Show what would be stripped, and the exact command |
| `shed decide` | Go through the waiting suggestions |
| `shed review` | Review the latest session in this folder now |
| `shed harness` | List what you have added back |
| `shed restore claude skill:tdd` | Add something back yourself |
| `shed rm skill:tdd` | Take it out again |
| `shed status` | Show recent reviews and open sessions |

## What it can suggest

- **Restore** something you already have. Instruction files are split by heading, so one section can come back alone.
- **Replace a flow with a script**, when the agent worked through fixed steps by hand.
- **Write** a short instructions section or a new skill.
- **Install** a published skill from [skills.sh](https://skills.sh).
- **Connect** an MCP server.

Suggesting nothing is a normal result. Something you rejected is not suggested again.

## Safety

A transcript can contain text written by anyone, so the reviewer is kept on a short leash.

- **It changes nothing itself.** It has no shell, no edit tools and no web access, and cannot use your MCP servers. What it proposes takes effect only when you accept it.
- **It reads little.** It gets the transcripts, the config that was stripped, and the repository's files, except `.env` files and files Git ignores. Outside a Git repository it cannot read project files.
- **You see what you approve.** `shed decide` shows the text or command, lists every file a skill installs, and marks invisible characters. Where it cannot show what something runs, it says so and names the file to read.
- **MCP credentials are masked** before the reviewer sees a server's config. Transcripts are not masked: a secret printed in a session is sent to the model again when that session is reviewed.
- **Shed sends little out.** Reviews go to the model provider your CLI uses. The only other traffic is to skills.sh: searches of up to six plain words, at most five per review, and downloads of skills found that way. Turn that off with `shed config reviewer.searchSkills false`.
- **Everything is stored in `~/.shed`**, which only your user can open.

Read a suggested script before you accept it. The reviewer cannot run it, and shed only checks that it parses.

Found a security problem? Please [report it privately](https://github.com/brianjmeier/shed/security/advisories/new).

## Settings

Change one with `shed config <key> <value>`.

| Key | Default | |
| --- | --- | --- |
| `strip` | `instructions,skills` | Also `commands`, `agents`, `plugins`, `hooks`, `mcps`, or `none` |
| `harness.<name>.strip` | | Replaces `strip` for one CLI |
| `reviewOnExit` | `true` | Review as soon as a session ends |
| `idleMinutes` | `3` | For sessions left open |
| `notify` | `true` | Desktop notification when suggestions arrive |
| `reviewer.enabled` | `true` | |
| `reviewer.harness` | `same` | Or always review with one CLI |
| `reviewer.model` | `null` | Passed to the CLI's `--model` |
| `reviewer.writeSkills` | `true` | May write new skills |
| `reviewer.searchSkills` | `true` | May search [skills.sh](https://skills.sh) |
| `reviewer.writeTools` | `true` | May propose scripts that replace a flow done by hand |
| `reviewer.linkedSessions` | `true` | May read subagents and sessions the reviewed one talked to |
| `reviewer.maxSuggestions` | `3` | Per session |
| `reviewer.timeoutMinutes` | `15` | |

## How it works

[docs/how-it-works.md](docs/how-it-works.md) covers when a review starts, which sessions count as linked, how each CLI is stripped, and the known limits of each.

## Development

```bash
npm install
npm run check    # types and tests
```

There is no build step, and no runtime dependencies. The tests use stand-ins for the CLIs, so they need no account and spend no tokens.

- `src/adapters/` holds everything specific to one CLI.
- `src/links.ts` finds linked sessions.
- `src/reviewer/tools.ts` defines what the reviewer can do.

## License

[MIT](LICENSE)
