import { applyBootAppearance } from './lib/bootAppearance'
import { BRAND_NAME } from './lib/brand'

if (import.meta.env.DEV) {
  document.title = `(DEV) ${BRAND_NAME}`
}

// Paint the startup screen with the last known theme; App.tsx takes over after hydration.
applyBootAppearance()
