/** Thrown when a usage request is skipped because the min gap or cooldown still holds. */
export const USAGE_HELD_BACK = 'held_back'

export type UsageThrottleOptions = {
  storageKey: string
  minGapMs?: number
  cooldownBaseMs?: number
  cooldownMaxMs?: number
}

type ThrottleState = {
  lastRequestAt: number
  retryAt: number
  consecutiveRateLimits: number
}

export type UsageThrottle = {
  nextRequestAt: () => number
  retryAt: () => number | null
  consecutiveRateLimits: () => number
  /**
   * Runs `fetch` when the throttle allows it. Throws `USAGE_HELD_BACK` when held back.
   * `cooldownFromError` / `cooldownFromResult` decide whether a 429-style cooldown starts.
   */
  run: <T>(
    fetch: () => Promise<T>,
    opts?: {
      cooldownFromError?: (error: unknown) => number | null
      cooldownFromResult?: (result: T) => number | null
    },
  ) => Promise<T>
  reset: () => void
}

const DEFAULT_MIN_GAP_MS = 30_000
const DEFAULT_COOLDOWN_BASE_MS = 60_000
const DEFAULT_COOLDOWN_MAX_MS = 15 * 60_000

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
 * after rate limits (#14). Claude and Grok share this; other providers can adopt it later.
 */
export function createUsageThrottle(options: UsageThrottleOptions): UsageThrottle {
  const minGapMs = options.minGapMs ?? DEFAULT_MIN_GAP_MS
  const cooldownMaxMs = options.cooldownMaxMs ?? DEFAULT_COOLDOWN_MAX_MS
  const { storageKey } = options
  void options.cooldownBaseMs

  function read(): ThrottleState {
    try {
      const stored: unknown = JSON.parse(window.localStorage.getItem(storageKey) ?? 'null')
      if (!stored || typeof stored !== 'object') return { ...NO_THROTTLE }
      const value = stored as Partial<ThrottleState>
      return {
        lastRequestAt: Math.min(finiteNonNeg(value.lastRequestAt), Date.now()),
        retryAt: Math.min(finiteNonNeg(value.retryAt), Date.now() + cooldownMaxMs),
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
    return Math.max(state.retryAt, state.lastRequestAt + minGapMs)
  }

  function retryAt(): number | null {
    return state.retryAt > Date.now() ? state.retryAt : null
  }

  function applyCooldown(ms: number): void {
    state = {
      ...state,
      retryAt: Math.min(Date.now() + ms, Date.now() + cooldownMaxMs),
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
    opts?: {
      cooldownFromError?: (error: unknown) => number | null
      cooldownFromResult?: (result: T) => number | null
    },
  ): Promise<T> {
    if (Date.now() < nextRequestAt()) throw USAGE_HELD_BACK
    state = { ...state, lastRequestAt: Date.now() }
    save()
    try {
      const result = await fetch()
      const fromResult = opts?.cooldownFromResult?.(result) ?? null
      if (fromResult !== null) applyCooldown(fromResult)
      else clearCooldown()
      return result
    } catch (error) {
      const fromError = opts?.cooldownFromError?.(error) ?? null
      if (fromError !== null) applyCooldown(fromError)
      throw error
    }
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
    consecutiveRateLimits: () => state.consecutiveRateLimits,
    run,
    reset,
  }
}

/** Claude/Grok-style 429 message → cooldown ms using the throttle's consecutive count. */
export function cooldownFrom429Message(
  error: unknown,
  consecutiveRateLimits: number,
  cooldownBaseMs = DEFAULT_COOLDOWN_BASE_MS,
  cooldownMaxMs = DEFAULT_COOLDOWN_MAX_MS,
): number | null {
  const message = String(error)
  if (!/API returned 429\b/.test(message)) return null
  const retryAfterMs = Number(/retry-after=(\d+)/.exec(message)?.[1] ?? 0) * 1000
  const backoffMs = cooldownBaseMs * 2 ** consecutiveRateLimits
  return Math.min(Math.max(retryAfterMs, backoffMs), cooldownMaxMs)
}
