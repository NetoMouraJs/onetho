import { renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  enabled: true,
  autoStart: true,
  canStart: true,
  status: vi.fn(),
  start: vi.fn(),
}))

vi.mock('../stores/projectsStore', () => ({
  useProjectsStore: {
    getState: () => ({
      preferences: {
        enabledFeatures: { openAgentLink: state.enabled },
        openAgentLinkHubAutoStart: state.autoStart,
      },
    }),
  },
}))

vi.mock('../lib/tauri/orchestrator', () => ({
  openAgentLinkHubStatus: () => state.status(),
  openAgentLinkHubStart: () => state.start(),
}))

import { useOpenAgentLinkHubAutoStart } from './useOpenAgentLinkHubAutoStart'

describe('useOpenAgentLinkHubAutoStart', () => {
  beforeEach(() => {
    state.enabled = true
    state.autoStart = true
    state.canStart = true
    state.status.mockReset()
    state.start.mockReset()
    state.status.mockImplementation(async () => ({ canStart: state.canStart }))
    state.start.mockResolvedValue({})
  })

  it('starts once when the feature, the preference and canStart allow it', async () => {
    const { rerender } = renderHook(({ hydrated }) => useOpenAgentLinkHubAutoStart(hydrated), {
      initialProps: { hydrated: true },
    })
    await waitFor(() => expect(state.start).toHaveBeenCalledTimes(1))
    rerender({ hydrated: true })
    await waitFor(() => expect(state.status).toHaveBeenCalledTimes(1))
    expect(state.start).toHaveBeenCalledTimes(1)
  })

  it('does not start when the preference is off', async () => {
    state.autoStart = false
    renderHook(() => useOpenAgentLinkHubAutoStart(true))
    await Promise.resolve()
    expect(state.status).not.toHaveBeenCalled()
    expect(state.start).not.toHaveBeenCalled()
  })

  it('does not start when the feature is off', async () => {
    state.enabled = false
    renderHook(() => useOpenAgentLinkHubAutoStart(true))
    await Promise.resolve()
    expect(state.status).not.toHaveBeenCalled()
  })

  it('does not start when canStart is false', async () => {
    state.canStart = false
    renderHook(() => useOpenAgentLinkHubAutoStart(true))
    await waitFor(() => expect(state.status).toHaveBeenCalledTimes(1))
    expect(state.start).not.toHaveBeenCalled()
  })
})
