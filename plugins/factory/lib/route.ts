import type { Config } from './config.ts'
import type { Intake } from './intake.ts'
import type { Model, Reviewer } from './types.ts'

export type Route = Partial<Record<Reviewer, Model>>

const STRENGTH: Model[] = ['haiku', 'sonnet', 'opus', 'fable']

function merge(into: Route, from: Route | undefined): void {
  for (const [r, m] of Object.entries(from ?? {}) as [Reviewer, Model][]) {
    const cur = into[r]
    if (cur === undefined || STRENGTH.indexOf(m) > STRENGTH.indexOf(cur)) into[r] = m
  }
}

export function route(i: Intake, cfg: Config): Route {
  const out: Route = {}
  merge(out, cfg.routing[i.risk])
  for (const s of i.surfaces) merge(out, cfg.surfaces[s])
  out.code ??= 'sonnet'
  // An api job gets the prober: a load and abuse test on 127.0.0.1 that counts as a review.
  if (i.surfaces.includes('api')) out.probe ??= 'sonnet'
  return out
}

// The file of a routed reviewer in the round folder. The prober writes probe.md.
export const reviewFile = (r: Reviewer): string => r === 'probe' ? 'probe.md' : `review-${r}.md`

// A ui-new surface (a new page, dialog, or flow) gets HTML drafts from the designer before the spec.
export function needsDesign(i: Intake): boolean {
  return i.surfaces.includes('ui-new')
}
