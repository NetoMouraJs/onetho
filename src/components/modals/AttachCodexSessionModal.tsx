import { useEffect, useMemo, useState } from 'react'

import { intlLocale, type Locale, type TFunction, useT } from '../../lib/i18n'
import { orchestratorAttachCodexSession } from '../../lib/tauri/orchestrator'
import {
  type CodexSessionSnapshot,
  getCodexSessionTitle,
  snapshotCodexSessions,
} from '../../lib/tauri/sessions'
import { useProjectsStore } from '../../stores/projectsStore'
import { useUiStore } from '../../stores/uiStore'
import { CodexIcon } from '../icons/AgentIcons'
import { Modal } from './Modal'
import styles from './AttachCodexSessionModal.module.css'

type Entry = CodexSessionSnapshot & { title: string | null }

function formatRelative(ms: number, t: TFunction, language: Locale): string {
  const diff = Date.now() - ms
  if (diff < 60_000) return t('mod.justNow')
  if (diff < 3_600_000) return t('mod.minutesAgo', { count: Math.floor(diff / 60_000) })
  if (diff < 86_400_000) return t('mod.hoursAgo', { count: Math.floor(diff / 3_600_000) })
  const days = Math.floor(diff / 86_400_000)
  if (days < 30) return t('mod.daysAgo', { count: days })
  return new Date(ms).toLocaleDateString(intlLocale(language))
}

export function AttachCodexSessionModal() {
  const t = useT()
  const open = useUiStore((s) => s.openModal === 'attachCodexSession')
  const closeModal = useUiStore((s) => s.closeModal)
  const modalContext = useUiStore((s) => s.modalContext)
  const pushToast = useUiStore((s) => s.pushToast)
  const language = useProjectsStore((s) => s.preferences.language)
  const projects = useProjectsStore((s) => s.projects)
  const activeProjectId = useProjectsStore((s) => s.activeProjectId)

  const [entries, setEntries] = useState<Entry[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState('')
  const [label, setLabel] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)

  const contextProjectId =
    typeof modalContext?.projectId === 'string' ? modalContext.projectId : null
  const plannerId = typeof modalContext?.plannerId === 'string' ? modalContext.plannerId : null
  const contextCwd = typeof modalContext?.cwd === 'string' ? modalContext.cwd : null

  const project = useMemo(
    () =>
      projects.find((item) => item.id === (contextProjectId ?? activeProjectId)) ??
      projects[0] ??
      null,
    [projects, contextProjectId, activeProjectId],
  )

  const cwd = contextCwd || project?.defaultCwd || ''

  useEffect(() => {
    if (!open) return
    setFilter('')
    setLabel('')
    setError(null)
    setBusyId(null)
  }, [open])

  useEffect(() => {
    if (!open || !cwd) {
      if (open) setEntries([])
      return
    }
    let cancelled = false
    setError(null)
    setEntries(null)
    void snapshotCodexSessions(cwd)
      .then(async (sessions) => {
        const withTitles = await Promise.all(
          sessions.map(async (session) => {
            const title = await getCodexSessionTitle(session.id).catch(() => null)
            return { ...session, title }
          }),
        )
        if (!cancelled) setEntries(withTitles)
      })
      .catch((err) => {
        if (cancelled) return
        setError(String(err))
        setEntries([])
      })
    return () => {
      cancelled = true
    }
  }, [open, cwd])

  const visible = entries?.filter((entry) => {
    if (!filter.trim()) return true
    const needle = filter.toLowerCase()
    return (
      (entry.title ?? '').toLowerCase().includes(needle) ||
      entry.id.toLowerCase().includes(needle) ||
      entry.cwd.toLowerCase().includes(needle) ||
      (entry.source ?? '').toLowerCase().includes(needle)
    )
  })

  const attach = async (entry: Entry) => {
    if (!cwd) return
    setBusyId(entry.id)
    setError(null)
    try {
      const job = await orchestratorAttachCodexSession({
        sessionId: entry.id,
        cwd,
        label: label.trim() || entry.title || null,
        plannerId,
      })
      pushToast({
        title: t('orchestrator.attachCodex.attachedTitle'),
        body: t('orchestrator.attachCodex.attachedBody', {
          jobId: job.id,
          sessionId: entry.id.slice(0, 8),
        }),
      })
      closeModal()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <Modal open={open} onClose={closeModal} title={t('orchestrator.attachCodex.title')} width={560}>
      <p className={styles.hint}>{t('orchestrator.attachCodex.hint')}</p>
      <div className={styles.cwd}>{cwd || t('mod.noCwd')}</div>

      <div className={styles.labelRow}>
        <span className={styles.labelCaption}>{t('orchestrator.attachCodex.labelOptional')}</span>
        <input
          type="text"
          className={styles.labelInput}
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          placeholder={t('orchestrator.attachCodex.labelPlaceholder')}
        />
      </div>

      <input
        type="text"
        className={styles.search}
        placeholder={t('mod.filterPlaceholder')}
        value={filter}
        onChange={(event) => setFilter(event.target.value)}
        data-autofocus
      />

      {error ? <div className={styles.error}>{error}</div> : null}

      <div className={styles.list}>
        {entries === null ? (
          <div className={styles.empty}>{t('mod.loadingSessions')}</div>
        ) : visible && visible.length === 0 ? (
          <div className={styles.empty}>
            {entries.length === 0
              ? t('orchestrator.attachCodex.empty')
              : t('mod.noSessionsMatchFilter')}
          </div>
        ) : (
          visible?.map((entry) => {
            const titleText = entry.title || t('mod.sessionFallback', { id: entry.id.slice(0, 8) })
            return (
              <div key={entry.id} className={styles.item}>
                <div className={styles.itemMain}>
                  <div className={styles.itemTitle} title={titleText}>
                    <CodexIcon size={12} /> {titleText}
                  </div>
                  <div className={styles.itemMeta}>
                    <span title={entry.id}>{entry.id.slice(0, 8)}</span>
                    {entry.source ? <span>{entry.source}</span> : null}
                    <span>{formatRelative(entry.modified_at_ms, t, language)}</span>
                  </div>
                </div>
                <button
                  type="button"
                  className={styles.actionBtn}
                  disabled={busyId !== null}
                  onClick={() => void attach(entry)}
                >
                  {busyId === entry.id
                    ? t('orchestrator.attachCodex.attaching')
                    : t('orchestrator.attachCodex.attach')}
                </button>
              </div>
            )
          })
        )}
      </div>
    </Modal>
  )
}
