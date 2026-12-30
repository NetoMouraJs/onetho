import { invoke } from '@tauri-apps/api/core'
import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event'

import type { AgentFitness } from '../agentFitness'
import type { OrchestrationRole, OrchestrationSettings, RuleSet } from '../types'

export type OrchestratorJobStatus =
  | 'queued'
  | 'running'
  | 'done'
  | 'failed'
  | 'cancelled'
  | 'released'
  // The process died with the app, but the thread survived on disk, so the work can be picked up
  // again. Neither a failure nor a result.
  | 'interrupted'
  // Idle link to an on-disk Codex thread started outside Onetho (#18). Ready for oc_send revive.
  | 'attached'
  // Stopped on a question only a person can answer, still holding its slot. Neither settled nor a
  // failure.
  | 'blocked'

export type OrchestratorApprovalKind = 'command' | 'fileChange' | 'question'

export type OrchestratorOalLink = {
  roomId: string
  questionId: string
  masterId: string
  slaveId: string
}

export type OrchestratorOalMessage = {
  eventId: string
  messageId: string
  senderId: string
  recipientId: string | null
  recipientRole: string | null
  timestamp: string
  sequence: number
  receipt: { eventId: string; participantId: string; timestamp: string } | null
}

export type OrchestratorOalTimeline = {
  link: OrchestratorOalLink
  question: OrchestratorOalMessage
  replies: OrchestratorOalMessage[]
  validation: (OrchestratorOalValidationInput & { decidedAtMs: number }) | null
}

export type OrchestratorOalValidationInput = {
  replyId: string
  decision: 'accepted' | 'rejected'
  evidence: string
}

export function orchestratorOalLink(
  jobId: string,
  link: OrchestratorOalLink,
): Promise<OrchestratorOalTimeline> {
  return invoke('orchestrator_oal_link', { jobId, link })
}

export function orchestratorOalTimeline(jobId: string): Promise<OrchestratorOalTimeline | null> {
  return invoke('orchestrator_oal_timeline', { jobId })
}

export function orchestratorOalValidate(
  jobId: string,
  input: OrchestratorOalValidationInput,
): Promise<OrchestratorOalTimeline> {
  return invoke('orchestrator_oal_validate', { jobId, input })
}

export function openAgentLinkTerminalSetup(
  runtime: 'codex' | 'grok',
  cwd: string,
  enabled: boolean,
): Promise<string[]> {
  return invoke('openagentlink_terminal_setup', { runtime, cwd, enabled })
}

export type OpenAgentLinkState =
  | 'unsupported'
  | 'not_configured'
  | 'off'
  | 'invalid_config'
  | 'launcher_missing'
  | 'contract_mismatch'
  | 'check_failed'
  | 'hub_stopped'
  | 'hub_stale'
  | 'ready'

export type OpenAgentLinkStatus = {
  state: OpenAgentLinkState
  version: string | null
  topology: string | null
  roles: string[]
  /** Why the launcher check failed, when the state alone does not tell. */
  detail: string | null
}

export type OpenAgentLinkDetect = {
  launcherPath: string | null
  version: string | null
  suggestedStateRootLocal: string
  suggestedStateRootLan: string
}

export type OpenAgentLinkTerminalRoles = {
  codex?: string | null
  grok?: string | null
}

export type OpenAgentLinkConfig = {
  present: boolean
  /** The file exists but cannot be parsed; saving replaces it. */
  invalid: boolean
  launcherPath: string
  stateRoot: string
  topology: string
  terminalRoles: OpenAgentLinkTerminalRoles
}

export type OpenAgentLinkConfigInput = {
  launcherPath: string
  stateRoot: string
  topology: string
  terminalRoles: OpenAgentLinkTerminalRoles
}

export function openAgentLinkStatus(): Promise<OpenAgentLinkStatus> {
  return invoke('openagentlink_status')
}

export function openAgentLinkDetect(): Promise<OpenAgentLinkDetect> {
  return invoke('openagentlink_detect')
}

