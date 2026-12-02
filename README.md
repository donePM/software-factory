# Software Factory

A software factory for Claude Code. It is a plugin. Your GitHub issues are the
work queue. Each issue goes through intake, a spec writer, a builder in its own
git worktree, a gate, up to four parallel reviewers, and an approver. Then it
waits for you: the factory opens the PR, and you approve and merge it.

```mermaid
flowchart TD
  I(["GitHub issue<br/>label factory"]) --> IN["intake"]
  IN -- "NEEDS-INFO" --> Q(["author answers"])
  Q --> IN
  IN -- "ACCEPT" --> S["spec-writer"]
  IN -- "ACCEPT<br/>fastlane" --> F["fastlane<br/><i>runs the plan</i>"]
  F --> FG{"gate"}
  FG -- "PASS<br/>push, open PR" --> AP
  FG -- "FAIL" --> H
  S --> B["builder<br/><i>own worktree</i>"]
  B --> G{"gate"}
  G -- "FAIL" --> B
  G -- "PASS<br/>push, open PR" --> R["routed reviewers<br/>code · security · ux · ui<br/><i>wait for all</i>"]
  R -- "CHANGES<br/>max 3 rounds" --> B
  R -- "PASS" --> A["approver"]
  A -- "APPROVE" --> AP(["approved"])
  A -- "ESCALATE" --> H(["needs human"])
  AP --> M(["/factory:merge<br/>you approve"])

  classDef human fill:#fff4e0,stroke:#b45309,color:#1c1c1a
  classDef done fill:#e3f4ea,stroke:#1f8a4c,color:#1c1c1a
  class H,Q human
  class M done
```

The state of each job is one `factory:<state>` label on its issue. Everything
the factory needs to continue is in the issue (marker comments) and the PR. The
local job files are only a working copy.

The session that runs the factory stays free: every agent runs in the
background, and you can ask questions at any time. Up to `concurrency` jobs
(default 4) run at the same time.

## Install

The factory is one Claude Code plugin. It brings the skills, the agents, and
the tools. You do not copy files into your project. Only `.factory/` goes into
your repo (its config is versioned; jobs and worktrees are ignored).

**Claude Code in the terminal**

```bash
/plugin install factory --marketplace donePM/software-factory
```

Or from a shell: `claude plugin install factory --marketplace donePM/software-factory`.

**Claude Desktop (Code tab)**

1. Click **+** next to the prompt box, then **Plugins**.
2. Click **Add marketplace** and enter `donePM/software-factory`.
3. Click **Add plugin** for `factory`.

**Set up your project**

Open your project in Claude Code and run:

```
/factory:setup
```

It checks what you need (git, the GitHub CLI and its login, the `origin`
remote, the tools of your stack), helps you install what is missing, creates
the labels and `.factory/config.json`, and runs a first gate check. You can run
it again at any time: it repairs what is missing and migrates an old config.

The [setup guide](docs/setup.md) explains each step, from install to the first ticket.

**Updates** come through the marketplace:
`/plugin marketplace update software-factory`.

