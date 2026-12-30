import { useEffect, useRef, useState } from 'react'

import { useT } from '../../../lib/i18n'
import { mcpExternalBridgeStatus, mcpSetExternalBridge } from '../../../lib/tauri/mcp'
import type { ExternalBridgeState } from '../../../lib/types'
import { useProjectsStore } from '../../../stores/projectsStore'
import controls from '../controls.module.css'
import styles from './OrchestrationPage.module.css'
import { SettingsSection } from './primitives'

/** One switch that gives the Onetho tools to every Claude session opened outside the app. */
export function ExternalClaudeSection() {
  const t = useT()
  const orchestratorEnabled = useProjectsStore(
    (state) => state.preferences.enabledFeatures.orchestrator,
  )
  const [bridge, setBridge] = useState<ExternalBridgeState | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<
    'prefs.externalClaudeError' | 'prefs.externalClaudeBridgeMissing' | null
  >(null)
  const live = useRef(false)

  useEffect(() => {
    live.current = true
    mcpExternalBridgeStatus()
      .then((current) => live.current && setBridge(current))
      .catch(() => live.current && setError('prefs.externalClaudeError'))
    return () => {
      live.current = false
    }
  }, [])

  const set = async (enabled: boolean) => {
    setBusy(true)
    setError(null)
    try {
      const next = await mcpSetExternalBridge(enabled)
      if (live.current) setBridge(next)
    } catch (reason) {
      // The file may have changed since the page opened, so the switch shows what is there now.
      const current = await mcpExternalBridgeStatus().catch(() => null)
      if (!live.current) return
      setBridge(current)
      setError(
        String(reason) === 'external_bridge_missing'
          ? 'prefs.externalClaudeBridgeMissing'
          : 'prefs.externalClaudeError',
      )
    } finally {
      if (live.current) setBusy(false)
    }
  }

  const on = bridge?.status === 'enabled'
  const projects = bridge?.projects ?? []
  const otherProjects = bridge?.otherProjects ?? []

  return (
    <SettingsSection
      id="orchestration-external-claude"
      title={t('prefs.externalClaudeTitle')}
      description={t('prefs.externalClaudeDesc')}
    >
      <div className={controls.field}>
        <span className={controls.label}>{t('prefs.externalClaude')}</span>
        <button
          type="button"
          role="switch"
          className={styles.switch}
          aria-checked={on}
          aria-label={t('prefs.externalClaude')}
          disabled={!bridge || bridge.status === 'foreign' || busy}
          onClick={() => void set(!on)}
        />
        <span className={controls.hint}>{t('prefs.externalClaudeHint')}</span>
        {!orchestratorEnabled ? (
          <span role="status" className={controls.hint}>
            {t('prefs.externalClaudeFeatureOff')}
          </span>
        ) : null}
        {bridge?.status === 'foreign' ? (
          <span role="status" className={controls.hint}>
            {t('prefs.externalClaudeForeign')}
          </span>
        ) : null}
        {bridge?.status === 'otherInstallation' ? (
          <span role="status" className={controls.hint}>
            {t('prefs.externalClaudeOtherInstallation')}
          </span>
        ) : null}
        {!on && projects.length > 0 ? (
          <>
            <span role="status" className={controls.hint}>
              {t('prefs.externalClaudeProjects', { list: projects.join(', ') })}
            </span>
            <button
              type="button"
              className={`${controls.btn} ${controls.btnSm}`}
              disabled={busy}
              onClick={() => void set(false)}
            >
              {t('prefs.externalClaudeProjectsOff')}
            </button>
          </>
        ) : null}
        {otherProjects.length > 0 ? (
          <span role="status" className={controls.hint}>
            {t('prefs.externalClaudeOtherProjects', { list: otherProjects.join(', ') })}
          </span>
        ) : null}
        {error ? (
          <span role="alert" className={controls.hint}>
            {t(error)}
          </span>
        ) : null}
      </div>
    </SettingsSection>
  )
}
