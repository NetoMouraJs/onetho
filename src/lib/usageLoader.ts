import { type UsageError, useUiStore } from '../stores/uiStore'
import { makeTtlCache } from './ttlCache'
import type { UsageProviderId } from './types'
import { isUsageAccessOff, withUsageAccess } from './usageAccess'
import { createUsageThrottle, type RateLimitReader, USAGE_HELD_BACK } from './usageThrottle'

export type UsageLoader<T, C = undefined> = {
  load: (force?: boolean, context?: C) => Promise<T | null>
  get: (force?: boolean, context?: C) => Promise<T>
  retryAt: () => number | null
  nextRequestAt: () => number
  reset: () => void
}

type UsageLoaderOptions<T, C> = {
  provider: UsageProviderId
  storageKey: string
  ttlMs: number
  read: (force: boolean, context: C) => Promise<T>
  rateLimit?: RateLimitReader<T>
  getError?: (error: unknown) => UsageError | null
  onSuccess?: (value: T, context: C) => void
  onFailure?: (error: unknown, context: C) => Promise<T | null> | T | null
  onAccessOff?: () => void
  isRateLimited?: (value: T) => boolean
}

export function createUsageLoader<T, C = undefined>(
  options: UsageLoaderOptions<T, C>,
): UsageLoader<T, C> {
  const throttle = createUsageThrottle(options.storageKey)
  let loading = 0
  let readForce = false
  let readContext: C = undefined as C
  const cachedRead = makeTtlCache(
    () =>
      withUsageAccess(options.provider, () =>
        throttle.run(() => options.read(readForce, readContext), options.rateLimit),
      ),
    options.ttlMs,
  )

  async function get(force = false, context: C = undefined as C): Promise<T> {
    readForce = force && Date.now() >= throttle.nextRequestAt()
    readContext = context
    return cachedRead(readForce)
  }

  async function load(force = false, context: C = undefined as C): Promise<T | null> {
    const setStatus = useUiStore.getState().setUsageStatus
    loading += 1
    readForce = force && Date.now() >= throttle.nextRequestAt()
    readContext = context
    setStatus(options.provider, { loading: true })
    try {
      const value = await get(force, context)
      options.onSuccess?.(value, context)
      setStatus(options.provider, {
        loading: loading > 1,
        error: options.isRateLimited?.(value) ? 'rate_limited' : null,
        retryAt: options.isRateLimited?.(value) ? throttle.retryAt() : null,
        lastReadAt: Date.now(),
      })
      return value
    } catch (error) {
      if (isUsageAccessOff(error)) {
        options.onAccessOff?.()
        setStatus(options.provider, { error: null, retryAt: null, lastReadAt: null })
        return null
      }
      if (error === USAGE_HELD_BACK) {
        const retryAt = throttle.retryAt()
        if (retryAt !== null) setStatus(options.provider, { error: 'rate_limited', retryAt })
        return options.onFailure ? await options.onFailure(error, context) : null
      }
      const retryAt = throttle.retryAt()
      setStatus(options.provider, {
        error: retryAt ? 'rate_limited' : (options.getError?.(error) ?? 'unavailable'),
        retryAt,
      })
      return options.onFailure ? await options.onFailure(error, context) : null
    } finally {
      loading -= 1
      setStatus(options.provider, { loading: loading > 0 })
    }
  }

  return {
    load,
    get,
    retryAt: () => throttle.retryAt(),
    nextRequestAt: () => throttle.nextRequestAt(),
    reset: () => throttle.reset(),
  }
}

type UsageLoad = (force?: boolean) => Promise<unknown>

const loads = new Map<UsageProviderId, UsageLoad>()

/** Registers the read a provider's card uses, so `loadUsage` runs exactly that one. */
export function registerUsageLoad(provider: UsageProviderId, load: UsageLoad): void {
  loads.set(provider, load)
}

export function loadUsage(provider: UsageProviderId, force = false): Promise<unknown> {
  const load = loads.get(provider)
  if (!load) throw new Error(`No usage load registered for ${provider}`)
  return load(force)
}
