import { useDraggable, useDroppable } from '@dnd-kit/core'
import { confirm } from '@tauri-apps/plugin-dialog'
import {
  ArrowRightLeft,
  Clock,
  GripVertical,
  Maximize2,
  Minimize2,
  Minus,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  Pin,
  PinOff,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react'
import { memo, useEffect, useMemo, useRef, useState } from 'react'

import { useSessionTitle } from '../../hooks/useSidebarChatTitle'
import { restartAgentTab } from '../../lib/agentTabRestart'
import { graphifyRepoOf } from '../../lib/claudeMcpConfigs'
import { externalEditorNameKey, openInExternalEditor } from '../../lib/externalEditor'
import { confirmAction } from '../../lib/dialog'
import { useT } from '../../lib/i18n'
import { linkOrchestrationBoard, startOrchestrationOn } from '../../lib/orchestrationOnTerminal'
import { resolveOrchestratorSessionAction } from '../../lib/orchestratorSessionFocus'
import { paneDisplayName } from '../../lib/sessionTitle'
import { completeAgentHandoff, emitOrchestratorFocusPlanner, getPtyCwd } from '../../lib/tauri'
import {
  type AgentType,
  isShellAgentType,
  type SubTab,
  type Terminal as TerminalEntry,
  type Theme,
} from '../../lib/types'
import { useProjectsStore } from '../../stores/projectsStore'
import { useTerminalsStore } from '../../stores/terminalsStore'
import { useUiStore } from '../../stores/uiStore'
import { AgentIcon, CursorIcon, VSCodeIcon } from '../icons/AgentIcons'
import { SubTabsLane } from '../SubTabsLane'
import { XTermView } from '../XTermView'
import styles from './TerminalPane.module.css'
import { WorkersButton } from './WorkersButton'
import { WslBadge } from './WslBadge'

export type TerminalPaneProps = {
  projectId: string
  terminal: TerminalEntry
  /** Hide the pane drag affordance when the parent group has nothing to reorder. */
  paneDragEnabled?: boolean

  inFocusOverlay?: boolean

  preview?: boolean
}

export const TerminalPane = memo(function TerminalPane({
  projectId,
  terminal,
  paneDragEnabled = true,
  inFocusOverlay = false,
  preview = false,
}: TerminalPaneProps) {
  const t = useT()
  const [resumeNonce, setResumeNonce] = useState(0)
  const [resumePending, setResumePending] = useState(false)
  const focusedTerminalId = useUiStore((s) => s.focusedTerminalId)
  const isFocusMode = inFocusOverlay || focusedTerminalId === terminal.id
  const canDragPane = paneDragEnabled && !isFocusMode && !preview

  // Skip the focus overlay; a single pane cannot be reordered.
  const draggable = useDraggable({
    id: `pane:${terminal.id}`,
    disabled: !canDragPane,
  })
  const droppable = useDroppable({
    id: `pane:${terminal.id}`,
    disabled: !canDragPane,
  })
  const paneRef = useRef<HTMLDivElement | null>(null)
  const setRefs = (node: HTMLDivElement | null) => {
    paneRef.current = node
    draggable.setNodeRef(node)
    droppable.setNodeRef(node)
  }

  // Focus requested from the sidebar: scroll into view and focus xterm's textarea.
  const focusReq = useUiStore((s) => s.focusRequest)
  useEffect(() => {
    if (!focusReq || focusReq.terminalId !== terminal.id) return
    const node = paneRef.current
    if (!node) return
    node.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' })
    const focusInput = () => {
      const textarea = node.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea')
      textarea?.focus()
    }
    focusInput()
    const frame = window.requestAnimationFrame(focusInput)
    const shortRetry = window.setTimeout(focusInput, 120)
    const layoutRetry = window.setTimeout(focusInput, 420)
    return () => {
      window.cancelAnimationFrame(frame)
      window.clearTimeout(shortRetry)
      window.clearTimeout(layoutRetry)
    }
  }, [focusReq, terminal.id])

  // Flash pulse from a voice-driven focus: draw attention without stealing focus.
  const focusFlash = useUiStore((s) => s.focusFlash)
  useEffect(() => {
    if (!focusFlash || focusFlash.terminalId !== terminal.id) return
    const node = paneRef.current
    if (!node) return
    node.animate(
      [{ boxShadow: '0 0 0 2px var(--accent)' }, { boxShadow: '0 0 0 12px transparent' }],
      { duration: 700, easing: 'ease-out' },
    )
  }, [focusFlash, terminal.id])

  const setActiveTab = useProjectsStore((s) => s.setActiveTab)
  const closeSubTab = useProjectsStore((s) => s.closeSubTab)
  const setLaneVisible = useProjectsStore((s) => s.setLaneVisible)
  const setTerminalTopbarPinned = useProjectsStore((s) => s.setTerminalTopbarPinned)
  const setTerminalDisabled = useProjectsStore((s) => s.setTerminalDisabled)
  const minimizePane = useProjectsStore((s) => s.minimizePane)
  const markTerminalUsed = useProjectsStore((s) => s.markTerminalUsed)
  const setSubTabPtyId = useProjectsStore((s) => s.setSubTabPtyId)
  const setSubTabSessionId = useProjectsStore((s) => s.setSubTabSessionId)
  const setSubTabInitialInput = useProjectsStore((s) => s.setSubTabInitialInput)
  const setSubTabCompletionUnread = useProjectsStore((s) => s.setSubTabCompletionUnread)
  const deleteTerminalWithWorktreeCleanup = useProjectsStore(
    (s) => s.deleteTerminalWithWorktreeCleanup,
  )
  const openModal = useUiStore((s) => s.openModal_)
  const setFocusedTerminal = useUiStore((s) => s.setFocusedTerminal)
  const setActiveTerminal = useUiStore((s) => s.setActiveTerminal)
  const selectPane = useUiStore((s) => s.selectPane)
  const clearPaneSelection = useUiStore((s) => s.clearPaneSelection)
  const groupPanes = useProjectsStore((s) => s.groupPanes)
  const requestPaneFocus = useUiStore((s) => s.requestPaneFocus)
  const pushToast = useUiStore((s) => s.pushToast)
  const claudeUsage = useUiStore((s) => s.claudeUsage)
  const claudeUsageStale = useUiStore((s) => s.usageStatus.claude.error !== null)
  const codexUsage = useUiStore((s) => s.codexUsage)
  const externalEditor = useProjectsStore((s) => s.preferences.externalEditor)
  const externalEditorLabel = t(externalEditorNameKey(externalEditor))
  const terminalTheme = useProjectsStore(
    (s) => s.preferences.terminalTheme ?? s.preferences.uiTheme,
  )

  // Repository to hand the Graphify MCP to when the project enables it (XTermView resolves the
  // config and bootstrap).
  const graphifyRepo = useProjectsStore((s) =>
    graphifyRepoOf(
      s.projects.find((p) => p.id === projectId),
      terminal.cwd,
    ),
  )

  // XTermView enables this watcher only for OpenCode.
  const gsdWatcherEnabled = useProjectsStore((s) => {
    const p = s.projects.find((p) => p.id === projectId)
    return Boolean(p?.gsdWatcherEnabled)
  })

  const activeTab: SubTab | undefined = useMemo(
    () => terminal.tabs.find((tab) => tab.id === terminal.activeTabId) ?? terminal.tabs[0],
    [terminal.tabs, terminal.activeTabId],
  )
  const runtimeExtraArgs = useMemo(() => {
    const args = [...(activeTab?.extraArgs ?? [])]
    // `--add-dir` is a Claude Code flag; Codex rejects it and exits on launch.
    if (activeTab?.handoff && activeTab.type === 'claude') {
      args.push('--add-dir', activeTab.handoff.contextDir)
    }
    return args
  }, [activeTab?.extraArgs, activeTab?.handoff, activeTab?.type])

  const effectiveLaneVisible = terminal.tabs.length > 1 ? true : terminal.laneVisible === true
  const topbarPinned = terminal.topbarPinned !== false
  const isShell = activeTab ? isShellAgentType(activeTab.type) : false
  const showFloatingIdentity = Boolean(activeTab && (!isShell || topbarPinned))
  const showLeftFloating = showFloatingIdentity || (canDragPane && !isShell)

  const ptyExited = useTerminalsStore((s) => {
    const runtime = activeTab?.ptyId ? s.byPtyId[activeTab.ptyId] : undefined
    return runtime !== undefined && !runtime.alive
  })
  const ptyParked = useTerminalsStore((s) =>
    activeTab?.ptyId ? s.byPtyId[activeTab.ptyId]?.parked === true : false,
  )
  const canHandoff = activeTab?.type === 'claude' || activeTab?.type === 'codex'
  // A reading kept from before a failed refresh may predate a reset, so it cannot justify a switch.
  const handoffSuggested =
    (activeTab?.type === 'claude' &&
      !claudeUsageStale &&
      (claudeUsage?.five_hour.utilization ?? 0) >= 100) ||
    (activeTab?.type === 'codex' && codexUsage?.rate_limited === true)

  const openExternalEditor = async () => {
    let target = cwd
    if (!target && activeTab?.ptyId) {
      target = (await getPtyCwd(activeTab.ptyId).catch(() => null)) ?? ''
    }
    if (!target) return
    try {
      await openInExternalEditor(target, externalEditor)
    } catch (err) {
      window.alert(t('ui.terminal.openFailed', { label: externalEditorLabel, error: String(err) }))
    }
  }

  const project = useProjectsStore((s) => s.projects.find((p) => p.id === projectId))
  const openTerminalWorkspace = useProjectsStore((s) => s.openTerminalWorkspace)
  const setActiveView = useUiStore((s) => s.setActiveView)
  const requestOrchestratorFocus = useUiStore((s) => s.requestOrchestratorFocus)

  const sessionAction = useMemo(
    () =>
      resolveOrchestratorSessionAction({
        project,
        terminalId: terminal.id,
        activeTab,
        gsdSyncViewer: terminal.gsdSyncViewer,
      }),
    [project, terminal.id, terminal.gsdSyncViewer, activeTab],
  )

  const [orchestrationPending, setOrchestrationPending] = useState(false)

  const focusOrchestratorSession = async (boardTerminalId: string, plannerPtyId: string) => {
    openTerminalWorkspace(projectId, boardTerminalId)
    setActiveTerminal(projectId, boardTerminalId)
    requestPaneFocus(boardTerminalId)
    setActiveView('workspace')
    requestOrchestratorFocus(boardTerminalId, plannerPtyId)
    // Detached boards (separate webview) pick this up; do not open a new window here.
    await emitOrchestratorFocusPlanner({ boardTerminalId, plannerPtyId }).catch(() => undefined)
  }

  const onFocusOrchestrator = () => {
    if (sessionAction.action !== 'focus') return
    void focusOrchestratorSession(sessionAction.boardTerminalId, sessionAction.plannerPtyId)
  }

  const onOpenOrchestration = async () => {
    if (orchestrationPending) return
    if (sessionAction.action === 'focus') {
      onFocusOrchestrator()
      return
    }
    if (sessionAction.action !== 'link') return
    setOrchestrationPending(true)
    try {
      const cwd = activeTab?.cwd || terminal.cwd || ''
      const outcome =
        sessionAction.agent === 'claude'
          ? await startOrchestrationOn({
              projectId: sessionAction.projectId,
              terminalId: sessionAction.terminalId,
              ptyId: sessionAction.ptyId,
              cwd,
              boardTerminalId: sessionAction.boardTerminalId,
              confirmRestart: () =>
                confirm(t('ui.terminal.orchestrationRestartBody'), {
                  title: t('ui.terminal.orchestrationRestartTitle'),
                  kind: 'info',
                }),
              restart: onRestart,
            })
          : await linkOrchestrationBoard({
              projectId: sessionAction.projectId,
              terminalId: sessionAction.terminalId,
              cwd,
              boardTerminalId: sessionAction.boardTerminalId,
            })
      if (outcome === 'failed') {
        pushToast({
          title: t('ui.terminal.orchestrationStartFailed'),
          body: t('ui.terminal.orchestrationStartFailedBody'),
        })
        return
      }
      if (outcome === 'ready') {
        const board = useProjectsStore
          .getState()
          .projects.find((entry) => entry.id === projectId)
          ?.paneGroups?.find(
            (group) => group.kind === 'orchestration' && group.paneIds.includes(terminal.id),
          )
        const boardId = board?.paneIds.find((id) => id !== terminal.id)
        if (boardId) await focusOrchestratorSession(boardId, sessionAction.ptyId)
      }
    } finally {
      setOrchestrationPending(false)
    }
  }

  /** Restarts the pane's agent, or resumes it when parked; false when that could not happen. */
  const onRestart = async (): Promise<boolean> => {
    if (!activeTab?.ptyId || terminal.disabled) return false
    if (ptyParked) {
      if (resumePending) return true
      setResumePending(true)
      setResumeNonce((value) => value + 1)
      requestPaneFocus(terminal.id)
      return true
    }
    try {
      await restartAgentTab({
        projectId,
        terminalId: terminal.id,
        terminalCwd: terminal.cwd,
        tab: activeTab,
        graphifyRepo,
      })
      requestPaneFocus(terminal.id)
      window.setTimeout(() => requestPaneFocus(terminal.id), 160)
      return true
    } catch (err) {
      console.error('restart pty failed', err)
      pushToast({ title: t('ui.terminal.restartFailed'), body: String(err) })
      return false
    }
  }

  useEffect(() => {
    const onRestartRequest = (event: Event) => {
      const detail = (event as CustomEvent<{ terminalId?: string; ptyId?: string }>).detail
      const matchesTerminal = detail?.terminalId === terminal.id
      const matchesPty = Boolean(detail?.ptyId && detail.ptyId === activeTab?.ptyId)
      if (matchesTerminal || matchesPty) void onRestart()
    }
    window.addEventListener('alethe:terminal-restart-request', onRestartRequest)
    return () => window.removeEventListener('alethe:terminal-restart-request', onRestartRequest)
  })

  const onDisable = () => setTerminalDisabled(projectId, terminal.id, !terminal.disabled)

  const onDelete = async () => {
    if (!(await confirmAction(t('ui.sidebar.confirmDeleteTerminal', { name: terminal.name }))))
      return
    const handoffIds = terminal.tabs.flatMap((tab) => (tab.handoff ? [tab.handoff.id] : []))
    void Promise.allSettled(handoffIds.map((id) => completeAgentHandoff(id))).then(() =>
      deleteTerminalWithWorktreeCleanup(projectId, terminal.id),
    )
    if (isFocusMode) setFocusedTerminal(null)
  }

  const onCloseSubTab = (tabId: string) => {
    const handoffId = terminal.tabs.find((tab) => tab.id === tabId)?.handoff?.id
    if (!handoffId) {
      closeSubTab(projectId, terminal.id, tabId)
      return
    }
    void completeAgentHandoff(handoffId)
      .catch((cause) => console.warn('[handoff] could not clean the closed packet:', cause))
      .finally(() => closeSubTab(projectId, terminal.id, tabId))
  }

  const onToggleLane = () => {
    if (terminal.tabs.length > 1) return
    setLaneVisible(projectId, terminal.id, !effectiveLaneVisible)
  }

  const onToggleTopbarPinned = () => {
    setTerminalTopbarPinned(projectId, terminal.id, !topbarPinned)
  }

  const cwd = activeTab?.cwd?.trim() || terminal.cwd?.trim() || ''

  const sessionTitle = useSessionTitle(activeTab, cwd)
  const displayName = paneDisplayName(terminal, activeTab, sessionTitle)

  const setSubTabName = useProjectsStore((s) => s.setSubTabName)
  const [isRenaming, setIsRenaming] = useState(false)
  const [renameDraft, setRenameDraft] = useState('')
  const [renameStart, setRenameStart] = useState('')
  const renameInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    setIsRenaming(false)
  }, [activeTab?.id])

  useEffect(() => {
    if (!isRenaming) return
    renameInputRef.current?.focus()
    renameInputRef.current?.select()
  }, [isRenaming])

  const startRename = () => {
    if (!activeTab) return
    setRenameDraft(displayName || '')
    setRenameStart(displayName || '')
    setIsRenaming(true)
  }

  const commitRename = () => {
    // Compare with the text the input opened with: the title can change while it is open.
    if (activeTab && renameDraft.trim() !== renameStart.trim()) {
      setSubTabName(projectId, terminal.id, activeTab.id, renameDraft)
    }
    setIsRenaming(false)
  }

  const cancelRename = () => setIsRenaming(false)

  const dropTarget = canDragPane && droppable.isOver
  const dragging = canDragPane && draggable.isDragging

  return (
    <div
      ref={setRefs}
      data-pane-box="1"
      onPointerDown={(event) => {
        if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return
        markTerminalUsed(projectId, terminal.id)
        setActiveTerminal(projectId, terminal.id)
        const existing = useUiStore.getState().selectedPanes
        const extend = event.shiftKey && existing.every((pane) => pane.projectId === projectId)
        selectPane(projectId, terminal.id, extend)
        if (extend) {
          const selected = useUiStore.getState().selectedPanes
          if (selected.length >= 2) {
            groupPanes(
              projectId,
              selected.map((pane) => pane.terminalId),
            )
            clearPaneSelection()
          }
        }
      }}
      className={`${styles.pane} ${isFocusMode ? styles.paneFocus : ''} ${terminal.disabled ? styles.disabled : ''} ${dragging ? styles.dragging : ''} ${dropTarget ? styles.dropTarget : ''}`}
    >
      <header
        className={`${styles.header} ${topbarPinned ? styles.headerPinned : ''} ${effectiveLaneVisible ? styles.headerWithLane : ''}`}
      >
        {showLeftFloating ? (
          <div
            className={`${styles.headLeft} ${showFloatingIdentity ? '' : styles.headLeftControlsOnly}`}
            onDoubleClick={() => setFocusedTerminal(isFocusMode ? null : terminal.id)}
            title={
              isFocusMode ? t('ui.terminal.exitFocusModeEsc') : t('ui.terminal.focusModeFullscreen')
            }
          >
            {canDragPane && (!isShell || topbarPinned) && !effectiveLaneVisible ? (
              <button
                type="button"
                className={`${styles.action} ${styles.gripBtn}`}
                {...draggable.attributes}
                {...draggable.listeners}
                title={t('ui.terminal.dragToReorder')}
                aria-label={t('ui.terminal.dragToReorder')}
              >
                <GripVertical size={12} />
              </button>
            ) : null}
            {showFloatingIdentity && activeTab ? (
              <>
                <span className={styles.iconWrap}>
                  <AgentIcon type={activeTab.type} size={16} theme={terminalTheme} />
                </span>
                <div className={styles.identity}>
                  {isRenaming ? (
                    <input
                      ref={renameInputRef}
                      type="text"
                      className={styles.nameInput}
                      value={renameDraft}
                      onChange={(event) => setRenameDraft(event.target.value)}
                      onClick={(event) => event.stopPropagation()}
                      onDoubleClick={(event) => event.stopPropagation()}
                      onBlur={commitRename}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          commitRename()
                        } else if (event.key === 'Escape') {
                          event.preventDefault()
                          cancelRename()
                        }
                      }}
                    />
                  ) : (
                    <span
                      className={styles.name}
                      title={displayName || terminal.name}
                      onDoubleClick={(event) => {
                        event.stopPropagation()
                        startRename()
                      }}
                    >
                      {displayName || terminal.name}
                    </span>
                  )}
                  <WslBadge cwd={cwd} />
                </div>
              </>
            ) : null}
          </div>
        ) : null}

        {!preview ? (
          <div className={styles.headRight}>
            <div className={styles.actions}>
              <WorkersButton projectId={projectId} terminal={terminal} preview={preview} />
              {canDragPane && isShell && !topbarPinned && !effectiveLaneVisible ? (
                <button
                  type="button"
                  className={`${styles.action} ${styles.gripBtn}`}
                  {...draggable.attributes}
                  {...draggable.listeners}
                  title={t('ui.terminal.dragToReorder')}
                  aria-label={t('ui.terminal.dragToReorder')}
                >
                  <GripVertical size={12} />
                </button>
              ) : null}
              <button
                type="button"
                className={`${styles.action} ${topbarPinned ? styles.actionActive : ''}`}
                onClick={onToggleTopbarPinned}
                title={topbarPinned ? t('ui.terminal.unpinTopbar') : t('ui.terminal.pinTopbar')}
                aria-label={
                  topbarPinned ? t('ui.terminal.unpinTopbar') : t('ui.terminal.pinTopbar')
                }
                aria-pressed={topbarPinned}
              >
                {topbarPinned ? <PinOff size={12} /> : <Pin size={12} />}
              </button>
              <button
                type="button"
                className={styles.action}
                onClick={onToggleLane}
                title={
                  effectiveLaneVisible
                    ? t('ui.terminal.hideTabsLane')
                    : t('ui.terminal.showTabsLane')
                }
                aria-label={t('ui.terminal.toggleLane')}
                aria-pressed={effectiveLaneVisible}
                disabled={terminal.tabs.length > 1}
              >
                {effectiveLaneVisible ? <PanelLeftClose size={12} /> : <PanelLeftOpen size={12} />}
              </button>
              {activeTab && !isShellAgentType(activeTab.type) ? (
                <button
                  type="button"
                  className={styles.action}
                  onClick={() =>
                    openModal('recentChats', {
                      projectId,
                      terminalId: terminal.id,
                      agent: activeTab.type,
                    })
                  }
                  title={t('ui.terminal.recentChats')}
                  aria-label={t('ui.terminal.recentChats')}
                >
                  <Clock size={12} />
                </button>
              ) : null}
              {canHandoff ? (
                <button
                  type="button"
                  className={`${styles.action} ${handoffSuggested ? styles.handoffSuggested : ''}`}
                  onClick={() =>
                    openModal('handoff', {
                      projectId,
                      terminalId: terminal.id,
                      agent: activeTab?.type,
                      sourceSessionId: activeTab?.sessionId,
                    })
                  }
                  title={
                    handoffSuggested ? t('ui.terminal.handoffSuggested') : t('ui.terminal.handoff')
                  }
                  aria-label={t('ui.terminal.handoff')}
                >
                  <ArrowRightLeft size={12} />
                </button>
              ) : null}
              <button
                type="button"
                className={styles.action}
                onClick={() => void openExternalEditor()}
                title={t('ui.terminal.openInExternalEditor', { editor: externalEditorLabel })}
                aria-label={t('ui.terminal.openInExternalEditor', { editor: externalEditorLabel })}
                disabled={!activeTab}
              >
                {externalEditor === 'cursor' ? <CursorIcon size={12} /> : <VSCodeIcon size={12} />}
              </button>
              <button
                type="button"
                className={styles.action}
                onClick={() => setFocusedTerminal(isFocusMode ? null : terminal.id)}
                title={
                  isFocusMode
                    ? t('ui.terminal.exitFocusModeEsc')
                    : t('ui.terminal.focusModeFullscreen')
                }
                aria-label={
                  isFocusMode ? t('ui.terminal.exitFocusMode') : t('ui.terminal.focusMode')
                }
              >
                {isFocusMode ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
              </button>
              {/* Focus an existing board planner, or link/create one for Claude/Codex (#33). */}
              {sessionAction.action === 'focus' || sessionAction.action === 'link' ? (
                <button
                  type="button"
                  className={styles.action}
                  onClick={() =>
                    sessionAction.action === 'focus'
                      ? onFocusOrchestrator()
                      : void onOpenOrchestration()
                  }
                  title={
                    sessionAction.action === 'focus'
                      ? t('ui.terminal.focusOrchestrator')
                      : t('ui.terminal.linkOrchestrator')
                  }
                  aria-label={
                    sessionAction.action === 'focus'
                      ? t('ui.terminal.focusOrchestrator')
                      : t('ui.terminal.linkOrchestrator')
                  }
                  disabled={terminal.disabled || orchestrationPending}
                >
                  <Network size={12} />
                </button>
              ) : null}
              {activeTab?.ptyId ? (
                <button
                  type="button"
                  className={styles.action}
                  onClick={() => void onRestart()}
                  title={ptyParked ? t('ui.terminal.resume') : t('ui.terminal.restart')}
                  aria-label={ptyParked ? t('ui.terminal.resume') : t('ui.terminal.restart')}
                  disabled={terminal.disabled}
                >
                  <RefreshCw size={12} />
                </button>
              ) : null}
              <button
                type="button"
                className={styles.action}
                onClick={() => minimizePane(projectId, terminal.id)}
                title={t('ui.terminal.minimize')}
                aria-label={t('ui.terminal.minimize')}
              >
                <Minus size={12} />
              </button>
              <button
                type="button"
                className={`${styles.action} ${styles.danger}`}
                onClick={onDelete}
                title={t('ui.sidebar.deleteTerminal')}
                aria-label={t('ui.sidebar.deleteTerminal')}
              >
                <Trash2 size={12} />
              </button>
            </div>
          </div>
        ) : null}
      </header>

      <div className={styles.body}>
        {effectiveLaneVisible && !preview ? (
          <SubTabsLane
            tabs={terminal.tabs}
            activeTabId={terminal.activeTabId}
            onActivate={(id) => setActiveTab(projectId, terminal.id, id)}
            onClose={onCloseSubTab}
            onAdd={() => openModal('newSubTab', { projectId, terminalId: terminal.id })}
            leadingControl={
              canDragPane ? (
                <button
                  type="button"
                  className={`${styles.action} ${styles.gripBtn} ${styles.laneGripBtn}`}
                  {...draggable.attributes}
                  {...draggable.listeners}
                  title={t('ui.terminal.dragToReorder')}
                  aria-label={t('ui.terminal.dragToReorder')}
                >
                  <GripVertical size={12} />
                </button>
              ) : null
            }
          />
        ) : null}

        <div className={styles.terminalArea}>
          {terminal.disabled ? (
            <DisabledOverlay
              terminalName={terminal.name}
              cwd={cwd}
              agentType={activeTab?.type ?? 'shell'}
              terminalTheme={terminalTheme}
              onReactivate={onDisable}
            />
          ) : activeTab ? (
            <>
              <XTermView
                key={`${activeTab.id}:${resumeNonce}`}
                projectId={projectId}
                ptyId={activeTab.ptyId ?? activeTab.id}
                sessionKey={activeTab.id}
                command={activeTab.type === 'shell' ? null : activeTab.type}
                cwd={activeTab.cwd || null}
                extraArgs={runtimeExtraArgs}
                customLaunch={activeTab.customLaunch}
                runAsAdmin={activeTab.type === 'shell' && activeTab.runAsAdmin}
                initialInput={activeTab.initialInput}
                runtimeProfile={activeTab.runtimeProfile}
                useRouter9={activeTab.useRouter9}
                sessionId={activeTab.sessionId}
                graphifyRepo={graphifyRepo}
                gsdWatcherEnabled={gsdWatcherEnabled}
                trustSessionId={terminal.gsdSyncViewer}
                readOnly={terminal.gsdSyncViewer}
                terminalTheme={terminalTheme}
                onSpawned={(id) => {
                  setResumePending(false)
                  if (activeTab.ptyId !== id) {
                    setSubTabPtyId(projectId, terminal.id, activeTab.id, id)
                  }
                }}
                onSessionId={(sessionId) => {
                  setSubTabSessionId(projectId, terminal.id, activeTab.id, sessionId)
                }}
                onInitialInputSent={() =>
                  setSubTabInitialInput(projectId, terminal.id, activeTab.id, undefined)
                }
                onLaunchError={(error) => {
                  if (!resumePending || !activeTab.ptyId) return
                  setResumePending(false)
                  useTerminalsStore.getState().markSuspended(activeTab.ptyId)
                  pushToast({ title: t('ui.terminal.resumeFailed'), body: String(error) })
                }}
                onAgentComplete={() =>
                  setSubTabCompletionUnread(projectId, terminal.id, activeTab.id, true)
                }
              />
              {ptyExited ? (
                <div className={styles.exitedOverlay}>
                  <RefreshCw size={24} style={{ opacity: 0.5 }} />
                  {!ptyParked ? (
                    <span className={styles.exitedLabel}>{t('ui.terminal.processEnded')}</span>
                  ) : null}
                  <button
                    type="button"
                    className={styles.restartBtn}
                    onClick={() => void onRestart()}
                    disabled={resumePending}
                    aria-busy={resumePending}
                  >
                    {resumePending
                      ? t('ui.terminal.resuming')
                      : ptyParked
                        ? t('ui.terminal.resume')
                        : t('ui.terminal.restart')}
                  </button>
                </div>
              ) : null}
            </>
          ) : (
            <div className={styles.empty}>
              <X size={20} />
              <span>{t('ui.terminal.noTab')}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  )
})

function DisabledOverlay({
  terminalName,
  cwd,
  agentType,
  terminalTheme,
  onReactivate,
}: {
  terminalName: string
  cwd: string
  agentType: AgentType
  terminalTheme: Theme
  onReactivate: () => void
}) {
  const t = useT()
  return (
    <div className={styles.disabledOverlay}>
      <div className={styles.disabledIcon}>
        <AgentIcon type={agentType} size={56} theme={terminalTheme} />
      </div>
      <div className={styles.disabledName}>{terminalName}</div>
      {cwd ? <div className={styles.disabledCwd}>{cwd}</div> : null}
      <button type="button" className={styles.reactivateBtn} onClick={onReactivate}>
        {t('ui.sidebar.reactivate')}
      </button>
    </div>
  )
}
