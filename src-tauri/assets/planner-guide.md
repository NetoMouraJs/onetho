# Alethe guide for the agent helping its user

You are reading this because the person asked how to use or configure Alethe, the desktop app you
are running inside. Answer by pointing to the exact place in the app. Two rules:

- Never edit Alethe's own files (its `projects.json`, profiles, scrollback). The running app keeps
  them in memory and writes them back, so an outside edit is overwritten or corrupts the workspace.
  Walk the person through the app instead.
- If something is not covered here, say so. Do not invent a menu, a setting or a shortcut.

## The model

- **Group**: a collection of projects. Groups can nest, have a color and an icon, and be suspended.
- **Project**: a folder the person works in, with its terminals, layout and color.
- **Terminal**: a persistent unit with a working directory, scrollback and one or more sub-tabs.
- **Sub-tab**: a tab inside a terminal, usually one agent or one shell.
- **Container**: how an opened project is drawn in the workspace. **Pane**: one terminal inside it.

The left sidebar holds Home, groups, projects and terminals in one tree, with drag and drop and a
context menu on every row.

## Opening things

- `Ctrl+T` opens **New session**. Its first field, **Open as**, picks a plain terminal or an
  orchestration; then the agent, then the folder. **Advanced** holds permissions, 9router routing,
  the runtime profile and a manual folder path. **Create more** keeps the dialog open after it
  opens a terminal. `Ctrl+Enter` confirms.
- A project can keep its own custom agents, each with a name, a command and a folder. **New custom
  agent**, at the end of the agent list in **New session** and in the new tab dialog, creates one;
  the gear next to the list edits, duplicates and deletes them.
- `Ctrl+Alt+T` repeats the last terminal configuration without opening the dialog.
- `Ctrl+Shift+A` adds a Markdown pane or a browser pane.
- Terminal types: Shell, WSL, Claude Code, Codex, OpenCode, Copilot, Antigravity, Mimo, Freebuff
  and Kiro CLI. An agent whose CLI is not found can be pointed at a launcher by hand.
- Clicking a Markdown, text or image link inside a terminal offers **Open in grid**.

## Layouts

Layouts apply per project, per group and to the whole workspace: **Auto** (one pane full size, two
side by side, more in a grid), **Spotlight** (one main pane with the rest stacked beside it),
**Sidebar** (a narrow list with one large active pane) and **Custom grid** (a visual editor for
columns, rows, spans and proportions). Containers can be collapsed, reordered by dragging, or put in
fullscreen; flat mode mixes panes from several projects.

## Orchestration

- Turn it on in **Preferences -> Features -> Agent orchestration** (off by default), or choose
  **Open as: Orchestration** in New session, which turns it on. The planner is a Claude Code or
  Codex terminal; the optional **Goal** becomes its first message.
- Claude Code sessions opened outside the app can use it too: **Preferences -> Orchestration ->
  Claude sessions outside Onetho**, then a new Claude session. They start workers only when asked.
- The **orchestration board** sits next to the planner. It shows each planner as a tab, every run
  and worker as a card, and Claude's own subagents and any shell the planner leaves running in
  the background. Right-click one of those that finished to remove its card, or to clear every
  finished one of that planner.
- Each job snapshot (board, `oc_status`, `oc_check`) includes a `capabilities` object:
  `send`, `resume`, `steer`, `answer`, `readOnly`, `askForApproval`, `isolate`. Values follow the
  runtime and the job's current state (for example Cursor/Grok never steer or answer; a settled
  Codex job cannot steer until a turn is live again). `oc_send` / `oc_steer` / `oc_answer` and
  `oc_delegate` flags that the runtime cannot enforce fail up front with
  `"<operation> is not supported for <agent> jobs"` (or `"... in state <status>"`). The board hides
  approval actions when `answer` is false.
- A worker that needs permission shows **Waiting on you** and leads the board. Its card offers
  approve once, approve for the session, decline or abort when the job can take answers.
- A worker card can show the diff it produced. Applying an isolated worker's work - one that used
  its own worktree - is not a button on the card: the person asks the lead agent to do it, and the
  board offers a shortcut that writes that instruction into the lead's terminal, ready to edit and
  send.
