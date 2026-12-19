# Onetho branches and pull requests

Onetho follows [GitFlow](https://nvie.com/posts/a-successful-git-branching-model/), with `dev` as its
`develop` branch.

## Branches

| Branch | Starts from | Merges into | Holds |
|---|---|---|---|
| `main` | — | — | Delivered versions only, each one tagged |
| `dev` | — | — | Day-to-day work |
| `feat/…`, `fix/…`, `docs/…`, `chore/…` | `dev` | `dev` | One issue |
| `release/<version>` | `dev` | `main`, then `dev` | Closing a version: version number, notes and fixes |
| `hotfix/<version>` | `main` | `main`, then `dev` | An urgent fix to a delivered version |

**One adaptation:** every release candidate is a delivery of its own (`release/0.1.0-rc07`), instead of
one long `release/0.1.0` branch. `main` therefore holds candidates as well as final versions.

## Rules

- **Bugs go to `dev`**, like features. Only a fix that cannot wait for the next release is a hotfix.
- **A release branch takes only fixes.** New work keeps going into `dev` and waits for the next one.
- **Once merged, a release branch is closed.** A problem found later goes to the next release, or to a
  hotfix.
- **`main` goes back into `dev`** after every release and hotfix. `npm run release` refuses to open a
  release from a `dev` that lacks it.
- **Merge commits, never squash**, for releases and hotfixes, so `main` keeps the history and the tag
  points at what was tried.
- **Issues close on delivery.** `Closes #N` acts when the commit reaches `main`, the default branch, so
  an issue merged into `dev` stays open until its release.

What a release holds is the difference between its branch and `main`:

```powershell
git log --no-merges --oneline origin/main..origin/release/0.1.0-rc07
```

## Branch names

| Kind | Pattern | Example |
|---|---|---|
| Feature | `feat/<issue>-<slug>` | `feat/84-planner-mcp-cursor-grok` |
| Bugfix | `fix/<issue>-<slug>` | `fix/66-inspector-live-output` |
| Docs | `docs/<issue>-<slug>` | `docs/81-branch-naming` |
| Chore | `chore/<issue>-<slug>` | `chore/13-hardcoded-brand` |
| Release | `release/<version>` | `release/0.1.0-rc07` |
| Hotfix | `hotfix/<version>` | `hotfix/0.1.1` |
| Upstream sync | `sync/upstream-<version>`, from and into `dev` | `sync/upstream-1.7.7` |

Worktree folders under `.ai/.local/worktrees/` match the issue when there is one (`ON-84`).
Agent-generated names (`cursor/…`) are acceptable when the PR targets the correct base.

The steps to open, close and tag a release are in [`RELEASES.md`](RELEASES.md).
