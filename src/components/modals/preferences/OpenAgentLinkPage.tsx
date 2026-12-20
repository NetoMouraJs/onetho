import { useCallback, useEffect, useRef, useState } from 'react'

import { useT } from '../../../lib/i18n'
import type { MessageKey } from '../../../lib/i18n/messages/en'
import {
  type OpenAgentLinkConfig,
  openAgentLinkConfigGet,
  openAgentLinkConfigSet,
  openAgentLinkDetect,
  type OpenAgentLinkState,
  type OpenAgentLinkStatus,
  openAgentLinkStatus,
} from '../../../lib/tauri/orchestrator'
import { useProjectsStore } from '../../../stores/projectsStore'
import { useUiStore } from '../../../stores/uiStore'
import controls from '../controls.module.css'
import styles from './OpenAgentLinkPage.module.css'
import { SettingsSection } from './primitives'

const STATE_KEY: Record<OpenAgentLinkState, MessageKey> = {
  unsupported: 'prefs.openAgentLink.state.unsupported',
  not_configured: 'prefs.openAgentLink.state.notConfigured',
  off: 'prefs.openAgentLink.state.off',
  invalid_config: 'prefs.openAgentLink.state.invalidConfig',
  launcher_missing: 'prefs.openAgentLink.state.launcherMissing',
  contract_mismatch: 'prefs.openAgentLink.state.contractMismatch',
  check_failed: 'prefs.openAgentLink.state.checkFailed',
  hub_stopped: 'prefs.openAgentLink.state.hubStopped',
  ready: 'prefs.openAgentLink.state.ready',
}

const TERMINAL_ROLES = ['master', 'slave']

