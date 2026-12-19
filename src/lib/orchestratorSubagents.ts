import type { AgentNode } from '../stores/agentCanvasStore'
import {
  NO_JOB_CAPABILITIES,
  type OrchestratorJob,
  type OrchestratorJobStatus,
} from './tauri/orchestrator'
import type { SessionCost } from './tauri/sessions'

function statusOf(node: AgentNode): OrchestratorJobStatus {
  return node.status === 'running' ? 'running' : 'done'
}

const JOB_ID_PREFIX = 'subagent:'

function jobIdFor(nodeId: string): string {
  return nodeId.includes(':') ? nodeId : `${JOB_ID_PREFIX}${nodeId}`
}

/** The canvas node behind a native job's card. */
export function subagentNodeId(jobId: string): string {
  return jobId.startsWith(JOB_ID_PREFIX) ? jobId.slice(JOB_ID_PREFIX.length) : jobId
}

/** The nodes of one planner that "clear finished" drops from the board. */
export function finishedSubagentIds(
  nodes: readonly AgentNode[],
  plannerId: string | null,
): string[] {
  return nodes
    .filter((node) => node.plannerId === plannerId && node.status !== 'running')
    .map((node) => node.id)
}

function runIdFor(plannerId: string | null): string {
  return `native-subagents:${plannerId ?? 'none'}`
}

/**
 * Claude's own subagents/teammates (SubagentStart/Stop hooks, `agentCanvasStore`) reshaped as
 * `OrchestratorJob`s, so they flow through the same `groupPlanners`/`layoutPlannerBoard` pipeline as
 * delegated Codex workers and land on the same planner tree, one shared "Subagents" run per planner.
 */
export function nativeSubagentJobs(
  nodes: readonly AgentNode[],
  costs: Readonly<Record<string, SessionCost>> = {},
): OrchestratorJob[] {
  return nodes.map((node) => {
    const cost = node.kind === 'background' ? undefined : costs[node.id]
    return {
      id: jobIdFor(node.id),
      plannerId: node.plannerId,
      agent: node.sourceAgent,
      runId: runIdFor(node.plannerId),
      runLabel: 'Subagents',
      // A native subagent never went through delegation, so no rule set was briefed to it.
      rules: null,
      spec: node.prompt ?? node.agentType,
      cwd: '',
      status: statusOf(node),
      threadId: null,
      outcome: node.result,
      // Alethe never picked an agent for these: the planner spawned them inside its own process.
      routing: null,
      seconds: node.endedAt
        ? Math.round((node.endedAt - node.startedAt) / 1000)
        : Math.round((Date.now() - node.startedAt) / 1000),
      plan: [],
      tokens: cost
        ? {
            total: {
              totalTokens: cost.total_tokens,
              inputTokens: cost.input,
              outputTokens: cost.output,
              cachedInputTokens: cost.cache_read,
              cacheCreationInputTokens: cost.cache_write_5m + cost.cache_write_1h,
            },
          }
        : null,
      costUsd: cost?.cost_usd ?? null,
      quota: null,
      worktree: null,
      role: null,
      model: null,
      effort: null,
      readOnly: false,
      pendingApproval: null,
      hasDiff: false,
      summary: node.result ?? node.prompt ?? node.agentType,
      capabilities: NO_JOB_CAPABILITIES,
      native: true,
    }
  })
}
