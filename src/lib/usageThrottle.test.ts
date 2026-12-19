import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createUsageThrottle, retryAfterFrom429, USAGE_HELD_BACK } from './usageThrottle'

const STORAGE_KEY = 'onetho.testUsageThrottle.v1'
const GAP_MS = 30_000
const MINUTE = 60_000

const refuse =
  (message = 'API returned 429 Too Many Requests') =>
  async () => {
    throw new Error(message)
  }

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
    const throttle = createUsageThrottle(STORAGE_KEY)
    const fetch = vi.fn(async () => 'ok')
    await expect(throttle.run(fetch)).resolves.toBe('ok')
    await expect(throttle.run(fetch)).rejects.toBe(USAGE_HELD_BACK)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('allows another request after the minimum gap', async () => {
    const throttle = createUsageThrottle(STORAGE_KEY)
    const fetch = vi.fn(async () => 'ok')
    await throttle.run(fetch)
    vi.advanceTimersByTime(GAP_MS)
    await expect(throttle.run(fetch)).resolves.toBe('ok')
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('starts a cooldown after a 429 and persists it', async () => {
    const throttle = createUsageThrottle(STORAGE_KEY)
    await expect(throttle.run(refuse(), { fromError: retryAfterFrom429 })).rejects.toThrow(/429/)
    expect(throttle.retryAt()).toBe(Date.now() + MINUTE)

    const restored = createUsageThrottle(STORAGE_KEY)
    expect(restored.retryAt()).toBe(Date.now() + MINUTE)
    await expect(restored.run(async () => 'ok')).rejects.toBe(USAGE_HELD_BACK)
  })

  it('doubles the wait while the provider keeps refusing, up to 15 minutes', async () => {
    const throttle = createUsageThrottle(STORAGE_KEY)
    for (const minutes of [1, 2, 4, 8, 15, 15]) {
      await expect(throttle.run(refuse(), { fromError: retryAfterFrom429 })).rejects.toThrow()
      expect(throttle.retryAt()).toBe(Date.now() + minutes * MINUTE)
      vi.advanceTimersByTime(minutes * MINUTE)
    }
  })

  it.each([
    ['longer than the backoff', 300, 5 * MINUTE],
    ['shorter than the backoff', 0, MINUTE],
    ['longer than the limit', 7200, 15 * MINUTE],
  ])('handles a Retry-After %s', async (_, seconds, waitMs) => {
    const throttle = createUsageThrottle(STORAGE_KEY)
    const fetch = refuse(`API returned 429 retry-after=${seconds}`)
    await expect(throttle.run(fetch, { fromError: retryAfterFrom429 })).rejects.toThrow()
    expect(throttle.retryAt()).toBe(Date.now() + waitMs)
  })

  it('starts the backoff over after a success', async () => {
    const throttle = createUsageThrottle(STORAGE_KEY)
    const limited = { fromError: retryAfterFrom429 }
    await expect(throttle.run(refuse(), limited)).rejects.toThrow()
    vi.advanceTimersByTime(MINUTE)
    await throttle.run(async () => 'ok', limited)
    expect(throttle.retryAt()).toBeNull()
    vi.advanceTimersByTime(GAP_MS)
    await expect(throttle.run(refuse(), limited)).rejects.toThrow()
    expect(throttle.retryAt()).toBe(Date.now() + MINUTE)
  })

  it('starts no cooldown for other errors and keeps counting earlier refusals', async () => {
    const throttle = createUsageThrottle(STORAGE_KEY)
    const limited = { fromError: retryAfterFrom429 }
    await expect(throttle.run(refuse(), limited)).rejects.toThrow()
    vi.advanceTimersByTime(MINUTE)
    await expect(throttle.run(refuse('API returned 500'), limited)).rejects.toThrow(/500/)
    expect(throttle.retryAt()).toBeNull()
    vi.advanceTimersByTime(GAP_MS)
    await expect(throttle.run(refuse(), limited)).rejects.toThrow()
    expect(throttle.retryAt()).toBe(Date.now() + 2 * MINUTE)
  })

  it('reads a rate limit a provider reports in its answer', async () => {
    const throttle = createUsageThrottle(STORAGE_KEY)
    await throttle.run(async () => ({ status: 'rate_limited' }), {
      fromResult: (result) => (result.status === 'rate_limited' ? 0 : null),
    })
    expect(throttle.retryAt()).toBe(Date.now() + MINUTE)
  })

  it('reset also clears what was stored', async () => {
    const throttle = createUsageThrottle(STORAGE_KEY)
    await expect(throttle.run(refuse(), { fromError: retryAfterFrom429 })).rejects.toThrow()
    throttle.reset()
    await expect(createUsageThrottle(STORAGE_KEY).run(async () => 'ok')).resolves.toBe('ok')
  })
})
