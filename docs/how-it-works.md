# How shed works

The details behind the [README](../README.md): when a review starts, what the reviewer reads, and how each CLI is stripped.

## When a review starts

| The session ends by | Noticed through |
| --- | --- |
| Quitting Claude Code, `/clear`, `/resume` | `SessionStart` and `SessionEnd` hooks, added for that run only |
| Quitting Pi, `/new`, `/resume`, `/fork` | Pi's `session_shutdown` event, in an extension added for that run only |
| Quitting Codex or OpenCode | The process going away |
| `kill -9`, or closing the terminal, in any CLI | The process going away |

Codex has a session-end hook too, but it skips a new hook until you approve it by hand, and a process ending needs no approval. Starting a new conversation inside Codex or OpenCode is not noticed, so the old one is reviewed after the idle time. The same goes for `/clear` if you have hooks and strip them, because that turns off every hook in the session. Without hooks, a session started with `claude --worktree` is not found at all.

If the same CLI is open twice in one folder and one of them ends without a hook, `shed` cannot tell whose session was whose, so it falls back to the idle time.

## Code first

When the agent worked through a flow by hand, the reviewer puts each step on the highest rung that can do it:

1. **Code**: a script, CLI or MCP server
2. **A decision model**, such as Jev: yes/no, one of a list, or a score
3. **One LLM call**
4. **An agent**: a skill or subagent

It has to say why before it may go below the first rung, and you see that reason when you decide. A script labelled plain code is refused if it calls a model API or CLI that `shed` recognises. The reviewer cannot run what it writes; `shed` only checks that it parses, and only if that language is installed, so read a tool before you accept it. Accepted tools are kept in `~/.shed` and listed in the agent's instructions with their full path.

## Linked sessions

The reviewer can also read subagents, sessions that this one prompted, messaged or mentioned by id, and any session that prompted it. This works across all four CLIs and across folders, so **it can read transcripts from other projects**. Set `reviewer.linkedSessions` to `false` to stop that.

Links come from what the transcripts record: parent ids, session ids, message recipients, and prompts of one session that appear in another's tool calls (`codex exec "..."`, or text sent to another terminal pane). It reads at most 12, two steps out. A session that was not saved, such as `claude --no-session-persistence` or `pi --no-session`, cannot be read. A session that another one started with a single prompt is reviewed as part of that one, not again by itself.

## How each CLI is stripped

| | Instructions | Skills | Added back through |
| --- | --- | --- | --- |
| Claude Code | `CLAUDE_CODE_DISABLE_CLAUDE_MDS`, `claudeMdExcludes` | `skillOverrides` | `--append-system-prompt-file`, `--plugin-dir` |
| Codex | A `CODEX_HOME` of symlinks without `AGENTS.md`, `project_doc_max_bytes=0` | `skills.config` | `developer_instructions`, skills in that home |
| OpenCode | `OPENCODE_DISABLE_PROJECT_CONFIG` and one merged config | `permission.skill` | `instructions`, skills in that config |
| Pi | `--no-context-files` | `--no-skills` | `--append-system-prompt`, `--skill` |

## Limits by CLI

- Claude Code: skills inside enabled plugins still load unless you strip `plugins`. Accepted skills appear as `/shed:<name>`.
- Claude Code: `rm`, `stop`, `attach` and `logs` do not work through `shed`. Run them with `claude` directly.
- Codex: a login kept in the OS keyring belongs to one home folder, and `shed` gives Codex others. If it asks you to log in, set `cli_auth_credentials_store = "file"` in `config.toml` and run `codex login` once. Accepted instructions replace `developer_instructions` from `config.toml`.
- OpenCode: versions without `opencode run --archived` keep each review in your session list, where `opencode -c` can pick it up.
- OpenCode: settings changed from inside a `shed` session are overwritten at the next launch.
- Codex reviews use the model and provider from `config.toml`, but no profile.
- Pi: MCP servers that come from an extension, such as `pi-mcp-adapter`, go away if you strip `plugins`.
- Codex agents in a project's `.codex/agents` and Pi's subagent extensions are not covered by `agents`.
- If you strip `mcps` and keep one server, it is matched by name only. Another repository's server with the same name is let through too.
- Any session opened in the same folder while `shed` is running may be reviewed, even if you started it without `shed`.
- skills.sh is reached through the endpoints its own CLI uses. They are undocumented and could change.

## Files

| Path | What it holds |
| --- | --- |
| `~/.shed/config.json` | Your settings |
| `~/.shed/global/` | What you added back for every project |
| `~/.shed/projects/<name>/` | What you added back for one project, its suggestions and its past reviews |
| `~/.shed/reviewer/<name>/SKILL.md` | Your own version of a reviewer skill, if you made one |

The reviewer has two skills, [skill-writing](../assets/skill-writing/SKILL.md) and [flow-to-code](../assets/flow-to-code/SKILL.md). To change one, copy it to the path above and edit it there.
