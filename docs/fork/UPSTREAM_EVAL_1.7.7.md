# Upstream sync evaluation — Alethe 1.7.6 / 1.7.7

Evaluation (and sync) branch: `cursor/upstream-to-master-862d`. The trial merge conflict map
below guided the real `merge upstream/main` on this branch.

| | Value |
|---|---|
| Fork base today | Alethe `v1.7.5-1-g960ae96c` (see [`CHANGELOG.md`](CHANGELOG.md)) |
| Upstream tip evaluated | `v1.7.7-1-g836e8f5` (`836e8f55`) |
| Commits to take | 16 on `upstream/main` after `960ae96` |
| Diff size | ~325 files, +4.8k / −12.2k (mostly macOS / dead canvas removal) |
| Content conflicts | **28 paths** (plus 1 modify/delete) |
| Auto-merged | Majority of the 325 files, including WebGL terminals, Agents panel, resource manager |

## Verdict

**Worth syncing.** Upstream 1.7.6–1.7.7 is almost entirely Windows-relevant performance, UX,
and fixes Onetho wants. Removing macOS from the shared Tauri tree also aligns with the fork
(`Mac-Port: n/a`). Conflicts are real but bounded: identity/version files are mechanical; the
hard work is replaying fork-only usage, Codex, diagnostics, and editor preference changes on top
of upstream's new `run_blocking` / lazy-modal / WebGL shapes.

Do **not** treat this as a casual cherry-pick of one or two commits — the useful pieces land
together (shared process snapshot, pressure manager, job-object close, Agents panel, WebGL).

## What upstream brings (usefulness for Onetho)

### High value — take

| Area | Upstream | Why it helps Onetho |
|---|---|---|
| WebGL terminals + leaner re-renders | 1.7.7 | Smoother multi-pane agent output on Windows |
| Shared job feed / cost poller, pause while hidden | 1.7.7 | Less idle CPU; overlaps the fork's usage-cache work |
| Lazy dialogs + Mermaid on demand | 1.7.7 | Faster first window |
| No full-screen blur / sidebar width animation | 1.7.7 | GPU idle cost on Windows |
| Background startup housekeeping | 1.7.7 | Faster cold start |
| Job-object close without `taskkill`, no console flashes | 1.7.7 | Windows-only wins |
| Memory-pressure deadlock fix + private memory | 1.7.7 | Fork already cares about RAM control |
| Off-thread `gh` / `git` with timeout | 1.7.7 | Stops UI freezes |
| Agents panel logos, history clear, per-worker menu, settings modal | 1.7.7 | Direct UX upgrade |
| Title-bar window buttons at any width | 1.7.6 | Windows/Linux fix |
| Updater ACL (download then install) | 1.7.7 | Needed if Onetho keeps Tauri updater |
| Drop AgentCanvasPOC + TokenHud | 1.7.7 | Dead code; fork still touches one canvas hook |
| Drop macOS from this repo | 1.7.7 | Matches Onetho policy |

### Medium / situational

| Area | Note |
|---|---|
| Cloud server URL fix | Useful only if Onetho ships Alethe Cloud sign-in in release builds |
| English-only Rust/error strings | Good; fork still has a few Portuguese error strings in conflict hunks to translate while merging |
| Node 24 pin + AboutPage wait | Fork already pinned Node 24; upstream's comment/About wait is compatible |

### Low / skip or keep fork

| Area | Note |
|---|---|
| Upstream version `1.7.7` | Keep Onetho `0.1.0-rcNN` / product name / identifier on every conflict |
| Upstream What's New / brand strings | Keep `brand.ts` / `forkChangelog.ts`; take upstream `docs/CHANGELOG.md` sections for 1.7.6–1.7.7 as historical upstream notes |
| Discord notify / release workflow wording | Prefer fork CI shape (no macOS); take upstream Node pin if missing |

## Conflict map (merge `main` ← `upstream/main`)

Trial: `git merge --no-commit --no-ff upstream/main` from Onetho `main` at `306c838`.

### Mechanical — keep fork identity

