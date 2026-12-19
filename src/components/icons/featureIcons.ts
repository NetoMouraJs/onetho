import type { LucideIcon } from 'lucide-react'
import {
  AppWindow,
  Bot,
  BrainCircuit,
  GitPullRequest,
  Link2,
  Network,
  Plug,
  Share2,
  Sparkles,
  SquareMousePointer,
  SquareTerminal,
} from 'lucide-react'

import type { FeatureId } from '../../lib/types'

/** One glyph per concept, shared by the onboarding step and the Preferences page. */
export const FEATURE_ICONS: Record<FeatureId, LucideIcon> = {
  browser: AppWindow,
  mcp: Plug,
  playwright: SquareMousePointer,
  orchestrator: Network,
  openAgentLink: Link2,
  graphify: Share2,
  aiMemory: BrainCircuit,
  gsdSync: Sparkles,
  prs: GitPullRequest,
  wsl: SquareTerminal,
  agentsPanel: Bot,
}