export function openAgentLinkConfigGet(): Promise<OpenAgentLinkConfig> {
  return invoke('openagentlink_config_get')
}

export function openAgentLinkConfigSet(
  input: OpenAgentLinkConfigInput,
): Promise<OpenAgentLinkConfig> {
  return invoke('openagentlink_config_set', { input })
}

export type OpenAgentLinkHubState = 'running' | 'stopped' | 'stale' | 'unknown'

export type OpenAgentLinkHubRefusal =
  'not_configured' | 'off' | 'state_root_not_default' | 'already_running' | 'unsupported'

export type OpenAgentLinkHubStatus = {
  state: OpenAgentLinkHubState
  ownedByApp: boolean
  shellId: string | null
  shellStatus: OrchestratorShellStatus | null
  exitCode: number | null
  canStart: boolean
  cannotStartReason: OpenAgentLinkHubRefusal | null
}

export function openAgentLinkHubStatus(): Promise<OpenAgentLinkHubStatus> {
  return invoke('openagentlink_hub_status')
}

export function openAgentLinkHubStart(): Promise<OpenAgentLinkHubStatus> {
  return invoke('openagentlink_hub_start')
}

export function openAgentLinkHubStop(): Promise<OpenAgentLinkHubStatus> {
  return invoke('openagentlink_hub_stop')
}

/** What a blocked worker is asking, with the rpc id its answer has to be sent on. */
export type OrchestratorPendingApproval =
  | {
      rpcId: string | number
      kind: 'command' | 'fileChange'
      command: string | null
      cwd: string | null
      reason: string | null
      askedAtMs: number
    }
  | {
      kind: 'question'
      questionId: string
      question: string
      askedAtMs: number
    }

export type OrchestratorDecision = 'accept' | 'acceptForSession' | 'decline' | 'abort'

export type OrchestratorAnswer = {
  answered: string
  decision: OrchestratorDecision
}

export type OrchestratorTokenCount = {
  totalTokens?: number
  inputTokens?: number
  outputTokens?: number
  cachedInputTokens?: number
  cacheCreationInputTokens?: number
  reasoningOutputTokens?: number
}

export type OrchestratorTokens = {
  total?: OrchestratorTokenCount
  last?: OrchestratorTokenCount
  modelContextWindow?: number
}

export type OrchestratorClaudeQuota = {
  status: 'allowed' | 'rejected' | string
  resetsAt: number | null
  rateLimitType: string
  overageStatus?: string
  isUsingOverage?: boolean
}

type UsageRouting = {
  /**
   * `ignored` means the planner delegated into the strained side with the reading in hand;
   * `fallback` that the role asked for ran as its fallback role because `agent` was running out.
   */
  verdict: 'chosen' | 'ignored' | 'fallback'
  agent: string
  window: string
  used: number
}

export type OrchestratorRouting =
  | (UsageRouting &
      (
        | { verdict: 'chosen' | 'ignored' }
        /** Set on a `fallback`: the role asked for and the role it ran as. */
        | { verdict: 'fallback'; from?: string; to?: string }
      ))
  | {
      verdict: 'rule'
      rule?: string
      role: string
    }

/** What the board / MCP tools can do with this job right now (#26). */
export type OrchestratorJobCapabilities = {
  send: boolean
  resume: boolean
  steer: boolean
  answer: boolean
  readOnly: boolean
  askForApproval: boolean
  isolate: boolean
}

export const NO_JOB_CAPABILITIES: OrchestratorJobCapabilities = {
  send: false,
  resume: false,
  steer: false,
  answer: false,
  readOnly: false,
  askForApproval: false,
  isolate: false,
}

export type OrchestratorStep = {
  id: string
  text: string
  state: 'pending' | 'running' | 'done'
}

