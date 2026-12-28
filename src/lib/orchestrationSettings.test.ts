import { describe, expect, it } from 'vitest'

import {
  formatRoleEnv,
  grokEfforts,
  isValidRole,
  normalizeOrchestrationSettings,
  normalizeRoutingSettings,
  parseRoleArgs,
  parseRoleEnv,
  roleProfileProblem,
} from './orchestrationSettings'
import { DEFAULT_ROUTING_SETTINGS, type OrchestrationRole } from './types'

describe('role extras', () => {
  const role = (patch: Partial<OrchestrationRole>): OrchestrationRole => ({
    name: 'r',
    agent: 'codex',
    model: null,
    effort: null,
    readOnly: false,
    timeoutSeconds: null,
    ...patch,
  })

  it('reads one argument per line and NAME=value pairs', () => {
    expect(parseRoleArgs(' --add-dir \n\n../my docs\n')).toEqual(['--add-dir', '../my docs'])
    expect(parseRoleEnv('A=1\nB = two=2\nnope\n=x')).toEqual({
      env: { A: '1', B: ' two=2' },
      invalid: ['nope', '=x'],
    })
    expect(formatRoleEnv({ A: '1', B: '2' })).toBe('A=1\nB=2')
  })

  it('flags what the orchestrator would refuse, as it does', () => {
    expect(roleProfileProblem(role({ agent: 'claude', extraArgs: ['--model=opus'] }))).toEqual({
      kind: 'flag',
      value: '--model',
    })
    expect(roleProfileProblem(role({ agent: 'cursor', extraArgs: ['--yolo'] }))?.kind).toBe('flag')
    expect(
      roleProfileProblem(role({ agent: 'grok', readOnly: true, extraArgs: ['--permission-mode'] }))
        ?.kind,
    ).toBe('flag')
    for (const flag of ['--effort', '--reasoning-effort']) {
      expect(roleProfileProblem(role({ agent: 'grok', extraArgs: [flag, 'high'] }))).toEqual({
        kind: 'flag',
        value: flag,
      })
    }
    expect(roleProfileProblem(role({ env: { path: 'x' } }))).toEqual({ kind: 'env', value: 'path' })
    expect(roleProfileProblem(role({ env: { onetho_worker: '0' } }))).toEqual({
      kind: 'env',
      value: 'onetho_worker',
    })
    expect(roleProfileProblem(role({ env: { AI_MEMORY_X: '1' } }))?.kind).toBe('env')
    expect(roleProfileProblem(role({ extraArgs: ['-c', 'x=1'], env: { CODEX_HOME: 'y' } }))).toBe(
      null,
    )
    expect(roleProfileProblem(role({ agent: 'cursor', allowMcp: true }))).toBe(null)
    expect(roleProfileProblem(role({ agent: 'claude', allowMcp: true }))).toBe(null)
    expect(roleProfileProblem(role({ agent: 'grok', readOnly: true, allowMcp: true }))).toEqual({
      kind: 'mcpUnsupported',
      value: 'grok',
    })
    expect(roleProfileProblem(role({ agent: 'codex', allowMcp: true }))).toEqual({
      kind: 'mcpUnsupported',
      value: 'codex',
    })
  })

  it.each([
    '--settings',
    '--settings=x',
    '--tools',
    '--allowedTools',
    '--allowed-tools',
    '--mcp-config',
    '--agents',
    '--plugin-dir',
    '-x',
    'loose value',
  ])('refuses %s on a read-only Claude role', (arg) => {
    const readOnly = role({ agent: 'claude', readOnly: true, extraArgs: [arg] })
    expect(roleProfileProblem(readOnly)).toEqual({ kind: 'claudeReadOnlyArg', value: arg })
    expect(roleProfileProblem({ ...readOnly, readOnly: false })).toBe(null)
  })

  it.each([
    [true, []],
    [true, ['--add-dir', 'a']],
    [true, ['--add-dir', 'a', 'b']],
    [true, ['--add-dir=a']],
    [true, ['--append-system-prompt', 'value']],
    [true, ['--append-system-prompt=value']],
    [true, ['--add-dir=-a', '--append-system-prompt=-value']],
    [true, ['--add-dir', 'a', 'b', '--append-system-prompt', 'value', '--add-dir=c']],
    [false, ['--add-dir']],
    [false, ['--append-system-prompt']],
    [false, ['--add-dir=']],
    [false, ['--append-system-prompt=']],
    [false, ['--add-dir', '']],
    [false, ['--append-system-prompt', '']],
    [false, ['--add-dir', '-a']],
    [false, ['--append-system-prompt', '-value']],
    [false, ['--add-dir', '--append-system-prompt', 'value']],
    [false, ['--append-system-prompt', '--add-dir', 'a']],
    [false, ['--append-system-prompt', 'value', 'extra']],
    [false, ['--append-system-prompt=value', 'extra']],
    [false, ['--add-dir=a', 'b']],
    [false, ['--add-dir', 'a', 'b', '--tools']],
    [false, ['--append-system-prompt', 'value', '--tools']],
    [false, ['--add-dir', 'a', '--append-system-prompt']],
  ] as const)('expects validity %s for read-only Claude arguments %j', (valid, args) => {
    const problem = roleProfileProblem(
      role({ agent: 'claude', readOnly: true, extraArgs: [...args] }),
    )
    expect(problem?.kind ?? null).toBe(valid ? null : 'claudeReadOnlyArg')
  })

  it('rejects MCP on a read-only Claude role', () => {
    const readOnly = role({ agent: 'claude', readOnly: true })
    expect(roleProfileProblem({ ...readOnly, allowMcp: true })).toEqual({
      kind: 'claudeReadOnlyMcp',
    })
    expect(isValidRole(readOnly)).toBe(true)
    expect(normalizeOrchestrationSettings({ roles: [readOnly] }).roles).toEqual([
      { ...readOnly, allowMcp: false },
    ])
  })

  it('keeps the extras of a stored role and drops a role whose extras are malformed', () => {
    const kept = role({
      extraArgs: ['-c', 'x=1'],
      env: { A: '1' },
      instructions: 'Be brief.',
      allowMcp: true,
    })
    const settings = normalizeOrchestrationSettings({
      roles: [kept, role({ name: 'bad', extraArgs: 'not-a-list' as unknown as string[] })],
    })
    expect(settings.roles).toEqual([{ ...kept, allowMcp: true }])
  })

  it('defaults allowMcp to false when a stored role omits it', () => {
    const settings = normalizeOrchestrationSettings({
      roles: [role({ name: 'legacy' })],
    })
    expect(settings.roles[0]?.allowMcp).toBe(false)
  })
})

