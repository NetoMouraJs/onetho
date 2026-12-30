# External Claude orchestration

Claude Code sessions opened outside Onetho can delegate to the running app and see their own
workers and results through the `oc_*` tools. The project's orchestration board shows each session
that has jobs, identified by its folder and a short session ID.

## Turn it on

1. Enable **Agent orchestration** in **Preferences → Features**.
2. In **Preferences → Orchestration → Claude sessions outside Onetho**, turn on **Use Onetho in every
   Claude session**.
3. Start a new Claude Code session, in any folder. Keep Onetho open while using the tools.
4. Ask for it: "use Onetho to…", a worker, a role or a playbook.

**Edit project → MCP & skills** says whether it is on and opens Preferences.

A session opened outside the app uses these tools only when you ask. A large task is not a request.
This is an instruction to Claude, not a lock. To leave one folder out, open `/mcp` in a Claude session
there and disable `onetho`. Claude keeps that choice for the folder, and Onetho never changes it. It
goes by name, so Claude terminals opened inside Onetho in that folder lose the tools too.

## What it writes

The switch writes the `onetho` server to Claude's user scope, `mcpServers` in `~/.claude.json`. The
file is backed up when possible and written in one step; no repository file is edited. Only the
default `~/.claude.json` is updated, so sessions with a different `CLAUDE_CONFIG_DIR` do not get it.
An entry of this installation added by hand counts as on.

| Already there | What happens |
|---|---|
| Entries of this installation under a project, from the earlier switch | They keep working and the page lists them. Turning the switch on or off removes them. Updating Onetho never turns the global one on |
| A global `onetho` entry you wrote | Left untouched, and the switch is blocked |
| An `onetho` entry you wrote under a project | Left untouched. It wins in that project, and the page lists the folder |
| An entry of another Onetho installation | Replaced only when you turn the switch on |

Turning the switch off removes every entry of this installation. Sessions already open keep the
tools until they are closed. Turning Agent orchestration off also disables tool calls from them, and
turning it back on makes those calls available again. If a Claude terminal is opened inside Onetho
while orchestration is off, it can also load this entry. When orchestration is enabled later, that
session behaves as an external session until the terminal is reopened. If the bridge executable is
missing, restart Onetho before turning the switch on.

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
