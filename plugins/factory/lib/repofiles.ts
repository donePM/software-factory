import { CC_ERE } from './conventional.ts'
import { FactoryError } from './exec.ts'
import type { Ctx } from './types.ts'

// One common project file of the repo standard. Setup creates it only when it is missing.
export type RepoFile = { path: string; content: string; created: boolean }
export type RepoFilePlan = { files: RepoFile[]; askLicense: boolean }

// GitHub gitignore template names of the stacks. A stack without an entry adds no template.
const GITIGNORE_TEMPLATES: Record<string, string> = { node: 'Node' }

const GITIGNORE_BASE = `# OS and editor
.DS_Store
Thumbs.db
.idea/
.vscode/
*.swp

# Secrets
.env*
!.env.example
`

const EDITORCONFIG = `root = true

[*]
charset = utf-8
end_of_line = lf
insert_final_newline = true
trim_trailing_whitespace = true
indent_style = space
indent_size = 2

[*.md]
trim_trailing_whitespace = false

[Makefile]
indent_style = tab
`

const CHANGELOG = `# Changelog

All notable changes to this project are in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]
`

const PR_TEMPLATE = `## Summary

What changes and why.

## Test

How you tested the change.

Closes #
`

// Release note categories from the type labels that the factory sets on each PR.
const RELEASE = `changelog:
  exclude:
    labels:
      - skip-changelog
  categories:
    - title: Breaking Changes
      labels:
        - type:breaking
    - title: Features
      labels:
        - type:feat
    - title: Bug Fixes
      labels:
        - type:fix
    - title: Documentation
      labels:
        - type:docs
    - title: Dependencies
      labels:
        - dependencies
    - title: Other Changes
      labels:
        - "*"
`

// Dependabot ecosystems of the stacks. A stack without an entry adds no ecosystem.
const DEPENDABOT_ECOSYSTEMS: Record<string, string> = { node: 'npm' }

function dependabot(stacks: { id: string; path: string }[]): string {
  const entry = (ecosystem: string, directory: string) => `  - package-ecosystem: ${ecosystem}
    directory: ${directory}
    schedule:
      interval: weekly
    groups:
      ${ecosystem}:
        patterns:
          - "*"
    commit-message:
      prefix: chore(deps)
`
  const dir = (path: string) => (path === '.' || path === '' ? '/' : `/${path.replace(/^\.?\/+/, '')}`)
  const seen = new Set<string>()
  const entries = [entry('github-actions', '/')]
  for (const s of stacks) {
    const ecosystem = DEPENDABOT_ECOSYSTEMS[s.id]
    const key = `${ecosystem}:${dir(s.path)}`
    if (ecosystem === undefined || seen.has(key)) continue
    seen.add(key)
    entries.push(entry(ecosystem, dir(s.path)))
  }
  return `version: 2\nupdates:\n${entries.join('')}`
}

// Checks the PR title and commits with the gate pattern, and sets the type label. Bash and gh only, no foreign action.
// The label job runs on pull_request_target for fork PRs too: it reads the title from the event and never checks out PR code.
function conventional(base: string): string {
  return `name: conventional

on:
  pull_request:
    types: [opened, edited, synchronize, reopened]
  pull_request_target:
    types: [opened, edited, reopened]
  push:
    branches: [${base}]

permissions:
  contents: read

jobs:
  check:
    if: github.event_name != 'pull_request_target'
    runs-on: ubuntu-latest
    steps:
      - name: Check the PR title and the commits
        env:
          GH_TOKEN: \${{ github.token }}
          REPO: \${{ github.repository }}
          PR: \${{ github.event.pull_request.number }}
          TITLE: \${{ github.event.pull_request.title }}
        run: |
          re='${CC_ERE}'
          bad=0
          report() { echo "- \\\`$1\\\`: $2" >> "$GITHUB_STEP_SUMMARY"; bad=1; }
          echo "## Conventional Commits" >> "$GITHUB_STEP_SUMMARY"
          if [ "$GITHUB_EVENT_NAME" = pull_request ]; then
            [[ $TITLE =~ $re ]] || report "$TITLE" "the PR title is not type(scope)!: description"
            subjects=$(gh api --paginate "repos/$REPO/pulls/$PR/commits" --jq '.[] | select((.parents | length) == 1) | .commit.message | split("\\n")[0]')
          else
            subjects=$(jq -r '.commits[] | select(.distinct) | .message | split("\\n")[0]' "$GITHUB_EVENT_PATH")
          fi
          while IFS= read -r s; do
            [ -z "$s" ] || [[ $s =~ $re ]] || report "$s" "the commit message is not type(scope)!: description"
          done <<< "$subjects"
          [ "$bad" = 0 ] && echo "All titles and commits follow Conventional Commits 1.0.0." >> "$GITHUB_STEP_SUMMARY"
          # A push cannot be undone here: it only reports.
          [ "$GITHUB_EVENT_NAME" = push ] || exit "$bad"

  label:
    if: github.event_name == 'pull_request_target'
    runs-on: ubuntu-latest
    permissions:
      pull-requests: write
      issues: write
    steps:
      - name: Set the type label from the PR title
        env:
          GH_TOKEN: \${{ github.token }}
          REPO: \${{ github.repository }}
          PR: \${{ github.event.pull_request.number }}
          TITLE: \${{ github.event.pull_request.title }}
        run: |
          re='${CC_ERE}'
          want=()
          if [[ $TITLE =~ $re ]]; then
            want+=("type:\${BASH_REMATCH[1]}")
            [ "\${BASH_REMATCH[3]}" = '!' ] && want+=("type:breaking")
          fi
          have=$(jq -r '.pull_request.labels[].name | select(startswith("type:"))' "$GITHUB_EVENT_PATH")
          for l in $have; do
            [[ " \${want[*]} " == *" $l "* ]] || gh api -X DELETE "repos/$REPO/issues/$PR/labels/$l" > /dev/null
          done
          for l in "\${want[@]}"; do
            grep -qxF "$l" <<< "$have" || gh api -X POST "repos/$REPO/issues/$PR/labels" -f "labels[]=$l" > /dev/null
          done
`
}