const validRule = {
  id: 'r1',
  enabled: true,
  kinds: ['research'],
  efforts: ['light'],
  gates: [{ agent: 'claude', window: 'week', below: 50 }],
  role: 'scout',
}

describe('normalizeRoutingSettings', () => {
  it('falls back to the defaults when the stored value is garbage', () => {
    expect(normalizeRoutingSettings(undefined)).toEqual(DEFAULT_ROUTING_SETTINGS)
    expect(normalizeRoutingSettings('nope')).toEqual(DEFAULT_ROUTING_SETTINGS)
  })

  it('keeps a valid rule untouched', () => {
    const result = normalizeRoutingSettings({ preset: 'economy', rules: [validRule] })
    expect(result.preset).toBe('economy')
    expect(result.rules).toEqual([validRule])
  })

  it('keeps a rule whose role does not exist yet', () => {
    const result = normalizeRoutingSettings({ rules: [validRule] })
    expect(result.rules).toHaveLength(1)
  })

  it('drops rules with unknown kinds, bad gates or duplicate ids', () => {
    const result = normalizeRoutingSettings({
      rules: [
        validRule,
        { ...validRule, id: 'r2', kinds: ['hack-the-planet'] },
        { ...validRule, id: 'r3', gates: [{ agent: 'claude', window: 'week', below: 0 }] },
        { ...validRule, id: 'r4', role: 'has whitespace' },
        validRule,
      ],
    })
    expect(result.rules.map((rule) => rule.id)).toEqual(['r1'])
  })

  it('clamps the critical threshold and rejects junk enum values', () => {
    expect(normalizeRoutingSettings({ criticalThreshold: 3 }).criticalThreshold).toBe(80)
    expect(normalizeRoutingSettings({ criticalThreshold: 75 }).criticalThreshold).toBe(75)
    expect(normalizeRoutingSettings({ preset: 'wild' }).preset).toBe('balanced')
    expect(normalizeRoutingSettings({ onBothCritical: 'yolo' }).onBothCritical).toBe('ask')
  })
})

