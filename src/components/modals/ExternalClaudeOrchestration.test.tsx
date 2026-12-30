import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { mcpExternalBridgeStatus, mcpSetExternalBridge } from '../../lib/tauri/mcp'
import type { ExternalBridgeState, ExternalBridgeStatus } from '../../lib/types'
import { useProjectsStore } from '../../stores/projectsStore'
import { ExternalClaudeOrchestration } from './ExternalClaudeOrchestration'

vi.mock('../../lib/tauri/mcp', () => ({
  mcpExternalBridgeStatus: vi.fn(),
  mcpSetExternalBridge: vi.fn(),
}))
vi.mock('../../lib/i18n', () => ({ useT: () => (key: string) => key }))

const read = vi.mocked(mcpExternalBridgeStatus)
const write = vi.mocked(mcpSetExternalBridge)
const repo = 'C:/project/sub'
const root = 'C:/project'
const state = (status: ExternalBridgeStatus, path = root): ExternalBridgeState => ({
  status,
  root: path,
})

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
  it.each(['disabled', 'enabled', 'foreign', 'otherInstallation'] as const)(
    'shows the full resolved root when the status is %s',
    async (status) => {
      const root = 'C:/' + 'long-folder/'.repeat(20) + 'repo'
      read.mockResolvedValue({ status, root })
      render(<ExternalClaudeOrchestration repo={repo} />)
      expect(await screen.findByText(root)).toBeVisible()
    },
  )

  it('uses the main repository for a saved linked worktree', async () => {
    const saved = 'C:/project/.alethe/worktrees/task'
    read.mockResolvedValue(state('disabled'))
    write.mockResolvedValue(state('enabled'))
    render(<ExternalClaudeOrchestration repo={saved} />)
    expect(await screen.findByText(root)).toBeVisible()
    const toggle = screen.getByRole('switch')
    expect(toggle).toBeEnabled()
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    expect(write).toHaveBeenCalledWith(saved, true, root)
  })

  it.each(['worktrees', 'merge-envs'])(
    'blocks activation for a saved copy in %s',
    async (folder) => {
      const copy = 'C:/project/.alethe/' + folder + '/task'
      read.mockResolvedValue(state('disabled', copy))
      render(<ExternalClaudeOrchestration repo={copy} />)
      expect(await screen.findByText(copy)).toBeVisible()
      expect(screen.getByText('crud.externalClaudeTaskCopy')).toBeVisible()
      const toggle = screen.getByRole('switch')
      expect(toggle).toBeDisabled()
      fireEvent.click(toggle)
      expect(write).not.toHaveBeenCalled()
    },
  )

  it('allows disconnecting an existing copy but blocks reconnecting it', async () => {
    const copy = 'C:/project/.alethe/worktrees/copy'
    read.mockResolvedValue(state('enabled', copy))
    write.mockResolvedValue(state('disabled', copy))
    render(<ExternalClaudeOrchestration repo={copy} />)
    expect(await screen.findByText(copy)).toBeVisible()
    const toggle = screen.getByRole('switch')
    expect(toggle).toBeChecked()
    expect(toggle).toBeEnabled()
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).not.toBeChecked())
    expect(write).toHaveBeenCalledWith(copy, false, copy)
    expect(toggle).toBeDisabled()
  })

  it('shows the saved path and a specific error when the folder is missing', async () => {
    read.mockRejectedValue('external_bridge_folder_missing')
    render(<ExternalClaudeOrchestration repo={repo} />)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('crud.externalClaudeFolderMissing')
    expect(alert).toHaveTextContent(repo)
    expect(screen.getByRole('switch')).toBeDisabled()
    expect(write).not.toHaveBeenCalled()
  })

  it('clears the old root when the folder disappears before writing', async () => {
    read.mockResolvedValue(state('disabled'))
    write.mockRejectedValue('external_bridge_folder_missing')
    render(<ExternalClaudeOrchestration repo={repo} />)
    await screen.findByText(root)
    fireEvent.click(screen.getByRole('switch'))
    expect(await screen.findByRole('alert')).toHaveTextContent('crud.externalClaudeFolderMissing')
    expect(screen.getByText(repo)).toBeVisible()
    expect(screen.queryByText(root)).toBeNull()
    expect(screen.getByRole('switch')).toBeDisabled()
  })

  it('distinguishes an unreadable configuration from a missing folder', async () => {
    read.mockRejectedValue('unreadable')
    render(<ExternalClaudeOrchestration repo={repo} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('crud.externalClaudeError')
    expect(screen.getByRole('switch')).toBeDisabled()
  })

  it('applies a delayed second read after a failed write when the folder changed', async () => {
    const next = 'C:/new-root'
    let finishRead!: (value: ExternalBridgeState) => void
    read.mockResolvedValueOnce(state('disabled')).mockReturnValueOnce(
      new Promise((done) => {
        finishRead = done
      }),
    )
    write.mockRejectedValueOnce('external_bridge_root_changed')
    render(<ExternalClaudeOrchestration repo={repo} />)
    const toggle = screen.getByRole('switch')
    await screen.findByText(root)
    fireEvent.click(toggle)
    expect(await screen.findByRole('alert')).toHaveTextContent('crud.externalClaudeRootChanged')
    expect(screen.queryByText(next)).toBeNull()
    await act(async () => finishRead(state('disabled', next)))
    expect(await screen.findByText(next)).toBeVisible()
    expect(screen.queryByText(root)).toBeNull()
    expect(toggle).toBeEnabled()
  })

  it('requires a new click after the root changes between reading and writing', async () => {
    const next = 'C:/new-root'
    read.mockResolvedValueOnce(state('disabled')).mockResolvedValueOnce(state('disabled', next))
    write
      .mockRejectedValueOnce('external_bridge_root_changed')
      .mockResolvedValueOnce(state('enabled', next))
    render(<ExternalClaudeOrchestration repo={repo} />)
    const toggle = screen.getByRole('switch')
    await screen.findByText(root)
    fireEvent.click(toggle)
    expect(await screen.findByRole('alert')).toHaveTextContent('crud.externalClaudeRootChanged')
    expect(await screen.findByText(next)).toBeVisible()
    expect(screen.queryByText(root)).toBeNull()
    expect(write).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenLastCalledWith(repo, true, root)
    await waitFor(() => expect(toggle).toBeEnabled())
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    expect(write).toHaveBeenLastCalledWith(repo, true, next)
  })

  it('clears the previous status and root immediately while the new folder loads', async () => {
    read.mockResolvedValueOnce(state('enabled'))
    let resolve!: (value: ExternalBridgeState) => void
    read.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done
      }),
    )
    const view = render(<ExternalClaudeOrchestration repo={repo} />)
    await screen.findByText(root)
    expect(screen.getByRole('switch')).toBeChecked()
    view.rerender(<ExternalClaudeOrchestration repo="C:/other" />)
    expect(screen.queryByText(root)).toBeNull()
    expect(screen.getByRole('switch')).not.toBeChecked()
    expect(screen.getByRole('switch')).toBeDisabled()
    await act(async () => resolve(state('disabled', 'C:/other')))
    expect(screen.getByRole('switch')).toBeEnabled()
    expect(screen.getByText('C:/other')).toBeVisible()
  })

  it.each(['read', 'write'])('ignores a late %s for the previous folder', async (operation) => {
    let resolve!: (value: ExternalBridgeState) => void
    const late = new Promise<ExternalBridgeState>((done) => {
      resolve = done
    })
    if (operation === 'read') {
      read.mockReturnValueOnce(late)
    } else {
      read.mockResolvedValueOnce(state('disabled'))
      write.mockReturnValueOnce(late)
    }
    read.mockResolvedValueOnce(state('disabled', 'C:/other'))
    const view = render(<ExternalClaudeOrchestration repo={repo} />)
    if (operation === 'write') {
      await screen.findByText(root)
      fireEvent.click(screen.getByRole('switch'))
      expect(write).toHaveBeenCalledWith(repo, true, root)
    }
    view.rerender(<ExternalClaudeOrchestration repo="C:/other" />)
    await screen.findByText('C:/other')
    await act(async () => resolve(state('enabled')))
    expect(screen.getByRole('switch')).not.toBeChecked()
    expect(screen.getByRole('switch')).toBeEnabled()
    expect(screen.queryByText(root)).toBeNull()
    expect(screen.getByText('C:/other')).toBeVisible()
  })

  it('reads the file state, connects and disconnects', async () => {
    read.mockResolvedValue(state('disabled'))
    write.mockResolvedValueOnce(state('enabled')).mockResolvedValueOnce(state('disabled'))
    render(<ExternalClaudeOrchestration repo={repo} />)
    const toggle = screen.getByRole('switch')
    await waitFor(() => expect(toggle).toBeEnabled())
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    expect(write).toHaveBeenLastCalledWith(repo, true, root)
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).not.toBeChecked())
    expect(write).toHaveBeenLastCalledWith(repo, false, root)
  })

  it('blocks foreign entries and explains why', async () => {
    read.mockResolvedValue(state('foreign'))
    render(<ExternalClaudeOrchestration repo={repo} />)
    expect(await screen.findByText('crud.externalClaudeForeign')).toBeVisible()
    expect(screen.getByRole('switch')).toBeDisabled()
    expect(write).not.toHaveBeenCalled()
  })

  it('lets the user explicitly adopt the bridge from another installation', async () => {
    read.mockResolvedValue(state('otherInstallation'))
    write.mockResolvedValue(state('enabled'))
    render(<ExternalClaudeOrchestration repo={repo} />)
    expect(await screen.findByText('crud.externalClaudeOtherInstallation')).toBeVisible()
    const toggle = screen.getByRole('switch')
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    expect(write).toHaveBeenCalledWith(repo, true, root)
  })

  it('re-reads after a failed write and reports the error', async () => {
    read.mockResolvedValueOnce(state('disabled')).mockResolvedValueOnce(state('foreign'))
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
    read.mockResolvedValue(state('disabled'))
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
    read.mockResolvedValue(state('enabled'))
    render(<ExternalClaudeOrchestration repo={repo} />)
    expect(screen.getByText('crud.externalClaudePreferencesDisabled')).toBeVisible()
    await waitFor(() => expect(screen.getByRole('switch')).toBeChecked())
  })
})
