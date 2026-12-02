import { CC_ERE } from './conventional.ts'
import { FactoryError } from './exec.ts'
import type { Step } from './stacks/types.ts'
import type { Ctx } from './types.ts'

// One common project file of the repo standard. Setup creates it only when it is missing.
export type RepoFile = { path: string; content: string; created: boolean }
// A file that setup cannot plan now, with the reason and the fix.
export type SkippedFile = { path: string; detail: string; fix: string }
export type RepoFilePlan = { files: RepoFile[]; askLicense: boolean; skipped: SkippedFile[] }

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

// After a release that a person published, adds its notes to CHANGELOG.md on changelog/<tag> through the Contents API
// (GitHub signs the commit), opens a PR with skip-changelog and merges it. A failed PR or merge only reports in the summary.
// A release made with GITHUB_TOKEN starts no workflow, so no workflow publishes a release.
function updateChangelog(base: string): string {
  return `name: update-changelog

on:
  release:
    types: [published]

permissions:
  contents: write
  pull-requests: write

jobs:
  changelog:
    runs-on: ubuntu-latest
    steps:
      - name: Add the release notes to CHANGELOG.md and open a PR
        env:
          GH_TOKEN: \${{ github.token }}
          REPO: \${{ github.repository }}
          TAG: \${{ github.event.release.tag_name }}
          BASE: ${base}
        run: |
          set -uo pipefail
          say() { echo "$1" >> "$GITHUB_STEP_SUMMARY"; }
          url="https://github.com/$REPO"
          title="docs(changelog): update CHANGELOG for $TAG"
          branch="changelog/$TAG"
          gh api "repos/$REPO/contents/CHANGELOG.md?ref=$BASE" > file.json || { say "No CHANGELOG.md on $BASE: nothing to update."; exit 0; }
          jq -r .content file.json | base64 -d > CHANGELOG.md
          if grep -qF "## [$TAG]" CHANGELOG.md; then say "CHANGELOG.md already has $TAG."; exit 0; fi
          grep -qxF '## [Unreleased]' CHANGELOG.md || { say "CHANGELOG.md has no '## [Unreleased]' line. Add it, then add $TAG by hand."; exit 1; }
          gh release view "$TAG" --repo "$REPO" --json body,publishedAt > release.json || exit 1
          date=$(jq -r '.publishedAt[0:10]' release.json)
          # The notes go one heading level down, under the version heading.
          jq -r '.body // ""' release.json | sed -E 's/^(#+) /#\\1 /' > notes.md
          prev=$(grep -oE '^## \\[[^]]+\\]' CHANGELOG.md | sed -E 's/^## \\[(.*)\\]$/\\1/' | grep -vxF Unreleased | head -n 1 || true)
          if [ -n "$prev" ]; then link="[$TAG]: $url/compare/$prev...$TAG"; else link="[$TAG]: $url/releases/tag/$TAG"; fi
          awk -v head="## [$TAG] - $date" -v unrel="[Unreleased]: $url/compare/$TAG...HEAD" -v link="$link" '
            $0 == "## [Unreleased]" && !done { print; print ""; print head; print ""; while ((getline l < "notes.md") > 0) print l; done = 1; next }
            /^\\[Unreleased\\]: / { print unrel; print link; linked = 1; next }
            { print }
            END { if (!linked) { print ""; print unrel; print link } }
          ' CHANGELOG.md > next.md
          sha=$(gh api "repos/$REPO/git/ref/heads/$BASE" --jq .object.sha) || exit 1
          gh api -X POST "repos/$REPO/git/refs" -f "ref=refs/heads/$branch" -f "sha=$sha" > /dev/null || exit 1
          gh api -X PUT "repos/$REPO/contents/CHANGELOG.md" -f "message=$title" -f "content=$(base64 -w0 next.md)" \\
            -f "sha=$(jq -r .sha file.json)" -f "branch=$branch" > /dev/null || exit 1
          pr=$(gh pr create --repo "$REPO" --base "$BASE" --head "$branch" --title "$title" --label skip-changelog \\
            --body "Adds the release notes of $TAG to CHANGELOG.md.") \\
            || { say "Cannot open the PR. Open it by hand: $url/compare/$BASE...$branch"; exit 1; }
          if gh pr merge "$pr" --merge --subject "$title (#\${pr##*/})"; then
            gh api -X DELETE "repos/$REPO/git/refs/heads/$branch" > /dev/null || true
            say "CHANGELOG.md has $TAG: $pr"
          else
            say "Cannot merge the PR. Merge it by hand: $pr"
            exit 1
          fi
`
}

