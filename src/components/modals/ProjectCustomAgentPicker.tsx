import { Plus, Settings } from 'lucide-react'

import { useT } from '../../lib/i18n'
import { customAgentTab } from '../../lib/projectCustomAgents'
import type { ProjectCustomAgent } from '../../lib/types'
import { useProjectsStore } from '../../stores/projectsStore'
import { AgentIcon } from '../icons/AgentIcons'
import picker from './agentPicker.module.css'
import dialog from './NewTerminalModal.module.css'
import styles from './ProjectCustomAgents.module.css'
import type { ProjectCustomAgentsChoice } from './useProjectCustomAgents'

export function CustomAgentIcon({ agent, size }: { agent: ProjectCustomAgent; size: number }) {
  const theme = useProjectsStore((s) => s.preferences.terminalTheme ?? s.preferences.uiTheme)
  return <AgentIcon type={customAgentTab(agent)?.type ?? 'shell'} size={size} theme={theme} />
}

export function CustomAgentText({ agent }: { agent: ProjectCustomAgent }) {
  return (
    <span className={styles.text}>
      <span className={styles.name}>{agent.label}</span>
      <span className={styles.command} title={agent.command}>
        {agent.command}
      </span>
    </span>
  )
}

export function ManageCustomAgentsButton({ choice }: { choice: ProjectCustomAgentsChoice }) {
  const t = useT()
  return (
    <button
      ref={choice.manageButtonRef}
      type="button"
      className={dialog.fieldAction}
      onClick={choice.openManage}
      title={t('term.custom.manage')}
      aria-label={t('term.custom.manage')}
    >
      <Settings size={14} />
    </button>
  )
}

/** The same entries as rows of the agent list in the new tab dialog. */
export function CustomAgentRows({ choice }: { choice: ProjectCustomAgentsChoice }) {
  const t = useT()
  return (
    <>
      {choice.agents.map((agent) => {
        const active = agent.id === choice.selection?.agent.id
        return (
          <button
            key={agent.id}
            type="button"
            className={`${picker.row} ${active ? picker.rowActive : ''}`}
            aria-pressed={active}
            onClick={() => choice.choose(agent)}
          >
            <span className={picker.rowIcon}>
              <CustomAgentIcon agent={agent} size={18} />
            </span>
            <CustomAgentText agent={agent} />
          </button>
        )
      })}
      <button type="button" className={picker.row} onClick={choice.openNew}>
        <span className={picker.rowIcon}>
          <Plus size={15} />
        </span>
        <span className={picker.rowLabel}>{t('term.custom.new')}</span>
      </button>
    </>
  )
}
