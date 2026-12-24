import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

const readWorkflow = (path: string) => readFileSync(path, 'utf8').replace(/\r\n/g, '\n')
const ciWorkflow = readWorkflow('.github/workflows/ci.yml')
const releaseWorkflow = readWorkflow('.github/workflows/release.yml')

function jobBlocks(workflow: string): string[] {
  const lines = workflow.split('\n')
  const jobsIndex = lines.findIndex((line) => line === 'jobs:')
  const blocks: string[] = []
  let current: string[] | null = null

  for (const line of lines.slice(jobsIndex + 1)) {
    if (/^\s{2}[A-Za-z0-9_-]+:$/.test(line)) {
      if (current) blocks.push(current.join('\n'))
      current = [line]
    } else if (current) {
      current.push(line)
    }
  }

  if (current) blocks.push(current.join('\n'))
  return blocks
}

function jobName(block: string): string {
  return block.split('\n')[0].trim().replace(/:$/, '')
}

/** A job's `needs`, written as one name or as a `[a, b]` list. */
function jobNeeds(block: string): string[] {
  const value = block.match(/^\s{4}needs: (.+)$/m)?.[1]?.trim()
  if (!value) return []
  return value
    .replace(/^\[|\]$/g, '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)
}

describe('release workflow quality gate', () => {
  it('keeps CI event triggers while allowing release to call it', () => {
    expect(ciWorkflow).toMatch(/^\s{2}push:$/m)
    expect(ciWorkflow).toMatch(/^\s{2}pull_request:$/m)
    expect(ciWorkflow).toMatch(/^\s{2}workflow_call:$/m)
  })

  it('gates every Tauri publishing job on the reusable CI workflow', () => {
    const blocks = jobBlocks(releaseWorkflow)
    const qualityJob = blocks.find((block) => block.startsWith('  quality:'))
    const publishingJobs = blocks.filter((block) => block.includes('tauri-apps/tauri-action'))

    expect(qualityJob).toContain('uses: ./.github/workflows/ci.yml')
    expect(publishingJobs).not.toHaveLength(0)

    for (const job of publishingJobs) {
      expect(job).toMatch(/^\s{4}needs: quality$/m)
      expect(job).toMatch(/^\s{4}permissions:\n\s{6}contents: write$/m)
      expect(job).toContain('secrets.GITHUB_TOKEN')
      expect(job).toContain('secrets.TAURI_SIGNING_PRIVATE_KEY')
      expect(job).toContain('secrets.TAURI_SIGNING_PRIVATE_KEY_PASSWORD')
    }

    expect(qualityJob).not.toContain('permissions:')
    expect(qualityJob).not.toContain('secrets.')

    // Jobs after the build edit the release it created, so they may write to it, but they never
    // see the signing key and none of them starts before the gate: each waits on the gate, or on a
    // job that does.
    const others = blocks.filter((block) => block !== qualityJob && !publishingJobs.includes(block))
    const gated = new Set(['quality', ...publishingJobs.map(jobName)])
    for (let grew = true; grew;) {
      grew = false
      for (const job of others) {
        if (!gated.has(jobName(job)) && jobNeeds(job).some((need) => gated.has(need))) {
          gated.add(jobName(job))
          grew = true
        }
      }
    }
    for (const job of others) {
      expect([...gated], jobName(job)).toContain(jobName(job))
      expect(job).not.toContain('TAURI_SIGNING_PRIVATE_KEY')
    }
  })
})

describe('Onetho release workflow', () => {
  const blocks = jobBlocks(releaseWorkflow)
  const build = blocks.find((block) => jobName(block) === 'build')!
  const finalize = blocks.find((block) => jobName(block) === 'finalize-release')!
  const cleanup = blocks.find((block) => jobName(block) === 'discard-failed-draft')!

  it('defaults to a draft rehearsal with a distinct tag', () => {
    expect(releaseWorkflow).toMatch(/workflow_dispatch:\n\s+inputs:\n\s+publish:/)
    expect(releaseWorkflow).toMatch(/type: boolean\n\s+default: false/)
    expect(build).toContain('TAG="rehearsal-v$VERSION-$GITHUB_RUN_ID"')
    expect(build).toContain('-F draft=true -F prerelease=false')
    expect(build).toContain('releaseId: ${{ steps.draft.outputs.id }}')
    expect(build).toContain('tagName: ${{ steps.preflight.outputs.tag }}')
  })

  it('builds Windows NSIS only with Onetho release names and body', () => {
    expect(build).toContain('runs-on: windows-latest')
    expect(build).toContain('args: --bundles nsis')
    expect(build).not.toMatch(/matrix:|ubuntu|AppImage|linuxdeploy|\bmsi\b/i)
    expect(build).toContain('NAME="Onetho $TAG"')
    expect(build).toContain('NAME="$NAME (rehearsal)"')
    expect(build).toContain('Onetho desktop release for Windows (NSIS).')
    expect(releaseWorkflow).not.toMatch(/Alethe/i)
  })

  it('checks the tag, ancestry, notes and existing releases before signing', () => {
    const preflight = build.indexOf('id: preflight')
    const signing = build.indexOf('TAURI_SIGNING_PRIVATE_KEY:')
    expect(preflight).toBeGreaterThan(-1)
    expect(signing).toBeGreaterThan(preflight)
    const checks = build.slice(preflight, signing)
    expect(checks).toContain('refs/tags/$TAG')
    expect(checks).toContain('git merge-base --is-ancestor HEAD origin/main')
    expect(checks).toContain('docs/fork/releases/$TAG.md')
    expect(checks).toContain('gh api --paginate')
    expect(checks).toContain('A release already exists for $TAG')
  })

  it('pins every third-party action in the signing job', () => {
    const actions = [...build.matchAll(/uses: (?!actions\/)([^\s]+)/g)].map((match) => match[1])
    expect(actions.sort()).toEqual([
      'dtolnay/rust-toolchain@e3de266d830a87de7ef0d2a8fd0427848d6e58f1',
      'swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0',
      'tauri-apps/tauri-action@84b9d35b5fc46c1e45415bdb6144030364f7ebc5',
    ])
    const signingStep = build.slice(build.indexOf('- name: Build and upload Tauri bundles'))
    expect(build.match(/secrets\.TAURI_SIGNING_PRIVATE_KEY\b/g)).toHaveLength(1)
    expect(build.match(/secrets\.TAURI_SIGNING_PRIVATE_KEY_PASSWORD\b/g)).toHaveLength(1)
    expect(signingStep).toContain('secrets.TAURI_SIGNING_PRIVATE_KEY')
    expect(signingStep).toContain('secrets.TAURI_SIGNING_PRIVATE_KEY_PASSWORD')
  })

  it('applies notes, rewrites and verifies the uploaded manifest before publishing', () => {
    const notes = finalize.indexOf('- name: Apply release notes')
    const rewrite = finalize.indexOf('node scripts/release-manifest.mjs rewrite')
    const upload = finalize.indexOf('gh release upload')
    const verify = finalize.indexOf('node scripts/release-manifest.mjs verify')
    const publish = finalize.indexOf('- name: Publish the release')
    expect(notes).toBeGreaterThan(-1)
    expect(rewrite).toBeGreaterThan(notes)
    expect(upload).toBeGreaterThan(rewrite)
    expect(verify).toBeGreaterThan(upload)
    expect(publish).toBeGreaterThan(verify)
    expect(finalize.slice(publish)).toMatch(/- name: Publish the release\n\s+if: inputs.publish/)
    expect(finalize.trim()).toMatch(/--draft=false --prerelease=false --latest$/)
    expect(releaseWorkflow.match(/--draft=false/g)).toHaveLength(1)
  })

  it('only cleans up a failed run with its own draft ID and tag', () => {
    expect(cleanup).toContain("if: failure() && needs.build.outputs.release_id != ''")
    expect(cleanup).toContain('RELEASE_ID: ${{ needs.build.outputs.release_id }}')
    expect(cleanup).toContain('if [[ "$STATE" == "$TAG true" ]]; then')
    expect(cleanup).toContain('gh api "repos/$GITHUB_REPOSITORY/releases/$RELEASE_ID" -X DELETE')
  })
})
