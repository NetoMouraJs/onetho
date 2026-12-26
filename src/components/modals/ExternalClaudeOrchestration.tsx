import { useEffect, useRef, useState } from 'react'

import { useT } from '../../lib/i18n'
import { mcpExternalBridgeStatus, mcpSetExternalBridge } from '../../lib/tauri/mcp'
import { isOnethoTaskFolder } from '../../lib/terminalFactory'
import type { ExternalBridgeState } from '../../lib/types'
import { useProjectsStore } from '../../stores/projectsStore'
import styles from './ExternalClaudeOrchestration.module.css'

function readError(reason: unknown) {
  return String(reason) === 'external_bridge_folder_missing'
    ? 'crud.externalClaudeFolderMissing'
    : 'crud.externalClaudeError'
}

export function ExternalClaudeOrchestration({ repo }: { repo: string }) {
  // A new folder starts with a disabled switch, even before the next read runs.
  return <BridgeSwitch key={repo} repo={repo} />
}

function BridgeSwitch({ repo }: { repo: string }) {
  const t = useT()
  const orchestratorEnabled = useProjectsStore((s) => s.preferences.enabledFeatures.orchestrator)
  const [bridge, setBridge] = useState<ExternalBridgeState | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<
    | 'crud.externalClaudeError'
    | 'crud.externalClaudeBridgeMissing'
    | 'crud.externalClaudeRootChanged'
    | 'crud.externalClaudeFolderMissing'
    | null
  >(null)
  const active = useRef(false)

  useEffect(() => {
    if (!repo) return
    active.current = true
    let cancelled = false
    mcpExternalBridgeStatus(repo)
      .then((current) => {
        if (!cancelled) setBridge(current)
      })
      .catch((reason) => {
        if (!cancelled) setError(readError(reason))
      })
    return () => {
      cancelled = true
      active.current = false
    }
  }, [repo])

  const taskCopy = bridge !== null && isOnethoTaskFolder(bridge.root)
  const blocked =
    !bridge || bridge.status === 'foreign' || busy || (taskCopy && bridge.status !== 'enabled')
  const toggle = async (enabled: boolean) => {
    if (blocked) return
    setBusy(true)
    setError(null)
    try {
      setBridge(await mcpSetExternalBridge(repo, enabled, bridge.root))
    } catch (reason) {
      if (!active.current) return
      const code = String(reason)
      setBridge(null)
      if (code === 'external_bridge_folder_missing') {
        setError('crud.externalClaudeFolderMissing')
        return
      }
      setError(
        code === 'external_bridge_root_changed'
          ? 'crud.externalClaudeRootChanged'
          : code === 'external_bridge_missing'
            ? 'crud.externalClaudeBridgeMissing'
            : 'crud.externalClaudeError',
      )
      // Re-read after failure: the entry may have changed since the modal was opened.
      try {
        setBridge(await mcpExternalBridgeStatus(repo))
      } catch (readFailure) {
        setError(readError(readFailure))
      }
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
          checked={bridge?.status === 'enabled'}
          disabled={blocked}
          onChange={(event) => void toggle(event.target.checked)}
        />
        {t('crud.externalClaudeOrchestration')}
      </label>
      {bridge && (
        <p className={styles.root}>
          {t('crud.externalClaudeRoot')} <bdi>{bridge.root}</bdi>
        </p>
      )}
      {taskCopy && <p role="status">{t('crud.externalClaudeTaskCopy')}</p>}
      <p>{t('crud.externalClaudeOrchestrationDesc')}</p>
      {!repo && <p>{t('crud.externalClaudeNoFolder')}</p>}
      {bridge?.status === 'foreign' && <p role="status">{t('crud.externalClaudeForeign')}</p>}
      {bridge?.status === 'otherInstallation' && (
        <p role="status">{t('crud.externalClaudeOtherInstallation')}</p>
      )}
      {!orchestratorEnabled && <p role="status">{t('crud.externalClaudePreferencesDisabled')}</p>}
      {error && (
        <p role="alert" className={styles.root}>
          {t(error)} {error === 'crud.externalClaudeFolderMissing' && <bdi>{repo}</bdi>}
        </p>
      )}
    </div>
  )
}