export type OrchestratorJob = {
  id: string
  /** The terminal whose agent asked for this work; null for calls made outside a terminal. */
  plannerId: string | null
  /** Which CLI runs the worker itself. */
  agent: string
  /** One delegation call is one run; workers from different rounds group by this. */
  runId: string
  runLabel: string | null
  /** Which rule set this worker was briefed with, by name; null when none applied. */
  rules: string | null
  spec: string
  cwd: string
  status: OrchestratorJobStatus
  threadId: string | null
  outcome: string | null
  seconds: number | null
  plan: string[]
  /** The checklist the worker keeps, as it reports it. Empty or absent when it keeps none. */
  steps?: OrchestratorStep[]
  tokens: OrchestratorTokens | null
  /** Counted tokens the job limit uses. Present only when a job limit is set. */
  tokenSpend?: number
  /** The job token limit in force. Present only when a job limit is set. */
  tokenLimit?: number
  /** Reported session cost. Null when the provider does not expose a monetary price. */
  costUsd: number | null
  /** Claude's per-turn usage report; null for Codex workers. */
  quota: OrchestratorClaudeQuota | null
  /** Why this worker ran on this agent; null when neither side was running out at the time. */
  routing: OrchestratorRouting | null
  worktree: string | null
  /** The Orchestration settings role it was delegated under; null when the call spelled it out. */
  role: string | null
  /** The model the planner delegated this worker on; null when it runs on the CLI's default. */
  model: string | null
  /** Reasoning effort the planner asked for; null keeps the CLI's own setting. */
  effort: string | null
  /** Started in a read-only sandbox: it can read and run commands but not write. */
  readOnly: boolean
  pendingApproval: OrchestratorPendingApproval | null
  /** The worker that took this one's task over after it ended without finishing it. */
  supersededBy?: string | null
  hasDiff: boolean
  summary: string
  playbook?: OrchestratorJobPlaybook | null
  /** Board / MCP actions this job supports in its current state (#26). Older snapshots may omit it. */
  capabilities?: OrchestratorJobCapabilities
  /** Set only on the frontend, for a Claude/Codex native subagent reshaped into this type — it never
   * had a real backend job, so steering/resuming/messaging it has nothing to reach. */
  native?: boolean
}

export type OrchestratorJobPlaybook = {
  id: string
  name: string | null
  phase: string
  role: string | null
  tier: string | null
  profile: string | null
}

export type OrchestratorActivityKind =
  'message' | 'reasoning' | 'command' | 'file' | 'tool' | 'plan' | 'status' | 'error'

export type OrchestratorActivityState = 'running' | 'done' | 'failed'

// An update with the same id replaces the earlier item.
export type OrchestratorActivityItem = {
  id: string
  seq: number
  at: number
  kind: OrchestratorActivityKind
  text: string
  detail?: string | null
  state?: OrchestratorActivityState | null
  exitCode?: number | null
}

export type OrchestratorJobActivity = {
  jobId: string
  items: OrchestratorActivityItem[]
}

export type OrchestratorPlanner = {
  id: string
  label: string
  agent: string
  cwd?: string | null
}

export type OrchestratorShellStatus = 'running' | 'exited' | 'stopped'

/** Who opened a shell: a planner, a worker, or Onetho itself. */
export type OrchestratorShellOwner = { kind: 'planner' | 'worker' | 'app'; id: string }

/** A long-running command a planner started, owned by Alethe rather than by the planner. */
export type OrchestratorShell = {
  id: string
  name: string
  command: string
  cwd: string
  owner: OrchestratorShellOwner | null
  status: OrchestratorShellStatus
  exitCode: number | null
  startedAtMs: number
  /** The PTY a terminal view attaches to. */
  ptyId: string
}

export type OrchestratorShellOutput = {
  shellId: string
  status: OrchestratorShellStatus
  exitCode: number | null
  output: string
}

export type OrchestratorSnapshot = {
  jobs: OrchestratorJob[]
  planners: OrchestratorPlanner[]
  running: number
  queued: number
  concurrencyLimit: number
  /** Counted tokens every worker spent today. Present only when a day limit is set. */
  dayTokenSpend?: number
  /** The day token limit. Present only when a day limit is set. */
  dayTokenLimit?: number
  shells: OrchestratorShell[]
  /** The roles from the Orchestration settings, as the orchestrator will apply them. */
  roles: OrchestrationRole[]
}

