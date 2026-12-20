import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  enabled: true,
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

vi.mock('../../../stores/projectsStore', () => ({
  useProjectsStore: (
    selector: (value: { preferences: { enabledFeatures: { openAgentLink: boolean } } }) => unknown,
  ) => selector({ preferences: { enabledFeatures: { openAgentLink: state.enabled } } }),
}))
vi.mock('../../../stores/uiStore', () => ({
  useUiStore: (selector: (value: { openModal_: typeof state.openModal_ }) => unknown) =>
    selector({ openModal_: state.openModal_ }),
}))
vi.mock('../../../lib/tauri/orchestrator', () => ({
  openAgentLinkStatus: () => state.check(),
  openAgentLinkDetect: async () => state.detect,
  openAgentLinkConfigGet: async () => state.config,
  openAgentLinkConfigSet: (input: unknown) => state.save(input),
}))

import { OpenAgentLinkPage } from './OpenAgentLinkPage'

describe('OpenAgentLinkPage', () => {
  beforeEach(() => {
    state.enabled = true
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
})
