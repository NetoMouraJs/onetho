import { useCallback, useEffect, useRef, useState } from 'react'

import { useT } from '../../../lib/i18n'
import type { MessageKey } from '../../../lib/i18n/messages/en'
import { shellTerminalPlan } from '../../../lib/orchestratorShells'
import {
  type OpenAgentLinkConfig,
  openAgentLinkConfigGet,
  openAgentLinkConfigSet,
  openAgentLinkDetect,
  type OpenAgentLinkHubRefusal,
  openAgentLinkHubStart,
  type OpenAgentLinkHubStatus,
  openAgentLinkHubStatus,
  openAgentLinkHubStop,
  type OpenAgentLinkState,
  type OpenAgentLinkStatus,
  openAgentLinkStatus,
  orchestratorJobs,
  orchestratorShellOutput,
} from '../../../lib/tauri/orchestrator'
import { useProjectsStore } from '../../../stores/projectsStore'
import { useTerminalsStore } from '../../../stores/terminalsStore'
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
  hub_stale: 'prefs.openAgentLink.state.hubStale',
  ready: 'prefs.openAgentLink.state.ready',
}

const HUB_REASON: Record<OpenAgentLinkHubRefusal, MessageKey> = {
  not_configured: 'prefs.openAgentLink.hubReason.notConfigured',
  off: 'prefs.openAgentLink.hubReason.off',
  state_root_not_default: 'prefs.openAgentLink.hubReason.stateRoot',
  already_running: 'prefs.openAgentLink.hubReason.alreadyRunning',
  unsupported: 'prefs.openAgentLink.hubReason.unsupported',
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
  const [hub, setHub] = useState<OpenAgentLinkHubStatus | null>(null)
  const [hubError, setHubError] = useState('')
  const [hubBusy, setHubBusy] = useState(false)
  const [starting, setStarting] = useState(false)
  const [hubOutput, setHubOutput] = useState('')
  const lastCheck = useRef(0)
  const autoStart = useProjectsStore((state) => state.preferences.openAgentLinkHubAutoStart)
  const setPreferences = useProjectsStore((state) => state.setPreferences)

  const checkHub = useCallback(async () => {
    try {
      const next = await openAgentLinkHubStatus()
      setHub(next)
      setHubError('')
      if (next.shellId && next.shellStatus === 'exited') {
        const output = await orchestratorShellOutput(next.shellId, 12)
        setHubOutput(output.output)
      } else {
        setHubOutput('')
      }
      return next
    } catch (cause) {
      setHubError(errorText(cause))
      return null
    }
  }, [])

  // Apart from the form: the launcher may take long to answer, and a check must not undo edits.
  const checkStatus = useCallback(async () => {
    const check = ++lastCheck.current
    setChecking(true)
    setCheckError('')
    try {
      const next = await openAgentLinkStatus()
      if (check === lastCheck.current) setStatus(next)
      await checkHub()
    } catch (cause) {
      if (check === lastCheck.current) setCheckError(errorText(cause))
    } finally {
      if (check === lastCheck.current) setChecking(false)
    }
  }, [checkHub])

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

  useEffect(() => {
    if (!starting) return
    const started = Date.now()
    // Each check runs the launcher and the Hub CLI, which can take longer than the interval.
    let checking = false
    const timer = window.setInterval(() => {
      if (checking) return
      checking = true
      void (async () => {
        try {
          const nextStatus = await openAgentLinkStatus().catch(() => null)
          const nextHub = await checkHub()
          if (nextStatus) setStatus(nextStatus)
          const done =
            nextStatus?.state === 'ready' ||
            nextHub?.state === 'running' ||
            nextHub?.shellStatus === 'exited' ||
            nextHub?.shellStatus === 'stopped' ||
            Date.now() - started >= 30_000
          if (done) setStarting(false)
        } finally {
          checking = false
        }
      })()
    }, 2000)
    return () => window.clearInterval(timer)
  }, [starting, checkHub])

  const startHub = async () => {
    setHubBusy(true)
    setHubError('')
    try {
      const next = await openAgentLinkHubStart()
      setHub(next)
      setStarting(true)
    } catch (cause) {
      setHubError(errorText(cause))
      await checkHub()
    } finally {
      setHubBusy(false)
    }
  }

  const stopHub = async () => {
    setHubBusy(true)
    setHubError('')
    try {
      setHub(await openAgentLinkHubStop())
      await checkStatus()
    } catch (cause) {
      setHubError(errorText(cause))
    } finally {
      setHubBusy(false)
    }
  }

  const openHubTerminal = async () => {
    if (!hub?.shellId) return
    const store = useProjectsStore.getState()
    const projectId = store.activeProjectId
    if (!projectId) {
      setHubError(t('prefs.openAgentLink.hubNoProject'))
      return
    }
    try {
      const snapshot = await orchestratorJobs()
      const shell = snapshot.shells.find((item) => item.id === hub.shellId)
      if (!shell) return
      const isLive = (ptyId: string) => useTerminalsStore.getState().byPtyId[ptyId]?.alive ?? false
      let plan = shellTerminalPlan(
        store.projects.find((project) => project.id === projectId)?.terminals ?? [],
        shell,
        isLive,
      )
      let ownerProjectId = projectId
      for (const project of store.projects) {
        const candidate = shellTerminalPlan(project.terminals, shell, isLive)
        if (candidate.action === 'reuse') {
          plan = candidate
          ownerProjectId = project.id
          break
        }
      }
      let terminalId: string
      if (plan.action === 'reuse') {
        terminalId = plan.terminalId
        store.setActiveTab(ownerProjectId, terminalId, plan.tabId)
        store.openTerminalWorkspace(ownerProjectId, terminalId)
      } else {
        if (plan.staleTerminalId) store.deleteTerminal(ownerProjectId, plan.staleTerminalId)
        terminalId = store.createTerminal(ownerProjectId, {
          name: shell.name,
          cwd: shell.cwd,
          firstTab: { type: 'shell', cwd: shell.cwd, ptyId: shell.ptyId },
        }).id
      }
      const ui = useUiStore.getState()
      ui.setActiveTerminal(ownerProjectId, terminalId)
      ui.requestPaneFocus(terminalId)
      ui.setActiveView('workspace')
    } catch (cause) {
      setHubError(errorText(cause))
    }
  }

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
          <div className={styles.hub}>
            <p className={styles.status}>{t('prefs.openAgentLink.hubTitle')}</p>
            {starting ? (
              <p className={styles.meta}>{t('prefs.openAgentLink.hubStarting')}</p>
            ) : null}
            {hub && hub.state === 'running' && !hub.ownedByApp ? (
              <p className={styles.meta}>{t('prefs.openAgentLink.hubExternal')}</p>
            ) : null}
            {hub && !hub.canStart && hub.cannotStartReason ? (
              <p className={styles.meta}>{t(HUB_REASON[hub.cannotStartReason])}</p>
            ) : null}
            <div className={styles.actions}>
              <button
                type="button"
                className={`${controls.btn} ${controls.btnPrimary}`}
                disabled={hubBusy || starting || !hub?.canStart}
                onClick={() => void startHub()}
              >
                {t('prefs.openAgentLink.hubStart')}
              </button>
              {hub?.ownedByApp ? (
                <button
                  type="button"
                  className={controls.btn}
                  disabled={hubBusy}
                  onClick={() => void stopHub()}
                >
                  {t('prefs.openAgentLink.hubStop')}
                </button>
              ) : null}
              {hub?.shellId ? (
                <button
                  type="button"
                  className={controls.btn}
                  onClick={() => void openHubTerminal()}
                >
                  {t('prefs.openAgentLink.hubOpenTerminal')}
                </button>
              ) : null}
            </div>
            {hubOutput ? (
              <pre className={styles.hubOutput}>
                {t('prefs.openAgentLink.hubFailed')}
                {'\n'}
                {hubOutput}
              </pre>
            ) : null}
            {hubError ? <p className={styles.error}>{hubError}</p> : null}
            <label className={styles.hubToggle}>
              <input
                type="checkbox"
                checked={autoStart}
                onChange={(event) =>
                  setPreferences({ openAgentLinkHubAutoStart: event.target.checked })
                }
              />
              <span>{t('prefs.openAgentLink.hubAutoStart')}</span>
            </label>
          </div>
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
