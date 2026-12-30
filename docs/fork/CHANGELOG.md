# Onetho changelog

Onetho's own releases. Each one names the upstream (Alethe) code it is built on; what changed
upstream is in [`docs/CHANGELOG.md`](../CHANGELOG.md), kept as upstream writes it.

The in-app What's New panel reads the same releases from `src/lib/forkChangelog.ts`, with the notes
in every locale under `src/lib/i18n/messages/` (`whatsNew.fork.v<version>.note*`).

## [Unreleased]

### Added

- A workers button on each terminal bar lists that terminal's workers and the project's, and warns
  when one is waiting for an answer. Opening a row shows recent activity, the result, a message, and
  lets you open the worker in a pane or on the board. `Ctrl+Shift+O` opens and closes
  that list
  ([#206](https://github.com/NetoMouraJs/onetho/issues/206)).
- The workers list shows the steps of a Claude worker: how many are done and the current one on the
  row, and all of them when you open it. Claude keeps the checklist when the work has several steps.
  A done step means that the worker says it finished
  ([#213](https://github.com/NetoMouraJs/onetho/issues/213)).
- An optional `onetho` skill for Claude Code, in MCP & skills. It teaches Claude to choose a role, write
  a complete request, check the result and release the worker, and only when you ask for Onetho. It
  installs for your user and adds nothing to the repository
  ([#202](https://github.com/NetoMouraJs/onetho/issues/202)).

### Changed

- One switch in Preferences → Orchestration gives the Onetho tools to every Claude session opened outside
  the app. It replaces the switch in each project, whose connections move to it when you turn it on.
  Edit project → MCP & skills says whether it is on
  ([#202](https://github.com/NetoMouraJs/onetho/issues/202)).
- Claude sessions outside the app start workers only when you ask. Before, they were told to delegate
  large work on their own ([#202](https://github.com/NetoMouraJs/onetho/issues/202)).
- The `alethe` skill is no longer offered. A copy you already installed keeps working and can be
  removed in MCP & skills. Its options in Preferences → Orchestration show only while it is installed
  ([#202](https://github.com/NetoMouraJs/onetho/issues/202)).
- The README, the security and conduct contacts and the contributing guide describe Onetho, with
  credit to Alethe. The Brazilian Portuguese and Chinese READMEs are now short pages
  ([#8](https://github.com/NetoMouraJs/onetho/issues/8)).
- The Sync window no longer has a sponsor button, which opened the sponsor page of Alethe's author
  ([#8](https://github.com/NetoMouraJs/onetho/issues/8)).

### Fixed

- The privacy guide names Onetho's update address and keyring entry, and says that usage reading and
  Discord Rich Presence start off
  ([#8](https://github.com/NetoMouraJs/onetho/issues/8)).
- A project keeps its own folder. It no longer takes the one of a worker, an isolated terminal or a
  shell opened from another project, and Ctrl+Alt+T in another project uses that project's folder.
  Automatic worktrees never create a repository in a folder Onetho only guessed
  ([#191](https://github.com/NetoMouraJs/onetho/issues/191)).
- A worker opens in the right project when Git fails for a moment
  ([#191](https://github.com/NetoMouraJs/onetho/issues/191)).

## [0.1.0] - 2026-12-30

Upstream base: Alethe 1.7.7 plus upstream `main` up to `836e8f5` (`v1.7.7-1-g836e8f5`).

### Added

- Configure reasoning effort for Grok orchestration roles and keep it across worker turns
  ([#161](https://github.com/NetoMouraJs/onetho/issues/161)).
- Its own identity: the name Onetho, the `onetho` terminal command, the `com.netomoura.onetho`
  identifier, and updates from this repository's releases.
- Its own icon, the Open orbit ring, in the executable, the installer, the taskbar and the four
  options of the app icon picker. The workspace empty state and the default profile picture use it
  too.
- Its own version line, starting at 0.1.0, with release candidates (`0.1.0-rcNN`) before the tag.
  The What's New panel lists Onetho's releases first, each with its upstream base, then upstream's.
- A local Dev diagnostics dashboard records Claude and Codex usage refresh attempts and frontend failures with safe metadata, correlation IDs, filters and JSON export.
- Error rows in Dev diagnostics now expand to show their event details and a sanitized frontend stack when available.
- Codex usage updates on every Codex turn, read from the session files Codex already writes, so the
  card no longer waits for the next poll and the API is asked less often. The card says whether its
  reading came from a session or the API, and how old it is.
- Claude usage updates after every response in a Claude terminal Onetho starts, read from the rate
  limits Claude Code passes to its status line, so the card no longer depends on the usage API,
  which often refuses requests. A status line of your own keeps working and shows the same output.
  The card says whether its reading came from a session or the API, and how old it is.
- Preferences can start and stop the AI Memory service and show whether it is running.
- Open a project folder in VS Code or Cursor from Onetho.
- Smoke-test guide in `docs/TESTING.md` (with a pt-BR companion) for mock IPC and PTY checks.
- Planners can delegate read-only reviews to Cursor CLI (`agent: "cursor"` or a Cursor role), follow
  them on the board, and send follow-ups that continue the same Cursor conversation. Cursor workers
  cannot write files, run commands, ask for approval or be steered mid-turn. The folder the planner
  delegates to is trusted for Cursor CLI on its behalf
  ([#11](https://github.com/NetoMouraJs/onetho/issues/11)).
- In Preferences → Orchestration, More options on a role adds extra command-line arguments,
  environment variables and instructions for the workers it starts, on Codex, Claude and Cursor.
  Flags and variables Onetho sets itself cannot be overridden, and environment values never appear
  on the board or in status responses
  ([#72](https://github.com/NetoMouraJs/onetho/issues/72)).
- **Shared usage throttle (#14, first slice).** Claude and Grok usage reads share one request
  throttle. Codex, Antigravity, Kimi, OpenRouter and a shared card shell remain follow-ups.
- **Custom agents per project (#111).** New session and New tab offer agents you save in a project,
  each with its own command and folder; the gear next to the list edits, duplicates and deletes
  them. If the conversation a command names is already open, you go to its tab. `Ctrl+Alt+T` repeats
  a custom agent only in its own project.
- **Attach existing Codex session (#18).** Board action links an idle project Codex session to a new
  `attached` job with the same `threadId`; first follow-up resumes that thread. Survives clear
  finished. No turn on attach, no invented tokens/cost, no Codex file rewrite; duplicate attach
  refused.
- **Interactive shell card preview (#38).** Shell cards open a live xterm overlay outside `.world`,
  so agent TUI menus work on the canvas without zoom breaking clicks; pan/zoom stay intact.
- **Focus in orchestrator (#33).** Claude/Codex terminal actions focus the project's board planner by
  `ptyId`, or link/create a board without duplicating one already open.
- **Two shared Cargo caches.** Documented in [`BUILD_CACHE.md`](BUILD_CACHE.md): **Normal**
  (`src-tauri/target`) for day-to-day and official builds, **buildTest**
  (`.ai/.local/build/buildTest`) for QA/E2E and cargo tests while `tauri dev` holds the Normal
  lock. E2E uses `scripts/with-build-test-target.mjs` instead of a third `target-e2e` directory.
- Per-job capabilities on board and MCP snapshots (#26): each job advertises
  send/resume/steer/answer/readOnly/askForApproval/isolate; unsupported tools and board approval
  actions are refused or hidden with clear messaging.
- Per-role worker MCP access (#74, first slice): Preferences → Orchestration → More options can allow
  MCP tools on a Cursor or Claude role (`allowMcp`). Cursor launches then drop the `Mcp(*:*)` deny and
  pass `--approve-mcps`; Claude without the toggle gets `--disallowedTools mcp__*`. Enabling MCP on
  Grok or Codex roles is refused until those runtimes grow a verified path. Named MCP server
  allowlists and a full allow/deny editor remain follow-ups.
- Per-turn worker runtime manifests (#73): Cursor and Grok workers run on a shared headless transport
  described by built-in manifests (structured argv, output parse, auth stderr mapping, send/resume
  only). No OpenCode/Gemini builtin in this cut — add when those CLIs are low-risk to prove further.
- Writable Cursor and Grok workers as an explicit role option (#85): Preferences can unlock
  read-only for those roles; launches map to Cursor `--force` / Grok `--permission-mode
  bypassPermissions` (never `--yolo` by default). Writable still requires a named role; a redirected
  Cursor→Grok launcher fails with a clear error.
- Grok Build as an orchestration worker runtime (`agent: "grok"`): planners can `oc_delegate` /
  `alethe_delegate` to a Grok role, follow jobs on the board, and resume with `oc_send`. Workers are
  read-only (`--permission-mode plan`); missing CLI/auth fails clearly without exposing credentials.
- Branch guide ([`BRANCHES.md`](BRANCHES.md)): the fork follows GitFlow. Features and bug fixes go to
  `dev`, and `main` only takes releases and hotfixes
  ([#118](https://github.com/NetoMouraJs/onetho/issues/118)).
- Cursor and Grok Build planner panes attach the Onetho orchestration MCP (same `onetho` / `oc_*`
  tools as Claude and Codex) when orchestration is enabled, with per-planner identity for the board.
- Grok Build usage card on the home usage strip and in the AI usage modal, reading the same
  `cli-chat-proxy.grok.com` billing endpoint the official Grok CLI uses (`grok login` credentials in
  `~/.grok/auth.json`). Shows weekly or monthly pool usage, handles sign-in missing, rate limits, and
  manual refresh with throttling like Claude. OIDC access tokens are refreshed through
  `auth.x.ai/oauth2/token` and written back to `auth.json` atomically (same shape as the CLI).
  Orchestrator setup turns Grok usage consent on with Claude and Codex; the Grok topbar pill defaults
  on for new and migrated profiles.
- OpenAgentLink pilot, phases 2 and 3 ([#82](https://github.com/NetoMouraJs/onetho/issues/82)):
  link one managed job to an existing local OAL room, follow the question, the linked reply and
  receipt acknowledgements in the worker inspector, and record a validation decision with an
  evidence reference. The Windows pilot (phase 4) and forwarding a reply to a reviewer (phase 5)
  are not in this cut.
- Preferences can set a token limit per job and per local day, off by default.
  A role can set its own job limit. At 80% the planner is warned once; at the
  limit the worker stops with `token_limit`, and a send to that job is refused
  until the limit is raised. The day limit refuses new jobs and new turns, and
  work already waiting starts when the day changes or the limit is raised
  ([#145](https://github.com/NetoMouraJs/onetho/issues/145)).
- Role settings and the project model list offer the Claude aliases `opus`,
  `sonnet`, `haiku` and `fable`. Each alias follows the current release of that
  family
  ([#152](https://github.com/NetoMouraJs/onetho/issues/152)).
- A worker that cannot continue without a decision can ask the planner, wait, and
  carry on in the same turn. Codex asks with `ask_orchestrator`; Claude and a
  writable Grok use `worker-ask`. The planner answers with `oc_send`, and the
  board shows the question with a reply field
  ([#145](https://github.com/NetoMouraJs/onetho/issues/145)).
- A Claude or Grok planner can run the `worker-wait` command from `oc_delegate` in the
  background and be woken when one of its jobs finishes or blocks, without staying in
  `oc_check`. Other planners get a toast in Onetho. The command prints only job ids and
  states; the report is still read with `oc_check`
  ([#145](https://github.com/NetoMouraJs/onetho/issues/145)).
- Optional OpenAgentLink worker rooms for `oc_send`: when enabled in
  `openagentlink.json`, messages are stored in a dedicated Hub before delivery and
  survive a restart; the option stays off by default. With rooms on, a message can
  reach Claude and Grok during the current turn, up to 8,000 characters, and Codex
  through the turn already running
  ([#145](https://github.com/NetoMouraJs/onetho/issues/145)).
- Preferences can start and stop the configured OpenAgentLink Hub in a board
  terminal owned by Onetho. A custom Hub data folder leaves Start unavailable,
  and Start with Onetho stays off until it is turned on
  ([#136](https://github.com/NetoMouraJs/onetho/issues/136)).
- A planner can stop a shell it opened with `oc_stop_shell`. Opening the same
  command again reuses a running shell only when that planner may own it; a shell
  whose planner is still there stays with its owner
  ([#137](https://github.com/NetoMouraJs/onetho/issues/137)).
- Preferences has an OpenAgentLink page that shows whether setup is ready and
  saves the profile configuration. The Features row links to that page and warns
  while the option is on and setup is not ready
  ([#130](https://github.com/NetoMouraJs/onetho/issues/130)).
- Enable orchestration for Claude sessions opened outside Onetho in Edit project (for Git
  projects, the entire repository and its worktrees). Their jobs appear under distinct session
  names on the project's board, and the connection recovers when Onetho restarts. Orchestration
  must be enabled in Preferences
  ([#163](https://github.com/NetoMouraJs/onetho/issues/163)).
- Claude roles can run read-only workers that read and search files without writing, running
  commands (including git and tests), launching subagents, using the web or accessing MCP. Older
  versions discard read-only Claude roles when loading orchestration settings
  ([#151](https://github.com/NetoMouraJs/onetho/issues/151)).
- Onetho can download and install signed Windows updates from its own GitHub releases.

### Changed

- The installed programs are now `onetho` and `onetho-orchestrator-mcp`. Existing Claude
  connections keep working, and About links to the original Alethe project
  ([#200](https://github.com/NetoMouraJs/onetho/issues/200)).
- Synced with upstream Alethe `v1.7.7-1-g836e8f5` (WebGL terminals, leaner re-renders, Windows
  startup/close fixes, Agents panel upgrades, memory-pressure deadlock fix, dead Agent Canvas and
  macOS tree removed from this repo). Fork identity, usage/Codex fixes, external editor preference
  and Dev diagnostics are kept on top. What changed upstream is in
  [`docs/CHANGELOG.md`](../CHANGELOG.md). Details:
  [`UPSTREAM_EVAL_1.7.7.md`](UPSTREAM_EVAL_1.7.7.md).
- Preferences → About names the fork author, with a link to their GitHub profile, and hides the
  older-version installer, which would install upstream Alethe builds over Onetho.
- Show Onetho, not Alethe, in the text hard-coded outside the translations: the orchestration
  window title, Remote Control errors, the Spotify sign-in page, the Agent Sandbox thread title and
  the cloud sync gist description, the CLI (`onetho --version`, `--help`, `update`), the default
  file names for saved settings, cloud exports and backups, the voice window, and the instructions
  Onetho gives to coding agents. Repositories cloned in the app go to `~/Onetho/<repo>` by default.
- Claude and Codex usage is asked from their APIs every 10 minutes instead of every 5, since the
  sessions push every change in between. Kimi is polled every 5 minutes instead of every minute,
  like Antigravity. A manual refresh still asks right away.
- Worker runtimes share one adapter, so a runtime Onetho does not know fails when the job is
  delegated instead of being launched as Codex
  ([#25](https://github.com/NetoMouraJs/onetho/issues/25)).
- An ai-memory server you already run is left alone. Codex and OpenCode keep your global
  configuration instead of an in-repo block that overrides it, files Onetho still writes into a
  repository stay out of `git status`, and a copy you installed is used before the one Preferences
  installs ([#49](https://github.com/NetoMouraJs/onetho/issues/49)).
- Orchestrator workers start with no ai-memory text injected, including another session's recovery
  snapshot. Builders can still query memory on demand; reviewer and QA workers still have no
  ai-memory tools. Capture still records every worker, with its role and job label
  ([#54](https://github.com/NetoMouraJs/onetho/issues/54)).
- The orchestration MCP server is registered as `onetho`, and its tools use the `oc_` prefix (for
  example `onetho.oc_shell_output`). Calls that still use the `alethe_*` names keep working
  ([#68](https://github.com/NetoMouraJs/onetho/issues/68)).
- Usage cards now show consistent loading, retry and unavailable states for every provider (#14).

### Fixed

- A session can no longer steer, send to, answer, cancel or release a worker that belongs to
  another session still open. The board can still act on any worker. When the owner has closed,
  another session can take the work
  ([#193](https://github.com/NetoMouraJs/onetho/issues/193)).
- Edit project shows its five section tabs with the full names, and saving keeps the post-merge
  action. A project with no saved choice opens on Close agent terminal, matching the merge
  ([#197](https://github.com/NetoMouraJs/onetho/issues/197)).
- Start merge asks for confirmation with the source and target branches, and says when nothing will
  be tested. Deleting an agent worktree says how many files have uncommitted changes, refuses while
  an orchestration worker is using that folder, and warns when an Onetho terminal is open there
  ([#198](https://github.com/NetoMouraJs/onetho/issues/198)).
- Restart no longer gives a worker more access than the job had. If its role can now write and the
  job was read-only, Restart is refused and the reason is shown. A refused Restart leaves the old
  worker running, with its process and its waiting messages
  ([#181](https://github.com/NetoMouraJs/onetho/issues/181)).
- A correction to a Claude worker that has finished starts it again instead of waiting in silence. Two
  corrections in a row arrive together and in order, one that could not be sent is not kept, and none
  is lost when Onetho closes. A message Claude drops, because it was interrupted at once or its
  conversation no longer exists, goes with the correction or back to the queue
  ([#188](https://github.com/NetoMouraJs/onetho/issues/188)).
- A Grok worker that fails because the account has no quota left says so, with the time it resets,
  instead of pointing at the installation and the login. Other Grok and Cursor failures show what the
  CLI said ([#173](https://github.com/NetoMouraJs/onetho/issues/173)).
- Updating from inside the app installs the new version. In 0.1.0-rc08 and 0.1.0-rc09 Onetho
  downloaded the update and closed, but the installer closed with it and nothing was installed.
  Those two versions still have that fault, so 0.1.0-rc10 has to be installed by hand; updates from
  it on install by themselves ([#6](https://github.com/NetoMouraJs/onetho/issues/6)).
- If the installer cannot start, Onetho shows its window again and says that it has to be reopened
  ([#6](https://github.com/NetoMouraJs/onetho/issues/6)).
- Onetho no longer offers Alethe releases as updates. A merge from upstream had replaced
  the update address, the window title and the publisher with those of Alethe
  ([#168](https://github.com/NetoMouraJs/onetho/issues/168)).
- Onetho accepts only updates signed with its own key, no longer the ones Alethe signs
  ([#6](https://github.com/NetoMouraJs/onetho/issues/6)).
- Deleting, resetting, discarding and the other destructive actions ask for confirmation again; they
  ran at once, without the question ([#174](https://github.com/NetoMouraJs/onetho/issues/174)).
- Codex respects `CODEX_HOME`, keeps session titles in sync (including `/rename` from the Codex
  state DB, without injected `# AGENTS.md instructions…` blocks as the name), and caches session
  reads so panes open faster.
- Orchestrator board cards: worker and shell previews allow selecting and copying visible text
  again; opening the inspector is skipped when the click follows a text selection. Codex usage
  backs off cleanly when rate limited.
- A Claude session you named now shows that name.
- The sidebar resize handle shows whenever the resize cursor does.
- Pane headers and sidebar rows now show the same name: a session named with `/rename` comes first,
  then a name you gave the pane or tab, then the automatic title. A late `/rename` is picked up, and
  leaked system reminder text no longer appears as a title.
- Native Claude and Codex subagents no longer stay Running on the orchestration board when their
  stop callback is missed. The board checks the transcript each provider already writes and marks
  the subagent done once it has finished, and Codex retries a hook delivery that fails.
- Onetho no longer keeps hitting the Claude usage service while it rate limits. The orchestrator
  reads usage through the shared cache instead of once a minute per pane, requests are at least
  30 seconds apart, and after a refusal no request goes out until a backoff that grows from one
  minute to fifteen ends, even across restarts. The card says it is rate limited and when it will
  try next, its refresh button stays off until then, a reading kept from before is marked as the
  last reading, and a spinner shows while a read is on its way.
- In Simplified Chinese, relative times under an hour read "minimum value" (`最小值`) instead of
  minutes; they now read `5 分钟`, spaced like days ago.
- The Claude usage card shows your real plan instead of always `max · 5x`. It reads the plan and its
  usage multiplier from the Claude Code sign-in on this machine (`pro`, `max · 5x`, `max · 20x`) and
  shows no plan when the sign-in does not say.
- The Codex hook and MCP scripts Onetho writes for a planner live in app data, not the temp folder,
  and the orchestrator token is read when they run instead of being written into the scripts
  ([#50](https://github.com/NetoMouraJs/onetho/issues/50)).
- A shell open in the orchestration inspector keeps showing what you type when that shell has no
  workspace tab ([#66](https://github.com/NetoMouraJs/onetho/issues/66)).
- On Windows, a completed worker's result is kept when another process briefly holds the history
  file open, so the next launch does not restore that worker as interrupted
  ([#78](https://github.com/NetoMouraJs/onetho/pull/78)).
- `Escape` closes an open list before its dialog
  ([#113](https://github.com/NetoMouraJs/onetho/issues/113)). It also no longer skips the question
  about unsaved changes in Preferences.
- Cards of finished subagents can be removed from the orchestration board
  ([#110](https://github.com/NetoMouraJs/onetho/issues/110)). Their right-click menu now offers
  **Remove** and **Clear finished subagents**, also on a detached board.
- The orchestration board keeps to its own planner
  ([#107](https://github.com/NetoMouraJs/onetho/issues/107)). Work and shells of planners from other
  projects stay off it, a board grouped with a planner never opens on another one, and planners with
  the same name are told apart by a short id.
- Shortcuts the app handles, such as `Ctrl+T`, are no longer also sent to the focused terminal
  ([#114](https://github.com/NetoMouraJs/onetho/issues/114)).
- A message sent to a Grok or Cursor worker that is still waiting for a slot no
  longer replaces its task. The worker starts with the task and gets the message in
  the next turn
  ([#149](https://github.com/NetoMouraJs/onetho/issues/149)).
- A Claude worker that runs several turns now keeps the session cost the CLI
  reports, instead of adding each turn's accumulated cost again
  ([#145](https://github.com/NetoMouraJs/onetho/issues/145)).
- The Grok model list asks the same program the Grok worker starts, including
  `agent-host` when that is the installed launcher. The Cursor model list stays
  empty, without running the launcher, when Cursor was redirected to Grok
  ([#154](https://github.com/NetoMouraJs/onetho/issues/154)).
- Editing a project no longer runs `claude models`, which the Claude CLI does
  not provide
  ([#153](https://github.com/NetoMouraJs/onetho/issues/153)).
- Claude sessions opened in Onetho can be resumed in the background after the app has
  closed ([#159](https://github.com/NetoMouraJs/onetho/issues/159)). Onetho deleted the
  settings file those sessions still point to; it now empties it, and removes emptied
  files after 30 days.
- Workers with the `plan-reviewer`, `coder-reviewer` and `plan-tester` roles no longer
  have ai-memory tools, so reviews and tests stay independent. Grok and Cursor workers
  now get the same ai-memory settings as Codex and Claude, with their role and job label
  ([#157](https://github.com/NetoMouraJs/onetho/issues/157)).
- The Grok model list shows the models the CLI reports
  ([#141](https://github.com/NetoMouraJs/onetho/issues/141)). Banner lines such as the
  sign-in notice are ignored, and the CLI default is left to the role's own default.
- Replies of Grok and Cursor workers keep accented characters on Windows
  ([#142](https://github.com/NetoMouraJs/onetho/issues/142)). The PowerShell wrapper now
  reads the CLI stdout as UTF-8, so text such as "Saída" is no longer stored garbled.
- Codex and Grok terminals with an OpenAgentLink role load the connector on Windows
  ([#126](https://github.com/NetoMouraJs/onetho/issues/126)). Its path was written in a form
  Node.js cannot open, so the agent started without the OpenAgentLink tools.
- The Grok usage card shows your plan and how much of it you used
  ([#128](https://github.com/NetoMouraJs/onetho/issues/128)). Onetho now asks the Grok CLI
  (`grok usage --json`), which reads it with its own sign-in, and only falls back to reading the
  usage service itself when the CLI cannot answer.
- A message sent to a worker that is still waiting is no longer lost when Onetho closes: Restart takes
  it to the new worker. When a worker fails with messages waiting, its report includes them.
  Cancelling a worker discards what it had waiting, whichever agent it runs
  ([#170](https://github.com/NetoMouraJs/onetho/issues/170)).
