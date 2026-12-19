/** Thrown when a usage request is skipped because the min gap or cooldown still holds. */
export const USAGE_HELD_BACK = 'held_back'

type ThrottleState = {
  lastRequestAt: number
  retryAt: number
  consecutiveRateLimits: number
}

export type RateLimitReader<T> = {
  fromError?: (error: unknown) => number | null
  fromResult?: (result: T) => number | null
}

export type UsageThrottle = {
  nextRequestAt: () => number
  retryAt: () => number | null
  /**
   * Runs `fetch` when the throttle allows it and throws `USAGE_HELD_BACK` when it does not.
   * A provider says whether its answer or its error was a rate limit: null when it was not,
   * otherwise the wait in ms it asked for, 0 when it named none.
   */
  run: <T>(fetch: () => Promise<T>, rateLimit?: RateLimitReader<T>) => Promise<T>
  reset: () => void
}

const MIN_GAP_MS = 30_000
const COOLDOWN_BASE_MS = 60_000
const COOLDOWN_MAX_MS = 15 * 60_000

const NO_THROTTLE: ThrottleState = {
  lastRequestAt: 0,
  retryAt: 0,
  consecutiveRateLimits: 0,
}

function finiteNonNeg(n: unknown): number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0
}

/**
 * Per-provider usage request throttle: minimum gap between API calls and a persisted cooldown
 * after a rate limit, doubling while the provider keeps refusing (#14).
 */
export function createUsageThrottle(storageKey: string): UsageThrottle {
  function read(): ThrottleState {
    try {
      const stored: unknown = JSON.parse(window.localStorage.getItem(storageKey) ?? 'null')
      if (!stored || typeof stored !== 'object') return { ...NO_THROTTLE }
      const value = stored as Partial<ThrottleState>
      return {
        lastRequestAt: Math.min(finiteNonNeg(value.lastRequestAt), Date.now()),
        retryAt: Math.min(finiteNonNeg(value.retryAt), Date.now() + COOLDOWN_MAX_MS),
        consecutiveRateLimits: Math.min(finiteNonNeg(value.consecutiveRateLimits), 10),
      }
    } catch {
      return { ...NO_THROTTLE }
    }
  }

  let state = read()

  function save(): void {
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(state))
    } catch {
      // Without storage the throttle still holds for this session.
    }
  }

  function nextRequestAt(): number {
    return Math.max(state.retryAt, state.lastRequestAt + MIN_GAP_MS)
  }

  function retryAt(): number | null {
    return state.retryAt > Date.now() ? state.retryAt : null
  }

  function startCooldown(askedMs: number): void {
    // The Claude API answers 429 with `Retry-After: 0`, so the header only lengthens the backoff.
    const backoffMs = COOLDOWN_BASE_MS * 2 ** state.consecutiveRateLimits
    state = {
      ...state,
      retryAt: Date.now() + Math.min(Math.max(askedMs, backoffMs), COOLDOWN_MAX_MS),
      consecutiveRateLimits: Math.min(state.consecutiveRateLimits + 1, 10),
    }
    save()
  }

  function clearCooldown(): void {
    state = { ...state, retryAt: 0, consecutiveRateLimits: 0 }
    save()
  }

  async function run<T>(
    fetch: () => Promise<T>,
    { fromError, fromResult }: RateLimitReader<T> = {},
  ): Promise<T> {
    if (Date.now() < nextRequestAt()) throw USAGE_HELD_BACK
    state = { ...state, lastRequestAt: Date.now() }
    save()
    let result: T
    try {
      result = await fetch()
    } catch (error) {
      const asked = fromError?.(error) ?? null
      if (asked !== null) startCooldown(asked)
      throw error
    }
    const asked = fromResult?.(result) ?? null
    if (asked === null) clearCooldown()
    else startCooldown(asked)
    return result
  }

  function reset(): void {
    state = { ...NO_THROTTLE }
    try {
      window.localStorage.removeItem(storageKey)
    } catch {
      // Nothing stored to clear.
    }
  }

  return {
    nextRequestAt,
    retryAt,
    run,
    reset,
  }
}

/** Reads a 429 from a failed request: the wait its `Retry-After` asked for, null for other errors. */
export function retryAfterFrom429(error: unknown): number | null {
  const message = String(error)
  if (!/API returned 429\b/.test(message)) return null
  return Number(/retry-after=(\d+)/.exec(message)?.[1] ?? 0) * 1000
}
