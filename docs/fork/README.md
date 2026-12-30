# Onetho — fork notes

Onetho is a fork of [Alethe](https://github.com/Kc1t/alethe-agents) (Kauã Miguel), under the same
**AGPL-3.0-or-later** licence. The Alethe trademark is not licensed by the AGPL (`TRADEMARK.md`), so
the fork has its own name, identifier and icons.

This folder belongs to the fork alone — upstream never touches it, so it never causes merge
conflicts. It starts with this README and grows as needed: when a topic outgrows a section, it gets
its own file here and a line in this index.

- [`CHANGELOG.md`](CHANGELOG.md) — Onetho's releases, each with the upstream code it is built on.
- [`RELEASES.md`](RELEASES.md) — milestones, release candidates, final versions and the local build.
- [`BRANCHES.md`](BRANCHES.md) — GitFlow as Onetho uses it: which branch each change starts from and goes to, and branch naming.
- [`BUILD_CACHE.md`](BUILD_CACHE.md) — the two shared Cargo targets (Normal + buildTest); no per-worktree `target/`.
- [Orchestration board interactions](ORCHESTRATION_BOARD.md) — card controls, terminal navigation and preview updates.
- [External Claude orchestration](EXTERNAL_CLAUDE_ORCHESTRATION.md) — project connection, configuration and session limits.
- [OpenAgentLink integration pilot](OPENAGENTLINK_PILOT.md) — design, implementation phases and acceptance checks.
- [OpenAgentLink pilot backend](OPENAGENTLINK_BACKEND.md) — local pilot configuration and job timeline commands.
- [`brand/`](brand/README.md) — the Onetho mark and icons, and how every bitmap is generated.
- [`UPSTREAM_EVAL_1.7.7.md`](UPSTREAM_EVAL_1.7.7.md) — usefulness and conflict map for syncing
  Alethe 1.7.6 / 1.7.7 into the fork (evaluation only).

## Identity

| | Value | Where |
|---|---|---|
| Name | `Onetho` | `src/lib/brand.ts`, `src-tauri/src/brand.rs` |
| Terminal command | `onetho` | same |
| Identifier | `com.netomoura.onetho` (dev: `com.netomoura.onetho.dev`) | same + `src-tauri/tauri.conf.json`, `tauri.dev.json` |
| Icons | Open orbit ring; sources and how to regenerate in [`brand/`](brand/README.md) | `src-tauri/icons/`, `src-tauri/installer/*.bmp`, `src/assets/theme-icons/`, `src/assets/alethe-mark.svg` |
| Repository | `NetoMouraJs/onetho` | `src/lib/brand.ts`, `plugin_catalog.rs`, `tauri.conf.json` (updater) |
| Version | Own line, from `0.1.0`, with release candidates `X.Y.Z-rcNN` before each tag (see [Releases](#releases)); upstream's version never carries over | `package.json`, `package-lock.json`, `tauri.conf.json`, `Cargo.toml`, `Cargo.lock` (`npm run release` stamps them all) |
| Changelog | [`CHANGELOG.md`](CHANGELOG.md), each release with its upstream base; What's New in `src/lib/forkChangelog.ts` | upstream's `docs/CHANGELOG.md` and `src/lib/changelogData.ts` stay as upstream keeps them |

Translated texts are **not** edited: `translate()` (`src/lib/i18n/index.ts`) swaps "Alethe" for
"Onetho" at runtime, and the remote UI does the same in `src-tauri/remote/app.js`.

## Rules that keep merges cheap

1. **Keep upstream internal identifiers** such as `ALETHE_*`, `alethe:*` keys, `alethe://`
   events, `alethe-plugin:`, `window.alethe`, `.alethe/`, and the `alethe_lib` crate.
   The orchestration MCP is a fork exception. The server is registered as `onetho` and advertises
   `oc_*` tools. It accepts the former `alethe_*` tool names as unlisted compatibility aliases.
2. **Do not edit translation files or upstream docs** to change the brand — use `brand.ts`. The
   exception is a fact that is wrong for Onetho in a page users rely on, such as `docs/PRIVACY.md`.
3. **Keep rebrand commits separate** from features and fixes.
4. **Generic improvements go upstream first** (issue/PR on Kc1t). Once accepted, the fork no longer
   has to carry them. Those PRs follow upstream's own rules in `AGENTS.md`: English only, a
   `docs/CHANGELOG.md` entry, and a `docs/MAC_PORT.md` entry with a `Mac-Port:` trailer.

## Releases

Each version has a GitHub milestone with the issues to close before it is tagged; every installer
built on the way is a release candidate (`X.Y.Z-rcNN`, `npm run release rc`), and the final one is
`X.Y.Z` (`npm run release final`). Each has its own `release/` branch and is tagged on `main`. The whole process, with the local build, is in
[`RELEASES.md`](RELEASES.md).

## Syncing with upstream

```powershell
git fetch --unshallow                       # once: the initial clone has a single commit
git remote add upstream https://github.com/Kc1t/alethe-agents.git
git remote set-url --push upstream no-push  # never push to upstream by accident
git config rerere.enabled true              # remembers resolutions of repeated conflicts
git config merge.ours.driver true           # once per clone: our READMEs win (.gitattributes)
git fetch upstream
git switch -c sync/upstream-X.Y.Z dev       # the PR goes into dev
git merge upstream/main                     # merge, not rebase (public fork)
```

The three READMEs are Onetho's own, and `.gitattributes` keeps our version in a merge. That needs the
`merge.ours.driver` line above in each clone; without it they conflict, and
`git checkout --ours README.md README.pt-BR.md README.zh-CN.md` followed by `git add` on the three
settles it. Upstream's changes to them no longer come in, so read what they did before the merge and copy by hand what also
applies to Onetho:

```powershell
git diff "$(git merge-base dev upstream/main)" upstream/main -- README.md
```

`SECURITY.md`, `CODE_OF_CONDUCT.md`, `CONTRIBUTING.md`, `SHOWCASE.md` and `docs/PRIVACY.md` merge as
usual: change only the lines that are wrong for Onetho. `src/publicPages.test.ts` fails when a merge
brings back upstream's downloads, contacts or sponsor page.

An upstream release changes the version in the five version files: on a conflict there, keep the
fork's version. Its changelog and What's New entries come in untouched; the fork's live in
`CHANGELOG.md` here and in `src/lib/forkChangelog.ts`. A fork release records the upstream base it
ships: `git describe --tags upstream/main` gives the release and the commit.
