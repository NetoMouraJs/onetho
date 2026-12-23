import { beforeEach, describe, expect, it, vi } from 'vitest'

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))

import { useProjectsStore } from '../stores/projectsStore'
import { useUiStore } from '../stores/uiStore'
import { getCachedGrokUsage, loadGrokUsage, resetGrokUsageThrottle } from './grokUsageCache'
import { clearAllTtlCaches } from './ttlCache'
import { DEFAULT_PREFERENCES } from './types'
import { setUsageAccess } from './usageAccess'

const reading = {
  status: 'ready' as const,
  subscription_tier: 'SuperGrok',
  rate_limited: false,
  windows: [{ label: 'week', used_percent: 42, resets_at: '2099-01-01T00:00:00Z' }],
}

beforeEach(() => {
  useProjectsStore.setState({ preferences: DEFAULT_PREFERENCES })
  setUsageAccess({ grok: true })
  clearAllTtlCaches()
  resetGrokUsageThrottle()
  invoke.mockReset()
  invoke.mockResolvedValue(reading)
  useUiStore.setState({ grokUsage: null })
  useUiStore.getState().setUsageStatus('grok', { error: null, loading: false, retryAt: null })
})

describe('grok usage cache', () => {
  it('loads usage into the store', async () => {
    await loadGrokUsage(true)
    expect(useUiStore.getState().grokUsage).toEqual(reading)
    expect(invoke).toHaveBeenCalledWith('get_grok_usage')
  })

  it('reuses the ttl cache between reads', async () => {
    await getCachedGrokUsage(true)
    await getCachedGrokUsage()
    expect(invoke).toHaveBeenCalledTimes(1)
  })
})