async function ghJson(ctx: Ctx, path: string): Promise<Record<string, unknown> | undefined> {
  const r = await ctx.run(['gh', 'api', path])
  if (r.exitCode !== 0) return undefined
  try {
    const v: unknown = JSON.parse(r.stdout)
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

function readme(repo: string, description: string, stacks: string[], license: boolean): string {
  const url = `https://github.com/${repo}`
  const name = repo.split('/')[1] ?? repo
  const badges = [
    `[![Tests](${url}/actions/workflows/tests.yml/badge.svg)](${url}/actions/workflows/tests.yml)`,
    `[![Release](https://img.shields.io/github/v/release/${repo})](${url}/releases/latest)`,
    '[![Changelog](https://img.shields.io/badge/changelog-Keep%20a%20Changelog-blue)](CHANGELOG.md)',
    ...(license ? [`[![License](https://img.shields.io/github/license/${repo})](LICENSE)`] : []),
  ]
  // shortcut: names the stacks only. Add the stack commands when the stacks expose them without a gate run.
  const dev = stacks.length > 0 ? `Stacks: ${stacks.join(', ')}.` : 'TODO: the commands to build and test.'
  return `# ${name}

${badges.join('\n')}

${description}

## What it does

TODO

## Installation

TODO

## Usage

TODO

## Development

${dev}

## License

${license ? 'See [LICENSE](LICENSE).' : 'No license yet.'}
`
}

function security(repo: string): string {
  return `# Security policy

## Report a vulnerability

Do not open a public issue for a vulnerability.
Report it privately: https://github.com/${repo}/security/advisories/new
`
}

async function gitignore(ctx: Ctx, stacks: string[]): Promise<string> {
  const parts = [GITIGNORE_BASE]
  for (const name of new Set(stacks.map(s => GITIGNORE_TEMPLATES[s]).filter(n => n !== undefined))) {
    const source = (await ghJson(ctx, `gitignore/templates/${name}`))?.source
    if (typeof source === 'string') parts.push(`# ${name}\n${source.trimEnd()}\n`)
  }
  return parts.join('\n')
}

async function licenseText(ctx: Ctx, repo: string, key: string): Promise<string> {
  const fix = 'Use an SPDX key from https://choosealicense.com, for example mit, or none.'
  if (!/^[a-z0-9][a-z0-9.-]*$/i.test(key)) throw new FactoryError('bad-input', `license "${key}" is not a license key`, fix)
  const body = (await ghJson(ctx, `licenses/${key.toLowerCase()}`))?.body
  if (typeof body !== 'string') throw new FactoryError('bad-input', `GitHub has no license "${key}"`, fix)
  return body.replaceAll('[year]', String(ctx.now().getUTCFullYear())).replaceAll('[fullname]', repo.split('/')[0] ?? repo)
}

// The missing common files with their content. Existing files never appear. license: an SPDX key, or none for no LICENSE. base: the branch that conventional.yml checks on push.
export async function planRepoFiles(ctx: Ctx, repo: string, stacks: { id: string; path: string }[], license?: string, base = 'main'): Promise<RepoFilePlan> {
  const ids = stacks.map(s => s.id)
  const missing = async (p: string) => !(await ctx.fs.exists(`${ctx.root}/${p}`))
  const wantLicense = license !== undefined && license !== 'none'
  const hasLicense = !(await missing('LICENSE'))
  const files: RepoFile[] = []
  const add = (path: string, content: string) => files.push({ path, content, created: false })
  if (await missing('README.md')) {
    const description = (await ghJson(ctx, `repos/${repo}`))?.description
    const line = typeof description === 'string' && description !== '' ? description : 'TODO: one sentence on what this project does.'
    add('README.md', readme(repo, line, ids, hasLicense || wantLicense))
  }
  if (await missing('CHANGELOG.md')) add('CHANGELOG.md', CHANGELOG)
  if (await missing('.gitignore')) add('.gitignore', await gitignore(ctx, ids))
  if (await missing('.editorconfig')) add('.editorconfig', EDITORCONFIG)
  if (await missing('SECURITY.md')) add('SECURITY.md', security(repo))
  if (!hasLicense && wantLicense) add('LICENSE', await licenseText(ctx, repo, license))
  if (await missing('.github/pull_request_template.md')) add('.github/pull_request_template.md', PR_TEMPLATE)
  if (await missing('.github/release.yml')) add('.github/release.yml', RELEASE)
  if (await missing('.github/dependabot.yml')) add('.github/dependabot.yml', dependabot(stacks))
  if (await missing('.github/workflows/conventional.yml')) add('.github/workflows/conventional.yml', conventional(base))
  return { files, askLicense: !hasLicense && license === undefined }
}

// Writes the planned files. A file that appeared since the plan stays unchanged.
export async function writeRepoFiles(ctx: Ctx, files: RepoFile[]): Promise<RepoFile[]> {
  const out: RepoFile[] = []
  for (const f of files) {
    const path = `${ctx.root}/${f.path}`
    if (await ctx.fs.exists(path)) continue
    await ctx.fs.write(path, f.content)
    out.push({ ...f, created: true })
  }
  return out
}
