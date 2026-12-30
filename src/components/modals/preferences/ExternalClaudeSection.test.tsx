import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { mcpExternalBridgeStatus, mcpSetExternalBridge } from '../../../lib/tauri/mcp'
import type { ExternalBridgeState } from '../../../lib/types'
import { useProjectsStore } from '../../../stores/projectsStore'
import { ExternalClaudeSection } from './ExternalClaudeSection'

vi.mock('../../../lib/tauri/mcp', () => ({
  mcpExternalBridgeStatus: vi.fn(),
  mcpSetExternalBridge: vi.fn(),
}))
vi.mock('../../../lib/i18n', () => ({
  useT: () => (key: string, params?: { list?: string }) =>
    params?.list ? `${key} ${params.list}` : key,
}))

const read = vi.mocked(mcpExternalBridgeStatus)
const write = vi.mocked(mcpSetExternalBridge)
const state = (patch: Partial<ExternalBridgeState> = {}): ExternalBridgeState => ({
  status: 'disabled',
  projects: [],
  otherProjects: [],
  ...patch,
})

function withFeature(orchestrator: boolean) {
  const { preferences } = useProjectsStore.getState()
  useProjectsStore.setState({
    preferences: {
      ...preferences,
      enabledFeatures: { ...preferences.enabledFeatures, orchestrator },
    },
  })
}

beforeEach(() => {
  vi.resetAllMocks()
  withFeature(true)
})

describe('ExternalClaudeSection', () => {
  it('turns on and off for every session, and writes nothing by being opened', async () => {
    read.mockResolvedValue(state())
    write
      .mockResolvedValueOnce(state({ status: 'enabled' }))
      .mockResolvedValueOnce(state({ status: 'disabled' }))
    render(<ExternalClaudeSection />)
    const toggle = screen.getByRole('switch')
    expect(toggle).toBeDisabled()
    await waitFor(() => expect(toggle).toBeEnabled())
    expect(write).not.toHaveBeenCalled()

    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).not.toBeChecked())
    expect(write.mock.calls).toEqual([[true], [false]])
  })

  it('lists the projects that still have their own entry and can turn them off', async () => {
    read.mockResolvedValue(state({ projects: ['C:/one', 'C:/two'] }))
    write.mockResolvedValue(state())
    render(<ExternalClaudeSection />)

    expect(await screen.findByText(/externalClaudeProjects C:\/one, C:\/two/)).toBeVisible()
    expect(screen.getByRole('switch')).not.toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'prefs.externalClaudeProjectsOff' }))

    await waitFor(() => expect(screen.queryByText(/externalClaudeProjects C/)).toBeNull())
    expect(write).toHaveBeenCalledWith(false)
  })

  it('leaves an entry the person wrote alone', async () => {
    read.mockResolvedValue(state({ status: 'foreign', otherProjects: ['C:/theirs'] }))
    render(<ExternalClaudeSection />)

    expect(await screen.findByText('prefs.externalClaudeForeign')).toBeVisible()
    expect(screen.getByText(/externalClaudeOtherProjects C:\/theirs/)).toBeVisible()
    expect(screen.getByRole('switch')).toBeDisabled()
  })

  it('replaces another installation only when turned on', async () => {
    read.mockResolvedValue(state({ status: 'otherInstallation' }))
    write.mockResolvedValue(state({ status: 'enabled' }))
    render(<ExternalClaudeSection />)

    expect(await screen.findByText('prefs.externalClaudeOtherInstallation')).toBeVisible()
    const toggle = screen.getByRole('switch')
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    expect(write).toHaveBeenCalledWith(true)
  })

  it('shows what is really there after a failed change', async () => {
    read.mockResolvedValueOnce(state()).mockResolvedValueOnce(state({ status: 'enabled' }))
    write.mockRejectedValue('configuration_changed')
    render(<ExternalClaudeSection />)
    const toggle = screen.getByRole('switch')
    await waitFor(() => expect(toggle).toBeEnabled())

    fireEvent.click(toggle)

    expect(await screen.findByRole('alert')).toHaveTextContent('prefs.externalClaudeError')
    expect(toggle).toBeChecked()
  })

  it('explains a missing bridge and an unreadable file', async () => {
    read.mockResolvedValueOnce(state()).mockRejectedValue('unreadable')
    write.mockRejectedValue('external_bridge_missing')
    render(<ExternalClaudeSection />)
    const toggle = screen.getByRole('switch')
    await waitFor(() => expect(toggle).toBeEnabled())

    fireEvent.click(toggle)

    expect(await screen.findByRole('alert')).toHaveTextContent('prefs.externalClaudeBridgeMissing')
    expect(toggle).toBeDisabled()
  })

  it('says when orchestration itself is off', async () => {
    withFeature(false)
    read.mockResolvedValue(state({ status: 'enabled' }))
    render(<ExternalClaudeSection />)

    expect(await screen.findByText('prefs.externalClaudeFeatureOff')).toBeVisible()
  })
})
