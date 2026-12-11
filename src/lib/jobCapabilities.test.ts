import { describe, expect, it } from 'vitest'

import {
  canAnswerJob,
  canSendJob,
  canSteerJob,
  capabilitiesForAgent,
  jobCapabilities,
} from './jobCapabilities'
import { NO_JOB_CAPABILITIES, type OrchestratorJob } from './tauri/orchestrator'

function job(partial: Partial<OrchestratorJob> = {}): OrchestratorJob {
  return {
    id: 'job-1',
    plannerId: null,
    agent: 'codex',
    runId: 'run-1',
    runLabel: null,
    rules: null,
    spec: 'task',
    cwd: 'C:\\repo',
    status: 'running',
    threadId: 'thread-1',
    outcome: null,
    seconds: 1,
    plan: [],
    tokens: null,
    costUsd: null,
    quota: null,
    routing: null,
    worktree: null,
    role: null,
    model: null,
    effort: null,
    readOnly: false,
    pendingApproval: null,
    hasDiff: false,
    summary: '',
    ...partial,
  }
}

describe('jobCapabilities', () => {
  it('returns the snapshot when present', () => {
    const caps = {
      send: true,
      resume: true,
      steer: false,
      answer: false,
      readOnly: true,
      askForApproval: false,
      isolate: true,
    }
    expect(jobCapabilities(job({ agent: 'cursor', capabilities: caps }))).toEqual(caps)
  })

  it('falls back to the runtime table when the snapshot omitted capabilities', () => {
    expect(capabilitiesForAgent('cursor')).toMatchObject({
      steer: false,
      answer: false,
      readOnly: true,
    })
    expect(jobCapabilities(job({ agent: 'cursor' })).steer).toBe(false)
    expect(jobCapabilities(job({ agent: 'claude' })).readOnly).toBe(false)
    expect(jobCapabilities(job({ agent: 'codex' })).askForApproval).toBe(true)
  })

  it('disables every action for native subagents', () => {
    expect(jobCapabilities(job({ native: true, agent: 'claude' }))).toEqual(NO_JOB_CAPABILITIES)
    expect(canAnswerJob(job({ native: true }))).toBe(false)
    expect(canSteerJob(job({ native: true }))).toBe(false)
    expect(canSendJob(job({ native: true }))).toBe(false)
  })

  it('hides answer actions when capabilities.answer is false', () => {
    expect(
      canAnswerJob(
        job({
          agent: 'cursor',
          status: 'blocked',
          capabilities: {
            send: true,
            resume: true,
            steer: false,
            answer: false,
            readOnly: true,
            askForApproval: false,
            isolate: true,
          },
        }),
      ),
    ).toBe(false)
    expect(
      canAnswerJob(
        job({
          status: 'blocked',
          capabilities: {
            send: true,
            resume: true,
            steer: true,
            answer: true,
            readOnly: true,
            askForApproval: true,
            isolate: true,
          },
        }),
      ),
    ).toBe(true)
  })
})
