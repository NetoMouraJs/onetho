import { useUiStore } from '../stores/uiStore'
import {
  classifyUsageFailure,
  type DevDiagnosticSource,
  finishDevTrace,
  startDevTrace,
} from './devDiagnostics'
import { loadClaudePlan } from './claudePlan'
import { type ClaudeSessionUsage, type ClaudeUsage, getClaudeUsage } from './tauri'
import { makeTtlCache } from './ttlCache'
import { hasUsageAccess, isUsageAccessOff } from './usageAccess'
import { cooldownFrom429Message, createUsageThrottle, USAGE_HELD_BACK } from './usageThrottle'

// How long an API reading is reused by reads that are not forced: as long as the automatic sync.
const API_READING_TTL_MS = 10 * 60_000
/** How long a reading pushed by a Claude status line stands in for the API. */
const SESSION_READING_TTL_MS = 10 * 60_000

const throttle = createUsageThrottle({ storageKey: 'onetho.claudeUsageThrottle.v1' })

/** When the next Claude usage request may go out after a 429, or null when nothing holds it. */
export function claudeUsageRetryAt(): number | null {
  return throttle.retryAt()
}

/** The earliest time a request may reach the API: after the cooldown and the minimum gap. */
export function claudeUsageNextRequestAt(): number {
  return throttle.nextRequestAt()
}

/** Clears the request throttle; for tests. */
export function resetClaudeUsageCooldown(): void {
  throttle.reset()
}

/**
 * Every Claude usage request goes through here. Requests are at least MIN_SYNC_GAP_MS apart,
 * and after a 429 none goes out until the cooldown ends (Retry-After, or a doubling backoff
 * without one): another request only keeps the limit hit.
 */
async function fetchClaudeUsage(): Promise<ClaudeUsage> {
  const usage = await throttle.run(() => getClaudeUsage(), {
    cooldownFromError: (error) => cooldownFrom429Message(error, throttle.consecutiveRateLimits()),
  })
  lastApi = { usage, at: Date.now() }
  return usage
}

const cachedClaudeUsage = makeTtlCache(fetchClaudeUsage, API_READING_TTL_MS)

let session: ClaudeSessionUsage | null = null
let lastApi: { usage: ClaudeUsage; at: number } | null = null

/** The status line only reports the 5h and weekly windows: the rest comes from the last API read. */
function withApiDetails(usage: ClaudeUsage): ClaudeUsage {
  if (!lastApi) return usage
  return {
    ...usage,
    seven_day_opus: lastApi.usage.seven_day_opus,
    model_limits: lastApi.usage.model_limits,
  }
}

function freshSession(): ClaudeSessionUsage | null {
  return session && Date.now() - session.at_ms < SESSION_READING_TTL_MS ? session : null
}

function fromSession(reading: ClaudeSessionUsage): ClaudeUsage {
  useUiStore.getState().setClaudeUsageSource({ kind: 'session', at: reading.at_ms })
  return withApiDetails(reading.usage)
}

/**
 * Claude usage from whichever source is newer: the reading the last Claude response passed to its
 * status line, or the API. A recent status line reading spares the API call. A forced read asks
 * the API, which also counts what other devices used, and falls back to the status line when the
 * API refuses or holds it back; inside the minimum gap it is served like a regular one.
 */
export async function getCachedClaudeUsage(force = false): Promise<ClaudeUsage> {
  const reading = freshSession()
  if (!force && reading && reading.at_ms >= (lastApi?.at ?? 0)) return fromSession(reading)
  try {
    const usage = await cachedClaudeUsage(force && Date.now() >= claudeUsageNextRequestAt())
    if (lastApi) useUiStore.getState().setClaudeUsageSource({ kind: 'api', at: lastApi.at })
    return usage
  } catch (error) {
    const fallback = freshSession()
    if (!fallback || isUsageAccessOff(error)) throw error
    return fromSession(fallback)
  }
}

/** Takes a reading a Claude status line pushed and shows it when it is the newest. */
export function receiveClaudeSessionUsage(reading: ClaudeSessionUsage | null): void {
  if (!reading || !hasUsageAccess('claude')) return
  if (session && session.at_ms >= reading.at_ms) return
  session = reading
  // The API already answered with something more recent.
  if (lastApi && lastApi.at > reading.at_ms) return
  const { setClaudeUsage, setClaudeUsageError } = useUiStore.getState()
  setClaudeUsage(fromSession(reading))
  setClaudeUsageError(null)
  void loadClaudePlan()
}

/** Forgets both sources; for tests. */
export function resetClaudeUsageSources(): void {
  session = null
  lastApi = null
}

let reads = 0

/**
 * Reads Claude usage into the UI store. The usage API rate limits readily, so a failed read keeps
 * the last reading on screen and records that it could not be refreshed; only a missing token
 * clears it. The store says a read is on its way for as long as any caller waits on one.
 */
export async function loadClaudeUsage(
  force = false,
  source: Extract<DevDiagnosticSource, `claude.${string}`> = 'claude.titlebarPoll',
): Promise<ClaudeUsage | null> {
  const { setClaudeUsageLoading } = useUiStore.getState()
  reads += 1
  setClaudeUsageLoading(true)
  try {
    return await readClaudeUsage(force, source)
  } finally {
    reads -= 1
    if (reads === 0) setClaudeUsageLoading(false)
  }
}

async function readClaudeUsage(
  force: boolean,
  source: Extract<DevDiagnosticSource, `claude.${string}`>,
): Promise<ClaudeUsage | null> {
  const trace = startDevTrace(source)
  const { setClaudeUsage, setClaudeUsageError } = useUiStore.getState()
  try {
    const usage = await getCachedClaudeUsage(force)
    setClaudeUsage(usage)
    setClaudeUsageError(null)
    // Status line pushes keep a known plan; reads through the API pick up a changed one.
    void loadClaudePlan(true)
    finishDevTrace(trace, 'succeeded')
    return usage
  } catch (error) {
    // Turned off is a choice, not a failure: leave nothing on screen and report no error.
    if (isUsageAccessOff(error)) {
      setClaudeUsage(null)
      setClaudeUsageError(null)
      finishDevTrace(trace, 'skipped')
      return null
    }
    const nextTry = claudeUsageRetryAt()
    // A read held back never reached the API, so it has nothing new to say: only the cooldown
    // is worth showing.
    if (error === USAGE_HELD_BACK) {
      if (nextTry !== null) setClaudeUsageError('rate_limited', nextTry)
      finishDevTrace(trace, 'skipped')
      return null
    }
    const missingToken = String(error).includes('no_token')
    if (missingToken) setClaudeUsage(null)
    if (nextTry !== null) {
      setClaudeUsageError('rate_limited', nextTry)
    } else {
      setClaudeUsageError(missingToken ? 'no_token' : 'unavailable')
    }
    finishDevTrace(trace, 'failed', classifyUsageFailure(error), error)
    return null
  }
}