describe('isValidRole for Cursor and Grok', () => {
  const base = {
    name: 'r',
    model: null,
    effort: null,
    timeoutSeconds: null,
  }

  it('accepts an explicit writable Cursor or Grok role and accepts effort only for Grok', () => {
    expect(isValidRole({ ...base, agent: 'cursor', readOnly: true })).toBe(true)
    expect(isValidRole({ ...base, agent: 'cursor', readOnly: false })).toBe(true)
    expect(isValidRole({ ...base, agent: 'grok', readOnly: false })).toBe(true)
    expect(isValidRole({ ...base, agent: 'cursor', readOnly: false, effort: 'low' })).toBe(false)
    expect(isValidRole({ ...base, agent: 'grok', readOnly: true, effort: 'low' })).toBe(true)
    expect(isValidRole({ ...base, agent: 'grok', readOnly: false, effort: 'xhigh' })).toBe(true)
  })

  it('offers only Grok model efforts and excludes xhigh for Grok 4.5 variants', () => {
    expect(grokEfforts(null)).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(grokEfforts('grok-4.7')).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(grokEfforts('grok-4.7-high-fast')).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(grokEfforts('grok-4.6')).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(grokEfforts('grok-4.5')).toEqual(['low', 'medium', 'high'])
    expect(grokEfforts('grok-4.5-fast')).toEqual(['low', 'medium', 'high'])
    expect(grokEfforts('composer-2.5')).toEqual([])
  })

  it('accepts an allowMcp boolean and rejects a non-boolean', () => {
    expect(isValidRole({ ...base, agent: 'cursor', readOnly: true, allowMcp: true })).toBe(true)
    expect(isValidRole({ ...base, agent: 'cursor', readOnly: true, allowMcp: false })).toBe(true)
    expect(
      isValidRole({
        ...base,
        agent: 'cursor',
        readOnly: true,
        allowMcp: 'yes' as unknown as boolean,
      }),
    ).toBe(false)
  })
})

describe('normalizeOrchestrationSettings', () => {
  it('keeps a Grok role with effort and drops a Cursor role with effort', () => {
    const grok = {
      name: 'reviewer',
      agent: 'grok',
      model: 'grok-4.7',
      effort: 'xhigh',
      readOnly: true,
      timeoutSeconds: null,
    }
    const result = normalizeOrchestrationSettings({
      roles: [grok, { ...grok, name: 'cursor-reviewer', agent: 'cursor' }],
    })
    expect(result.roles).toEqual([{ ...grok, allowMcp: false }])
  })

  it('adds default routing settings to settings stored before routing existed', () => {
    const result = normalizeOrchestrationSettings({ roles: [], maxConcurrent: 4 })
    expect(result.routing).toEqual(DEFAULT_ROUTING_SETTINGS)
    expect(result.jobTokenLimit).toBe(0)
    expect(result.dayTokenLimit).toBe(0)
  })

  it('keeps a role token limit and treats a missing one as the general limit', () => {
    const result = normalizeOrchestrationSettings({
      roles: [
        {
          name: 'reviewer',
          agent: 'codex',
          model: null,
          effort: null,
          readOnly: true,
          timeoutSeconds: null,
          tokenLimit: 50,
        },
      ],
      maxConcurrent: 4,
      jobTokenLimit: 100,
      dayTokenLimit: 200,
    })
    expect(result.jobTokenLimit).toBe(100)
    expect(result.dayTokenLimit).toBe(200)
    expect(result.roles[0]?.tokenLimit).toBe(50)
  })

  it('normalizes routing stored alongside the roles', () => {
    const result = normalizeOrchestrationSettings({
      roles: [],
      routing: { preset: 'performance', rules: [validRule], criticalThreshold: 90 },
    })
    expect(result.routing.preset).toBe('performance')
    expect(result.routing.rules).toEqual([validRule])
    expect(result.routing.criticalThreshold).toBe(90)
  })
})