const JOBS_EVENT = 'orchestrator://jobs'

/** Registers the calling terminal as a planner, so its runs can be told apart from another's. */
export async function orchestratorMcpConfigPath(
  plannerId: string,
  plannerLabel: string,
  plannerAgent: string,
  plannerCwd: string | null = null,
): Promise<string> {
  return invoke<string>('orchestrator_mcp_config_path', {
    plannerId,
    plannerLabel,
    plannerAgent,
    plannerCwd,
  })
}

export async function orchestratorJobs(): Promise<OrchestratorSnapshot> {
  return invoke<OrchestratorSnapshot>('orchestrator_jobs')
}

export async function orchestratorSetConcurrency(limit: number): Promise<void> {
  return invoke<void>('orchestrator_set_concurrency', { limit })
}

/** Hands the roles and limits from Preferences to the orchestrator. */
export async function orchestratorApplySettings(
  settings: OrchestrationSettings,
  enabled: boolean,
): Promise<void> {
  return invoke<void>('orchestrator_apply_settings', { settings: { ...settings, enabled } })
}

/** A model the installed Codex offers, with the efforts it accepts. */
export type CodexModelOption = {
  model: string
  name: string
  defaultEffort: string | null
  efforts: string[]
}

export async function orchestratorCodexModels(): Promise<CodexModelOption[]> {
  return invoke<CodexModelOption[]>('orchestrator_codex_models')
}

export type SkillPlaybooks = {
  text: string
  path: string
  /** False while the skill still plans with its bundled playbooks. */
  custom: boolean
}

export async function orchestratorPlaybooks(): Promise<SkillPlaybooks> {
  return invoke<SkillPlaybooks>('orchestrator_playbooks')
}

export async function orchestratorSavePlaybooks(text: string): Promise<SkillPlaybooks> {
  return invoke<SkillPlaybooks>('orchestrator_save_playbooks', { text })
}

export async function orchestratorResetPlaybooks(): Promise<SkillPlaybooks> {
  return invoke<SkillPlaybooks>('orchestrator_reset_playbooks')
}

/**
 * Pushes an agent's remaining-limit snapshot into the orchestrator core, which cannot poll for it.
 * `null` makes the core forget the agent, for when its usage is no longer read.
 */
export async function setAgentFitness(agent: string, snapshot: AgentFitness | null): Promise<void> {
  return invoke<void>('orchestrator_set_agent_fitness', { agent, snapshot })
}

/** Pushed whenever the person's sets change; an empty list means they removed them all. */
export async function orchestratorSetRuleSets(sets: RuleSet[]): Promise<void> {
  return invoke<void>('orchestrator_set_rule_sets', { sets })
}

export async function orchestratorDefaultRuleSets(): Promise<RuleSet[]> {
  return invoke<RuleSet[]>('orchestrator_default_rule_sets')
}

/** The unified diff a worker has produced so far — the same text `oc_diff` hands the planner. */
export async function orchestratorJobDiff(jobId: string): Promise<string> {
  return invoke<string>('orchestrator_job_diff', { jobId })
}

/** Answers the request a blocked worker is stopped on. Rejects when it is not waiting on one. */
export async function orchestratorAnswer(
  jobId: string,
  decision: OrchestratorDecision,
): Promise<OrchestratorAnswer> {
  return invoke<OrchestratorAnswer>('orchestrator_answer', { jobId, decision })
}

/** Answers that question, and no later one. Approvals stay on `orchestratorAnswer`. */
export async function orchestratorReply(
  jobId: string,
  questionId: string,
  text: string,
): Promise<unknown> {
  return invoke('orchestrator_reply', { jobId, questionId, text })
}

