import { useUiStore } from '../stores/uiStore'
import { getGrokUsage, type GrokUsage } from './tauri'
import { isUsageAccessOff } from './usageAccess'
import { makeTtlCache } from './ttlCache'

const API_READING_TTL_MS = 60_000
const MIN_SYNC_GAP_MS = 30_000
const COOLDOWN_BASE_MS = 60_000
const COOLDOWN_MAX_MS = 15 * 60_000
const HELD_BACK = 'held_back'
const THROTTLE_KEY = 'onetho.grokUsageThrottle.v1'

type Throttle = { lastRequestAt: number; retryAt: number; consecutiveRateLimits: number }

const NO_THROTTLE: Throttle = { lastRequestAt: 0, retryAt: 0, consecutiveRateLimits: 0 }

function readThrottle(): Throttle {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(THROTTLE_KEY) ?? 'null')
    if (!stored || typeof stored !== 'object') return { ...NO_THROTTLE }
    const value = stored as Partial<Throttle>
    const number = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0)
    return {
      lastRequestAt: Math.min(number(value.lastRequestAt), Date.now()),
      retryAt: Math.min(number(value.retryAt), Date.now() + COOLDOWN_MAX_MS),
      consecutiveRateLimits: Math.min(number(value.consecutiveRateLimits), 10),
    }
  } catch {
    return { ...NO_THROTTLE }
  }
}

let throttle = readThrottle()

function saveThrottle(): void {
  try {
    window.localStorage.setItem(THROTTLE_KEY, JSON.stringify(throttle))
  } catch {
    // Without storage the throttle still holds for this session.
  }
}

export function grokUsageRetryAt(): number | null {
  return throttle.retryAt > Date.now() ? throttle.retryAt : null
}

export function grokUsageNextRequestAt(): number {
  return Math.max(throttle.retryAt, throttle.lastRequestAt + MIN_SYNC_GAP_MS)
}

export function resetGrokUsageThrottle(): void {
  throttle = { ...NO_THROTTLE }
  try {
    window.localStorage.removeItem(THROTTLE_KEY)
  } catch {
    // Nothing stored to clear.
  }
}

async function fetchGrokUsage(): Promise<GrokUsage> {
  if (Date.now() < grokUsageNextRequestAt()) throw HELD_BACK
  throttle.lastRequestAt = Date.now()
  saveThrottle()
  const usage = await getGrokUsage()
  if (usage.status === 'rate_limited') {
    throttle = {
      ...throttle,
      retryAt: Date.now() + COOLDOWN_BASE_MS * 2 ** throttle.consecutiveRateLimits,
      consecutiveRateLimits: Math.min(throttle.consecutiveRateLimits + 1, 10),
    }
    throttle.retryAt = Math.min(throttle.retryAt, Date.now() + COOLDOWN_MAX_MS)
    saveThrottle()
    return usage
  }
  throttle = { ...throttle, retryAt: 0, consecutiveRateLimits: 0 }
  saveThrottle()
  return usage
}

const cachedGrokUsage = makeTtlCache(fetchGrokUsage, API_READING_TTL_MS)

export async function getCachedGrokUsage(force = false): Promise<GrokUsage> {
  return cachedGrokUsage(force && Date.now() >= grokUsageNextRequestAt())
}

export { HELD_BACK as GROK_USAGE_HELD_BACK }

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
    if (error === HELD_BACK) {
      setGrokUsageRetryAt(grokUsageRetryAt())
      return useUiStore.getState().grokUsage
    }
    setGrokUsage(null)
    setGrokUsageRetryAt(null)
    return null
  }
}
