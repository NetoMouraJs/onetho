# Build caches — Normal and buildTest

Onetho keeps **at most two** shared Cargo/Tauri output directories. Every worktree
must point at one of them via absolute `CARGO_TARGET_DIR`. Never let a worktree
grow its own `src-tauri/target` (that duplicated ~150 GB on one machine).

| Name | Path (primary checkout) | Use |
|---|---|---|
| **Normal** | `src-tauri/target` | `tauri dev`, day-to-day `cargo`/`tauri build`, official NSIS ([RELEASES.md](RELEASES.md)) |
| **buildTest** | `.ai/.local/build/buildTest` | Installer QA, `cargo test` while Normal holds the Cargo binary, E2E (`npm run test:e2e:build`) |

Both paths sit under the **primary** clone
(`C:\Workspace\Projects\Onetho\onetho` on this machine). Worktrees under
`.ai/.local/worktrees/` reuse them; they do not create a third cache.

## Local helpers (machine B)

Under `.ai/` (gitexcluded locally):

| Script | Target | Purpose |
|---|---|---|
| `onetho-cargo.cmd` | Normal | `cargo …` from any worktree |
| `onetho-qa-cargo.cmd` | buildTest | `cargo …` without fighting `tauri dev` |
| `onetho-installer-qa-build.cmd` | buildTest | QA NSIS via `npm run tauri -- build …` |
| `onetho-native-inspector-build.cmd` | Normal | Smoke binary for the native inspector harness |

Versioned E2E uses `node scripts/with-build-test-target.mjs …`, which sets
`CARGO_TARGET_DIR` to `<repo>/.ai/.local/build/buildTest` and creates the folder
if needed. The WDIO launcher reads the binary from
`.ai/.local/build/buildTest/debug/onetho(.exe)` after `tauri build`, which renames the Cargo
binary. `tauri dev` and a plain `cargo build` still produce `alethe(.exe)`.

## Rules

1. From a feature worktree, always set `CARGO_TARGET_DIR` (or call a helper above).
2. Do not introduce `target-e2e`, `target-test`, or per-worktree `target/` again.
3. Staged installers and evidence stay under `.ai/.local/installers/` and
   `.ai/.local/evidence/` — those are small artifacts, not Cargo caches.
4. Deleting either cache is safe; Cargo regenerates it on the next build.
