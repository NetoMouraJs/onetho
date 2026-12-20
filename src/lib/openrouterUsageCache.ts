import { useUiStore } from '../stores/uiStore'
import { getOpenRouterUsage, type OpenRouterUsage } from './tauri'
import { createUsageLoader, registerUsageLoad } from './usageLoader'
import { USAGE_HELD_BACK } from './usageThrottle'

const API_READING_TTL_MS = 60_000

const loader = createUsageLoader<OpenRouterUsage>({
  provider: 'openrouter',
  storageKey: 'onetho.openrouterUsageThrottle.v1',
  ttlMs: API_READING_TTL_MS,
  read: () => getOpenRouterUsage(),
  onSuccess: (usage) => useUiStore.getState().setOpenRouterUsage(usage),
  onAccessOff: () => useUiStore.getState().setOpenRouterUsage(null),
  onFailure: (error) => {
    const { openrouterUsage, setOpenRouterUsage } = useUiStore.getState()
    // A read held back never reached the API, so it has nothing new to say.
    if (error === USAGE_HELD_BACK) return openrouterUsage
    setOpenRouterUsage(null)
    return null
  },
})

registerUsageLoad('openrouter', (force) => loadOpenRouterUsage(force))

/** The earliest time a request may reach the API: after the minimum gap. */
export function openRouterUsageNextRequestAt(): number {
  return loader.nextRequestAt()
}

let lastLoad: Promise<OpenRouterUsage | null> = Promise.resolve(null)

/** Reads OpenRouter usage into the UI store, as the OpenRouter card and the polls do. */
export function loadOpenRouterUsage(force = false): Promise<OpenRouterUsage | null> {
  lastLoad = loader.load(force)
  return lastLoad
}

/**
 * Reads again after the stored key changed. A read already on its way may carry the old key, so it
 * ends first; the gap between requests does not apply, since the last one answered for another key.
 */
export async function reloadOpenRouterUsage(): Promise<OpenRouterUsage | null> {
  await lastLoad
  loader.reset()
  return loadOpenRouterUsage(true)
}