// The action at the commit of its latest release, with the version as a comment. Dependabot keeps the pin current.
async function pin(ctx: Ctx, action: string): Promise<string> {
  const tag = (await ghJson(ctx, `repos/${action}/releases/latest`))?.tag_name
  const sha = typeof tag === 'string' ? (await ghJson(ctx, `repos/${action}/commits/${tag}`))?.sha : undefined
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new FactoryError('pin-failed', `cannot pin ${action} to the commit of its latest release`, 'Check the gh login and the network. Then run setup again.')
  }
  return `${action}@${sha} # ${tag}`
}

const shell = (argv: string[]): string =>
  argv[0] === 'sh' && argv[1] === '-c' && argv.length === 3 ? argv[2]! : argv.map(a => (/^[\w./@+=:-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`)).join(' ')

const NODE_TOOLS = ['node', 'npm', 'npx', 'pnpm', 'yarn', 'vp', 'claude', 'tsc']
const GLOBAL_TOOLS: Record<string, string> = { vp: 'vite-plus', claude: '@anthropic-ai/claude-code', tsc: 'typescript' }

// Runs the gate steps of the stacks on push to the base branch and on PRs. The tools come from the command words of the steps.
// versions: the detected tool versions, such as php from .php-version or composer.json.
// shortcut: Node and PHP tools only. Add a setup action for each new stack.
async function tests(ctx: Ctx, base: string, steps: Step[], versions: Record<string, string>): Promise<string> {
  const ci = steps.filter(s => s.name !== 'start')
  const uses = (t: string) => ci.some(s => new RegExp(`(^|[\\s;&|(])${t}(\\s|$)`).test(shell(s.argv)))
  const tools = new Set([...NODE_TOOLS, 'bun'].filter(uses))
  const setup: string[] = [`      - uses: ${await pin(ctx, 'actions/checkout')}\n`]
  if ([...tools].some(t => NODE_TOOLS.includes(t))) {
    const dirs = [...new Set(ci.filter(s => s.stack === 'node').map(s => s.cwd.replace(/^\.\/?/, '')))]
    let version = '          node-version: lts/*\n'
    for (const f of dirs.flatMap(d => ['.nvmrc', '.node-version'].map(n => (d === '' ? n : `${d}/${n}`)))) {
      if (await ctx.fs.exists(`${ctx.root}/${f}`)) {
        version = `          node-version-file: ${f}\n`
        break
      }
    }
    setup.push(`      - uses: ${await pin(ctx, 'actions/setup-node')}\n        with:\n${version}`)
  }
  if (tools.has('pnpm') || tools.has('yarn')) setup.push('      - run: corepack enable\n')
  if (tools.has('bun')) setup.push(`      - uses: ${await pin(ctx, 'oven-sh/setup-bun')}\n`)
  if (uses('php') || uses('composer')) {
    // setup-php takes major.minor; a composer constraint such as ^8.2 gives its lowest version.
    const php = /\d+\.\d+/.exec(versions.php ?? '')?.[0] ?? 'latest'
    setup.push(`      - uses: ${await pin(ctx, 'shivammathur/setup-php')}\n        with:\n          php-version: '${php}'\n`)
  }
  const globals = Object.keys(GLOBAL_TOOLS).filter(t => tools.has(t)).map(t => GLOBAL_TOOLS[t]!)
  if (globals.length > 0) setup.push(`      - run: npm install -g ${globals.join(' ')}\n`)
  const run = ci.map(s => {
    const dir = s.cwd === '.' ? '' : `        working-directory: ${s.cwd}\n`
    return `      - name: ${s.name} (${s.stack})\n${dir}        run: |\n          ${shell(s.argv)}\n`
  })
  return `name: tests

on:
  pull_request:
  push:
    branches: [${base}]

permissions:
  contents: read

concurrency:
  group: tests-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  tests:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
${setup.join('')}${run.join('')}`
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

// The missing common files with their content. Existing files never appear. license: an SPDX key, or none for no LICENSE.
// base: the branch that the workflows check on push. steps: the gate steps with a cwd relative to the repo; without steps there is no tests.yml.
// versions: the detected tool versions for the setup actions of tests.yml.
export async function planRepoFiles(ctx: Ctx, repo: string, stacks: { id: string; path: string }[], license?: string, base = 'main', steps: Step[] = [], versions: Record<string, string> = {}): Promise<RepoFilePlan> {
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
  if (await missing('.github/workflows/update-changelog.yml')) add('.github/workflows/update-changelog.yml', updateChangelog(base))
  const skipped: SkippedFile[] = []
  if (steps.length > 0 && (await missing('.github/workflows/tests.yml'))) {
    // A failed pin lookup skips only tests.yml, so the rest of setup still runs.
    try {
      add('.github/workflows/tests.yml', await tests(ctx, base, steps, versions))
    } catch (e) {
      if (!(e instanceof FactoryError) || e.code !== 'pin-failed') throw e
      skipped.push({ path: '.github/workflows/tests.yml', detail: e.message, fix: e.fix ?? 'Run setup again.' })
    }
  }
  return { files, askLicense: !hasLicense && license === undefined, skipped }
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