/** The roles the Hub offers; both while it has not answered, so a role can be set with it stopped. */
function roleOptions(roles: string[], current: string): string[] {
  const offered = TERMINAL_ROLES.filter((role) => roles.length === 0 || roles.includes(role))
  if ((current === 'master' || current === 'slave') && !offered.includes(current)) {
    offered.push(current)
  }
  return offered
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

export function OpenAgentLinkPage() {
  const t = useT()
  const enabled = useProjectsStore((state) => state.preferences.enabledFeatures.openAgentLink)
  const openModal = useUiStore((state) => state.openModal_)
  const [status, setStatus] = useState<OpenAgentLinkStatus | null>(null)
  const [launcherPath, setLauncherPath] = useState('')
  const [stateRoot, setStateRoot] = useState('')
  const [topology, setTopology] = useState('local')
  const [codexRole, setCodexRole] = useState('')
  const [grokRole, setGrokRole] = useState('')
  const [suggestedLocal, setSuggestedLocal] = useState('')
  const [suggestedLan, setSuggestedLan] = useState('')
  const [checkError, setCheckError] = useState('')
  const [formError, setFormError] = useState('')
  const [invalidFile, setInvalidFile] = useState(false)
  const [saving, setSaving] = useState(false)
  const [checking, setChecking] = useState(true)
  const [loaded, setLoaded] = useState(false)
  const lastCheck = useRef(0)

  // Apart from the form: the launcher may take long to answer, and a check must not undo edits.
  const checkStatus = useCallback(async () => {
    const check = ++lastCheck.current
    setChecking(true)
    setCheckError('')
    try {
      const next = await openAgentLinkStatus()
      if (check === lastCheck.current) setStatus(next)
    } catch (cause) {
      if (check === lastCheck.current) setCheckError(errorText(cause))
    } finally {
      if (check === lastCheck.current) setChecking(false)
    }
  }, [])

  const showConfig = useCallback((config: OpenAgentLinkConfig) => {
    setInvalidFile(config.invalid)
    setLauncherPath(config.launcherPath)
    setStateRoot(config.stateRoot)
    setTopology(config.topology)
    setCodexRole(config.terminalRoles.codex ?? '')
    setGrokRole(config.terminalRoles.grok ?? '')
  }, [])

  const loadForm = useCallback(async () => {
    try {
      const [detected, config] = await Promise.all([
        openAgentLinkDetect(),
        openAgentLinkConfigGet().catch((cause) => {
          setFormError(errorText(cause))
          return null
        }),
      ])
      setSuggestedLocal(detected.suggestedStateRootLocal)
      setSuggestedLan(detected.suggestedStateRootLan)
      if (config?.present) {
        showConfig(config)
      } else {
        setInvalidFile(config?.invalid ?? false)
        setLauncherPath(detected.launcherPath ?? '')
        setStateRoot(detected.suggestedStateRootLocal)
      }
      setLoaded(true)
    } catch (cause) {
      setFormError(errorText(cause))
    }
  }, [showConfig])

  useEffect(() => {
    void checkStatus()
    void loadForm()
  }, [checkStatus, loadForm])

  const changeTopology = (next: string) => {
    setTopology(next)
    if (!stateRoot || stateRoot === suggestedLocal || stateRoot === suggestedLan) {
      setStateRoot(next === 'lan' ? suggestedLan : suggestedLocal)
    }
  }

  const save = async () => {
    setSaving(true)
    setFormError('')
    try {
      const saved = await openAgentLinkConfigSet({
        launcherPath,
        stateRoot,
        topology,
        terminalRoles: {
          codex: codexRole || null,
          grok: grokRole || null,
        },
      })
      showConfig(saved)
      void checkStatus()
    } catch (cause) {
      setFormError(errorText(cause))
    } finally {
      setSaving(false)
    }
  }

  const unsupported = status?.state === 'unsupported'
  const roles = status?.roles ?? []

  return (
    <SettingsSection
      id="openagentlink-setup"
      title={t('prefs.openAgentLink.title')}
      description={t('prefs.openAgentLink.description')}
    >
      {!enabled ? (
        <p className={controls.hint}>
          {t('prefs.openAgentLink.disabled')}{' '}
          <button
            type="button"
            className={controls.btnLink}
            onClick={() =>
              openModal('preferences', { category: 'features', target: 'feature-openAgentLink' })
            }
          >
            {t('prefs.openAgentLink.enableInFeatures')}
          </button>
        </p>
      ) : null}
      {unsupported ? <p className={styles.status}>{t(STATE_KEY.unsupported)}</p> : null}
      {!unsupported ? (
        <>
          <div className={styles.statusRow}>
            <p className={styles.status}>
              {checking
                ? t('prefs.openAgentLink.checking')
                : status
                  ? t(STATE_KEY[status.state])
                  : null}
            </p>
            <button
              type="button"
              className={controls.btn}
              disabled={checking}
              onClick={() => void checkStatus()}
            >
              {t('prefs.openAgentLink.recheck')}
            </button>
          </div>
          {!checking && status?.detail ? <p className={styles.meta}>{status.detail}</p> : null}
          {checkError ? <p className={styles.error}>{checkError}</p> : null}
          {status?.version ? (
            <p className={styles.meta}>
              {t('prefs.openAgentLink.version', { version: status.version })}
            </p>
          ) : null}
          {status && status.roles.length > 0 ? (
            <p className={styles.meta}>
              {t('prefs.openAgentLink.roles', { roles: status.roles.join(', ') })}
            </p>
          ) : null}
          {invalidFile ? (
            <p className={controls.hint}>{t('prefs.openAgentLink.invalidFile')}</p>
          ) : null}
          <label className={controls.field}>
            <span className={controls.label}>{t('prefs.openAgentLink.topology')}</span>
            <select
              className={controls.input}
              value={topology}
              onChange={(event) => changeTopology(event.target.value)}
            >
              <option value="local">{t('prefs.openAgentLink.topologyLocal')}</option>
              <option value="lan">{t('prefs.openAgentLink.topologyLan')}</option>
              <option value="off">{t('prefs.openAgentLink.topologyOff')}</option>
            </select>
          </label>
          <label className={controls.field}>
            <span className={controls.label}>{t('prefs.openAgentLink.launcher')}</span>
            <input
              className={controls.input}
              value={launcherPath}
              onChange={(event) => setLauncherPath(event.target.value)}
            />
          </label>
          <label className={controls.field}>
            <span className={controls.label}>{t('prefs.openAgentLink.stateRoot')}</span>
            <input
              className={controls.input}
              value={stateRoot}
              onChange={(event) => setStateRoot(event.target.value)}
            />
          </label>
          <label className={controls.field}>
            <span className={controls.label}>{t('prefs.openAgentLink.codexRole')}</span>
            <select
              className={controls.input}
              value={codexRole}
              onChange={(event) => setCodexRole(event.target.value)}
            >
              <option value="">{t('prefs.openAgentLink.roleNone')}</option>
              {roleOptions(roles, codexRole).map((role) => (
                <option key={role} value={role}>
                  {role === 'master'
                    ? t('prefs.openAgentLink.roleMaster')
                    : t('prefs.openAgentLink.roleSlave')}
                </option>
              ))}
            </select>
          </label>
          <label className={controls.field}>
            <span className={controls.label}>{t('prefs.openAgentLink.grokRole')}</span>
            <select
              className={controls.input}
              value={grokRole}
              onChange={(event) => setGrokRole(event.target.value)}
            >
              <option value="">{t('prefs.openAgentLink.roleNone')}</option>
              {roleOptions(roles, grokRole).map((role) => (
                <option key={role} value={role}>
                  {role === 'master'
                    ? t('prefs.openAgentLink.roleMaster')
                    : t('prefs.openAgentLink.roleSlave')}
                </option>
              ))}
            </select>
          </label>
          <div className={styles.actions}>
            <button
              type="button"
              className={`${controls.btn} ${controls.btnPrimary}`}
              disabled={saving || !loaded}
              onClick={() => void save()}
            >
              {t('prefs.openAgentLink.save')}
            </button>
          </div>
          {formError ? <p className={styles.error}>{formError}</p> : null}
        </>
      ) : null}
    </SettingsSection>
  )
}
