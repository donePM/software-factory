import type { Label } from './labels.ts'
import type { MarkerName } from './markers.ts'
import type { TransitionOpts } from './transitions.ts'
import type { Comment, Pr, PrInfo, PrState, State, Ticket } from './types.ts'

export type StandardCheck = { key: string; actual: string; expected: string; ok: boolean; fix: string }

export interface Tracker {
  repo: string
  login(): Promise<string>
  backlog(): Promise<Ticket[]>
  get(n: number): Promise<Ticket>
  // Returns the state before the change. A test fake may return nothing.
  setState(n: number, to: State, opts?: TransitionOpts): Promise<State | null | void>
  addLabel(n: number, label: string): Promise<void>
  // Adds or removes only the factory login. n is an issue or a PR number.
  assign(n: number, on: boolean): Promise<void>
  upsertComment(n: number, name: MarkerName, body: string): Promise<Comment>
  comment(n: number, body: string): Promise<void>
  close(n: number, reason: 'done' | 'rejected'): Promise<void>
  createIssue(title: string, body: string, labels: string[]): Promise<number>
  // Sets the issue field "Priority" to the option name.
  setPriority(n: number, name: string): Promise<void>
  // The issues in the done state that closed at or after since.
  doneSince(since: Date): Promise<{ number: number; title: string }[]>
  searchIssues(query: string): Promise<{ number: number; title: string; labels: string[] }[]>
  findPr(branch: string): Promise<PrState | null>
  // The merged PRs among the last closed ones. The newest first.
  mergedPrs(): Promise<PrState[]>
  openPr(branch: string, base: string, title: string, body: string, labels: string[]): Promise<Pr>
  prState(pr: number): Promise<PrState>
  // The author, the fork, the CI status, and the diff of a PR that is a ticket.
  prInfo(pr: number): Promise<PrInfo>
  // Ends the draft of an old draft PR. New PRs open as normal PRs.
  prReady(pr: number): Promise<void>
  // True when a review approves the commit sha.
  prApproved(pr: number, sha: string): Promise<boolean>
  prComment(pr: number, body: string): Promise<void>
  closePr(pr: number): Promise<void>
  // A branch that does not exist on GitHub is not an error.
  deleteBranch(branch: string): Promise<void>
  approvePr(pr: number, body: string): Promise<void>
  // sha: GitHub refuses the merge when the PR head is not this commit.
  merge(pr: number, subject: string, sha: string): Promise<void>
  ensureLabels(labels: Label[]): Promise<void>
  applyStandard(apply: boolean, base: string): Promise<StandardCheck[]>
}
