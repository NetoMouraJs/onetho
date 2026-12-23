import { useUiStore } from '../stores/uiStore'
import { getKimiUsage, type KimiUsage } from './tauri'
import { createUsageLoader, registerUsageLoad } from './usageLoader'
import { USAGE_HELD_BACK } from './usageThrottle'

const API_READING_TTL_MS = 60_000

const loader = createUsageLoader<KimiUsage>({
  provider: 'kimi',
  storageKey: 'onetho.kimiUsageThrottle.v1',
  ttlMs: API_READING_TTL_MS,
  read: () => getKimiUsage(),
  onSuccess: (usage) => useUiStore.getState().setKimiUsage(usage),
  onAccessOff: () => useUiStore.getState().setKimiUsage(null),
  onFailure: (error) => {
    const { kimiUsage, setKimiUsage } = useUiStore.getState()
    // A read held back never reached the API, so it has nothing new to say.
    if (error === USAGE_HELD_BACK) return kimiUsage
    setKimiUsage(null)
    return null
  },
})

registerUsageLoad('kimi', (force) => loadKimiUsage(force))

/** The earliest time a request may reach the API: after the minimum gap. */
export function kimiUsageNextRequestAt(): number {
  return loader.nextRequestAt()
}

/** Reads Kimi usage into the UI store, as the Kimi card and the polls do. */
export function loadKimiUsage(force = false): Promise<KimiUsage | null> {
  return loader.load(force)
}
