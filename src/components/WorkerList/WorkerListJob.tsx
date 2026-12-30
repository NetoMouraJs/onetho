import type { OrchestratorActivityItem, OrchestratorJob } from '../../lib/tauri/orchestrator'
import type { Project, Theme } from '../../lib/types'
import { useWorkerActivity } from '../WorkerPane/useWorkerActivity'
import { AgentJobRow } from './AgentJobRow'
import { WorkerJobDetails } from './WorkerJobDetails'

function lastNonReasoning(items: readonly OrchestratorActivityItem[]): string | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (item.kind !== 'reasoning' && item.text.trim()) return item.text
  }
  return null
}

type WorkerListJobProps = {
  job: OrchestratorJob
  project: Project
  theme: Theme
  expanded: boolean
  onToggleExpand: () => void
  replyDraft?: string
  onReplyDraftChange?: (text: string) => void
  messageDraft: string
  onMessageDraft: (text: string) => void
  messageSending: boolean
  messageFailure: string
  onMessageSending: (sending: boolean) => void
  onMessageFailure: (reason: string) => void
  onMessageSent: () => void
  onCloseList: () => void
}

export function WorkerListJob({
  job,
  project,
  theme,
  expanded,
  onToggleExpand,
  replyDraft,
  onReplyDraftChange,
  messageDraft,
  onMessageDraft,
  messageSending,
  messageFailure,
  onMessageSending,
  onMessageFailure,
  onMessageSent,
  onCloseList,
}: WorkerListJobProps) {
  const watch = job.status === 'running' || expanded
  const activity = useWorkerActivity(watch ? job.id : null)
  return (
    <AgentJobRow
      job={job}
      theme={theme}
      onOpenBoard={null}
      boardOnDoubleClick={false}
      replyDraft={replyDraft}
      onReplyDraftChange={onReplyDraftChange}
      expandable
      expanded={expanded}
      onToggleExpand={onToggleExpand}
      activityText={job.status === 'running' ? lastNonReasoning(activity.items) : null}
      expandedDetails={
        <WorkerJobDetails
          job={job}
          project={project}
          items={activity.items}
          draft={messageDraft}
          onDraft={onMessageDraft}
          sending={messageSending}
          failure={messageFailure}
          onSending={onMessageSending}
          onFailure={onMessageFailure}
          onSent={onMessageSent}
          onCloseList={onCloseList}
        />
      }
    />
  )
}
