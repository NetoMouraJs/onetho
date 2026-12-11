# Onetho changelog

Onetho's own releases. Each one names the upstream (Alethe) code it is built on; what changed
upstream is in [`docs/CHANGELOG.md`](../CHANGELOG.md), kept as upstream writes it.

The in-app What's New panel reads the same releases from `src/lib/forkChangelog.ts`, with the notes
in every locale under `src/lib/i18n/messages/` (`whatsNew.fork.v<version>.note*`).

## [Unreleased]

## [0.1.0] - 2026-10-19

Upstream base: Alethe 1.7.7 plus upstream `main` up to `836e8f5` (`v1.7.7-1-g836e8f5`).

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

### Changed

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
  the cloud sync gist description. Repositories cloned in the app go to `~/Onetho/<repo>` by default.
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
- The Codex hook and MCP scripts Onetho writes for a planner live in app data, not the temp folder,
  and the orchestrator token is read when they run instead of being written into the scripts
  ([#50](https://github.com/NetoMouraJs/onetho/issues/50)).
- A shell open in the orchestration inspector keeps showing what you type when that shell has no
  workspace tab ([#66](https://github.com/NetoMouraJs/onetho/issues/66)).
- On Windows, a completed worker's result is kept when another process briefly holds the history
  file open, so the next launch does not restore that worker as interrupted
  ([#78](https://github.com/NetoMouraJs/onetho/pull/78)).
