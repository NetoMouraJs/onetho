import { useUiStore } from '../stores/uiStore'
import { type AntigravityUsage, getAntigravityUsage } from './tauri'
import { createUsageLoader, registerUsageLoad } from './usageLoader'
import { USAGE_HELD_BACK } from './usageThrottle'

const API_READING_TTL_MS = 60_000

// `usage.rate_limited` is a quota bucket running out, a reading like any other.
const loader = createUsageLoader<AntigravityUsage>({
  provider: 'antigravity',
  storageKey: 'onetho.antigravityUsageThrottle.v1',
  ttlMs: API_READING_TTL_MS,
  read: () => getAntigravityUsage(),
  onSuccess: (usage) => useUiStore.getState().setAntigravityUsage(usage),
  onAccessOff: () => useUiStore.getState().setAntigravityUsage(null),
  onFailure: (error) => {
    const { antigravityUsage, setAntigravityUsage } = useUiStore.getState()
    // A read held back never reached the API, so it has nothing new to say.
    if (error === USAGE_HELD_BACK) return antigravityUsage
    setAntigravityUsage(null)
    return null
  },
})

registerUsageLoad('antigravity', (force) => loadAntigravityUsage(force))

/** The earliest time a request may reach the API: after the minimum gap. */
export function antigravityUsageNextRequestAt(): number {
  return loader.nextRequestAt()
}

/** Clears the request throttle; for tests. */
export function resetAntigravityUsageThrottle(): void {
  loader.reset()
}

/** Reads Antigravity usage, without writing it to the UI store. */
export function getCachedAntigravityUsage(force = false): Promise<AntigravityUsage> {
  return loader.get(force)
}

/** Reads Antigravity usage into the UI store, as the Antigravity card and the polls do. */
export function loadAntigravityUsage(force = false): Promise<AntigravityUsage | null> {
  return loader.load(force)
}
