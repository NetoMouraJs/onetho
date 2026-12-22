import { describe, expect, it } from 'vitest'

import { jobNoticeChanges } from './orchestratorJobNotice'
import type { OrchestratorJob, OrchestratorSnapshot } from './tauri/orchestrator'

function job(id: string, plannerId: string, status: OrchestratorJob['status']): OrchestratorJob {
  return { id, plannerId, status } as OrchestratorJob
}

function snapshot(
  jobs: OrchestratorJob[],
  planners: OrchestratorSnapshot['planners'],
): OrchestratorSnapshot {
  return {
    jobs,
    planners,
    running: 0,
    queued: 0,
    concurrencyLimit: 1,
    shells: [],
    roles: [],
  }
}

const planners = [
  { id: 'codex-planner', label: 'Review', agent: 'codex' },
  { id: 'claude-planner', label: 'Lead', agent: 'claude' },
]

describe('jobNoticeChanges', () => {
  it('ignores jobs that were already finished when the app opened', () => {
    const opened = snapshot([job('job-01', 'codex-planner', 'done')], planners)
    expect(jobNoticeChanges(null, opened)).toEqual([])
  })

  it('reports a finish and a block for a planner the wait command does not wake', () => {
    const before = snapshot(
      [job('job-01', 'codex-planner', 'running'), job('job-02', 'codex-planner', 'running')],
      planners,
    )
    const after = snapshot(
      [job('job-01', 'codex-planner', 'done'), job('job-02', 'codex-planner', 'blocked')],
      planners,
    )
    expect(jobNoticeChanges(before, after)).toEqual([
      { planner: 'Review', id: 'job-01', status: 'done' },
      { planner: 'Review', id: 'job-02', status: 'blocked' },
    ])
  })

  it('stays quiet when a job that already ended is released or cancelled', () => {
    const before = snapshot(
      [job('job-01', 'codex-planner', 'done'), job('job-02', 'codex-planner', 'failed')],
      planners,
    )
    const after = snapshot(
      [job('job-01', 'codex-planner', 'released'), job('job-02', 'codex-planner', 'cancelled')],
      planners,
    )
    expect(jobNoticeChanges(before, after)).toEqual([])
  })

  it('does not report the same change twice or a Claude planner', () => {
    const before = snapshot(
      [job('job-01', 'codex-planner', 'done'), job('job-02', 'claude-planner', 'running')],
      planners,
    )
    const after = snapshot(
      [job('job-01', 'codex-planner', 'done'), job('job-02', 'claude-planner', 'done')],
      planners,
    )
    expect(jobNoticeChanges(before, after)).toEqual([])
  })
})
