# External Claude orchestration

Claude Code sessions opened outside Onetho can delegate to the running app and see their own
workers and results through the `oc_*` tools. The project's orchestration board shows each session
that has jobs, identified by its folder and a short session ID.

## Connect a project

1. Enable Orchestration in Onetho Preferences.
2. Open **Edit project → Agents** and turn on **Orchestration for external Claude sessions**.
3. Start a new Claude Code session in that project. Keep Onetho open while using the tools.

The switch shows the folder Claude uses as its project key. Check this path before enabling or
disabling the connection. Onetho resolves the folder again before writing. If the key changed,
it refuses the write and refreshes the displayed path. Check the new path before trying again.

A saved linked worktree uses the main repository root. If the resolved folder is an Onetho
working copy under `.alethe/worktrees/` or `.alethe/merge-envs/`, the switch shows the copy and
only allows disconnecting an existing entry. A missing project folder blocks the switch.

Enabling the switch immediately writes the `onetho` server to Claude's local MCP scope in
`~/.claude.json`, under `projects.<folder>.mcpServers`. For Git repositories, the key is the
main repository root, so the switch applies to the whole repository, including worktrees and
other Onetho projects within it. Claude treats drive letters as case-sensitive. If a session
opened with a different letter case lacks the tools, first open a Claude session using that
letter case so Claude creates the corresponding key. Then turn the switch off and on again.
Enabling updates the main key and all existing variants. The MCP manager backs up the
configuration when possible and writes it atomically. No repository file is edited. Only the
default `~/.claude.json` is updated, so sessions using a different `CLAUDE_CONFIG_DIR` do not
receive the entry. If the name belongs to an unrelated MCP server, the switch is blocked. If
the entry points to another Onetho installation, explicitly turn on the switch to connect it to
this installation.

Turn off the switch to remove this installation's entry. Start a new Claude session to pick up
the change. Turning Orchestration off in Preferences also disables tool calls from already
connected external sessions. Turning it back on makes those calls available again. If a Claude
terminal is opened inside Onetho while Orchestration is disabled in Preferences, it can also load
the local entry. When Orchestration is enabled later, that session behaves as an external session
until the terminal is reopened. If the bridge executable is missing, restart Onetho before enabling
the switch.

## The `onetho` skill

Optional. Install it in **MCP & skills**, or in **Edit project → MCP & skills**; both install it for
your user, in `~/.claude/skills/onetho`, and add nothing to the repository. It teaches Claude to
choose a role, write a complete request, check the result and release the worker. Ask for Onetho or
type `/onetho` to use it. The tools work without it.

It does not turn the connection on. When the `oc_*` tools are missing, it says where to look.

## Limits

- Claude Code is the only supported external planner. Onetho workers cannot delegate through this
  connection, even when their role allows other MCP tools.
- Any Claude session in an enabled project can launch workers that write files and consume quota.
- Onetho must be open. The bridge reconnects after an app restart, but an old `worker-wait` command
  no longer works; use `oc_status` to inspect saved jobs and `oc_check` for subsequent deliveries.
- Claude's `/clear` changes the session ID. Claude may leave its original MCP process running, so
  the planner keeps its original identity until that process restarts. When the cleared session is
  resumed with its new ID, the new planner can see earlier jobs with the all-planners option in
  `oc_status`.
- `--fork-session` starts a new session and therefore a new planner with its own jobs.
- External planners have no Onetho terminal to reveal or send terminal shortcuts to. A session
  without jobs does not appear as a planner on the board.
- After a session has used a tool, its bridge repeats the registration every 60 seconds. A session
  that has given no sign for 3 minutes counts as closed. Until then, another session cannot steer,
  send to, answer, cancel or release its workers. The same rule applies between terminals opened
  inside Onetho: a closed terminal does not keep its workers, even when scrollback remains. The
  Onetho board can still act on any worker. Reading another session's diff or shell output stays
  allowed. After Onetho opens, saved external sessions count as present for those 3 minutes.
