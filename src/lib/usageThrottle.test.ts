import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cooldownFrom429Message, createUsageThrottle, USAGE_HELD_BACK } from './usageThrottle'

const STORAGE_KEY = 'onetho.testUsageThrottle.v1'
const GAP_MS = 30_000

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-10-19T20:00:00Z'))
  window.localStorage.removeItem(STORAGE_KEY)
})

afterEach(() => {
  vi.useRealTimers()
  window.localStorage.removeItem(STORAGE_KEY)
})

describe('createUsageThrottle', () => {
  it('holds a second request inside the minimum gap', async () => {
    const throttle = createUsageThrottle({ storageKey: STORAGE_KEY })
    const fetch = vi.fn(async () => 'ok')
    await expect(throttle.run(fetch)).resolves.toBe('ok')
    await expect(throttle.run(fetch)).rejects.toBe(USAGE_HELD_BACK)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('allows another request after the minimum gap', async () => {
    const throttle = createUsageThrottle({ storageKey: STORAGE_KEY })
    const fetch = vi.fn(async () => 'ok')
    await throttle.run(fetch)
    vi.advanceTimersByTime(GAP_MS)
    await expect(throttle.run(fetch)).resolves.toBe('ok')
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('starts a cooldown after a 429 and persists it', async () => {
    const throttle = createUsageThrottle({ storageKey: STORAGE_KEY })
    const fetch = vi.fn(async () => {
      throw new Error('API returned 429 Too Many Requests')
    })
    await expect(
      throttle.run(fetch, {
        cooldownFromError: (error) =>
          cooldownFrom429Message(error, throttle.consecutiveRateLimits()),
      }),
    ).rejects.toThrow(/429/)
    expect(throttle.retryAt()).toBe(Date.now() + 60_000)

    const restored = createUsageThrottle({ storageKey: STORAGE_KEY })
    expect(restored.retryAt()).toBe(Date.now() + 60_000)
    await expect(restored.run(async () => 'ok')).rejects.toBe(USAGE_HELD_BACK)
  })

  it('applies cooldownFromResult for payload rate limits', async () => {
    const throttle = createUsageThrottle({ storageKey: STORAGE_KEY })
    await throttle.run(async () => ({ status: 'rate_limited' }), {
      cooldownFromResult: (result) => (result.status === 'rate_limited' ? 60_000 : null),
    })
    expect(throttle.retryAt()).toBe(Date.now() + 60_000)
  })

  it('reset clears storage and allows an immediate request', async () => {
    const throttle = createUsageThrottle({ storageKey: STORAGE_KEY })
    await throttle.run(async () => 'ok')
    throttle.reset()
    await expect(throttle.run(async () => 'again')).resolves.toBe('again')
  })
})
