import type { OrchestratorJob } from '../../lib/tauri/orchestrator'

export function jobTitle(job: OrchestratorJob): string {
  const firstLine = job.spec
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean)
  return firstLine || job.runLabel || job.id
}