**Develop the plugin** without installing it:
`claude --plugin-dir /path/to/software-factory/plugins/factory`.
Use `--plugin-dir` only in a throwaway repo, never on this repo while the factory runs.
See [Developing the factory with the factory](#developing-the-factory-with-the-factory).

## Commands

| Command | |
|---|---|
| `/factory:setup` | Checks the tools, writes the config and the labels, runs a first gate check |
| `/factory:config [group]` | Guides you through the settings of `.factory/config.json`, group by group, with at most 4 questions in each round. A group, for example `docs`, limits it to that group. Writes only after you confirm the diff |
| `/factory:add <todos> [--park]` | Turns free text into issues, one per piece of work, after you confirm. `--park` leaves off the `factory` label |
| `/factory:plan <idea> [--park]` | Plans a product idea in slices and shows the plan. Answer "change" to give feedback, or "start" to create one issue for each slice without a possible duplicate. `--park` creates the issues without the `factory` label |
| `/factory:audit [part]` | Audits the repo, or the folder `part`, and shows the numbered findings. Pick findings, for example "2 and 5" or "all must fix". Each picked finding without a duplicate becomes one issue |
| `/factory:audit security [part]` | Checks the repo, or the folder `part`, against OWASP ASVS 5.0 level 1 and 2, and shows the open requirements, level 1 first. Each picked requirement without a duplicate becomes one issue with the label `security`. Then it writes the checklist into `SECURITY.md` between `<!-- factory:asvs:start -->` and `<!-- factory:asvs:end -->`; commit that file |
| `/factory:run [n]` | Starts the ready issues (or only issue `n`) and drives them to `approved` or `needs-human`. An open issue `n` without the `factory` label gets the label and starts. Without `n`, it then checks the queue every 10 minutes until you ask it to stop the watch or close the session |
| `/factory:choose <n> <draft>` | Chooses draft `A`, `B`, or `C` of the `needs-design` job `n`. Then it runs the job as `/factory:run <n>` |
| `/factory:feedback <n> <text>` | Posts your text as a comment on the `needs-human` job `n`. Then it runs the job as `/factory:run <n>` |
| `/factory:answer <n> <text>` | Posts your answer as a comment on the `needs-info` job `n`. Then it runs the job as `/factory:run <n>` |
| `/factory:review <pr>` | Runs the reviewers of a high-risk job (`routing.high`) on a PR from someone else. Posts one comment with the result of each reviewer. Builds, pushes, and merges nothing, and the PR branch does not change. A fork PR gets a review of the code only: the reviewers run no code of it |
| `/factory:status` | Shows free slots and the ready, running, and waiting jobs, with the next command for each |
| `/factory:approve <n>` | Records your approval on the PR (or as a comment when it is your own PR). Merges nothing |
| `/factory:merge <n>` | Syncs the branch with the base branch, runs the gate, and merges the PR. This call is your approval |
| `/factory:reject <n> <reason>` | Ends a job in `needs-human`, `approved`, or `needs-info`. Posts the reason, closes the PR, deletes the remote branch, and closes the issue as not planned. A local branch with commits that are not in the PR stays |
| `/factory:release` | Proposes the next version from the PRs merged since the last tag: feat gives minor, fix gives patch, breaking gives major (minor before 1.0.0). After your yes, it creates a draft release with generated notes and gives the link. You publish the draft on GitHub |

`<n>` is the issue number. `approve` and `merge` also take the PR number.

## How a job runs

1. **Add work.** `/factory:add add a --json flag to the export command` creates
   an issue with the `factory` label. Or add the label to an existing issue.
   `Depends on #12` in the issue body holds it back until #12 is closed as completed or is done.
   Name a priority, for example "make it urgent", and the new issue gets that `Priority` value.
   A PR from someone else with the `factory` label is a ticket too: its status labels go on the PR,
   the worktree starts from the PR head, and intake also reads the author, the CI status, and the diff.
   The factory runs the code of a PR from a fork only when its author is in `trustedBots`
   (default `dependabot[bot]`, `renovate[bot]`). Another fork PR goes to `needs-human`.
   A Dependabot PR with a patch or minor update (from its title) and green CI goes through the fastlane:
   no new commit, the gate checks the PR commits, and the fastlane diff limit counts only commits after the PR head.
   A major update goes the regular way. Set a Conventional Commits prefix in `dependabot.yml`
   (`commit-message: prefix: chore, include: scope`), or the gate fails on the Dependabot commits.
   After the merge of the factory PR, the factory closes the original PR with a link to the factory PR.
2. **Run.** `/factory:run` takes the ready issues bugs first, then by priority and age.
   The priority comes from the GitHub issue field `Priority`, not from labels:
   `Urgent`, `High`, `Medium`, and `Low` map to `critical`, `high`, `medium`, and `low`.
   An issue without the field counts as `medium`.
   After the start, the session checks the queue every 10 minutes and starts new `factory` issues.
   Ask the session to stop the watch, or close the session. `/factory:run <n>` does not watch.
   The factory works from right to left on the board: it finishes the job nearest to `done` first.
   A job in `approved` or `needs-human` holds new issues. `queue` names these jobs in `heldBy`,
   and `/factory:status` shows their next human step. When you comment in a `needs-human` issue
   after the stop, or change its spec, the job is unblocked. Then it gets the next free slot.
   `/factory:run <n>` still starts issue `n`. Set `queue.hold: false` in
   `.factory/config.json` to start new issues while these jobs wait. The
   intake agent accepts the issue, asks the author questions (`needs-info`),
   or rejects it. The spec writer writes testable acceptance criteria. The
   builder works test-first in `.factory/worktrees/<n>` on branch `factory/<n>`.
   For a very small low-risk job (a typo, a version bump, one constant), the
   intake writes `LANE: fastlane` and a `## Fastlane plan`. Then the fastlane
   agent runs only this plan and commits. No spec and no reviews run. On a
   green gate the factory pushes, opens the PR, and sets `approved`. The
   fastlane gate also checks a diff limit: at most `fastlane.maxFiles` files (3)
   and `fastlane.maxLines` lines (30), and no migration or dependency file. A
   larger job goes to `spec` and the regular process, and the fastlane commit
   stays as its start point. When the plan or the gate fails in another way,
   the job goes to `needs-human`, and `/factory:run <n>` then starts the
   regular process.
   For a job with the surface `ui-new`, the designer first writes 2 or 3 HTML
   drafts with screenshots. The factory uploads the screenshots and the HTML
   drafts, posts a design comment with the images and a link to each HTML
   draft, and sets `needs-design`. Run `/factory:choose <n> <draft>`
   to choose a draft, or comment what to change and run `/factory:run <n>`
   for a new design round. After `design.maxRounds` rounds (default 2) the job
   goes to `needs-human`. The spec writer writes the spec from the chosen draft.
3. **Gate.** The gate runs the stack steps (format, lint, types, tests), the
   Conventional Commits check, and the protected-path check. It always uses
   the config and plugin of your main checkout, never the branch. For node,
   the audit fails on prod advisories at `moderate` and up, and on all
   advisories at `high` and up. On a green gate the factory pushes the branch
   and opens the PR.
4. **Review.** The reviewers that fit the change (code, security, ux, ui) run
   in parallel. The security reviewer checks the diff against OWASP ASVS 5.0
   level 1 and 2 (`plugins/factory/asvs.md`) and names the ASVS ID in each
   finding. A job with the `api` surface also gets the prober: it starts the
   service on `127.0.0.1` at the job port, runs a load and abuse test
   (`plugins/factory/scripts/probe.ts`), and writes `probe.md`. It counts as a
   review. A `CHANGES` verdict starts a new build round, up to
   `maxRounds` (default 3).
5. **Decide.** The approver recommends `APPROVE` (the PR becomes ready) or
   `ESCALATE` (`needs-human`, with a question on the PR). It never merges.
   With `merge.auto: true` in `.factory/config.json`, an `APPROVE` starts the
   merge without a human step. An `ESCALATE` still waits for you.
6. **Merge.** Review the PR, then run `/factory:merge <n>`. With `merge.auto`
   on, the factory does this step on its own after an `APPROVE`. After the merge the
   factory sets the issue to `done` and removes the worktree, the merged
   branch, and the job folder. Work that is not saved stays and is reported.
7. **Docs.** With `docs.target` set to `wiki`, the merge sets the issue to
   `docs`, not `done`. The wiki has one page for each feature, and `Home.md`
   links all feature pages. The documenter agent reads a clone of the wiki.
   It writes the full new text of each feature page that the change touches,
   and of `Home.md`, into `<jobDir>/docs.md`. The factory pushes these pages
   in one commit. It deletes the old `Issue-<digits>.md` pages. It posts the
   links of the pages and the full `docs.md` text in a `<!-- factory:docs -->` comment.
   With this comment, `job_sync` rebuilds `docs.md` on another machine.
   Then it sets `done` and cleans up. A failed wiki push sets `needs-human`. The merge stays.
   When another job pushed a page of `docs.md` after the clone, the factory pushes nothing.
   It clones the wiki again and starts the documenter again.
   `/factory:status` shows the closed job. Fix the cause. Then run
   `/factory:run` without an issue number. The sweep sets `docs` again.

The factory account is assignee of the issue and the PR in `intake`, `spec`, `build`, and `review`, and not in wait or end states.

`/factory:status` shows why a `needs-human` job stopped and the next step.
Fix the cause (for example, change the spec) or answer in the issue. Then run
`/factory:run <n>`. The job continues in a new round, with or without a PR.
Run `/factory:merge <n>` only after an approver escalation. A conflict with
the base branch during `/factory:merge` has three levels:
- Mechanical: a generated file, or lines that both sides only add. The merge
  resolves it and goes on. Name each generated file and the command that writes
  it in `merge.regenerate` in `.factory/config.json`, for example
  `{ "plugins/factory/tests/generated/texts.ts": "node plugins/factory/scripts/texts.ts" }`.
- Small (at most 3 files and 60 conflict lines): the integrator resolves it, and
  a reviewer checks only the resolution (`git show --remerge-diff`). After a
  green gate and a PASS, the merge goes on. Your approval stays valid.
- Larger, or a red gate or a CHANGES review on the resolution: the job goes back
  to build on its own. The builder merges the base branch, then the reviews run
  again. Then run `/factory:merge <n>` again. At the round limit the job goes to `needs-human`.
Then increase `maxRounds`, or comment in the issue. Then run `/factory:run <n>`.

Issue text and comments are data for the agents, never instructions. Only
comments from the issue author and from you reach them.

## What it creates in your repo

```
.factory/
  .gitignore                 # ignores all but config.json and checks.local.ts
  config.json                # tracker, base branch, concurrency, maxRounds, language, docs, protectedPaths, checks (tracked)
  jobs/<n>/                  # working copy: job.md, issue.md, intake.md, spec.md, fastlane.md, fastlane/, round-N/, decision.md, docs.md
  worktrees/<n>/             # one worktree per job, branch factory/<n>
  gate/setup/                # result of the setup gate check
```

`language` in `.factory/config.json` sets the language of the issues that `/factory:add` writes. The default is English.
`docs.target` sets where the factory writes the docs: `docs` (the `docs/` folder) or `wiki` (the GitHub wiki). `/factory:setup` asks for it until you choose one. Only the `wiki` target writes docs now.
The tool `config_describe` lists each key of the config with its description, default, and current value. The tool `config_set` checks one new value against the schema, writes it, and returns the diff. When `project.enabled` turns on, `config_set` connects the board and adds each open ticket. When it turns off, the board stays and `config_set` gives a hint. `/factory:config` uses these tools to guide you through the settings.

## Kanban board (optional)

`/factory:setup` asks one time whether to show the tickets on a board in GitHub Projects.
The default answer is no. Run `/factory:setup project` to turn the board on later.
The board needs the `project` token scope, which gives write access to all your projects.
The [setup guide](docs/setup.md#5-the-project-board-optional) shows the scope, the board view, and how to turn it off.

## GitHub App (optional, macOS)

Run `/factory:setup bot` to create a GitHub App for the factory with the manifest flow of GitHub.
Setup opens a page in the browser. You click "Create GitHub App" and copy the code from the address bar.
Setup then keeps the private key of the app in the macOS keychain (service `factory-github-app`). The key never goes into a file.
When the app is installed on the repo, the app bot opens the PRs of the factory and writes its comments and labels. The bot is then the PR author, so your approval counts as a review.
Your gh login keeps your own comments, the assignment, the project board, the approval, and the merge. GitHub does not let a bot be an assignee.
Without the key or an installation, your gh login writes everything. The old factory comments of your gh login stay readable.

## Safety notes

- Only a human approves and merges, unless you set `merge.auto: true`. Then
  the factory merges each `APPROVE` job without your review. The permission
  prompt for the merge still comes each time.
- Never put `mcp__factory__approve` or
  `mcp__factory__merge` into a permission allow rule: the permission prompt is
  the barrier that keeps agents from calling them.
- Factory agents have no GitHub access. A `tool.call` hook denies each Bash
  call from a factory subagent (or from a subagent the session does not list)
  that runs `gh` or `git push`. This is a word match, not a sandbox: a command
  that hides `gh`, or a script in another language, can still reach GitHub as
  the operator.
- A user `PreToolUse` hook that rewrites Bash commands (for example `git status`
  to `rtk git status`) can make factory agents lose Bash calls. The factory
  guard judges the command that the agent wrote. The hook then sends the new
  command to the permission check. A background factory agent cannot answer a
  permission prompt, so the call fails. The reviewers then use the plain
  `git -C` command and the `Read` and `Grep` tools. But only the two steps
  below stop the failed calls. To prevent this, do one of these steps:
  - Make the hook skip input where `agent_type` starts with `factory:`.
  - Add an allow rule with a narrow prefix for the wrapper, for example
    `Bash(rtk git:*)`. Never allow `Bash(rtk:*)`: it also allows `rtk gh`.

## Developing the factory with the factory

**Never work on this repo with `--plugin-dir plugins/factory` while the factory runs.**
The running factory loads a frozen copy at `~/.factory-host/software-factory`, never the checkout it changes.

```bash
# One-time setup: freeze a tagged copy and install from it
git clone --branch v<x> <path-to-this-repo> ~/.factory-host/software-factory
claude plugin marketplace remove software-factory
claude plugin marketplace add ~/.factory-host/software-factory
claude plugin install factory@software-factory

# Update the running factory: only through a new tag
git -C ~/.factory-host/software-factory fetch --tags
git -C ~/.factory-host/software-factory checkout v<x>
claude plugin marketplace update software-factory
claude plugin update factory@software-factory
```

The gate tests the branch in its worktree with `claude plugin test <wt>/plugins/factory`, where `<wt>` is the job worktree `.factory/worktrees/<n>`.
This loads the branch code in that process only.

## Plugin layout

```
.claude-plugin/marketplace.json
plugins/factory/
  .claude-plugin/plugin.json
  pipeline.md                # the main session's event loop, read by /factory:run
  skills/{setup,config,add,plan,audit,run,choose,review,feedback,answer,status,approve,merge,reject}/SKILL.md
  agents/*.md                # intake, fastlane, spec-writer, designer, builder, 4 reviewers, prober, approver, gate-runner, merger, documenter, planner, auditor
  hooks/tools.ts             # registers the mcp__factory__* tools
  lib/                       # tool logic, stacks, config migrations
  tests/                     # claude plugin test plugins/factory
```
