#!/usr/bin/env node
/**
 * Runs a command with CARGO_TARGET_DIR set to the shared buildTest cache:
 *   <repo>/.ai/.local/build/buildTest
 *
 * Usage: node scripts/with-build-test-target.mjs <cmd> [args...]
 */
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const targetDir = join(root, '.ai', '.local', 'build', 'buildTest')
mkdirSync(targetDir, { recursive: true })

const [cmd, ...args] = process.argv.slice(2)
if (!cmd) {
  console.error('Usage: node scripts/with-build-test-target.mjs <cmd> [args...]')
  process.exit(2)
}

const child = spawn(cmd, args, {
  cwd: root,
  env: { ...process.env, CARGO_TARGET_DIR: targetDir },
  stdio: 'inherit',
  shell: process.platform === 'win32',
})

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal)
    return
  }
  process.exit(code ?? 1)
})
