import { Plus } from 'lucide-react'

import type { TFunction } from '../../lib/i18n'
import type { ProjectCustomAgent } from '../../lib/types'
import { CustomAgentIcon } from './ProjectCustomAgentPicker'
import type { RowSelectOption } from './RowSelect'

/** Agent ids never hold a colon, so these values cannot clash with them. */
const OPTION_PREFIX = 'project-custom:'
export const NEW_CUSTOM_AGENT_OPTION = 'new-project-custom:'

export function customAgentOptionValue(agent: ProjectCustomAgent): string {
  return OPTION_PREFIX + agent.id
}

export function customAgentFromOption(
  agents: readonly ProjectCustomAgent[],
  value: string,
): ProjectCustomAgent | null {
  return agents.find((agent) => customAgentOptionValue(agent) === value) ?? null
}

/** The project's entries for a `RowSelect`, followed by the one that creates another. */
export function customAgentOptions(
  agents: readonly ProjectCustomAgent[],
  t: TFunction,
): RowSelectOption[] {
  return [
    ...agents.map((agent) => ({
      value: customAgentOptionValue(agent),
      title: agent.label,
      description: agent.command,
      icon: <CustomAgentIcon agent={agent} size={17} />,
    })),
    { value: NEW_CUSTOM_AGENT_OPTION, title: t('term.custom.new'), icon: <Plus size={15} /> },
  ]
}
