<a id="readme-top"></a>

<br />
<div align="center">
  <a href="https://github.com/NetoMouraJs/onetho">
    <img src="./src/assets/theme-icons/elite-indigo.png" alt="Onetho Logo" width="160">
  </a>

  <h1 align="center">Onetho</h1>

  <p align="center">
    <b>The multi-agent coding workspace.</b>
    <br />
    Run Claude Code, Codex, Copilot and your shells side by side — in one local-first desktop app.
    <br />
    <a href="./README.pt-BR.md">Português</a> · <a href="./README.zh-CN.md">中文说明</a>
  </p>

  <p align="center">
    <sub>Onetho is a fork of <a href="https://github.com/Kc1t/alethe-agents">Alethe</a> by Kauã Miguel, under AGPL-3.0-or-later.
    It is not an official Alethe release.</sub>
  </p>

  <p align="center">
    <a href="https://github.com/NetoMouraJs/onetho/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/NetoMouraJs/onetho/ci.yml?branch=main&label=ci&style=flat-square"></a>
    <a href="https://github.com/NetoMouraJs/onetho/releases"><img alt="Latest release" src="https://img.shields.io/github/v/release/NetoMouraJs/onetho?style=flat-square"></a>
    <a href="https://github.com/NetoMouraJs/onetho/blob/main/LICENSE"><img alt="License" src="https://img.shields.io/github/license/NetoMouraJs/onetho?style=flat-square"></a>
    <a href="https://github.com/NetoMouraJs/onetho/graphs/contributors"><img alt="Contributors" src="https://img.shields.io/github/contributors/NetoMouraJs/onetho?style=flat-square"></a>
    <a href="https://github.com/NetoMouraJs/onetho/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/NetoMouraJs/onetho?style=flat-square"></a>
    <a href="https://github.com/NetoMouraJs/onetho/issues"><img alt="Open issues" src="https://img.shields.io/github/issues/NetoMouraJs/onetho?style=flat-square"></a>
  </p>

  <p align="center">
    <a href="https://github.com/NetoMouraJs/onetho/releases">Download</a>
    ·
    <a href="https://github.com/NetoMouraJs/onetho/issues/new?labels=bug">Report Bug</a>
    ·
    <a href="https://github.com/NetoMouraJs/onetho/issues/new?labels=enhancement">Request Feature</a>
    ·
    <a href="./SECURITY.md">Security</a>
    ·
    <a href="./docs/PRIVACY.md">Privacy</a>
    ·
    <a href="#contributing">Contribute</a>
  </p>
</div>

> [!IMPORTANT]
> Onetho is an early release (0.1.0, still in release candidates) for **Windows**. It is free, open
> source and local-first, not local-only: update checks are on by default, and other network features
> are optional or start with an action of yours. See the
> [privacy and data-flow guide](./docs/PRIVACY.md).

## What Onetho is

One agent in one terminal is easy. Five agents across three repositories is the actual job, and that
is where terminal tabs stop working: sessions get lost, MCP servers differ from one agent to the
next, and nobody knows which agent is doing what, where.

**Onetho is a desktop workspace built for that.** Every agent runs in a real terminal (PTY) inside a
persistent project layout, with its own session and history. Around the terminals, Onetho manages
what the agents share (MCP servers, skills, plugins) and lets one agent hand work to others.

It is built with Tauri, Rust, React and `xterm.js`. “Local-first” describes workspace persistence,
not an internet-free guarantee; [`docs/PRIVACY.md`](./docs/PRIVACY.md) lists the network defaults,
credentials and retention.

## What Onetho adds to Alethe

Onetho follows Alethe's code and adds its own work on top, mostly around orchestration:

- **Workers on four agents**: Claude Code, Codex, Cursor and Grok Build, on one board.
- **Roles** with their own agent, model, limits and extra instructions, read-only or able to write.
- **Questions from workers**: a Codex, Claude or writable Grok worker that needs a decision asks the
  planner, waits and carries on.
- **Token limits** per job, per role and per day, off by default.
- **Claude Code sessions opened outside Onetho** can hand work to its workers too.
- **Custom agents per project**, each with its own command and folder.
- **Grok Build usage** next to the other providers, and usage that updates as Claude and Codex work.
- **VS Code or Cursor** opened on a project folder from the app.

The full list, with the Alethe version each release is built on, is in the
[Onetho changelog](./docs/fork/CHANGELOG.md).

## Features

**Workspace**

- Projects and groups organize repositories. A project opens as a container with its own panes, and
  a pane can hold several agents or shells as sub-tabs.
- Auto, spotlight, sidebar and grid layouts.
- Panes for Markdown, files, images, video, diffs and web pages beside the terminals.
- Suspend a group to free memory.

**Sessions**

- Claude Code, Codex, Cursor, OpenCode and Antigravity conversations resume when Onetho reopens.
- **Recent chats** lists earlier conversations and reopens them.
- A Claude Code conversation can continue in Codex, and the other way round, through a context packet
  you review first. Redaction is best effort, so read the packet before starting the other agent.

