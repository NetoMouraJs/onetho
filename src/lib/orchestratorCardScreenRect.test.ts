import { describe, expect, it } from 'vitest'

import { cardScreenRect, livePreviewScreenRect } from './orchestratorCardScreenRect'

describe('cardScreenRect', () => {
  it('maps world coordinates through pan and scale', () => {
    expect(
      cardScreenRect({ x: 100, y: 50, width: 252, height: 80 }, { scale: 1, x: 10, y: 20 }),
    ).toEqual({ left: 110, top: 70, width: 252, height: 80 })
  })

  it('keeps click alignment under zoom (scale multiplies size and offsets)', () => {
    expect(
      cardScreenRect({ x: 40, y: 20, width: 200, height: 100 }, { scale: 0.5, x: 8, y: 4 }),
    ).toEqual({ left: 28, top: 14, width: 100, height: 50 })
  })
})

describe('livePreviewScreenRect', () => {
  it('expands short cards to a usable screen height without changing left/top/width', () => {
    const rect = livePreviewScreenRect(
      { x: 0, y: 0, width: 252, height: 76 },
      { scale: 1, x: 0, y: 0 },
      160,
    )
    expect(rect).toEqual({ left: 0, top: 0, width: 252, height: 160 })
  })

  it('does not shrink a tall card', () => {
    const rect = livePreviewScreenRect(
      { x: 0, y: 0, width: 252, height: 220 },
      { scale: 1, x: 0, y: 0 },
      160,
    )
    expect(rect.height).toBe(220)
  })
})
