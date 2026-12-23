import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useUiStore } from '../stores/uiStore'
import { setUsageAccess, USAGE_ACCESS_OFF } from './usageAccess'
import { createUsageLoader, loadUsage, registerUsageLoad } from './usageLoader'
import { USAGE_HELD_BACK } from './usageThrottle'

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-10-19T20:00:00Z'))
  window.localStorage.clear()
  setUsageAccess({ claude: true })
  useUiStore.getState().setUsageStatus('claude', {
    loading: false,
    error: null,
    retryAt: null,
    lastReadAt: null,
  })
})

afterEach(() => vi.useRealTimers())

describe('createUsageLoader', () => {
  it('holds a forced read inside the minimum request interval', async () => {
    const read = vi.fn(async () => 'reading')
    const loader = createUsageLoader({
      provider: 'claude',
      storageKey: 'loader-gap',
      ttlMs: 0,
      read,
    })

    await loader.get(true)
    await expect(loader.get(true)).rejects.toBe(USAGE_HELD_BACK)
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('waits through the persisted cooldown after a rate limit', async () => {
    const read = vi.fn().mockRejectedValueOnce('429 retry-after=90').mockResolvedValue('reading')
    const loader = createUsageLoader({
      provider: 'claude',
      storageKey: 'loader-cooldown',
      ttlMs: 0,
      read,
      rateLimit: { fromError: () => 90_000 },
    })

    await expect(loader.get(true)).rejects.toBe('429 retry-after=90')
    await expect(loader.get(true)).rejects.toBe(USAGE_HELD_BACK)
    expect(read).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(90_000)
    await expect(loader.get(true)).resolves.toBe('reading')
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('keeps loading true until all callers sharing an in-flight read finish', async () => {
    let finish: (value: string) => void = () => undefined
    const read = vi.fn(() => new Promise<string>((resolve) => (finish = resolve)))
    const loader = createUsageLoader({
      provider: 'claude',
      storageKey: 'loader-flight',
      ttlMs: 0,
      read,
    })

    const first = loader.load(true)
    const second = loader.load()
    expect(useUiStore.getState().usageStatus.claude.loading).toBe(true)
    finish('reading')
    await Promise.all([first, second])
    expect(useUiStore.getState().usageStatus.claude.loading).toBe(false)
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('does not read or leave an error when access is off', async () => {
    const read = vi.fn(async () => 'reading')
    const loader = createUsageLoader({
      provider: 'claude',
      storageKey: 'loader-access',
      ttlMs: 0,
      read,
    })
    setUsageAccess({ claude: false })

    await expect(loader.get(true)).rejects.toBe(USAGE_ACCESS_OFF)
    expect(read).not.toHaveBeenCalled()
    expect(useUiStore.getState().usageStatus.claude.error).toBeNull()
  })

  it('runs the load a provider registered, and refuses a provider without one', async () => {
    const load = vi.fn(async () => 'reading')
    registerUsageLoad('kimi', load)

    await expect(loadUsage('kimi', true)).resolves.toBe('reading')
    expect(load).toHaveBeenCalledWith(true)
    expect(() => loadUsage('openrouter')).toThrow('No usage load registered')
  })
})
