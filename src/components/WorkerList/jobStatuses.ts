import type { OrchestratorJobStatus } from '../../lib/tauri/orchestrator'

export const LIVE_STATUSES: ReadonlySet<OrchestratorJobStatus> = new Set([
  'queued',
  'running',
  'blocked',
])

export const TIMELESS_STATUSES: ReadonlySet<OrchestratorJobStatus> = new Set([
  'interrupted',
  'attached',
  'queued',
])
