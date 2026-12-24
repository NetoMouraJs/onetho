import { useEffect, useState } from 'react'

import { useT } from '../../lib/i18n'
import { mcpExternalBridgeStatus, mcpSetExternalBridge } from '../../lib/tauri/mcp'
import type { ExternalBridgeStatus } from '../../lib/types'
import { useProjectsStore } from '../../stores/projectsStore'
import styles from './ExternalClaudeOrchestration.module.css'

export function ExternalClaudeOrchestration({ repo }: { repo: string }) {
  const t = useT()
  const orchestratorEnabled = useProjectsStore((s) => s.preferences.enabledFeatures.orchestrator)
  const [status, setStatus] = useState<ExternalBridgeStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<'generic' | 'missing' | null>(null)

  useEffect(() => {
    if (!repo) return
    let active = true
    mcpExternalBridgeStatus(repo)
      .then((current) => {
        if (active) setStatus(current)
      })
      .catch(() => {
        if (active) setError('generic')
      })
    return () => {
      active = false
    }
  }, [repo])

  const toggle = async (enabled: boolean) => {
    setBusy(true)
    setError(null)
    try {
      setStatus(await mcpSetExternalBridge(repo, enabled))
    } catch (reason) {
      setError(String(reason) === 'external_bridge_missing' ? 'missing' : 'generic')
      // Re-read after failure: the entry may have changed since the modal was opened.
      setStatus(await mcpExternalBridgeStatus(repo).catch(() => null))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={styles.setting}>
      <label className={styles.label}>
        <input
          type="checkbox"
          role="switch"
          checked={status === 'enabled'}
          disabled={!repo || status === null || status === 'foreign' || busy}
          onChange={(event) => void toggle(event.target.checked)}
        />
        {t('crud.externalClaudeOrchestration')}
      </label>
      <p>{t('crud.externalClaudeOrchestrationDesc')}</p>
      {!repo && <p>{t('crud.externalClaudeNoFolder')}</p>}
      {status === 'foreign' && <p role="status">{t('crud.externalClaudeForeign')}</p>}
      {status === 'otherInstallation' && (
        <p role="status">{t('crud.externalClaudeOtherInstallation')}</p>
      )}
      {!orchestratorEnabled && <p role="status">{t('crud.externalClaudePreferencesDisabled')}</p>}
      {error && (
        <p role="alert">
          {t(error === 'missing' ? 'crud.externalClaudeBridgeMissing' : 'crud.externalClaudeError')}
        </p>
      )}
    </div>
  )
}
