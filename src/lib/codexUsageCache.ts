import { useUiStore } from '../stores/uiStore'
import {
  classifyUsageFailure,
  type DevDiagnosticSource,
  finishDevTrace,
  startDevTrace,
} from './devDiagnostics'
import { type CodexSessionUsage, type CodexUsage, getCodexUsage } from './tauri'
import { hasUsageAccess, isUsageAccessOff } from './usageAccess'
import { createUsageLoader, registerUsageLoad } from './usageLoader'
import { retryAfterFrom429, USAGE_HELD_BACK } from './usageThrottle'

// How long an API reading is reused by reads that are not forced: as long as the automatic sync.
const API_READING_TTL_MS = 10 * 60_000
/** How long a reading pushed by a Codex session stands in for the API. */
const SESSION_READING_TTL_MS = 10 * 60_000

let session: CodexSessionUsage | null = null
let lastApi: { usage: CodexUsage; at: number } | null = null

/** Reset credits only come from the API: a session reading carries the last ones it reported. */
function withApiCredits(usage: CodexUsage): CodexUsage {
  if (!lastApi) return usage
  return {
    ...usage,
    reset_credits: lastApi.usage.reset_credits,
    reset_credit_items: lastApi.usage.reset_credit_items,
  }
}

type CodexSource = Extract<DevDiagnosticSource, `codex.${string}`>

/** Errors the backend gives when there is no Codex sign-in to read with. */
const SIGNED_OUT = /no_oauth_token|no_home|codex_not_found/
/** A background read rides out this many failures in a row before it blanks the card. */
const FAILURES_BEFORE_BLANK = 3

/** One call's own state: overlapping loads must not see each other's failure. */
type CodexLoadCall = { forced: boolean; failure: unknown }

let failedReads = 0

const loader = createUsageLoader<CodexUsage, CodexLoadCall>({
  provider: 'codex',
  storageKey: 'onetho.codexUsageThrottle.v1',
  ttlMs: API_READING_TTL_MS,
  read: async () => {
    const usage = await getCodexUsage()
    lastApi = { usage, at: Date.now() }
    return usage
  },
  // `usage.rate_limited` is the plan's own limit being reached, a reading like any other.
  rateLimit: { fromError: retryAfterFrom429 },
  getError: (error) => (SIGNED_OUT.test(String(error)) ? 'no_token' : 'unavailable'),
  onSuccess: (usage) => {
    failedReads = 0
    const { setCodexUsage, setCodexUsageSource } = useUiStore.getState()
    setCodexUsage(usage)
    if (lastApi) setCodexUsageSource({ kind: 'api', at: lastApi.at })
  },
  onAccessOff: () => useUiStore.getState().setCodexUsage(null),
  onFailure: (error, call) => {
    call.failure = error
    const { codexUsage, setCodexUsage } = useUiStore.getState()
    // Held back or refused, the request says nothing about the reading on screen.
    if (error === USAGE_HELD_BACK || retryAfterFrom429(error) !== null) return codexUsage
    failedReads += 1
    if (!call.forced && failedReads < FAILURES_BEFORE_BLANK) return codexUsage
    setCodexUsage(null)
    return null
  },
})

registerUsageLoad('codex', (force) => loadCodexUsage(force))

/** The earliest time a request may reach the API: after the cooldown and the minimum gap. */
export function codexUsageNextRequestAt(): number {
  return loader.nextRequestAt()
}

/** The session reading, while it is recent and the API has not answered with something newer. */
function freshSession(): CodexSessionUsage | null {
  if (!session || Date.now() - session.at_ms >= SESSION_READING_TTL_MS) return null
  return session.at_ms >= (lastApi?.at ?? 0) ? session : null
}

/**
 * Codex usage from whichever source is newer: the reading the last Codex turn recorded in its
 * session file, or the API. A recent session reading spares the API call; a forced read always
 * asks the API, which also counts what other devices used.
 */
export async function getCachedCodexUsage(force = false): Promise<CodexUsage> {
  const { setCodexUsageSource } = useUiStore.getState()
  const reading = force ? null : freshSession()
  if (reading) {
    setCodexUsageSource({ kind: 'session', at: reading.at_ms })
    return withApiCredits(reading.usage)
  }
  const usage = await loader.get(force)
  if (lastApi) setCodexUsageSource({ kind: 'api', at: lastApi.at })
  return usage
}

/**
 * Reads Codex usage into the UI store, from the same source `getCachedCodexUsage` prefers. A
 * forced read that fails clears the card; a background one keeps the last reading for a while. A
 * refused request (429) always keeps it.
 */
export async function loadCodexUsage(
  force = false,
  source?: CodexSource,
): Promise<CodexUsage | null> {
  const trace = source ? startDevTrace(source) : null
  const reading = force ? null : freshSession()
  if (reading) {
    failedReads = 0
    const usage = withApiCredits(reading.usage)
    const { setCodexUsage, setCodexUsageSource, setUsageStatus } = useUiStore.getState()
    setCodexUsage(usage)
    setCodexUsageSource({ kind: 'session', at: reading.at_ms })
    setUsageStatus('codex', { error: null, retryAt: null, lastReadAt: reading.at_ms })
    if (trace) finishDevTrace(trace, 'succeeded')
    return usage
  }
  const call: CodexLoadCall = { forced: force, failure: null }
  const usage = await loader.load(force, call)
  if (trace) {
    if (call.failure === USAGE_HELD_BACK || !hasUsageAccess('codex'))
      finishDevTrace(trace, 'skipped')
    else if (call.failure === null) finishDevTrace(trace, 'succeeded')
    else finishDevTrace(trace, 'failed', classifyUsageFailure(call.failure), call.failure)
  }
  return usage
}

/** Takes a reading pushed by the session watcher and shows it when it is the newest. */
export function receiveCodexSessionUsage(reading: CodexSessionUsage | null): void {
  if (!reading || !hasUsageAccess('codex')) return
  if (session && session.at_ms >= reading.at_ms) return
  session = reading
  // The API already answered with something more recent.
  if (lastApi && lastApi.at > reading.at_ms) return
  failedReads = 0
  const { setCodexUsage, setCodexUsageSource, setUsageStatus } = useUiStore.getState()
  setCodexUsage(withApiCredits(reading.usage))
  setCodexUsageSource({ kind: 'session', at: reading.at_ms })
  setUsageStatus('codex', { error: null, retryAt: null, lastReadAt: reading.at_ms })
}

/** Forgets both sources and the request throttle; for tests. */
export function resetCodexUsageSources(): void {
  session = null
  lastApi = null
  failedReads = 0
  loader.reset()
}

export async function traceCachedCodexUsage(
  force: boolean,
  source: CodexSource,
): Promise<CodexUsage> {
  const trace = startDevTrace(source)
  try {
    const usage = await getCachedCodexUsage(force)
    finishDevTrace(trace, 'succeeded')
    return usage
  } catch (error) {
    const skipped = isUsageAccessOff(error) || error === USAGE_HELD_BACK
    finishDevTrace(
      trace,
      skipped ? 'skipped' : 'failed',
      skipped ? undefined : classifyUsageFailure(error),
    )
    throw error
  }
}