/** `steer` bends the turn already running; without it the message becomes the worker's next turn. */
export async function orchestratorMessage(
  jobId: string,
  message: string,
  steer: boolean,
): Promise<unknown> {
  return invoke<unknown>('orchestrator_message', { jobId, message, steer })
}

/** Interrupts a running worker and settles it as cancelled — the same path `oc_cancel` takes. */
export async function orchestratorCancelJob(jobId: string): Promise<unknown> {
  return invoke<unknown>('orchestrator_cancel_job', { jobId })
}

export async function orchestratorClearFinished(
  plannerId: string | null,
): Promise<{ removed: string[] }> {
  return invoke<{ removed: string[] }>('orchestrator_clear_finished', { plannerId })
}

/** Links an idle Codex session from disk to a new board job without starting a turn (#18). */
export async function orchestratorAttachCodexSession(input: {
  sessionId: string
  cwd: string
  label?: string | null
  plannerId?: string | null
}): Promise<OrchestratorJob> {
  return invoke<OrchestratorJob>('orchestrator_attach_codex_session', {
    sessionId: input.sessionId,
    cwd: input.cwd,
    label: input.label ?? null,
    plannerId: input.plannerId ?? null,
  })
}

export async function orchestratorShellOutput(
  shellId: string,
  lines: number,
): Promise<OrchestratorShellOutput> {
  return invoke<OrchestratorShellOutput>('orchestrator_shell_output', { shellId, lines })
}

/** Ctrl+C first, the whole process tree after five seconds. */
export async function orchestratorShellStop(shellId: string): Promise<unknown> {
  return invoke<unknown>('orchestrator_shell_stop', { shellId })
}

/** Restarts a running shell, or runs one that exited or was stopped again. */
export async function orchestratorShellRestart(shellId: string): Promise<unknown> {
  return invoke<unknown>('orchestrator_shell_restart', { shellId })
}

export async function orchestratorShellRemove(shellId: string): Promise<unknown> {
  return invoke<unknown>('orchestrator_shell_remove', { shellId })
}

/** Runs a worker's request again as a new worker under the same planner. */
export async function orchestratorRestart(jobId: string): Promise<unknown> {
  return invoke<unknown>('orchestrator_restart', { jobId })
}

/** Opens an orchestration pane's board in its own window, or brings back the one already open. */
export async function openOrchestrationWindow(terminalId: string): Promise<void> {
  await invoke('open_orchestration_window', { terminalId })
}

const FOCUS_PLANNER_EVENT = 'orchestrator://focus-planner'

export type OrchestratorFocusPlanner = {
  boardTerminalId: string
  plannerPtyId: string
}

/** Asks every open board (main or detached) to select this planner flow (#33). */
export async function emitOrchestratorFocusPlanner(
  payload: OrchestratorFocusPlanner,
): Promise<void> {
  await emit(FOCUS_PLANNER_EVENT, payload)
}

export async function listenOrchestratorFocusPlanner(
  handler: (payload: OrchestratorFocusPlanner) => void,
): Promise<UnlistenFn> {
  return listen<OrchestratorFocusPlanner>(FOCUS_PLANNER_EVENT, (event) => handler(event.payload))
}

export async function listenOrchestratorJobs(
  handler: (snapshot: OrchestratorSnapshot) => void,
): Promise<UnlistenFn> {
  return listen<OrchestratorSnapshot>(JOBS_EVENT, (event) => handler(event.payload))
}

const JOB_ACTIVITY_EVENT = 'orchestrator://job-activity'

export async function orchestratorJobActivity(jobId: string): Promise<OrchestratorJobActivity> {
  return invoke<OrchestratorJobActivity>('orchestrator_job_activity', { jobId })
}

export async function listenOrchestratorJobActivity(
  handler: (update: OrchestratorJobActivity) => void,
): Promise<UnlistenFn> {
  return listen<OrchestratorJobActivity>(JOB_ACTIVITY_EVENT, (event) => handler(event.payload))
}

export async function orchestratorSetPlaybooks(document: unknown): Promise<void> {
  await invoke('orchestrator_set_playbooks', { document })
}
