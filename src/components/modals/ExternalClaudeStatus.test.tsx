import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { mcpExternalBridgeStatus } from '../../lib/tauri/mcp'
import type { ExternalBridgeState } from '../../lib/types'
import { useUiStore } from '../../stores/uiStore'
import { ExternalClaudeStatus } from './ExternalClaudeStatus'

vi.mock('../../lib/tauri/mcp', () => ({ mcpExternalBridgeStatus: vi.fn() }))
vi.mock('../../lib/i18n', () => ({ useT: () => (key: string) => key }))

const read = vi.mocked(mcpExternalBridgeStatus)
const none: ExternalBridgeState = { status: 'disabled', projects: [], otherProjects: [] }

it.each([
  [{ ...none, status: 'enabled' as const }, 'prefs.externalClaudeLineOn'],
  [{ ...none, projects: ['C:/one'] }, 'prefs.externalClaudeLineSome'],
  [none, 'prefs.externalClaudeLineOff'],
])('says where Onetho is on and has no switch of its own', async (bridge, line) => {
  read.mockResolvedValue(bridge)
  render(<ExternalClaudeStatus />)

  expect(await screen.findByText(line)).toBeVisible()
  expect(screen.queryByRole('switch')).toBeNull()
})

it('opens the switch in Preferences, even when the state cannot be read', async () => {
  read.mockRejectedValue('unreadable')
  render(<ExternalClaudeStatus />)

  fireEvent.click(screen.getByRole('button', { name: 'prefs.externalClaudeOpenPreferences' }))

  expect(useUiStore.getState()).toMatchObject({
    openModal: 'preferences',
    modalContext: { category: 'orchestration', target: 'orchestration-external-claude' },
  })
})
