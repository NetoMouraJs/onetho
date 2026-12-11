import {
  NO_JOB_CAPABILITIES,
  type OrchestratorJob,
  type OrchestratorJobCapabilities,
} from './tauri/orchestrator'

/** Runtime baseline when a snapshot omitted `capabilities` (older cores / native reshapes). */
export function capabilitiesForAgent(agent: string): OrchestratorJobCapabilities {
  switch (agent) {
    case 'codex':
      return {
        send: true,
        resume: true,
        steer: true,
        answer: true,
        readOnly: true,
        askForApproval: true,
        isolate: true,
      }
    case 'claude':
      return {
        send: true,
        resume: true,
        steer: true,
        answer: false,
        readOnly: false,
        askForApproval: false,
        isolate: true,
      }
    case 'cursor':
    case 'grok':
      return {
        send: true,
        resume: true,
        steer: false,
        answer: false,
        readOnly: true,
        askForApproval: false,
        isolate: true,
      }
    default:
      return NO_JOB_CAPABILITIES
  }
}

/** Prefer the snapshot; fall back for native subagents and older payloads. */
export function jobCapabilities(job: OrchestratorJob): OrchestratorJobCapabilities {
  if (job.native) return NO_JOB_CAPABILITIES
  if (job.capabilities) return job.capabilities
  return capabilitiesForAgent(job.agent)
}

export function canAnswerJob(job: OrchestratorJob): boolean {
  return jobCapabilities(job).answer
}

export function canSteerJob(job: OrchestratorJob): boolean {
  return jobCapabilities(job).steer
}

export function canSendJob(job: OrchestratorJob): boolean {
  return jobCapabilities(job).send
}
