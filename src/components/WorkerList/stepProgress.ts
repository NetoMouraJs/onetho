import type { OrchestratorStep } from '../../lib/tauri/orchestrator'

/** Above this many steps, the done ones collapse into a count. */
const MAX_LISTED_STEPS = 8

export function stepsLine(steps: readonly OrchestratorStep[] | undefined): string | null {
  if (!steps?.length) return null
  const done = steps.filter((step) => step.state === 'done').length
  const current =
    steps.find((step) => step.state === 'running') ?? steps.find((step) => step.state === 'pending')
  const count = `${done}/${steps.length}`
  return current ? `${count} · ${current.text}` : count
}

export function listedSteps(steps: readonly OrchestratorStep[]): {
  hiddenDone: number
  shown: readonly OrchestratorStep[]
} {
  if (steps.length <= MAX_LISTED_STEPS) return { hiddenDone: 0, shown: steps }
  const shown = steps.filter((step) => step.state !== 'done')
  return { hiddenDone: steps.length - shown.length, shown }
}
