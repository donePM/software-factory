import type { Comment } from './types.ts'

export type MarkerName = 'intake' | 'spec' | 'fastlane' | 'decision' | 'approval' | 'docs' | 'design' | 'review' | `round-${number}`

export const MARKER_LINE = /^<!--\s*factory:[^>]*-->\s*$/

export const marker = (name: MarkerName): string => `<!-- factory:${name} -->`

export const withMarker = (name: MarkerName, body: string): string => `${marker(name)}\n${body}`

export const ROUND_MARKER = /^<!-- factory:round-([1-9][0-9]*) -->\s*$/

export const firstLine = (body: string): string => body.split(/\r\n|\r|\n/, 1)[0] ?? ''

export const isMarkerComment = (c: Comment): boolean => MARKER_LINE.test(firstLine(c.body))

// bot: the login of the factory writes (the app bot, or the gh login without the app). operator: the gh login of the human.
// A string stands for both: the factory without the app.
export type Logins = { bot: string; operator: string }
export const loginsOf = (who: string | Logins): Logins => typeof who === 'string' ? { bot: who, operator: who } : who

// The bot writes the marker and stop comments. The old ones of the operator stay readable.
export const byFactory = (c: Comment, who: string | Logins): boolean => {
  const w = loginsOf(who)
  return c.author === w.bot || c.author === w.operator
}

// The newest one: after the switch to the app bot, the comment of the bot replaces the old one of the operator.
export const findMarked = (comments: Comment[], name: MarkerName, who: string | Logins): Comment | undefined =>
  comments.filter((c) => byFactory(c, who) && firstLine(c.body) === marker(name)).at(-1)

export const stripMarker = (body: string): string =>
  MARKER_LINE.test(firstLine(body)) ? body.split(/\r\n|\r|\n/).slice(1).join('\n') : body
