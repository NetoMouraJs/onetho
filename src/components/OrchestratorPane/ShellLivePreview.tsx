import { X } from 'lucide-react'
import { useEffect } from 'react'

import type { TFunction } from '../../lib/i18n'
import { livePreviewScreenRect } from '../../lib/orchestratorCardScreenRect'
import type { GraphNode, ViewTransform } from '../../lib/orchestratorGraph'
import type { OrchestratorShell } from '../../lib/tauri/orchestrator'
import type { Theme } from '../../lib/types'
import { useUiStore } from '../../stores/uiStore'
import { XTermView } from '../XTermView'
import styles from './ShellLivePreview.module.css'

type ShellLivePreviewProps = {
  shell: OrchestratorShell
  node: GraphNode
  view: ViewTransform
  projectId: string
  terminalTheme: Theme
  onClose: () => void
  t: TFunction
}

/**
 * Live interactive shell terminal parked as a sibling of `.world`, not inside it, so xterm cells
 * stay aligned with pointer/keyboard under pan/zoom (#38).
 */
export function ShellLivePreview({
  shell,
  node,
  view,
  projectId,
  terminalTheme,
  onClose,
  t,
}: ShellLivePreviewProps) {
  const setInspectorPty = useUiStore((state) => state.setInspectorPty)
  const rect = livePreviewScreenRect(node, view)

  useEffect(() => {
    setInspectorPty(shell.ptyId)
    return () => setInspectorPty(null)
  }, [shell.ptyId, setInspectorPty])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  return (
    <div
      className={styles.preview}
      style={{
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      }}
      data-shell-id={shell.id}
      onPointerDown={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
    >
      <header className={styles.head}>
        <span className={styles.title} title={shell.command}>
          {shell.name}
        </span>
        <button
          type="button"
          className={styles.close}
          title={t('orchestrator.shellLiveClose')}
          aria-label={t('orchestrator.shellLiveClose')}
          onClick={onClose}
        >
          <X size={12} />
        </button>
      </header>
      <div className={styles.terminal}>
        <XTermView
          ptyId={shell.ptyId}
          projectId={projectId}
          command={null}
          cwd={shell.cwd}
          terminalTheme={terminalTheme}
        />
      </div>
    </div>
  )
}