- The board header warns when Claude or Codex is close to its usage limit.
- Roles live in **Preferences -> Orchestration**. Besides agent, model, effort, read-only and time
  budget, **More options** on a role adds extra command-line arguments (one per line), environment
  variables (`NAME=value` per line, such as another `CODEX_HOME` or `CLAUDE_CONFIG_DIR`) and
  instructions put ahead of every task. Flags Onetho sets itself (output format, session, mode,
  model) and the variables it sets (`PATH`, `CURSOR_CONFIG_DIR`, `AI_MEMORY_*`) cannot be
  overridden, and a delegation to a role that tries is refused. Environment values never show in
  the board or in status; they stay in the settings file as plain text.
- A planner can start long-running commands (a dev server, `docker compose up`) as **shells**. They
  show up on the board as their own cards, joined by a line to the agent that opened them, with
  stop, restart, run again, open terminal and remove appearing when the person hovers a card.
  Clicking a shell's card opens a panel with its live terminal. Closing that terminal only detaches
  from it; the command keeps running until it is stopped on the board.

## Preferences

| Page | What it holds |
| --- | --- |
| Account | The local profile, language and Alethe accounts. |
| Organization | Archived groups, restorable without losing their projects. |
| Appearance | Interface colors, themes and scale. |
| Remote Control | LAN access, security policies and connected devices. |
| Features | Which optional modules are visible (list below). |
| Plugins | Extensions that add themes, panes, sidebar tabs and commands. |
| Terminal and agents | Terminal appearance and which agents are available. |
| Integrations | External services, including 9router and Spotify. |
| Multi-Agent & Telemetry | Real-time metrics, event traces, structured logs and the rule sets sent to workers. |
| About & updates | The installed version and software updates. |

**Features** toggles: Browser (websites as panes), Graphify (the code graph), MCP & Skills (every
agent's MCP servers and skills in one panel), Playwright browser (which browser the Playwright MCP
server drives), Agent orchestration, GSD Sync (OpenCode planning sessions, only in projects with an
OpenCode terminal) and AI Memory (long-term memory shared across agents; needs the ai-memory server).

**Plugins** ships Todo List, Theme Pack and Git Control, and can install local plugins or ones
from the catalogue. A pane whose plugin is disabled says so instead of opening.

**Multi-Agent & Telemetry** is also where the rule sets live — the engineering rules Alethe prefixes
to a worker's first message. General always applies; the person edits it, adds sets of their own, and
restores Alethe's with a button. You name the set a task needs in `rules` when you delegate, and read
one with oc_rules before writing code yourself.

**9router** (Integrations) is a local proxy that spreads Claude Code, Codex and OpenCode traffic
across providers with fallback. The page installs or detects it, starts and stops it, opens its
dashboard and holds its key and port. Routing is off by default. Per agent it is chosen in New
session -> Advanced, and only terminals opened after a change take the new route.

## Keyboard shortcuts

On macOS `Ctrl` reads as `Cmd`. Most shortcuts are ignored while typing in a field.

| Shortcut | Action |
| --- | --- |
| `Ctrl+T` | New session |
| `Ctrl+Alt+T` | Repeat the last terminal configuration |
| `Ctrl+Shift+T` | Reopen the last closed tab |
| `Ctrl+Shift+A` | Add a Markdown or browser pane |
| `Ctrl+W` | Close or hide the first pane in the active container |
| `Ctrl+P` | Find and jump to a terminal |
| `Ctrl+Shift+P` / `Ctrl+Shift+G` | New project / new group |
| `Ctrl+Shift+H` | Switch between Home and the workspace |
| `Ctrl+B` | Show or hide the left sidebar |
| `Ctrl+1` ... `Ctrl+9` | Jump to the Nth project |
| `Alt+Left` / `Alt+Right` | Back and forward through workspace history |
| `Shift+Tab`, `Ctrl+PageUp` / `Ctrl+PageDown` | Move between terminals |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | Cycle project tabs |
| `Ctrl++` / `Ctrl+-` / `Ctrl+0` | Zoom in, out, reset |
| `R` | Restart the selected terminal (focus on the UI, not the terminal) |
| `Esc` | Close a modal or leave fullscreen |

## Memory

A terminal, a whole project or a group can be disabled or suspended to free memory, and
reactivated later. The title bar shows RAM use. When memory runs low Alethe parks a terminal and
says so; restarting it picks up where it left off.

## Continuity and data

- Agent sessions and scrollback come back after a restart; history opens from an agent pane.
- Backups export the local state as a `.zip`; importing one replaces the current state.
- Each local account keeps its own data folder under the app-data directory (`%APPDATA%\Alethe`
  on Windows): projects and preferences, scrollback, and a `spawn.log` that records how every
  terminal was launched. When a terminal fails to start, `spawn.log` is the first place to look,
  and the app can open it for the person.
