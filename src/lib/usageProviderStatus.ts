import type { UsageProviderId } from './types'

/** Shared per-provider usage read status for cards and topbar (#14). */
export type UsageProviderError = 'no_token' | 'unavailable' | 'rate_limited' | null

export type UsageProviderStatus = {
  loading: boolean
  error: UsageProviderError
  retryAt: number | null
  lastReadAt: number | null
}

export const EMPTY_USAGE_STATUS: UsageProviderStatus = {
  loading: false,
  error: null,
  retryAt: null,
  lastReadAt: null,
}

export type UsageStatusMap = Record<UsageProviderId, UsageProviderStatus>

export function emptyUsageStatusMap(): UsageStatusMap {
  return {
    claude: { ...EMPTY_USAGE_STATUS },
    codex: { ...EMPTY_USAGE_STATUS },
    antigravity: { ...EMPTY_USAGE_STATUS },
    kimi: { ...EMPTY_USAGE_STATUS },
    grok: { ...EMPTY_USAGE_STATUS },
    openrouter: { ...EMPTY_USAGE_STATUS },
  }
}
