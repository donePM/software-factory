---
name: setup
description: Set up the factory in this repo. Checks the tools, creates the config and labels, and runs a first gate check.
disable-model-invocation: true
---
Plugin root: `${CLAUDE_PLUGIN_ROOT}`

You guide the user through setup. Use plain words. The user may not be a developer.
Follow `${CLAUDE_PLUGIN_ROOT}/ste.md` for all text to the user.

When the user typed `/factory:setup bot`, do only these steps:
1. Call the tool `mcp__factory__app_create` with no `code`. It opens a page in the browser.
2. Tell the user to click "Create GitHub App" in the browser. GitHub then opens the repo page. Ask the user to paste the URL from the address bar.
3. Call `mcp__factory__app_create` with `code` set to the pasted text.
4. Tell the user that the private key is in the macOS keychain and never in a file. Show the `url` of the app. Tell the user to open the `installUrl` and install the app on this repo.
5. On an error, show its message and its `fix`. Stop.

1. Call the tool `mcp__factory__setup` with `apply: false`. This writes nothing.
2. Read the `checks`. For each check with `ok: false`, explain the problem in one or two simple sentences. Then give its `fix`.
   - Run an install command only after the user agrees.
   - A command that starts with `!` is for the user to type. Tell them to type it in this session.
   - After a fix, call `mcp__factory__doctor` again.
3. When all checks are green, show the user:
   - The `config` preview: tracker URL, base branch, concurrency.
   - The detected stacks. The list can be empty for now.
   - Each `standard` entry with `ok: false`. These are repo settings that differ from the factory standard.
   - `enableWiki: true` as a repo change: setup turns on the GitHub wiki of the repo.
   - Each entry of `files`: a missing project file that setup will create. Show its `path` and its `content` as a diff of a new file (each line with `+`). Setup never changes a file that exists.
   - Each entry of `skipped`: a file that setup cannot create now. Show its `path`, its `detail`, and its `fix` as a gap. The rest of setup still runs.
   - Each entry of `analysis.missing`: a stack without strict static analysis. Setup opens one ticket `chore: introduce static analysis` for them.
4. Ask with `AskUserQuestion`. Put the recommended answer first and add "(recommended)" to it. Ask whether to apply the setup. Ask about concurrency only if the user wants to change it. The default is 4.
   - When the preview has `askProject: true` and the user did not type `/factory:setup project`, also ask about the board.
     The question: "Show the factory tickets on a Kanban board in GitHub Projects? The board needs the `project` token scope. This scope gives write access to all your GitHub projects, not only this one."
     The answers: "No (recommended)" first, then "Yes".
   - When the preview has `askLanguage: true`, also ask for the ticket language.
     The question: "In which language must the factory write the tickets?"
     The answers: "English (recommended)" first. The user can type another language.
   - When the preview has `askDocs: true`, also ask for the docs target.
     The question: "Where must the factory write the docs?"
     The answers: "docs/ folder (recommended)" first, then "GitHub wiki", then "Ask later".
   - When the preview has `askLicense: true`, also ask for the license.
     The question: "Which license must the project have? Without a license, setup creates no LICENSE file."
     The answers: "MIT (recommended)" first, then "No license". The user can type another SPDX key, for example `apache-2.0`.
5. Call `mcp__factory__setup` with `apply: true`, plus `baseBranch` or `concurrency` if the user chose them. Tell the user what was created.
   - Show each `standard` entry of the report with `ok: false` as a gap: its `key`, its `actual` value, and its `fix`. GitHub refused these settings. The user sets them by hand.
   - When the user typed `/factory:setup project`, pass `project: true` in steps 1 and 5.
   - When you asked about the board in step 4, pass the answer in step 5: `project: true` for "Yes", `project: false` for "No".
   - When you asked for the language in step 4, pass the answer as `language`, for example `language: "Deutsch"`. Pass `language: "English"` for "English (recommended)". With no answer, pass no `language`.
   - On a `language must be a short single-line name` error, ask for the language again. Use only letters, spaces, `(`, `)` and `-`.
   - When you asked for the docs target in step 4, pass `docs: "docs"` for "docs/ folder", `docs: "wiki"` for "GitHub wiki". For "Ask later", pass no `docs`.
   - When you asked for the license in step 4, pass `license: "mit"` for "MIT", `license: "none"` for "No license", or the typed key. With no answer, pass no `license`.
   - On a `license` error, show its `fix` and ask for the license again.
   - Show each entry of `files` with `created: true` as a new file.
   - Show each entry of `skipped` as a gap with its `path`, its `detail`, and its `fix`. Setup did not create this file. The user runs `/factory:setup` again later.
   - When the report has `analysis`, show the issue `#<number>` that introduces the static analysis. With `created: false`, the issue existed before and setup opened no second one.
   - When the report has `enableWiki: true`, tell the user that setup turned on the GitHub wiki of the repo.
   - When the report has `wiki` with `ok: false`, show its `detail` and its `fix`. The user must do these steps in the browser. Then they run `/factory:setup` again. The setup stays valid.
   - When the report has `project`, show its `url`, the count in `added`, each step of `viewSteps`, and each entry of `warnings`.
   - A warning with `gh auth refresh -s project` means that the token scope is missing. Tell the user to type `! gh auth refresh -s project` in this session. Then they run `/factory:setup` again.
   - Otherwise, only mention the board in one sentence: `/factory:setup project` shows the tickets on a Kanban board in GitHub Projects.
6. Start the first gate check. Never run it in this session.
   - Spawn the agent `factory:gate-runner` with `run_in_background: true`.
   - Give it only one path: `<root>/.factory/gate/setup`. Use the repo root as `<root>`.
   - Stay available while it runs. Answer questions from the user.
   - When the notification comes, report the result. A red result means: first make the project green, then start the factory.
7. Suggest a commit of `.factory/config.json` with the message `chore(factory): add factory config`, and of the new project files with the message `chore: add common project files`. Commit only after the user agrees.

You can run setup again at any time. It repairs what is missing and migrates the config.
