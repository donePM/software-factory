import type { Ctx } from '../types.ts'

export type StepName = 'install' | 'format' | 'lint' | 'typecheck' | 'build' | 'test' | 'audit' | 'start'

export type Detection = {
  stack: string
  path: string
  variant: string
  versions: Record<string, string>
  tools: string[]
  after?: string[]
  // The package a server starts with (go: './cmd/api'), the Xcode container of an app (swift: 'App.xcworkspace'), or the solution or project file (dotnet: 'Shop.sln'). Absent when a stack has none.
  entry?: string
  // The Xcode scheme an app builds and tests (swift). Absent for other stacks.
  scheme?: string
  // The web project that dotnet run starts, relative to the detection path (dotnet). Absent for other stacks.
  project?: string
}

export type Step = {
  name: StepName
  argv: string[]
  // Relative to the repo ('.' or the detection path). resolveSteps turns it into an absolute path.
  cwd: string
  source: 'config' | 'runner' | 'script' | 'default'
  stack: string
}

export type ToolReq = { cmd: string; versionArgs: string[]; fix: string }

// Reads runner and script files (Makefile, package.json). The gate passes a reader on the base state, never on the branch.
export type ReadFile = (rel: string) => Promise<string | null>

export interface Stack {
  id: string
  detect(ctx: Ctx, repo: string, files: string[]): Promise<Detection[]>
  requires(d: Detection): ToolReq[]
  // Why the detection cannot run on this machine (swift app without full Xcode), or null. The gate skips its steps, not red.
  runnable?(ctx: Ctx, d: Detection): Promise<string | null>
  steps(ctx: Ctx, read: ReadFile, d: Detection): Promise<Step[]>
}
