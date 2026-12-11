# Onetho branches and pull requests

OwnerCode rule of record: `00_policies/client.ownercode.md` in the Memória Base. This file is the
in-repo mirror for anyone cloning the fork.

## Integration lines

| Line | Role |
|---|---|
| **`dev`** | Integration for features and other non-hotfix work. Open feature PRs here. |
| **`main`** | What release candidates and installers are cut from. Bugfix PRs land here first. |

### Features

1. Branch from current `origin/dev`.
2. Open the PR with base **`dev`**.
3. After merge, the change stays on `dev` until a promotion / RC that includes it.

### Bugfixes

1. Branch from current `origin/main`.
2. Open the PR with base **`main`**.
3. After merge, **merge `main` back into `dev`** so feature work does not rebase onto a stale tip.

### Sync `main` → `dev`

Whenever `main` moves ahead of `dev` (fixes, RC stamps, hotfixes), merge `main` into `dev` before
opening or rebasing feature PRs. Do not retarget a feature PR to `main` to “skip” a stale `dev`.

## Branch names

| Kind | Pattern | Example |
|---|---|---|
| Feature | `feat/<issue>-<slug>` or `feat/<slug>` | `feat/84-planner-mcp-cursor-grok` |
| Bugfix | `fix/<issue>-<slug>` | `fix/66-inspector-live-output` |
| Docs | `docs/<issue>-<slug>` | `docs/81-branch-naming` |
| Sync / chore | `chore/<slug>` or `sync/<slug>` | `chore/release-rc06` |

Worktree folders under `.ai/.local/worktrees/` should match the issue when there is one (`ON-84`,
`ON-83`). Agent-generated names (`cursor/…`) are acceptable when the PR still targets the correct
base.

## Releases

Candidates (`X.Y.Z-rcNN`) and finals follow [`RELEASES.md`](RELEASES.md). Promote work from `dev`
into the release line when cutting an RC; do not open ordinary feature PRs against `main`.
