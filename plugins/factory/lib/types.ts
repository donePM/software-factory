import type { StepName } from './stacks/types.ts'

export type { StepName }
export type State =
  | 'intake' | 'needs-info' | 'fastlane' | 'spec' | 'needs-design' | 'build'
  | 'review' | 'needs-human' | 'approved' | 'docs' | 'done' | 'rejected'
export type Model = 'haiku' | 'sonnet' | 'opus' | 'fable'
export type Reviewer = 'code' | 'security' | 'ux' | 'ui' | 'probe'

export type RunOpts = { cwd?: string; stdin?: string; timeoutMs?: number; env?: Record<string, string> }
export type RunResult = { exitCode: number; stdout: string; stderr: string }
export type Run = (argv: readonly string[], opts?: RunOpts) => Promise<RunResult>
export type Lock = { dir: string; owner: string }
export type Fs = {
  read(p: string): Promise<string>
  write(p: string, text: string): Promise<void>
  // One write call that adds the text at the end of the file (O_APPEND). It creates the file and its folders.
  // With lock: takes the lock folder for the write and frees it after. False when another process has the lock.
  append(p: string, text: string, lock?: Lock): Promise<boolean>
  // Creates the lock folder with an owner file "<pid> <owner>". False when the folder exists.
  lock(dir: string, owner: string): Promise<boolean>
  unlock(dir: string): Promise<void>
  // Replaces `to` with `from` in one step.
  rename(from: string, to: string): Promise<void>
  exists(p: string): Promise<boolean>
  list(p: string): Promise<string[]>
}
export type Ctx = { run: Run; fs: Fs; root: string; now: () => Date; sleep: (ms: number) => Promise<void>; status?: (text: string | undefined) => void; notify?: (text: string) => Promise<void>; appRun?: (repo: string) => Run; appLogin?: (repo: string) => Promise<string | undefined>; writer?: 'bot' }

export type Comment = { id: number; author: string; body: string; createdAt: string; updatedAt: string }
export type Ticket = {
  kind: 'issue' | 'pr'
  number: number
  title: string
  body: string
  author: string
  labels: string[]
  state: 'open' | 'closed'
  createdAt: string
  url: string
  comments: Comment[]
  priority?: string
  stateReason?: string
}
export type Pr = { number: number; url: string }
// A PR from someone else that is a ticket. fork: the head branch is not in this repo.
export type PrInfo = { author: string; fork: boolean; headRef: string; headSha: string; ci: 'success' | 'failure' | 'pending' | 'none'; diff: string }
export type PrState = {
  number: number
  state: 'OPEN' | 'CLOSED' | 'MERGED'
  isDraft: boolean
  title: string
  body: string
  author: string
  headRefName: string
  headRefOid: string
  mergeCommit: string | null
}