**MCP servers and skills**

- One panel shows the MCP servers and skills of your coding agents. Search the official MCP registry
  and add a server from there. Onetho backs up an agent's configuration before it writes to it.
- **Graphify** shows a code graph of the project and serves it to the agents over MCP.

**Git**

- Git Control, worktrees for parallel tasks, and a merge panel that can ask an agent to review a
  GitHub pull request in its own worktree. GitHub access goes through your `gh` CLI.

**Plugins**

- Todo List, Git Control and Theme Pack ship with the app. Others come from the catalogue, and each
  package is checked against its published SHA-256. To write or list one, see the
  [plugin guide](./docs/PLUGINS.md).

**Remote Control**

- Follow the agents from your phone, paired by QR code. It is off by default and uses unencrypted
  HTTP/WebSocket transport on the local network, so turn it on only on a network you trust. Clean
  profiles are read-only.

[`docs/FEATURES.md`](./docs/FEATURES.md) goes into detail. It is Alethe's document, so it uses that
name.

## Orchestration

A planner agent splits the work and hands each part to workers that Onetho runs in parallel, up to
four at a time by default. The board shows the state, output and questions of each one, and a job can
run in its own Git worktree.

The planner uses the `oc_*` tools of the `onetho` MCP server, for example `oc_delegate` to start work,
`oc_check` to collect results and `oc_send` to follow up. Claude Code, Codex, Cursor and Grok Build
panes can be planners.

Orchestration is off by default: turn it on in Preferences. Turning it on also turns on usage reading
for Claude, Codex and Grok, because the board uses the quota that is left.

- [Orchestration board](./docs/fork/ORCHESTRATION_BOARD.md)
- [Claude Code sessions opened outside Onetho](./docs/fork/EXTERNAL_CLAUDE_ORCHESTRATION.md)

## Agents

Onetho starts CLIs that you install and sign in to yourself.

| Agent | Command | Resumes after a restart | Usage card | Worker |
|---|---|:-:|:-:|:-:|
| Claude Code | `claude` | ✓ | ✓ | ✓ |
| Codex | `codex` | ✓ | ✓ | ✓ |
| Cursor | `cursor-agent` | ✓ | | ✓ |
| Grok Build | `grok` | | ✓ | ✓ |
| Antigravity | `agy` | ✓ | ✓ | |
| OpenCode | `opencode` | ✓ | | |
| Kimi Code | `kimi` | | ✓ | |
| GitHub Copilot | `copilot` | | | |
| Kiro CLI | `kiro-cli` | | | |
| Codewhale | `codewhale` | | | |
| Mimo | `mimo` | | | |
| Freebuff | `freebuff` | | | |

Plain shells and WSL work too, and you can add your own agents. Usage cards read nothing until you
turn that provider on.

## Install

Download the Windows installer from [Releases](https://github.com/NetoMouraJs/onetho/releases) and
run it. Later versions are offered inside the app.

> [!WARNING]
> The installers are **not code-signed yet**, so Windows may warn about them or quarantine the
> program. Check that the file came from the Releases page above, and do not bypass a warning for a
> copy from anywhere else.

There is no Linux or macOS download. The code builds and is tested on Linux in CI, but no Linux
package is published.

## Terminal command

Install the `onetho` command in **Preferences ▸ Integrations ▸ Terminal command**:

```sh
onetho                 # opens the current folder as a project
onetho ~/some/project  # opens the given folder
```

A folder that is already a project opens that project instead of a second one.

## Run from source

```sh
git clone https://github.com/NetoMouraJs/onetho.git
cd onetho
npm install
npm run app
```

You need Node.js, stable Rust and, on Windows, the Visual Studio Build Tools with the C++ workload.
[`CONTRIBUTING.md`](./CONTRIBUTING.md) has the full setup, including the Linux packages.

## Contributing

Bugs, ideas and pull requests are welcome.

- Report a bug or propose a feature in the [issues](https://github.com/NetoMouraJs/onetho/issues).
- Read [`CONTRIBUTING.md`](./CONTRIBUTING.md) before you write code.
- Report a vulnerability in private, as [`SECURITY.md`](./SECURITY.md) explains.

## Credits

Onetho exists because of [**Alethe**](https://github.com/Kc1t/alethe-agents), created by
[Kauã Miguel](https://github.com/Kc1t) and its
[contributors](https://github.com/Kc1t/alethe-agents/graphs/contributors). Most of the app is their
work. Onetho is maintained by [Neto Moura](https://github.com/NetoMouraJs), and problems in Onetho
belong in this repository, not in Alethe's.

## License

Onetho is distributed under **AGPL-3.0-or-later**, like Alethe. If you distribute a modified version,
or let people use it over a network, you must offer them its source under the same license. See
[`LICENSE`](./LICENSE) and [`NOTICE`](./NOTICE).

The Alethe name, logo and icon belong to Kauã Miguel and are not covered by that license; see
[`TRADEMARK.md`](./TRADEMARK.md). Onetho is not endorsed by, or affiliated with, the Alethe project.
