import { describe, expect, it, vi } from 'vitest'

import {
  argsWithoutTypedSession,
  customAgentTab,
  duplicateLabel,
  resolveCustomLaunchTarget,
  sanitizeProjectCustomAgents,
  validateProjectCustomAgent,
} from './projectCustomAgents'

const UUID = '11111111-1111-4111-8111-111111111111'
const tabFor = (command: string) => customAgentTab({ id: 'a1', command })

describe('sanitizeProjectCustomAgents', () => {
  it.each([undefined, null, 'claude', { id: 'a1' }])('turns %j into an empty list', (raw) => {
    expect(sanitizeProjectCustomAgents(raw)).toEqual([])
  })

  it('keeps valid entries and drops the broken and repeated ones', () => {
    expect(
      sanitizeProjectCustomAgents([
        { id: 'a1', label: ' Opus ', command: ' claude --model opus ', cwd: ' D:/repo ', x: 1 },
        { id: 'a1', label: 'Repeated id', command: 'claude' },
        { label: 'No id', command: 'claude' },
        { id: 'a2', label: ' ', command: 'claude' },
        { id: 'a3', label: 'No command' },
        { id: 'a4', label: 'Unsafe', command: 'claude && rm' },
        { id: 'a5', label: 'Dev', command: 'npm run dev', cwd: 7 },
        null,
      ]),
    ).toEqual([
      { id: 'a1', label: 'Opus', command: 'claude --model opus', cwd: 'D:/repo' },
      { id: 'a5', label: 'Dev', command: 'npm run dev' },
    ])
  })
})

describe('validateProjectCustomAgent', () => {
  it.each([
    ['', 'claude', 'labelEmpty'],
    ['x'.repeat(49), 'claude', 'labelTooLong'],
    ['Opus', '  ', 'commandEmpty'],
    ['Opus', 'claude | tee', 'commandInvalid'],
    ['Opus', `claude ${'x'.repeat(257)}`, 'commandInvalid'],
    ['x'.repeat(48), 'claude --model opus', null],
  ])('checks label %j with command %j', (label, command, expected) => {
    expect(validateProjectCustomAgent({ label, command })).toBe(expected)
  })
})

describe('customAgentTab', () => {
  it.each([
    ['claude --model opus', 'claude', ['--model', 'opus']],
    [`claude --resume ${UUID}`, 'claude', ['--resume', UUID]],
    ['claude "fix the build"', 'claude', ['fix the build']],
    ['claude.exe', 'claude', []],
    ['CLAUDE.CMD -c', 'claude', ['-c']],
    [`codex resume ${UUID}`, 'codex', ['resume', UUID]],
    ['codex fork --last', 'codex', ['fork', '--last']],
    ['cursor-agent --continue', 'cursor', ['--continue']],
  ])('opens %j as a session tab', (command, type, extraArgs) => {
    expect(tabFor(command)).toEqual({ type, extraArgs, customLaunch: { agentId: 'a1' } })
  })

  it.each([
    ['claude agents --cwd .', 'claude', ['agents', '--cwd', '.']],
    ['codex exec "run tests"', 'codex', ['exec', 'run tests']],
    ['claude accept-program', 'claude', ['accept-program']],
    ['codex migrate-rollouts', 'codex', ['migrate-rollouts']],
    ['codex migrate-nfs-db', 'codex', ['migrate-nfs-db']],
    ['opencode serve', 'opencode', ['serve']],
    ['npm run dev', 'npm', ['run', 'dev']],
    ['wsl -d Ubuntu', 'wsl', ['-d', 'Ubuntu']],
  ])('runs %j as typed, with no session', (command, binary, extraArgs) => {
    expect(tabFor(command)).toEqual({
      type: 'shell',
      extraArgs,
      customLaunch: { agentId: 'a1', command: binary },
    })
  })

  it('keeps a full path in both modes', () => {
    expect(tabFor('"C:\\My Tools\\claude.exe" --model opus')).toEqual({
      type: 'claude',
      extraArgs: ['--model', 'opus'],
      customLaunch: { agentId: 'a1', launcherPath: 'C:\\My Tools\\claude.exe' },
    })
    expect(tabFor('/opt/bin/claude agents')?.customLaunch).toEqual({
      agentId: 'a1',
      command: '/opt/bin/claude',
    })
  })

  it('returns null for a command that is not valid', () => {
    expect(tabFor('claude; rm')).toBeNull()
  })
})

describe('resolveCustomLaunchTarget', () => {
  // The Windows lookup adds the extension itself, so it misses a name that already has one.
  const windowsLookup = (files: Record<string, string>) =>
    vi.fn(async (name: string) => files[name] ?? null)

  it('leaves a tab without its own binary to its type', async () => {
    const find = windowsLookup({})
    expect(await resolveCustomLaunchTarget('claude', { agentId: 'a1' }, find)).toBeNull()
    expect(await resolveCustomLaunchTarget('shell', undefined, find)).toBeNull()
    expect(find).not.toHaveBeenCalled()
  })

  it.each(['npm', 'npm.cmd'])('finds the bare name %s', async (command) => {
    const find = windowsLookup({ npm: 'C:\\node\\npm.cmd' })
    expect(await resolveCustomLaunchTarget('shell', { agentId: 'a1', command }, find)).toEqual({
      command,
      launcherOverride: 'C:\\node\\npm.cmd',
      found: true,
    })
  })

  it('runs the file a path names, not a sibling with another extension', async () => {
    const launcherPath = 'C:\\x\\claude.exe'
    const find = windowsLookup({ 'C:\\x\\claude': 'C:\\x\\claude.cmd' })
    expect(
      await resolveCustomLaunchTarget('claude', { agentId: 'a1', launcherPath }, find),
    ).toEqual({ command: 'claude', launcherOverride: launcherPath, found: true })
  })

  it('never falls back to another install when the path is missing', async () => {
    const launcherPath = 'C:\\gone\\claude.exe'
    const find = windowsLookup({ claude: 'C:\\npm\\claude.cmd' })
    expect(
      await resolveCustomLaunchTarget('claude', { agentId: 'a1', launcherPath }, find),
    ).toEqual({ command: launcherPath, launcherOverride: undefined, found: false })
  })

  it('runs the binary itself inside WSL', async () => {
    const find = windowsLookup({})
    const launcherPath = '/home/dev/bin/claude'
    expect(
      await resolveCustomLaunchTarget('claude', { agentId: 'a1', launcherPath }, find, true),
    ).toEqual({ command: launcherPath, launcherOverride: undefined, found: true })
    expect(
      await resolveCustomLaunchTarget('shell', { agentId: 'a1', command: 'npm' }, find, true),
    ).toEqual({ command: 'npm', launcherOverride: undefined, found: false })
  })
})

describe('argsWithoutTypedSession', () => {
  const extraArgs = ['--resume', UUID, '--model', 'opus']

  it('drops the session only from a custom tab', () => {
    const customLaunch = { agentId: 'a1' }
    expect(argsWithoutTypedSession({ type: 'claude', extraArgs, customLaunch })).toEqual([
      '--model',
      'opus',
    ])
    expect(argsWithoutTypedSession({ type: 'claude', extraArgs })).toBe(extraArgs)
  })
})

describe('duplicateLabel', () => {
  it('takes the next free number and stays within the limit', () => {
    expect(duplicateLabel('Opus', ['Opus'])).toBe('Opus (2)')
    expect(duplicateLabel('Opus', ['Opus', 'Opus (2)'])).toBe('Opus (3)')
    expect(duplicateLabel('x'.repeat(48), [])).toHaveLength(48)
  })
})
