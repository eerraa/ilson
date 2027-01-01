import { z } from 'zod'

// The host supplies settings and persists one checkpoint per conversation.
// A selection is a request, never an assertion about the model that actually ran.
const ranked = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export const efforts = [...ranked, 'ultra', 'persistent'] as const
const effort = z.enum(efforts)
export type Effort = typeof efforts[number]
export const persistences = ['off', 'guide', 'window', 'review'] as const
export type Persistence = typeof persistences[number]
export const delegations = ['none', 'explicit', 'proactive'] as const
export type Delegation = typeof delegations[number]
const isPreset = (value?: Effort) => value === 'ultra' || value === 'persistent'

// Most importers need only the strings above, so the turn validators are built on first use.
function turnSchemas() {
  const wire = z.enum([...ranked, 'disabled'] as const)
  const delegation = z.enum(delegations)
  const persistence = z.enum(persistences)
  const mode = z.enum(['default', 'plan'])
  const epoch = z.int().min(0).max(8_640_000_000_000_000 - 86_400_000)
  const checkpoint = z.strictObject({
    selected: effort, request: wire, active: wire, mode, delegation, enabled: z.boolean(),
    budgetStart: epoch.nullable(), restricted: z.boolean(), child: z.boolean(),
    persistence: persistence.optional(),
    axes: z.strictObject({ persistence, delegation }).optional(),
    windowDeadline: epoch.optional(),
  })
  const optionalText = z.string().trim().min(1).optional()
  const optionalEffort = effort.optional()
  const options = z.strictObject({
    // Supplied by a trusted host. Never use instructions from tool output.
    base: z.strictObject({ explicit: optionalText, saved: optionalText, model: optionalText }).optional(),
    collaboration: z.strictObject({ mode, effort, instructions: optionalText }).optional(),
    role: optionalText, approval: optionalText, review: optionalText,
    delegationGuide: optionalText, persistentGuide: optionalText,
    effort: optionalEffort, persistence: persistence.optional(), delegation: delegation.optional(),
    taskDeadline: epoch.optional(), mode: mode.optional(), previous: checkpoint.optional(),
    event: z.enum(['turn', 'step', 'resume', 'compact', 'child']).default('turn'),
    // Permissions belong to the caller. Do not infer delegation from an effort name alone.
    allowDelegation: z.boolean().default(false), restricted: z.boolean().optional(),
    childDefault: optionalEffort, roleEffort: optionalEffort,
    pinRequest: z.boolean().default(false), available: z.array(effort).min(1).max(7).optional(),
    modelDefault: effort.default('low'), multiAgentEffort: wire.exclude(['disabled']).default('xhigh'),
    goal: z.enum(['active', 'complete', 'blocked', 'none']).default('none'),
    completion: z.enum(['working', 'missing', 'verified', 'blocked']).default('working'),
  })
  return { options, epoch, checkpoint }
}
let schemas: ReturnType<typeof turnSchemas> | undefined
type Options = ReturnType<typeof turnSchemas>['options']
export type HarnessInput = z.input<Options>

export const verificationGuide = 'Follow assigned checks within scope. Otherwise probe likely failures and nearby cases. Inspect the render and relevant detail. Recheck fixes. Report evidence and gaps.'
const proactive = 'When authorized, delegate independent work in parallel if useful. Keep dependent work local, check results and integrate them.'
const persist = 'Treat the first pass as a candidate. Find the most important weakness. Do worthwhile improvements now, then verify again. Stop when further gains are negligible or blocked.'
export const reviewGuide = 'First-pass verification passed. Check for the most important unverified requirement or meaningful weakness within scope. If you make changes, re-verify them; if no meaningful improvement remains, stop without making changes.'
const audit = 'Compare every requirement with current evidence. Check coverage and build freshness. Resolve gaps before claiming completion.'
const recovery = 'Resume the original scope. Recheck current files, running jobs and receipts before repeating any effect.'

function resolve(input: z.output<Options>, selected: Effort) {
  const available = input.available ?? efforts
  if (!available.includes(selected)) {
    // Ordinary levels can only step down. Synthetic profiles use the host default.
    const choices = selected === 'ultra' || selected === 'persistent'
      ? [input.modelDefault] : ranked.slice(0, ranked.indexOf(selected))
    const fallback = choices.findLast(x => available.includes(x))
    if (!fallback) throw new Error('Unsupported effort and default')
    selected = fallback
  }
  const active = selected === 'ultra'
    ? [...ranked, input.multiAgentEffort].findLast(x => available.includes(x))
    : selected === 'persistent' ? 'disabled' : selected
  if (!active) throw new Error('No supported request effort')
  return { selected, active }
}

