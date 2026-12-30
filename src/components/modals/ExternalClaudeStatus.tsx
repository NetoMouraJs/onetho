import { useEffect, useState } from 'react'

import { useT } from '../../lib/i18n'
import { mcpExternalBridgeStatus } from '../../lib/tauri/mcp'
import type { ExternalBridgeState } from '../../lib/types'
import { useUiStore } from '../../stores/uiStore'
import controls from './controls.module.css'
import styles from './ExternalClaudeStatus.module.css'

function statusLine(bridge: ExternalBridgeState) {
  if (bridge.status === 'enabled') return 'prefs.externalClaudeLineOn'
  return bridge.projects.length > 0 ? 'prefs.externalClaudeLineSome' : 'prefs.externalClaudeLineOff'
}

/** Says whether Claude sessions outside the app have Onetho; the switch itself is in Preferences. */
export function ExternalClaudeStatus() {
  const t = useT()
  const openModal = useUiStore((state) => state.openModal_)
  const [bridge, setBridge] = useState<ExternalBridgeState | null>(null)

  useEffect(() => {
    let live = true
    mcpExternalBridgeStatus()
      .then((current) => live && setBridge(current))
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [])

  return (
    <div className={styles.status}>
      {bridge ? <p>{t(statusLine(bridge))}</p> : null}
      <button
        type="button"
        className={`${controls.btn} ${controls.btnSm}`}
        onClick={() =>
          openModal('preferences', {
            category: 'orchestration',
            target: 'orchestration-external-claude',
          })
        }
      >
        {t('prefs.externalClaudeOpenPreferences')}
      </button>
      <span className={controls.hint}>{t('prefs.externalClaudeOpenPreferencesHint')}</span>
    </div>
  )
}
