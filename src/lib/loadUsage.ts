import { loadClaudeUsage } from './claudeUsageCache'
import { loadGrokUsage } from './grokUsageCache'
import type { DevDiagnosticSource } from './devDiagnostics'
import type { UsageProviderId } from './types'

/**
 * Loads usage for a provider into the UI store (#14).
 * Slice 1 wires Claude and Grok; other providers keep their existing call sites until migrated.
 */
export async function loadUsage(
  provider: UsageProviderId,
  options: {
    force?: boolean
    source?: Extract<DevDiagnosticSource, `claude.${string}`>
  } = {},
): Promise<unknown> {
  const force = options.force ?? false
  switch (provider) {
    case 'claude':
      return loadClaudeUsage(force, options.source ?? 'claude.titlebarPoll')
    case 'grok':
      return loadGrokUsage(force)
    default:
      throw new Error(`loadUsage(${provider}) is not wired yet`)
  }
}
