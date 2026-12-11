import { useCallback, useEffect, useRef, useState } from 'react'

import {
  AI_MEMORY_DEFAULT_PORT,
  type AiMemoryCounts,
  aiMemoryCounts,
  aiMemoryErrorMessage,
  aiMemoryInstall,
  aiMemoryRepoFor,
  aiMemoryServerControl,
  type AiMemoryService,
  aiMemoryServiceStart,
  aiMemoryServiceStatus,
  aiMemoryServiceStop,
  aiMemoryStart,
  type AiMemoryStatus,
  aiMemoryStop,
  aiMemoryWorkerFlags,
  canStart,
  isOwnerCodeBuild,
  offerInstall,
  portOwnedByOther,
  serviceControlAvailable,
} from '../../../lib/aiMemory'
import { useT } from '../../../lib/i18n'
import { aiMemoryDetect } from '../../../lib/tauri'
import type { AiMemoryServerControl } from '../../../lib/types'
import { useProjectsStore } from '../../../stores/projectsStore'
import { useUiStore } from '../../../stores/uiStore'
import controls from '../controls.module.css'
import styles from './AiMemoryPanel.module.css'

// A 46 MB binary opening SQLite and a git wiki has not necessarily bound the port the instant
// `spawn` succeeds, so a Start that just resolved is polled rather than trusted outright: a few
// attempts over a couple of seconds, bounded, not an unending interval.
const START_POLL_ATTEMPTS = 6
const START_POLL_INTERVAL_MS = 400

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function AiMemoryPanel() {
  const t = useT()
  const pushToast = useUiStore((state) => state.pushToast)
  const [status, setStatus] = useState<AiMemoryStatus | null>(null)
  const [counts, setCounts] = useState<AiMemoryCounts | null>(null)
  const [service, setService] = useState<AiMemoryService | null>(null)
  const [busy, setBusy] = useState<'install' | 'start' | 'stop' | null>(null)
  const [confirmingStop, setConfirmingStop] = useState(false)
  const controlPreference = useProjectsStore((state) => state.preferences.aiMemoryServerControl)
  const setPreferences = useProjectsStore((state) => state.setPreferences)
  const mountedRef = useRef(true)

  // `shouldApply` lets a caller skip both setters once the panel has unmounted — `aiMemoryDetect` can
  // resolve after that (a subprocess spawn plus a loopback connect with up to a 250ms timeout, longer
  // under antivirus scanning). It defaults to the same ref the unmount effect flips, so `run` and the
  // start poll below get the same guard as the initial mount fetch without passing it explicitly.
  const refresh = useCallback(async (shouldApply: () => boolean = () => mountedRef.current) => {
    const next = await aiMemoryDetect().catch(() => null)
    if (!shouldApply()) return next
    setStatus(next)
    const [nextCounts, nextService] = await Promise.all([
      next?.installed ? aiMemoryCounts().catch(() => null) : null,
      serviceControlAvailable(next) ? aiMemoryServiceStatus().catch(() => null) : null,
    ])
    if (!shouldApply()) return next
    setCounts(nextCounts)
    setService(nextService)
    return next
  }, [])

  useEffect(() => {
    mountedRef.current = true
    void refresh()
    return () => {
      mountedRef.current = false
    }
  }, [refresh])

  // Stops as soon as the server answers as running, or once the attempts run out — whichever first.
  const pollUntilRunning = useCallback(async () => {
    for (let attempt = 0; attempt < START_POLL_ATTEMPTS; attempt += 1) {
      const next = await refresh()
      if (!mountedRef.current || next?.running) return
      if (attempt < START_POLL_ATTEMPTS - 1) await wait(START_POLL_INTERVAL_MS)
    }
  }, [refresh])

  const run = async (
    kind: 'install' | 'start' | 'stop',
    action: () => Promise<unknown>,
    errorKey: 'aiMemory.installError' | 'aiMemory.startError' | 'aiMemory.stopError',
  ) => {
    setBusy(kind)
    try {
      await action()
      if (kind === 'start') {
        await pollUntilRunning()
      } else {
        await refresh()
      }
    } catch (cause) {
      pushToast({ title: t(errorKey), body: aiMemoryErrorMessage(cause, t) })
    } finally {
      if (mountedRef.current) setBusy(null)
    }
  }

  const ownerCode = isOwnerCodeBuild(status)
  const workerFlags = aiMemoryWorkerFlags(status)
  const control = aiMemoryServerControl(status, controlPreference)
  const serviceMode = control === 'service'
  // In service mode the server answering is the service itself, not someone else's copy.
  const otherServer = serviceMode
    ? Boolean(service && !service.running && service.responding)
    : portOwnedByOther(status)
  const showStop = serviceMode ? Boolean(service?.running) : Boolean(status?.running && status.ours)
  const startEnabled = serviceMode ? Boolean(service && !service.responding) : canStart(status)

  const chooseControl = (next: AiMemoryServerControl) => {
    setConfirmingStop(false)
    setPreferences({ aiMemoryServerControl: next })
  }

  return (
    <div className={styles.panel}>
      <p className={styles.captures}>{t('aiMemory.panelCaptures')}</p>

      {status?.installed ? (
        <div className={styles.identity}>
          {status.version ? <span className={styles.version}>{status.version}</span> : null}
          <span className={ownerCode ? `${styles.badge} ${styles.badgeOwn}` : styles.badge}>
            {t(ownerCode ? 'aiMemory.buildOwnerCode' : 'aiMemory.buildUpstream')}
          </span>
        </div>
      ) : null}

      <p className={styles.state}>
        {status === null
          ? t('aiMemory.checking')
          : status.installed
            ? `${t(status.managed ? 'aiMemory.installedManaged' : 'aiMemory.installedExternal')} — ${t('aiMemory.at', { path: status.command })}`
            : status.supported === false
              ? t('aiMemory.unsupported')
              : t('aiMemory.missing')}
      </p>

      {workerFlags.length > 0 ? (
        <ul className={styles.flags} aria-label={t('aiMemory.flagsLabel')}>
          {workerFlags.map((flag) => (
            <li key={flag} className={styles.flag}>
              {t(
                flag === 'handoff'
                  ? 'aiMemory.flag.handoff'
                  : flag === 'reviewers'
                    ? 'aiMemory.flag.reviewers'
                    : 'aiMemory.flag.sessions',
              )}
            </li>
          ))}
        </ul>
      ) : null}

      {status?.installed ? (
        <p className={styles.state}>
          {serviceMode
            ? service?.running
              ? t('aiMemory.serviceRunning', { endpoint: status.endpoint })
              : t('aiMemory.serviceStopped')
            : status.running
              ? t('aiMemory.running', { endpoint: status.endpoint })
              : t('aiMemory.stopped')}
          {counts
            ? ` · ${t('aiMemory.counts', {
                pages: counts.pages,
                sessions: counts.sessions,
                observations: counts.observations,
              })}`
            : ''}
        </p>
      ) : null}

      {otherServer ? (
        <p className={styles.warning}>
          {t('aiMemory.portBusy', { endpoint: status?.endpoint ?? '' })}
        </p>
      ) : null}

      {status?.installed && !status.capabilities.workerContract ? (
        <p className={styles.warning}>{t('aiMemory.noWorkerContract')}</p>
      ) : null}

      {serviceControlAvailable(status) ? (
        <label className={styles.control}>
          <span className={controls.label}>{t('aiMemory.controlLabel')}</span>
          <select
            className={controls.input}
            value={control}
            disabled={busy !== null}
            onChange={(event) => chooseControl(event.target.value as AiMemoryServerControl)}
          >
            <option value="service">{t('aiMemory.controlService')}</option>
            <option value="onetho">{t('aiMemory.controlOnetho')}</option>
          </select>
          <span className={controls.hint}>
            {t(serviceMode ? 'aiMemory.controlServiceHint' : 'aiMemory.controlOnethoHint')}
          </span>
        </label>
      ) : null}

      {confirmingStop ? (
        <div className={styles.confirm}>
          <p className={styles.warning}>{t('aiMemory.serviceStopConfirm')}</p>
          <div className={styles.actions}>
            <button
              type="button"
              className={`${controls.btn} ${controls.btnDanger}`}
              disabled={busy !== null}
              onClick={() => {
                setConfirmingStop(false)
                void run('stop', aiMemoryServiceStop, 'aiMemory.stopError')
              }}
            >
              {t('aiMemory.serviceStopConfirmAction')}
            </button>
            <button
              type="button"
              className={controls.btn}
              disabled={busy !== null}
              onClick={() => setConfirmingStop(false)}
            >
              {t('aiMemory.serviceStopCancel')}
            </button>
          </div>
        </div>
      ) : null}

      <div className={styles.actions}>
        {offerInstall(status) ? (
          <button
            type="button"
            className={`${controls.btn} ${controls.btnPrimary}`}
            disabled={busy !== null}
            onClick={() => void run('install', aiMemoryInstall, 'aiMemory.installError')}
          >
            {busy === 'install' ? t('aiMemory.installing') : t('aiMemory.install')}
          </button>
        ) : null}
        {showStop ? (
          <button
            type="button"
            className={controls.btn}
            disabled={busy !== null || confirmingStop}
            onClick={() =>
              serviceMode
                ? setConfirmingStop(true)
                : void run('stop', aiMemoryStop, 'aiMemory.stopError')
            }
          >
            {busy === 'stop' ? t('aiMemory.stopping') : t('aiMemory.stop')}
          </button>
        ) : (
          <button
            type="button"
            className={controls.btn}
            disabled={busy !== null || !startEnabled}
            onClick={() =>
              void run(
                'start',
                serviceMode ? aiMemoryServiceStart : () => aiMemoryStart(AI_MEMORY_DEFAULT_PORT),
                'aiMemory.startError',
              )
            }
          >
            {busy === 'start' ? t('aiMemory.starting') : t('aiMemory.start')}
          </button>
        )}
        <a className={styles.link} href={aiMemoryRepoFor(status)} target="_blank" rel="noreferrer">
          {t('aiMemory.openRepo')}
        </a>
      </div>
    </div>
  )
}