- `package.json` / `package-lock.json` — name + version
- `src-tauri/Cargo.toml` / `Cargo.lock` — version + description/authors
- `src-tauri/tauri.conf.json` — productName, version, identifier
- `docs/CHANGELOG.md` — keep fork Unreleased/0.1.0 notes; **also** take upstream `[1.7.6]` / `[1.7.7]` blocks (do not drop them)
- `.github/workflows/ci.yml` / `release.yml` — comments mostly; keep Windows+Linux-only matrix

### Semantic — must merge carefully (fork features vs upstream refactors)

| Path | Fork side | Upstream side | Suggested resolution |
|---|---|---|---|
| `src-tauri/src/claude_usage.rs` | Plan label + usage backoff / session sources | Keyring wording (no macOS), English | Keep fork plan/usage behaviour; take upstream wording |
| `src-tauri/src/codex_sessions.rs` | `CODEX_HOME`, title cache, spawn_blocking | `run_blocking` helper | Reimplement fork Codex fixes on `run_blocking` |
| `src-tauri/src/agent_events.rs` | Shared Codex MCP scripts dir + spawn_blocking | `run_blocking`, simpler signatures | Keep shared-script behaviour; adopt `run_blocking` |
| `src-tauri/src/diagnostics.rs` | External editor preference (VS Code **or** Cursor) | `open_in_vscode` only | Keep fork launcher preference API |
| `src/components/HomeView/UsageStrip.tsx` | Claude rate-limit UI / relative age | Leaner imports | Keep fork usage UX; fold upstream cleanups |
| `src/hooks/useOrchestratorQuotaWarnings.ts` | Longer quota interval | `startVisibleInterval` + `USAGE_POLL_MS` | Prefer upstream visibility-aware polling; keep fork interval policy if still needed |
| `src/App.tsx` | Eager Dev diagnostics / Audit modals | Lazy `Suspense` mount | Take lazy pattern; keep fork modals behind the same gate |
| `src/components/TitleBar/index.tsx` | `BRAND_NAME` + leftover macOS traffic-light inset | Hard-coded `Alethe`, macOS gone | Keep brand; drop macOS inset with upstream |
| `src/components/TerminalPane/index.tsx` | (5 hunks) fork vs WebGL/perf wiring | WebGL path | Prefer upstream structure; re-apply fork hooks |
| `src/components/TerminalInspector/index.tsx` | Editor preference | Upstream open-in-editor | Keep preference |
| `src/components/modals/AiUsageModal.tsx` | Fork usage sources | Upstream modal | Merge both |
| `src/components/modals/preferences/AboutPage.test.tsx` | Fork version expectations | Upstream wait-for-version | Take upstream wait; assert Onetho version |
| `src-tauri/src/cli_shim.rs` / `projects.rs` / `session_watcher.rs` / `spotify.rs` | Small fork deltas | Perf / English / delete paths | Case-by-case; usually upstream + tiny fork keep |
| `src/App.module.css` / `WorkspaceView.module.css` | Fork CSS | Blur/animation removal | Prefer upstream perf CSS; re-check brand layout |
| `src/components/HomeView/index.tsx` | Fork Home wiring | Upstream Home | Merge |

### Modify/delete

- `src/components/AgentCanvasPOC/hooks/useUsagePolling.ts` — **deleted upstream**, still modified on the fork. Accept deletion; ensure fork usage polling lives only in the shared caches / Home / Agents paths upstream now owns.

## Suggested sync procedure

1. Branch from current `main` (this eval branch or a fresh `sync/upstream-1.7.7`).
2. `git fetch upstream && git merge upstream/main` (merge, not rebase — public fork).
3. Resolve mechanical identity conflicts first (always Onetho version/name/id).
4. Resolve Rust `run_blocking` collisions by keeping fork behaviour on the new helper.
5. Accept AgentCanvasPOC deletion; grep for leftover imports.
6. `npm install` / refresh lockfiles only if needed after `package.json` resolution.
7. Run `npm test`, `npm run lint`, and `npm run build` (i18n check).
8. Record upstream base in [`CHANGELOG.md`](CHANGELOG.md) / What's New: e.g. `v1.7.7-1-g836e8f5`.
9. Do **not** bump Onetho to `1.7.7`; stay on the fork version line.

## Status

The merge of `upstream/main` at `836e8f5` into Onetho `main` was completed on this branch using the
resolution plan above. Re-run the conflict inventory only if upstream moves again before merge.
