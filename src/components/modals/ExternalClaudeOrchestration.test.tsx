import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { mcpExternalBridgeStatus, mcpSetExternalBridge } from '../../lib/tauri/mcp'
import { useProjectsStore } from '../../stores/projectsStore'
import { ExternalClaudeOrchestration } from './ExternalClaudeOrchestration'

vi.mock('../../lib/tauri/mcp', () => ({
  mcpExternalBridgeStatus: vi.fn(),
  mcpSetExternalBridge: vi.fn(),
}))
vi.mock('../../lib/i18n', () => ({ useT: () => (key: string) => key }))

const read = vi.mocked(mcpExternalBridgeStatus)
const write = vi.mocked(mcpSetExternalBridge)
const repo = 'C:/project'

beforeEach(() => {
  vi.resetAllMocks()
  const { preferences } = useProjectsStore.getState()
  useProjectsStore.setState({
    preferences: {
      ...preferences,
      enabledFeatures: { ...preferences.enabledFeatures, orchestrator: true },
    },
  })
})

describe('ExternalClaudeOrchestration', () => {
  it('reads the file state, connects and disconnects', async () => {
    read.mockResolvedValue('disabled')
    write.mockResolvedValueOnce('enabled').mockResolvedValueOnce('disabled')
    render(<ExternalClaudeOrchestration repo={repo} />)
    const toggle = screen.getByRole('switch')
    await waitFor(() => expect(toggle).toBeEnabled())
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    expect(write).toHaveBeenLastCalledWith(repo, true)
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).not.toBeChecked())
    expect(write).toHaveBeenLastCalledWith(repo, false)
  })

  it('blocks foreign entries and explains why', async () => {
    read.mockResolvedValue('foreign')
    render(<ExternalClaudeOrchestration repo={repo} />)
    expect(await screen.findByText('crud.externalClaudeForeign')).toBeVisible()
    expect(screen.getByRole('switch')).toBeDisabled()
    expect(write).not.toHaveBeenCalled()
  })

  it('lets the user explicitly adopt the bridge from another installation', async () => {
    read.mockResolvedValue('otherInstallation')
    write.mockResolvedValue('enabled')
    render(<ExternalClaudeOrchestration repo={repo} />)
    expect(await screen.findByText('crud.externalClaudeOtherInstallation')).toBeVisible()
    const toggle = screen.getByRole('switch')
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    expect(write).toHaveBeenCalledWith(repo, true)
  })

  it('re-reads after a failed write and reports the error', async () => {
    read.mockResolvedValueOnce('disabled').mockResolvedValueOnce('foreign')
    write.mockRejectedValueOnce('configuration_changed')
    render(<ExternalClaudeOrchestration repo={repo} />)
    const toggle = screen.getByRole('switch')
    await waitFor(() => expect(toggle).toBeEnabled())
    fireEvent.click(toggle)
    expect(await screen.findByRole('alert')).toHaveTextContent('crud.externalClaudeError')
    expect(await screen.findByText('crud.externalClaudeForeign')).toBeVisible()
    expect(toggle).toBeDisabled()
    expect(toggle).not.toBeChecked()
  })

  it('explains that a missing bridge needs an Onetho restart', async () => {
    read.mockResolvedValue('disabled')
    write.mockRejectedValue('external_bridge_missing')
    render(<ExternalClaudeOrchestration repo={repo} />)
    const toggle = screen.getByRole('switch')
    await waitFor(() => expect(toggle).toBeEnabled())
    fireEvent.click(toggle)
    expect(await screen.findByRole('alert')).toHaveTextContent('crud.externalClaudeBridgeMissing')
    expect(toggle).not.toBeChecked()
  })

  it('shows the saved connection and explains why it cannot be used when Preferences are off', async () => {
    const { preferences } = useProjectsStore.getState()
    useProjectsStore.setState({
      preferences: {
        ...preferences,
        enabledFeatures: { ...preferences.enabledFeatures, orchestrator: false },
      },
    })
    read.mockResolvedValue('enabled')
    render(<ExternalClaudeOrchestration repo={repo} />)
    expect(screen.getByText('crud.externalClaudePreferencesDisabled')).toBeVisible()
    await waitFor(() => expect(screen.getByRole('switch')).toBeChecked())
  })
})
