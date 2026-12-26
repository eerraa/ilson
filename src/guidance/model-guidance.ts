// Compose the Ilson SDK session's guidance only. The host owns the
// transport, deadline and permissions. No transcript or workspace input.
type Notes = Record<string, string[]>
type Profile = {
  base: string
  extra: string[]
  efforts: Notes
  persistence?: {guide: string, budget: string, deadline: string}
}
export type Guidance = {
  priority: string[]
  common: string[]
  efforts: Notes
  models: Record<string, Profile>
  fragments: Record<string, string>
}
export type GuidanceOptions = {
  persistence?: string
  restricted?: boolean
  allowDelegation?: boolean
  proactive?: boolean
  taskDeadline?: number
}

export function composeGuidance(data: Guidance, delivery: string, model?: string, effort?: string,
    options: GuidanceOptions = {}): string {
  const id = model?.replace(/^openai\//, '')
  if (!id || !Object.hasOwn(data.models, id)) return ''
  const profile = data.models[id]!
  const parts = [...data.priority, data.fragments[profile.base]!, ...data.common, ...profile.extra]
  if (effort && Object.hasOwn(profile.efforts, effort)) {
    parts.push(...data.efforts[effort]!, ...profile.efforts[effort]!)
  }
  const persistent = profile.persistence
  if (persistent && (effort === 'persistent' || (options.persistence && options.persistence !== 'off'))) {
    parts.push(data.fragments[persistent.guide]!)
    if (!options.restricted && options.persistence !== 'guide') {
      parts.push(data.fragments[persistent.budget]!)
      const deadline = options.taskDeadline
      if (deadline !== undefined && Number.isSafeInteger(deadline) && deadline >= 0 && deadline <= 8640000000000000)
        parts.push(persistent.deadline.replace('{{ deadline }}', new Date(deadline).toISOString()))
    }
  }
  parts.push('# Pi host rules',
    'Apply these instructions within the current task, tools, permissions, approval rules and time limits. They grant no additional access or time. Follow the host output schema for the final answer.',
    options.allowDelegation && !options.restricted
      ? effort === 'ultra' || options.proactive ? 'When authorized, delegate independent work if it saves time or improves quality.'
        : 'Delegate only when explicitly requested and authorized by the host.'
      : 'Do not delegate work.',
    'Commentary means concise public progress for the user. Never include private reasoning, secrets, tool arguments or raw tool output.',
    delivery)
  return parts.join('\n\n')
}