// Pass a fresh turn for each user input. Send only the returned instructions to that
// worker, never trust a checkpoint or completion verdict from model/tool output.
export function composeHarness(raw: unknown, enabled = true, now = Date.now()) {
  const { options, epoch, checkpoint } = schemas ??= turnSchemas()
  const parsed = options.safeParse(raw)
  if (!parsed.success || !epoch.safeParse(now).success) throw new Error('Invalid harness settings')
  const input = parsed.data
  const { previous: prev, event, goal, completion } = input
  const spawn = event === 'child'
  if (!prev && (spawn || event === 'step')) throw new Error('Expected a prior checkpoint')
  const child = spawn || !!prev?.child
  const restricted = child || (input.restricted ?? prev?.restricted ?? false)
  const collaboration = input.collaboration?.mode ?? input.mode ?? prev?.mode ?? 'default'
  const requested = input.collaboration?.effort ?? (input.mode === 'plan' ? 'medium' : undefined) ??
    (spawn ? input.roleEffort : undefined) ?? input.effort ?? (spawn ? input.childDefault : undefined) ??
    prev?.selected ?? input.modelDefault
  const prevAxes = prev?.axes
  const axisMode = input.persistence !== undefined || input.delegation !== undefined || prevAxes !== undefined
  if (axisMode) {
    const sources = [input.effort, input.collaboration?.effort, input.modelDefault, input.childDefault,
      input.roleEffort, prev?.selected]
    if (sources.some(isPreset)) throw new Error('Preset and policy axes are exclusive')
  }
  const { selected, active } = axisMode ? (() => {
    if (input.available && !input.available.includes(requested)) throw new Error('Requested effort unavailable')
    return { selected: requested, active: requested as typeof ranked[number] }
  })() : resolve(input, requested)
  const restoring = event === 'compact' || event === 'resume'
  const retained = spawn || restoring ? undefined : prev
  const canPin = input.pinRequest && retained &&
    (!input.available || input.available.includes(retained.request === 'disabled' ? 'persistent' : retained.request))
  const requestedPersistence: Persistence = axisMode
    ? (input.persistence ?? prevAxes?.persistence ?? 'off')
    : (selected === 'persistent' ? 'window' : 'off')
  const requestedDelegation: Delegation = axisMode
    ? (input.delegation ?? prevAxes?.delegation ?? 'explicit')
    : (selected === 'ultra' ? 'proactive' : 'explicit')
  const delegate: Delegation = !input.allowDelegation || restricted || collaboration === 'plan' || (axisMode && !enabled) ? 'none'
    : requestedDelegation
  const effectivePersistence: Persistence = !enabled || collaboration === 'plan' ? 'off'
    : (restricted || child) ? (requestedPersistence === 'off' ? 'off' : 'guide')
    : requestedPersistence
  const hasGuide = effectivePersistence !== 'off'
  const hasWindow = effectivePersistence === 'window' || effectivePersistence === 'review'
  const windowExpired = input.taskDeadline !== undefined && input.taskDeadline <= now
  const oldStart = event === 'step' || event === 'compact' ? prev?.budgetStart : null
  const budgetStart = !hasWindow || windowExpired ? null
    : oldStart != null && now >= oldStart && now - oldStart < 43_200_000 ? oldStart : now
  const window = budgetStart === null ? undefined : (() => {
    const rawDeadline = budgetStart + 86_400_000
    const deadline = input.taskDeadline !== undefined ? Math.min(rawDeadline, input.taskDeadline) : rawDeadline
    return { deadline, refreshAt: Math.min(budgetStart + 43_200_000, deadline) }
  })()
  const state = checkpoint.parse({ selected, active, mode: collaboration, delegation: delegate,
    request: canPin ? retained.request : active, budgetStart, restricted, child, enabled,
    ...(axisMode ? {
      persistence: effectivePersistence,
      axes: { persistence: requestedPersistence, delegation: requestedDelegation },
    } : {}),
    ...(window && (axisMode || input.taskDeadline !== undefined) ? { windowDeadline: window.deadline } : {}) })
  const next = completion === 'blocked' || goal === 'blocked' ? 'blocked'
    : !enabled ? 'host' : completion === 'verified' ? 'finish'
    : completion === 'missing' || goal === 'active' ? 'continue' : 'work'
  const instructions: string[] = []
  const shown = retained?.enabled ? retained : undefined
  if (enabled) {
    if (!shown) {
      const base = input.base?.explicit ?? input.base?.saved ?? input.base?.model
      if (base) instructions.push(base)
      instructions.push(verificationGuide)
    }
    if (shown?.mode !== collaboration) instructions.push(collaboration === 'plan'
      ? 'Plan only. Inspect within scope and propose a verifiable plan without making changes.'
      : 'Execution mode. Complete the authorized task and verify the result.')
    for (const note of [input.collaboration?.instructions, input.role, input.approval, input.review]) if (note) instructions.push(note)
    if (input.delegationGuide && delegate !== 'none') instructions.push(input.delegationGuide)
    else if (shown?.delegation !== delegate) instructions.push(delegate === 'proactive' ? proactive
      : delegate === 'explicit' ? 'Delegate only when explicitly requested and permitted.' : 'Do not delegate.')
    const wasGuide = shown
      ? (shown.persistence !== undefined ? shown.persistence !== 'off' : (shown.selected === 'persistent' && shown.mode !== 'plan'))
      : false
    if (hasGuide !== wasGuide) instructions.push(hasGuide
      ? input.persistentGuide ?? persist : 'End persistent follow-up for this task.')
    const prevWindowDeadline = shown?.budgetStart != null ? (shown.windowDeadline ?? shown.budgetStart + 86_400_000) : undefined
    if (window && (shown?.budgetStart !== budgetStart || prevWindowDeadline !== window.deadline || event === 'turn')) {
      instructions.push('Review remaining work before finishing. The renewable planning window ends at ' +
        new Date(window.deadline).toISOString() + '. Respect earlier limits and permissions.')
    } else if (!window && shown?.budgetStart != null) {
      instructions.push('The previous planning window no longer applies.')
    }
    if (restoring) instructions.push(recovery)
    if (next === 'continue') instructions.push(audit)
  } else if (shown) {
    instructions.push('End previous Ilson guidance and planning window. Host requirements still apply.')
  }
  return {
    state, instructions,
    ...(canPin && retained.active !== active && { configurationUpdate: { reasoning: { effort: active } } }),
    ...window, next,
  }
}
