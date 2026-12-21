import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  enabled: true,
  autoStart: false,
  setPreferences: vi.fn(),
  hub: {
    state: 'stopped' as const,
    ownedByApp: false,
    shellId: null as string | null,
    shellStatus: null as 'running' | 'exited' | 'stopped' | null,
    exitCode: null as number | null,
    canStart: true,
    cannotStartReason: null as
      | 'not_configured'
      | 'off'
      | 'state_root_not_default'
      | 'already_running'
      | 'unsupported'
      | null,
  },
  hubStatus: vi.fn(),
  hubStart: vi.fn(),
  hubStop: vi.fn(),
  shellOutput: vi.fn(),
  openModal_: vi.fn(),
  status: {
    state: 'not_configured',
    version: '0.4.0',
    topology: null as string | null,
    roles: [] as string[],
    detail: null as string | null,
  },
  check: vi.fn(),
  detect: {
    launcherPath: 'C:\\OAL\\OpenAgentLink.ps1',
    version: '0.4.0',
    suggestedStateRootLocal: 'C:\\ProgramData\\OwnerCode\\OpenAgentLink',
    suggestedStateRootLan: 'C:\\ProgramData\\OwnerCode\\OpenAgentLink-LAN',
  },
  config: {
    present: false,
    invalid: false,
    launcherPath: '',
    stateRoot: '',
    topology: 'local',
    terminalRoles: {},
  },
  save: vi.fn(),
}))

vi.mock('../../../stores/projectsStore', () => {
  const snapshot = () => ({
    preferences: {
      enabledFeatures: { openAgentLink: state.enabled },
      openAgentLinkHubAutoStart: state.autoStart,
    },
    setPreferences: state.setPreferences,
    activeProjectId: 'project-1',
    projects: [],
    createTerminal: vi.fn(),
    deleteTerminal: vi.fn(),
    setActiveTab: vi.fn(),
    openTerminalWorkspace: vi.fn(),
  })
  return {
    useProjectsStore: Object.assign(
      (selector: (value: ReturnType<typeof snapshot>) => unknown) => selector(snapshot()),
      { getState: snapshot },
    ),
  }
})
vi.mock('../../../stores/uiStore', () => ({
  useUiStore: Object.assign(
    (selector: (value: { openModal_: typeof state.openModal_ }) => unknown) =>
      selector({ openModal_: state.openModal_ }),
    {
      getState: () => ({
        setActiveTerminal: vi.fn(),
        requestPaneFocus: vi.fn(),
        setActiveView: vi.fn(),
      }),
    },
  ),
}))
vi.mock('../../../stores/terminalsStore', () => ({
  useTerminalsStore: { getState: () => ({ byPtyId: {} }) },
}))
vi.mock('../../../lib/tauri/orchestrator', () => ({
  openAgentLinkStatus: () => state.check(),
  openAgentLinkDetect: async () => state.detect,
  openAgentLinkConfigGet: async () => state.config,
  openAgentLinkConfigSet: (input: unknown) => state.save(input),
  openAgentLinkHubStatus: () => state.hubStatus(),
  openAgentLinkHubStart: () => state.hubStart(),
  openAgentLinkHubStop: () => state.hubStop(),
  orchestratorJobs: async () => ({ shells: [] }),
  orchestratorShellOutput: (shellId: string, lines: number) => state.shellOutput(shellId, lines),
}))

import { OpenAgentLinkPage } from './OpenAgentLinkPage'

