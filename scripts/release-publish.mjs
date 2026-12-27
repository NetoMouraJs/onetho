#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'

const repository = 'NetoMouraJs/onetho'
const signingSecrets = ['TAURI_SIGNING_PRIVATE_KEY', 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD']

function run(command, args) {
  return execFileSync(command, args, { stdio: 'pipe', encoding: 'utf8' }).trim()
}

function gh(args) {
  return run('gh', [...args, '-R', repository])
}

function resolveRemoteRef(ref, publish) {
  const tagRef = `refs/tags/${ref}`
  const branchRef = `refs/heads/${ref}`
  const patterns = [branchRef, tagRef, `${tagRef}^{}`]
  const refs = new Map(
    run('git', ['ls-remote', '--exit-code', 'origin', ...patterns])
      .split('\n')
      .map((line) => line.trim().split('\t').reverse()),
  )
  if (refs.has(tagRef) && refs.has(branchRef)) {
    throw new Error(`Ambiguous origin ref: ${ref}`)
  }
  const tagCommit = refs.get(`${tagRef}^{}`) ?? refs.get(tagRef)
  return publish ? tagCommit : (tagCommit ?? refs.get(branchRef))
}

function main() {
  const { values, positionals } = parseArgs({
    options: {
      rehearsal: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
    },
    allowPositionals: true,
  })
  if (positionals.length > 1) {
    throw new Error('Usage: npm run release:publish -- [--rehearsal] [ref] [--dry-run]')
  }
  const publish = !values.rehearsal
  const version = JSON.parse(readFileSync('package.json', 'utf8')).version
  const ref = positionals[0] ?? (publish ? `v${version}` : run('git', ['branch', '--show-current']))
  if (!ref) {
    throw new Error('Specify a ref when rehearsing from a detached HEAD')
  }
  if (publish && !/^v\d+\.\d+\.\d+(?:-rc\d{2})?$/.test(ref)) {
    throw new Error('Publishing requires a version tag, such as v0.1.0-rc09')
  }
  run('git', ['check-ref-format', `refs/heads/${ref}`])

  const dispatch = ['workflow', 'run', 'release.yml', '--ref', ref, '-f', `publish=${publish}`]
  console.log(`${publish ? 'Publish' : 'Rehearse'} Onetho Release at ${ref}`)
  if (values['dry-run']) {
    console.log(`Dry run: gh ${[...dispatch, '-R', repository].join(' ')}`)
    console.log(
      'Authentication, remote ref and publishing prerequisites are checked before dispatch.',
    )
    return
  }

  try {
    gh(['workflow', 'list', '--limit', '1'])
  } catch {
    throw new Error('Cannot access GitHub Actions. Authenticate gh and check repository access.')
  }

  let commit
  try {
    commit = resolveRemoteRef(ref, publish)
  } catch {
    throw new Error(
      `Cannot resolve ${ref} in origin. Check that the ref exists and origin is accessible.`,
    )
  }
  if (!commit) {
    throw new Error(`Ref ${ref} does not exist in origin`)
  }

  if (publish) {
    const notes = `docs/fork/releases/${ref}.md`
    try {
      if (run('git', ['cat-file', '-t', `${commit}:${notes}`]) !== 'blob') {
        throw new Error('Expected a file')
      }
    } catch {
      throw new Error(`Cannot find ${notes} at the origin tag. Fetch the tag and check its notes.`)
    }
    const names = new Set(
      gh(['secret', 'list', '--json', 'name', '--jq', '.[].name']).split(/\r?\n/),
    )
    const missing = signingSecrets.filter((name) => !names.has(name))
    if (missing.length) {
      throw new Error(`Missing repository secrets: ${missing.join(', ')}`)
    }
  }

  execFileSync('gh', [...dispatch, '-R', repository], { stdio: 'inherit' })
  console.log(`Workflow dispatched. Track it in GitHub Actions: ${repository}.`)
}

try {
  main()
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
