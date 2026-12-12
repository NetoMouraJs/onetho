import { useUiStore } from '../stores/uiStore'
import { getGrokUsage, type GrokUsage } from './tauri'
import { isUsageAccessOff } from './usageAccess'
import { makeTtlCache } from './ttlCache'
import { createUsageThrottle, USAGE_HELD_BACK } from './usageThrottle'

const API_READING_TTL_MS = 60_000
const COOLDOWN_BASE_MS = 60_000
const COOLDOWN_MAX_MS = 15 * 60_000

const throttle = createUsageThrottle({ storageKey: 'onetho.grokUsageThrottle.v1' })

export function grokUsageRetryAt(): number | null {
  return throttle.retryAt()
}

export function grokUsageNextRequestAt(): number {
  return throttle.nextRequestAt()
}

export function resetGrokUsageThrottle(): void {
  throttle.reset()
}

async function fetchGrokUsage(): Promise<GrokUsage> {
  return throttle.run(() => getGrokUsage(), {
    cooldownFromResult: (usage) => {
      if (usage.status !== 'rate_limited') return null
      return Math.min(COOLDOWN_BASE_MS * 2 ** throttle.consecutiveRateLimits(), COOLDOWN_MAX_MS)
    },
  })
}

const cachedGrokUsage = makeTtlCache(fetchGrokUsage, API_READING_TTL_MS)

export async function getCachedGrokUsage(force = false): Promise<GrokUsage> {
  return cachedGrokUsage(force && Date.now() >= grokUsageNextRequestAt())
}

export { USAGE_HELD_BACK as GROK_USAGE_HELD_BACK }

let reads = 0

export async function loadGrokUsage(force = false): Promise<GrokUsage | null> {
  const { setGrokUsageLoading } = useUiStore.getState()
  reads += 1
  setGrokUsageLoading(true)
  try {
    return await readGrokUsage(force)
  } finally {
    reads -= 1
    if (reads === 0) setGrokUsageLoading(false)
  }
}

async function readGrokUsage(force: boolean): Promise<GrokUsage | null> {
  const { setGrokUsage, setGrokUsageRetryAt } = useUiStore.getState()
  try {
    const usage = await getCachedGrokUsage(force)
    setGrokUsage(usage)
    setGrokUsageRetryAt(usage.status === 'rate_limited' ? grokUsageRetryAt() : null)
    return usage.status === 'ready' && usage.windows.length > 0 ? usage : null
  } catch (error) {
    if (isUsageAccessOff(error)) {
      setGrokUsage(null)
      setGrokUsageRetryAt(null)
      return null
    }
    if (error === USAGE_HELD_BACK) {
      setGrokUsageRetryAt(grokUsageRetryAt())
      return useUiStore.getState().grokUsage
    }
    setGrokUsage(null)
    setGrokUsageRetryAt(null)
    return null
  }
}