describe('OpenAgentLinkPage', () => {
  beforeEach(() => {
    state.enabled = true
    state.autoStart = false
    state.setPreferences.mockReset()
    state.hub = {
      state: 'stopped',
      ownedByApp: false,
      shellId: null,
      shellStatus: null,
      exitCode: null,
      canStart: true,
      cannotStartReason: null,
    }
    state.hubStatus.mockReset()
    state.hubStatus.mockImplementation(async () => state.hub)
    state.hubStart.mockReset()
    state.hubStop.mockReset()
    state.shellOutput.mockReset()
    state.shellOutput.mockResolvedValue({ output: '' })
    state.openModal_.mockReset()
    state.save.mockReset()
    state.save.mockImplementation(async (input: object) => ({
      present: true,
      invalid: false,
      ...input,
    }))
    state.status = {
      state: 'not_configured',
      version: '0.4.0',
      topology: null,
      roles: [],
      detail: null,
    }
    state.check.mockReset()
    state.check.mockImplementation(async () => state.status)
    state.config = {
      present: false,
      invalid: false,
      launcherPath: '',
      stateRoot: '',
      topology: 'local',
      terminalRoles: {},
    }
  })

  it('says setup is missing and fills the detected launcher', async () => {
    render(<OpenAgentLinkPage />)
    expect(await screen.findByText('Not configured')).toBeTruthy()
    expect(screen.getByText('Installed version 0.4.0')).toBeTruthy()
    expect(screen.getByDisplayValue('C:\\OAL\\OpenAgentLink.ps1')).toBeTruthy()
  })

  it.each([
    ['off', 'Off'],
    ['invalid_config', 'Invalid configuration'],
    ['launcher_missing', 'Launcher not found'],
    ['contract_mismatch', 'Contract mismatch'],
    ['check_failed', 'Could not check the launcher'],
    ['hub_stopped', 'Hub stopped'],
    ['ready', 'Ready'],
  ] as const)('shows the %s state', async (value, label) => {
    state.status = { ...state.status, state: value, roles: ['master', 'slave'] }
    render(<OpenAgentLinkPage />)
    expect(await screen.findByText(label)).toBeTruthy()
    expect(screen.getByText('Hub roles: master, slave')).toBeTruthy()
  })

  it('saves the form and shows a backend error without clearing the page', async () => {
    render(<OpenAgentLinkPage />)
    await screen.findByText('Not configured')
    state.save.mockRejectedValueOnce(
      new Error('OpenAgentLink terminal roles must be master or slave.'),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(
      await screen.findByText('OpenAgentLink terminal roles must be master or slave.'),
    ).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(state.save).toHaveBeenCalledTimes(2))
    expect(state.save.mock.calls[1]?.[0]).toMatchObject({
      launcherPath: 'C:\\OAL\\OpenAgentLink.ps1',
      topology: 'local',
    })
  })

  it('fills the form while the status is still being checked', async () => {
    state.check.mockReturnValue(new Promise(() => undefined))
    render(<OpenAgentLinkPage />)
    expect(await screen.findByDisplayValue('C:\\OAL\\OpenAgentLink.ps1')).toBeTruthy()
    expect(screen.getByText('Checking…')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Save' })).not.toBeDisabled()
  })

  it('keeps unsaved edits when the status is checked again', async () => {
    render(<OpenAgentLinkPage />)
    await screen.findByText('Not configured')
    fireEvent.change(screen.getByLabelText('Launcher'), { target: { value: 'D:\\edited.ps1' } })
    state.status = { ...state.status, state: 'hub_stopped' }
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(await screen.findByText('Hub stopped')).toBeTruthy()
    expect(screen.getByLabelText('Launcher')).toHaveValue('D:\\edited.ps1')
  })

  it('offers both roles with the Hub stopped and only its own once it answers', async () => {
    state.status = { ...state.status, state: 'hub_stopped' }
    render(<OpenAgentLinkPage />)
    await screen.findByText('Hub stopped')
    const options = () =>
      [...(screen.getByLabelText('Grok role') as HTMLSelectElement).options].map((o) => o.value)
    expect(options()).toEqual(['', 'master', 'slave'])

    state.status = { ...state.status, state: 'ready', roles: ['master', 'reviewer'] }
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await screen.findByText('Ready')
    expect(options()).toEqual(['', 'master'])
  })

  it('says why the launcher check failed', async () => {
    state.status = {
      ...state.status,
      state: 'check_failed',
      detail: 'OpenAgentLink diagnosis timed out.',
    }
    render(<OpenAgentLinkPage />)
    expect(await screen.findByText('OpenAgentLink diagnosis timed out.')).toBeTruthy()
  })

  it('warns that saving replaces an unreadable file until it is saved', async () => {
    state.config = { ...state.config, invalid: true }
    render(<OpenAgentLinkPage />)
    expect(await screen.findByText(/cannot be read/)).toBeTruthy()
    expect(screen.getByDisplayValue('C:\\OAL\\OpenAgentLink.ps1')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByText(/cannot be read/)).toBeNull())
  })

  it('keeps a save error when the status is checked again', async () => {
    render(<OpenAgentLinkPage />)
    await screen.findByText('Not configured')
    state.save.mockRejectedValueOnce(new Error('The OpenAgentLink launcher was not found.'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByText('The OpenAgentLink launcher was not found.')
    state.status = { ...state.status, state: 'hub_stopped' }
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await screen.findByText('Hub stopped')
    expect(screen.getByText('The OpenAgentLink launcher was not found.')).toBeTruthy()
  })

  it('opens while the feature is off and points to Features', async () => {
    state.enabled = false
    render(<OpenAgentLinkPage />)
    expect(await screen.findByText(/OpenAgentLink is disabled/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Enable in Features' }))
    expect(state.openModal_).toHaveBeenCalledWith('preferences', {
      category: 'features',
      target: 'feature-openAgentLink',
    })
  })

  it('says the feature is only supported on Windows', async () => {
    state.status = { ...state.status, state: 'unsupported', version: null }
    render(<OpenAgentLinkPage />)
    expect(await screen.findByText('OpenAgentLink is only supported on Windows.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  })

  it('disables Start when the Hub data folder is not the default', async () => {
    state.hub = {
      ...state.hub,
      canStart: false,
      cannotStartReason: 'state_root_not_default',
    }
    render(<OpenAgentLinkPage />)
    expect(
      await screen.findByText(
        'Start is unavailable because the Hub data folder is not the default folder for this topology.',
      ),
    ).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Start Hub' })).toBeDisabled()
  })

  it('shows an external Hub without a stop button', async () => {
    state.status = { ...state.status, state: 'ready' }
    state.hub = {
      ...state.hub,
      state: 'running',
      ownedByApp: false,
      canStart: false,
      cannotStartReason: 'already_running',
    }
    render(<OpenAgentLinkPage />)
    expect(await screen.findByText('This Hub was started outside Onetho.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Stop Hub' })).toBeNull()
  })

  it('shows stop for the Hub Onetho started and the last lines after a failed exit', async () => {
    state.hub = {
      ...state.hub,
      state: 'stopped',
      ownedByApp: false,
      shellId: 'shell-01',
      shellStatus: 'exited',
      exitCode: 1,
      canStart: true,
    }
    state.shellOutput.mockResolvedValue({ output: 'profile missing' })
    render(<OpenAgentLinkPage />)
    expect(await screen.findByText(/profile missing/)).toBeTruthy()
    expect(screen.getByText(/Hub terminal exited/)).toBeTruthy()
  })

  it('polls after Start until the Hub is running', async () => {
    state.hubStart.mockImplementation(async () => {
      state.hub = { ...state.hub, ownedByApp: true, shellId: 'shell-01', shellStatus: 'running' }
      return state.hub
    })
    render(<OpenAgentLinkPage />)
    await screen.findByRole('button', { name: 'Start Hub' })
    fireEvent.click(screen.getByRole('button', { name: 'Start Hub' }))
    expect(await screen.findByText('Starting the Hub…')).toBeTruthy()
    state.status = { ...state.status, state: 'ready' }
    state.hub = {
      ...state.hub,
      state: 'running',
      canStart: false,
      cannotStartReason: 'already_running',
    }
    expect(await screen.findByText('Ready', {}, { timeout: 4000 })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Stop Hub' })).toBeTruthy()
  })

  it('shows the stale Hub state', async () => {
    state.status = { ...state.status, state: 'hub_stale' }
    render(<OpenAgentLinkPage />)
    expect(await screen.findByText('Hub closed unexpectedly')).toBeTruthy()
  })
})
