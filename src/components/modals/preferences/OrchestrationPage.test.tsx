import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { hasRetiredSkill } from '../../../lib/skills'
import { orchestratorCodexModels } from '../../../lib/tauri/orchestrator'
import {
  DEFAULT_ROUTER9_PREFERENCES,
  EMPTY_PROJECTS_FILE,
  type OrchestrationRole,
} from '../../../lib/types'
import { useProjectsStore } from '../../../stores/projectsStore'
import { OrchestrationPage } from './OrchestrationPage'

vi.mock('../../../lib/tauri/orchestrator', () => ({
  orchestratorCodexModels: vi.fn(async () => [
    { model: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', defaultEffort: 'low', efforts: ['low', 'ultra'] },
    { model: 'gpt-6-astra', name: 'GPT-6 Astra', defaultEffort: 'medium', efforts: ['medium'] },
  ]),
}))

vi.mock('../../../lib/tauri/agents', () => ({
  discoverProviderModels: vi.fn(async (provider: string) =>
    provider === 'grok'
      ? [
          { id: 'grok-test', label: 'Grok Test Model' },
          { id: 'grok-4.5', label: 'Grok 4.5' },
          { id: 'composer-2.5', label: 'Composer 2.5' },
        ]
      : [{ id: 'cursor-test', label: 'Cursor Test Model' }],
  ),
}))

vi.mock('../../../lib/tauri/mcp', () => ({
  mcpExternalBridgeStatus: vi.fn(async () => ({
    status: 'disabled',
    projects: [],
    otherProjects: [],
  })),
  mcpSetExternalBridge: vi.fn(),
}))

vi.mock('../../../lib/skills', () => ({ hasRetiredSkill: vi.fn(async () => false) }))

const reviewer: OrchestrationRole = {
  name: 'reviewer',
  agent: 'codex',
  model: 'gpt-6.1-sol',
  effort: 'low',
  readOnly: true,
  timeoutSeconds: 600,
}

const orchestration = () => useProjectsStore.getState().preferences.orchestration

function withRoles(roles: OrchestrationRole[]) {
  useProjectsStore.setState({ ...structuredClone(EMPTY_PROJECTS_FILE), hydrated: true })
  const { preferences, setPreferences } = useProjectsStore.getState()
  setPreferences({ orchestration: { ...preferences.orchestration, roles } })
}

function choose(control: string, option: string) {
  fireEvent.click(screen.getByRole('button', { name: control }))
  fireEvent.click(screen.getByRole('option', { name: option }))
}

beforeEach(() => withRoles([]))

// The Orchestration category of Preferences (#254).
describe('OrchestrationPage', { timeout: 20_000 }, () => {
  it('hides the local skill choices when no retired skill is installed', async () => {
    useProjectsStore.setState({
      projects: [
        { id: 'p1', name: 'One', groupId: null, defaultCwd: 'C:/one', terminals: [] },
      ] as never,
    })
    render(<OrchestrationPage />)
    await act(async () => {})

    expect(hasRetiredSkill).toHaveBeenCalledWith(['C:/one'])
    expect(screen.queryByRole('button', { name: 'Preferred backend' })).toBeNull()
  })

  it('saves the bundled skill backend, strategy, and provider switching policy', async () => {
    vi.mocked(hasRetiredSkill).mockResolvedValueOnce(true)
    render(<OrchestrationPage />)
    await screen.findByRole('button', { name: 'Preferred backend' })

    choose('Preferred backend', 'Local skill only')
    choose('Default strategy', 'Economy')
    choose('Provider to conserve', 'Claude Code')
    choose('When that provider is selected', 'Switch automatically')
    choose('Preferred local provider', 'Kimi Code')

    expect(orchestration().skill).toEqual({
      backend: 'skill',
      defaultStrategy: 'economy',
      providerSwitch: 'automatic',
      conserveProvider: 'claude',
      preferredProvider: 'kimi',
    })
  })

  it('previews the selected strategy and shows 9router only for the default route', async () => {
    vi.mocked(hasRetiredSkill).mockResolvedValueOnce(true)
    render(<OrchestrationPage />)
    await screen.findByRole('button', { name: 'Default strategy' })

    choose('Default strategy', 'Quality')
    expect(screen.getByRole('region', { name: 'Strategy architecture' })).toBeTruthy()
    expect(screen.getByText('Worker 2 · review')).toBeTruthy()
    expect(screen.queryByText('9router')).toBeNull()

    act(() => {
      useProjectsStore.getState().setPreferences({
        router9: { ...DEFAULT_ROUTER9_PREFERENCES, enabled: true, defaultForNewAgents: true },
      })
    })
    expect(screen.getByText('9router')).toBeTruthy()
  })

  it('creates a read-only Cursor role by default and allows an explicit writable toggle', async () => {
    withRoles([reviewer])
    render(<OrchestrationPage />)

    choose('Agent for reviewer', 'Cursor')
    expect(orchestration().roles[0]).toMatchObject({
      agent: 'cursor',
      model: null,
      effort: null,
      readOnly: true,
    })
    const readOnly = screen.getByRole('switch', { name: /read.only.*reviewer/i })
    expect(readOnly).not.toBeDisabled()
    expect(screen.getByRole('button', { name: 'Effort for reviewer' })).toBeDisabled()

    fireEvent.click(readOnly)
    expect(orchestration().roles[0].readOnly).toBe(false)

    await act(async () => {})
    choose('Model for reviewer', 'Cursor Test Model')
    expect(orchestration().roles[0].model).toBe('cursor-test')
  })

  it('toggles Claude read-only, preserves extra arguments and disables MCP with a reason', () => {
    withRoles([
      {
        ...reviewer,
        agent: 'claude',
        readOnly: false,
        allowMcp: true,
        extraArgs: ['--settings=x'],
      },
    ])
    render(<OrchestrationPage />)
    const readOnly = screen.getByRole('switch', { name: /read.only.*reviewer/i })
    const mcp = screen.getByRole('switch', { name: /MCP.*reviewer/i })
    expect(readOnly).not.toBeDisabled()
    expect(readOnly).toHaveAttribute('title', expect.stringContaining('including git and tests'))
    expect(mcp).not.toBeDisabled()

    fireEvent.click(readOnly)
    expect(orchestration().roles[0]).toMatchObject({
      readOnly: true,
      allowMcp: false,
      extraArgs: ['--settings=x'],
    })
    expect(mcp).toBeDisabled()
    expect(mcp).toHaveAttribute('title', 'MCP is unavailable for read-only Claude roles.')
    expect(screen.getByRole('alert')).toHaveTextContent('--settings=x')

    fireEvent.click(readOnly)
    expect(orchestration().roles[0].readOnly).toBe(false)
    expect(mcp).not.toBeDisabled()
    expect(mcp).toHaveAttribute('aria-checked', 'false')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows the read-only Claude argument and MCP validation in the editor', () => {
    withRoles([{ ...reviewer, agent: 'claude', readOnly: true, allowMcp: true }])
    render(<OrchestrationPage />)
    const mcp = screen.getByRole('switch', { name: /MCP.*reviewer/i })
    expect(mcp).toBeDisabled()
    expect(screen.getByRole('alert')).toHaveTextContent(
      'MCP is unavailable for read-only Claude roles.',
    )
    fireEvent.click(screen.getByRole('switch', { name: /read.only.*reviewer/i }))
    fireEvent.click(screen.getByRole('switch', { name: /read.only.*reviewer/i }))
    expect(screen.queryByRole('alert')).toBeNull()

    const args = screen.getByRole('textbox', { name: 'Extra arguments for reviewer' })
    for (const arg of [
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
    ]) {
      fireEvent.change(args, { target: { value: arg } })
      fireEvent.blur(args)
      expect(screen.getByRole('alert')).toHaveTextContent(arg)
    }
    for (const value of [
      '--add-dir\n../docs',
      '--add-dir=../docs',
      '--append-system-prompt\nRead the plan',
      '--append-system-prompt=Read the plan',
    ]) {
      fireEvent.change(args, { target: { value } })
      fireEvent.blur(args)
      expect(screen.queryByRole('alert')).toBeNull()
    }
  })

  it('saves extra arguments, environment and instructions when each field loses focus', () => {
    withRoles([reviewer])
    render(<OrchestrationPage />)

    fireEvent.click(screen.getByRole('button', { name: 'More options' }))
    const args = screen.getByRole('textbox', { name: 'Extra arguments for reviewer' })
    fireEvent.change(args, { target: { value: '-c\nmodel_verbosity=low\n' } })
    expect(orchestration().roles[0].extraArgs).toBeUndefined()
    fireEvent.blur(args)
    const env = screen.getByRole('textbox', { name: 'Environment for reviewer' })
    fireEvent.change(env, { target: { value: 'CODEX_HOME=C:\\codex-b\nbroken line' } })
    fireEvent.blur(env)
    const instructions = screen.getByRole('textbox', { name: 'Instructions for reviewer' })
    fireEvent.change(instructions, { target: { value: '  Report in English.  ' } })
    fireEvent.blur(instructions)

    expect(orchestration().roles[0]).toMatchObject({
      extraArgs: ['-c', 'model_verbosity=low'],
      env: { CODEX_HOME: 'C:\\codex-b' },
      instructions: 'Report in English.',
    })
  })

  it('warns about a flag the runtime sets and opens a customized role', () => {
    withRoles([{ ...reviewer, agent: 'claude', readOnly: false, extraArgs: ['--resume', 'x'] }])
    render(<OrchestrationPage />)

    expect(screen.getByRole('button', { name: 'Fewer options' })).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toContain('--resume')
  })

  it('adds a role that the orchestrator can run as soon as it appears', () => {
    render(<OrchestrationPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Add role' }))

    expect(orchestration().roles).toEqual([
      {
        name: 'role-1',
        agent: 'codex',
        model: null,
        effort: null,
        readOnly: false,
        timeoutSeconds: null,
      },
    ])
  })

  it('offers the models Codex reports and the efforts the chosen one accepts', async () => {
    withRoles([reviewer])
    render(<OrchestrationPage />)
    // Let the model list Codex reports arrive.
    await act(async () => {})

    choose('Model for reviewer', 'GPT-6 Astra')
    // The effort it had is not one the new model accepts.
    expect(orchestration().roles[0]).toMatchObject({ model: 'gpt-6-astra', effort: null })

    fireEvent.click(screen.getByRole('button', { name: 'Effort for reviewer' }))
    expect(screen.queryByRole('option', { name: 'ultra' })).toBeNull()
    fireEvent.click(screen.getByRole('option', { name: 'medium' }))
    expect(orchestration().roles[0]).toMatchObject({ effort: 'medium' })
  })

  it('still offers the Codex efforts when Codex does not list its models', async () => {
    vi.mocked(orchestratorCodexModels).mockRejectedValueOnce(
      new Error('codex did not list its models in time'),
    )
    withRoles([{ ...reviewer, effort: null }])
    render(<OrchestrationPage />)
    await act(async () => {})

    fireEvent.click(screen.getByRole('button', { name: 'Effort for reviewer' }))
    expect(screen.getByRole('option', { name: 'xhigh' })).toBeTruthy()
    fireEvent.click(screen.getByRole('option', { name: 'medium' }))
    expect(orchestration().roles[0]).toMatchObject({ effort: 'medium' })
  })

  it('offers the Codex efforts while Codex is still listing its models', () => {
    vi.mocked(orchestratorCodexModels).mockReturnValueOnce(new Promise(() => {}))
    withRoles([{ ...reviewer, effort: null }])
    render(<OrchestrationPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Effort for reviewer' }))
    expect(screen.getByRole('option', { name: 'high' })).toBeTruthy()
  })

  it('lists the four Claude aliases on a Claude role', () => {
    withRoles([
      {
        name: 'executor',
        agent: 'claude',
        model: null,
        effort: null,
        readOnly: false,
        timeoutSeconds: null,
      },
    ])
    render(<OrchestrationPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Model for executor' }))
    expect(screen.getByRole('option', { name: 'Opus (latest)' })).toBeTruthy()
    expect(screen.getByRole('option', { name: 'Sonnet (latest)' })).toBeTruthy()
    expect(screen.getByRole('option', { name: 'Haiku (latest)' })).toBeTruthy()
    expect(
      screen.getByRole('option', { name: 'Fable (latest, may use extra credits)' }),
    ).toBeTruthy()
  })

  it('saves the Claude alias chosen for a role', () => {
    withRoles([
      {
        name: 'executor',
        agent: 'claude',
        model: null,
        effort: null,
        readOnly: false,
        timeoutSeconds: null,
      },
    ])
    render(<OrchestrationPage />)

    choose('Model for executor', 'Sonnet (latest)')
    expect(orchestration().roles[0].model).toBe('sonnet')
  })

  it('keeps a model id typed by hand on a Claude role', () => {
    withRoles([
      {
        name: 'executor',
        agent: 'claude',
        model: 'claude-opus-5-5',
        effort: null,
        readOnly: false,
        timeoutSeconds: null,
      },
    ])
    render(<OrchestrationPage />)

    expect(screen.getByRole('button', { name: 'Model for executor' }).textContent).toContain(
      'claude-opus-5-5',
    )
    fireEvent.click(screen.getByRole('button', { name: 'Model for executor' }))
    expect(screen.getByRole('option', { name: 'claude-opus-5-5' })).toBeTruthy()
  })

  it('shows the models the Grok CLI returns', async () => {
    withRoles([
      {
        name: 'scout',
        agent: 'grok',
        model: null,
        effort: null,
        readOnly: true,
        timeoutSeconds: null,
      },
    ])
    render(<OrchestrationPage />)
    await act(async () => {})

    fireEvent.click(screen.getByRole('button', { name: 'Model for scout' }))
    expect(screen.getByRole('option', { name: 'Grok Test Model' })).toBeTruthy()
  })

  it('offers Grok efforts and clears xhigh when switching to Grok 4.5', async () => {
    withRoles([{ ...reviewer, agent: 'grok', model: 'grok-test', effort: null }])
    render(<OrchestrationPage />)
    await act(async () => {})

    const effort = screen.getByRole('button', { name: 'Effort for reviewer' })
    expect(effort).not.toBeDisabled()
    fireEvent.click(effort)
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      "Model's default",
      'low',
      'medium',
      'high',
      'xhigh',
    ])
    fireEvent.click(screen.getByRole('option', { name: 'xhigh' }))
    expect(orchestration().roles[0].effort).toBe('xhigh')

    choose('Model for reviewer', 'Grok 4.5')
    expect(orchestration().roles[0]).toMatchObject({ model: 'grok-4.5', effort: null })
    fireEvent.click(effort)
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      "Model's default",
      'low',
      'medium',
      'high',
    ])
    fireEvent.click(screen.getByRole('option', { name: 'high' }))
    expect(orchestration().roles[0].effort).toBe('high')
  })

  it('clears Grok effort and disables the dropdown when switching to another model family', async () => {
    withRoles([{ ...reviewer, agent: 'grok', model: 'grok-test', effort: 'xhigh' }])
    render(<OrchestrationPage />)
    await act(async () => {})

    const effort = screen.getByRole('button', { name: 'Effort for reviewer' })
    expect(effort).not.toBeDisabled()
    choose('Model for reviewer', 'Composer 2.5')
    expect(orchestration().roles[0]).toMatchObject({ model: 'composer-2.5', effort: null })
    expect(effort).toBeDisabled()
  })

  it('allows clearing a saved effort when the Grok model offers no efforts', () => {
    withRoles([{ ...reviewer, agent: 'grok', model: 'composer-2.5', effort: 'xhigh' }])
    render(<OrchestrationPage />)

    const effort = screen.getByRole('button', { name: 'Effort for reviewer' })
    expect(effort).not.toBeDisabled()
    fireEvent.click(effort)
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      "Model's default",
    ])
    fireEvent.click(screen.getByRole('option', { name: "Model's default" }))
    expect(orchestration().roles[0].effort).toBeNull()
    expect(effort).toBeDisabled()
  })

  it('offers the efforts Claude Code takes for a Claude role', () => {
    withRoles([
      {
        name: 'executor',
        agent: 'claude',
        model: 'claude-opus-5-5',
        effort: null,
        readOnly: false,
        timeoutSeconds: null,
      },
    ])
    render(<OrchestrationPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Effort for executor' }))
    expect(screen.getByRole('option', { name: 'max' })).toBeTruthy()
    fireEvent.click(screen.getByRole('option', { name: 'high' }))

    expect(orchestration().roles[0]).toMatchObject({ agent: 'claude', effort: 'high' })
  })

  it.each([true, false])('keeps readOnly=%s when switching from Codex to Claude', (readOnly) => {
    withRoles([{ ...reviewer, readOnly }])
    render(<OrchestrationPage />)

    choose('Agent for reviewer', 'Claude Code')

    expect(orchestration().roles[0]).toMatchObject({
      agent: 'claude',
      model: null,
      effort: null,
      readOnly,
    })
    expect(screen.getByRole('switch', { name: /read.only.*reviewer/i })).toHaveAttribute(
      'aria-checked',
      String(readOnly),
    )
  })

  it('does not save a rename that takes the name of another role', () => {
    const writer: OrchestrationRole = {
      name: 'writer',
      agent: 'claude',
      model: null,
      effort: null,
      readOnly: false,
      timeoutSeconds: null,
    }
    withRoles([writer, reviewer])
    render(<OrchestrationPage />)

    fireEvent.change(screen.getByRole('textbox', { name: 'Name of role writer' }), {
      target: { value: 'reviewer' },
    })

    // Saved, it would hand the reviewer's name to a writable Claude role.
    expect(orchestration().roles.map((role) => role.name)).toEqual(['writer', 'reviewer'])
    expect(screen.getByText(/Use a unique name/)).toBeTruthy()
  })

  it('saves how many workers run at the same time', () => {
    render(<OrchestrationPage />)

    fireEvent.click(screen.getByRole('button', { name: 'More workers at the same time' }))

    expect(orchestration().maxConcurrent).toBe(5)
  })

  // Codex plugins a worker starts without (#266).
  it('saves the Codex plugins workers start without, one id per line or comma', () => {
    render(<OrchestrationPage />)

    fireEvent.change(screen.getByRole('textbox', { name: 'Codex plugins off in workers' }), {
      target: { value: 'claude-mem@claude-mem-local, ecc@ecc\nponytail@ponytail' },
    })

    expect(orchestration().workerDisabledPlugins).toEqual([
      'claude-mem@claude-mem-local',
      'ecc@ecc',
      'ponytail@ponytail',
    ])
  })

  // A role's fallback while its provider is running out (#268).
  it('offers as fallback only the roles a role may run as', () => {
    const executor: OrchestrationRole = {
      name: 'executor',
      agent: 'claude',
      model: null,
      effort: null,
      readOnly: false,
      timeoutSeconds: null,
    }
    withRoles([reviewer, executor, { ...reviewer, name: 'reviewer-b' }])
    render(<OrchestrationPage />)

    // A read-only role cannot fall back to the writable executor.
    fireEvent.click(screen.getByRole('button', { name: 'Fallback for reviewer' }))
    expect(screen.queryByRole('option', { name: 'executor' })).toBeNull()
    fireEvent.click(screen.getByRole('option', { name: 'reviewer-b' }))
    expect(orchestration().roles[0]).toMatchObject({ name: 'reviewer', fallback: 'reviewer-b' })

    choose('Fallback for executor', 'reviewer')
    expect(orchestration().roles[1]).toMatchObject({ name: 'executor', fallback: 'reviewer' })
  })

  it('keeps a fallback pointing at a role that is renamed, and drops it when that role goes', () => {
    withRoles([
      { ...reviewer, fallback: 'reviewer-b' },
      { ...reviewer, name: 'reviewer-b' },
    ])
    render(<OrchestrationPage />)

    fireEvent.change(screen.getByRole('textbox', { name: 'Name of role reviewer-b' }), {
      target: { value: 'reviewer-c' },
    })
    expect(orchestration().roles[0].fallback).toBe('reviewer-c')

    fireEvent.click(screen.getByRole('button', { name: 'Remove reviewer-c' }))
    expect(orchestration().roles[0].fallback ?? null).toBeNull()
  })

  // A role row for one orchestrator (#276).
  it('gives a role one row per orchestrator under the same name', () => {
    withRoles([
      { ...reviewer, name: 'lead', fallback: 'reviewer' },
      reviewer,
      { ...reviewer, name: 'reviewer-b' },
    ])
    render(<OrchestrationPage />)

    choose('Orchestrator for reviewer', 'Codex')
    expect(orchestration().roles[1]).toMatchObject({ name: 'reviewer', orchestrator: 'codex' })

    // The same name for another orchestrator is a second row, not a clash, and a fallback that
    // names it stays where it was.
    fireEvent.change(screen.getByRole('textbox', { name: 'Name of role reviewer-b' }), {
      target: { value: 'reviewer' },
    })
    expect(orchestration().roles[2].name).toBe('reviewer')
    expect(orchestration().roles[2].orchestrator).toBeUndefined()
    // The fallback options list each name once.
    fireEvent.click(screen.getByRole('button', { name: 'Fallback for lead' }))
    expect(screen.getAllByRole('option', { name: 'reviewer' })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Fallback for lead' }))

    // That row cannot become a second Codex row of reviewer.
    fireEvent.click(screen.getByRole('button', { name: 'Orchestrator for reviewer' }))
    expect(screen.getByRole('option', { name: 'Codex' })).toBeDisabled()
    fireEvent.click(screen.getByRole('option', { name: 'Claude Code' }))
    expect(orchestration().roles[2]).toMatchObject({ name: 'reviewer', orchestrator: 'claude' })
    expect(orchestration().roles[0].fallback).toBe('reviewer')
  })

  it('saves a token limit only on leaving the field, never a half-typed number', () => {
    withRoles([reviewer])
    render(<OrchestrationPage />)

    const job = screen.getByRole('spinbutton', { name: /^Token limit per job/ })
    for (const typed of ['1', '10', '1000000']) {
      fireEvent.change(job, { target: { value: typed } })
      expect(orchestration().jobTokenLimit).toBe(0)
    }
    fireEvent.blur(job)
    expect(orchestration().jobTokenLimit).toBe(1_000_000)

    const day = screen.getByRole('spinbutton', { name: /^Token limit per day/ })
    fireEvent.change(day, { target: { value: '5000000' } })
    fireEvent.keyDown(day, { key: 'Enter' })
    expect(orchestration().dayTokenLimit).toBe(5_000_000)

    // Emptied, the general limits keep their value and the role goes back to the general one.
    fireEvent.change(job, { target: { value: '' } })
    fireEvent.blur(job)
    expect(orchestration().jobTokenLimit).toBe(1_000_000)
    const role = screen.getByRole('spinbutton', { name: 'Token limit for reviewer' })
    fireEvent.change(role, { target: { value: '2000000' } })
    fireEvent.blur(role)
    expect(orchestration().roles[0].tokenLimit).toBe(2_000_000)
    fireEvent.change(role, { target: { value: '' } })
    fireEvent.blur(role)
    expect(orchestration().roles[0].tokenLimit ?? null).toBeNull()
  })
})
