import { render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  openAgentLink: false,
  status: 'not_configured',
  checks: 0,
}))

vi.mock('../../../stores/projectsStore', () => ({
  useProjectsStore: (selector: (value: unknown) => unknown) =>
    selector({
      preferences: {
        enabledFeatures: {
          browser: false,
          graphify: false,
          aiMemory: false,
          mcp: false,
          playwright: false,
          orchestrator: false,
          openAgentLink: state.openAgentLink,
          prs: false,
          gsdSync: false,
          wsl: false,
          agentsPanel: false,
        },
        playwrightBrowserMode: 'shared',
        playwrightDedicatedHeadless: false,
      },
      setPreferences: vi.fn(),
    }),
}))
vi.mock('../../../lib/tauri/orchestrator', () => ({
  openAgentLinkStatus: async () => {
    state.checks += 1
    return { state: state.status, version: null, topology: null, roles: [], detail: null }
  },
}))

import { FeaturesStep } from './FeaturesStep'

describe('FeaturesStep OpenAgentLink row', () => {
  beforeEach(() => {
    state.openAgentLink = false
    state.status = 'not_configured'
    state.checks = 0
  })

  it('shows a setup warning while the feature is on and the Hub is not ready', async () => {
    state.openAgentLink = true
    render(<FeaturesStep expandSecondaryByDefault onOpenAgentLinkSettings={() => undefined} />)
    expect(await screen.findByText('Setup is missing.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Configure OpenAgentLink' })).toBeTruthy()
  })

  it('hides the warning when OpenAgentLink is ready', async () => {
    state.openAgentLink = true
    state.status = 'ready'
    render(<FeaturesStep expandSecondaryByDefault onOpenAgentLinkSettings={() => undefined} />)
    expect(await screen.findByText('OpenAgentLink')).toBeTruthy()
    await waitFor(() => expect(state.checks).toBe(1))
    expect(screen.queryByText('Setup is missing.')).toBeNull()
  })

  it('neither checks nor warns in the first-run wizard, which has no setup link', async () => {
    state.openAgentLink = true
    render(<FeaturesStep expandSecondaryByDefault />)
    expect(await screen.findByText('OpenAgentLink')).toBeTruthy()
    expect(state.checks).toBe(0)
    expect(screen.queryByText('Setup is missing.')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Configure OpenAgentLink' })).toBeNull()
  })
})
