import type { ViewTransform } from './orchestratorGraph'

export type CardBox = {
  x: number
  y: number
  width: number
  height: number
}

export type ScreenRect = {
  left: number
  top: number
  width: number
  height: number
}

/**
 * Maps a canvas-space card box through the board pan/zoom into CSS pixels relative to `.board`.
 * Used to park a live xterm *outside* `.world` so clicks stay cell-aligned at any scale (#38).
 */
export function cardScreenRect(box: CardBox, view: ViewTransform): ScreenRect {
  return {
    left: view.x + box.x * view.scale,
    top: view.y + box.y * view.scale,
    width: box.width * view.scale,
    height: box.height * view.scale,
  }
}

/** Prefer a usable terminal height in screen pixels without shrinking below the card footprint. */
export function livePreviewScreenRect(
  box: CardBox,
  view: ViewTransform,
  minScreenHeight = 160,
): ScreenRect {
  const base = cardScreenRect(box, view)
  return {
    ...base,
    height: Math.max(base.height, minScreenHeight),
  }
}
