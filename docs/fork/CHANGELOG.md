# Onetho changelog

Onetho's own releases. Each one names the upstream (Alethe) code it is built on; what changed
upstream is in [`docs/CHANGELOG.md`](../CHANGELOG.md), kept as upstream writes it.

The in-app What's New panel reads the same releases from `src/lib/forkChangelog.ts`, with the notes
in every locale under `src/lib/i18n/messages/` (`whatsNew.fork.v<version>.note*`).

## [Unreleased]

### Added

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
- Fork branch guide ([`BRANCHES.md`](BRANCHES.md)): features PR to `dev`, bugfixes to `main` with
  merge-back into `dev`, and naming for branches/worktrees.
- Cursor and Grok Build planner panes attach the Onetho orchestration MCP (same `onetho` / `oc_*`
  tools as Claude and Codex) when orchestration is enabled, with per-planner identity for the board.
- Grok Build usage card on the home usage strip and in the AI usage modal, reading the same
  `cli-chat-proxy.grok.com` billing endpoint the official Grok CLI uses (`grok login` credentials in
  `~/.grok/auth.json`). Shows weekly or monthly pool usage, handles sign-in missing, rate limits, and
  manual refresh with throttling like Claude. OIDC access tokens are refreshed through
  `auth.x.ai/oauth2/token` and written back to `auth.json` atomically (same shape as the CLI).
  Orchestrator setup turns Grok usage consent on with Claude and Codex; the Grok topbar pill defaults
  on for new and migrated profiles.

### Changed

- Synced with upstream Alethe `v1.7.7-1-g836e8f5` (WebGL terminals, leaner re-renders, Windows
  startup/close fixes, Agents panel upgrades, memory-pressure deadlock fix, dead Agent Canvas and
  macOS tree removed from this repo). Fork identity, usage/Codex fixes, external editor preference
  and Dev diagnostics are kept on top. Details: [`UPSTREAM_EVAL_1.7.7.md`](UPSTREAM_EVAL_1.7.7.md).

## [0.1.0] - 2026-10-19

Upstream base: Alethe 1.7.5 plus upstream `main` up to `960ae96` (`v1.7.5-1-g960ae96c`).

### Added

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

### Changed

- Synced with upstream Alethe `v1.7.5-1-g960ae96c`; what changed there is in
  [`docs/CHANGELOG.md`](../CHANGELOG.md). Preferences → About names the fork author, with a link to
  their GitHub profile, and hides the older-version installer, which would install upstream Alethe
  builds over Onetho.
- Show Onetho, not Alethe, in the text hard-coded outside the translations: the orchestration
  window title, Remote Control errors, the Spotify sign-in page, the Agent Sandbox thread title and
  the cloud sync gist description. Repositories cloned in the app go to `~/Onetho/<repo>` by default.
- Claude and Codex usage is asked from their APIs every 10 minutes instead of every 5, since the
  sessions push every change in between. Kimi is polled every 5 minutes instead of every minute,
  like Antigravity. A manual refresh still asks right away.

### Fixed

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
