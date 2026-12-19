# Onetho releases — milestones and release candidates

How a version of Onetho goes from a list of issues to a tagged installer. Onetho has its own version
line (from `0.1.0`); upstream's versions never carry over.

## The pieces

| Piece | What it is | Where |
|---|---|---|
| Issue | One per fix or change, in English: Symptom / Cause / Fix / Verification (or Goal / Steps for larger work), ending with `Backlog: ON-NN` | GitHub issues of `NetoMouraJs/onetho` |
| Milestone | One per version (`0.1.0`, `0.2.0`…), holding every issue that has to be closed before the version is tagged | GitHub milestones |
| Release candidate | Every version delivered before the final one: `X.Y.Z-rc01`, `X.Y.Z-rc02`… (two digits), each with its branch `release/X.Y.Z-rcNN` and its tag `vX.Y.Z-rcNN` | `npm run release rc` |
| Final version | `X.Y.Z`, tagged `vX.Y.Z`, built once the milestone is empty | `npm run release final` |
| Release notes | What's New in the app and the fork changelog, both written for `X.Y.Z` (candidates show the notes of the version they lead to) | `src/lib/forkChangelog.ts`, `docs/fork/CHANGELOG.md` |

## 1. Plan the version: milestone and issues

Create the milestone once per version:

```powershell
gh api -X POST repos/NetoMouraJs/onetho/milestones -f title="0.2.0" -f state="open" `
  -f description="Onetho 0.2.0. Installers built before the tag are release candidates (0.2.0-rcNN)."
```

Put each issue that belongs to the version in it, when it is created or later:

```powershell
gh issue create -R NetoMouraJs/onetho --title "..." --label bug --milestone "0.2.0" --body-file issue.md
gh issue edit 12 -R NetoMouraJs/onetho --milestone "0.2.0"
gh issue list -R NetoMouraJs/onetho --milestone "0.2.0" --state all   # what the version holds
```

An issue that slips to a later version moves to that version's milestone.

## 2. Work on the issues

- Commit messages follow the repository's format (`fix(scope): …`, `chore(fork): …`) and name the
  issue: `Closes #N` when the commit finishes it, `Refs #N` when more is to come. After the push, the
  issue lists the commit in its timeline.
- Work goes into `dev` ([BRANCHES.md](BRANCHES.md)). `Closes #N` closes the issue when the release
  that carries the commit reaches `main`, after it was tried in an installed build.

## 3. Deliver a release candidate

When `dev` holds what the candidate should deliver:

1. **Notes.** `src/lib/forkChangelog.ts` needs an entry for `X.Y.Z` (with its upstream base, see
   below) and its `whatsNew.fork.vXYZ.note*` keys in every locale under `src/lib/i18n/messages/`;
   `docs/fork/CHANGELOG.md` gets the same release. Commit them to `dev` first.
2. **Open the release branch**, on a clean `dev` that matches `origin/dev`:

   ```powershell
   npm run release 0.2.0-rc01      # the first candidate of a version
   npm run release rc              # the next one: 0.2.0-rc01 -> 0.2.0-rc02
   npm run release rc -- --dry-run # what it would do, without writing or pushing
   ```

   It creates `release/X.Y.Z-rcNN`, writes the version into the five places it lives
   (`package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`,
   `src-tauri/Cargo.lock`), commits `chore(release): vX.Y.Z-rcNN` and **pushes that branch only**.
3. **Build the installer** from the release branch (see [Local build](#local-build)). The file name
   carries the version: `Onetho_X.Y.Z-rcNN_x64-setup.exe`.
4. **Try it.** Fix what is wrong in the release branch and build again.
5. **Merge into `main`** through a pull request, with a merge commit.
6. **Tag it**, on an up-to-date `main`: `npm run release tag`.
7. **Merge `main` back into `dev`** and delete the release branch. The tag keeps its history.

An urgent fix to a delivered version follows the same steps from `main`: there, `npm run release rc`
(or `patch`) opens `hotfix/<version>` instead.

From an installed build back to its source: the version in Preferences → About gives the tag, and
the tag gives the commit. From an issue forward: use the landed commit in its timeline to find the
**first RC tag that contains it**. This is the RC where the change was first included, regardless of
which RC was planned. Check candidates in order with
`git merge-base --is-ancestor <landed-commit> vX.Y.Z-rcNN` (exit code 0 means included). Once the
tag exists, add a comment to the issue such as `First included in v0.1.0-rc03 (commit <sha>)` and
keep its milestone set to the final version, `0.1.0`. Before any RC includes the commit, leave the
actual RC unrecorded; a planned RC is not evidence of inclusion.

## 4. Release the final version

When the milestone has no open issues left:

```powershell
npm run release final    # on main: X.Y.Z-rcNN -> X.Y.Z, opens release/X.Y.Z
```

It starts from `main`, where the last candidate is, so nothing untried gets in. Follow steps 3 to 7
above, then close the milestone (on GitHub, or
`gh api -X PATCH repos/NetoMouraJs/onetho/milestones/<number> -f state=closed`).

Publishing the installers as a GitHub release with automatic updates (`npm run release:publish`)
waits for the fork's own updater key and for Actions on the fork (#6). The MSI that workflow builds
rejects versions with a suffix, so candidates stay local builds until then.

## Upstream base

Every release records the upstream code it is built on, in `forkChangelog.ts`
(`upstream: { version, commit }`) and in `docs/fork/CHANGELOG.md`:

```powershell
git fetch upstream
git describe --tags upstream/main    # e.g. v1.7.0-259-ge684e72 -> version 1.7.0, commit e684e72
```

Merge upstream before cutting a candidate when its changes should be in it (see "Syncing with
upstream" in the [README](README.md)).

## Local build

Windows, from the repository root, with the Visual Studio C++ tools installed. `vcvarsall.bat` needs
`vswhere.exe` on the `PATH`. Until the updater has the fork's own key (#6), the updater artifacts
have to be turned off, through a config file kept outside the repository:

```powershell
'{ "bundle": { "createUpdaterArtifacts": false } }' | Set-Content $env:USERPROFILE\onetho-local-build.json
$env:PATH = "C:\Program Files (x86)\Microsoft Visual Studio\Installer;$env:PATH"
cmd /c "`"C:\Program Files\Microsoft Visual Studio\18\Community\VC\Auxiliary\Build\vcvars64.bat`" >NUL && npm run tauri build -- --bundles nsis --config %USERPROFILE%\onetho-local-build.json"
```

The installer lands in `src-tauri\target\release\bundle\nsis\` (the **Normal** cache). A `target`
folder copied from another path breaks the build (Tauri's build scripts keep absolute paths): run
`cargo clean` in `src-tauri` first.

Worktrees and QA/E2E must not grow their own `src-tauri/target`. Use the two shared caches
documented in [BUILD_CACHE.md](BUILD_CACHE.md): **Normal** for day-to-day and official builds,
**buildTest** (`.ai/.local/build/buildTest`) for installer QA and tests while `tauri dev` holds the
Normal lock.
