import type { AssetsResult } from './assets.ts'
import { findMarked, isMarkerComment, loginsOf, stripMarker, type Logins } from './markers.ts'
import { STOP } from './queue.ts'
import type { Comment } from './types.ts'

// The last design round on the issue: its number, the chosen draft, the draft letters, and the comment text.
export type Design = { round: number; chosen: string | null; drafts: string[]; text: string; comment: Comment }

export const DEFAULT_DESIGN_ROUNDS = 2

export const designDirOf = (jobDir: string, round: number): string => `${jobDir}/design/round-${round}`

// The factory upserts one design comment for each issue. Only the factory writes it.
export function designOf(comments: Comment[], who: string | Logins): Design | null {
  const comment = findMarked(comments, 'design', who)
  if (comment === undefined) return null
  const text = stripMarker(comment.body)
  const round = Number(/^Design round: ([0-9]+)[ \t]*$/m.exec(text)?.[1] ?? '0')
  const chosen = /^Chosen: ([A-C])[ \t]*$/m.exec(text)?.[1] ?? null
  const drafts = [...text.matchAll(/^### Draft ([A-C])\b/gm)].map(m => m[1]!)
  return { round, chosen, drafts, text, comment }
}

// The newest operator comment after the design comment. "/choose <X>" on the first line picks a draft. Other text is feedback.
// Only the operator decides: the issue author can be anyone.
export function replyOf(comments: Comment[], who: string | Logins, design: Design): { draft: string } | { feedback: string } | null {
  const operator = loginsOf(who).operator
  const after = Date.parse(design.comment.updatedAt)
  const reply = comments.filter(c => c.author === operator && !isMarkerComment(c) && !c.body.startsWith(STOP) && Date.parse(c.createdAt) > after).at(-1)
  if (reply === undefined) return null
  const pick = /^\s*\/choose\s+([a-z])\s*$/i.exec(reply.body.split(/\r\n|\r|\n/, 1)[0] ?? '')
  return pick === null ? { feedback: reply.body } : { draft: pick[1]!.toUpperCase() }
}

// The images replace their file names in design.md, and the HTML drafts link their `- File:` lines. The images that design.md does not show go below the drafts.
export function designComment(n: number, round: number, text: string, upload: AssetsResult | null): string {
  let body = text.trim()
  const extra: string[] = []
  for (const img of upload?.images ?? []) {
    const ref = `](${img.name})`
    if (body.includes(ref)) body = body.split(ref).join(`](${img.url})`)
    else extra.push(`![${img.name}](${img.url})`)
  }
  // The HTML drafts stay source files on GitHub: the operator opens or downloads them from the link.
  for (const page of upload?.pages ?? []) body = body.replace(new RegExp(`^(- File: )${page.name.replace(/[.]/g, '\\.')}[ \t]*$`, 'm'), `$1[${page.name}](${page.url})`)
  const lines = [`Design round: ${round}`, '', body]
  if (extra.length > 0) lines.push('', ...extra)
  if (upload !== null) lines.push('', `Images: ${upload.folder}`)
  lines.push('', `Choose a draft with \`/factory:choose ${n} <draft>\`, or comment \`/choose <draft>\`. For new drafts, comment what to change. Then run \`/factory:run ${n}\`.`)
  return `${lines.join('\n')}\n`
}

export const withChoice = (text: string, draft: string): string => text.replace(/^(Design round: [0-9]+)[ \t]*$/m, `$1\nChosen: ${draft}`)

export const choiceFile = (jobDir: string, design: Design, draft: string): string =>
  `Draft: ${draft}\nFolder: ${designDirOf(jobDir, design.round)}\n\n${design.text}`
