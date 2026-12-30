import { describe, expect, it } from 'vitest'

import type { OrchestratorStep } from '../../lib/tauri/orchestrator'
import { listedSteps, stepsLine } from './stepProgress'

function steps(...states: OrchestratorStep['state'][]): OrchestratorStep[] {
  return states.map((state, index) => ({ id: String(index), text: `Step ${index + 1}`, state }))
}

describe('stepsLine', () => {
  it('names the running step, then the next one, then only the count', () => {
    expect(stepsLine(steps('done', 'pending', 'running'))).toBe('1/3 · Step 3')
    expect(stepsLine(steps('done', 'pending', 'pending'))).toBe('1/3 · Step 2')
    expect(stepsLine(steps('done', 'done'))).toBe('2/2')
  })

  it('has nothing to say without steps', () => {
    expect(stepsLine(undefined)).toBeNull()
    expect(stepsLine([])).toBeNull()
  })
})

describe('listedSteps', () => {
  it('lists every step of a short checklist', () => {
    expect(listedSteps(steps('done', 'running')).hiddenDone).toBe(0)
  })

  it('collapses the done steps of a long one', () => {
    const list = steps(...Array<'done'>(7).fill('done'), 'running', 'pending')
    const { hiddenDone, shown } = listedSteps(list)
    expect(hiddenDone).toBe(7)
    expect(shown.map((step) => step.text)).toEqual(['Step 8', 'Step 9'])
  })
})
